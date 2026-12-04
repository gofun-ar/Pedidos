// Gofun · Intermediario de APIs Easygoband (Cloudflare Worker)
//
// Los paneles (Gestión de Pedidos, Control de Barras) llaman a este Worker en vez de a Easygoband.
// En el header x-api-key mandan un TOKEN DE PANEL (no la key real). El Worker valida el token
// del local y reenvía la consulta a Easygoband con la key real, que solo vive acá como secreto.
//
//   GET https://<worker>/<local>/ego/devices/orders?...   -> https://api-ego.easygoband.com/prod-v2/devices/orders?...
//   GET https://<worker>/<local>/tk/transactions?...      -> https://toolkit.easygoband.com/prod-v2/transactions?...
//
// Secretos / variables (Cloudflare → Worker → Settings → Variables and Secrets):
//   VENUES           (secreto) JSON: {"lamagica": {"key": "<key Easygoband>", "token": "<token del panel>"}, ...}
//   ALLOWED_ORIGINS  (texto)   orígenes permitidos separados por coma. Default: https://gofun-ar.github.io
//
// Seguridad:
//   - Solo GET y solo las rutas de lectura listadas en ALLOW: nadie puede crear pedidos, recargas ni reembolsos.
//   - La key de Easygoband nunca sale del Worker. Si un token se filtra, se cambia en VENUES y en el JSON
//     del repo, sin pedirle nada a Easygoband.

const UPSTREAM = {
  ego: 'https://api-ego.easygoband.com/prod-v2',
  tk: 'https://toolkit.easygoband.com/prod-v2',
};

// rutas de solo lectura permitidas, por API
const ALLOW = {
  ego: [/^\/devices\/orders$/, /^\/devices\/operators$/, /^\/devices\/configuration$/],
  tk: [/^\/transactions$/, /^\/user\/[A-Za-z0-9-]+$/],   // /user/{id}: nombre del tag (skills de mesas)
};

const DEFAULT_ORIGINS = 'https://gofun-ar.github.io';

function corsHeaders(origin, env) {
  const allowed = (env.ALLOWED_ORIGINS || DEFAULT_ORIGINS).split(',').map(s => s.trim()).filter(Boolean);
  const h = {
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'x-api-key, Accept, Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
  // "*" en ALLOWED_ORIGINS habilita cualquier origen (útil para probar desde un archivo local)
  if (origin && (allowed.includes('*') || allowed.includes(origin))) h['Access-Control-Allow-Origin'] = origin;
  return h;
}

function json(status, body, cors) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors } });
}

// comparación en tiempo constante para no filtrar el token por tiempos de respuesta
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function loadVenues(env) {
  try { return typeof env.VENUES === 'string' ? JSON.parse(env.VENUES) : (env.VENUES || {}); }
  catch { return null; }
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin');
    const cors = corsHeaders(origin, env);
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    // si viene de un navegador con un origen no autorizado, se rechaza (los paneles solo se sirven desde GitHub Pages)
    if (origin && !cors['Access-Control-Allow-Origin']) return json(403, { error: 'Origen no autorizado' }, cors);
    if (url.pathname === '/' || url.pathname === '/health') return json(200, { ok: true, service: 'gofun-proxy' }, cors);
    if (request.method !== 'GET') return json(405, { error: 'Solo lectura (GET)' }, cors);

    // /<local>/<api>/<resto>
    const m = url.pathname.match(/^\/([a-z0-9_-]+)\/(ego|tk)(\/.*)$/i);
    if (!m) return json(404, { error: 'Ruta no reconocida. Usar /<local>/ego/... o /<local>/tk/...' }, cors);
    const [, venueRaw, api, rest] = m;
    const venue = venueRaw.toLowerCase();

    if (!ALLOW[api].some(re => re.test(rest))) return json(403, { error: `Ruta no permitida: ${rest}` }, cors);

    const venues = loadVenues(env);
    if (!venues) return json(500, { error: 'VENUES mal configurado (JSON inválido)' }, cors);
    const v = venues[venue];
    if (!v || !v.key || !v.token) return json(404, { error: `Local no configurado: ${venue}` }, cors);

    const token = request.headers.get('x-api-key') || '';
    if (!safeEqual(token, v.token)) return json(401, { error: 'Token inválido' }, cors);

    const upstream = UPSTREAM[api] + rest + url.search;
    let resp;
    try {
      resp = await fetch(upstream, { method: 'GET', headers: { 'x-api-key': v.key, 'Accept': 'application/json' } });
    } catch (e) {
      return json(502, { error: 'Easygoband no respondió', detail: String(e && e.message || e) }, cors);
    }
    const headers = new Headers(cors);
    headers.set('Content-Type', resp.headers.get('Content-Type') || 'application/json');
    headers.set('Cache-Control', 'no-store');
    return new Response(resp.body, { status: resp.status, headers });
  },
};
