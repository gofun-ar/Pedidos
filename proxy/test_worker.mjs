// Pruebas del Worker con D1 simulado (SQLite en memoria) y Easygoband simulado. No toca nada real.
//   node proxy/test_worker.mjs
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import worker from './worker.js';

const db = new DatabaseSync(':memory:');
const stmt = sql => ({ sql, args: [], bind(...a) { const n = stmt(sql); n.args = a; return n; },
  async run() { db.prepare(sql).run(...this.args); return {}; },
  async first() { return db.prepare(sql).get(...this.args) || null; },
  async all() { return { results: db.prepare(sql).all(...this.args) }; } });
const DB = { prepare: stmt, async batch(list) { for (const s of list) await s.run(); return []; } };

let up2 = null;      // respuesta simulada propia de una prueba
const upstream = []; // llamadas que el Worker hace a Easygoband
globalThis.fetch = async (u, o = {}) => {
  upstream.push({ url: String(u), key: (o.headers || {})['x-api-key'] });
  if (up2) return up2(String(u));
  return new Response(JSON.stringify({ data: [], transactions: [], event: { id: 1 } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

const ENV = { VENUES: JSON.stringify({ jet: { key: 'KEY_JET', token: 'TOK_JET' } }), VENUE_SAMSARA: JSON.stringify({ key: 'KEY_SAM', token: 'TOK_SAM' }), DB, ADMIN_TOKEN: 'ADM', ALLOWED_ORIGINS: 'https://gofun-ar.github.io' };
const call = (path, { method = 'GET', key, body, env = ENV, origin } = {}) => worker.fetch(new Request('https://w.test' + path, { method, headers: Object.assign({}, key ? { 'x-api-key': key } : {}, origin ? { Origin: origin } : {}, body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined }), env);
const j = async r => ({ status: r.status, body: await r.json().catch(() => null) });
let n = 0; const ok = (name, fn) => fn().then(() => { n++; console.log('✓', name); }, e => { console.error('✗', name, '\n  ', e.message); process.exitCode = 1; });

await ok('health', async () => { const r = await j(await call('/health')); assert.equal(r.status, 200); });

await ok('local existente (VENUES): token malo 401, token bueno pasa con la key real', async () => {
  assert.equal((await call('/jet/ego/devices/configuration', { key: 'malo' })).status, 401);
  upstream.length = 0;
  assert.equal((await call('/jet/ego/devices/configuration', { key: 'TOK_JET' })).status, 200);
  assert.equal(upstream[0].key, 'KEY_JET');
});
await ok('local VENUE_<LOCAL> (secreto aparte) funciona', async () => {
  upstream.length = 0;
  assert.equal((await call('/samsara/ego/devices/configuration', { key: 'TOK_SAM' })).status, 200);
  assert.equal(upstream[0].key, 'KEY_SAM');
});
await ok('origen no autorizado sigue rechazado', async () => { assert.equal((await call('/jet/ego/devices/configuration', { key: 'TOK_JET', origin: 'https://malo.example' })).status, 403); });

await ok('el intermediario devuelve solo los campos permitidos', async () => {
  const S = 'SECRETO', full = {
    operators: [{ id: 'o1', name: 'Ana', surname: 'Ruiz', pin: S, tag_id: S, profile_id: 3, station_id: 7, nuevo: S }],
    configuration: { event: { id: 60, name: 'Jet', totp_secret: S, attachment: S }, catalogs: [{ id: 1, products: [{ id: 5, vat: { id: 67 } }], invitations: [{ id: 72, token_id: 76, name: 'RRPP' }] }],
      profiles: [{ id: 3, name: 'Venta', configuration: S }], stations: [{ id: 7, name: 'Barra 1', type: 'POS' }], payment_methods: [{ id: 9, name: 'Tarjeta', type: 'CARD', configuration: { client_credential: S, authorization_code: S } }], otra: S },
    user: { user: { id: 'u1', name: 'Box 1', surname: null, email: S, document: S, phone_number: S, tag_id: S, pin: S, public_seed: S }, balance: { prepay: 1 }, tickets: [S] } };
  const get = p => call(p, { key: 'TOK_JET' }).then(r => r.text());
  try {
    up2 = u => Response.json(u.includes('/user/') ? full.user : u.endsWith('operators') ? full.operators : full.configuration);
    const o = await get('/jet/ego/devices/operators'), c = await get('/jet/ego/devices/configuration'), us = await get('/jet/tk/user/u1');
    for (const x of [o, c, us]) assert.ok(!x.includes(S), x);
    assert.deepEqual(JSON.parse(o), [{ id: 'o1', name: 'Ana', surname: 'Ruiz', profile_id: 3, station_id: 7 }]);
    assert.equal(JSON.parse(c).catalogs[0].products[0].vat.id, 67); assert.equal(JSON.parse(c).catalogs[0].invitations[0].token_id, 76); assert.equal(JSON.parse(c).event.id, 60);
    assert.deepEqual(JSON.parse(us), { user: { id: 'u1', name: 'Box 1', surname: null } });
    up2 = () => new Response(S, { status: 200 });   // no es JSON
    let r = await call('/jet/ego/devices/operators', { key: 'TOK_JET' }); assert.equal(r.status, 502); assert.ok(!(await r.text()).includes(S));
    up2 = () => new Response(S, { status: 504 });
    r = await call('/jet/tk/user/u1', { key: 'TOK_JET' }); assert.equal(r.status, 504); assert.ok(!(await r.text()).includes(S));
  } finally { up2 = null; }
});

await ok('kds/state: auth, alta, lectura incremental, pending, validaciones', async () => {
  assert.equal((await call('/jet/kds/state', { key: 'malo' })).status, 401);
  assert.equal((await call('/nada/kds/state', { key: 'x' })).status, 404);
  const t0 = Date.now();
  let r = await j(await call('/jet/kds/state', { method: 'POST', key: 'TOK_JET', body: { states: [{ id: 'a', st: 'served', at: t0 - 5000, seen: t0 - 9000 }, { id: 'b', st: 'refunded', at: t0 - 4000 }] } }));
  assert.equal(r.status, 200);
  r = await j(await call('/jet/kds/state?since=0', { key: 'TOK_JET' }));
  assert.deepEqual(r.body.states.map(x => x.id + ':' + x.st).sort(), ['a:served', 'b:refunded']);
  assert.equal(r.body.states.find(x => x.id === 'a').seen, t0 - 9000);
  const cursor = r.body.now;
  await new Promise(z => setTimeout(z, 5));
  await call('/jet/kds/state', { method: 'POST', key: 'TOK_JET', body: { states: [{ id: 'a', st: 'pending', at: Date.now() }] } });
  r = await j(await call('/jet/kds/state?since=' + cursor, { key: 'TOK_JET' }));
  assert.deepEqual(r.body.states.map(x => x.id + ':' + x.st), ['a:pending']);
  assert.equal((await call('/jet/kds/state', { method: 'POST', key: 'TOK_JET', body: { states: [{ id: 'z', st: 'raro' }] } })).status, 400);
  assert.equal((await call('/jet/kds/state', { method: 'POST', key: 'TOK_JET', body: { states: [] } })).status, 400);
});
await ok('kds/state: cada local ve solo lo suyo', async () => {
  await call('/samsara/kds/state', { method: 'POST', key: 'TOK_SAM', body: { states: [{ id: 'solo-sam', st: 'served', at: Date.now() }] } });
  const r = await j(await call('/jet/kds/state?since=0', { key: 'TOK_JET' }));
  assert.ok(!r.body.states.some(x => x.id === 'solo-sam'));
});
await ok('kds/state: se limpia lo de más de 3 días', async () => {
  db.prepare("INSERT INTO kds_state (venue, id, st, at, seen, auto, t) VALUES ('jet','viejo','served',1,NULL,0,?)").run(Date.now() - 4 * 864e5);
  await call('/jet/kds/state', { method: 'POST', key: 'TOK_JET', body: { states: [{ id: 'c', st: 'served', at: Date.now() }] } });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM kds_state WHERE id='viejo'").get().n, 0);
});

await ok('kds/state: el archivado automático no se guarda ni se devuelve, y se limpia lo que dejó el código anterior', async () => {
  db.prepare("INSERT INTO kds_state (venue, id, st, at, seen, auto, t) VALUES ('jet','viejo-auto','served',1,NULL,1,?)").run(Date.now());
  let r = await j(await call('/jet/kds/state?since=0', { key: 'TOK_JET' }));
  assert.ok(!r.body.states.some(x => x.id === 'viejo-auto'), 'GET no devuelve automáticas');
  r = await j(await call('/jet/kds/state', { method: 'POST', key: 'TOK_JET', body: { states: [{ id: 'auto-nuevo', st: 'served', at: Date.now(), auto: 1 }, { id: 'manual-nuevo', st: 'served', at: Date.now() }] } }));
  assert.equal(r.status, 200);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM kds_state WHERE id='auto-nuevo'").get().n, 0, 'POST ignora automáticas');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM kds_state WHERE id='manual-nuevo'").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM kds_state WHERE auto = 1").get().n, 0, 'se borró lo automático anterior');
  r = await j(await call('/jet/kds/state', { method: 'POST', key: 'TOK_JET', body: { states: [{ id: 'solo-auto', st: 'served', at: 1, auto: 1 }] } }));
  assert.equal(r.status, 200, 'un lote solo de automáticas no falla');
});
await ok('admin/venues: sin token 401; sin ENC_KEY el alta da 503', async () => {
  assert.equal((await call('/todos/admin/venues', { key: 'malo' })).status, 401);
  assert.equal((await call('/todos/admin/venues', { method: 'POST', key: 'ADM', body: { slug: 'nuevo', key: 'K' } })).status, 503);
});
const ENV2 = Object.assign({}, ENV, { ENC_KEY: 'frase-larga-y-secreta-de-prueba' });
let token;
await ok('admin/venues: alta con key cifrada en D1, token generado', async () => {
  let r = await j(await call('/todos/admin/venues', { method: 'POST', key: 'ADM', env: ENV2, body: { slug: 'Boliche2', name: 'Boliche Dos', key: 'KEY_REAL_B2', chat: '-100123, -100456', stationIds: [11, 12, 'x', -3], pollSec: 6 } }));
  assert.equal(r.status, 200, JSON.stringify(r.body)); token = r.body.token;
  assert.match(token, /^[0-9a-f]{48}$/); assert.equal(r.body.slug, 'boliche2');
  const row = db.prepare("SELECT * FROM venues WHERE slug='boliche2'").get();
  assert.ok(!row.key_enc.includes('KEY_REAL_B2'), 'la key no debe quedar en claro');
  assert.equal(row.chat, '-100123,-100456'); assert.equal(row.stations, '[11,12]');
});
await ok('admin/venues: el local nuevo funciona (proxy con la key descifrada, /config, kds)', async () => {
  upstream.length = 0;
  assert.equal((await call('/boliche2/ego/devices/orders', { key: token, env: ENV2 })).status, 200);
  assert.equal(upstream[0].key, 'KEY_REAL_B2');
  assert.equal((await call('/boliche2/ego/devices/orders', { key: 'malo', env: ENV2 })).status, 401);
  const c = await j(await call('/boliche2/config', { env: ENV2 }));
  assert.equal(c.status, 200); assert.equal(c.body.apiKey, token); assert.deepEqual(c.body.stationIds, [11, 12]);
  assert.equal(c.body.apiUrl, 'https://w.test/boliche2/ego');
  assert.equal((await call('/boliche2/kds/state?since=0', { key: token, env: ENV2 })).status, 200);
  assert.equal((await call('/jet/config', { env: ENV2 })).status, 404, 'los locales fijos no exponen /config');
});
await ok('admin/venues: editar sin key conserva la key; no se pisan locales fijos; listar; baja', async () => {
  let r = await j(await call('/todos/admin/venues', { method: 'POST', key: 'ADM', env: ENV2, body: { slug: 'boliche2', name: 'Boliche 2', stationIds: [11] } }));
  assert.equal(r.status, 200); assert.equal(r.body.token, token);
  upstream.length = 0; await call('/boliche2/ego/devices/orders', { key: token, env: ENV2 }); assert.equal(upstream[0].key, 'KEY_REAL_B2');
  assert.equal((await call('/todos/admin/venues', { method: 'POST', key: 'ADM', env: ENV2, body: { slug: 'jet', key: 'x' } })).status, 409);
  assert.equal((await call('/todos/admin/venues', { method: 'POST', key: 'ADM', env: ENV2, body: { slug: 'a', key: 'x' } })).status, 400);
  r = await j(await call('/todos/admin/venues', { key: 'ADM', env: ENV2 }));
  assert.deepEqual(r.body.locales.map(x => x.slug + ':' + x.origen).sort(), ['boliche2:D1', 'jet:secreto', 'samsara:secreto']);
  assert.ok(!JSON.stringify(r.body).includes('KEY_REAL_B2'));
  assert.equal((await call('/todos/admin/venues?slug=boliche2', { method: 'DELETE', key: 'ADM', env: ENV2 })).status, 200);
  assert.equal((await call('/boliche2/ego/devices/orders', { key: token, env: ENV2 })).status, 404);
});
await ok('si D1 falla (y la caché venció), los locales fijos siguen andando y los de D1 dejan de verse sin romper nada', async () => {
  const roto = { prepare() { throw new Error('D1 caído'); }, async batch() { throw new Error('D1 caído'); } };
  const real = Date.now; Date.now = () => real() + 120000; // vence la caché de 30 s
  try {
    upstream.length = 0;
    const r = await call('/jet/ego/devices/configuration', { key: 'TOK_JET', env: Object.assign({}, ENV2, { DB: roto }) });
    assert.equal(r.status, 200); assert.equal(upstream[0].key, 'KEY_JET');
    const r2 = await call('/samsara/ego/devices/configuration', { key: 'TOK_SAM', env: Object.assign({}, ENV2, { DB: roto }) });
    assert.equal(r2.status, 200);
  } finally { Date.now = real; }
});

await ok('cron: corre con locales fijos y de D1 sin romperse', async () => {
  await call('/todos/admin/venues', { method: 'POST', key: 'ADM', env: ENV2, body: { slug: 'boliche3', key: 'K3' } });
  const out = []; await worker.scheduled({ scheduledTime: Date.now() }, ENV2, { waitUntil: p => out.push(p) }); await Promise.all(out);
});
console.log(process.exitCode ? '\nHAY FALLAS' : `\nTodo bien (${n} pruebas)`);
