import { buildTvSourcesDoc, tvSourcesResponse } from '@/lib/tv-sources';

export const runtime = 'nodejs';

/** 主清单：公网可取，**绝不含成人源**。TV 客户端默认拉这个。 */
export async function GET(req: Request) {
  const origin = new URL(req.url).origin;
  return tvSourcesResponse(buildTvSourcesDoc({ mode: 'main', origin }), req);
}

export async function OPTIONS(req: Request) {
  return tvSourcesResponse(null, req);
}
