// Wire conformance: start the real HTTP binary and replay spec traces.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { nativeFail } from './error.js';
import { NativeInterp, type State, type Val } from './interpret.js';
import type { HttpBind } from './bind.js';
import type { NativeModel } from './types.js';
import { HTTP_APP_SOURCES } from './runtime-files.js';
import { explore } from './explore.js';

export function compileHttpApp(model: NativeModel, dir: string, outName = `${model.name}_app`): string {
  const clang = spawnSync('clang', ['--version'], { encoding: 'utf8' });
  if (clang.status !== 0) nativeFail(model.name, 'clang is required for the HTTP binary');
  const out = path.join(dir, outName);
  const r = spawnSync('clang', ['-O2', '-o', out, ...HTTP_APP_SOURCES, `${model.name}_core.c`, `${model.name}_tables.c`, '-I', dir, '-I', path.join(dir, 'vendor')], { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) nativeFail(model.name, `HTTP compile failed:\n${r.stderr || r.stdout}`);
  return out;
}

export function compileHttpStatic(model: NativeModel, dir: string): string {
  const musl = spawnSync('musl-gcc', ['--version'], { encoding: 'utf8' });
  if (musl.status !== 0) nativeFail(model.name, 'musl-gcc is required for the static HTTP binary');
  const out = path.join(dir, `${model.name}_http_static`);
  const r = spawnSync('musl-gcc', ['-static', '-O2', '-o', out, ...HTTP_APP_SOURCES, `${model.name}_core.c`, `${model.name}_tables.c`, '-I', dir, '-I', path.join(dir, 'vendor')], { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) nativeFail(model.name, `static HTTP compile failed:\n${r.stderr || r.stdout}`);
  return out;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      if (!addr || typeof addr === 'string') { s.close(); reject(new Error('no port')); return; }
      const port = addr.port;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

async function waitListen(port: number, ms = 3000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    try {
      await httpJson(port, 'GET', '/healthz');
      return;
    } catch {
      await new Promise(r => setTimeout(r, 30));
    }
  }
  nativeFail('http', `server on port ${port} did not become ready`);
}

export function httpJson(port: number, method: string, url: string, body?: string): Promise<{ status: number; text: string; json: unknown }> {
  return new Promise((resolve, reject) => {
    const payload = body ?? '';
    const req = [
      `${method} ${url} HTTP/1.1`,
      'Host: 127.0.0.1',
      'Connection: close',
      body !== undefined ? 'Content-Type: application/json' : '',
      body !== undefined ? `Content-Length: ${Buffer.byteLength(payload)}` : 'Content-Length: 0',
      '',
      payload,
    ].filter((l, i, a) => l !== '' || i === a.length - 2 || i === a.length - 1).join('\r\n');
    const sock = net.connect(port, '127.0.0.1');
    const chunks: Buffer[] = [];
    sock.on('connect', () => sock.write(req));
    sock.on('data', c => chunks.push(c));
    sock.on('error', reject);
    sock.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const m = raw.match(/^HTTP\/1\.1 (\d+)/);
      const status = m ? Number(m[1]) : 0;
      const idx = raw.indexOf('\r\n\r\n');
      const text = idx >= 0 ? raw.slice(idx + 4) : '';
      let json: unknown = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = null; }
      resolve({ status, text, json });
    });
  });
}

export function stateJson(model: NativeModel, st: State): unknown {
  const out: Record<string, unknown> = {};
  for (const v of model.vars) out[v.name] = typedJson(model, st.get(v.name)!, v.type);
  return canon(out);
}

function typedJson(model: NativeModel, val: Val, t: import('./types.js').NativeType): unknown {
  if (t.k === 'bool') return val.t === 'bool' ? val.v : Boolean(val.t === 'int' ? val.v : 0);
  if (t.k === 'int' || t.k === 'bytes') return val.t === 'int' ? Number(val.v) : 0;
  if (t.k === 'str') return val.t === 'str' ? val.v : (val.t === 'int' ? (model.strings[Number(val.v)] ?? '') : '');
  if (t.k === 'record') {
    const rec = model.records.find(r => r.name === t.name);
    const fields = val.t === 'record' ? val.fields : new Map();
    const o: Record<string, unknown> = {};
    for (const f of rec?.fields ?? []) {
      const got = fields.get(f.name);
      o[f.name] = got ? typedJson(model, got, f.type) : zeroJson(model, f.type);
    }
    return o;
  }
  if (t.k === 'option') {
    if (val.t === 'option') return val.has ? typedJson(model, val.v, t.of) : null;
    return null;
  }
  if (t.k === 'set') {
    const elems = val.t === 'set' ? val.elems : [];
    return elems.map(e => typedJson(model, e, t.elem)).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  if (t.k === 'list') {
    const elems = val.t === 'list' ? val.elems : [];
    return elems.map(e => typedJson(model, e, t.elem));
  }
  if (t.k === 'map') {
    const o: Record<string, unknown> = {};
    const entries = val.t === 'map' ? val.entries : [];
    for (const en of entries) {
      const key = en.k.t === 'str' ? en.k.v : en.k.t === 'int' ? String(en.k.v) : JSON.stringify(typedJson(model, en.k, t.key));
      o[key] = typedJson(model, en.v, t.val);
    }
    return o;
  }
  return null;
}

function zeroJson(model: NativeModel, t: import('./types.js').NativeType): unknown {
  if (t.k === 'bool') return false;
  if (t.k === 'int' || t.k === 'bytes') return 0;
  if (t.k === 'str') return model.strings[0] ?? '';
  if (t.k === 'record') {
    const rec = model.records.find(r => r.name === t.name);
    const o: Record<string, unknown> = {};
    for (const f of rec?.fields ?? []) o[f.name] = zeroJson(model, f.type);
    return o;
  }
  if (t.k === 'set' || t.k === 'list') return [];
  if (t.k === 'map') return {};
  return null;
}

function canon(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canon).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  if (v && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) o[k] = canon((v as Record<string, unknown>)[k]);
    return o;
  }
  return v;
}

