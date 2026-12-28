import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { bracketSpatial, branchSpatial, freezeSpatial, replaySpatial, type SpatialPotential } from '../spatial/input.js';

const root = fileURLToPath(new URL('../../../examples/spatial/', import.meta.url));
const file = (name: string) => join(root, name);
const source = readFileSync(file('Panel.spatial'), 'utf8');
const context = JSON.parse(readFileSync(file('context.json'), 'utf8'));
const potential: SpatialPotential = JSON.parse(readFileSync(file('Panel.potential.json'), 'utf8'));
const options = { seed: 847291, count: 16 };
const original = bracketSpatial(source, context, potential, options);
const lock = freezeSpatial(original, 7);

describe('Spatial brackets and design locks', () => {
  it('pins the v1 selection including constants, shared pins and the parent attachment', () => {
    expect(lock.model.dye).toEqual([42, 72, 87]);
    expect(lock.model.parts).toMatchObject([
      { id: 'band', args: { height: 24, cut: 580, gauge: 2, aspect: 1 } },
      { id: 'crown', parent: 'band', args: { panels: 8, lift: 60, fullness: 30, offsetX: -5 } },
    ]);
    expect(JSON.stringify(lock.model)).not.toContain('outputs.');
    expect(lock.model).toEqual(replaySpatial(JSON.parse(JSON.stringify(lock))));
    expect(original.candidates.every(c => c.status === 'accepted')).toBe(true);
  });

  it('stays prefix-stable and independent of object order and unrelated channels', () => {
    const channels = Object.fromEntries(Object.entries(potential.channels).reverse());
    expect(bracketSpatial(source, context, { version: 1, channels }, options)).toEqual(original);
    expect(freezeSpatial(bracketSpatial(source, context, potential, { ...options, count: 7 }), 7)).toEqual(lock);
    delete channels.band;
    const smaller = bracketSpatial(source, context, { version: 1, channels }, options);
    expect(smaller.candidates.map(c => c.pins)).toEqual(original.candidates.map(c => {
      const pins = { ...c.pins };
      delete pins['Band.heightMm'];
      return pins;
    }));
    expect(context.graphs.Band.nodes[0].state.heightMm).toBe(32);
  });

  it('changes only requested channels and replays multiple generations without source files', () => {
    const branch = branchSpatial(lock, { seed: 902, count: 4, vary: ['dye'] });
    const selected = freezeSpatial(branch, 2);
    expect(selected.model.parts).toEqual(lock.model.parts);
    expect(selected.model.dye).toEqual([151, 62, 37]);
    expect(selected.history.map(d => d.index)).toEqual([7, 2]);
    const grandchild = freezeSpatial(branchSpatial(selected, { ...options, vary: ['band'] }), 1);
    expect(grandchild.model.parts[0].args.height).toBe(36);
    expect(grandchild.model.dye).toEqual(selected.model.dye);
    expect(replaySpatial(grandchild)).toEqual(grandchild.model);
    branch.recipe.context.graphs.Band.nodes[0].state = {};
    expect(replaySpatial(lock)).toEqual(lock.model);
    expect(replaySpatial(selected)).toEqual(selected.model);
  });

  it('preserves rejection evidence without renumbering, clamping or resampling', () => {
    const bad = bracketSpatial(source, context, {version: 1, channels: {
      ...potential.channels, band: {pin: 'Band.heightMm', min: -4, max: 20, step: 4},
    }}, options);
    expect(bad.candidates).toHaveLength(16);
    expect(bad.candidates[6]).toMatchObject({ index: 7, pins: { 'Band.heightMm': 0 }, status: 'rejected', reason: expect.stringContaining('out of range') });
    expect(() => freezeSpatial(bad, 7)).toThrow(/Rejected candidate 7/);
    expect(freezeSpatial(bad, 8).model.dye).toEqual(freezeSpatial(original, 8).model.dye);
  });

  it('detects edits to recipes, selections, pins, history and models', () => {
    const changed = structuredClone(original);
    changed.candidates[0].pins['Dye.red'] = 0;
    expect(() => freezeSpatial(changed, 1)).toThrow(/digest/);
    for (const change of [(l: typeof lock) => l.recipe.source += ' ', (l: typeof lock) => l.history[0].seed++,
      (l: typeof lock) => l.pins['Band.heightMm']++, (l: typeof lock) => l.model.dye.reverse()]) {
      const copy = structuredClone(lock);
      change(copy);
      expect(() => replaySpatial(copy)).toThrow(/digest/);
      expect(() => branchSpatial(copy, {...options, vary: ['dye']})).toThrow(/digest/);
    }
  });

  it('never freezes or overwrites a dynamic state machine', () => {
    const dynamic = structuredClone(context);
    dynamic.graphs.Band.handlers = ['Grow'];
    dynamic.graphs.Band.nodes[0].next.Grow = { to: 1 };
    dynamic.graphs.Band.nodes.push({ state: { heightMm: 42 }, next: {} });
    expect(() => bracketSpatial(source, dynamic, potential, options)).toThrow(/static render pin/);
    expect(dynamic.graphs.Band.nodes[1].state.heightMm).toBe(42);
  });

  it.each([
    [{}, /channel count/],
    [{ band: [] }, /choice count/],
    [{ band: [{ 'Band.heightMm': 15 }, { 'Crown.panels': 4 }] }, /same nonempty/],
    [{ band: [{ 'Band.notUsed': 15 }] }, /unused/],
    [{ band: [{ 'Band.heightMm': 30 }], other: [{ 'Band.heightMm': 32 }] }, /duplicate/],
    [{ band: { pin: 'Band.heightMm', min: 1, max: 4, step: 2 } }, /integer range/],
    [{ band: { pin: 'Band.heightMm', min: 1, max: 4, step: 0 } }, /integer range/],
  ] as [SpatialPotential['channels'], RegExp][])('rejects malformed potentials: %j', (channels, reason) => {
    expect(() => bracketSpatial(source, context, { version: 1, channels }, options)).toThrow(reason);
  });

  it('rejects missing and repeated channels, out of bounds indices, seeds and counts', () => {
    for (const vary of [[], ['unknown'], ['band', 'band']]) expect(() => branchSpatial(lock, { ...options, vary })).toThrow();
    for (const i of [0, 17, 1.2]) expect(() => freezeSpatial(original, i)).toThrow();
    for (const o of [{ count: 257 }, { count: 0 }, { seed: -1 }, { seed: 1.5 }]) {
      expect(() => bracketSpatial(source, context, potential, { ...options, ...o })).toThrow();
    }
  });
});

