// SQLiteWAL and SQLitePager used to leave every verify obligation UNCHECKED
// ("model incomplete"). Init lines written with `==` were dropped, action
// parameters were never declared, and `forall r in [0..4]` became `false`.
// The buggy fixtures keep the original specs so each counterexample still
// has a trace; the examples/ copies are the fixed specs and must CHECK.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSpeckContent } from '../parser.js';
import { parseExpressionComplete } from '../expr/index.js';
import { compileSpec } from '../compile.js';
// @ts-ignore plain ESM helper shared with scripts/verify-z3.mjs
import { judge, accountObligations } from '../../scripts/lib/obligations.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const compilerDir = path.resolve(here, '..', '..');
const repoDir = path.resolve(compilerDir, '..');
const fixtures = join(here, 'fixtures', 'sqlite-bugs');
const verifyScript = join(compilerDir, 'scripts', 'verify-z3.mjs');
const hasZ3 = spawnSync('z3', ['--version']).status === 0;

beforeAll(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterAll(() => { vi.restoreAllMocks(); });

function compileZ3(file: string, extra: { verifyDepth?: number; overrideVerifyDepth?: boolean } = {}): string {
  const out = mkdtempSync(join(tmpdir(), 'speckl-sqlite-'));
  compileSpec(file, {
    outputDir: out,
    target: 'z3',
    bomFormat: 'both',
    verifyDepth: extra.verifyDepth ?? 10,
    overrideVerifyDepth: extra.overrideVerifyDepth,
  });
  const name = path.basename(file).replace(/\.speckdl$/, '').replace(/\.buggy$/, '');
  // Fixture files are named SQLiteWAL.buggy.speckdl; the speck name is SQLiteWAL.
  const smtName = readFileSync(file, 'utf8').match(/speck\s+(\w+)/)?.[1] ?? name;
  return readFileSync(join(out, `${smtName}.smt2`), 'utf8');
}

function prove(smt: string) {
  const r = spawnSync('z3', ['-smt2', '-in', '-T:60'], { input: smt.replace(/^\s*\(get-model\)\s*$/gm, ''), encoding: 'utf8' });
  const verdict = judge(smt, r.stdout ?? '', r.stderr ?? '');
  const acc = accountObligations([{ smt, obligations: verdict.obligations }]);
  return { verdict, proven: acc.proven as string[], unchecked: acc.unchecked as { key: string; reasons: string[] }[] };
}

function runVerify(args: string[]) {
  return spawnSync(process.execPath, [verifyScript, ...args], {
    cwd: compilerDir,
    encoding: 'utf8',
    env: { ...process.env, SPECKL_BIN: join(compilerDir, 'dist', 'index.js') },
  });
}

describe('parser: init == and forall', () => {
  it('captures init assignments written with ==', () => {
    const ast = parseSpeckContent(`speck T {
    state { n: Nat  ready: Bool }
    init {
        n == 0
        ready == false
    }
}
`);
    const init = ast.specks[0].members.find(m => m.type === 'init');
    expect(init && init.type === 'init' ? init.assignments : []).toEqual([
      { name: 'n', expr: '0' },
      { name: 'ready', expr: 'false' },
    ]);
  });

  it('parses forall r in [0..4] instead of dropping the guard', () => {
    const e = parseExpressionComplete('forall r in [0..4]: (readerEndMark[r] == 0) or (frameId <= readerEndMark[r])');
    expect(e).toMatchObject({ kind: 'forall', variable: 'r' });
  });

  it('parses `not (...)` and `a -> b`', () => {
    expect(parseExpressionComplete('not (writerActive and checkpointActive)')).toMatchObject({ kind: 'unary', op: 'not' });
    expect(parseExpressionComplete('journalExists == true -> activeTransaction == true')).toMatchObject({ op: 'implies' });
  });
});

describe.skipIf(!hasZ3)('SQLite counterexamples on the original specs', () => {
  const wal = join(fixtures, 'SQLiteWAL.buggy.speckdl');
  const pager = join(fixtures, 'SQLitePager.buggy.speckdl');

  it('the original WAL spec violates CommitIntegrity, WriteSerialization, LockDeadlockFree, ErrorBlocked, WalResetCondition, BackfillBound, and CheckpointSafety', () => {
    const { verdict, proven } = prove(compileZ3(wal));
    const violated = verdict.obligations.filter((o: { expect: string; got: string }) => o.expect === 'unsat' && o.got === 'sat').map((o: { key: string }) => o.key);
    for (const key of ['CommitIntegrity', 'WriteSerialization', 'LockDeadlockFree', 'ErrorBlocked', 'WalResetCondition', 'BackfillBound', 'CheckpointSafety']) {
      expect(violated, key).toContain(key);
    }
    expect(proven).not.toContain('CommitIntegrity');
  }, 120_000);

  it('the original Pager spec violates RollbackSafety', () => {
    const { verdict } = prove(compileZ3(pager));
    const rollback = verdict.obligations.find((o: { key: string }) => o.key === 'RollbackSafety');
    expect(rollback?.got).toBe('sat');
    expect(rollback?.expect).toBe('unsat');
    const r = runVerify([pager]);
    expect(r.stdout).toMatch(/RollbackSafety/);
    expect(r.stdout).toMatch(/counterexample/);
  }, 120_000);

  it('verify prints a counterexample trace for the buggy WAL CommitIntegrity obligation', () => {
    const r = runVerify([wal]);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/CommitIntegrity/);
    expect(r.stdout).toMatch(/VIOLATED|UNCHECKED|counterexample/);
    expect(r.stdout).not.toMatch(/CommitIntegrity: unsat/);
  }, 120_000);
});

