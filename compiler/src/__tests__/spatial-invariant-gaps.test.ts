// Regression tests for Spatial invariant gaps on PR #162:
// constant invariants were skipped, comparison operators other than >= had no
// test, and the Z3 generator's handling of mesh invariants had no test.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseSpeckContent } from '../parser.js';
import { generateZ3 } from '../generators/z3.js';
import { compileSpatial, type SpatialCompileContext } from '../spatial/index.js';
import { bracketSpatial, compileSpatialInput } from '../spatial/input.js';

const root = new URL('../../../examples/spatial/', import.meta.url);
const panel = readFileSync(new URL('Panel.spatial', root), 'utf8');
const inline = readFileSync(new URL('PanelInline.speckdl', root), 'utf8');
const context = JSON.parse(readFileSync(new URL('context.json', root), 'utf8')) as SpatialCompileContext;
const potential = JSON.parse(readFileSync(new URL('Panel.potential.json', root), 'utf8'));

const withStandalone = (invariant: string) => panel.replace('  dye ', `  ${invariant}\n  dye `);
const withInherited = (invariant: string) => inline.replace('  spatial {', `  ${invariant}\n  spatial {`);

describe('constant Spatial invariants are evaluated, not skipped', () => {
  it.each([
    ['invariant AlwaysFalse { false }', /invariant AlwaysFalse failed: false/],
    ['invariant OneBelowZero { 1 < 0 }', /invariant OneBelowZero failed: 1 < 0/],
    ['never Always { true }', /invariant Always failed: not \(true\)/],
    ['invariant NotTrue { not true }', /invariant NotTrue failed: not true/],
  ])('rejects standalone %s', (invariant, diagnostic) => {
    expect(() => compileSpatial(withStandalone(invariant), context, 'Panel.spatial')).toThrow(diagnostic);
  });

  it.each([
    'invariant AlwaysTrue { true }',
    'invariant ZeroBelowOne { 0 < 1 }',
    'never NeverFalse { false }',
  ])('accepts standalone %s', invariant => {
    expect(compileSpatial(withStandalone(invariant), context, 'Panel.spatial').name).toBe('Panel');
  });

  it('rejects an inherited constant false invariant in an inline block', () => {
    expect(() => compileSpatialInput(withInherited('invariant AlwaysFalse {\n    false\n  }'), context, { inline: true, file: 'PanelInline.speckdl' }))
      .toThrow(/invariant AlwaysFalse failed: false/);
    expect(compileSpatialInput(withInherited('invariant AlwaysTrue {\n    true\n  }'), context, { inline: true, file: 'PanelInline.speckdl' }).model.name).toBe('Panel');
  });

  it('refuses to bracket a model whose constant invariant is false', () => {
    expect(() => bracketSpatial(withStandalone('invariant AlwaysFalse { false }'), context, potential, { seed: 847291, count: 4 }))
      .toThrow(/invariant AlwaysFalse failed/);
  });

  it('still leaves an inherited machine-only invariant to the machine', () => {
    expect(compileSpatialInput(withInherited('invariant Ready {\n    ready\n  }'), context, { inline: true, file: 'PanelInline.speckdl' }).model.name).toBe('Panel');
  });
});

describe('Spatial pin invariant comparison operators', () => {
  // The Panel context fixes Crown.liftMm at 20.
  it.each([
    ['Crown.liftMm <= 20', true],
    ['Crown.liftMm <= 19', false],
    ['Crown.liftMm < 21', true],
    ['Crown.liftMm < 20', false],
    ['Crown.liftMm > 19', true],
    ['Crown.liftMm > 20', false],
    ['Crown.liftMm == 20', true],
    ['Crown.liftMm == 21', false],
    ['Crown.liftMm != 21', true],
    ['Crown.liftMm != 20', false],
  ] as const)('%s holds: %s', (expr, holds) => {
    const model = withStandalone(`invariant CrownLift { ${expr} }`);
    if (holds) expect(compileSpatial(model, context, 'Panel.spatial').name).toBe('Panel');
    else expect(() => compileSpatial(model, context, 'Panel.spatial')).toThrow(/invariant CrownLift failed/);
  });

  it.each([
    ['Crown.liftMm >= true', /comparison needs numbers/],
    ['(Crown.liftMm >= 20', /unbalanced invariant expression/],
    ['Crown.liftMm >=', /incomplete invariant expression/],
    ['Crown.liftMm >= 20 Crown.liftMm', /trailing tokens/],
    ['Crown.liftMm', /is not boolean/],
  ])('fails closed on %s', (expr, diagnostic) => {
    expect(() => compileSpatial(withStandalone(`invariant CrownLift { ${expr} }`), context, 'Panel.spatial')).toThrow(diagnostic);
  });
});

describe('Z3 output and Spatial invariants', () => {
  const z3 = (src: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-spatial-z3-'));
    generateZ3(parseSpeckContent(src, 'PanelInline.speckdl'), dir);
    return readFileSync(join(dir, 'PanelSpec.smt2'), 'utf8');
  };

  it('records a mesh invariant as a comment and emits no Z3 obligation for it', () => {
    const out = z3(withInherited('never MeshBroken {\n    mesh.broken\n  }'));
    expect(out).toContain('; spatial-invariant MeshBroken: checked by speckl spatial, not Z3');
    expect(out).not.toContain('(define-fun MeshBroken');
    expect(out).not.toContain('(assert MeshBroken)');
    expect(out).not.toContain('mesh.broken');
  });

  it('emits a machine never clause as the negated invariant', () => {
    const out = z3(withInherited('never NotReady {\n    not ready\n  }'));
    expect(out).toContain('(define-fun NotReady () Bool');
    expect(out).toContain('(not (not ready))');
    expect(out).toContain('(assert NotReady)');
  });
});