it('runs the inline CLI lifecycle and never overwrites a lock, even on error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'spatial-choice-'));
  const cli = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, 'spatial', ...args], { cwd: dir, encoding: 'utf8' });
  try {
    const params = ['bracket', file('PanelInline.speckdl'), '--inline', '--context', file('context.json'), '--seed', '847291', '--count', '7'];
    const batch = run(...params, '--potential', file('Panel.potential.json'), '-o', 'sheet');
    expect(batch.status, batch.stderr).toBe(0);
    expect(run('freeze', 'sheet', '--pick', '7', '-o', 'lock').status).toBe(0);
    expect(run('branch', 'lock', '--seed', '902', '--count', '4', '--vary', 'dye', '-o', 'colors').status).toBe(0);
    expect(run('replay', 'lock', '-o', 'lock').status).toBe(1);
    expect(run('replay', 'lock', '-o', 'out').status).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, 'out'), 'utf8'))).toEqual(lock.model);
    expect(run('freeze', 'sheet', '--pick', '7', '--pick', '1', '-o', 'bad').status).toBe(1);
    expect(run('freeze', 'sheet', '--pick', '7x', '-o', 'bad').status).toBe(1);
    expect(existsSync(join(dir, 'bad'))).toBe(false);
    writeFileSync(join(dir, 'out-of-range'), JSON.stringify({ version: 1, channels: { dye: [{ 'Dye.red': 256 }] } }));
    const invalid = run(...params, '--potential', 'out-of-range', '-o', 'rejections');
    expect(invalid.status).toBe(1);
    expect(invalid.stdout).toContain('0/7 accepted; 7 rejected');
    expect(readFileSync(join(dir, 'rejections'), 'utf8')).toContain('out of range Dye.red');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 25000);
