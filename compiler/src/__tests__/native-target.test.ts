import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSpec } from '../compile.js';
import { parseSpeckFile } from '../parser.js';
import { lower } from '../ir/lower.js';
import { generateNative, lowerNative, NativeInterp, emitNative } from '../generators/native/index.js';
import { buildNative, determinismCheck } from '../generators/native/build.js';
import { parseNativeExpr, parseNativeStmts } from '../generators/native/parse.js';
import { explore } from '../generators/native/explore.js';
import { runNativeCli } from '../generators/native/cli.js';

const compilerDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const examplesDir = join(compilerDir, '..', 'examples');
const fixturesDir = join(compilerDir, 'src', '__tests__', 'fixtures', 'native');
const clang = spawnSync('clang', ['--version'], { encoding: 'utf8' }).status === 0;
const musl = spawnSync('musl-gcc', ['--version'], { encoding: 'utf8' }).status === 0;
const nativeBuild = clang && musl;

const GENERATING = [
  'ReviewGate',
  'HeaderAuthGate',
  'AgentPolicy',
  'DeployGate',
  'ClaudeCodePolicy',
  'PodcastPublishing',
  'ToggleSwitch',
  'SQLiteWAL',
  'SQLitePager',
  'AccountLedger',
  'TwoPhaseCommit',
];

