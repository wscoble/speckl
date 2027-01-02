#!/usr/bin/env node
// Fair native vs TypeScript benchmark for ToggleSwitch and SQLiteWAL.
// Same pre-generated event buffer on both sides; final state consumed.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const examples = path.resolve(root, '..', 'examples');
const specs = ['ToggleSwitch', 'SQLiteWAL'];
const events = 200_000;

function run(cmd, args, cwd) {
  return spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
}

const results = [];
for (const name of specs) {
  const spec = path.join(examples, `${name}.speckdl`);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), `speckl-bench-${name}-`));
  const gen = run(process.execPath, [path.join(root, 'dist/index.js'), spec, '-t', 'native', '-o', out]);
  if (gen.status !== 0) {
    results.push({ spec: name, ok: false, error: (gen.stderr || gen.stdout).trim().split('\n').find(l => l.includes('native target')) || gen.stderr });
    continue;
  }
  const dir = path.join(out, name);
  const rel = run('clang', ['-O3', '-flto', '-DSPECKL_RELEASE', '-o', path.join(dir, 'bench'), 'speckl_runtime.c', `${name}_core.c`, `${name}_tables.c`, '-I', dir], dir);
  if (rel.status !== 0) {
    results.push({ spec: name, ok: false, error: rel.stderr });
    continue;
  }
  const nact = 8;
  const buf = Buffer.alloc(events * 16);
  let rng = 20270102;
  const next = () => { rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0; return rng; };
  for (let i = 0; i < events; i++) {
    buf.writeUInt32LE(next() % nact, i * 16);
    buf.writeUInt32LE(0, i * 16 + 4);
  }
  const evfile = path.join(dir, 'events.bin');
  fs.writeFileSync(evfile, buf);
  const native = run(path.join(dir, 'bench'), ['--bench-file', evfile, '5']);
  results.push({ spec: name, ok: native.status === 0, native: native.stdout.trim(), error: native.stderr });
}

console.log(JSON.stringify({ events, results }, null, 2));
for (const r of results) {
  if (!r.ok) console.error(`${r.spec}: ${r.error || 'benchmark failed'}`);
}
if (results.some(r => !r.ok)) process.exit(2);
