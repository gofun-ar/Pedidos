// Gofun · Intermediario de APIs Easygoband (Cloudflare Worker)
//
// Los paneles (Gestión de Pedidos, Control de Barras) llaman a este Worker en vez de a Easygoband.
// En el header x-api-key mandan un TOKEN DE PANEL (no la key real). El Worker valida el token
// del local y reenvía la consulta a Easygoband con la key real, que solo vive acá como secreto.
//
//   GET https://<worker>/<local>/ego/devices/orders?...   -> https://api-ego.easygoband.com/prod-v2/devices/orders?...
//   GET https://<worker>/<local>/tk/transactions?...      -> https://toolkit.easygoband.com/prod-v2/transactions?...
//
// Alertas de Telegram (tarea programada, cada 1 minuto): ver sección "ALERTAS" más abajo.
//
// Secretos / variables (Cloudflare → Worker → Settings → Variables and Secrets):
//   VENUES           (secreto) JSON: {"lamagica": {"key": "<key Easygoband>", "token": "<token del panel>"}, ...}
//   ALLOWED_ORIGINS  (texto)   orígenes permitidos separados por coma. Default: https://gofun-ar.github.io
//   TG_TOKEN         (secreto) token del bot de Telegram (BotFather)
//   TG_CHAT          (texto)   chat ID donde llegan las alertas (grupo: número negativo)
//   ALERTS           (texto, opcional) JSON por local: {"*":{"sev":"media","beat":60,"excl":"Oficina"},"jet":{"sev":"media"},"jones":{"off":true},"tokyo":{"chat":"-100..."}}
//   DB               (enlace D1) base gofun_control: guarda cursor, pedidos de la jornada y alertas ya enviadas
//
// Seguridad:
//   - Hacia Easygoband: solo GET y solo las rutas de lectura listadas en ALLOW: nadie puede crear pedidos, recargas ni reembolsos.
//     El único POST es /<local>/control/marks, que escribe en la base D1 propia (marcas de "Controlado"), nunca en Easygoband.
//   - La key de Easygoband nunca sale del Worker. Si un token se filtra, se cambia en VENUES y en el JSON
//     del repo, sin pedirle nada a Easygoband.

/*__ENGINE__*/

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
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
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

// =====================================================================================
// ALERTAS — tarea programada (Cron Trigger "* * * * *")
// Cada minuto, por local: baja los pedidos nuevos desde el último cursor, los guarda en D1,
// trae reembolsos (Toolkit), corre el mismo motor del panel y manda a Telegram las alertas nuevas.
// Jornada 8:00 a 8:00 (hora Argentina). Una alerta se manda una sola vez por jornada.
// =====================================================================================
const NAMES = { jet: 'Jet', jones: 'Jones', lacity: 'La City', lamagica: 'La Mágica', rocabruja: 'Roca Bruja', tokyo: 'Tokyo' };
const SEVN = { alta: 3, media: 2, baja: 1, ok: 0 };
const PANEL_URL = 'https://gofun-ar.github.io/Pedidos/control.html?v=';
const UA = { 'User-Agent': 'gofun-control/1.0', 'Accept': 'application/json' };

const jornadaOf = now => { const d = new Date(now - 11 * 3600e3).toISOString().slice(0, 10); const from = Date.parse(d + 'T11:00:00Z'); return { d, from, to: from + 864e5 }; };
const hhmmAR = t => new Date(t - 3 * 3600e3).toISOString().slice(11, 16);
const moneyAR = v => '$' + Math.round(v).toLocaleString('es-AR');
const alertKey = a => [a.rule === 'Reembolso por corrección' ? 'Reembolso' : a.rule, a.st, a.op, a.live ? 'live' : '', a.ev[0] || (a.rule === 'Barra en silencio' ? a.t : '')].join('|');

function alertsConf(env, venue) {
  let all = {}; try { all = env.ALERTS ? (typeof env.ALERTS === 'string' ? JSON.parse(env.ALERTS) : env.ALERTS) : {}; } catch { all = {}; }
  return Object.assign({ sev: 'media', beat: 60, excl: 'Oficina', chat: env.TG_CHAT || '', name: NAMES[venue] || venue }, all['*'] || {}, all[venue] || {});
}

