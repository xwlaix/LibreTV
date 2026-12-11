import { adultAllowed, adultDeniedResponse, buildTvSourcesDoc, tvSourcesResponse } from '@/lib/tv-sources';

export const runtime = 'nodejs';

/**
 * 局域网二合一（主清单 + 成人源，isAdult:true）：**仅局域网**。
 * 给「只取第一个成功清单、无法合并两个清单」的客户端用：
 * sources_urls 配「本地址 + /tv-sources.json」，在家拿全量、出门自动回落公网清单。
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const gate = adultAllowed(req.headers, url);
  if (!gate.ok) return adultDeniedResponse(gate.why);
  return tvSourcesResponse(buildTvSourcesDoc({ mode: 'lan', origin: url.origin }), req);
}

export async function OPTIONS(req: Request) {
  return tvSourcesResponse(null, req);
}
