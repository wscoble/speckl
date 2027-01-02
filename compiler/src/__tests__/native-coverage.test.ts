import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSpeckFile } from '../parser.js';
import { lower } from '../ir/lower.js';
import { generateNative, lowerNative, NativeInterp, emitNative } from '../generators/native/index.js';
import { compareGeneratedDirs } from '../generators/native/build.js';
import { runNativeCli } from '../generators/native/cli.js';
import { mkdirSync } from 'node:fs';
import { parseNativeExpr, parseNativeStmts, irExprToNative, collectStrings, collectStringsStmt } from '../generators/native/parse.js';
import { explore } from '../generators/native/explore.js';
import { hashState } from '../generators/native/interpret.js';
import { typeKey, isScalar, type NativeExpr, type NativeModel } from '../generators/native/types.js';
import { fillRecordFields } from '../generators/native/lower.js';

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

function load(file: string) {
  const ast = parseSpeckFile(file);
  const ir = lower(ast, { filePath: file, resolveImports: true });
  const [model] = lowerNative(ir, ast, readFileSync(file, 'utf8'));
  return { ast, ir, model };
}

describe('native coverage', () => {
  it('covers type helpers, parser edge cases, and IR recovery', () => {
    expect(typeKey({ k: 'int' })).toBe('int');
    expect(typeKey({ k: 'record', name: 'R' })).toBe('record:R');
    expect(typeKey({ k: 'map', key: { k: 'str' }, val: { k: 'int' } })).toBe('map:str:int');
    expect(typeKey({ k: 'set', elem: { k: 'nat' as never } })).toContain('set:');
    expect(typeKey({ k: 'list', elem: { k: 'int' } })).toBe('list:int');
    expect(typeKey({ k: 'option', of: { k: 'bool' } })).toBe('option:bool');
    expect(isScalar({ k: 'bool' })).toBe(true);
    expect(isScalar({ k: 'set', elem: { k: 'int' } })).toBe(false);

    expect(parseNativeExpr('T', '1 + 2 * 3').k).toBe('binop');
    expect(parseNativeExpr('T', 'n implies n >= 0').k).toBe('binop');
    expect(parseNativeExpr('T', 'if n == 0: 1 else 2').k).toBe('if');
    expect(() => parseNativeExpr('T', 'if n == 0: 1 else: 2')).toThrow(/cannot parse expression/);
    expect(parseNativeExpr('T', '[0..3]').k).toBe('call');
    expect(parseNativeExpr('T', '{0: 1, 1: 2}').k).toBe('map');
    expect(() => parseNativeExpr('T', '{...x}')).toThrow(/record spread|cannot parse/);
    expect(parseNativeExpr('T', '{1, 2, 3}').k).toBe('set');
    expect(parseNativeExpr('T', 'null').k).toBe('null');
    expect(parseNativeExpr('T', '-n').k).toBe('unop');
    expect(() => parseNativeExpr('T', '{0: 1, a: 2}')).toThrow(/mixed map\/record/);
    expect(parseNativeStmts('T', 'this.n := 1')[0].k).toBe('assign');
    expect(parseNativeStmts('T', 'n[0] := 1')[0].k).toBe('assign');
    expect(parseNativeStmts('T', '')).toEqual([]);
    expect(() => parseNativeStmts('T', 'let')).toThrow(/unsupported raw statement|cannot parse let/);
    expect(() => parseNativeStmts('T', 'forall x')).toThrow(/cannot parse forall/);
    expect(() => parseNativeStmts('T', 'if n == 0 { n := 1')).toThrow(/unbalanced braces/);

    expect(irExprToNative('T', { kind: 'bool_lit', value: true }).k).toBe('bool');
    expect(irExprToNative('T', { kind: 'int_lit', value: 3 }).k).toBe('int');
    expect(irExprToNative('T', { kind: 'string_lit', value: 'a' }).k).toBe('str');
    expect(irExprToNative('T', { kind: 'ident', name: 'emptySet' }).k).toBe('call');
    expect(irExprToNative('T', { kind: 'ident', name: 'true' }).k).toBe('bool');
    expect(irExprToNative('T', { kind: 'ident', name: 'this' }).k).toBe('ident');
    expect(irExprToNative('T', { kind: 'field', target: { kind: 'ident', name: 'this' }, field: 'n' }).k).toBe('ident');
    expect(irExprToNative('T', {
      kind: 'binop', op: '+',
      left: { kind: 'int_lit', value: 1 },
      right: { kind: 'int_lit', value: 2 },
    }).k).toBe('binop');
    expect(irExprToNative('T', {
      kind: 'call', fn: 'implies',
      args: [{ kind: 'bool_lit', value: true }, { kind: 'bool_lit', value: false }],
    }).k).toBe('binop');
    expect(() => irExprToNative('T', { kind: 'float_lit', value: 1.2 })).toThrow(/floating-point/);
    expect(() => irExprToNative('T', undefined)).toThrow(/missing expression/);
    expect(irExprToNative('T', { kind: 'bool_lit', value: false, parseFailed: true, source: 'n >= 0' }).k).toBe('binop');
    expect(irExprToNative('T', {
      kind: 'map_lit',
      entries: [{ key: { kind: 'int_lit', value: 0 }, value: { kind: 'int_lit', value: 1 } }],
    }).k).toBe('map');
    expect(irExprToNative('T', {
      kind: 'set_lit',
      elements: [{ kind: 'string_lit', value: 'rm1' }],
    }).k).toBe('set');
    expect(parseNativeExpr('T', 'tmState == "committed" implies forall rm in rms: rmState[rm] == "committed"').k).toBe('binop');
  });

  it('interprets collection fixtures and reports a broken invariant', () => {
    const two = load(join(fixturesDir, 'TwoPcFix.speckdl'));
    const interp = new NativeInterp(two.model);
    let st = interp.init();
    st = interp.step(st, 0, []).state;
    const prep = two.model.actions.findIndex(a => a.name === 'RMPrepare');
    const rm = two.model.strings.indexOf('rm1');
    st = interp.step(st, prep, [BigInt(rm < 0 ? 0 : rm)]).state;
    expect(hashState(two.model, st).length).toBeGreaterThan(0);
    fillRecordFields(two.model);
    const files = emitNative(two.model).files;
    expect(files['TwoPcFix_core.c']).toContain('speckl_recset_add_');
    expect(files['TwoPcFix_core.c']).toContain('forall');

    const broken = load(join(fixturesDir, 'BrokenInv.speckdl'));
    const bInterp = new NativeInterp(broken.model);
    const start = bInterp.init();
    const stepped = bInterp.step(start, 0, []);
    expect(stepped.invariant).toBe(false);
    const explored = explore(broken.model, { maxStates: 20, maxMs: 1000 });
    expect(explored.violations.some(v => v.invariant === 'AlwaysZero')).toBe(true);

    const primed = load(join(fixturesDir, 'Primed.speckdl'));
    expect(primed.model.skippedPrimed).toContain('NextGrows');
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-prime-'));
    expect(() => generateNative(primed.ir, dir)).toThrow(/AST speck is missing/);
    generateNative(primed.ir, dir, primed.ast);

    const led = load(join(fixturesDir, 'LedgerFix.speckdl'));
    const lInterp = new NativeInterp(led.model);
    let lst = lInterp.init();
    const open = led.model.actions.findIndex(a => a.name === 'OpenAccount');
    const create = led.model.actions.findIndex(a => a.name === 'CreateTransfer');
    const commit = led.model.actions.findIndex(a => a.name === 'CommitTransfer');
    lst = lInterp.step(lst, open, [1n]).state;
    lst = lInterp.step(lst, open, [2n]).state;
    lst = lInterp.step(lst, create, [1n, 1n, 2n, 0n]).state;
    lst = lInterp.step(lst, commit, [1n]).state;
    expect(lInterp.checkInvariants(lst).ok).toBe(true);
    fillRecordFields(led.model);
    emitNative(led.model);

    const wal = load(join(fixturesDir, 'WalFix.speckdl'));
    const wInterp = new NativeInterp(wal.model);
    let wst = wInterp.init();
    const append = wal.model.actions.findIndex(a => a.name === 'AppendFrame');
    const begin = wal.model.actions.findIndex(a => a.name === 'BeginRead');
    wst = wInterp.step(wst, append, [7n]).state;
    wst = wInterp.step(wst, begin, [1n]).state;
    emitNative(wal.model);
  });

  it('evaluates interpreter operators, options, lists, and traps', () => {
    const model: NativeModel = {
      name: 'Ops',
      records: [{ name: 'R', fields: [{ name: 'x', type: { k: 'int' } }] }],
      vars: [
        { name: 'n', type: { k: 'int' }, init: { k: 'int', v: 4 } },
        { name: 'flag', type: { k: 'bool' }, init: { k: 'bool', v: true } },
        { name: 'xs', type: { k: 'list', elem: { k: 'int' } }, init: { k: 'call', fn: 'emptyList', args: [] } },
        { name: 'ss', type: { k: 'set', elem: { k: 'int' } }, init: { k: 'set', elems: [{ k: 'int', v: 1 }, { k: 'int', v: 2 }] } },
        { name: 'mm', type: { k: 'map', key: { k: 'int' }, val: { k: 'int' } }, init: { k: 'map', entries: [{ key: { k: 'int', v: 1 }, val: { k: 'int', v: 9 } }] } },
        { name: 'opt', type: { k: 'option', of: { k: 'int' } }, init: { k: 'null' } },
        { name: 'rec', type: { k: 'record', name: 'R' }, init: { k: 'record', fields: [{ name: 'x', val: { k: 'int', v: 3 } }] } },
      ],
      actions: [{
        name: 'Go',
        params: [],
        stmts: [
          { k: 'let', name: 'a', value: { k: 'binop', op: '+', left: { k: 'ident', name: 'n' }, right: { k: 'int', v: 1 } } },
          { k: 'if', cond: { k: 'ident', name: 'flag' }, then: [{ k: 'assign', target: 'n', value: { k: 'ident', name: 'a' } }], else: [] },
          { k: 'forall', name: 'i', domain: { k: 'ident', name: 'ss' }, body: [{ k: 'require', expr: { k: 'binop', op: '>=', left: { k: 'ident', name: 'i' }, right: { k: 'int', v: 0 } } }] },
          { k: 'return', expr: { k: 'ident', name: 'n' } },
        ],
      }],
      invariants: [{ name: 'Ok', expr: { k: 'bool', v: true } }],
      strings: [],
      caps: { nat: 128, assoc: 64, list: 64, str: 256 },
      skippedPrimed: [],
    };
    const interp = new NativeInterp(model);
    const st = interp.init();
    const step = interp.step(st, 0, []);
    expect(step.status).toBe(0);
    expect(step.ret).toBe(5n);

    const evalRet = (expr: NativeExpr) => {
      const m = { ...model, actions: [{ name: 'Eval', params: [], stmts: [{ k: 'return' as const, expr }] }] };
      return new NativeInterp(m).step(new NativeInterp(m).init(), 0, []).ret;
    };
    expect(evalRet({ k: 'call', fn: 'min', args: [{ k: 'int', v: 2 }, { k: 'int', v: 9 }] })).toBe(2n);
    expect(evalRet({ k: 'call', fn: 'length', args: [{ k: 'ident', name: 'ss' }] })).toBe(2n);
    expect(evalRet({ k: 'call', fn: 'size', args: [{ k: 'ident', name: 'mm' }] })).toBe(1n);
    expect(evalRet({ k: 'call', fn: 'length', args: [{ k: 'ident', name: 'xs' }] })).toBe(0n);
    expect(evalRet({ k: 'binop', op: '-', left: { k: 'int', v: 9 }, right: { k: 'int', v: 2 } })).toBe(7n);
    expect(evalRet({ k: 'binop', op: '*', left: { k: 'int', v: 3 }, right: { k: 'int', v: 4 } })).toBe(12n);
    expect(evalRet({ k: 'binop', op: '/', left: { k: 'int', v: 8 }, right: { k: 'int', v: 2 } })).toBe(4n);
    expect(evalRet({ k: 'binop', op: '%', left: { k: 'int', v: 9 }, right: { k: 'int', v: 4 } })).toBe(1n);
    expect(evalRet({ k: 'unop', op: '-', expr: { k: 'int', v: 3 } })).toBe(-3n);
    expect(evalRet({ k: 'if', cond: { k: 'bool', v: false }, then: { k: 'int', v: 1 }, else: { k: 'int', v: 2 } })).toBe(2n);
    expect(evalRet({ k: 'index', target: { k: 'ident', name: 'mm' }, index: { k: 'int', v: 1 } })).toBe(9n);
    expect(evalRet({ k: 'field', target: { k: 'ident', name: 'rec' }, field: 'x' })).toBe(3n);
    const someModel = {
      ...model,
      actions: [{ name: 'Some', params: [] as [], stmts: [{ k: 'assign' as const, target: 'opt', value: { k: 'call' as const, fn: 'Some', args: [{ k: 'int' as const, v: 6 }] } }] }],
    };
    const someInterp = new NativeInterp(someModel);
    const someSt = someInterp.step(someInterp.init(), 0, []).state;
    expect(someInterp.hash(someSt)).toContain('some(6)');

    const listModel: NativeModel = {
      ...model,
      vars: [
        ...model.vars,
        { name: 'ys', type: { k: 'list', elem: { k: 'int' } }, init: { k: 'call', fn: 'append', args: [{ k: 'call', fn: 'emptyList', args: [] }, { k: 'int', v: 4 }] } },
      ],
      actions: [{ name: 'At', params: [], stmts: [{ k: 'return', expr: { k: 'index', target: { k: 'ident', name: 'ys' }, index: { k: 'int', v: 0 } } }] }],
    };
    expect(new NativeInterp(listModel).step(new NativeInterp(listModel).init(), 0, []).ret).toBe(4n);
    const oob = new NativeInterp({
      ...listModel,
      actions: [{ name: 'At', params: [], stmts: [{ k: 'return', expr: { k: 'index', target: { k: 'ident', name: 'ys' }, index: { k: 'int', v: 3 } } }] }],
    });
    expect(oob.step(oob.init(), 0, []).status).toBe(4);

    const keys = new NativeInterp({
      ...model,
      actions: [{ name: 'Keys', params: [], stmts: [{ k: 'return', expr: { k: 'call', fn: 'length', args: [{ k: 'field', target: { k: 'ident', name: 'mm' }, field: 'keys' }] } }] }],
    });
    expect(keys.step(keys.init(), 0, []).ret).toBe(1n);

    const mapped = new NativeInterp({
      ...model,
      actions: [{ name: 'Map', params: [], stmts: [{ k: 'return', expr: { k: 'call', fn: 'length', args: [{ k: 'call', fn: 'mapKeys', args: [{ k: 'ident', name: 'ss' }, { k: 'int', v: 1 }] }] } }] }],
    });
    expect(mapped.step(mapped.init(), 0, []).ret).toBe(2n);

    expect(() => emitNative(model)).not.toThrow();
    expect(() => emitNative({
      ...model,
      actions: [{ name: 'Bad', params: [], stmts: [{ k: 'return', expr: { k: 'set', elems: [{ k: 'int', v: 1 }] } }] }],
    })).toThrow(/literal expression used where a scalar was required/);
    expect(() => emitNative({
      ...model,
      actions: [{ name: 'Bad', params: [], stmts: [{ k: 'return', expr: { k: 'binop', op: 'union', left: { k: 'ident', name: 'ss' }, right: { k: 'ident', name: 'ss' } } }] }],
    })).toThrow(/union used as a scalar/);
    expect(() => emitNative({
      ...model,
      actions: [{ name: 'Bad', params: [], stmts: [{ k: 'return', expr: { k: 'binop', op: 'diff', left: { k: 'ident', name: 'ss' }, right: { k: 'ident', name: 'ss' } } }] }],
    })).toThrow(/diff used as a scalar/);

    const bad = new NativeInterp({
      ...model,
      actions: [{ name: 'Bad', params: [], stmts: [{ k: 'return', expr: { k: 'call', fn: 'nope', args: [] } }] }],
    });
    expect(() => bad.step(bad.init(), 0, [])).toThrow(/unsupported call/);

    fillRecordFields(model);
  });

  it.skipIf(!nativeBuild)('CLI native build prints a successful result', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-cli-'));
    const status = await runNativeCli(['build', join(examplesDir, 'ReviewGate.speckdl'), '-o', dir]);
    expect(status).toBe(0);
    const det = await runNativeCli(['determinism', join(examplesDir, 'ReviewGate.speckdl')]);
    expect(det).toBe(0);
  }, 60_000);

  it('rejects emit of an oversized string table', () => {
    const { model } = load(join(examplesDir, 'ReviewGate.speckdl'));
    model.strings = Array.from({ length: model.caps.str + 1 }, (_, i) => `s${i}`);
    expect(() => emitNative(model)).toThrow(/SPECKL_STR_CAP/);
  });

  it('covers collection reset, aliases, interpreter traps, and lower errors', () => {
    const coll: NativeModel = {
      name: 'CollOps',
      records: [{ name: 'Pair', fields: [{ name: 'left', type: { k: 'int' } }, { name: 'right', type: { k: 'int' } }] }],
      vars: [
        { name: 'names', type: { k: 'set', elem: { k: 'str' } }, init: { k: 'call', fn: 'emptySet', args: [] } },
        { name: 'labels', type: { k: 'map', key: { k: 'str' }, val: { k: 'str' } }, init: { k: 'call', fn: 'emptyMap', args: [] } },
        { name: 'cells', type: { k: 'map', key: { k: 'int' }, val: { k: 'int' } }, init: { k: 'call', fn: 'emptyMap', args: [] } },
        { name: 'seen', type: { k: 'set', elem: { k: 'int' } }, init: { k: 'call', fn: 'emptySet', args: [] } },
        { name: 'item', type: { k: 'record', name: 'Pair' }, init: { k: 'record', fields: [{ name: 'left', val: { k: 'int', v: 0 } }, { name: 'right', val: { k: 'int', v: 0 } }] } },
        { name: 'xs', type: { k: 'list', elem: { k: 'int' } }, init: { k: 'call', fn: 'emptyList', args: [] } },
        { name: 'n', type: { k: 'int' }, init: { k: 'int', v: 0 } },
      ],
      actions: [{
        name: 'Reset',
        params: [],
        stmts: [
          { k: 'assign', target: 'names', value: { k: 'ident', name: 'emptySet' } },
          { k: 'assign', target: 'labels', value: { k: 'ident', name: 'emptyMap' } },
          { k: 'assign', target: 'cells', value: { k: 'ident', name: 'emptyMap' } },
          { k: 'assign', target: 'seen', value: { k: 'ident', name: 'emptySet' } },
          { k: 'assign', target: 'xs', value: { k: 'ident', name: 'emptyList' } },
          { k: 'assign', target: 'item', value: { k: 'record', fields: [{ name: 'left', val: { k: 'int', v: 1 } }, { name: 'right', val: { k: 'int', v: 2 } }] } },
          { k: 'assign', target: 'names', value: { k: 'set', elems: [{ k: 'str', v: 'a' }, { k: 'str', v: 'b' }] } },
          { k: 'assign', target: 'labels', value: { k: 'map', entries: [{ key: { k: 'str', v: 'k' }, val: { k: 'str', v: 'v' } }] } },
          { k: 'assign', target: 'cells', value: { k: 'map', entries: [{ key: { k: 'int', v: 0 }, val: { k: 'int', v: 1 } }] } },
          { k: 'assign', target: 'seen', value: { k: 'set', elems: [{ k: 'int', v: 1 }, { k: 'int', v: 2 }] } },
          { k: 'assign', target: 'names', value: { k: 'binop', op: 'diff', left: { k: 'ident', name: 'names' }, right: { k: 'set', elems: [{ k: 'str', v: 'b' }] } } },
          { k: 'assign', target: 'labels', value: { k: 'binop', op: 'diff', left: { k: 'ident', name: 'labels' }, right: { k: 'set', elems: [{ k: 'str', v: 'k' }] } } },
          { k: 'assign', target: 'seen', value: { k: 'binop', op: 'diff', left: { k: 'ident', name: 'seen' }, right: { k: 'set', elems: [{ k: 'int', v: 2 }] } } },
          { k: 'forall', name: 'i', domain: { k: 'call', fn: 'range', args: [{ k: 'int', v: 0 }, { k: 'int', v: 1 }] }, body: [{ k: 'assign', target: 'cells', index: { k: 'ident', name: 'i' }, value: { k: 'ident', name: 'i' } }] },
          { k: 'assign', target: 'n', value: { k: 'binop', op: '+', left: { k: 'ident', name: 'n' }, right: { k: 'int', v: 1 } } },
        ],
      }],
      invariants: [{ name: 'Tagged', expr: { k: 'binop', op: '>=', left: { k: 'ident', name: 'n' }, right: { k: 'int', v: 0 } } }],
      strings: ['a', 'b', 'k', 'v'],
      caps: { nat: 128, assoc: 64, list: 64, str: 256 },
      skippedPrimed: [],
    };
    const interp = new NativeInterp(coll);
    expect(interp.step(interp.init(), 0, []).status).toBe(0);
    const files = emitNative(coll).files;
    expect(files['CollOps_core.c']).toContain('speckl_assoc_set_del');
    expect(files['CollOps_core.c']).toContain('speckl_assoc_map_del');

    const walFile = join(fixturesDir, 'WalFix.speckdl');
    const ast = parseSpeckFile(walFile);
    const ir = lower(ast, { filePath: walFile, resolveImports: true });
    const src = readFileSync(walFile, 'utf8') + '\ntype Status = Idle | Busy\ntype Count = Nat\n';
    const [aliased] = lowerNative(ir, ast, src);
    expect(aliased.strings).toEqual(expect.arrayContaining(['Idle', 'Busy']));
    const wal = load(walFile);
    expect(emitNative(wal.model).files['WalFix_core.c']).toContain('for (int64_t');

    expect(parseNativeExpr('T', '(n)').k).toBe('ident');
    expect(parseNativeExpr('T', 'n.field').k).toBe('field');
    expect(parseNativeExpr('T', 'cells[0]').k).toBe('index');
    expect(parseNativeExpr('T', 'foo(1)').k).toBe('call');
    expect(irExprToNative('T', { kind: 'index', target: { kind: 'ident', name: 'cells' }, index: { kind: 'int_lit', value: 0 } }).k).toBe('index');
    expect(irExprToNative('T', { kind: 'unop', op: '!', operand: { kind: 'bool_lit', value: true } }).k).toBe('unop');
    expect(() => irExprToNative('T', { kind: 'lambda' } as never)).toThrow(/unsupported IR expression/);

    const irParam = structuredClone(ir);
    irParam.specks[0].facets.behavior.actions[0].params = [{ name: 'x', type: { kind: 'primitive', primitive: 'Nat' } }];
    const astNoParam = structuredClone(ast);
    const act = astNoParam.specks[0].members.find((m): m is Extract<typeof m, { type: 'action' }> => m.type === 'action');
    if (act) act.params = [];
    expect(lowerNative(irParam, astNoParam, src)[0].actions[0].params[0].type.k).toBe('int');

    expect(() => lowerNative({ specks: [] } as never, ast, src)).toThrow(/no speck/);
    const noActions = structuredClone(ir);
    noActions.specks[0].facets.behavior.actions = [];
    expect(() => lowerNative(noActions, ast, src)).toThrow(/no actions/);

    const ops: NativeModel = {
      name: 'More',
      records: [{ name: 'R', fields: [{ name: 'x', type: { k: 'int' } }] }],
      vars: [
        { name: 'n', type: { k: 'int' }, init: { k: 'int', v: 1 } },
        { name: 'ss', type: { k: 'set', elem: { k: 'int' } }, init: { k: 'set', elems: [{ k: 'int', v: 1 }] } },
        { name: 'mm', type: { k: 'map', key: { k: 'int' }, val: { k: 'int' } }, init: { k: 'map', entries: [{ key: { k: 'int', v: 1 }, val: { k: 'int', v: 2 } }] } },
        { name: 'xs', type: { k: 'list', elem: { k: 'int' } }, init: { k: 'call', fn: 'append', args: [{ k: 'call', fn: 'emptyList', args: [] }, { k: 'int', v: 8 }] } },
        { name: 'flag', type: { k: 'bool' }, init: { k: 'bool', v: false } },
      ],
      actions: [],
      invariants: [{ name: 'Boom', expr: { k: 'call', fn: 'nope', args: [] } }],
      strings: [],
      caps: { nat: 128, assoc: 64, list: 64, str: 256 },
      skippedPrimed: [],
    };
    const more = new NativeInterp(ops);
    expect(more.checkInvariants(more.init()).ok).toBe(false);

    const run = (expr: NativeExpr) => {
      const m = { ...ops, invariants: [{ name: 'Ok', expr: { k: 'bool' as const, v: true } }], actions: [{ name: 'Go', params: [], stmts: [{ k: 'return' as const, expr }] }] };
      return new NativeInterp(m).step(new NativeInterp(m).init(), 0, []);
    };
    expect(run({ k: 'binop', op: 'and', left: { k: 'bool', v: true }, right: { k: 'bool', v: false } }).ret).toBe(0n);
    expect(run({ k: 'binop', op: 'or', left: { k: 'bool', v: false }, right: { k: 'bool', v: true } }).ret).toBe(1n);
    expect(run({ k: 'binop', op: 'implies', left: { k: 'bool', v: false }, right: { k: 'bool', v: false } }).ret).toBe(1n);
    expect(run({ k: 'binop', op: 'in', left: { k: 'int', v: 1 }, right: { k: 'ident', name: 'ss' } }).ret).toBe(1n);
    expect(run({ k: 'binop', op: '!=', left: { k: 'int', v: 1 }, right: { k: 'int', v: 2 } }).ret).toBe(1n);
    expect(run({ k: 'binop', op: '<', left: { k: 'int', v: 1 }, right: { k: 'int', v: 2 } }).ret).toBe(1n);
    expect(run({ k: 'binop', op: '>', left: { k: 'int', v: 2 }, right: { k: 'int', v: 1 } }).ret).toBe(1n);
    expect(run({ k: 'binop', op: '<=', left: { k: 'int', v: 1 }, right: { k: 'int', v: 1 } }).ret).toBe(1n);
    expect(run({ k: 'binop', op: 'subsetOf', left: { k: 'ident', name: 'ss' }, right: { k: 'ident', name: 'ss' } }).ret).toBe(1n);
    expect(run({ k: 'call', fn: 'length', args: [{ k: 'str', v: 'ab' }] }).ret).toBe(2n);
    expect(() => run({ k: 'call', fn: 'None', args: [] })).toThrow(/expected integer, got option/);
    expect(run({ k: 'call', fn: 'length', args: [{ k: 'field', target: { k: 'ident', name: 'mm' }, field: 'values' }] }).ret).toBe(1n);
    expect(run({ k: 'call', fn: 'length', args: [{ k: 'field', target: { k: 'ident', name: 'xs' }, field: 'indices' }] }).ret).toBe(1n);
    expect(run({ k: 'index', target: { k: 'ident', name: 'xs' }, index: { k: 'int', v: 0 } }).ret).toBe(8n);
    expect(run({ k: 'binop', op: '/', left: { k: 'int', v: 1 }, right: { k: 'int', v: 0 } }).status).toBe(4);
    expect(run({ k: 'call', fn: 'length', args: [{ k: 'call', fn: 'range', args: [{ k: 'int', v: 0 }, { k: 'int', v: 2 }] }] }).ret).toBe(3n);
    expect(() => run({ k: 'binop', op: 'xor', left: { k: 'int', v: 1 }, right: { k: 'int', v: 2 } })).toThrow(/unsupported operator/);
    expect(() => run({ k: 'field', target: { k: 'ident', name: 'n' }, field: 'nope' })).toThrow(/cannot read field|unknown field/);

    const append = new NativeInterp({
      ...ops,
      invariants: [],
      actions: [{ name: 'App', params: [], stmts: [{ k: 'assign', target: 'xs', value: { k: 'call', fn: 'append', args: [{ k: 'ident', name: 'xs' }, { k: 'int', v: 1 }] } }] }],
    });
    expect(append.step(append.init(), 0, []).status).toBe(0);

    const a = mkdtempSync(join(tmpdir(), 'speckl-nat-cmp-a-'));
    const b = mkdtempSync(join(tmpdir(), 'speckl-nat-cmp-b-'));
    mkdirSync(join(a, 'S'));
    writeFileSync(join(a, 'S', 'x.c'), 'a');
    expect(compareGeneratedDirs(a, b).ok).toBe(false);
  });

  it.skipIf(!clang)('CLI build reports invariant violations', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-cli-broken-'));
    const status = await runNativeCli(['build', join(fixturesDir, 'BrokenInv.speckdl'), '-o', dir, '--no-static']);
    expect(status).toBe(0);
  }, 60_000);

  it('covers remaining emit, interpret, parse, and lower branches', () => {
    const model: NativeModel = {
      name: 'Branches',
      records: [{ name: 'R', fields: [{ name: 'x', type: { k: 'int' } }] }],
      vars: [
        { name: 'n', type: { k: 'int' }, init: { k: 'int', v: 1 } },
        { name: 'flag', type: { k: 'bool' }, init: { k: 'bool', v: true } },
        { name: 'xs', type: { k: 'list', elem: { k: 'int' } }, init: { k: 'call', fn: 'append', args: [{ k: 'call', fn: 'emptyList', args: [] }, { k: 'int', v: 3 }] } },
        { name: 'ss', type: { k: 'set', elem: { k: 'str' } }, init: { k: 'set', elems: [{ k: 'str', v: 'a' }] } },
        { name: 'ns', type: { k: 'set', elem: { k: 'int' } }, init: { k: 'set', elems: [{ k: 'int', v: 1 }] } },
        { name: 'mm', type: { k: 'map', key: { k: 'str' }, val: { k: 'int' } }, init: { k: 'map', entries: [{ key: { k: 'str', v: 'a' }, val: { k: 'int', v: 2 } }] } },
        { name: 'rec', type: { k: 'record', name: 'R' }, init: { k: 'record', fields: [{ name: 'x', val: { k: 'int', v: 4 } }] } },
        { name: 'opt', type: { k: 'option', of: { k: 'int' } }, init: { k: 'null' } },
      ],
      actions: [{
        name: 'Go',
        params: [{ name: 'p', type: { k: 'int' } }],
        stmts: [
          { k: 'let', name: 'tmp', value: { k: 'if', cond: { k: 'ident', name: 'flag' }, then: { k: 'int', v: 1 }, else: null } },
          { k: 'require', expr: { k: 'binop', op: '==', left: { k: 'ident', name: 'rec' }, right: { k: 'record', fields: [{ name: 'x', val: { k: 'int', v: 4 } }] } } },
          { k: 'require', expr: { k: 'binop', op: '==', left: { k: 'call', fn: 'min', args: [{ k: 'int', v: 1 }, { k: 'int', v: 2 }] }, right: { k: 'int', v: 1 } } },
          { k: 'require', expr: { k: 'binop', op: '==', left: { k: 'call', fn: 'length', args: [{ k: 'ident', name: 'xs' }] }, right: { k: 'int', v: 1 } } },
          { k: 'require', expr: { k: 'binop', op: '==', left: { k: 'call', fn: 'size', args: [{ k: 'ident', name: 'ss' }] }, right: { k: 'int', v: 1 } } },
          { k: 'require', expr: { k: 'binop', op: 'in', left: { k: 'str', v: 'a' }, right: { k: 'ident', name: 'ss' } } },
          { k: 'require', expr: { k: 'binop', op: 'in', left: { k: 'int', v: 1 }, right: { k: 'ident', name: 'ns' } } },
          { k: 'require', expr: { k: 'unop', op: '!', expr: { k: 'bool', v: false } } },
          { k: 'assign', target: 'n', value: { k: 'index', target: { k: 'ident', name: 'xs' }, index: { k: 'int', v: 0 } } },
          { k: 'assign', target: 'opt', value: { k: 'call', fn: 'Some', args: [{ k: 'ident', name: 'p' }] } },
          { k: 'assign', target: 'opt', value: { k: 'call', fn: 'None', args: [] } },
          { k: 'return', expr: { k: 'ident', name: 'n' } },
        ],
      }],
      invariants: [
        { name: 'ListAt', expr: { k: 'binop', op: '==', left: { k: 'index', target: { k: 'ident', name: 'xs' }, index: { k: 'int', v: 0 } }, right: { k: 'int', v: 3 } } },
        { name: 'ForallRange', expr: { k: 'forall', name: 'i', domain: { k: 'call', fn: 'range', args: [{ k: 'int', v: 0 }, { k: 'int', v: 1 }] }, body: { k: 'binop', op: '>=', left: { k: 'ident', name: 'i' }, right: { k: 'int', v: 0 } } } },
      ],
      strings: ['a'],
      caps: { nat: 128, assoc: 64, list: 64, str: 256 },
      skippedPrimed: [],
    };
    const files = emitNative(model).files;
    expect(files['Branches_core.c']).toContain('speckl_eq_R');
    expect(files['Branches_core.c']).toContain('.len');
    const interp = new NativeInterp(model);
    const st = interp.init();
    expect(interp.hash(st)).toContain('none');
    const step = interp.step(st, 0, [9n]);
    expect(step.status).toBe(0);
    expect(interp.hash(step.state)).toContain('none');
    const someOnly = new NativeInterp({
      ...model,
      actions: [{ name: 'Some', params: [{ name: 'p', type: { k: 'int' } }], stmts: [{ k: 'assign', target: 'opt', value: { k: 'call', fn: 'Some', args: [{ k: 'ident', name: 'p' }] } }] }],
    });
    expect(someOnly.hash(someOnly.step(someOnly.init(), 0, [9n]).state)).toContain('some(9)');

    const eq = (left: NativeExpr, right: NativeExpr) => {
      const m = { ...model, actions: [{ name: 'Eq', params: [], stmts: [{ k: 'return' as const, expr: { k: 'binop' as const, op: '==', left, right } }] }] };
      return new NativeInterp(m).step(new NativeInterp(m).init(), 0, []).ret;
    };
    expect(eq({ k: 'ident', name: 'rec' }, { k: 'record', fields: [{ name: 'x', val: { k: 'int', v: 4 } }] })).toBe(1n);
    expect(eq({ k: 'ident', name: 'xs' }, { k: 'ident', name: 'xs' })).toBe(1n);
    expect(eq({ k: 'ident', name: 'mm' }, { k: 'ident', name: 'mm' })).toBe(1n);
    expect(eq({ k: 'ident', name: 'ss' }, { k: 'ident', name: 'ss' })).toBe(1n);
    expect(eq({ k: 'null' }, { k: 'null' })).toBe(1n);
    expect(eq({ k: 'ident', name: 'flag' }, { k: 'int', v: 1 })).toBe(1n);
    expect(eq({ k: 'str', v: 'a' }, { k: 'str', v: 'a' })).toBe(1n);
    expect(eq({ k: 'ident', name: 'n' }, { k: 'str', v: 'a' })).toBe(0n);

    expect(() => emitNative({
      ...model,
      actions: [{ name: 'U', params: [], stmts: [{ k: 'assign', target: 'mm', value: { k: 'binop', op: 'union', left: { k: 'ident', name: 'mm' }, right: { k: 'ident', name: 'mm' } } }] }],
    })).toThrow(/assoc map union is not supported/);
    expect(() => emitNative({
      ...model,
      vars: [...model.vars, { name: 'nm', type: { k: 'map', elem: undefined as never, key: { k: 'int' }, val: { k: 'int' } } as never, init: { k: 'call', fn: 'emptyMap', args: [] } }],
      actions: [{ name: 'U', params: [], stmts: [{ k: 'assign', target: 'nm', value: { k: 'binop', op: 'union', left: { k: 'ident', name: 'nm' }, right: { k: 'set', elems: [{ k: 'int', v: 1 }] } } }] }],
    })).toThrow(/map union is not supported/);

    expect(parseNativeStmts('T', 'if n == 0 { n := 1 } else n := 2')[0].k).toBe('if');
    expect(parseNativeStmts('T', 'if n == 0 { tag := "a;b"\n n := 1 }')[0].k).toBe('if');
    const strings = new Set<string>();
    collectStrings({ k: 'if', cond: { k: 'bool', v: true }, then: { k: 'str', v: 't' }, else: { k: 'str', v: 'e' } }, strings);
    collectStrings({ k: 'forall', name: 'i', domain: { k: 'str', v: 'd' }, body: { k: 'str', v: 'b' } }, strings);
    collectStrings({ k: 'record', fields: [{ name: 'x', val: { k: 'str', v: 'r' } }] }, strings);
    collectStrings({ k: 'map', entries: [{ key: { k: 'str', v: 'k' }, val: { k: 'str', v: 'v' } }] }, strings);
    collectStringsStmt({ k: 'if', cond: { k: 'str', v: 'c' }, then: [{ k: 'return', expr: { k: 'str', v: 'y' } }], else: [{ k: 'let', name: 'z', value: { k: 'str', v: 'z' } }] }, strings);
    collectStringsStmt({ k: 'forall', name: 'i', domain: { k: 'str', v: 'dom' }, body: [{ k: 'assign', target: 'n', index: { k: 'str', v: 'ix' }, value: { k: 'str', v: 'val' } }] }, strings);
    expect(strings.size).toBeGreaterThan(5);

    const walFile = join(fixturesDir, 'WalFix.speckdl');
    const ast = parseSpeckFile(walFile);
    const ir = lower(ast, { filePath: walFile, resolveImports: true });
    const primed = structuredClone(ast);
    primed.specks[0].members.push({ type: 'constraint', name: "Next'", expr: "nFrames' >= nFrames" } as never);
    expect(lowerNative(ir, primed, readFileSync(walFile, 'utf8'))[0].skippedPrimed).toContain("Next'");

    const badPrim = structuredClone(ir);
    badPrim.specks[0].facets.behavior.actions[0].params = [{ name: 'x', type: { kind: 'primitive', primitive: 'Float' } }];
    const astBad = structuredClone(ast);
    const act = astBad.specks[0].members.find((m): m is Extract<typeof m, { type: 'action' }> => m.type === 'action');
    if (act) act.params = [];
    expect(() => lowerNative(badPrim, astBad, readFileSync(walFile, 'utf8'))).toThrow(/unsupported/);
  });

  it.skipIf(!clang)('CLI dst accepts explicit seed flags and a fails file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-dst-flags-'));
    const fails = join(dir, 'fails.jsonl');
    const status = await runNativeCli([
      'dst', join(examplesDir, 'PodcastPublishing.speckdl'),
      '-o', dir, '--seed0', '2', '--runs', '2', '--steps', '4', '--fails', fails,
    ]);
    expect(status).toBe(0);
  }, 30_000);

  it('covers agent lowering, explore defaults, and remaining parser branches', async () => {
    const agent = load(join(examplesDir, 'AgentPolicy.speckdl'));
    expect(agent.model.actions.length).toBeGreaterThan(0);
    emitNative(agent.model);
    new NativeInterp(agent.model).init();

    const two = load(join(fixturesDir, 'TwoPcFix.speckdl'));
    expect(two.model.actions.some(a => a.params.some(p => p.type.k === 'str'))).toBe(true);
    explore(two.model);

    const broken = load(join(fixturesDir, 'BrokenInv.speckdl'));
    const b = new NativeInterp(broken.model);
    const after = b.step(b.init(), 0, []).state;
    expect(explore(broken.model).violations.length).toBeGreaterThan(0);
    expect(b.checkInvariants(after).ok).toBe(false);

    const model: NativeModel = {
      name: 'MoreBr',
      records: [{ name: 'R', fields: [{ name: 'x', type: { k: 'int' } }] }],
      vars: [
        { name: 'n', type: { k: 'int' }, init: { k: 'int', v: 0 } },
        { name: 'flag', type: { k: 'bool' }, init: { k: 'bool', v: false } },
        { name: 'ss', type: { k: 'set', elem: { k: 'int' } }, init: { k: 'set', elems: [{ k: 'int', v: 1 }] } },
        { name: 'labels', type: { k: 'map', key: { k: 'str' }, val: { k: 'str' } }, init: { k: 'map', entries: [{ key: { k: 'str', v: 'k' }, val: { k: 'str', v: 'v' } }] } },
        { name: 'rec', type: { k: 'record', name: 'R' }, init: { k: 'record', fields: [{ name: 'x', val: { k: 'int', v: 1 } }] } },
      ],
      actions: [{
        name: 'Go',
        params: [],
        stmts: [
          { k: 'if', cond: { k: 'ident', name: 'flag' }, then: [{ k: 'assign', target: 'n', value: { k: 'int', v: 1 } }], else: [{ k: 'assign', target: 'n', value: { k: 'int', v: 2 } }] },
          { k: 'forall', name: 'i', domain: { k: 'ident', name: 'ss' }, body: [{ k: 'require', expr: { k: 'binop', op: '>', left: { k: 'ident', name: 'i' }, right: { k: 'int', v: 0 } } }] },
          { k: 'let', name: 'r', value: { k: 'ident', name: 'rec' } },
          { k: 'assign', target: 'n', value: { k: 'field', target: { k: 'ident', name: 'r' }, field: 'x' } },
        ],
      }],
      invariants: [{ name: 'Ok', expr: { k: 'bool', v: true } }],
      strings: ['k', 'v'],
      caps: { nat: 128, assoc: 64, list: 64, str: 256 },
      skippedPrimed: [],
    };
    fillRecordFields(model);
    const interp = new NativeInterp(model);
    expect(interp.step(interp.init(), 0, []).status).toBe(0);
    expect(emitNative(model).files['MoreBr_core.c']).toContain('labels');

    expect(parseNativeExpr('T', '{"a,b": "c:d", "e": "f"}').k).toBe('map');
    expect(parseNativeExpr('T', '{a: 1, b: {c: 2}}').k).toBe('record');
    expect(parseNativeStmts('T', 'forall i in items: i >= 0')[0].k).toBe('forall');
    expect(parseNativeExpr('T', 'this.n').k).toBe('ident');
    expect(irExprToNative('T', { kind: 'ident', name: 'false' }).k).toBe('bool');
    expect(irExprToNative('T', { kind: 'ident', name: 'None' }).k).toBe('null');
    expect(irExprToNative('T', { kind: 'call', fn: 'size', args: [{ kind: 'ident', name: 'ss' }] }).k).toBe('call');

    const wal = load(join(fixturesDir, 'WalFix.speckdl'));
    const aliased = lowerNative(wal.ir, wal.ast, readFileSync(join(fixturesDir, 'WalFix.speckdl'), 'utf8') + '\ntype Count = Nat\n');
    expect(aliased[0].vars.length).toBeGreaterThan(0);

    expect(await runNativeCli(['-h'])).toBe(0);

    const rich: NativeModel = {
      name: 'Rich',
      records: [{ name: 'R', fields: [{ name: 'x', type: { k: 'int' } }] }],
      vars: [
        { name: 'n', type: { k: 'int' }, init: { k: 'int', v: 0 } },
        { name: 'flag', type: { k: 'bool' }, init: { k: 'ident', v: undefined as never, name: 'emptySet' } as never },
        { name: 'ss', type: { k: 'set', elem: { k: 'int' } }, init: { k: 'ident', name: 'emptySet' } },
        { name: 'xs', type: { k: 'list', elem: { k: 'int' } }, init: { k: 'ident', name: 'emptyList' } },
        { name: 'mm', type: { k: 'map', key: { k: 'int' }, val: { k: 'int' } }, init: { k: 'ident', name: 'emptyMap' } },
        { name: 'tag', type: { k: 'str' }, init: { k: 'int', v: 1 } },
        { name: 'opt', type: { k: 'option', of: { k: 'int' } }, init: { k: 'call', fn: 'Some', args: [{ k: 'int', v: 1 }] } },
        { name: 'rec', type: { k: 'record', name: 'R' }, init: { k: 'record', fields: [{ name: 'x', val: { k: 'int', v: 1 } }] } },
      ],
      actions: [{
        name: 'Go',
        params: [{ name: 'b', type: { k: 'bool' } }, { name: 's', type: { k: 'str' } }],
        stmts: [
          { k: 'assign', target: 'mm', index: { k: 'int', v: 1 }, value: { k: 'int', v: 2 } },
          { k: 'assign', target: 'mm', index: { k: 'int', v: 1 }, value: { k: 'int', v: 3 } },
          { k: 'let', name: 'local', value: { k: 'int', v: 4 } },
          { k: 'assign', target: 'local', value: { k: 'int', v: 5 } },
          { k: 'if', cond: { k: 'ident', name: 'b' }, then: [{ k: 'return', expr: { k: 'ident', name: 'local' } }], else: [{ k: 'assign', target: 'n', value: { k: 'int', v: 1 } }] },
          { k: 'forall', name: 'i', domain: { k: 'ident', name: 'mm' }, body: [{ k: 'return', expr: { k: 'ident', name: 'i' } }] },
        ],
      }],
      invariants: [
        { name: 'All', expr: { k: 'forall', name: 'i', domain: { k: 'ident', name: 'ss' }, body: { k: 'bool', v: false } } },
        { name: 'If', expr: { k: 'if', cond: { k: 'bool', v: false }, then: { k: 'int', v: 1 }, else: null } },
      ],
      strings: ['rm1'],
      caps: { nat: 4, assoc: 2, list: 2, str: 256 },
      skippedPrimed: [],
    };
    // flag init above is invalid; use a bool init for the runnable model
    rich.vars[1] = { name: 'flag', type: { k: 'bool' }, init: { k: 'bool', v: true } };
    const ri = new NativeInterp(rich);
    expect(ri.init().get('ss')?.t).toBe('set');
    expect(ri.step(ri.init(), 0, [1n, 0n]).ret).toBe(5n);
    expect(ri.step(ri.init(), 0, [0n, 0n]).status).toBe(0);
    expect(ri.checkInvariants(ri.init()).ok).toBe(false);
    explore(rich, { maxStates: 8, maxMs: 500 });

    const ev = (expr: NativeExpr, vars = rich.vars) => {
      const m = { ...rich, vars, invariants: [], actions: [{ name: 'E', params: [], stmts: [{ k: 'return' as const, expr }] }] };
      return new NativeInterp(m).step(new NativeInterp(m).init(), 0, []);
    };
    expect(ev({ k: 'call', fn: 'length', args: [{ k: 'binop', op: 'add', left: { k: 'ident', name: 'ss' }, right: { k: 'set', elems: [{ k: 'int', v: 2 }] } }] }).ret).toBe(1n);
    expect(ev({ k: 'binop', op: 'union', left: { k: 'set', elems: [{ k: 'int', v: 1 }, { k: 'int', v: 2 }] }, right: { k: 'set', elems: [{ k: 'int', v: 3 }] } }).status).toBe(4);
    expect(ev({ k: 'call', fn: 'length', args: [{ k: 'int', v: 1 }] }).status).toBe(4);
    expect(ev({ k: 'call', fn: 'append', args: [{ k: 'int', v: 1 }, { k: 'int', v: 2 }] }).status).toBe(4);
    expect(ev({ k: 'call', fn: 'length', args: [{ k: 'call', fn: 'append', args: [{ k: 'ident', name: 'xs' }, { k: 'call', fn: 'append', args: [{ k: 'call', fn: 'emptyList', args: [] }, { k: 'int', v: 1 }] }] }] }).ret).toBe(1n);
    expect(ev({ k: 'call', fn: 'min', args: [{ k: 'int', v: 9 }, { k: 'int', v: 2 }] }).ret).toBe(2n);
    expect(ev({ k: 'call', fn: 'length', args: [{ k: 'call', fn: 'mapKeys', args: [{ k: 'ident', name: 'ss' }, { k: 'int', v: 1 }] }] }).ret).toBe(0n);
    expect(ev({ k: 'binop', op: '==', left: { k: 'ident', name: 'opt' }, right: { k: 'null' } }).ret).toBe(0n);
    expect(ev({ k: 'binop', op: '==', left: { k: 'ident', name: 'opt' }, right: { k: 'call', fn: 'Some', args: [{ k: 'int', v: 1 }] } }).ret).toBe(1n);
    expect(ev({ k: 'binop', op: '==', left: { k: 'ident', name: 'rec' }, right: { k: 'record', fields: [{ name: 'x', val: { k: 'int', v: 9 } }] } }).ret).toBe(0n);
    expect(ev({ k: 'binop', op: '==', left: { k: 'ident', name: 'xs' }, right: { k: 'call', fn: 'append', args: [{ k: 'call', fn: 'emptyList', args: [] }, { k: 'int', v: 1 }] } }).ret).toBe(0n);
    expect(ev({ k: 'binop', op: 'in', left: { k: 'int', v: 1 }, right: { k: 'ident', name: 'mm' } }).ret).toBe(0n);
    expect(ev({ k: 'call', fn: 'length', args: [{ k: 'binop', op: '\\', left: { k: 'ident', name: 'mm' }, right: { k: 'int', v: 1 } }] }).ret).toBe(0n);
    expect(ev({ k: 'call', fn: 'length', args: [{ k: 'field', target: { k: 'ident', name: 'mm' }, field: 'keys' }] }).ret).toBe(0n);
    expect(ev({ k: 'index', target: { k: 'int', v: 1 }, index: { k: 'int', v: 0 } }).status).toBe(4);
    expect(() => ev({ k: 'forall', name: 'i', domain: { k: 'int', v: 1 }, body: { k: 'bool', v: true } })).toThrow(/forall domain/);
    expect(ev({ k: 'if', cond: { k: 'null' }, then: { k: 'int', v: 1 }, else: { k: 'int', v: 2 } }).ret).toBe(2n);
    expect(ev({ k: 'unop', op: '!', expr: { k: 'int', v: 0 } }).ret).toBe(1n);

    const overflow = new NativeInterp({
      ...rich,
      invariants: [],
      actions: [{ name: 'O', params: [], stmts: [{ k: 'assign', target: 'ss', value: { k: 'set', elems: [{ k: 'int', v: 1 }, { k: 'int', v: 2 }, { k: 'int', v: 3 }, { k: 'int', v: 4 }, { k: 'int', v: 5 }] } }] }],
    });
    expect(overflow.step(overflow.init(), 0, []).status).toBe(4);

    expect(parseNativeExpr('T', 'false').k).toBe('bool');
    expect(parseNativeExpr('T', 'None').k).toBe('null');
    expect(parseNativeExpr('T', '"hi"').k).toBe('str');
    expect(irExprToNative('T', { kind: 'ident', name: 'null' }).k).toBe('null');
    expect(irExprToNative('T', { kind: 'ident', name: 'emptyList' }).k).toBe('call');
    expect(irExprToNative('T', { kind: 'field', target: { kind: 'ident', name: 'rec' }, field: 'x' }).k).toBe('field');
    expect(irExprToNative('T', { kind: 'unop', op: '-', operand: { kind: 'int_lit', value: 1 } }).k).toBe('unop');
    expect(() => irExprToNative('T', undefined, 'guard')).toThrow(/missing expression \(guard\)/);
    expect(() => parseNativeExpr('T', '1.5')).toThrow(/floating-point/);

    const cap: NativeModel = {
      ...rich,
      name: 'Cap',
      vars: [
        { name: 'mm', type: { k: 'map', key: { k: 'str' }, val: { k: 'int' } }, init: { k: 'map', entries: [{ key: { k: 'str', v: 'a' }, val: { k: 'int', v: 1 } }, { key: { k: 'str', v: 'b' }, val: { k: 'int', v: 2 } }] } },
        { name: 'xs', type: { k: 'list', elem: { k: 'int' } }, init: { k: 'call', fn: 'append', args: [{ k: 'call', fn: 'append', args: [{ k: 'call', fn: 'emptyList', args: [] }, { k: 'int', v: 1 }] }, { k: 'int', v: 2 }] } },
        { name: 'ss', type: { k: 'set', elem: { k: 'str' } }, init: { k: 'set', elems: [{ k: 'str', v: 'a' }] } },
        { name: 'rec', type: { k: 'record', name: 'R' }, init: { k: 'record', fields: [{ name: 'x', val: { k: 'int', v: 1 } }] } },
        { name: 'n', type: { k: 'int' }, init: { k: 'null' } },
      ],
      actions: [],
      invariants: [],
      strings: ['a', 'b'],
    };
    const ci = new NativeInterp(cap);
    const cst = ci.init();
    expect(ci.hash(cst)).toContain('null');
    const put = new NativeInterp({
      ...cap,
      actions: [{ name: 'P', params: [], stmts: [{ k: 'assign', target: 'mm', index: { k: 'str', v: 'c' }, value: { k: 'int', v: 3 } }] }],
    });
    expect(put.step(put.init(), 0, []).status).toBe(4);
    const grow = new NativeInterp({
      ...cap,
      actions: [{ name: 'G', params: [], stmts: [{ k: 'assign', target: 'xs', value: { k: 'call', fn: 'append', args: [{ k: 'ident', name: 'xs' }, { k: 'int', v: 3 }] } }] }],
    });
    expect(grow.step(grow.init(), 0, []).status).toBe(4);
    const cat = new NativeInterp({
      ...cap,
      actions: [{ name: 'C', params: [], stmts: [{ k: 'return', expr: { k: 'call', fn: 'length', args: [{ k: 'call', fn: 'append', args: [{ k: 'ident', name: 'xs' }, { k: 'ident', name: 'xs' }] }] } }] }],
    });
    expect(cat.step(cat.init(), 0, []).status).toBe(4);
    expect(() => new NativeInterp({
      ...cap,
      actions: [{ name: 'F', params: [], stmts: [{ k: 'return', expr: { k: 'field', target: { k: 'ident', name: 'rec' }, field: 'missing' } }] }],
    }).step(ci.init(), 0, [])).toThrow(/unknown field/);
    const miss = new NativeInterp({
      ...cap,
      actions: [{ name: 'M', params: [], stmts: [{ k: 'return', expr: { k: 'binop', op: '==', left: { k: 'index', target: { k: 'ident', name: 'mm' }, index: { k: 'str', v: 'z' } }, right: { k: 'null' } } }] }],
    });
    expect(miss.step(miss.init(), 0, []).ret).toBe(1n);
    const hit = new NativeInterp({
      ...cap,
      actions: [{ name: 'H', params: [], stmts: [{ k: 'return', expr: { k: 'binop', op: 'in', left: { k: 'str', v: 'a' }, right: { k: 'ident', name: 'mm' } } }] }],
    });
    expect(hit.step(hit.init(), 0, []).ret).toBe(1n);
    const maps = new NativeInterp({
      ...cap,
      actions: [{ name: 'Q', params: [], stmts: [{ k: 'return', expr: { k: 'binop', op: '==', left: { k: 'ident', name: 'mm' }, right: { k: 'map', entries: [{ key: { k: 'str', v: 'a' }, val: { k: 'int', v: 1 } }] } } }] }],
    });
    expect(maps.step(maps.init(), 0, []).ret).toBe(0n);
    const bools = new NativeInterp({
      ...cap,
      actions: [{ name: 'B', params: [], stmts: [{ k: 'return', expr: { k: 'binop', op: '==', left: { k: 'bool', v: true }, right: { k: 'bool', v: true } } }] }],
    });
    expect(bools.step(bools.init(), 0, []).ret).toBe(1n);
    const asList = new NativeInterp({
      ...cap,
      vars: [{ name: 'xs', type: { k: 'list', elem: { k: 'int' } }, init: { k: 'set', elems: [{ k: 'int', v: 1 }] } }],
      actions: [{ name: 'L', params: [], stmts: [{ k: 'return', expr: { k: 'call', fn: 'length', args: [{ k: 'ident', name: 'xs' }] } }] }],
    });
    expect(asList.step(asList.init(), 0, []).ret).toBe(1n);

    expect(parseNativeExpr('T', 'true').k).toBe('bool');
    expect(parseNativeExpr('T', 'implies(true, false)').k).toBe('binop');
    expect(() => parseNativeStmts('T', 'let x = 1')).toThrow(/cannot parse let/);
    expect(irExprToNative('T', { kind: 'ident', name: 'true' }).k).toBe('bool');
    expect(irExprToNative('T', { kind: 'call', fn: 'implies', args: [{ kind: 'bool_lit', value: true }, { kind: 'bool_lit', value: false }] }).k).toBe('binop');

    const emptyRec: NativeModel = {
      name: 'EmptyRec',
      records: [{ name: 'E', fields: [] }],
      vars: [{ name: 'n', type: { k: 'int' }, init: { k: 'int', v: 0 } }],
      actions: [{ name: 'Go', params: [], stmts: [{ k: 'return', expr: { k: 'int', v: 0 } }] }],
      invariants: [{ name: 'Ok', expr: { k: 'bool', v: true } }],
      strings: [],
      caps: { nat: 128, assoc: 64, list: 64, str: 256 },
      skippedPrimed: [],
    };
    expect(emitNative(emptyRec).files['EmptyRec_core.c']).toContain('return 1');
    expect(emitNative({
      ...emptyRec,
      name: 'StrMiss',
      actions: [{ name: 'Go', params: [], stmts: [{ k: 'return', expr: { k: 'binop', op: '==', left: { k: 'str', v: 'missing' }, right: { k: 'int', v: 0 } } }] }],
    }).files['StrMiss_core.c']).toContain('0u');
    expect(emitNative({
      ...emptyRec,
      name: 'Neg',
      actions: [{ name: 'Go', params: [], stmts: [{ k: 'return', expr: { k: 'unop', op: '-', expr: { k: 'int', v: 1 } } }] }],
    }).files['Neg_core.c']).toContain('-(');

    const walNoSrc = load(join(fixturesDir, 'WalFix.speckdl'));
    expect(lowerNative(walNoSrc.ir, walNoSrc.ast)[0].vars.length).toBeGreaterThan(0);
    fillRecordFields({
      ...emptyRec,
      records: [{ name: 'R', fields: [{ name: 'x', type: { k: 'int' } }] }],
      vars: [{ name: 'n', type: { k: 'int' }, init: { k: 'unop', op: '-', expr: { k: 'if', cond: { k: 'bool', v: true }, then: { k: 'int', v: 1 }, else: { k: 'forall', name: 'i', domain: { k: 'set', elems: [] }, body: { k: 'bool', v: true } } } } }],
      actions: [{ name: 'Go', params: [], stmts: [{ k: 'if', cond: { k: 'bool', v: true }, then: [], else: [{ k: 'assign', target: 'n', index: { k: 'int', v: 0 }, value: { k: 'int', v: 1 } }] }] }],
    });
  });

  it.skipIf(!clang)('CLI build and dst use default output directories', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-cli-default-'));
    const prev = process.cwd();
    process.chdir(dir);
    try {
      expect(await runNativeCli(['build', join(examplesDir, 'ReviewGate.speckdl'), '--no-static', '--no-conform', '--no-mutate'])).toBe(0);
      expect(await runNativeCli(['dst', join(examplesDir, 'PodcastPublishing.speckdl'), '--runs', '1', '--steps', '2'])).toBe(0);
    } finally {
      process.chdir(prev);
    }
  }, 60_000);

  it.skipIf(!clang)('CLI build accepts --output-dir and skip flags', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nat-cli-skip-'));
    const status = await runNativeCli([
      'build', join(examplesDir, 'ReviewGate.speckdl'),
      '--output-dir', dir, '--no-static', '--no-conform', '--no-mutate',
    ]);
    expect(status).toBe(0);
  }, 30_000);
});
