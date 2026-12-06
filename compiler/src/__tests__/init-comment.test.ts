// GRE-1289: an inline comment inside an `init` block used to silently drop
// every assignment from the commented line onward. The parser filtered only
// lines that *start* with `//`, so a trailing comment (`auditEvents := 1, //
// note`) survived into the statement text; downstream the comment swallowed
// the rest of the assignment list. The verifier stayed green on a model
// whose init under-constrained the state.
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { parseSpeckContent } from '../parser.js';
import { compileSpec } from '../compile.js';

beforeAll(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterAll(() => { vi.restoreAllMocks(); });

function initAssignments(src: string): { name: string; expr: string }[] {
  const ast = parseSpeckContent(src, 'init.speckdl');
  const member = ast.specks[0].members.find(m => m.type === 'init');
  if (member?.type !== 'init') throw new Error('missing init');
  return member.assignments;
}

const speck = (init: string) => [
  'speck S {',
  '    state {',
  '        a: Nat,',
  '        b: Nat,',
  '        c: Nat',
  '    }',
  `    init {`,
  init,
  '    }',
  '}',
  '',
].join('\n');

describe('GRE-1289 init comments', () => {
  it('a trailing inline comment does not drop later assignments', () => {
    const assignments = initAssignments(speck([
      '        a := 1,',
      '        b := 2, // inline note',
      '        c := 3',
    ].join('\n')));
    expect(assignments.map(x => x.name)).toEqual(['a', 'b', 'c']);
    expect(assignments.map(x => x.expr)).toEqual(['1', '2', '3']);
  });

  it('a comment-only line does not drop later assignments', () => {
    const assignments = initAssignments(speck([
      '        a := 1',
      '        // why b starts at 2',
      '        b := 2',
      '        c := 3',
    ].join('\n')));
    expect(assignments.map(x => x.name)).toEqual(['a', 'b', 'c']);
  });

  it('an inline block comment does not drop later assignments', () => {
    const assignments = initAssignments(speck([
      '        a := 1, /* why */',
      '        b := 2',
      '        c := 3',
    ].join('\n')));
    expect(assignments.map(x => x.name)).toEqual(['a', 'b', 'c']);
  });

  it('a multi-line block comment inside init is skipped whole', () => {
    const assignments = initAssignments(speck([
      '        a := 1',
      '        /* spans',
      '           two lines */',
      '        b := 2',
      '        c := 3',
    ].join('\n')));
    expect(assignments.map(x => x.name)).toEqual(['a', 'b', 'c']);
  });

  it('a `//` inside a string literal stays part of the value', () => {
    const src = [
      'speck S {',
      '    state {',
      '        s: String,',
      '        n: Nat',
      '    }',
      '    init {',
      '        s := "a//b",',
      '        n := 1',
      '    }',
      '}',
      '',
    ].join('\n');
    const assignments = initAssignments(src);
    expect(assignments).toEqual([
      { name: 's', expr: '"a//b"' },
      { name: 'n', expr: '1' },
    ]);
  });

  it('a trailing comment on a one-line init header keeps the assignment', () => {
    const assignments = initAssignments([
      'speck S {',
      '    state { a: Nat }',
      '    init { a := 5 } // note',
      '}',
      '',
    ].join('\n'));
    expect(assignments).toEqual([{ name: 'a', expr: '5' }]);
  });

  it('the emitted init constraint covers assignments after the comment', () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-initcomment-'));
    const spec = join(dir, 'S.speckdl');
    writeFileSync(spec, speck([
      '        a := 1,',
      '        b := 2, // inline note',
      '        c := 3',
    ].join('\n')));
    const out = join(dir, 'out');
    compileSpec(spec, { outputDir: out, target: 'z3', bomFormat: 'cdx', verifyDepth: 2 });
    const ir = readFileSync(join(out, 'S.ir.smt2'), 'utf-8');
    // The step-0 suffix depends on whether the spec unrolls, so match both.
    expect(ir).toMatch(/\(assert \(= a(?:_0)? 1\)\)/);
    expect(ir).toMatch(/\(assert \(= b(?:_0)? 2\)\)/);
    expect(ir).toMatch(/\(assert \(= c(?:_0)? 3\)\)/);
  });
});
