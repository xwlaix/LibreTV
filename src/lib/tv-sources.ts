/**
 * TV 客户端用的「源清单」端点公共逻辑（/tv-sources.json、/tv-adult-sources.json、/tv-sources-lan.json）。
 *
 * 三个入口共用一份实现，区别只在「要不要带成人源」与「是否仅限局域网」：
 *   main  → /tv-sources.json        公网可取，**绝不含成人源**
 *   adult → /tv-adult-sources.json  仅局域网，只有成人源（isAdult:true）
 *   lan   → /tv-sources-lan.json    仅局域网，主清单 + 成人源（二合一）
 *
 * 为什么要有「二合一」：TV 客户端（xwlaix/librettv-tv）同步时**只取第一个成功的清单地址**，
 * 没法把两个清单合并；而成人清单又只能局域网取（放公网等于泄漏）。
 *
 * 可选增强：SOURCE_META_FILE 指向一个 JSON 文件（可由外部流水线生成），按 url 附加
 * quality / health / mirrorOf 等字段；文件不存在或解析失败时静默忽略，不影响基础清单。
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import { getEnvSources } from './env-sources';
import { getEnvLiveSources } from './env-live-sources';
import { SESSION_COOKIE, isPasswordConfigured } from './auth';
import type { LiveSourceConfig, SourceConfig } from './types';

export type TvSourcesMode = 'main' | 'adult' | 'lan';

const START_MS = Date.now();
/**
 * 清单的「生成时间」必须**稳定**，否则每次请求 ETag 都变、If-None-Match 永远命中不了 304。
 * 取 SOURCE_META_FILE 的 mtime（流水线更新它才会变）；没有该文件就用进程启动时间。
 */
function docTimestamp(): string {
  const file = process.env.SOURCE_META_FILE;
  if (file) {
    try {
      return new Date(fs.statSync(file).mtimeMs).toISOString();
    } catch {
      /* 文件读不到就退回启动时间 */
    }
  }
  return new Date(START_MS).toISOString();
}

export interface TvSourceMeta {
  quality?: { landscape?: string; bitrateKbps?: number; score?: number };
  health?: { okStreak?: number; failStreak?: number; lastOk?: string | null; why?: string | null };
  mirrorOf?: string;
  verified?: boolean;
  catalogueItems?: number;
  catalogueTotal?: number;
  playable?: boolean;
}

export interface TvSourceEntry {
  name: string;
  url: string;
  detail: string;
  isAdult: boolean;
  quality?: TvSourceMeta['quality'];
  health?: TvSourceMeta['health'];
  mirrorOf?: string;
  verified?: boolean;
  catalogueItems?: number;
  catalogueTotal?: number;
  playable?: boolean;
}

/** 部署者通过 DEFAULT_ADULT_SOURCES 预置的成人源：永远标 isAdult:true，且**不会**出现在主清单里 */
export function getEnvAdultSources(): SourceConfig[] {
  const raw = process.env.DEFAULT_ADULT_SOURCES;
  if (!raw || !raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('必须是 JSON 数组');
    return parsed.map((item, i) => {
      if (typeof item !== 'object' || item === null) throw new Error(`第 ${i + 1} 项不是对象`);
      const { name, url, detail } = item as Record<string, unknown>;
      if (typeof name !== 'string' || !name.trim()) throw new Error(`第 ${i + 1} 项缺少 name`);
      if (typeof url !== 'string' || !/^https?:\/\//.test(url.trim())) {
        throw new Error(`第 ${i + 1} 项的 url 必须以 http:// 或 https:// 开头`);
      }
      return {
        key: `envadult_${i}`,
        name: name.trim(),
        url: url.trim().replace(/\/+$/, ''),
        detail: typeof detail === 'string' && detail.trim() ? detail.trim() : undefined,
        isAdult: true,
      };
    });
  } catch (err) {
    console.warn('[LibreTV] DEFAULT_ADULT_SOURCES 解析失败，已忽略：', err instanceof Error ? err.message : err);
    return [];
  }
}

