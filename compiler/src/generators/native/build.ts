import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseSpeckFile } from '../../parser.js';
import { expandImports } from '../../imports.js';
import { lower } from '../../ir/lower.js';
import { generateNative } from './index.js';
import { NativeInterp } from './interpret.js';
import type { NativeModel } from './types.js';
import { NativeError, nativeFail } from './error.js';
import { explore, replayLine } from './explore.js';

export interface NativeBuildOptions {
  outDir: string;
  staticMusl?: boolean;
  conform?: boolean;
  mutate?: boolean;
}

export interface NativeBuildResult {
  model: NativeModel;
  dir: string;
  checked: string;
  release: string;
  staticBin?: string;
  conformance?: { ok: boolean; mismatches: string[] };
  mutationCaught?: boolean;
  invariantViolations: string[];
  exploration?: { exhausted: boolean; states: number; method: 'exhaustive' | 'dst' };
}

function run(cmd: string, args: string[], cwd?: string): { status: number; stdout: string; stderr: string } {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function must(cmd: string, args: string[], cwd?: string): void {
  const r = run(cmd, args, cwd);
  if (r.status !== 0) nativeFail(path.basename(cwd ?? ''), `${cmd} ${args.join(' ')} failed:\n${r.stderr || r.stdout}`);
}

export function compileNativeSpec(file: string, outputDir: string): NativeModel[] {
  const parsed = parseSpeckFile(file);
  const ast = expandImports(parsed, file);
  const ir = lower(ast, { filePath: file, resolveImports: true });
  return generateNative(ir, path.resolve(outputDir), ast);
}

export function buildNative(file: string, options: NativeBuildOptions): NativeBuildResult[] {
  const outDir = path.resolve(options.outDir);
  const det = determinismCheck(file);
  if (!det.ok) nativeFail(path.basename(file), `non-deterministic rebuild: ${det.detail}`);
  const models = compileNativeSpec(file, outDir);
  return models.map(model => buildOne(model, path.join(outDir, model.name), { ...options, outDir }));
}

function buildOne(model: NativeModel, dir: string, options: NativeBuildOptions): NativeBuildResult {
  const interp = new NativeInterp(model);
  const init = interp.init();
  const inv = interp.checkInvariants(init);
  const explored = options.conform === false ? undefined : explore(model, { maxStates: 2500, maxMs: 3000 });
  if (explored && !explored.exhausted && model.invariants.length === 0) {
    nativeFail(model.name, 'DST requires at least one invariant; this spec has zero invariants');
  }

  const core = `${model.name}_core.c`;
  const tables = `${model.name}_tables.c`;
  must('clang', ['-O2', '-S', '-emit-llvm', core, '-o', `${model.name}_core.ll`], dir);
  must('clang', ['-O2', '-c', `${model.name}_core.ll`, '-o', 'core.o'], dir);
  must('clang', ['-O2', '-c', tables, '-o', 'tables.o'], dir);
  must('clang', ['-O2', '-c', 'speckl_runtime.c', '-o', 'runtime.o', '-I', dir], dir);
  const checked = path.join(dir, `${model.name}_checked`);
  must('clang', ['-O2', '-o', checked, 'runtime.o', 'core.o', 'tables.o'], dir);

  must('clang', ['-O3', '-flto', '-DSPECKL_RELEASE', '-c', `${model.name}_core.ll`, '-o', 'core_rel.o'], dir);
  must('clang', ['-O3', '-flto', '-DSPECKL_RELEASE', '-c', 'speckl_runtime.c', '-o', 'runtime_rel.o', '-I', dir], dir);
  must('clang', ['-O3', '-flto', '-c', tables, '-o', 'tables_rel.o'], dir);
  const release = path.join(dir, `${model.name}_release`);
  must('clang', ['-O3', '-flto', '-o', release, 'runtime_rel.o', 'core_rel.o', 'tables_rel.o'], dir);

  let staticBin: string | undefined;
  if (options.staticMusl !== false) {
    const musl = run('musl-gcc', ['--version']);
    if (musl.status !== 0) nativeFail(model.name, 'musl-gcc is required for the static binary');
    staticBin = path.join(dir, `${model.name}_static`);
    must('musl-gcc', ['-static', '-O2', '-o', staticBin, 'speckl_runtime.c', core, tables, '-I', dir], dir);
  }

  must('clang', ['-O2', '-o', path.join(dir, `${model.name}_app`), 'speckl_app.c', 'speckl_http.c', 'speckl_http_bind.c', 'vendor/picohttpparser.c', core, tables, '-I', dir, '-I', path.join(dir, 'vendor')], dir);
  must('clang', ['-O2', '-DSPECKL_RELEASE', '-o', path.join(dir, `${model.name}_dst`), 'speckl_dst.c', core, tables, '-I', dir], dir);

  const result: NativeBuildResult = {
    model,
    dir,
    checked,
    release,
    staticBin,
    invariantViolations: inv.broken,
  };

  if (options.conform !== false && explored) {
    result.conformance = conformBinary(model, checked);
    const rel = conformBinary(model, release);
    if (!rel.ok) {
      result.conformance.ok = false;
      result.conformance.mismatches.push(...rel.mismatches.map(m => `release: ${m}`));
    }
    if (staticBin) {
      const st = conformBinary(model, staticBin);
      if (!st.ok) {
        result.conformance.ok = false;
        result.conformance.mismatches.push(...st.mismatches.map(m => `static: ${m}`));
      }
    }
    if (!result.conformance.ok) {
      nativeFail(model.name, `conformance failed:\n${result.conformance.mismatches.slice(0, 12).join('\n')}`);
    }
    if (explored.exhausted) {
      const ex = conformExhaustive(model, checked, explored);
      result.exploration = { exhausted: true, states: explored.states, method: 'exhaustive' };
      if (!ex.ok) {
        result.conformance.ok = false;
        result.conformance.mismatches.push(...ex.mismatches);
        nativeFail(model.name, `exhaustive conformance failed:\n${ex.mismatches.slice(0, 12).join('\n')}`);
      }
    } else {
      result.exploration = { exhausted: false, states: explored.states, method: 'dst' };
      const dst = runDst(model, dir);
      if (dst.violations > 0) {
        for (const name of explored.violations.map(v => v.invariant)) {
          if (!result.invariantViolations.includes(name)) result.invariantViolations.push(name);
        }
      }
    }
    if (explored.violations.length) {
      for (const v of explored.violations) {
        if (!result.invariantViolations.includes(v.invariant)) result.invariantViolations.push(v.invariant);
      }
    }
  }

  if (options.mutate !== false) {
    result.mutationCaught = mutationCaught(model, dir);
    if (!result.mutationCaught) nativeFail(model.name, 'mutation was not caught by the conformance gate');
  }
  return result;
}

export function conformBinary(model: NativeModel, bin: string): { ok: boolean; mismatches: string[] } {
  const interp = new NativeInterp(model);
  const trace = buildTrace(model, interp);
  const tmp = path.join(os.tmpdir(), `speckl-native-${model.name}-${process.pid}.trace`);
  fs.writeFileSync(tmp, trace.text);
  const r = run(bin, ['--replay', tmp]);
  fs.unlinkSync(tmp);
  if (r.status !== 0) return { ok: false, mismatches: [`replay exit ${r.status}: ${r.stderr}`] };
  const got = r.stdout.trim().split('\n');
  const mismatches: string[] = [];
  const n = Math.max(got.length, trace.expect.length);
  for (let i = 0; i < n; i++) {
    if (got[i] !== trace.expect[i]) mismatches.push(`line ${i + 1}: got ${got[i] ?? '<eof>'} expected ${trace.expect[i] ?? '<eof>'}`);
  }
  return { ok: mismatches.length === 0, mismatches };
}

function buildTrace(model: NativeModel, interp: NativeInterp): { text: string; expect: string[] } {
  const lines: string[] = ['init'];
  const expect: string[] = [];
  let st = interp.init();
  const inv0 = interp.checkInvariants(st);
  expect.push(`init ${inv0.ok ? 1 : 0} ${interpCanon(model, interp, st)}`);

  // Directed prefix: fire the first action once with arguments the model
  // accepts, and once with arguments it refuses, so a flipped first guard
  // changes the replay.
  if (model.actions.length > 0) {
    const first = model.actions[0];
    const accepted = firstAcceptedArgs(model, interp, st, 0);
    const refused = firstRefusedArgs(model, interp, st, 0);
    for (const args of [refused, accepted]) {
      if (!args) continue;
      lines.push(`step 0${args.length ? ' ' + args.join(' ') : ''}`);
      const step = interp.step(st, 0, args);
      st = step.state;
      expect.push(`step 0 ${step.status} ${step.ret} ${step.invariant ? 1 : 0} ${interpCanon(model, interp, st)}`);
    }
    void first;
  }

  // Seeded walk.
  let rng = 20270102;
  const next = () => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return rng;
  };
  for (let i = 0; i < 80; i++) {
    const unknown = next() % 11 === 0;
    const id = unknown ? model.actions.length + 3 : next() % model.actions.length;
    const action = model.actions[id];
    const args: bigint[] = [];
    if (action) {
      for (const p of action.params) {
        if (p.type.k === 'bool') args.push(BigInt(next() % 2));
        else if (p.type.k === 'str') args.push(BigInt(model.strings.length === 0 ? 0 : next() % model.strings.length));
        else args.push(BigInt(next() % 7));
      }
    }
    lines.push(`step ${id}${args.length ? ' ' + args.join(' ') : ''}`);
    const step = interp.step(st, id, args);
    st = step.state;
    expect.push(`step ${id} ${step.status} ${step.ret} ${step.invariant ? 1 : 0} ${interpCanon(model, interp, st)}`);
  }
  lines.push('inv');
  const inv = interp.checkInvariants(st);
  expect.push(`inv ${inv.ok ? 1 : 0}`);
  for (const name of inv.broken) expect.push(`broken ${name}`);
  return { text: lines.join('\n') + '\n', expect };
}

