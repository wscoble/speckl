import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseSpeckContent } from '../parser.js';
import { compileSpatial, type SpatialCompileContext } from '../spatial/index.js';
import { bracketSpatial, compileSpatialInput, freezeSpatial, replaySpatial } from '../spatial/input.js';
import { assertSpatialMeshIntact, tessellateSpatialMesh, validateMeshIntegrity, type SpatialMesh } from '../spatial/mesh.js';

const tetra: SpatialMesh = {
  vertices: [[0, 0, 0], [1, 0, 0], [0.5, Math.sqrt(3) / 2, 0], [0.5, Math.sqrt(3) / 6, Math.sqrt(6) / 3]],
  faces: [[0, 2, 1], [0, 1, 3], [1, 2, 3], [2, 0, 3]],
};

const source = `model Sample for sample-pattern {
  never MeshIntact {
    mesh.broken
  }
  invariant CrownLift {
    Crown.liftMm >= 20
  }
  dye Dye.red Dye.green Dye.blue
  band: OvalBand cut=cloth.cut_mm gauge=attachment.thickness_mm height=Band.heightMm aspect=1.18 front=9mm wave=2mm
  crown: GatheredShell on=band.upper lift=Crown.liftMm fullness=Crown.fullnessMm panels=Crown.panels lean=15mm offsetX=-5mm offsetY=7mm
  crease crown -2.79rad 0.21 0.38rad 0.14rad 0.17 4.5mm
  visor: CurvedPeak on=band.front reach=Peak.reachMm camber=Peak.camberMm wear=Wear.amountPct sweep=1.23rad flare=34mm drop=29mm curl=14mm
  binding: EdgeTape on=visor.outer
  brass:R: Stud on=band.side diameter=Band.studMm angle=-1.41rad level=0.46
  brass:L: Stud on=band.side diameter=Band.studMm angle=1.41rad level=0.46
}`;
const context: SpatialCompileContext = {
  patterns: { 'sample-pattern': { model: 'sample', cut_mm: 580, thickness_mm: 2 } },
  contracts: { sample: { render: { Band: ['heightMm', 'studMm'], Crown: ['liftMm', 'fullnessMm', 'panels'], Peak: ['reachMm', 'camberMm'], Wear: ['amountPct'], Dye: ['red', 'green', 'blue'] }, construction: [] } },
  graphs: {
    Band: { handlers: [], nodes: [{ state: { heightMm: 32, studMm: 5 }, next: {} }] },
    Crown: { handlers: [], nodes: [{ state: { liftMm: 20, fullnessMm: 10, panels: 6 }, next: {} }] },
    Peak: { handlers: [], nodes: [{ state: { reachMm: 0.4, camberMm: 5 }, next: {} }] },
    Wear: { handlers: [], nodes: [{ state: { amountPct: 20 }, next: {} }] },
    Dye: { handlers: [], nodes: [{ state: { red: 120, green: 40, blue: 20 }, next: {} }] },
  },
  cast: [{ pattern: 'sample-pattern', init: [] }],
  spatialPins: { 'Band.heightMm': 'mm', 'Band.studMm': 'mm', 'Crown.liftMm': 'mm', 'Crown.fullnessMm': 'mm', 'Crown.panels': 'count', 'Peak.reachMm': 'mm', 'Peak.camberMm': 'mm', 'Wear.amountPct': 'pct', 'Dye.red': 'rgb', 'Dye.green': 'rgb', 'Dye.blue': 'rgb' },
};

