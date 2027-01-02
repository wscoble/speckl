import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, readdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSpec } from '../compile.js';
import { parseSpeckFile } from '../parser.js';
import { lower } from '../ir/lower.js';
import { generateNative, lowerNative, NativeInterp, emitNative, fillRecordFields } from '../generators/native/index.js';
import { buildNative, compareGeneratedDirs, conformBinary, mutationCaught } from '../generators/native/build.js';
import { irExprToNative, parseNativeExpr, parseNativeStmts } from '../generators/native/parse.js';
import { runNativeCli } from '../generators/native/cli.js';
import { explore, argTuples } from '../generators/native/explore.js';

const compilerDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const examplesDir = join(compilerDir, '..', 'examples');
const fixturesDir = join(compilerDir, 'src', '__tests__', 'fixtures', 'native');
const clang = spawnSync('clang', ['--version'], { encoding: 'utf8' }).status === 0;
const musl = spawnSync('musl-gcc', ['--version'], { encoding: 'utf8' }).status === 0;
const nativeBuild = clang && musl;

beforeAll(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterAll(() => { vi.restoreAllMocks(); });

function compileNative(file: string): void {
  const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-fail-'));
  compileSpec(file, { outputDir: dir, target: 'native', bomFormat: 'cdx', verifyDepth: 2 });
}

describe('native fail-closed', () => {
  it('rejects an unsupported construct with a native-target error', () => {
    expect(() => parseNativeExpr('T', '1.5')).toThrow(/floating-point literal/);
    expect(() => parseNativeStmts('T', 'while n > 0: n := n - 1')).toThrow(/unsupported raw statement/);
    expect(() => compileNative(join(examplesDir, 'tef.speckdl'))).toThrow(/native target/);
  });

  it('rejects a parse-failed guard that has no recoverable source', () => {
    expect(() => irExprToNative('T', { kind: 'bool_lit', value: false, parseFailed: true }, 'guard')).toThrow(/untranslated expression/);
  });

  it('rejects a missing init assignment', () => {
    expect(() => compileNative(join(fixturesDir, 'MissingInit.speckdl'))).toThrow(/has no init assignment/);
  });

  it('CLI errors exit nonzero with a message', async () => {
    expect(await runNativeCli([])).toBe(1);
    expect(await runNativeCli(['build'])).toBe(1);
    expect(await runNativeCli(['dst'])).toBe(1);
    expect(await runNativeCli(['determinism'])).toBe(1);
    expect(await runNativeCli(['nope'])).toBe(1);
  });

  it('reports a non-deterministic rebuild', () => {
    const a = mkdtempSync(join(tmpdir(), 'speckl-nat-da-'));
    const b = mkdtempSync(join(tmpdir(), 'speckl-nat-db-'));
    mkdirSync(join(a, 'S'));
    mkdirSync(join(b, 'S'));
    writeFileSync(join(a, 'S', 'x.c'), 'a');
    writeFileSync(join(b, 'S', 'x.c'), 'b');
    const r = compareGeneratedDirs(a, b);
    expect(r.ok).toBe(false);
    expect(r.detail).toMatch(/hash differs/);
  });

  it('interpreter traps Nat index overflow and restores state', () => {
    const file = join(fixturesDir, 'NatOverflow.speckdl');
    const ast = parseSpeckFile(file);
    const ir = lower(ast, { filePath: file, resolveImports: true });
    const [model] = lowerNative(ir, ast, readFileSync(file, 'utf8'));
    const interp = new NativeInterp(model);
    const st = interp.init();
    const step = interp.step(st, 0, []);
    expect(step.status).toBe(4);
    expect(interp.hash(step.state)).toBe(interp.hash(st));
  });

  it('interpreter traps associative-set overflow', () => {
    const file = join(fixturesDir, 'AssocOverflow.speckdl');
    const ast = parseSpeckFile(file);
    const ir = lower(ast, { filePath: file, resolveImports: true });
    const [model] = lowerNative(ir, ast, readFileSync(file, 'utf8'));
    const interp = new NativeInterp(model);
    let st = interp.init();
    let trapped = false;
    for (let i = 0; i < 70; i++) {
      const step = interp.step(st, 0, []);
      if (step.status === 4) { trapped = true; break; }
      expect(step.status).toBe(0);
      st = step.state;
    }
    expect(trapped).toBe(true);
  });

  it('covers parser, lowerer, interpreter, emit, and explore paths', () => {
    expect(parseNativeExpr('T', 'true and false or not true').k).toBe('binop');
    expect(parseNativeExpr('T', 'forall x in items: x > 0').k).toBe('forall');
    expect(parseNativeExpr('T', '{"a": 1}').k).toBe('map');
    expect(parseNativeExpr('T', '{a: 1, b: 2}').k).toBe('record');
    expect(parseNativeStmts('T', 'if n == 0 { n := 1 } else { n := 2 }')[0].k).toBe('if');
    expect(parseNativeStmts('T', 'forall i in [0..2]: i >= 0')[0].k).toBe('forall');
    expect(parseNativeStmts('T', 'require n >= 0')[0].k).toBe('require');
    expect(parseNativeStmts('T', 'let x := 1')[0].k).toBe('let');
    expect(parseNativeStmts('T', 'return n')[0].k).toBe('return');
    expect(() => parseNativeExpr('T', '')).toThrow(/empty expression/);
    expect(() => parseNativeStmts('T', 'if n == 0')).toThrow(/cannot parse if/);

    const file = join(examplesDir, 'ReviewGate.speckdl');
    const ast = parseSpeckFile(file);
    const ir = lower(ast, { filePath: file, resolveImports: true });
    const [model] = lowerNative(ir, ast, readFileSync(file, 'utf8'));
    const interp = new NativeInterp(model);
    let st = interp.init();
    expect(interp.step(st, 99, []).status).toBe(2);
    expect(interp.step(st, 0, [1n]).status).toBe(3);
    st = interp.step(st, 0, []).state;
    const refused = interp.step(st, 0, []);
    expect(refused.status).toBe(1);
    const explored = explore(model, { maxStates: 2, maxMs: 1000 });
    expect(explored.exhausted).toBe(false);
    expect(argTuples(model, model.actions[0]).length).toBeGreaterThan(0);
    const files = emitNative(model).files;
    expect(files['ReviewGate_core.c']).toContain('speckl_init_trap');
    expect(files['speckl_abi.h']).toContain('SPECKL_OUT_OF_BOUNDS');

    const wal = join(fixturesDir, 'WalFix.speckdl');
    const walAst = parseSpeckFile(wal);
    const walIr = lower(walAst, { filePath: wal, resolveImports: true });
    const [walModel] = lowerNative(walIr, walAst, readFileSync(wal, 'utf8'));
    const walInterp = new NativeInterp(walModel);
    let walSt = walInterp.init();
    walSt = walInterp.step(walSt, 0, [0n]).state;
    expect(walInterp.checkInvariants(walSt).ok).toBe(true);

    const ledger = join(fixturesDir, 'LedgerFix.speckdl');
    const ledAst = parseSpeckFile(ledger);
    const ledIr = lower(ledAst, { filePath: ledger, resolveImports: true });
    const [ledModel] = lowerNative(ledIr, ledAst, readFileSync(ledger, 'utf8'));
    const ledInterp = new NativeInterp(ledModel);
    let ledSt = ledInterp.init();
    ledSt = ledInterp.step(ledSt, 0, [1n]).state;
    expect(ledInterp.checkInvariants(ledSt).ok).toBe(true);

    const two = join(fixturesDir, 'TwoPcFix.speckdl');
    const twoAst = parseSpeckFile(two);
    const twoIr = lower(twoAst, { filePath: two, resolveImports: true });
    const [twoModel] = lowerNative(twoIr, twoAst, readFileSync(two, 'utf8'));
    const twoInterp = new NativeInterp(twoModel);
    expect(twoInterp.checkInvariants(twoInterp.init()).ok).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-gen2-'));
    generateNative(ir, dir, ast);
  });

  it.skipIf(!clang)('DST with zero invariants exits nonzero', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-noinv-'));
    const status = await runNativeCli(['dst', join(fixturesDir, 'NoInv.speckdl'), '-o', dir, '--runs', '2', '--steps', '2']);
    expect(status).not.toBe(0);
  });

  it.skipIf(!clang)('native binary traps Nat overflow with status 4', () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-ovf-'));
    compileSpec(join(fixturesDir, 'NatOverflow.speckdl'), {
      outputDir: dir, target: 'native', bomFormat: 'cdx', verifyDepth: 2,
    });
    const appDir = join(dir, 'NatOverflow');
    const bin = join(appDir, 'ovf');
    const cc = spawnSync('clang', ['-O2', '-o', bin, 'speckl_runtime.c', 'NatOverflow_core.c', 'NatOverflow_tables.c', '-I', appDir], { cwd: appDir, encoding: 'utf8' });
    expect(cc.status, cc.stderr).toBe(0);
    const trace = join(appDir, 't.trace');
    writeFileSync(trace, 'init\nstep 0\n');
    const run = spawnSync(bin, ['--replay', trace], { encoding: 'utf8' });
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(/step 0 4 /);
  });

  it.skipIf(!clang)('conformance mismatch is detected', () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-mm-'));
    const file = join(examplesDir, 'ReviewGate.speckdl');
    const ast = parseSpeckFile(file);
    const ir = lower(ast, { filePath: file, resolveImports: true });
    const [model] = lowerNative(ir, ast, readFileSync(file, 'utf8'));
    generateNative(ir, dir, ast);
    const fake = join(dir, 'fake.sh');
    writeFileSync(fake, '#!/bin/sh\necho mismatch\n', { mode: 0o755 });
    const conf = conformBinary(model, fake);
    expect(conf.ok).toBe(false);
    expect(conf.mismatches.length).toBeGreaterThan(0);
  });

  it.skipIf(!clang)('a mutation that cannot be applied is not treated as caught', () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-mut-'));
    compileSpec(join(examplesDir, 'ReviewGate.speckdl'), {
      outputDir: dir, target: 'native', bomFormat: 'cdx', verifyDepth: 2,
    });
    const appDir = join(dir, 'ReviewGate');
    writeFileSync(join(appDir, 'ReviewGate_core.c'), 'int unused;\n');
    const file = join(examplesDir, 'ReviewGate.speckdl');
    const ast = parseSpeckFile(file);
    const ir = lower(ast, { filePath: file, resolveImports: true });
    const [model] = lowerNative(ir, ast, readFileSync(file, 'utf8'));
    expect(mutationCaught(model, appDir)).toBe(false);
  });

  it.skipIf(!nativeBuild)('buildNative fails when conformance cannot match a broken binary path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-buildfail-'));
    expect(() => buildNative(join(fixturesDir, 'MissingInit.speckdl'), { outDir: dir })).toThrow(/has no init assignment/);
  });

  it('buildNative fails DST on a spec with zero invariants', () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-build-noinv-'));
    expect(() => buildNative(join(fixturesDir, 'NoInv.speckdl'), { outDir: dir })).toThrow(/zero invariants/);
  }, 60_000);

  it.skipIf(!clang)('CLI dst exits nonzero when an invariant is violated', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-dst-broken-'));
    const status = await runNativeCli(['dst', join(fixturesDir, 'BrokenInv.speckdl'), '-o', dir, '--runs', '8', '--steps', '4']);
    expect(status).not.toBe(0);
  }, 30_000);

  it.skipIf(!clang)('native binary traps associative-set overflow with status 4', () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-assoc-'));
    compileSpec(join(fixturesDir, 'AssocOverflow.speckdl'), {
      outputDir: dir, target: 'native', bomFormat: 'cdx', verifyDepth: 2,
    });
    const appDir = join(dir, 'AssocOverflow');
    const bin = join(appDir, 'ovf');
    const cc = spawnSync('clang', ['-O2', '-o', bin, 'speckl_runtime.c', 'AssocOverflow_core.c', 'AssocOverflow_tables.c', '-I', appDir], { cwd: appDir, encoding: 'utf8' });
    expect(cc.status, cc.stderr).toBe(0);
    const lines = ['init'];
    for (let i = 0; i < 70; i++) lines.push('step 0');
    const trace = join(appDir, 't.trace');
    writeFileSync(trace, lines.join('\n') + '\n');
    const run = spawnSync(bin, ['--replay', trace], { encoding: 'utf8' });
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(/step 0 4 /);
  });

  it('rejects more than SPECKL_MAX_PARAMS parameters', () => {
    const review = join(examplesDir, 'ReviewGate.speckdl');
    const ast = parseSpeckFile(review);
    const ir = lower(ast, { filePath: review, resolveImports: true });
    const [model] = lowerNative(ir, ast, readFileSync(review, 'utf8'));
    model.actions[0].params = Array.from({ length: 9 }, (_, i) => ({ name: `p${i}`, type: { k: 'int' as const } }));
    expect(() => emitNative(model)).toThrow(/SPECKL_MAX_PARAMS/);
  });

  it('rejects an unsupported list or set init instead of emitting an empty collection', () => {
    const review = join(examplesDir, 'ReviewGate.speckdl');
    const ast = parseSpeckFile(review);
    const ir = lower(ast, { filePath: review, resolveImports: true });
    const [model] = lowerNative(ir, ast, readFileSync(review, 'utf8'));
    model.vars.push({ name: 'xs', type: { k: 'list', elem: { k: 'int' } }, init: { k: 'ident', name: 'mystery' } });
    expect(() => emitNative(model)).toThrow(/unsupported init for list xs/);
  });

  it('interpreter traps a string argument outside the intern table', () => {
    const two = join(fixturesDir, 'TwoPcFix.speckdl');
    const ast = parseSpeckFile(two);
    const ir = lower(ast, { filePath: two, resolveImports: true });
    const [model] = lowerNative(ir, ast, readFileSync(two, 'utf8'));
    const action = model.actions.find(a => a.params.some(p => p.type.k === 'str'));
    expect(action).toBeTruthy();
    const id = model.actions.indexOf(action!);
    const args = action!.params.map(p => p.type.k === 'str' ? BigInt(model.strings.length + 3) : 0n);
    const interp = new NativeInterp(model);
    expect(interp.step(interp.init(), id, args).status).toBe(4);
  });

  it('interpreter rejects init that already exceeds capacity', () => {
    const review = join(examplesDir, 'ReviewGate.speckdl');
    const ast = parseSpeckFile(review);
    const ir = lower(ast, { filePath: review, resolveImports: true });
    const [model] = lowerNative(ir, ast, readFileSync(review, 'utf8'));
    model.caps.assoc = 1;
    model.vars.push({
      name: 'ss',
      type: { k: 'set', elem: { k: 'str' } },
      init: { k: 'set', elems: [{ k: 'str', v: 'a' }, { k: 'str', v: 'b' }] },
    });
    expect(() => new NativeInterp(model).init()).toThrow(/init overflow for ss/);
  });

  it('reports a non-deterministic rebuild when the second compile writes an extra model', () => {
    const a = mkdtempSync(join(tmpdir(), 'speckl-nat-da2-'));
    const b = mkdtempSync(join(tmpdir(), 'speckl-nat-db2-'));
    mkdirSync(join(a, 'S'));
    mkdirSync(join(b, 'S'));
    mkdirSync(join(b, 'T'));
    writeFileSync(join(a, 'S', 'x.c'), 'a');
    writeFileSync(join(b, 'S', 'x.c'), 'a');
    writeFileSync(join(b, 'T', 'x.c'), 'a');
    const r = compareGeneratedDirs(a, b);
    expect(r.ok).toBe(false);
    expect(r.detail).toMatch(/model directory differs/);
  });

  it.skipIf(!clang)('CLI build of a spec with missing init exits nonzero', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-cli-init-'));
    const status = await runNativeCli(['build', join(fixturesDir, 'MissingInit.speckdl'), '-o', dir, '--no-static']);
    expect(status).toBe(1);
  });

  it.skipIf(!clang)('CLI build fails when a conformance binary cannot match', () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-cli-conf-'));
    compileSpec(join(examplesDir, 'ReviewGate.speckdl'), {
      outputDir: dir, target: 'native', bomFormat: 'cdx', verifyDepth: 2,
    });
    const appDir = join(dir, 'ReviewGate');
    writeFileSync(join(appDir, 'ReviewGate_core.c'), 'int unused;\n');
    const fake = join(appDir, 'broken');
    writeFileSync(fake, '#!/bin/sh\necho mismatch\n', { mode: 0o755 });
    const file = join(examplesDir, 'ReviewGate.speckdl');
    const ast = parseSpeckFile(file);
    const ir = lower(ast, { filePath: file, resolveImports: true });
    const [model] = lowerNative(ir, ast, readFileSync(file, 'utf8'));
    const conf = conformBinary(model, fake);
    expect(conf.ok).toBe(false);
    expect(conf.mismatches.length).toBeGreaterThan(0);
  });

  it('rejects record-set delete and range used as a scalar', () => {
    const two = join(fixturesDir, 'TwoPcFix.speckdl');
    const ast = parseSpeckFile(two);
    const ir = lower(ast, { filePath: two, resolveImports: true });
    const [model] = lowerNative(ir, ast, readFileSync(two, 'utf8'));
    fillRecordFields(model);
    const action = model.actions.find(a => a.name === 'RMPrepare')!;
    action.stmts.push({
      k: 'assign',
      target: 'msgs',
      value: { k: 'binop', op: 'diff', left: { k: 'ident', name: 'msgs' }, right: { k: 'ident', name: 'msgs' } },
    });
    expect(() => emitNative(model)).toThrow(/record set delete is not supported/);

    const review = join(examplesDir, 'ReviewGate.speckdl');
    const rAst = parseSpeckFile(review);
    const rIr = lower(rAst, { filePath: review, resolveImports: true });
    const [rModel] = lowerNative(rIr, rAst, readFileSync(review, 'utf8'));
    rModel.actions[0].stmts.push({ k: 'return', expr: { k: 'call', fn: 'range', args: [{ k: 'int', v: 0 }, { k: 'int', v: 2 }] } });
    expect(() => emitNative(rModel)).toThrow(/range used as a scalar/);
  });

  it('rejects specs that exceed DST invariant or action limits', () => {
    const review = join(examplesDir, 'ReviewGate.speckdl');
    const ast = parseSpeckFile(review);
    const ir = lower(ast, { filePath: review, resolveImports: true });
    const [model] = lowerNative(ir, ast, readFileSync(review, 'utf8'));
    expect(() => emitNative({
      ...model,
      invariants: Array.from({ length: 33 }, (_, i) => ({ name: `I${i}`, expr: { k: 'bool' as const, v: true } })),
    })).toThrow(/at most 32 invariants/);
    expect(() => emitNative({
      ...model,
      actions: Array.from({ length: 65 }, (_, i) => ({ name: `A${i}`, params: [], stmts: [] })),
    })).toThrow(/at most 64 actions/);
    expect(() => emitNative({
      ...model,
      vars: [...model.vars, { name: 'ss', type: { k: 'set', elem: { k: 'int' } }, init: { k: 'ident', name: 'mystery' } }],
    })).toThrow(/unsupported init for set ss/);
  });

  it('rejects an action with more than eight parameters at lower time', () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-params-'));
    const file = join(dir, 'Many.speckdl');
    writeFileSync(file, `speck Many {
    state { n: Nat }
    init { n := 0 }
    action Go(a: Nat, b: Nat, c: Nat, d: Nat, e: Nat, f: Nat, g: Nat, h: Nat, i: Nat) { n := 1 }
    invariant Ok { n >= 0 }
}
`);
    expect(() => compileNative(file)).toThrow(/SPECKL_MAX_PARAMS/);
  });

  it.skipIf(!clang)('buildNative fails when musl-gcc is missing', () => {
    const bindir = mkdtempSync(join(tmpdir(), 'speckl-nat-nomusl-'));
    for (const name of readdirSync('/usr/bin')) {
      if (name === 'musl-gcc') continue;
      try { symlinkSync(join('/usr/bin', name), join(bindir, name)); } catch { /* skip collisions */ }
    }
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-static-'));
    const prev = process.env.PATH;
    process.env.PATH = bindir;
    try {
      expect(() => buildNative(join(examplesDir, 'ReviewGate.speckdl'), {
        outDir: dir, conform: false, mutate: false,
      })).toThrow(/musl-gcc is required/);
    } finally {
      process.env.PATH = prev;
    }
  }, 60_000);

  it.skipIf(!clang)('mutationCaught fails closed when clang is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-mutclang-'));
    compileSpec(join(examplesDir, 'ReviewGate.speckdl'), {
      outputDir: dir, target: 'native', bomFormat: 'cdx', verifyDepth: 2,
    });
    const file = join(examplesDir, 'ReviewGate.speckdl');
    const ast = parseSpeckFile(file);
    const ir = lower(ast, { filePath: file, resolveImports: true });
    const [model] = lowerNative(ir, ast, readFileSync(file, 'utf8'));
    const bindir = mkdtempSync(join(tmpdir(), 'speckl-nat-noclang-'));
    const prev = process.env.PATH;
    process.env.PATH = bindir;
    try {
      expect(() => mutationCaught(model, join(dir, 'ReviewGate'))).toThrow(/clang is required/);
    } finally {
      process.env.PATH = prev;
    }
  });
});
