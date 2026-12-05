// Repite la noche de La Mágica 3/10 minuto a minuto contra el Worker (D1 simulado con SQLite, Telegram simulado)
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import worker from './worker.js';
const D = JSON.parse(fs.readFileSync('../ctl/data/lm_1003.json'));
const orders = D.orders.sort((a, b) => a.sequence - b.sequence);
let mx = 0; for (const o of orders) { mx = Math.max(mx, Date.parse(o.created_at)); o._rx = mx; } // hora de llegada aprox. al servidor
const _log = console.log; console.log = (...a) => { if (typeof a[0] === 'string' && a[0].startsWith('[{')) return; _log(...a); };
const tx = D.refunds.sort((a, b) => a.notified.localeCompare(b.notified));
let SIM = 0; const tg = []; let upCalls = 0;
// D1 mínimo
const db = new DatabaseSync(':memory:');
const stmt = (sql) => { const o = { sql, args: [], bind(...a) { const n = stmt(sql); n.args = a; return n; },
  async run() { db.prepare(sql).run(...this.args); return {}; }, async first() { return db.prepare(sql).get(...this.args) || null; }, async all() { return { results: db.prepare(sql).all(...this.args) }; } }; return o; };
const DB = { prepare: stmt, async batch(list) { for (const s of list) await s.run(); return []; } };
globalThis.fetch = async (u, o = {}) => {
  const url = new URL(u); const J = b => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } });
  if (url.host === 'api.telegram.org') { tg.push({ at: SIM, ...JSON.parse(o.body) }); return J({ ok: true }); }
  upCalls++;
  if (url.pathname.endsWith('/devices/orders')) {
    const seq = +url.searchParams.get('sequence'), lim = +url.searchParams.get('limit');
    const avail = orders.filter(x => x.sequence > seq && x._rx <= SIM);
    return J({ data: avail.slice(0, lim), meta: { has_next: avail.length > lim } });
  }
  if (url.pathname.endsWith('/devices/operators')) return J(D.ops);
  if (url.pathname.endsWith('/transactions')) {
    const since = Date.parse(url.searchParams.get('notified_since')), off = +url.searchParams.get('offset');
    const avail = tx.filter(t => Date.parse(t.notified) >= since && Date.parse(t.notified) <= SIM);
    return J({ transactions: avail.slice(off, off + 1000) });
  }
  return new Response('?', { status: 404 });
};
const env = { DB, VENUES: JSON.stringify({ lamagica: { key: 'K', token: 'T' } }), TG_TOKEN: 'x', TG_CHAT: '-1', ALERTS: process.env.ALERTS || '{"*":{"sev":"alta","beat":60}}' };
const start = Date.parse(process.env.FROM || '2026-10-03T23:00:00Z'), end = Date.parse('2026-10-04T10:00:00Z');
let cpuMax = 0, cpuSum = 0, runs = 0;
for (SIM = start; SIM <= end; SIM += 60e3) {
  const t0 = performance.now();
  await worker.scheduled({ scheduledTime: SIM }, env, { waitUntil: p => p });
  await new Promise(r => setTimeout(r, 0));
  const dt = performance.now() - t0; cpuMax = Math.max(cpuMax, dt); cpuSum += dt; runs++;
}
const st = JSON.parse(db.prepare('SELECT data FROM ctl_state').get().data);
console.log('corridas', runs, 'ms prom', (cpuSum / runs).toFixed(0), 'ms máx', cpuMax.toFixed(0), 'consultas upstream', upCalls);
console.log('estado', { n: st.n, sent: st.sent, res: st.res });
console.log('mensajes Telegram', tg.length, 'alertas', tg.filter(m => m.text.startsWith('⚠️')).length, 'latidos', tg.filter(m => m.text.startsWith('✅')).length);
const hh = t => new Date(t - 3 * 3600e3).toISOString().slice(11, 16);
for (const m of tg.filter(m => process.env.BEATS || !m.text.startsWith('✅')).slice(0, +(process.env.SHOW || 6))) console.log('---', hh(m.at), '\n' + m.text.slice(0, 600));
console.log('chunks', db.prepare('SELECT kind, count(*) n, sum(length(data)) b FROM ctl_chunks GROUP BY kind').all());
