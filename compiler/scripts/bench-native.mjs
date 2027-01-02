#!/usr/bin/env node
// Fair native vs TypeScript benchmark for ToggleSwitch and SQLiteWAL.
// Same pre-generated event buffer on both sides; final state consumed.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const examples = path.resolve(root, '..', 'examples');
const specs = ['ToggleSwitch', 'SQLiteWAL'];
const events = 200_000;
const reps = 5;

function run(cmd, args, cwd) {
  return spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
}

function fail(spec, error) {
  return { spec, ok: false, error: String(error).trim() };
}

const results = [];
for (const name of specs) {
  const spec = path.join(examples, `${name}.speckdl`);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), `speckl-bench-${name}-`));
  const gen = run(process.execPath, [path.join(root, 'dist/index.js'), spec, '-t', 'native', '-o', out]);
  if (gen.status !== 0) {
    results.push(fail(name, (gen.stderr || gen.stdout).trim().split('\n').find(l => l.includes('native target')) || gen.stderr || gen.stdout));
    continue;
  }
  const dir = path.join(out, name);
  const rel = run('clang', ['-O3', '-flto', '-DSPECKL_RELEASE', '-o', path.join(dir, 'bench'), 'speckl_runtime.c', `${name}_core.c`, `${name}_tables.c`, '-I', dir], dir);
  if (rel.status !== 0) {
    results.push(fail(name, rel.stderr || rel.stdout));
    continue;
  }

  const model = JSON.parse(fs.readFileSync(path.join(dir, 'model.json'), 'utf8'));
  const stride = 8 + 8 * 8; // SpecklEvent: action, nargs, args[8]
  const buf = Buffer.alloc(events * stride);
  let rng = 20270102;
  const next = () => { rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0; return rng; };
  for (let i = 0; i < events; i++) {
    const action = model.actions[next() % model.actions.length];
    const nargs = action.params.length;
    const off = i * stride;
    buf.writeUInt32LE(model.actions.indexOf(action), off);
    buf.writeUInt32LE(nargs, off + 4);
    for (let a = 0; a < nargs; a++) buf.writeBigInt64LE(BigInt(next() % 7), off + 8 + a * 8);
  }
  const evfile = path.join(dir, 'events.bin');
  fs.writeFileSync(evfile, buf);

  const native = run(path.join(dir, 'bench'), ['--bench-file', evfile, String(reps)]);
  if (native.status !== 0) {
    results.push(fail(name, native.stderr || native.stdout || 'native benchmark failed'));
    continue;
  }
  const nativeJson = JSON.parse(native.stdout.trim().split('\n').pop());

  const tsOut = path.join(out, 'ts');
  const tsGen = run(process.execPath, [path.join(root, 'dist/index.js'), spec, '-t', 'typescript', '-o', tsOut]);
  if (tsGen.status !== 0) {
    results.push(fail(name, tsGen.stderr || tsGen.stdout || 'typescript generate failed'));
    continue;
  }
  const tsFile = path.join(tsOut, `${name}.ts`);
  const className = `${name}Machine`;
  const runner = path.join(out, 'bench-ts.mjs');
  fs.writeFileSync(runner, `
import { readFileSync } from 'node:fs';
import { ${className} } from ${JSON.stringify(pathToFileURL(tsFile).href)};
const events = ${events};
const reps = ${reps};
const names = ${JSON.stringify(model.actions.map(a => a.name))};
const params = ${JSON.stringify(model.actions.map(a => a.params.map(p => p.name)))};
const buf = readFileSync(${JSON.stringify(evfile)});
const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
function fire(m, i) {
  const stride = 8 + 8 * 8;
  const off = i * stride;
  const action = view.getUint32(off, true);
  const nargs = view.getUint32(off + 4, true);
  const args = [];
  for (let a = 0; a < nargs; a++) args.push(Number(view.getBigInt64(off + 8 + a * 8, true)));
  const name = names[action];
  try { m[name](...args); return 1; } catch { return 0; }
}
let sink = 0;
{
  const warm = new ${className}();
  for (let i = 0; i < Math.min(events, 100000); i++) sink += fire(warm, i);
}
let best = Infinity;
let fired = 0;
for (let rep = 0; rep < reps; rep++) {
  const m = new ${className}();
  fired = 0;
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < events; i++) fired += fire(m, i);
  const dt = Number(process.hrtime.bigint() - t0) / 1e9;
  if (dt < best) best = dt;
  sink += fired + (m.serialize() ? 1 : 0);
}
console.log(JSON.stringify({ spec: ${JSON.stringify(name)}, events, fired, seconds: best, per_second: events / best, sink }));
`);
  const ts = run(process.execPath, ['--experimental-strip-types', runner]);
  if (ts.status !== 0) {
    results.push(fail(name, ts.stderr || ts.stdout || 'typescript benchmark failed'));
    continue;
  }
  const tsJson = JSON.parse(ts.stdout.trim().split('\n').pop());
  results.push({
    spec: name,
    ok: true,
    events,
    native_per_second: nativeJson.per_second,
    native_seconds: nativeJson.seconds,
    native_fired: nativeJson.fired,
    ts_per_second: tsJson.per_second,
    ts_seconds: tsJson.seconds,
    ts_fired: tsJson.fired,
    speedup: nativeJson.per_second / tsJson.per_second,
  });
}

console.log(JSON.stringify({ events, reps, results }, null, 2));
for (const r of results) {
  if (!r.ok) console.error(`${r.spec}: ${r.error || 'benchmark failed'}`);
}
if (results.some(r => !r.ok)) process.exit(2);