export function requestFor(bind: HttpBind, model: NativeModel, actionId: number, args: bigint[]): { method: string; url: string; body?: string } {
  const action = model.actions[actionId];
  const route = bind.actions.find(a => a.name === action.name);
  if (!route) nativeFail(model.name, `no HTTP route for ${action.name}`);
  let url = route.path;
  const body: Record<string, unknown> = {};
  const query: string[] = [];
  action.params.forEach((p, i) => {
    const arg = route.args.find(a => a.param === p.name)!;
    const raw = p.type.k === 'str' ? model.strings[Number(args[i])] ?? '' : p.type.k === 'bool' ? (args[i] ? true : false) : Number(args[i]);
    if (arg.source === 'path') url = url.replace(`{${arg.field}}`, encodeURIComponent(String(raw)));
    else if (arg.source === 'query') query.push(`${arg.field}=${encodeURIComponent(String(raw))}`);
    else body[arg.field] = raw;
  });
  if (query.length) url += `?${query.join('&')}`;
  const hasBody = route.args.some(a => a.source === 'body');
  return { method: route.method, url, body: hasBody ? JSON.stringify(body) : undefined };
}

export async function withServer(bin: string, fn: (port: number) => Promise<void>, env?: NodeJS.ProcessEnv): Promise<void> {
  const port = await freePort();
  const child = spawn(bin, ['--listen', '--port', String(port)], { stdio: ['ignore', 'pipe', 'pipe'], env: env ?? process.env });
  try {
    await waitListen(port);
    await fn(port);
  } finally {
    child.kill('SIGTERM');
    const exited = await Promise.race([
      new Promise<boolean>(r => child.on('exit', () => r(true))),
      new Promise<boolean>(r => setTimeout(() => r(false), 1000)),
    ]);
    if (!exited) child.kill('SIGKILL');
  }
}

async function replaySteps(
  model: NativeModel,
  bind: HttpBind,
  port: number,
  steps: { id: number; args: bigint[] }[],
  mismatches: string[],
  label: string,
): Promise<void> {
  const interp = new NativeInterp(model);
  let st = interp.init();
  const got0 = await httpJson(port, 'GET', bind.state!.path);
  if (got0.status !== 200) mismatches.push(`${label} GET state status ${got0.status}`);
  const expect0 = stateJson(model, st);
  if (JSON.stringify(canon(got0.json)) !== JSON.stringify(expect0)) {
    mismatches.push(`${label} init state got ${got0.text} expected ${JSON.stringify(expect0)}`);
  }
  for (const q of bind.queries) {
    const got = await httpJson(port, q.method, q.path);
    if (got.status !== 200) mismatches.push(`${label} query ${q.name} status ${got.status}`);
  }
  for (const step of steps) {
    const req = requestFor(bind, model, step.id, step.args);
    const res = await httpJson(port, req.method, req.url, req.body);
    const expect = interp.step(st, step.id, step.args);
    st = expect.state;
    const wantStatus = expect.status === 0 ? 200 : expect.status === 1 ? bind.refuse : 400;
    if (res.status !== wantStatus) {
      mismatches.push(`${label} step ${step.id} HTTP ${res.status} expected ${wantStatus} body ${res.text}`);
    }
    const body = res.json as { status?: number; state?: unknown } | null;
    if (!body || body.status !== expect.status) {
      mismatches.push(`${label} step ${step.id} core status ${body?.status} expected ${expect.status}`);
    }
    const state = await httpJson(port, 'GET', bind.state!.path);
    const expectState = stateJson(model, st);
    if (JSON.stringify(canon(state.json)) !== JSON.stringify(expectState)) {
      mismatches.push(`${label} state after ${step.id}: got ${state.text} expected ${JSON.stringify(expectState)}`);
    }
    if (mismatches.length > 8) return;
  }
}