function argCandidates(model: NativeModel, action: NativeModel['actions'][number]): bigint[][] {
  if (action.params.length === 0) return [[]];
  const domains = action.params.map(p => {
    if (p.type.k === 'bool') return [0n, 1n];
    if (p.type.k === 'str') return Array.from({ length: Math.max(model.strings.length, 1) }, (_, i) => BigInt(i));
    return [0n, 1n, 2n, 3n, 4n, 5n, 6n];
  });
  const out: bigint[][] = [];
  const walk = (i: number, cur: bigint[]) => {
    if (out.length >= 64) return;
    if (i === domains.length) { out.push(cur.slice()); return; }
    for (const v of domains[i]) {
      cur.push(v);
      walk(i + 1, cur);
      cur.pop();
    }
  };
  walk(0, []);
  return out;
}

function firstAcceptedArgs(model: NativeModel, interp: NativeInterp, st: ReturnType<NativeInterp['init']>, actionId: number): bigint[] | null {
  const action = model.actions[actionId];
  if (!action) return null;
  for (const args of argCandidates(model, action)) {
    if (interp.step(st, actionId, args).status === 0) return args;
  }
  return null;
}

function firstRefusedArgs(model: NativeModel, interp: NativeInterp, st: ReturnType<NativeInterp['init']>, actionId: number): bigint[] | null {
  const action = model.actions[actionId];
  if (!action) return null;
  for (const args of argCandidates(model, action)) {
    if (interp.step(st, actionId, args).status === 1) return args;
  }
  return null;
}