async function up(v, base, path) {
  const r = await fetch(UPSTREAM[base] + path, { headers: { 'x-api-key': v.key, ...UA } });
  if (!r.ok) throw new Error(`HTTP ${r.status} en ${base}${path.split('?')[0]}`);
  return r.json();
}
const firstAfter = async (v, seq) => (await up(v, 'ego', `/devices/orders?limit=1&offset=0&force_filter_by_device=false&sequence=${seq}`)).data?.[0];
async function findStartSeq(v, fromMs) {
  let lo = 0, hi = 2e9; const top = await firstAfter(v, 0); if (top) lo = top.sequence - 1;
  let probe = lo + 1e6;
  for (let i = 0; i < 12; i++) { const o = await firstAfter(v, probe); if (!o || Date.parse(o.created_at) >= fromMs) { hi = probe; break; } lo = probe; probe += 1e6 * (i + 1); }
  for (let i = 0; i < 40 && hi - lo > 50; i++) { const mid = Math.floor((lo + hi) / 2); const o = await firstAfter(v, mid); if (!o || Date.parse(o.created_at) >= fromMs) hi = mid; else lo = mid; }
  return lo;
}
// solo los campos que usa el motor (norm)
const compactOrder = o => ({
  id: o.id, reference: o.reference, sequence: o.sequence, created_at: o.created_at,
  station: o.station ? { id: o.station.id, name: o.station.name } : null, operator_id: o.operator_id, device_id: o.device_id,
  order_payments: (o.order_payments || []).map(p => ({ user_id: p.user_id, external_id: p.external_id, amount: p.amount })),
  order_lines: (o.order_lines || []).map(l => {
    const x = { name: l.name, item_id: l.item_id, quantity: l.quantity, price: l.price };
    if (l.parent_order_line_id) x.parent_order_line_id = l.parent_order_line_id;
    if ((l.order_line_invitations || []).length) x.order_line_invitations = l.order_line_invitations.map(i => ({ quantity: i.quantity, invitation_name: i.invitation_name }));
    return x;
  }),
});
const compactRefund = t => ({ id: t.id, type: t.type, moment: t.moment, amount: t.amount, operator: t.operator, user_id: t.user_id, original_transaction_id: t.original_transaction_id });

// baja pedidos desde el cursor `seq` hasta el final (o fin de jornada)
async function pullOrders(v, seq, win, excl, maxPages = 40) {
  const out = [];
  for (let page = 0; page < maxPages; page++) {
    const j = await up(v, 'ego', `/devices/orders?limit=1000&offset=0&force_filter_by_device=false&sequence=${seq}`);
    const d = j.data || []; if (!d.length) break;
    let past = false;
    for (const o of d) {
      const t = Date.parse(o.created_at);
      if (t >= win.to) { past = true; break; }
      seq = o.sequence;
      if (t >= win.from && !excl.includes((o.station?.name || '').toLowerCase())) out.push(compactOrder(o));
    }
    if (past || !j.meta?.has_next) break;
  }
  return { orders: out, seq };
}
async function pullRefunds(v, sinceMs, win) {
  const out = [];
  for (let off = 0, i = 0; i < 50; i++) {
    const j = await up(v, 'tk', `/transactions?limit=1000&offset=${off}&notified_since=${encodeURIComponent(new Date(sinceMs).toISOString())}`);
    const d = j.transactions || []; if (!d.length) break;
    for (const t of d) { const m = Date.parse(t.moment); if (t.type === 'ORDER_REFUND' && m >= win.from && m < win.to) out.push(compactRefund(t)); }
    off += d.length; if (d.length < 1000) break;
    if (Date.parse(d[d.length - 1].notified || d[d.length - 1].moment) > win.to + 2 * 3600e3) break; // vienen ordenadas por notificación
  }
  return out;
}
async function loadOps(v) {
  const arr = await up(v, 'ego', '/devices/operators');
  const list = Array.isArray(arr) ? arr : (arr.operators || []); const ops = {};
  for (const o of list) ops[o.id] = { n: [o.name, o.surname].filter(Boolean).join(' ') || null }; // nunca se guarda el PIN
  return ops;
}