function directedWalk(model: NativeModel): { id: number; args: bigint[] }[] {
  const interp = new NativeInterp(model);
  const st = interp.init();
  const steps: { id: number; args: bigint[] }[] = [];
  if (model.actions[0]) {
    const refused = firstStatusArgs(model, interp, st, 0, 1);
    const accepted = firstStatusArgs(model, interp, st, 0, 0);
    if (refused) steps.push({ id: 0, args: refused });
    if (accepted) steps.push({ id: 0, args: accepted });
  }
  let rng = 20270102;
  const next = () => { rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0; return rng; };
  for (let i = 0; i < 80; i++) {
    const id = next() % model.actions.length;
    const action = model.actions[id];
    const args = action.params.map(p => {
      if (p.type.k === 'bool') return BigInt(next() % 2);
      if (p.type.k === 'str') return BigInt(model.strings.length === 0 ? 0 : next() % model.strings.length);
      return BigInt(next() % 7);
    });
    steps.push({ id, args });
  }
  return steps;
}

export async function conformHttp(model: NativeModel, bind: HttpBind, bin: string): Promise<{ ok: boolean; mismatches: string[]; exploration: { exhausted: boolean; states: number; method: 'exhaustive' | 'dst' } }> {
  const mismatches: string[] = [];
  await withServer(bin, async port => {
    await replaySteps(model, bind, port, directedWalk(model), mismatches, 'walk');
  });
  const explored = explore(model, { maxStates: 2500, maxMs: 3000 });
  const paths = [...explored.paths.values()];
  if (explored.exhausted) {
    for (const path of paths) {
      if (mismatches.length > 8) break;
      await withServer(bin, async port => {
        await replaySteps(model, bind, port, path.map(s => ({ id: s.action, args: s.args })), mismatches, 'exhaustive');
      });
    }
  }
  if (explored.violations.length) {
    for (const v of explored.violations) {
      const match = paths.find(p => p.map(s => `${model.actions[s.action].name}(${s.args.join(',')})`).join('>') === v.path.join('>'));
      if (!match) {
        mismatches.push(`counterexample path missing for ${v.invariant}`);
        continue;
      }
      await withServer(bin, async port => {
        await replaySteps(model, bind, port, match.map(s => ({ id: s.action, args: s.args })), mismatches, `counterexample ${v.invariant}`);
      });
    }
  }
  return {
    ok: mismatches.length === 0,
    mismatches,
    exploration: { exhausted: explored.exhausted, states: explored.states, method: explored.exhausted ? 'exhaustive' : 'dst' },
  };
}

function firstStatusArgs(
  model: NativeModel,
  interp: NativeInterp,
  st: State,
  actionId: number,
  status: number,
): bigint[] | null {
  const action = model.actions[actionId];
  if (!action) return null;
  const domains = action.params.map(p => {
    if (p.type.k === 'bool') return [0n, 1n];
    if (p.type.k === 'str') return Array.from({ length: Math.max(model.strings.length, 1) }, (_, i) => BigInt(i));
    return [0n, 1n, 2n, 3n, 4n, 5n, 6n];
  });
  const walk = (i: number, cur: bigint[]): bigint[] | null => {
    if (i === domains.length) {
      return interp.step(st, actionId, cur).status === status ? cur.slice() : null;
    }
    for (const v of domains[i] ?? [0n]) {
      cur.push(v);
      const hit = walk(i + 1, cur);
      cur.pop();
      if (hit) return hit;
    }
    return null;
  };
  return walk(0, []);
}

export async function mutationHttpCaught(model: NativeModel, bind: HttpBind, dir: string): Promise<boolean> {
  const corePath = path.join(dir, `${model.name}_core.c`);
  const orig = fs.readFileSync(corePath, 'utf8');
  const stepAt = orig.indexOf('static int32_t speckl_step_impl');
  if (stepAt < 0) return false;
  const head = orig.slice(0, stepAt);
  const body = orig.slice(stepAt);
  let mutatedBody = body.replace('if (!(', 'if ((');
  if (mutatedBody === body) mutatedBody = body.replace('return status;', 'return SPECKL_REFUSED;');
  if (mutatedBody === body) return false;
  fs.writeFileSync(corePath, head + mutatedBody);
  try {
    const bin = compileHttpApp(model, dir, 'http_mutant');
    const conf = await conformHttp(model, bind, bin);
    return !conf.ok;
  } catch {
    return true;
  } finally {
    fs.writeFileSync(corePath, orig);
  }
}

export function runHttpSim(bin: string, seed: number, runs: number, steps: number): { status: number; stdout: string; stderr: string } {
  const r = spawnSync(bin, ['--sim', '--seed', String(seed), '--runs', String(runs), '--steps', String(steps)], { encoding: 'utf8' });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}