function interpCanon(model: NativeModel, interp: NativeInterp, st: ReturnType<NativeInterp['init']>): string {
  return model.vars.map(v => `${v.name}=${canonVal(st.get(v.name)!)}`).join('|') + '|';
}

function canonVal(val: ReturnType<NativeInterp['init']> extends Map<string, infer V> ? V : never): string {
  if (val.t === 'bool') return val.v ? '1' : '0';
  if (val.t === 'int') return val.v.toString();
  if (val.t === 'str') return val.v;
  if (val.t === 'null') return 'null';
  if (val.t === 'option') return val.has ? `some(${canonVal(val.v)})` : 'none';
  if (val.t === 'record') {
    return `{${[...val.fields.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => `${k}:${canonVal(x)}`).join(',')}}`;
  }
  if (val.t === 'set') {
    if (val.elems.some(x => x.t === 'record')) return `{}`;
    return `{${val.elems.map(canonVal).sort().join(',')}}`;
  }
  if (val.t === 'list') return `[${val.elems.map(canonVal).join(',')}]`;
  if (val.t === 'map') {
    return `{${val.entries.map(en => `${canonVal(en.k)}=>${en.v.t === 'record' ? 'rec' : canonVal(en.v)}`).sort().join(',')}}`;
  }
  return '?';
}

