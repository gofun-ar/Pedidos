// Pruebas del cambio automático de catálogo de Samsara (evento 502). Gofun y Telegram simulados: no toca nada real.
//   node proxy/test_catalog.mjs
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import worker from './worker.js';

const db = new DatabaseSync(':memory:');
const stmt = sql => ({ sql, args: [], bind(...a) { const n = stmt(sql); n.args = a; return n; },
  async run() { db.prepare(sql).run(...this.args); return {}; }, async first() { return db.prepare(sql).get(...this.args) || null; }, async all() { return { results: db.prepare(sql).all(...this.args) }; } });
const DB = { prepare: stmt, async batch(list) { for (const s of list) await s.run(); return []; } };

const AFTER = 2947, NOCHE = 2948, ST = [4370, 4351, 4350, 4349, 4348];
let stations, catalogs, puts, tg, calls, breakPut;
const mk = (id, cat, extra = {}) => ({ id, name: 'Barra ' + id, type: 'POS', event_id: 502, zone: null, zone_in: null, zone_out: null, recharge_concepts: id === 4350 ? ['CASH', 'CARD'] : null, catalog: { id: cat, name: cat === AFTER ? 'After' : 'Noche' }, payment_method_ids: [1419, 1420, 1421, 1422], discounts: id === 4350 ? [{ id: 49 }, { id: 50 }] : [], allowed_access_group_ids: [], default_topup_amounts: null, hidden: false, ...extra });
const reset = (cat = AFTER) => { stations = Object.fromEntries(ST.map(i => [i, mk(i, cat)])); catalogs = [{ id: AFTER, name: 'After', event_id: 502 }, { id: NOCHE, name: 'Noche', event_id: 502 }, { id: 2949, name: 'Admin', event_id: 502 }]; puts = []; tg = []; calls = []; breakPut = null; try { db.exec("DELETE FROM ctl_state WHERE venue = 'sys-catalogos'"); } catch {} };
const J = (b, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } });
globalThis.fetch = async (u, o = {}) => {
  const url = new URL(u), m = o.method || 'GET'; if (url.host === 'api-gofun.go-fun.cloud') calls.push(m + ' ' + url.pathname + ' key=' + (o.headers || {})['x-api-key']);
  if (url.host === 'api.telegram.org') { tg.push(JSON.parse(o.body).text); return J({ ok: true }); }
  if (url.host !== 'api-gofun.go-fun.cloud') return J({ data: [] }); // alertas de pedidos (otro módulo): no es de esta prueba
  let x;
  if ((x = url.pathname.match(/\/backoffice\/stations\/(\d+)$/))) {
    const s = stations[x[1]]; if (!s) return J({}, 404);
    if (m === 'GET') return J(s);
    const b = JSON.parse(o.body); puts.push(b);
    if (breakPut) breakPut(s, b); else s.catalog = { id: b.catalog_id, name: b.catalog_id === AFTER ? 'After' : 'Noche' };
    return new Response(null, { status: 204 });
  }
  if (url.pathname.endsWith('/events/502/catalogs')) return J(catalogs);
  return J({}, 404);
};
const ENV = () => ({ DB, GOFUN_API_KEY: 'K_OK', ADMIN_TOKEN: 'ADM', TG_TOKEN: 'tg', TG_CHAT: '-1', VENUE_SAMSARA: JSON.stringify({ key: 'x', token: 'y', name: 'Samsara' }) });
const run = (iso, env = ENV()) => { const out = []; return worker.scheduled({ scheduledTime: Date.parse(iso) }, env, { waitUntil: p => out.push(p) }), Promise.all(out); };
const cat = i => stations[i].catalog.id;
let n = 0; const ok = (name, fn) => fn().then(() => { n++; console.log('✓', name); }, e => { console.error('✗', name, '\n  ', e.message); process.exitCode = 1; });