describe.skipIf(!hasZ3)('fixed SQLite specs are CHECKED', () => {
  it('SQLiteWAL obligations are proven', () => {
    const { proven, unchecked } = prove(compileZ3(join(repoDir, 'examples', 'SQLiteWAL.speckdl')));
    expect(unchecked).toEqual([]);
    expect(proven.sort()).toEqual([
      'BackfillBound', 'CheckpointSafety', 'CommitDurability', 'CommitIntegrity',
      'ErrorBlocked', 'FrameOrdering', 'LockDeadlockFree', 'ReadConsistency',
      'WalResetCondition', 'WriteSerialization',
    ]);
  }, 120_000);

  it('SQLitePager obligations are proven', () => {
    const { proven, unchecked } = prove(compileZ3(join(repoDir, 'examples', 'SQLitePager.speckdl')));
    expect(unchecked).toEqual([]);
    expect(proven.sort()).toEqual([
      'CommitAtomicity', 'ErrorRecovery', 'JournalConsistency',
      'LockProgression', 'PageCacheCoherence', 'RollbackSafety',
    ]);
  }, 120_000);

  it('named verify of the fixed specs exits 0 with no baseline', () => {
    const wal = runVerify([join(repoDir, 'examples', 'SQLiteWAL.speckdl')]);
    const pager = runVerify([join(repoDir, 'examples', 'SQLitePager.speckdl')]);
    expect(wal.status, wal.stdout + wal.stderr).toBe(0);
    expect(pager.status, pager.stdout + pager.stderr).toBe(0);
    expect(wal.stdout).toMatch(/Always\(CommitIntegrity\) for 10 steps: unsat/);
    expect(pager.stdout).toMatch(/Always\(RollbackSafety\) for 5 steps: unsat/);
    expect(wal.stdout).not.toMatch(/UNCHECKED/);
    expect(pager.stdout).not.toMatch(/UNCHECKED/);
  }, 180_000);
});

describe.skipIf(!hasZ3)('--depth, forall guards, and UNCHECKED', () => {
  it('an explicit --depth overrides the verify-block depth', () => {
    const r = runVerify([join(repoDir, 'examples', 'SQLiteWAL.speckdl'), '--depth', '8']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/Always\(WriteSerialization\) for 8 steps/);
    expect(r.stdout).not.toMatch(/Always\(WriteSerialization\) for 5 steps/);
  }, 180_000);

  it('without --depth, the spec verify-block depth is kept', () => {
    const smt = compileZ3(join(repoDir, 'examples', 'SQLiteWAL.speckdl'));
    expect(smt).toMatch(/Always\(WriteSerialization\) for 5 steps/);
    expect(smt).toMatch(/Always\(ReadConsistency\) for 10 steps/);
  }, 60_000);

  it('a forall guard is encoded, not rewritten to false', () => {
    const smt = compileZ3(join(repoDir, 'examples', 'SQLiteWAL.speckdl'));
    expect(smt).toContain('; Action: MoveFrame');
    expect(smt).toMatch(/select readerEndMark_0 0/);
    expect(smt).not.toMatch(/Action: MoveFrame[\s\S]{0,200}\bfalse\b/);
  }, 60_000);

  it('an UNCHECKED obligation is not a pass when the spec is named', () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-unchecked-'));
    const spec = join(dir, 'Open.speckdl');
    writeFileSync(spec, `speck Open {
    state { xs: Map(String, Nat) }
    init { xs := emptyMap }
    invariant HasKey { xs.keys == xs.keys }
    action Nop() { xs := xs }
    next: Nop
    verify Always(HasKey) { depth 2 }
}
`);
    const r = runVerify([spec]);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/UNCHECKED/);
    expect(r.stdout).not.toMatch(/HasKey: unsat/);
  }, 60_000);

  it('the examples baseline no longer lists SQLiteWAL or SQLitePager', () => {
    const baseline = JSON.parse(readFileSync(join(repoDir, 'examples', '.speckl-unchecked.json'), 'utf8'));
    expect(baseline['SQLiteWAL.speckdl']).toBeUndefined();
    expect(baseline['SQLitePager.speckdl']).toBeUndefined();
    for (const [file, keys] of Object.entries(baseline)) {
      if (file.startsWith('$')) continue;
      for (const reason of Object.values(keys as Record<string, string>)) {
        expect(reason.length).toBeGreaterThan(0);
        expect(reason).not.toMatch(/model incomplete/);
      }
    }
  });

  it('examples verify fails when a new UNCHECKED obligation is not in the baseline', () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-baseline-'));
    writeFileSync(join(dir, 'Open.speckdl'), `speck Open {
    state { xs: Map(String, Nat) }
    init { xs := emptyMap }
    invariant HasKey { xs.keys == xs.keys }
    action Nop() { xs := xs }
    next: Nop
    verify Always(HasKey) { depth 2 }
}
`);
    const r = runVerify(['--examples', dir]);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/UNCHECKED/);
  }, 60_000);
});
