// Node runner: `node tests/run-node.mjs` (Node 20+). Uses the engine's vector if present.
import { existsSync, readFileSync } from 'node:fs';
import { runAll } from './cases.js';

const engineVec = new URL('../../CONTRACT-TEST-VECTOR.json', import.meta.url);
const ownVec = new URL('./vector.json', import.meta.url);
const file = existsSync(engineVec) ? engineVec : ownVec;
console.log('vector:', file.pathname);
const vector = JSON.parse(readFileSync(file, 'utf8'));
const { pass, fail } = await runAll(vector, (ok, msg) => console.log(ok ? 'PASS' : 'FAIL', msg));
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
