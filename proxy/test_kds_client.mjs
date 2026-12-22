// Dos "pantallas" (cada una con su estado y su localStorage) hablando con el Worker real sobre D1 simulado.
//   node proxy/test_kds_client.mjs
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import worker from './worker.js';

const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const a = html.indexOf('const kds = {'), b = html.indexOf('function pruneServed()');
assert.ok(a > 0 && b > a, 'no se encontró el módulo de sincronización');
const code = html.slice(a, b);

const db = new DatabaseSync(':memory:');
const stmt = sql => ({ sql, args: [], bind(...x) { const n = stmt(sql); n.args = x; return n; },
  async run() { db.prepare(sql).run(...this.args); return {}; }, async first() { return db.prepare(sql).get(...this.args) || null; },
  async all() { return { results: db.prepare(sql).all(...this.args) }; } });
const ENV = { VENUES: JSON.stringify({ jet: { key: 'K', token: 'TOK' } }), DB: { prepare: stmt, async batch(l) { for (const s of l) await s.run(); return []; } } };
let down = false;
const wfetch = async (u, o = {}) => { if (down) throw new Error('sin red'); return worker.fetch(new Request(u, o), ENV); };

function screen(name, url = 'https://w.test/jet/ego') {
  const store = {};
  const localStorage = { setItem: (k, v) => { store[k] = v; }, getItem: k => store[k] ?? null };
  const state = { config: { url, apiKey: 'TOK', mode: 'live' }, servedMap: {}, refundedMap: {}, knownOrders: {}, orders: [] };
  let renders = 0;
  const LS = { SERVED: name + '.served', REFUNDED: name + '.refunded' };
  const f = new Function('state', 'LS', 'localStorage', 'fetch', 'render', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout',
    code + '\nreturn { kds, kdsSetup, kdsSync, kdsStart, kdsApply, kdsDiff, kdsStatusText, saveServed(){ localStorage.setItem(LS.SERVED, JSON.stringify(state.servedMap)); kdsQueue(); } };');
  const api = f(state, LS, localStorage, wfetch, () => { renders++; }, () => 0, () => {}, (fn) => 0, () => {});
  return Object.assign(api, { state, store, renders: () => renders });
}
let n = 0; const ok = async (t, fn) => { try { await fn(); n++; console.log('✓', t); } catch (e) { console.error('✗', t, '\n  ', e.stack.split('\n').slice(0, 3).join('\n')); process.exitCode = 1; } };

const A = screen('A'), B = screen('B');
for (const s of [A, B]) { for (const id of ['1', '2', '3']) s.state.knownOrders[id] = { _kds_seen_at: 1000 }; await s.kdsStart(); }

await ok('lo servido en A aparece en B', async () => {
  A.state.servedMap['1'] = { at: 5000 }; await A.kdsSync();
  await B.kdsSync();
  assert.equal(B.state.servedMap['1'].at, 5000); assert.ok(B.renders() > 0);
  assert.ok(B.store['B.served'].includes('"1"'), 'queda en localStorage para sobrevivir un reinicio');
});
await ok('reembolso en B pasa a A y saca el servido', async () => {
  delete B.state.servedMap['1']; B.state.refundedMap['1'] = { at: 6000 }; await B.kdsSync(); await A.kdsSync();
  assert.ok(A.state.refundedMap['1']); assert.ok(!A.state.servedMap['1']);
});
await ok('volver a Pendientes en A se propaga', async () => {
  delete A.state.refundedMap['1']; await A.kdsSync(); await B.kdsSync();
  assert.ok(!B.state.refundedMap['1'] && !B.state.servedMap['1']);
});
await ok('el auto-archivado NO se sube ni se copia entre pantallas', async () => {
  A.state.servedMap['2'] = { at: 7000, auto: true }; await A.kdsSync(); await B.kdsSync();
  assert.equal(db.prepare("SELECT COUNT(*) n FROM kds_state WHERE id='2'").get().n, 0, 'no debe llegar al servidor');
  assert.ok(!B.state.servedMap['2']);
  // filas automáticas que ya existen en el servidor (de pantallas con el código anterior) tampoco se copian
  const now = Date.now();
  for (let i = 0; i < 300; i++) db.prepare("INSERT INTO kds_state (venue, id, st, at, seen, auto, t) VALUES ('jet', ?, 'served', ?, NULL, 1, ?)").run('old' + i, 1, now);
  await B.kdsSync();
  assert.ok(!Object.keys(B.state.servedMap).some(k => k.startsWith('old')), 'no deben llenar el localStorage');
  A.state.servedMap['2'] = { at: 7000 }; A.state.knownOrders['2'] = { _kds_seen_at: 1000 }; await A.kdsSync();   // marcado a mano sí viaja
});
await ok('se manda cuándo vio el pedido la pantalla (métricas de preparación)', async () => {
  const r = db.prepare("SELECT seen FROM kds_state WHERE id='2'").get(); assert.equal(r.seen, 1000);
});
await ok('limpieza local por antigüedad NO reabre pedidos en las otras pantallas', async () => {
  delete A.state.servedMap['2']; delete A.state.knownOrders['2'];   // lo que hace pruneServed
  await A.kdsSync(); await B.kdsSync();
  assert.ok(B.state.servedMap['2'], 'B lo sigue teniendo servido');
});
await ok('pantalla que arranca tarde recibe todo el estado antes de mostrar nada', async () => {
  const C = screen('C'); for (const id of ['1', '2', '3']) C.state.knownOrders[id] = {}; await C.kdsStart();
  assert.ok(C.state.servedMap['2']);
});
await ok('un cambio local sin enviar gana sobre lo viejo del servidor', async () => {
  B.state.servedMap['3'] = { at: 9000 };          // marcado en B, todavía sin enviar
  A.state.servedMap['3'] = { at: 8000 }; await A.kdsSync();
  await B.kdsSync();                               // empuja primero lo propio
  await A.kdsSync();
  assert.equal(A.state.servedMap['3'].at, 9000);
});
await ok('sin red: nada se rompe, queda marcado y se recupera después', async () => {
  down = true; A.state.servedMap['1'] = { at: 11000 }; await A.kdsSync();
  assert.equal(A.kds.ok, false); assert.ok(A.state.servedMap['1']);
  down = false; await A.kdsSync(); await B.kdsSync();
  assert.equal(B.state.servedMap['1'].at, 11000);
});
await ok('apiUrl directa a Easygoband (sin Worker): sincronización apagada, todo igual que antes', async () => {
  const D = screen('D', 'https://api-ego.easygoband.com/prod-v2'); await D.kdsStart();
  assert.equal(D.kds.on, false); assert.match(D.kdsStatusText(), /solo en esta pantalla/);
});
await ok('Worker viejo sin /kds/state (404): se apaga sola y no molesta', async () => {
  const E = screen('E'); const old = ENV.DB; ENV.DB = { prepare() { throw new Error('x'); } };
  const real = wfetch; E.kdsSetup();
  await E.kdsSync(); ENV.DB = old;
  assert.ok(E.kds.ok === false || E.kds.on === false);
});
console.log(process.exitCode ? '\nHAY FALLAS' : `\nTodo bien (${n} pruebas)`);
