// Categoría por IVA y subtotales por producto de Gestión de Pedidos (index.html).
//   node proxy/test_kds_iva.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const cut = (from, to) => { const a = html.indexOf(from), b = html.indexOf(to, a); assert.ok(a > 0 && b > a, from); return html.slice(a, b); };
const code = cut('async function fetchCatalog()', 'async function fetchTransactionsFromAPI()') + cut('function slimTransaction(t)', '  // Acumular en knownOrders')
  + cut('function vatIdOfLine(', '/* ===========================\n   MOCK DATA'.replace(/\n/g, html.includes('\r\n') ? '\r\n' : '\n')) + cut('function aggregateProducts(', '  const rows = [...map.entries()]') + 'return { map, totalAmount }; }';
export function kds(config, resp) {
  const state = { config: { categories: { comida: true, bebida: true, otros: true }, ...config }, catalogMap: {} };
  const f = new Function('state', 'apiGet', 'saveCatalog', 'getOperatorName', 'DEFAULT_CONFIG', 'console', code + '\nreturn { state, fetchCatalog, slimTransaction, normalizeTransaction, applyCategoryFilter, aggregateProducts };');
  return f(state, async () => resp, () => {}, () => '', {}, { log() {}, warn(...a) { throw new Error(a.join(' ')); } });
}
const L = (id, item, name, quantity, price, x = {}) => ({ id, item_id: item, name, quantity, price, value: null, item_entity: 'PRODUCT', parent_order_line_id: null, ...x });
const TAX = (id, vat, padre) => ({ id, item_id: vat, name: 'IVA', quantity: 1, price: 1, value: 21, item_entity: 'TAX', parent_order_line_id: padre });
const k = kds({ foodVatId: 246, drinkVatId: 228 }, { catalogs: [{ products: [{ id: 1, vat: { id: 228 } }], categories: [{ products: [{ id: 2, vat: { id: 246 } }, { id: 3, vat: null }] }] }] });
await k.fetchCatalog();
const o = k.normalizeTransaction(k.slimTransaction({ id: 'x', order_payments: [{ amount: 61000 }], order_lines: [
  L('a', 1, 'Corona', 4, 9000), TAX('a1', 228, 'a'), L('b', 2, 'Pizza', 1, 20000), L('b1', 50, 'Extra queso', 1, 5000, { parent_order_line_id: 'b' }), L('c', 3, 'Sin IVA', 1, 0), L('d', 99, 'Nuevo', 1, 0), TAX('d1', 246, 'd')] }));
assert.deepEqual(o.products.map(p => p.category), ['bebida', 'comida', 'otros', 'comida']);
const { map, totalAmount } = k.aggregateProducts([o]);
assert.equal(map.get('Corona').subtotal, 36000); assert.equal(map.get('Pizza').subtotal, 25000);
assert.equal([...map.values()].reduce((s, x) => s + x.subtotal, 0), totalAmount);
k.state.config.categories = { comida: true, bebida: false, otros: false };
assert.deepEqual(k.applyCategoryFilter(o).products.map(p => p.name), ['Pizza', 'Nuevo']);
console.log('✓ categoría por IVA y subtotales');