async function tgSend(env, chat, text) {
  if (!env.TG_TOKEN || !chat) return false;
  try {
    const r = await fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: chat, text: text.slice(0, 4000), disable_web_page_preview: true }) });
    return r.ok;
  } catch { return false; }
}
const fmtAlert = a => `${a.sev === 'alta' ? '🔴' : a.sev === 'media' ? '🟠' : '🟡'} ${a.rule} · ${a.st}${a.op ? ' · ' + a.opName : ''}\n${a.msg}`;

// ---- D1
const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS ctl_state (venue TEXT PRIMARY KEY, data TEXT)',
  'CREATE TABLE IF NOT EXISTS ctl_chunks (venue TEXT, jornada TEXT, kind TEXT, t INTEGER, data TEXT)',
  'CREATE INDEX IF NOT EXISTS ctl_chunks_v ON ctl_chunks (venue, jornada, kind)',
  'CREATE TABLE IF NOT EXISTS ctl_sent (venue TEXT, jornada TEXT, k TEXT, t INTEGER, PRIMARY KEY (venue, jornada, k))',
  'CREATE TABLE IF NOT EXISTS ctl_marks (venue TEXT, jornada TEXT, id TEXT, at INTEGER, hold INTEGER, t INTEGER, PRIMARY KEY (venue, jornada, id))',
  'CREATE INDEX IF NOT EXISTS ctl_marks_t ON ctl_marks (venue, jornada, t)',
];
const ensureSchema = env => env.DB.batch(SCHEMA.map(s => env.DB.prepare(s)));
async function getState(env, venue) { const r = await env.DB.prepare('SELECT data FROM ctl_state WHERE venue = ?').bind(venue).first(); return r ? JSON.parse(r.data) : {}; }
const putState = (env, venue, s) => env.DB.prepare('INSERT INTO ctl_state (venue, data) VALUES (?, ?) ON CONFLICT(venue) DO UPDATE SET data = excluded.data').bind(venue, JSON.stringify(s)).run();
async function addChunk(env, venue, j, kind, items, now) {
  // trozos de ≤600 elementos (cada fila de D1 admite hasta ~2 MB)
  const st = [];
  for (let i = 0; i < items.length; i += 600) st.push(env.DB.prepare('INSERT INTO ctl_chunks (venue, jornada, kind, t, data) VALUES (?, ?, ?, ?, ?)').bind(venue, j, kind, now, JSON.stringify(items.slice(i, i + 600))));
  if (st.length) await env.DB.batch(st);
}
async function readChunks(env, venue, j, kind) {
  const { results } = await env.DB.prepare('SELECT data FROM ctl_chunks WHERE venue = ? AND jornada = ? AND kind = ?').bind(venue, j, kind).all();
  const m = new Map(); for (const r of results) for (const x of JSON.parse(r.data)) m.set(x.id, x);
  return [...m.values()];
}

