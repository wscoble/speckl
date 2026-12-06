// GRE-1294: `name == expr` lines inside an `init` block were silently
// dropped. parseInitBlock matched assignments with `:=` only, so an init
// line the statement walker accepted as a starter (`isInitStarter` allows
// `name ==`) produced no assignment and vanished: the emitted SMT asserted
// nothing for that variable, the state fell back to its unconstrained
// domain assert, and every proof stayed green. The z3.ts init-constraint
// comment even cites `currentTerm == 0` as the thing this code asserts.
// The AccountLedger example uses `==` throughout its init.
//
// Fix: `name == expr` parses as a step-0 assertion (its own InitNode field,
// so the imperative backends' codegen is unchanged); `let x := e` lines bind
// a block-local name whose value is substituted into later statements; and
// an assignment-shaped statement that parses into nothing is now a hard
// error instead of a silent drop.
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { parseSpeckContent } from '../parser.js';
import { printAST } from '../printer.js';
import { compileSpec } from '../compile.js';

beforeAll(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterAll(() => { vi.restoreAllMocks(); });

function initOf(src: string): { assignments: { name: string; expr: string }[]; assertions: { name: string; expr: string }[] } {
  const ast = parseSpeckContent(src, 'init.speckdl');
  const member = ast.specks[0].members.find(m => m.type === 'init');
  if (member?.type !== 'init') throw new Error('missing init');
  return { assignments: member.assignments, assertions: member.assertions };
}

describe('GRE-1294 init == assertions', () => {
  it('an `==` init line parses as a step-0 assertion, not an assignment', () => {
    const src = [
      'speck S {',
      '    state { a: Nat, b: Nat }',
      '    init {',
      '        a == 5',
      '        b := 3',
      '    }',
      '}',
      '',
    ].join('\n');
    const { assignments, assertions } = initOf(src);
    expect(assignments).toEqual([{ name: 'b', expr: '3' }]);
    expect(assertions).toEqual([{ name: 'a', expr: '5' }]);
  });

  it('a `let` binding is substituted into later statements and emits nothing itself', () => {
    const src = [
      'speck S {',
      '    state { acceptors: Set(String), chosen: Bool }',
      '    init {',
      '        let q := {"a1", "a2", "a3"}',
      '        acceptors == q',
      '        chosen == false',
      '    }',
      '}',
      '',
    ].join('\n');
    const { assignments, assertions } = initOf(src);
    expect(assignments).toEqual([]);
    expect(assertions).toEqual([
      { name: 'acceptors', expr: '{"a1", "a2", "a3"}' },
      { name: 'chosen', expr: 'false' },
    ]);
  });

  it('an assignment-shaped init statement that parses into nothing is a hard error', () => {
    // A dangling `:=` with no RHS has an assignment's shape. Before the
    // guard it silently vanished; now it fails the parse.
    const src = [
      'speck S {',
      '    state { a: Nat }',
      '    init {',
      '        a :=',
      '    }',
      '}',
      '',
    ].join('\n');
    expect(() => initOf(src)).toThrow(/unrecognized init statement/);
  });

  it('an indexed `==` target with no bound quantifier is a hard error, not a drop', () => {
    const src = [
      'speck S {',
      '    state { m: Map(Nat, Nat) }',
      '    init {',
      '        m[0] == 5',
      '    }',
      '}',
      '',
    ].join('\n');
    expect(() => initOf(src)).toThrow(/unrecognized init statement/);
  });

  it('a quantified init statement does not trip the guard (not assignment-shaped)', () => {
    const src = [
      'speck S {',
      '    state { servers: Set(String) }',
      '    init {',
      '        servers == {"s1", "s2"}',
      '        forall s in servers:',
      '            s in servers',
      '    }',
      '}',
      '',
    ].join('\n');
    const { assertions } = initOf(src);
    expect(assertions).toEqual([{ name: 'servers', expr: '{"s1", "s2"}' }]);
  });

  it('the printed AST keeps the `==` assertion form (round-trip)', () => {
    const src = [
      'speck S {',
      '    state { a: Nat, b: Nat }',
      '    init {',
      '        a == 5',
      '        b := 3',
      '    }',
      '}',
      '',
    ].join('\n');
    const out = printAST(parseSpeckContent(src, 'init.speckdl'));
    expect(out).toContain('a == 5');
    expect(out).toContain('b := 3');
    // The printed form re-parses to the same node.
    expect(initOf(out)).toEqual(initOf(src));
  });

  it('the IR-driven Z3 backend asserts the `==` init value at step 0', () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-initeq-'));
    const spec = join(dir, 'S.speckdl');
    writeFileSync(spec, [
      'speck S {',
      '    state {',
      '        a: Nat,',
      '        b: Nat',
      '    }',
      '    init {',
      '        a == 5',
      '        b := 3',
      '    }',
      '    action Nop {',
      '        a := a',
      '    }',
      '    invariant NonNeg { a >= 0 }',
      '    verify Always(NonNeg)',
      '}',
      '',
    ].join('\n'));
    const out = join(dir, 'out');
    compileSpec(spec, { outputDir: out, target: 'z3', bomFormat: 'cdx', verifyDepth: 2 });
    const ir = readFileSync(join(out, 'S.ir.smt2'), 'utf-8');
    expect(ir).toContain('(assert (= a 5))');
    expect(ir).toContain('(assert (= b 3))');
  });

  it('the AST-driven Z3 backend asserts the `==` init value in the step-0 constraints', () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-initeq-ast-'));
    const spec = join(dir, 'S.speckdl');
    writeFileSync(spec, [
      'speck S {',
      '    state {',
      '        a: Nat,',
      '        b: Nat',
      '    }',
      '    init {',
      '        a == 5',
      '        b := 3',
      '    }',
      '    action Nop {',
      '        a := a',
      '    }',
      '    invariant NonNeg { a >= 0 }',
      '    verify Always(NonNeg)',
      '}',
      '',
    ].join('\n'));
    const out = join(dir, 'out');
    compileSpec(spec, { outputDir: out, target: 'z3', bomFormat: 'cdx', verifyDepth: 2 });
    const files = readdirSync(out);
    expect(files).toContain('S.smt2');
    expect(files).toContain('S.ir.smt2');
    const ast = readFileSync(join(out, 'S.smt2'), 'utf-8');
    // The step-0 suffix depends on the unroll, so match both forms.
    expect(ast).toMatch(/\(= a(?:_0)? 5\)/);
    expect(ast).toMatch(/\(= b(?:_0)? 3\)/);
  });
});