await ok('00:00 BA (03:00Z): pasa las 5 estaciones a Noche, con el mismo cuerpo del panel y aviso a Telegram', async () => {
  reset(AFTER); await run('2026-12-27T03:00:00Z');
  assert.deepEqual(ST.map(cat), ST.map(() => NOCHE)); assert.equal(puts.length, 5);
  const p = puts.find(x => x.id === 4350);
  assert.deepEqual(p, { event_id: 502, id: 4350, name: 'Barra 4350', type: 'POS', zone_id: null, zone_in_id: null, zone_out_id: null, recharge_concepts: ['CASH', 'CARD'], catalog_id: NOCHE, payment_method_ids: [1419, 1420, 1421, 1422], discount_ids: [49, 50], allowed_access_group_ids: null, default_topup_amounts: null });
  assert.ok(calls.length && calls.every(c => c.endsWith('key=K_OK'))); assert.equal(tg.length, 1); assert.match(tg[0], /Noche/);
});
await ok('reintentos del mismo tramo: no vuelve a escribir (ya aplicado)', async () => { puts.length = 0; await run('2026-12-27T03:01:00Z'); await run('2026-12-27T03:10:00Z'); assert.equal(puts.length, 0); });
await ok('12:00 BA (15:00Z): pasa a After', async () => { await run('2026-12-27T15:00:00Z'); assert.deepEqual(ST.map(cat), ST.map(() => AFTER)); assert.match(tg.at(-1), /After/); });
await ok('fuera de la ventana (03:45 BA) no toca nada, aunque esté "mal": respeta cambios manuales', async () => {
  reset(AFTER); await run('2026-12-27T06:45:00Z'); assert.equal(puts.length, 0); assert.equal(cat(4348), AFTER);
});
await ok('si una estación ya está en el catálogo correcto no se escribe', async () => {
  reset(AFTER); stations[4351].catalog = { id: NOCHE, name: 'Noche' }; await run('2026-12-27T03:05:00Z'); assert.equal(puts.length, 4); assert.ok(!puts.some(p => p.id === 4351));
});
await ok('estación de otro evento: no se escribe en esa y se avisa', async () => {
  reset(AFTER); stations[4349].event_id = 777; await run('2026-12-27T03:00:00Z');
  assert.ok(!puts.some(p => p.id === 4349)); assert.equal(cat(4349), AFTER); assert.ok(tg.some(t => t.startsWith('⚠️') && t.includes('4349')));
});
await ok('si la verificación falla restaura el catálogo y avisa una sola vez por tramo', async () => {
  reset(AFTER);
  breakPut = (s, b) => { s.catalog = { id: b.catalog_id }; if (b.catalog_id === NOCHE) s.hidden = true; };
  await run('2026-12-27T03:00:00Z'); await run('2026-12-27T03:01:00Z');
  assert.equal(tg.filter(t => t.startsWith('⚠️')).length, 1); assert.ok(puts.some(p => p.catalog_id === AFTER));
});
await ok('si el catálogo "Noche" ya no se llama Noche, no escribe nada', async () => {
  reset(AFTER); catalogs[1].name = 'Otro'; await run('2026-12-27T03:00:00Z'); assert.equal(puts.length, 0); assert.ok(tg[0].startsWith('⚠️'));
});
await ok('sin GOFUN_API_KEY no hace ninguna llamada', async () => { reset(AFTER); const e = ENV(); delete e.GOFUN_API_KEY; await run('2026-12-27T03:00:00Z', e); assert.equal(calls.length, 0); });
const call = (method, body, key = 'ADM', env = ENV()) => worker.fetch(new Request('https://w.test/todos/catalogos', { method, headers: { 'x-api-key': key }, body: body ? JSON.stringify(body) : undefined }), env);
await ok('/todos/catalogos: exige ADMIN_TOKEN; GET no escribe; POST solo estaciones y catálogos permitidos', async () => {
  reset(AFTER);
  assert.equal((await call('GET', null, 'malo')).status, 401);
  const g = await call('GET'); assert.equal(g.status, 200); assert.equal(puts.length, 0); assert.equal((await g.json()).estaciones.length, 5);
  assert.equal((await call('POST', { estacion: 4366, catalogo: NOCHE })).status, 400);
  assert.equal((await call('POST', { estacion: 4370, catalogo: 2949 })).status, 400);
  const r = await call('POST', { estacion: 4370, catalogo: NOCHE }); assert.equal(r.status, 200); assert.equal(cat(4370), NOCHE); assert.equal(puts.length, 1); assert.equal(cat(4348), AFTER);
});
console.log(n + ' pruebas');
