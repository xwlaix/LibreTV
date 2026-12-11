import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adultAllowed, buildTvSourcesDoc, getEnvAdultSources, inCidr, isPrivateIp, tvSourcesResponse } from './tv-sources';

/**
 * TV 客户端源清单端点的单测：私网判定、成人端点门禁、清单内容（主清单绝不含成人）、ETag/304/CORS。
 * 纯逻辑，不起服务。
 */

const ENV_KEYS = [
  'DEFAULT_SOURCES',
  'DEFAULT_ADULT_SOURCES',
  'DEFAULT_LIVE_SOURCES',
  'SOURCE_META_FILE',
  'ADULT_LIST_TOKEN',
  'ADULT_LIST_PUBLIC',
  'ADULT_ALLOW_CIDRS',
  'INSTANCE_LAN_URL',
  'INSTANCE_WAN_URL',
  'PASSWORD',
];
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.PASSWORD = 'test-password-123';
  process.env.DEFAULT_SOURCES = JSON.stringify([
    { name: '普通源', url: 'https://normal.example.com/api.php/provide/vod' },
    { name: '内置成人源', url: 'https://adult-in-env.example.com/api.php/provide/vod', isAdult: true },
  ]);
  process.env.DEFAULT_ADULT_SOURCES = JSON.stringify([
    { name: '独立成人源', url: 'https://adult-only.example.com/api.php/provide/vod' },
  ]);
  process.env.DEFAULT_LIVE_SOURCES = JSON.stringify([
    { name: '直播源', url: 'https://live.example.com/list.m3u', epg: 'https://live.example.com/epg.xml' },
  ]);
});

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('isPrivateIp / inCidr', () => {
  it('私网与回环判定', () => {
    expect(isPrivateIp('192.168.31.102')).toBe(true);
    expect(isPrivateIp('10.1.2.3')).toBe(true);
    expect(isPrivateIp('172.16.0.9')).toBe(true);
    expect(isPrivateIp('127.0.0.1')).toBe(true);
    expect(isPrivateIp('::1')).toBe(true);
    expect(isPrivateIp('::ffff:192.168.1.5')).toBe(true);
    expect(isPrivateIp('120.228.132.68')).toBe(false);
    expect(isPrivateIp('2409:8a51:831:a990::d91')).toBe(false);
    expect(isPrivateIp('')).toBe(false);
  });

  it('CIDR 匹配（IPv4）', () => {
    expect(inCidr('192.168.31.55', '192.168.31.0/24')).toBe(true);
    expect(inCidr('192.168.32.1', '192.168.31.0/24')).toBe(false);
    expect(inCidr('10.0.0.1', '10.0.0.1')).toBe(true);
  });
});

describe('adultAllowed', () => {
  const url = (q = '') => new URL(`http://192.168.31.102:8300/tv-adult-sources.json${q}`);
  const h = (xff?: string) => (xff ? new Headers({ 'x-forwarded-for': xff }) : new Headers());

  it('局域网放行、公网拒绝', () => {
    expect(adultAllowed(h('192.168.31.55'), url()).ok).toBe(true);
    expect(adultAllowed(h('120.228.132.68'), url()).ok).toBe(false);
  });

  it('拿不到来源 IP 时拒绝（避免直连被误判成局域网）', () => {
    expect(adultAllowed(h(), url()).ok).toBe(false);
  });

  it('token 逃生口可用，错误 token 不行', () => {
    process.env.ADULT_LIST_TOKEN = 'secret-token-123';
    expect(adultAllowed(h('120.228.132.68'), url('?k=secret-token-123')).ok).toBe(true);
    expect(adultAllowed(h('120.228.132.68'), url('?k=wrong')).ok).toBe(false);
    delete process.env.ADULT_LIST_TOKEN;
  });

  it('回环来源必须配本地 Host（防隧道/反代绕过泄漏成人清单）', () => {
    const local = new Headers({ 'x-forwarded-for': '127.0.0.1', host: '192.168.31.102:8300' });
    const tunnel = new Headers({ 'x-forwarded-for': '127.0.0.1', host: 'tv.example.com' });
    expect(adultAllowed(local, url()).ok).toBe(true);
    expect(adultAllowed(tunnel, url()).ok).toBe(false);
  });

  it('ADULT_ALLOW_CIDRS 白名单', () => {
    process.env.ADULT_ALLOW_CIDRS = '100.64.0.0/10';
    expect(adultAllowed(h('100.64.1.2'), url()).ok).toBe(true);
    expect(adultAllowed(h('120.228.132.68'), url()).ok).toBe(false);
    delete process.env.ADULT_ALLOW_CIDRS;
  });
});