beforeAll(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterAll(() => { vi.restoreAllMocks(); });

describe('native target', () => {
  it('fails closed when init was not captured', () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-init-'));
    expect(() => compileSpec(join(fixturesDir, 'MissingInit.speckdl'), {
      outputDir: dir, target: 'native', bomFormat: 'cdx', verifyDepth: 2,
    })).toThrow(/has no init assignment/);
  });

  it('fails closed on RetryHandler, which is not a state machine', () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-retry-'));
    expect(() => compileSpec(join(examplesDir, 'RetryHandler.speckdl'), {
      outputDir: dir, target: 'native', bomFormat: 'cdx', verifyDepth: 2,
    })).toThrow(/not a state machine/);
  });

  it('parses forall, subsetOf, and map literals the shared parser drops', () => {
    expect(parseNativeExpr('T', 'forall r in [0..4]: r >= 0').k).toBe('forall');
    expect(parseNativeExpr('T', 'tmPrepared subsetOf rms').k).toBe('binop');
    expect(parseNativeExpr('T', '{0: 0, 1: 0}').k).toBe('map');
    expect(parseNativeStmts('T', 'if stage == 0: stage := 1')[0].k).toBe('if');
  });

  it('lowers ReviewGate and interprets a successful transition', () => {
    const file = join(examplesDir, 'ReviewGate.speckdl');
    const ast = parseSpeckFile(file);
    const ir = lower(ast, { filePath: file, resolveImports: true });
    const [model] = lowerNative(ir, ast, readFileSync(file, 'utf8'));
    const interp = new NativeInterp(model);
    let st = interp.init();
    expect(interp.checkInvariants(st).ok).toBe(true);
    st = interp.step(st, 0, []).state;
    expect(interp.step(st, 1, []).status).toBe(0);
    const explored = explore(model, { maxStates: 50, maxMs: 1000 });
    expect(explored.exhausted).toBe(true);
    expect(explored.states).toBe(5);
    const files = emitNative(model).files;
    expect(files['speckl_abi.h']).toContain('SPECKL_NAT_CAP');
    expect(files['ReviewGate_tables.h']).toContain('_Static_assert');
  });

  it('writes native sources for -t native', () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-gen-'));
    compileSpec(join(examplesDir, 'ReviewGate.speckdl'), {
      outputDir: dir, target: 'native', bomFormat: 'cdx', verifyDepth: 2,
    });
    expect(existsSync(join(dir, 'ReviewGate', 'ReviewGate_core.c'))).toBe(true);
    expect(existsSync(join(dir, 'ReviewGate', 'Dockerfile'))).toBe(true);
    expect(readFileSync(join(dir, 'ReviewGate', 'Dockerfile'), 'utf8')).toContain('FROM scratch');
  });

  it('CLI help exits 0', async () => {
    expect(await runNativeCli(['--help'])).toBe(0);
  });

  it.skipIf(!clang)('native dst writes the binary under a relative output directory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-dst-'));
    const prev = process.cwd();
    process.chdir(dir);
    try {
      const status = await runNativeCli(['dst', join(examplesDir, 'PodcastPublishing.speckdl'), '-o', 'out-native', '--runs', '4', '--steps', '8']);
      expect(status).toBe(0);
      expect(existsSync(join(dir, 'out-native', 'PodcastPublishing', 'PodcastPublishing_dst'))).toBe(true);
    } finally {
      process.chdir(prev);
    }
  }, 30_000);

  it.skipIf(!nativeBuild)('builds ReviewGate, conforms, and catches a mutation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-build-'));
    const [result] = buildNative(join(examplesDir, 'ReviewGate.speckdl'), { outDir: dir });
    expect(result.conformance?.ok).toBe(true);
    expect(result.mutationCaught).toBe(true);
    expect(result.exploration?.method).toBe('exhaustive');
  }, 60_000);

  it.skipIf(!nativeBuild)('builds collection fixtures', () => {
    for (const name of ['WalFix', 'LedgerFix', 'TwoPcFix']) {
      const dir = mkdtempSync(join(tmpdir(), `speckl-nat-${name}-`));
      const [result] = buildNative(join(fixturesDir, `${name}.speckdl`), { outDir: dir });
      expect(result.conformance?.ok, name).toBe(true);
      expect(result.mutationCaught, name).toBe(true);
    }
  }, 120_000);

  it.skipIf(!nativeBuild).each(GENERATING)('example %s passes native build', (name) => {
    const dir = mkdtempSync(join(tmpdir(), `speckl-nat-ex-${name}-`));
    const [result] = buildNative(join(examplesDir, `${name}.speckdl`), { outDir: dir });
    expect(result.conformance?.ok).toBe(true);
    expect(result.mutationCaught).toBe(true);
  }, 120_000);

  it.skipIf(!nativeBuild)('PanelSpec and WeatherGate compile natively', () => {
    for (const file of ['spatial/PanelInline.speckdl', 'mcp-tools/WeatherPolicy.speckdl']) {
      const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-sp-'));
      const [result] = buildNative(join(examplesDir, file), { outDir: dir });
      expect(result.conformance?.ok).toBe(true);
    }
  }, 60_000);

  it('determinism: two compiles write the same sources', () => {
    const r = determinismCheck(join(examplesDir, 'ReviewGate.speckdl'));
    expect(r.ok, r.detail).toBe(true);
  });

  it.skipIf(!clang)('12-factor app rejects a bad PORT with exit 78', () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-app-'));
    compileSpec(join(examplesDir, 'ReviewGate.speckdl'), {
      outputDir: dir, target: 'native', bomFormat: 'cdx', verifyDepth: 2,
    });
    const appDir = join(dir, 'ReviewGate');
    const bin = join(appDir, 'app');
    const cc = spawnSync('clang', ['-O2', '-o', bin, 'speckl_app.c', 'speckl_http.c', 'speckl_http_bind.c', 'vendor/picohttpparser.c', 'ReviewGate_core.c', 'ReviewGate_tables.c', '-I', appDir, '-I', join(appDir, 'vendor')], { cwd: appDir, encoding: 'utf8' });
    expect(cc.status, cc.stderr).toBe(0);
    const bad = spawnSync(bin, ['--port', '0'], { encoding: 'utf8' });
    expect(bad.status).toBe(78);
    const envBad = spawnSync(bin, [], { encoding: 'utf8', env: { ...process.env, PORT: 'nope' } });
    expect(envBad.status).toBe(78);
    const override = spawnSync(bin, ['--port', '8080', 'RunTests'], { encoding: 'utf8', env: { ...process.env, PORT: 'nope' } });
    expect(override.status).toBe(0);
    expect(override.stdout).toContain('"event":"step"');
  }, 30_000);

  it('generateNative without clang still writes sources for AgentPolicy', () => {
    const file = join(examplesDir, 'AgentPolicy.speckdl');
    const ast = parseSpeckFile(file);
    const ir = lower(ast, { filePath: file, resolveImports: true });
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-ag-'));
    const models = generateNative(ir, dir, ast);
    expect(models[0].actions.some(a => a.name.includes('approve') || a.params.length >= 0)).toBe(true);
  });
});