// ---------- 来源 IP 判定（成人端点仅限局域网）----------
function normalizeIp(ip: string): string {
  const s = ip.trim().replace(/^\[|\]$/g, '');
  return s.startsWith('::ffff:') ? s.slice(7) : s;
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

/** 私网/回环/链路本地（RFC1918 + 127/8 + 169.254/16 + ::1 + fc00::/7 + fe80::/10） */
export function isPrivateIp(raw: string): boolean {
  const ip = normalizeIp(raw);
  if (!ip) return false;
  if (ip.includes(':')) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '0:0:0:0:0:0:0:1') return true;
    if (/^f[cd][0-9a-f]{2}:/.test(lower)) return true;
    if (/^fe[89ab][0-9a-f]:/.test(lower)) return true;
    return false;
  }
  const n = ipv4ToInt(ip);
  if (n === null) return false;
  const inRange = (base: string, bits: number) => {
    const b = ipv4ToInt(base);
    if (b === null) return false;
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return ((n & mask) >>> 0) === ((b & mask) >>> 0);
  };
  return (
    inRange('10.0.0.0', 8) ||
    inRange('192.168.0.0', 16) ||
    inRange('172.16.0.0', 12) ||
    inRange('127.0.0.0', 8) ||
    inRange('169.254.0.0', 16)
  );
}