describe('Spatial mesh integrity invariant', () => {
  it('accepts a watertight source mesh and an unchanged copy', () => {
    const report = validateMeshIntegrity(tetra);
    expect(report).toMatchObject({ faces: 4, closed: true, components: 1, boundaryEdges: 0 });
    expect(validateMeshIntegrity(tetra, structuredClone(tetra)).closed).toBe(true);
  });
  it('rejects a deleted face', () => {
    const after = { vertices: tetra.vertices, faces: tetra.faces.slice(1) };
    expect(() => validateMeshIntegrity(tetra, after)).toThrow(/removed source face|new open boundary/);
  });
  it('rejects a hole that opens a closed mesh', () => {
    const after: SpatialMesh = {
      vertices: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1]],
      faces: [[0, 1, 2], [0, 2, 3], [0, 1, 5], [0, 5, 4]],
    };
    expect(() => validateMeshIntegrity(tetra, after)).toThrow(/hole|boundary/);
  });
  it('rejects detached remesh pieces and a drop in face count', () => {
    const triangle: SpatialMesh = { vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], faces: [[0, 1, 2]] };
    const split: SpatialMesh = {
      vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0], [3, 0, 0], [4, 0, 0], [3, 1, 0]],
      faces: [[0, 1, 2], [3, 4, 5]],
    };
    expect(() => validateMeshIntegrity(triangle, split)).toThrow(/detached/);
    expect(() => validateMeshIntegrity(split, { vertices: [...split.vertices, [6, 0, 0]], faces: split.faces.slice(0, 1) })).toThrow(/removed faces/);
  });
  it('accepts a remesh that keeps a closed surface closed', () => {
    const cube: SpatialMesh = {
      vertices: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]],
      faces: [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]],
    };
    expect(validateMeshIntegrity(cube).closed).toBe(true);
    expect(validateMeshIntegrity(tetra, cube).closed).toBe(true);
  });
  it.each([
    ['missing mesh', null, /vertices and faces/],
    ['empty mesh', { vertices: [], faces: [] }, /empty/],
    ['short face', { vertices: tetra.vertices, faces: [[0, 1]] }, /index loop/],
    ['missing vertex', { vertices: tetra.vertices, faces: [[0, 1, 9]] }, /missing vertex/],
    ['repeated vertex', { vertices: tetra.vertices, faces: [[0, 1, 1]] }, /repeats vertex/],
    ['degenerate face', { vertices: [[0, 0, 0], [1, 0, 0], [2, 0, 0]], faces: [[0, 1, 2]] }, /degenerate/],
    ['infinite vertex', { vertices: [[0, 0, 0], [1, 0, 0], [0, 1, Infinity]], faces: [[0, 1, 2]] }, /finite XYZ/],
  ])('rejects a %s', (_label, mesh, diagnostic) => {
    expect(() => validateMeshIntegrity(mesh)).toThrow(diagnostic);
  });
  it('rejects a non-manifold edge', () => {
    const after = { vertices: [...tetra.vertices, [0.5, -0.4, 0.2] as [number, number, number]], faces: [...tetra.faces, [0, 1, 4]] };
    expect(() => validateMeshIntegrity(after)).toThrow(/non-manifold edge/);
  });
  it('rejects a NaN vertex', () => {
    const after = { vertices: tetra.vertices.map((p, i) => i ? p : [Number.NaN, p[1], p[2]]), faces: tetra.faces };
    expect(() => validateMeshIntegrity(tetra, after)).toThrow(/finite XYZ/);
  });
  it('ignores machine-only invariants and checks pin, measurement and boolean forms', () => {
    const extra = source.replace('invariant CrownLift {\n    Crown.liftMm >= 20\n  }', [
      'invariant Ready { ready }',
      '  invariant Cut { cloth.cut_mm == 580 and attachment.thickness_mm == 2 }',
      '  invariant BandOrCrown { Band.heightMm >= 20 or Crown.panels == 6 }',
      '  invariant NotBroken { not mesh.broken }',
    ].join('\n'));
    expect(compileSpatial(extra, context).name).toBe('Sample');
    expect(() => compileSpatial(extra.replace('cloth.cut_mm == 580', 'cloth.cut_mm == 1'), context)).toThrow(/invariant Cut failed/);
    expect(() => compileSpatial(source.replace('Crown.liftMm >= 20', 'Crown.liftMm >< 20'), context)).toThrow(/cannot evaluate|failed/);
    expect(() => compileSpatial(source.replace('Crown.liftMm >= 20', 'mesh.solid'), context)).toThrow(/unknown Spatial invariant name|failed/);
  });
  it('compiles invariant and never forms and tessellates an intact canonical mesh', () => {
    const model = compileSpatial(source, context, 'sample.spatial');
    const meshes = tessellateSpatialMesh({
      ...model,
      dye: [120, 40, 20],
      parts: model.parts.map(part => ({
        ...part,
        args: Object.fromEntries(Object.entries(part.args).map(([k, v]) => [k, typeof v === 'number' ? v : v === 'cloth.cut_mm' ? 580 : v === 'attachment.thickness_mm' ? 2 : context.graphs[String(v).split('.')[1]].nodes[0].state[String(v).split('.')[2]] as number])),
      })),
    });
    expect(meshes).toHaveLength(model.parts.length);
    for (const mesh of meshes) expect(() => validateMeshIntegrity(mesh)).not.toThrow();
    expect(compileSpatial(source.replace(/never MeshIntact \{\n    mesh.broken\n  \}\n  /, ''), context).parts).toHaveLength(6);
    expect(compileSpatial(source.replace('never MeshIntact {\n    mesh.broken\n  }', 'invariant MeshIntact { not (mesh.broken) }'), context).name).toBe('Sample');
  });
  it('refuses an unresolved model and too many construction states', () => {
    const compiled = compileSpatial(source, context);
    expect(() => tessellateSpatialMesh(compiled)).toThrow(/numeric/);
    expect(() => assertSpatialMeshIntact(compiled)).toThrow(/resolved numeric model/);
    const nodes = Array.from({ length: 257 }, (_, i) => ({ state: { heightMm: 20 + i, studMm: 5 }, next: i < 256 ? { Grow: { to: i + 1 } } : {} as Record<string, { to: number }> }));
    const wide: SpatialCompileContext = { ...context, graphs: { ...context.graphs, Band: { handlers: [], nodes } } };
    expect(() => compileSpatial(source, wide, 'wide.spatial')).toThrow(/too many construction states|invariant MeshIntact failed/);
  });
  it.each([
    ['empty invariant', source.replace('    mesh.broken\n', ''), /invariant expression is empty/],
    ['failed user invariant', source.replace('Crown.liftMm >= 20', 'Crown.liftMm >= 40'), /invariant CrownLift failed/],
    ['disabled mesh rule', source.replace('never MeshIntact {\n    mesh.broken\n  }', 'invariant MeshIntact { true }'), /cannot disable/],
    ['duplicate invariant', source.replace('never MeshIntact {', 'invariant CrownLift { Crown.liftMm >= 1 }\n  never MeshIntact {'), /duplicate invariant CrownLift/],
    ['unclosed invariant', source.replace('    mesh.broken\n  }\n', '    mesh.broken\n'), /unclosed invariant|incomplete model|invariant/],
  ])('rejects %s', (_label, bad, diagnostic) => {
    expect(() => compileSpatial(bad, context, 'bad.spatial')).toThrow(diagnostic);
  });
});