// ---- una corrida para un local
async function runVenue(env, venue, v, now) {
  const conf = alertsConf(env, venue);
  if (conf.off) return { venue, off: true };
  const win = jornadaOf(now);
  let s = await getState(env, venue);
  if (s.lock && s.lock > now) return { venue, skipped: 'en curso' };
  if (s.j !== win.d) { // jornada nueva: se borra lo anterior y se mantiene el cursor
    await env.DB.batch([
      env.DB.prepare('DELETE FROM ctl_chunks WHERE venue = ? AND jornada <> ?').bind(venue, win.d),
      env.DB.prepare('DELETE FROM ctl_sent WHERE venue = ? AND jornada <> ?').bind(venue, win.d),
    ]);
    s = { j: win.d, seq: s.seq ?? null, n: 0, nRef: 0, last: 0, rfAt: 0, opsAt: 0, ops: {}, beat: 0, primed: false, sent: 0 };
  }
  s.lock = now + 4 * 60e3; s.run = now; await putState(env, venue, s);
  const res = { venue, j: win.d };
  try {
    const excl = String(conf.excl || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
    if (s.seq == null) s.seq = await findStartSeq(v, win.from);
    const p = await pullOrders(v, s.seq, win, excl);
    s.seq = p.seq; res.nuevos = p.orders.length;
    if (p.orders.length) { await addChunk(env, venue, win.d, 'o', p.orders, now); s.n += p.orders.length; s.last = Math.max(s.last || 0, ...p.orders.map(o => Date.parse(o.created_at))); }
    if (!s.n) { res.idle = 'sin pedidos en la jornada'; return res; }
    if (!s.last || now - s.last > 4 * 3600e3) { res.idle = 'local cerrado (sin ventas hace 4 h)'; return res; }

    if (now - (s.opsAt || 0) > 30 * 60e3) { try { s.ops = await loadOps(v); s.opsAt = now; } catch (e) { res.opsErr = e.message; } }
    const refunds = await readChunks(env, venue, win.d, 'r');
    try {
      const known = new Set(refunds.map(r => r.id));
      const rf = (await pullRefunds(v, Math.max(win.from, (s.rfAt || win.from) - 15 * 60e3), win)).filter(r => !known.has(r.id));
      if (rf.length) { await addChunk(env, venue, win.d, 'r', rf, now); refunds.push(...rf); }
      s.rfAt = now; s.refErr = '';
    } catch (e) { s.refErr = e.message; }

    const orders = await readChunks(env, venue, win.d, 'o');
    const out = ControlEngine.analyze(orders, refunds, s.ops || {}, Object.assign({}, conf.thr || {}, { now }));
    const k = out.kpis; res.kpis = { orders: k.orders, amt: k.amt, alta: k.alta, media: k.media, baja: k.baja, refunds: k.refunds };

    const min = SEVN[conf.sev] || 3;
    const { results } = await env.DB.prepare('SELECT k FROM ctl_sent WHERE venue = ? AND jornada = ?').bind(venue, win.d).all();
    const sent = new Set(results.map(r => r.k));
    // un reembolso espera 10 min antes de avisar: si en ese lapso se vuelve a cobrar a la pulsera es una corrección
    const holdRef = a => a.rule === 'Reembolso' && now - a.t < (ControlEngine.DEF.refundFixMin || 10) * 60e3;
    let fresh = out.alerts.filter(a => SEVN[a.sev] >= min && !sent.has(alertKey(a)) && !holdRef(a));
    // un silencio que ya se avisó EN CURSO no se vuelve a mandar cuando la barra retoma: se marca sin enviar
    const echo = fresh.filter(a => a.rule === 'Barra en silencio' && !a.live && sent.has(alertKey(Object.assign({}, a, { live: true }))));
    fresh = fresh.filter(a => !echo.includes(a));
    const markSent = list => list.length ? env.DB.batch(list.map(a => env.DB.prepare('INSERT OR IGNORE INTO ctl_sent (venue, jornada, k, t) VALUES (?, ?, ?, ?)').bind(venue, win.d, alertKey(a), now))) : null;
    const head = `${conf.name} — ${hhmmAR(now)}`;
    const link = `\n\nPanel: ${PANEL_URL}${venue}`;

    if (echo.length) await markSent(echo);
    if (!s.primed) {
      // primera vez que se analiza esta jornada: si la noche ya venía de antes (deploy o corte), no se manda todo el historial
      s.primed = true;
      if (now - k.first > 30 * 60e3 && fresh.length) {
        if (await tgSend(env, conf.chat, `ℹ️ ${head}\nMonitoreo automático iniciado con la noche en curso: ${k.orders} pedidos, ${fresh.length} alertas previas (alta ${k.alta} · media ${k.media}). Las nuevas llegan acá; las anteriores están en el panel.`)) { await markSent(fresh); s.sent += fresh.length; }
        res.enviadas = 0; res.previas = fresh.length; return res;
      }
    }
    // duplicado ya avisado que después se reembolsó, o reembolso avisado que después se volvió a cobrar: aviso de "solucionado" (una sola vez)
    const fixed = out.alerts.filter(a => a.sev === 'ok' && (a.rule === 'Posible duplicado' || a.rule === 'Reembolso por corrección') && sent.has(alertKey(a)) && !sent.has(alertKey(a) + '|ok'));
    if (fixed.length) {
      const txt = fixed.slice(0, 8).map(a => `✅ Solucionado · ${a.rule} · ${a.st}${a.op ? ' · ' + a.opName : ''}\n${a.msg}`).join('\n\n');
      if (await tgSend(env, conf.chat, `${conf.name} — ${hhmmAR(now)}\n\n${txt}`)) await env.DB.batch(fixed.map(a => env.DB.prepare('INSERT OR IGNORE INTO ctl_sent (venue, jornada, k, t) VALUES (?, ?, ?, ?)').bind(venue, win.d, alertKey(a) + '|ok', now)));
    }
    if (fresh.length) {
      const lines = fresh.sort((a, b) => SEVN[b.sev] - SEVN[a.sev] || a.t - b.t).slice(0, 8).map(fmtAlert);
      if (fresh.length > 8) lines.push(`…y ${fresh.length - 8} más en el panel`);
      if (await tgSend(env, conf.chat, `⚠️ ${head}\n\n${lines.join('\n\n')}`)) { await markSent(fresh); s.sent += fresh.length; res.enviadas = fresh.length; }
      else res.tgErr = 'no se pudo enviar a Telegram';
    }
    const beat = (+conf.beat || 0) * 60e3;
    if (beat && now - (s.beat || 0) > beat) {
      if (await tgSend(env, conf.chat, `✅ ${head} · monitoreo activo · ${k.orders} pedidos · ${moneyAR(k.amt)} · alertas ${k.alta}/${k.media}/${k.baja}${s.refErr ? ' · sin reembolsos: ' + s.refErr : ''}${s.beatLink === win.d ? '' : link}`)) s.beatLink = win.d; s.beat = now;
    }
    return res;
  } catch (e) {
    res.error = e.message; s.err = e.message; s.errAt = now; return res;
  } finally {
    s.lock = 0; s.res = res; await putState(env, venue, s);
  }
}

async function runAll(env, now = Date.now()) {
  const venues = loadVenues(env) || {};
  if (!env.DB) return [{ error: 'Falta el enlace D1 "DB"' }];
  await ensureSchema(env);
  const out = [];
  for (const [name, v] of Object.entries(venues)) {
    if (!v || !v.key) continue;
    try { out.push(await runVenue(env, name, v, now)); } catch (e) { out.push({ venue: name, error: e.message }); }
  }
  return out;
}

// prueba sin guardar nada: analiza una noche entera (date=AAAA-MM-DD) y devuelve el resumen
async function dryRun(v, date, excl = ['oficina']) {
  const win = jornadaOf(Date.parse(date + 'T15:00:00Z'));
  const seq = await findStartSeq(v, win.from);
  const { orders } = await pullOrders(v, seq, win, excl, 60);
  const refunds = await pullRefunds(v, win.from, win);
  const ops = await loadOps(v);
  const out = ControlEngine.analyze(orders, refunds, ops, {});
  const bySev = s => out.alerts.filter(a => a.sev === s);
  return { jornada: win.d, kpis: out.kpis, ejemplo: [...bySev('alta'), ...bySev('media')].slice(0, 6).map(fmtAlert) };
}

// endpoints /<local>/control/{status,test,dry} (requieren el token del panel)
async function controlRoute(env, venue, v, action, url) {
  const conf = alertsConf(env, venue);
  if (action === 'status') {
    let s = {}; if (env.DB) { try { await ensureSchema(env); s = await getState(env, venue); } catch (e) { s = { err: e.message }; } }
    return { venue, telegram: !!(env.TG_TOKEN && conf.chat), db: !!env.DB, sev: conf.sev, off: !!conf.off, jornada: s.j, pedidos: s.n, ultimaVenta: s.last ? hhmmAR(s.last) : null, ultimaCorrida: s.run ? new Date(s.run).toISOString() : null, enviadas: s.sent || 0, ultimo: s.res || null, reembolsos: s.refErr ? 'error: ' + s.refErr : 'ok' };
  }
  if (action === 'test') return { ok: await tgSend(env, conf.chat, `🧪 Prueba de alertas automáticas — ${conf.name}\nSi ves esto, el servidor puede avisarte aunque no haya ninguna pantalla abierta.`) };
  if (action === 'dry') { const d = url.searchParams.get('date'); if (!/^\d{4}-\d{2}-\d{2}$/.test(d || '')) return { error: 'date=AAAA-MM-DD' }; return dryRun(v, d); }
  return { error: 'acción desconocida' };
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
    // /<local>/control/marks: pedidos marcados como "Controlado" en la pestaña En vivo, compartidos entre pantallas
    //   GET  ?j=AAAA-MM-DD&since=<ms>  -> { marks: [{ id, at, hold, t }], now }   (solo lo cambiado después de since)
    //   POST { j, id, at, hold }         at = hora de la confirmación (null si se devolvió a Por controlar); hold = 1 si se devolvió
    const mk = url.pathname.match(/^\/([a-z0-9_-]+)\/control\/marks$/i);
    if (mk) {
      const venues = loadVenues(env) || {}; const vn = mk[1].toLowerCase(), v = venues[vn];
      if (!v || !v.token) return json(404, { error: 'Local no configurado' }, cors);
      if (!safeEqual(request.headers.get('x-api-key') || '', v.token)) return json(401, { error: 'Token inválido' }, cors);
      if (!env.DB) return json(500, { error: 'Falta el enlace D1 "DB"' }, cors);
      try {
        await ensureSchema(env);
        const now = Date.now();
        if (request.method === 'GET') {
          const j = url.searchParams.get('j') || ''; const since = +url.searchParams.get('since') || 0;
          if (!/^\d{4}-\d{2}-\d{2}$/.test(j)) return json(400, { error: 'j=AAAA-MM-DD' }, cors);
          const { results } = await env.DB.prepare('SELECT id, at, hold, t FROM ctl_marks WHERE venue = ? AND jornada = ? AND t > ? ORDER BY t LIMIT 5000').bind(vn, j, since).all();
          return json(200, { marks: results || [], now }, cors);
        }
        if (request.method === 'POST') {
          let b; try { b = await request.json(); } catch { return json(400, { error: 'JSON inválido' }, cors); }
          const list = Array.isArray(b.marks) ? b.marks : [b];
          if (!/^\d{4}-\d{2}-\d{2}$/.test(b.j || '') || !list.length || list.length > 200) return json(400, { error: 'datos inválidos' }, cors);
          const st = [];
          for (const x of list) {
            if (typeof x.id !== 'string' || !x.id || x.id.length > 64) return json(400, { error: 'id inválido' }, cors);
            st.push(env.DB.prepare('INSERT INTO ctl_marks (venue, jornada, id, at, hold, t) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(venue, jornada, id) DO UPDATE SET at = excluded.at, hold = excluded.hold, t = excluded.t')
              .bind(vn, b.j, x.id, x.at == null ? null : Math.round(+x.at) || null, x.hold ? 1 : 0, now));
          }
          // limpieza: se guardan solo las últimas jornadas
          const old = new Date(Date.parse(b.j + 'T00:00:00Z') - 3 * 864e5).toISOString().slice(0, 10);
          st.push(env.DB.prepare('DELETE FROM ctl_marks WHERE venue = ? AND jornada < ?').bind(vn, old));
          await env.DB.batch(st);
          return json(200, { ok: true, t: now }, cors);
        }
        return json(405, { error: 'Método no permitido' }, cors);
      } catch (e) { return json(500, { error: e.message }, cors); }
    }
    if (request.method !== 'GET') return json(405, { error: 'Solo lectura (GET)' }, cors);

    // /<local>/control/<acción>: estado y prueba de las alertas automáticas
    const c = url.pathname.match(/^\/([a-z0-9_-]+)\/control\/(status|test|dry)$/i);
    if (c) {
      const venues = loadVenues(env) || {}; const v = venues[c[1].toLowerCase()];
      if (!v || !v.token) return json(404, { error: 'Local no configurado' }, cors);
      if (!safeEqual(request.headers.get('x-api-key') || '', v.token)) return json(401, { error: 'Token inválido' }, cors);
      try { return json(200, await controlRoute(env, c[1].toLowerCase(), v, c[2].toLowerCase(), url), cors); }
      catch (e) { return json(500, { error: e.message }, cors); }
    }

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

  // Cron Trigger (cada minuto): alertas automáticas a Telegram
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runAll(env, event.scheduledTime || Date.now()).then(r => console.log(JSON.stringify(r))));
  },
};
