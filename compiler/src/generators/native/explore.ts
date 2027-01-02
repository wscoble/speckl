// Reachable-state exploration of the independent interpreter.
// Exhaustive when the bounded argument space closes; otherwise the caller
// runs DST on the native release binary.

import { NativeInterp, type State } from './interpret.js';
import type { NativeAction, NativeModel } from './types.js';

export interface ExploreResult {
  exhausted: boolean;
  states: number;
  edges: number;
  violations: { invariant: string; depth: number; path: string[] }[];
  /** Path of (action id, args) from init to each visited state hash. */
  paths: Map<string, { action: number; args: bigint[] }[]>;
}

const INT_ARGS = [0n, 1n, 2n, 3n, 4n, 5n, 6n];

export function argTuples(model: NativeModel, action: NativeAction): bigint[][] {
  if (action.params.length === 0) return [[]];
  let tuples: bigint[][] = [[]];
  for (const p of action.params) {
    const choices = p.type.k === 'bool' ? [0n, 1n]
      : p.type.k === 'str' ? model.strings.map((_, i) => BigInt(i)).concat(model.strings.length === 0 ? [0n] : [])
      : INT_ARGS;
    const next: bigint[][] = [];
    for (const t of tuples) for (const c of choices) next.push([...t, c]);
    tuples = next;
    if (tuples.length > 256) return tuples.slice(0, 256);
  }
  return tuples;
}

export function explore(model: NativeModel, opts: { maxStates?: number; maxMs?: number } = {}): ExploreResult {
  const maxStates = opts.maxStates ?? 4000;
  const maxMs = opts.maxMs ?? 4000;
  const interp = new NativeInterp(model);
  const start = interp.init();
  const startHash = interp.hash(start);
  const seen = new Map<string, State>();
  seen.set(startHash, start);
  const paths = new Map<string, { action: number; args: bigint[] }[]>();
  paths.set(startHash, []);
  const queue: string[] = [startHash];
  const violations: ExploreResult['violations'] = [];
  const initInv = interp.checkInvariants(start);
  for (const name of initInv.broken) violations.push({ invariant: name, depth: 0, path: [] });
  let edges = 0;
  const t0 = Date.now();
  let exhausted = true;

  while (queue.length) {
    if (seen.size >= maxStates || Date.now() - t0 > maxMs) {
      exhausted = false;
      break;
    }
    const h = queue.shift()!;
    const st = seen.get(h)!;
    const path = paths.get(h)!;
    for (let id = 0; id < model.actions.length; id++) {
      for (const args of argTuples(model, model.actions[id])) {
        const step = interp.step(st, id, args);
        edges++;
        if (step.status !== 0) continue;
        const nh = interp.hash(step.state);
        if (!step.invariant) {
          for (const name of step.broken) {
            if (!violations.some(v => v.invariant === name)) {
              violations.push({
                invariant: name,
                depth: path.length + 1,
                path: [...path, { action: id, args }].map(s => `${model.actions[s.action].name}(${s.args.join(',')})`),
              });
            }
          }
        }
        if (!seen.has(nh)) {
          seen.set(nh, step.state);
          paths.set(nh, [...path, { action: id, args }]);
          queue.push(nh);
        }
      }
    }
  }

  return { exhausted, states: seen.size, edges, violations, paths };
}

export function replayLine(action: number, args: bigint[]): string {
  return `step ${action}${args.length ? ' ' + args.join(' ') : ''}`;
}
