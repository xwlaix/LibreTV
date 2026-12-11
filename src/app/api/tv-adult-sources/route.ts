import { adultAllowed, adultDeniedResponse, buildTvSourcesDoc, tvSourcesResponse } from '@/lib/tv-sources';

export const runtime = 'nodejs';

/** 成人源清单：**仅局域网**（或带 ?k=<ADULT_LIST_TOKEN>）。默认不启用，由客户端决定是否展示。 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const gate = adultAllowed(req.headers, url);
  if (!gate.ok) return adultDeniedResponse(gate.why);
  return tvSourcesResponse(buildTvSourcesDoc({ mode: 'adult', origin: url.origin }), req);
}

export async function OPTIONS(req: Request) {
  return tvSourcesResponse(null, req);
}
