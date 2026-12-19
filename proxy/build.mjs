// Arma proxy/worker.js (el archivo que se despliega) a partir de worker.src.js + ctl/engine.js.
//   node proxy/build.mjs          escribe proxy/worker.js
//   node proxy/build.mjs --check  no escribe: falla si worker.js no es lo que sale del build,
//                                 o si el motor de reglas de control.html es distinto de ctl/engine.js
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const MARK = '/*__ENGINE__*/';

const src = read('proxy/worker.src.js');
const engine = read('ctl/engine.js');
if (src.split(MARK).length !== 2) { console.error(`worker.src.js debe tener exactamente un ${MARK}`); process.exit(1); }
const built = src.replace(MARK, () => engine);

if (process.argv.includes('--check')) {
  let bad = 0;
  if (read('proxy/worker.js') !== built) { console.error('✗ proxy/worker.js no coincide con el build (falta correr: node proxy/build.mjs)'); bad++; }
  const a = engine.indexOf('(function (root) {');
  const endTxt = "})(typeof window !== 'undefined' ? window : globalThis);";
  const b = engine.indexOf(endTxt) + endTxt.length;
  if (a < 0 || b < endTxt.length || !read('control.html').includes(engine.slice(a, b))) { console.error('✗ el motor de reglas de control.html es distinto de ctl/engine.js (el panel y el Worker darían alertas distintas)'); bad++; }
  if (bad) process.exit(1);
  console.log('✓ worker.js coincide con el build y el motor de control.html es el mismo');
} else {
  fs.writeFileSync(path.join(root, 'proxy/worker.js'), built);
  console.log(`✓ proxy/worker.js generado (${built.length} bytes)`);
}
