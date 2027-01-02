// Prototype findings: generated TypeScript, IR lowering, example specs,
// and the Rust translator. Each case is one of the reported failures.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { parseSpeckContent } from '../parser.js';
import { lower } from '../ir/lower.js';
import { compileSpec } from '../compile.js';
import { generateRust } from '../generators/rust.js';

const here = dirname(fileURLToPath(import.meta.url));
const examplesDir = join(here, '..', '..', '..', 'examples');
const require = createRequire(import.meta.url);
const tscBin = require.resolve('typescript/bin/tsc');

beforeAll(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterAll(() => { vi.restoreAllMocks(); });

function example(name: string): string {
  return join(examplesDir, `${name}.speckdl`);
}

function generateTs(name: string, target: 'typescript' | 'agent' = 'typescript'): string {
  const out = mkdtempSync(join(tmpdir(), `speckl-ts-${name}-`));
  compileSpec(example(name), { outputDir: out, target, bomFormat: 'cdx', verifyDepth: 5 });
  const root = target === 'agent' ? join(out, 'agent') : out;
  const file = readdirSync(root).find((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'));
  if (!file) throw new Error(`no TypeScript output for ${name}`);
  return readFileSync(join(root, file), 'utf8');
}

function lowerExample(name: string) {
  const src = readFileSync(example(name), 'utf8');
  const filePath = join(mkdtempSync(join(tmpdir(), 'speckl-ir-')), `${name}.speckdl`);
  writeFileSync(filePath, src);
  return lower(parseSpeckContent(src, filePath), { filePath, resolveImports: false });
}

describe('generated TypeScript state machines', () => {
  it('inlines Always(Inv) instead of emitting a bare invariant name', () => {
    const ts = generateTs('SQLiteWAL');
    expect(ts).toContain('Always(ReadConsistency)');
    expect(ts).not.toMatch(/return ReadConsistency\b/);
    expect(ts).toMatch(/readerEndMark|ReadConsistency/);
  });

  it('translates implies in SQLiteWAL constraints', () => {
    const ts = generateTs('SQLiteWAL');
    expect(ts).toContain('return (!(this.walResetNeeded) || ((this.nReaders === 0)));');
  });

  it('emits emptySet and a real Idle enum value for SQLitePager', () => {
    const ts = generateTs('SQLitePager');
    expect(ts).toContain('new Set()');
    expect(ts).not.toContain('emptySet');
    expect(ts).toMatch(/this\.pagerState = "Idle"/);
    expect(ts).not.toContain('"SQLitePagerState.Idle"');
  });

  it('initializes SQLiteWAL map state as a Map', () => {
    const ts = generateTs('SQLiteWAL');
    expect(ts).toMatch(/this\.readerEndMark = new Map\(/);
    expect(ts).toContain('this.readerEndMark.get(');
  });

  it('emits signal methods for agent.await actions', () => {
    const ts = generateTs('AgentPolicy', 'agent');
    expect(ts).toContain('__signal_review_approve');
    expect(ts).toContain('__signal_review_reject');
  });

  it('compiles and runs SQLitePager rollback', () => {
    const out = mkdtempSync(join(tmpdir(), 'speckl-run-pager-'));
    compileSpec(example('SQLitePager'), { outputDir: out, target: 'typescript', bomFormat: 'cdx', verifyDepth: 5 });
    const ts = join(out, 'SQLitePager.ts');
    const built = spawnSync(process.execPath, [
      tscBin, '--strict', '--target', 'es2022', '--module', 'esnext', '--moduleResolution', 'bundler',
      '--lib', 'es2022', '--skipLibCheck', '--outDir', join(out, 'js'), ts,
    ], { encoding: 'utf8' });
    expect(built.status, built.stdout + built.stderr).toBe(0);
    const ran = spawnSync(process.execPath, ['--input-type=module', '-e', `
      const mod = await import(${JSON.stringify(join(out, 'js', 'SQLitePager.js'))});
      const m = new mod.SQLitePagerMachine();
      m.OpenDatabase();
      m.BeginWriteTransaction();
      m.WritePage(1, 7);
      m.RollbackTransaction();
      if (m.pagerState !== 'Idle' || m.dirtyPageCount !== 0) {
        throw new Error('rollback left ' + m.pagerState + ' dirty=' + m.dirtyPageCount);
      }
      if (!(await m.verify1())) throw new Error('verify1 failed after rollback');
    `], { encoding: 'utf8' });
    expect(ran.status, ran.stdout + ran.stderr).toBe(0);
  });
});

describe('IR lowering', () => {
  it('lowers this.x := to an assignment of x', () => {
    const ir = lowerExample('PreconditionTest');
    const action = ir.specks[0].facets.behavior.actions.find((a) => a.name === 'SetBalance');
    const assign = action?.statements.find((s) => s.kind === 'assign');
    expect(assign).toMatchObject({ kind: 'assign', target: 'balance' });
    expect(JSON.stringify(action)).not.toContain('this.balance');
  });

  it('lowers SQLitePager if blocks to structured statements', () => {
    const ir = lowerExample('SQLitePager');
    const text = JSON.stringify(ir.specks[0].facets.behavior);
    expect(text).not.toContain('ifblock');
    expect(text).toContain('"kind":"if"');
  });
});

describe('example specs', () => {
  it('PreconditionTest declares an init block', () => {
    const ast = parseSpeckContent(readFileSync(example('PreconditionTest'), 'utf8'), 'PreconditionTest.speckdl');
    const init = ast.specks[0].members.find((m) => m.type === 'init');
    expect(init && init.type === 'init' && init.assignments.length).toBeGreaterThan(0);
  });

  it('TigerBeetleLedger declares replicas before using it', () => {
    const src = readFileSync(example('TigerBeetleLedger'), 'utf8');
    expect(src).toMatch(/replicas:\s*Set\(Nat\)/);
    const ast = parseSpeckContent(src, 'TigerBeetleLedger.speckdl');
    const state = ast.specks[0].members.find((m) => m.type === 'state');
    expect(state && state.type === 'state' && state.variables.some((v) => v.name === 'replicas')).toBe(true);
  });
});

describe('Rust untranslated constructs', () => {
  it('translates SQLiteWAL and SQLitePager without untranslated call sites', () => {
    for (const name of ['SQLiteWAL', 'SQLitePager']) {
      const out = mkdtempSync(join(tmpdir(), `speckl-rust-${name}-`));
      compileSpec(example(name), { outputDir: out, target: 'rust', bomFormat: 'cdx', verifyDepth: 5 });
      const lib = readFileSync(join(out, name, 'src', 'lib.rs'), 'utf8');
      expect(lib).not.toMatch(/speckl_untranslated\("/);
      expect(lib).not.toMatch(/return Err\("SPECKL-UNTRANSLATED:/);
      expect(lib).not.toMatch(/\/\/ SPECKL-UNTRANSLATED:/);
    }
  });

  it('fails loudly when a construct is still untranslated', () => {
    const src = `speck Loud {
  state { n: Nat }
  init { n := 0 }
  action Step {
    require n >= 0
    n := nosuch(n)
  }
}`;
    const filePath = join(mkdtempSync(join(tmpdir(), 'speckl-rust-loud-')), 'Loud.speckdl');
    writeFileSync(filePath, src);
    const ast = parseSpeckContent(src, filePath);
    const out = mkdtempSync(join(tmpdir(), 'speckl-rust-loud-out-'));
    generateRust(lower(ast, { filePath, resolveImports: false }), out);
    const lib = readFileSync(join(out, 'Loud', 'src', 'lib.rs'), 'utf8');
    expect(lib).toMatch(/SPECKL-UNTRANSLATED/);
    expect(lib).toMatch(/speckl_untranslated\("|Err\("SPECKL-UNTRANSLATED:/);
  });
});
