import { describe, expect, it } from 'vitest';
import { compileSpatial, SpatialCompileError, type SpatialCompileContext } from '../spatial/index.js';

const source = `model Sample for sample-pattern {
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

describe('Spatial v1 text compiler', () => {
  it('lowers typed pins, ordered sockets, creases, dye and sided IDs deterministically', () => {
    const one = compileSpatial(source, context, 'sample.spatial');
    expect(compileSpatial(source, context, 'sample.spatial')).toEqual(one);
    expect(one.parts.map(p => p.id)).toEqual(['band', 'crown', 'visor', 'binding', 'brass:R', 'brass:L']);
    expect(one.parts[1].creases).toEqual([[-2.79, 0.21, 0.38, 0.14, 0.17, 4.5]]);
    expect(one.parts[2].args.reach).toBe('outputs.Peak.reachMm');
    expect(one.parts[3].parent).toBe('visor');
    expect(one.dye).toEqual(['outputs.Dye.red', 'outputs.Dye.green', 'outputs.Dye.blue']);
  });
  it.each([
    ['wrong unit', source.replace('front=9mm', 'front=9rad'), /expected signed/],
    ['hidden pin', source.replace('height=Band.heightMm', 'height=Band.hidden'), /not a render pin/],
    ['wrong pin type', source.replace('height=Band.heightMm', 'height=Crown.panels'), /expected mm/],
    ['forward socket', source.replace('on=band.upper', 'on=visor.outer'), /invalid or forward socket/],
    ['duplicate sided identifier', source.replace('brass:L:', 'brass:R:'), /duplicate part/],
    ['out-of-range runtime pin', source.replace('height=Band.heightMm', 'height=Band.heightMm'), /out of range/],
  ])('rejects %s with a useful source diagnostic', (_label, bad, diagnostic) => {
    const local = _label === 'out-of-range runtime pin' ? { ...context, graphs: { ...context.graphs, Band: { handlers: [], nodes: [{ state: { heightMm: 3000, studMm: 5 }, next: {} }] } } } : context;
    expect(() => compileSpatial(bad, local, 'bad.spatial')).toThrow(expect.objectContaining({ name: 'SpatialCompileError' }));
    expect(() => compileSpatial(bad, local, 'bad.spatial')).toThrow(diagnostic);
  });
  it('does not mutate caller context', () => {
    const before = structuredClone(context);
    compileSpatial(source, context);
    expect(context).toEqual(before);
  });
});

it('checks constructed states and all non-construction successors, including cycles', () => {
  const local = structuredClone(context);
  const nodes: { state: { heightMm: number; studMm: number }; next: Record<string, { to: number }> }[] = [
    { state: { heightMm: 0, studMm: 5 }, next: { Build: { to: 1 } } },
    { state: { heightMm: 12, studMm: 5 }, next: { Grow: { to: 2 } } },
    { state: { heightMm: 20, studMm: 5 }, next: { Shrink: { to: 1 } } },
  ];
  const bound: SpatialCompileContext = {
    ...local, cast: [{ pattern: 'sample-pattern', init: ['Build'] }],
    graphs: { ...local.graphs, Band: { handlers: ['Build', 'Grow', 'Shrink'], nodes } },
  };
  expect(() => compileSpatial(source, bound)).not.toThrow();
  nodes[2].state.heightMm = 3000;
  expect(() => compileSpatial(source, bound)).toThrow(/out of range Band.heightMm/);
  nodes[1].next.Grow!.to = 100;
  expect(() => compileSpatial(source, bound)).toThrow(/invalid transition Grow/);
  nodes[0].next.Build!.to = 100;
  expect(() => compileSpatial(source, bound)).toThrow(/invalid construction Build/);
});
