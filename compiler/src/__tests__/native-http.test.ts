import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import net from 'node:net';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import SwaggerParser from '@apidevtools/swagger-parser';
import { parseSpeckFile } from '../parser.js';
import { lower } from '../ir/lower.js';
import { generateNative, lowerNative, fillRecordFields } from '../generators/native/index.js';
import { parseHttpBind, validateHttpBind, requireHttpBind, findHttpBind } from '../generators/native/bind.js';
import { openApiFromBind } from '../generators/native/openapi-bind.js';
import { emitHttpBindC } from '../generators/native/emit-http.js';
import { runNativeCli, runOpenApiCli } from '../generators/native/cli.js';
import { compileHttpApp, conformHttp, mutationHttpCaught, runHttpSim, withServer, httpJson } from '../generators/native/http-wire.js';

const compilerDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const examplesDir = join(compilerDir, '..', 'examples');
const clang = spawnSync('clang', ['--version'], { encoding: 'utf8' }).status === 0;
const musl = spawnSync('musl-gcc', ['--version'], { encoding: 'utf8' }).status === 0;

beforeAll(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterAll(() => { vi.restoreAllMocks(); });

function load(name: string) {
  const file = join(examplesDir, `${name}.speckdl`);
  const ast = parseSpeckFile(file);
  const ir = lower(ast, { filePath: file, resolveImports: true });
  const [model] = lowerNative(ir, ast, readFileSync(file, 'utf8'));
  fillRecordFields(model);
  return { file, model };
}

describe('native HTTP binding', () => {
  it('parses a sibling HTTP binding and rejects malformed input', () => {
    const bind = parseHttpBind(readFileSync(join(examplesDir, 'ToggleSwitch.http.bind'), 'utf8'));
    expect(bind.actions.map(a => a.name)).toEqual(['TurnOn', 'TurnOff']);
    expect(bind.refuse).toBe(409);
    expect(() => parseHttpBind('nope')).toThrow(/bind http/);
    expect(() => parseHttpBind('bind http X {\n  refuse 200\n}\n')).toThrow(/4xx/);
    expect(() => parseHttpBind('bind http X {\n  speck X\n')).toThrow(/closing/);
    expect(() => parseHttpBind('bind http X {\n  speck X\n  wat\n}\n')).toThrow(/cannot parse/);
  });

  it('validates bindings against the native model and fails closed', () => {
    const { file, model } = load('ToggleSwitch');
    const bind = requireHttpBind(file, model);
    expect(bind.speck).toBe('ToggleSwitch');
    const bad = parseHttpBind('bind http ToggleSwitch {\n  speck ToggleSwitch\n  state GET /state\n}\n');
    expect(() => validateHttpBind(bad, model)).toThrow(/no HTTP route/);
    expect(findHttpBind(join(examplesDir, 'ReviewGate.speckdl'))).toBeNull();
    expect(() => requireHttpBind(join(examplesDir, 'ReviewGate.speckdl'), load('ReviewGate').model)).toThrow(/missing HTTP binding/);
  });

  it('emits OpenAPI 3.1 from the binding and swagger-parser accepts it', async () => {
    for (const name of ['ToggleSwitch', 'AccountLedger', 'TwoPhaseCommit']) {
      const { file, model } = load(name);
      const bind = requireHttpBind(file, model);
      const doc = openApiFromBind(bind, model);
      expect(doc.openapi).toBe('3.1.0');
      await SwaggerParser.validate(doc as any);
      const c = emitHttpBindC(bind, model);
      expect(c).toContain('speckl_http_bound = 1');
      expect(emitHttpBindC(null, model)).toContain('speckl_http_bound = 0');
    }
  });

  it('openapi CLI writes a document and fails closed without a binding', () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-openapi-'));
    const out = join(dir, 'toggle.json');
    expect(runOpenApiCli([join(examplesDir, 'ToggleSwitch.speckdl'), '-o', out])).toBe(0);
    expect(JSON.parse(readFileSync(out, 'utf8')).openapi).toBe('3.1.0');
    expect(runOpenApiCli([join(examplesDir, 'ReviewGate.speckdl')])).toBe(1);
    expect(runOpenApiCli([])).toBe(1);
    expect(runOpenApiCli(['--help'])).toBe(0);
  });

  it('generateNative writes bind tables and OpenAPI next to a bound speck', () => {
    const { file, model } = load('AccountLedger');
    const ast = parseSpeckFile(file);
    const ir = lower(ast, { filePath: file, resolveImports: true });
    const dir = mkdtempSync(join(tmpdir(), 'speckl-http-gen-'));
    generateNative(ir, dir, ast);
    expect(existsSync(join(dir, 'AccountLedger', 'speckl_http_bind.c'))).toBe(true);
    expect(existsSync(join(dir, 'AccountLedger', 'AccountLedger.openapi.json'))).toBe(true);
    expect(readFileSync(join(dir, 'AccountLedger', 'Dockerfile'), 'utf8')).toContain('picohttpparser.c');
    expect(model.actions.length).toBe(4);
  });

  it.skipIf(!clang || !musl)('replays ToggleSwitch, AccountLedger, and TwoPhaseCommit over HTTP', async () => {
    for (const name of ['ToggleSwitch', 'AccountLedger', 'TwoPhaseCommit']) {
      const dir = mkdtempSync(join(tmpdir(), `speckl-http-${name}-`));
      const status = await runNativeCli(['http-conform', join(examplesDir, `${name}.speckdl`), '-o', dir]);
      expect(status, name).toBe(0);
    }
  }, 180_000);

  it.skipIf(!clang)('sim DST with network faults is seed-reproducible and fails closed without a binding', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-http-sim-'));
    const a = await runNativeCli(['http-sim', join(examplesDir, 'ToggleSwitch.speckdl'), '-o', dir, '--seed', '11', '--runs', '6', '--steps', '8']);
    expect(a).toBe(0);
    const b = await runNativeCli(['http-sim', join(examplesDir, 'AccountLedger.speckdl'), '-o', dir, '--seed', '11', '--runs', '6', '--steps', '8']);
    expect(b).toBe(0);
    const c = await runNativeCli(['http-sim', join(examplesDir, 'TwoPhaseCommit.speckdl'), '-o', dir, '--seed', '11', '--runs', '6', '--steps', '8']);
    expect(c).toBe(0);
    const bin = join(dir, 'ToggleSwitch', 'ToggleSwitch_app');
    const first = runHttpSim(bin, 11, 12, 16);
    const second = runHttpSim(bin, 11, 12, 16);
    expect(first.status).toBe(0);
    expect(second.stdout).toBe(first.stdout);
    expect(first.stdout).toContain('"dropped":');
    expect(first.stdout).toContain('"reordered":');
    expect(await runNativeCli(['http-sim', join(examplesDir, 'ReviewGate.speckdl'), '-o', dir])).toBe(1);
    expect(await runNativeCli(['http-conform'])).toBe(1);
  }, 120_000);

  it.skipIf(!clang)('wire mutation is caught for ToggleSwitch', async () => {
    const { file, model } = load('ToggleSwitch');
    const ast = parseSpeckFile(file);
    const ir = lower(ast, { filePath: file, resolveImports: true });
    const dir = mkdtempSync(join(tmpdir(), 'speckl-http-mut-'));
    generateNative(ir, dir, ast);
    const appDir = join(dir, 'ToggleSwitch');
    const bind = requireHttpBind(file, model);
    const bin = compileHttpApp(model, appDir);
    const conf = await conformHttp(model, bind, bin);
    expect(conf.ok).toBe(true);
    expect(await mutationHttpCaught(model, bind, appDir)).toBe(true);
    const sim = runHttpSim(bin, 3, 4, 6);
    expect(sim.status).toBe(0);
    expect(sim.stdout).toContain('"violations":0');
  }, 120_000);

  it.skipIf(!clang)('closes an idle HTTP connection after HTTP_TIMEOUT_MS', async () => {
    const { file, model } = load('ToggleSwitch');
    const ast = parseSpeckFile(file);
    const ir = lower(ast, { filePath: file, resolveImports: true });
    const dir = mkdtempSync(join(tmpdir(), 'speckl-http-timeout-'));
    generateNative(ir, dir, ast);
    const bin = compileHttpApp(model, join(dir, 'ToggleSwitch'));
    await withServer(bin, async port => {
      await new Promise<void>((resolve, reject) => {
        const sock = net.connect(port, '127.0.0.1');
        const t = setTimeout(() => { sock.destroy(); reject(new Error('idle connection stayed open')); }, 1500);
        sock.on('close', () => { clearTimeout(t); resolve(); });
        sock.on('error', () => { clearTimeout(t); resolve(); });
      });
      const health = await httpJson(port, 'GET', '/healthz');
      expect(health.status).toBe(200);
    }, { ...process.env, HTTP_TIMEOUT_MS: '200' });
  }, 30_000);

  it('rejects a binding whose path arg is missing from the route', () => {
    const { model } = load('AccountLedger');
    const bind = parseHttpBind(`bind http AccountLedger {
  speck AccountLedger
  state GET /state
  action OpenAccount POST /accounts
    arg acctId body acctId
  action CreateTransfer POST /transfers
    arg tid body tid
    arg from body from
    arg to body to
    arg amount body amount
  action CommitTransfer POST /commit
    arg tid path tid
  action VoidTransfer POST /transfers/{tid}/void
    arg tid path tid
}
`);
    expect(() => validateHttpBind(bind, model)).toThrow(/path arg/);
  });

  it('rejects an unsupported collection parameter on an HTTP action', () => {
    const { model } = load('ToggleSwitch');
    model.actions[0].params.push({ name: 'xs', type: { k: 'list', elem: { k: 'int' } } });
    const bind = parseHttpBind(`bind http ToggleSwitch {
  speck ToggleSwitch
  state GET /state
  action TurnOn POST /toggle/on
    arg xs body xs
  action TurnOff POST /toggle/off
}
`);
    expect(() => validateHttpBind(bind, model)).toThrow(/unsupported HTTP type/);
  });
});