export function mutationCaught(model: NativeModel, dir: string): boolean {
  const corePath = path.join(dir, `${model.name}_core.c`);
  const orig = fs.readFileSync(corePath, 'utf8');
  const stepAt = orig.indexOf('static int32_t speckl_step_impl');
  if (stepAt < 0) return false;
  const head = orig.slice(0, stepAt);
  const body = orig.slice(stepAt);
  let mutatedBody = body.replace('if (!(', 'if ((');
  if (mutatedBody === body) {
    mutatedBody = body.replace(/if \(ret\) \*ret = \(int64_t\)\((.+?)\);/, 'if (ret) *ret = (int64_t)(0); /* mutated */');
  }
  if (mutatedBody === body) {
    mutatedBody = body.replace(/s->([A-Za-z_][A-Za-z0-9_]*) = /, '/* mutated assignment dropped */ if (0) s->$1 = ');
  }
  if (mutatedBody === body) {
    mutatedBody = body.replace('return status;', 'return SPECKL_REFUSED;');
  }
  if (mutatedBody === body) return false;
  const clang = run('clang', ['--version']);
  if (clang.status !== 0) nativeFail(model.name, 'clang is required for mutation testing');
  fs.writeFileSync(corePath, head + mutatedBody);
  try {
    must('clang', ['-O2', '-o', path.join(dir, 'mutant'), 'speckl_runtime.c', `${model.name}_core.c`, `${model.name}_tables.c`, '-I', dir], dir);
    const conf = conformBinary(model, path.join(dir, 'mutant'));
    return !conf.ok;
  } catch (e) {
    if (e instanceof NativeError && e.message.includes('clang ') && e.message.includes(' failed')) {
      return true; // mutant that does not compile is also a caught defect
    }
    throw e;
  } finally {
    fs.writeFileSync(corePath, orig);
  }
}

function conformExhaustive(
  model: NativeModel,
  bin: string,
  explored: ReturnType<typeof explore>,
): { ok: boolean; mismatches: string[] } {
  const interp = new NativeInterp(model);
  const lines: string[] = [];
  for (const [hash, pathSteps] of explored.paths) {
    let st = interp.init();
    for (const step of pathSteps) st = interp.step(st, step.action, step.args).state;
    if (interp.hash(st) !== hash) continue;
    for (let id = 0; id < model.actions.length; id++) {
      const action = model.actions[id];
      const args = action.params.map(() => 0n);
      lines.push('init', ...pathSteps.map(s => replayLine(s.action, s.args)), replayLine(id, args));
    }
  }
  const tmp = pathJoinTmp(model.name);
  fs.writeFileSync(tmp, lines.join('\n') + '\n');
  const r = run(bin, ['--replay', tmp]);
  fs.unlinkSync(tmp);
  if (r.status !== 0) return { ok: false, mismatches: [`exhaustive replay exit ${r.status}: ${r.stderr}`] };
  const got = r.stdout.trim().split('\n');
  const expect = expectTrace(model, interp, lines);
  const mismatches: string[] = [];
  for (let i = 0; i < Math.max(got.length, expect.length); i++) {
    if (got[i] !== expect[i]) {
      mismatches.push(`exhaustive line ${i + 1}: got ${got[i] ?? '<eof>'} expected ${expect[i] ?? '<eof>'}`);
      if (mismatches.length > 8) break;
    }
  }
  return { ok: mismatches.length === 0, mismatches };
}

