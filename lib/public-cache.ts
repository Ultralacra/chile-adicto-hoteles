/**
 * Cache en el CDN de Vercel para respuestas GET públicas.
 *
 * El CDN guarda la respuesta por URL completa (incluye host y querystring),
 * así que cada sitio/idioma/filtro tiene su propia entrada. Las peticiones del
 * admin (con ?adminSite= o Authorization) nunca se cachean.
 */
export const PUBLIC_CACHE_CONTROL =
  "public, max-age=0, s-maxage=60, stale-while-revalidate=300";

export function isCacheablePublicRequest(req: Request): boolean {
  if (req.method !== "GET") return false;
  if (req.headers.has("authorization")) return false;
  const url = new URL(req.url);
  if (url.searchParams.has("adminSite")) return false;
  if (url.searchParams.has("nocache")) return false;
  return true;
}

export function applyPublicCache(req: Request, res: Response): Response {
  if (!isCacheablePublicRequest(req) || res.status !== 200) return res;
  try {
    res.headers.set("Cache-Control", PUBLIC_CACHE_CONTROL);
    return res;
  } catch {
    const headers = new Headers(res.headers);
    headers.set("Cache-Control", PUBLIC_CACHE_CONTROL);
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }
}

export function withPublicCache<Args extends unknown[]>(
  handler: (req: Request, ...args: Args) => Promise<Response> | Response,
) {
  return async (req: Request, ...args: Args): Promise<Response> => {
    const res = await handler(req, ...args);
    return applyPublicCache(req, res);
  };
}