describe('buildTvSourcesDoc', () => {
  it('主清单绝不含成人源', () => {
    const doc = buildTvSourcesDoc({ mode: 'main', origin: 'http://192.168.31.102:8300' });
    expect(doc.sources.map((s) => s.name)).toEqual(['普通源']);
    expect(doc.sources.some((s) => s.isAdult)).toBe(false);
    expect(doc.counts.adultSources).toBeUndefined();
    expect(doc.liveSources[0].epg).toBe('https://live.example.com/epg.xml');
    expect(doc.instance.endpoints.sourceList).toBe('/tv-sources.json');
  });

  it('成人清单只含成人源，二合一两者都有', () => {
    const adult = buildTvSourcesDoc({ mode: 'adult', origin: 'http://x' });
    expect(adult.sources.every((s) => s.isAdult)).toBe(true);
    expect(adult.sources.map((s) => s.name).sort()).toEqual(['内置成人源', '独立成人源'].sort());

    const lan = buildTvSourcesDoc({ mode: 'lan', origin: 'http://x' });
    expect(lan.sources.length).toBe(3);
    expect(lan.counts.adultSources).toBe(2);
  });

  it('SOURCE_META_FILE 的 quality/health/mirrorOf 会并入条目', () => {
    const file = path.join(os.tmpdir(), `libretv-meta-${Date.now()}.json`);
    fs.writeFileSync(
      file,
      JSON.stringify([
        {
          url: 'https://normal.example.com/api.php/provide/vod',
          quality: { landscape: '1920x1080', bitrateKbps: 2070, score: 73 },
          health: { okStreak: 35, failStreak: 0 },
          mirrorOf: '另一个源',
        },
      ]),
    );
    process.env.SOURCE_META_FILE = file;
    const doc = buildTvSourcesDoc({ mode: 'main', origin: 'http://x' });
    expect(doc.sources[0].quality?.landscape).toBe('1920x1080');
    expect(doc.sources[0].health?.okStreak).toBe(35);
    expect(doc.sources[0].mirrorOf).toBe('另一个源');
    delete process.env.SOURCE_META_FILE;
    fs.unlinkSync(file);
  });

  it('generatedAt 稳定（否则 ETag 每次都变，If-None-Match 永远不命中 304）', () => {
    const file = path.join(os.tmpdir(), `libretv-meta-stable-${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify([]));
    process.env.SOURCE_META_FILE = file;
    const a = buildTvSourcesDoc({ mode: 'main', origin: 'http://x' });
    const b = buildTvSourcesDoc({ mode: 'main', origin: 'http://x' });
    expect(a.generatedAt).toBe(b.generatedAt);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    const r1 = tvSourcesResponse(a, new Request('http://x/tv-sources.json'));
    const r2 = tvSourcesResponse(b, new Request('http://x/tv-sources.json', { headers: { 'if-none-match': r1.headers.get('etag')! } }));
    expect(r2.status).toBe(304);
    delete process.env.SOURCE_META_FILE;
    fs.unlinkSync(file);
  });

  it('DEFAULT_ADULT_SOURCES 解析失败时整体忽略', () => {
    process.env.DEFAULT_ADULT_SOURCES = '{not json';
    expect(getEnvAdultSources()).toEqual([]);
    process.env.DEFAULT_ADULT_SOURCES = JSON.stringify([{ name: '独立成人源', url: 'https://adult-only.example.com/api.php/provide/vod' }]);
  });
});

describe('tvSourcesResponse', () => {
  it('带 ETag/CORS，If-None-Match 命中返回 304，OPTIONS 返回 204', async () => {
    const doc = buildTvSourcesDoc({ mode: 'main', origin: 'http://x' });
    const res = tvSourcesResponse(doc, new Request('http://x/tv-sources.json'));
    expect(res.status).toBe(200);
    const etag = res.headers.get('etag');
    expect(etag).toBeTruthy();
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('cache-control')).toContain('max-age=60');

    const res304 = tvSourcesResponse(doc, new Request('http://x/tv-sources.json', { headers: { 'if-none-match': etag! } }));
    expect(res304.status).toBe(304);

    const resOpt = tvSourcesResponse(null, new Request('http://x/tv-sources.json', { method: 'OPTIONS' }));
    expect(resOpt.status).toBe(204);
    expect(resOpt.headers.get('access-control-allow-headers')).toContain('If-None-Match');
  });
});