it('inherits a SpeckDL invariant into an inline spatial block and checks it fail-closed', () => {
  const root = new URL('../../../examples/spatial/', import.meta.url);
  const contextJson = JSON.parse(readFileSync(new URL('context.json', root), 'utf8'));
  const inline = readFileSync(new URL('PanelInline.speckdl', root), 'utf8');
  const inherited = inline.replace('  spatial {', '  invariant CrownLift {\n    Crown.liftMm >= 20\n  }\n  spatial {');
  expect(compileSpatialInput(inherited, contextJson, { inline: true, file: 'PanelInline.speckdl' }).model.name).toBe('Panel');
  const broken = inherited.replace('Crown.liftMm >= 20', 'Crown.liftMm >= 80');
  expect(() => compileSpatialInput(broken, contextJson, { inline: true, file: 'PanelInline.speckdl' })).toThrow(/invariant CrownLift failed/);
  const parsed = parseSpeckContent(inherited, 'PanelInline.speckdl');
  expect(parsed.specks[0].members.some(m => m.type === 'invariant' && m.name === 'CrownLift')).toBe(true);
});

it('lowers never as an invariant that the negated condition always holds', () => {
  const ast = parseSpeckContent('speck S {\n  state { n: Nat }\n  init { n := 0 }\n  never Negative { n < 0 }\n}\n', 'never.speckdl');
  const inv = ast.specks[0].members.find(m => m.type === 'invariant');
  expect(inv).toMatchObject({ name: 'Negative', expr: 'not (n < 0)' });
});

it('replays a frozen Panel lock only when the canonical mesh stays intact', () => {
  const root = new URL('../../../examples/spatial/', import.meta.url);
  const text = readFileSync(new URL('Panel.spatial', root), 'utf8');
  const panelContext = JSON.parse(readFileSync(new URL('context.json', root), 'utf8'));
  const potential = JSON.parse(readFileSync(new URL('Panel.potential.json', root), 'utf8'));
  const lock = freezeSpatial(bracketSpatial(text, panelContext, potential, { seed: 847291, count: 16 }), 7);
  const model = replaySpatial(lock);
  for (const mesh of tessellateSpatialMesh(model)) expect(validateMeshIntegrity(mesh).components).toBe(1);
});