/** IPv4 支持 CIDR；IPv6 只做精确匹配（覆盖 ::1/128 与单地址白名单足够） */
export function inCidr(raw: string, cidr: string): boolean {
  const ip = normalizeIp(raw);
  const [net, bitsStr] = cidr.trim().split('/');
  if (!net) return false;
  if (net.includes(':') || ip.includes(':')) return normalizeIp(net) === ip;
  const a = ipv4ToInt(ip);
  const b = ipv4ToInt(net);
  const bits = bitsStr === undefined ? 32 : Number(bitsStr);
  if (a === null || b === null || !Number.isFinite(bits) || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return ((a & mask) >>> 0) === ((b & mask) >>> 0);
}

/** 回环地址（127.0.0.0/8 与 ::1）——这类来源可能是「经隧道/反代绕进来的公网请求」，要额外看 Host */
export function isLoopbackIp(raw: string): boolean {
  const ip = normalizeIp(raw);
  if (!ip) return false;
  if (ip.includes(':')) return ip.toLowerCase() === '::1' || ip.toLowerCase() === '0:0:0:0:0:0:0:1';
  const n = ipv4ToInt(ip);
  if (n === null) return false;
  const b = ipv4ToInt('127.0.0.0');
  return ((n & 0xff000000) >>> 0) === ((b! & 0xff000000) >>> 0);
}

/** 允许「回环来源」访问成人清单的 Host 白名单（ADULT_LOCAL_HOSTS，逗号分隔） */
function localHostAllowed(headers: Headers): boolean {
  const raw = process.env.ADULT_LOCAL_HOSTS;
  const list = (raw ?? 'localhost,127.0.0.1,::1,192.168.31.102,172.17.0.1,172.22.0.1')
    .split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  const host = (headers.get('host') || '').split(':')[0].replace(/^\[|\]$/g, '').toLowerCase();
  return !!host && list.includes(host);
}

export function clientIp(headers: Headers): string {
  const xff = headers.get('x-forwarded-for');
  const first = xff?.split(',')[0]?.trim();
  return first || headers.get('x-real-ip')?.trim() || headers.get('cf-connecting-ip')?.trim() || '';
}

/**
 * 成人清单放行判定。优先级：
 *   1) ?k=<ADULT_LIST_TOKEN>（恒定时间比较）—— 远程取用的逃生口
 *   2) ADULT_LIST_PUBLIC=1 —— 显式全放行（不建议）
 *   3) 来源 IP 是私网/回环 —— 默认口径
 *   4) ADULT_ALLOW_CIDRS 命中
 * 注意：直连且反代没带 x-forwarded-for 时拿不到 IP，此时按"不是局域网"拒绝（用 token 或加反代）。
 */
export function adultAllowed(headers: Headers, url: URL): { ok: boolean; why: string } {
  const token = process.env.ADULT_LIST_TOKEN || '';
  if (token) {
    const k = url.searchParams.get('k') || '';
    if (k.length === token.length && timingSafeEqual(Buffer.from(k), Buffer.from(token))) {
      return { ok: true, why: 'token' };
    }
  }
  if (process.env.ADULT_LIST_PUBLIC === '1') return { ok: true, why: 'public-opt-in' };
  const ip = clientIp(headers);
  if (!ip) {
    return {
      ok: false,
      why: '无法确定来源 IP（直连且没有 x-forwarded-for）。请把实例放在会带 XFF 的反代后面，或用 ?k=<ADULT_LIST_TOKEN>',
    };
  }
  if (isPrivateIp(ip)) {
    // 回环来源 = 可能经隧道/本机反代绕进来的公网请求：必须 Host 也是本地地址，否则拒绝（防成人清单泄漏）
    if (isLoopbackIp(ip) && !localHostAllowed(headers)) {
      return { ok: false, why: '来源是回环地址但 Host 不是本地地址（疑似经隧道/反代绕过）' };
    }
    return { ok: true, why: 'lan' };
  }
  const extra = (process.env.ADULT_ALLOW_CIDRS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (extra.some((c) => inCidr(ip, c))) return { ok: true, why: 'cidr' };
  return { ok: false, why: `来源 ${ip} 不是局域网` };
}

// ---------- 可选元数据（清晰度 / 健康度 / 同库镜像）----------
function loadSourceMeta(): Map<string, TvSourceMeta> {
  const file = process.env.SOURCE_META_FILE;
  const map = new Map<string, TvSourceMeta>();
  if (!file) return map;
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    const list: unknown[] = Array.isArray(raw)
      ? raw
      : Array.isArray((raw as { sources?: unknown[] })?.sources)
        ? (raw as { sources: unknown[] }).sources
        : Object.entries(raw as Record<string, unknown>).map(([url, v]) => ({ url, ...(v as object) }));
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const { url, ...rest } = item as Record<string, unknown> & { url?: unknown };
      if (typeof url !== 'string' || !url.trim()) continue;
      map.set(url.trim().replace(/\/+$/, ''), rest as TvSourceMeta);
    }
  } catch (err) {
    console.warn('[LibreTV] SOURCE_META_FILE 解析失败，已忽略：', err instanceof Error ? err.message : err);
  }
  return map;
}

