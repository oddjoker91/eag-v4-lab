// Browser runner for tests/test.html. Open it as chrome-extension://<id>/tests/test.html
// (or serve the extension folder over http). file:// blocks ES modules.
import { runAll } from './cases.js';

const out = document.getElementById('out');
const log = (ok, msg) => {
  const li = document.createElement('li');
  li.className = ok ? 'PASS' : 'FAIL';
  li.textContent = `${ok ? 'PASS' : 'FAIL'} ${msg}`;
  out.append(li);
};

async function loadVector() {
  // The engine's CONTRACT-TEST-VECTOR.json lives outside the extension folder; copy it to tests/ to use it here.
  for (const p of ['./CONTRACT-TEST-VECTOR.json', './vector.json']) {
    try {
      const r = await fetch(p);
      if (r.ok) return { name: p, v: await r.json() };
    } catch { /* try next */ }
  }
  throw new Error('No vector found');
}

try {
  const { name, v } = await loadVector();
  document.getElementById('src').textContent = 'Vector: ' + name;
  const { pass, fail } = await runAll(v, log);
  document.getElementById('sum').textContent = `${pass} passed, ${fail} failed`;
} catch (e) {
  log(false, String(e));
}