function expectTrace(model: NativeModel, interp: NativeInterp, lines: string[]): string[] {
  const expect: string[] = [];
  let st = interp.init();
  for (const line of lines) {
    if (line === 'init') {
      st = interp.init();
      const inv0 = interp.checkInvariants(st);
      expect.push(`init ${inv0.ok ? 1 : 0} ${interpCanon(model, interp, st)}`);
    } else if (line.startsWith('step ')) {
      const parts = line.slice(5).trim().split(/\s+/);
      const id = Number(parts[0]);
      const args = parts.slice(1).map(x => BigInt(x));
      const step = interp.step(st, id, args);
      st = step.state;
      expect.push(`step ${id} ${step.status} ${step.ret} ${step.invariant ? 1 : 0} ${interpCanon(model, interp, st)}`);
    }
  }
  return expect;
}

function pathJoinTmp(name: string): string {
  return path.join(os.tmpdir(), `speckl-native-ex-${name}-${process.pid}-${Math.random().toString(16).slice(2)}.trace`);
}

function runDst(model: NativeModel, dir: string): { violations: number } {
  const bin = path.join(dir, `${model.name}_dst`);
  const r = spawnSync(bin, ['--seed0', '1', '--runs', '80', '--steps', '30'], { encoding: 'utf8' });
  if (r.status !== 0 && r.status !== 1) {
    nativeFail(model.name, `DST failed: ${r.stderr || r.stdout || `exit ${r.status}`}`);
  }
  try {
    const j = JSON.parse((r.stdout || '').trim().split('\n').pop() || '{}') as { violations?: number };
    if (typeof j.violations !== 'number') nativeFail(model.name, 'DST produced no violation count');
    return { violations: j.violations };
  } catch (e) {
    if (e instanceof Error && e.message.startsWith('native target')) throw e;
    nativeFail(model.name, `DST output was not JSON: ${r.stdout || r.stderr}`);
  }
}

export function sha256File(p: string): string {
  return createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

export function compareGeneratedDirs(a: string, b: string): { ok: boolean; detail: string } {
  const names = new Set([...fs.readdirSync(a), ...(fs.existsSync(b) ? fs.readdirSync(b) : [])]);
  for (const name of names) {
    if (!fs.existsSync(path.join(a, name)) || !fs.existsSync(path.join(b, name))) {
      return { ok: false, detail: `model directory differs: ${name}` };
    }
    const fa = listFiles(path.join(a, name)).filter(f => !f.endsWith('.o')).sort();
    const fb = listFiles(path.join(b, name)).filter(f => !f.endsWith('.o')).sort();
    if (fa.join() !== fb.join()) return { ok: false, detail: `file list differs for ${name}` };
    for (const f of fa) {
      const ha = sha256File(path.join(a, name, f));
      const hb = sha256File(path.join(b, name, f));
      if (ha !== hb) return { ok: false, detail: `${name}/${f} hash differs` };
    }
  }
  return { ok: true, detail: 'generated sources match across two compiles' };
}

function listFiles(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const name of fs.readdirSync(dir)) {
    const rel = prefix ? `${prefix}/${name}` : name;
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) out.push(...listFiles(full, rel));
    else out.push(rel);
  }
  return out;
}

export function determinismCheck(file: string): { ok: boolean; detail: string } {
  const a = fs.mkdtempSync(path.join(os.tmpdir(), 'speckl-nat-a-'));
  const b = fs.mkdtempSync(path.join(os.tmpdir(), 'speckl-nat-b-'));
  compileNativeSpec(file, a);
  compileNativeSpec(file, b);
  return compareGeneratedDirs(a, b);
}
