import { describe, expect, it } from 'vitest';
import { parseSpeckContent } from '../parser.js';
import { validateContactAssembly } from '../spatial/contact-assembly.js';

const source = `speck PanelMachine {
  state: { open: Bool }
  init { open := false }
  action Idle() { open := false }
  action LeftSwitch() { open := true }
  action RightSwitch() { open := true }
  action BothSwitches() { open := true }
}
speck UnrelatedMachine {
  state: { count: Nat }
  init { count := 0 }
  action Increment() { count := count + 1 }
}`;
const parsed = parseSpeckContent(source);
const linkedMachine = parsed.specks.find(s => s.name === 'PanelMachine');
if (!linkedMachine) throw new Error('synthetic linked machine missing');
const graph = { handlers: linkedMachine.members.filter(m => m.type === 'action').map(m => m.name), nodes: [{ state: {}, next: {} }] };
const base = { kind: 'ContactAssembly' as const, inputs: ['left', 'right'], routes: [
  { when: [], action: 'Idle', response: 'closed' }, { when: ['left'], action: 'LeftSwitch', response: 'ajar' },
  { when: ['right'], action: 'RightSwitch', response: 'ajar' }, { when: ['left', 'right'], action: 'BothSwitches', response: 'open' },
], responses: { closed: { panel: 'closed' }, ajar: { panel: 'ajar' }, open: { panel: 'open' } } };

describe('generic ContactAssembly route validation', () => {
  it('validates a synthetic contract against actions parsed from SpeckDL', () => {
    const report = validateContactAssembly(base, graph);
    expect(report).toMatchObject({ routeCount: 4, masksCovered: 4, masksExpected: 4 });
    expect(report.actions).toEqual(['BothSwitches', 'Idle', 'LeftSwitch', 'RightSwitch']);
  });
  it('accepts complete unique masks independent of input ordering', () => {
    const reordered = { ...base, inputs: ['right', 'left'], routes: [...base.routes].reverse() };
    expect(validateContactAssembly(reordered, graph).masksCovered).toBe(4);
  });
  it.each([
    ['missing mask', { ...base, routes: base.routes.slice(1) }, /not exhaustive/],
    ['duplicate combination reordered', { ...base, routes: [...base.routes, { when: ['right', 'left'], action: 'BothSwitches', response: 'closed' }] }, /duplicate route mask/],
    ['unknown input', { ...base, routes: [{ when: ['nope'], action: 'Idle', response: 'closed' }] }, /unknown or duplicate route input/],
    ['unknown action', { ...base, routes: [{ when: [], action: 'NoAction', response: 'closed' }] }, /unknown action/],
    ['unknown response', { ...base, routes: [{ when: [], action: 'Idle', response: 'missing' }] }, /unknown response/],
  ])('rejects %s', (_name, value, reason) => expect(() => validateContactAssembly(value, graph)).toThrow(reason));
  it('matches an independent exhaustive bit-mask reference for seeded input sizes and route orders', () => {
    let seed = 0x51a7e;
    const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x1_0000_0000; };
    for (let round = 0; round < 24; round++) {
      const count = round % 9;
      const inputs = Array.from({ length: count }, (_, i) => `i${i}`);
      const expected = new Set(Array.from({ length: 2 ** count }, (_, mask) => inputs.filter((_, bit) => (mask & (1 << bit)) !== 0).join('\\0')));
      const routes = Array.from({ length: 2 ** count }, (_, mask) => ({
        when: inputs.filter((_, bit) => (mask & (1 << bit)) !== 0), action: 'Idle', response: 'closed',
      }));
      for (let i = routes.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [routes[i], routes[j]] = [routes[j], routes[i]]; }
      for (const route of routes) route.when.reverse();
      const masks = new Set(routes.map(route => [...route.when].sort().join('\\0')));
      expect(masks).toEqual(expected);
      expect(validateContactAssembly({ ...base, inputs, routes }, graph).masksCovered).toBe(expected.size);
      if (routes.length > 1) expect(() => validateContactAssembly({ ...base, inputs, routes: routes.slice(1) }, graph)).toThrow(/not exhaustive/);
    }
  });
  it('bounds exponential mask enumeration before computing coverage', () => expect(() => validateContactAssembly({ ...base, inputs: Array.from({ length: 21 }, (_, i) => `x${i}`), routes: [] }, graph)).toThrow(/safe bound/));
});