// ---------- 清单文档 ----------
export function buildTvSourcesDoc(opts: { mode: TvSourcesMode; origin: string }) {
  const meta = loadSourceMeta();
  const env = getEnvSources();
  const normal = env.filter((s) => s.isAdult !== true);
  const adult = [...env.filter((s) => s.isAdult === true), ...getEnvAdultSources()];

  const toEntry = (s: SourceConfig, isAdult: boolean): TvSourceEntry => {
    const e: TvSourceEntry = { name: s.name, url: s.url, detail: s.detail || '', isAdult };
    const m = meta.get(s.url);
    if (m) {
      if (m.quality) e.quality = m.quality;
      if (m.health) e.health = m.health;
      if (m.mirrorOf) e.mirrorOf = m.mirrorOf;
      if (typeof m.verified === 'boolean') e.verified = m.verified;
      if (typeof m.catalogueItems === 'number') e.catalogueItems = m.catalogueItems;
      if (typeof m.catalogueTotal === 'number') e.catalogueTotal = m.catalogueTotal;
      if (typeof m.playable === 'boolean') e.playable = m.playable;
    }
    return e;
  };

  const sources: TvSourceEntry[] = [
    ...(opts.mode === 'adult' ? [] : normal.map((s) => toEntry(s, false))),
    ...(opts.mode === 'main' ? [] : adult.map((s) => toEntry(s, true))),
  ];
  const liveSources = getEnvLiveSources().map((l: LiveSourceConfig) => ({
    name: l.name,
    url: l.url,
    epg: l.epg || '',
  }));

  const counts: Record<string, number> = { sources: sources.length, liveSources: liveSources.length };
  if (opts.mode !== 'main') counts.adultSources = adult.length;

  return {
    name:
      opts.mode === 'lan'
        ? 'LibreTV 源清单（局域网·含成人源）'
        : opts.mode === 'adult'
          ? 'LibreTV 成人源清单（默认不启用）'
          : 'LibreTV 源清单',
    version: 2,
    generatedAt: docTimestamp(),
    staleAfterMinutes: 720,
    counts,
    instance: {
      version: process.env.APP_VERSION || 'dev',
      lan: process.env.INSTANCE_LAN_URL || opts.origin,
      wan: process.env.INSTANCE_WAN_URL || opts.origin,
      passwordRequired: isPasswordConfigured(),
      auth: { method: 'POST', path: '/api/auth', body: { password: '<访问口令>' }, cookie: SESSION_COOKIE },
      endpoints: {
        status: '/api/status',
        search: '/api/search',
        detail: '/api/detail',
        proxy: '/api/proxy',
        sourceList: '/tv-sources.json',
        adultList: '/tv-adult-sources.json',
      },
    },
    sources,
    liveSources,
    notes: {
      adult:
        opts.mode === 'main'
          ? '本清单不含成人源。成人源仅局域网可取：/tv-adult-sources.json 或 /tv-sources-lan.json'
          : '本清单含成人源（isAdult:true），客户端应默认不启用它们',
      filterAdult: '网页端「成人内容过滤」开关仍由用户在界面里控制',
      quality: 'quality 来自 SOURCE_META_FILE（可选），可用于排序或打标签',
      health: 'health 来自 SOURCE_META_FILE（可选）；failStreak≥3 且久未成功可考虑置灰',
      mirrorOf: 'mirrorOf 表示与哪个源是同一个内容库（不同 CDN），可折叠或只留一个',
      refresh: '本清单带 ETag / Last-Modified，建议用 If-None-Match 条件请求；超过 staleAfterMinutes 未更新可提示用户',
    },
  };
}

// ---------- HTTP 响应（ETag / 304 / CORS / OPTIONS）----------
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Expose-Headers': 'ETag, Last-Modified',
};

export function tvSourcesResponse(doc: unknown, req: Request): Response {
  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        ...CORS,
        'Access-Control-Allow-Headers': 'If-None-Match, If-Modified-Since, Accept, Cache-Control',
        'Access-Control-Max-Age': '600',
      },
    });
  }
  const body = JSON.stringify(doc);
  const etag = '"' + createHash('sha1').update(body).digest('hex').slice(0, 16) + '"';
  const generatedAt = (doc as { generatedAt?: string } | null)?.generatedAt;
  const lastModified = new Date(generatedAt || Date.now()).toUTCString();
  if (req.headers.get('if-none-match') === etag) {
    return new Response(null, {
      status: 304,
      headers: { ETag: etag, 'Last-Modified': lastModified, 'Cache-Control': 'public, max-age=60', ...CORS },
    });
  }
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(body)),
      'Cache-Control': 'public, max-age=60',
      ETag: etag,
      'Last-Modified': lastModified,
      ...CORS,
    },
  });
}

export function adultDeniedResponse(why: string): Response {
  const msg = JSON.stringify({ error: '成人源清单仅限局域网访问', why });
  return new Response(msg, {
    status: 403,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(msg)),
      'Cache-Control': 'no-store',
    },
  });
}
