#!/usr/bin/env node
// HTTP load comparison: native musl/clang binary vs TypeScript over Node HTTP.
// Same routes, sequential keep-alive-free requests, one writer, ToggleSwitch and AccountLedger.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const examples = path.resolve(root, '..', 'examples');
const require = createRequire(path.join(root, 'package.json'));
const ts = require('typescript');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

function httpReq(port, method, url, body) {
  return new Promise((resolve, reject) => {
    const payload = body ?? '';
    const req = `${method} ${url} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`;
    const sock = net.connect(port, '127.0.0.1');
    const chunks = [];
    sock.on('connect', () => sock.write(req));
    sock.on('data', c => chunks.push(c));
    sock.on('error', reject);
    sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

async function waitReady(port) {
  const start = Date.now();
  while (Date.now() - start < 4000) {
    try { await httpReq(port, 'GET', '/healthz', ''); return; } catch { await new Promise(r => setTimeout(r, 30)); }
  }
  throw new Error(`server ${port} not ready`);
}

async function load(port, requests) {
  const t0 = process.hrtime.bigint();
  let ok = 0;
  for (const r of requests) {
    const raw = await httpReq(port, r.method, r.url, r.body);
    if (raw.startsWith('HTTP/1.1 200') || raw.startsWith('HTTP/1.1 409')) ok++;
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  return { requests: requests.length, ok, ms, rps: requests.length / (ms / 1000) };
}

function toggleReqs(n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push({ method: 'POST', url: i % 2 === 0 ? '/toggle/on' : '/toggle/off', body: '' });
  return out;
}

function ledgerReqs(n) {
  const out = [{ method: 'POST', url: '/accounts', body: JSON.stringify({ acctId: 1 }) }, { method: 'POST', url: '/accounts', body: JSON.stringify({ acctId: 2 }) }];
  for (let i = 0; i < n; i++) {
    const tid = 10 + i;
    out.push({ method: 'POST', url: '/transfers', body: JSON.stringify({ tid, from: 1, to: 2, amount: 0 }) });
    out.push({ method: 'POST', url: `/transfers/${tid}/commit`, body: '' });
  }
  return out;
}

function writeTsServer(dir, name, bind) {
  const src = `
import http from 'node:http';
import { ${name}Machine } from './${name}.js';
const machine = new ${name}Machine();
const bind = ${JSON.stringify(bind)};
function state() {
  const snap = machine.serialize().state;
  return snap;
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/healthz') { res.writeHead(200, {'content-type':'text/plain'}); res.end('ok'); return; }
  if (req.method === 'GET' && url.pathname === bind.state.path) { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify(state())); return; }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks).toString('utf8');
  for (const route of bind.actions) {
    if (route.method !== req.method) continue;
    const params = {};
    let pathOk = true;
    const rp = route.path.split('/');
    const up = url.pathname.split('/');
    if (rp.length !== up.length) continue;
    for (let i = 0; i < rp.length; i++) {
      const m = rp[i].match(/^\\{(.+)\\}$/);
      if (m) params[m[1]] = decodeURIComponent(up[i]);
      else if (rp[i] !== up[i]) { pathOk = false; break; }
    }
    if (!pathOk) continue;
    let json = {};
    if (body) { try { json = JSON.parse(body); } catch { res.writeHead(400); res.end('bad'); return; } }
    const action = route.name;
    const names = ${name}Machine.ACTIONS[action];
    const args = names.map(n => {
      const spec = route.args.find(a => a.param === n);
      if (!spec) return undefined;
      if (spec.source === 'body') return json[spec.field];
      if (spec.source === 'path') return Number.isNaN(Number(params[spec.field])) ? params[spec.field] : Number(params[spec.field]);
      return url.searchParams.get(spec.field);
    });
    try {
      const ret = machine[action](...args);
      res.writeHead(200, {'content-type':'application/json'});
      res.end(JSON.stringify({ status: 0, ret, state: state() }));
    } catch {
      res.writeHead(bind.refuse, {'content-type':'application/json'});
      res.end(JSON.stringify({ status: 1, state: state() }));
    }
    return;
  }
  res.writeHead(404); res.end('not found');
});
const port = Number(process.env.PORT || 0);
server.listen(port, '127.0.0.1', () => {
  const addr = server.address();
  console.log(JSON.stringify({ listening: addr.port }));
});
`;
  fs.writeFileSync(path.join(dir, 'server.mjs'), src);
}

async function benchOne(name, requests) {
  const spec = path.join(examples, `${name}.speckdl`);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), `speckl-http-bench-${name}-`));
  const gen = spawnSync(process.execPath, [path.join(root, 'dist/index.js'), spec, '-t', 'native', '-o', out], { encoding: 'utf8' });
  if (gen.status !== 0) throw new Error(gen.stderr || gen.stdout);
  const dir = path.join(out, name);
  const bin = path.join(dir, `${name}_http`);
  const cc = spawnSync('clang', ['-O2', '-o', bin, 'speckl_app.c', 'speckl_http.c', 'speckl_http_bind.c', 'vendor/picohttpparser.c', `${name}_core.c`, `${name}_tables.c`, '-I', dir, '-I', path.join(dir, 'vendor')], { cwd: dir, encoding: 'utf8' });
  if (cc.status !== 0) throw new Error(cc.stderr);
  const nativePort = await freePort();
  const native = spawn(bin, ['--listen', '--port', String(nativePort)], { stdio: 'ignore' });
  await waitReady(nativePort);
  const nativeLoad = await load(nativePort, requests);
  native.kill('SIGTERM');

  const tsOut = fs.mkdtempSync(path.join(os.tmpdir(), `speckl-http-ts-${name}-`));
  const tsGen = spawnSync(process.execPath, [path.join(root, 'dist/index.js'), spec, '-t', 'typescript', '-o', tsOut], { encoding: 'utf8' });
  if (tsGen.status !== 0) throw new Error(tsGen.stderr || tsGen.stdout);
  const tsFile = path.join(tsOut, `${name}.ts`);
  const js = ts.transpileModule(fs.readFileSync(tsFile, 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  fs.writeFileSync(path.join(tsOut, `${name}.js`), js);
  // Reuse the compiler bind parser through a tiny JSON dump.
  const bindDump = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { loadHttpBind } from ${JSON.stringify(pathToFileURL(path.join(root, 'dist/generators/native/bind.js')).href)};
    console.log(JSON.stringify(loadHttpBind(${JSON.stringify(path.join(examples, `${name}.http.bind`))})));
  `], { encoding: 'utf8' });
  if (bindDump.status !== 0) throw new Error(bindDump.stderr);
  writeTsServer(tsOut, name, JSON.parse(bindDump.stdout));
  const tsPort = await freePort();
  const node = spawn(process.execPath, [path.join(tsOut, 'server.mjs')], { env: { ...process.env, PORT: String(tsPort) }, stdio: ['ignore', 'pipe', 'pipe'] });
  await waitReady(tsPort);
  const tsLoad = await load(tsPort, requests);
  node.kill('SIGTERM');
  return { spec: name, native: nativeLoad, typescript: tsLoad };
}

const n = Number(process.env.SPECKL_HTTP_BENCH_N || 400);
const results = [];
results.push(await benchOne('ToggleSwitch', toggleReqs(n)));
results.push(await benchOne('AccountLedger', ledgerReqs(Math.floor(n / 4))));
console.log(JSON.stringify({ method: 'sequential HTTP/1.1 requests, Connection: close, same routes, one state writer', n, results }, null, 2));
