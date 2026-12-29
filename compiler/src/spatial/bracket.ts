/** Deterministic design exploration for static Spatial render pins. */
import { createHash } from 'node:crypto';
import { compileSpatial, SpatialCompileError, validateContext, type SpatialModel, type SpatialCompileContext, type SpatialValue } from './index.js';
import { assertSpatialMeshIntact, SpatialMeshError } from './mesh.js';
import type { SpatialInvariant } from './invariants.js';

type Pins = Record<string, number>;
type Channel = Pins[] | { pin: string; min: number; max: number; step: number };
export interface SpatialPotential { version: 1; channels: Record<string, Channel> }
interface Recipe { source: string; context: SpatialCompileContext; potential: SpatialPotential; invariants: SpatialInvariant[] }
interface Draw { seed: number; index: number; vary: string[] }
interface Options { seed: number; count: number }
interface Archive { version: 1; sampler: 'sha256-u32-v1'; recipe: Recipe; history: Draw[]; digest: string }
export type SpatialCandidate = { index: number; pins: Pins } & (
  { status: 'accepted'; model: SpatialModel } | { status: 'rejected'; reason: string }
);
export interface SpatialBracket extends Archive {
  kind: 'SpatialBracket'; seed: number; vary: string[]; candidates: SpatialCandidate[];
}
export interface SpatialLock extends Archive { kind: 'SpatialLock'; pins: Pins; model: SpatialModel }

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(`Spatial bracket: ${message}`);
}
function object(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
}
function shape(v: unknown, names: string[]): boolean {
  return object(v) && Object.keys(v).length === names.length && names.every(k => Object.hasOwn(v, k));
}
function integer(n: unknown, min: number, max: number, what: string): asserts n is number {
  check(Number.isSafeInteger(n) && Number(n) >= min && Number(n) <= max, `${what} must be an integer in ${min}..${max}`);
}
// Sort object keys but preserve array order: ordering the palette is a design decision.
function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v) => {
    check(v === null || ['boolean', 'string'].includes(typeof v) || Number.isFinite(v) || Array.isArray(v) || object(v), 'expected finite JSON data');
    return object(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v;
  });
}
function digest(data: unknown): string {
  return createHash('sha256').update(canonical(data)).digest('hex');
}
function seal<T extends object>(data: T): T & {digest: string} {
  return { ...data, digest: digest(data) };
}
function open(value: unknown, kind: SpatialBracket['kind'] | SpatialLock['kind']): void {
  check(object(value) && value.kind === kind && value.version === 1 && value.sampler === 'sha256-u32-v1', `expected ${kind} v1`);
  const { digest: stored, ...data } = value;
  check(stored === digest(data), `${kind} digest mismatch`);
}

// Each channel has its own counter stream. No map iteration, sequence length
// or rejection in another channel can change this channel's value.
function sample(draw: Draw, name: string, size: number): number {
  const limit = Math.floor(2 ** 32 / size) * size;
  for (let i = 0; ; i++) {
    const hash = createHash('sha256').update(JSON.stringify(['spatial-v1', draw.seed, draw.index, name, i])).digest();
    const n = hash.readUInt32BE();
    if (n < limit) return n % size;
  }
}

function prepare(recipe: Recipe) {
  check(shape(recipe, ['source', 'context', 'potential', 'invariants']) && typeof recipe.source === 'string' && Array.isArray(recipe.invariants), 'invalid recipe');
  const { source, potential, invariants } = recipe;
  const context = validateContext(recipe.context);
  const base = compileSpatial(source, context, 'model.spatial', invariants);
  const used = new Set<string>();
  for (const v of [...base.dye, ...base.parts.flatMap(p => Object.values(p.args))]) {
    if (typeof v !== 'string' || !v.startsWith('outputs.')) continue;
    const pin = v.slice(8);
    const [part] = pin.split('.');
    const graph = context.graphs[part];
    // Never sample over machine behavior or silently select one runtime state.
    check(graph.nodes.length === 1 && graph.handlers.length === 0 && Object.keys(graph.nodes[0].next).length === 0,
      `requires a static render pin: ${pin}`);
    used.add(pin);
  }
  check(shape(potential, ['version', 'channels']) && potential.version === 1 && object(potential.channels), 'expected a v1 potential');
  const names = Object.keys(potential.channels).sort();
  integer(names.length, 1, 128, 'channel count');
  const owners = new Set<string>();
  const channels = new Map<string, (draw: Draw) => Pins>();
  for (const name of names) {
    check(/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name), `invalid channel name ${name}`);
    const channel = potential.channels[name];
    let keys: string[];
    if (Array.isArray(channel)) {
      integer(channel.length, 1, 4096, `${name} choice count`);
      check(object(channel[0]), `expected pin assignments for ${name}`);
      keys = Object.keys(channel[0]).sort();
      check(keys.length && channel.every(row => shape(row, keys) && keys.every(k => Number.isFinite(row[k]))),
        `${name} choices must assign the same nonempty set of numeric pins`);
      channels.set(name, draw => channel[sample(draw, name, channel.length)]);
    } else {
      check(shape(channel, ['pin', 'min', 'max', 'step']), `invalid range for ${name}`);
      const { pin, min, max, step } = channel;
      check(typeof pin === 'string' && [min, max, step].every(Number.isSafeInteger) && step > 0 && min <= max &&
        Number.isSafeInteger(max - min) && (max - min) % step === 0, `invalid integer range for ${name}`);
      const size = 1 + (max - min) / step;
      integer(size, 1, 2 ** 32, `${name} range size`);
      keys = [pin];
      channels.set(name, draw => ({ [pin]: min + step * sample(draw, name, size) }));
    }
    for (const key of keys) {
      check(used.has(key), `unused or unknown render pin ${key}`);
      check(!owners.has(key), `duplicate channel ownership of ${key}`);
      owners.add(key);
    }
  }
  function resolve(pins: Pins): SpatialModel {
    const local = structuredClone(context);
    for (const [pin, value] of Object.entries(pins)) {
      const [part, field] = pin.split('.');
      local.graphs[part].nodes[0].state = { ...local.graphs[part].nodes[0].state, [field]: value };
    }
    // Reuse Spatial's own units, ranges, render permissions and socket checks.
    const model = compileSpatial(source, local, 'model.spatial', invariants);
    const pattern = local.patterns[model.pattern];
    function resolveValue(v: SpatialValue): number {
      if (typeof v === 'number') return v;
      if (v === 'cloth.cut_mm') return pattern.cut_mm;
      if (v === 'attachment.thickness_mm') return pattern.thickness_mm;
      const [, part, field] = v.split('.');
      const n = local.graphs[part].nodes[0].state[field];
      check(typeof n === 'number' && Number.isFinite(n), `unresolved ${v}`);
      return n;
    }
    model.dye = model.dye.map(resolveValue);
    for (const part of model.parts) for (const key of Object.keys(part.args)) part.args[key] = resolveValue(part.args[key]);
    try { assertSpatialMeshIntact(model); }
    catch (error) {
      if (error instanceof SpatialMeshError) throw new SpatialCompileError('model.spatial', 1, error.message);
      throw error;
    }
    return model;
  }
  function draw(previous: Pins, step: Draw): SpatialCandidate {
    const { seed, index, vary } = step;
    integer(seed, 0, Number.MAX_SAFE_INTEGER, 'seed');
    integer(index, 1, 256, 'candidate index');
    check(Array.isArray(vary) && vary.length && new Set(vary).size === vary.length, 'empty or duplicate variation channels');
    const pins = { ...previous };
    for (const name of vary) {
      const choose = channels.get(name);
      check(choose, `unknown channel ${name}`);
      Object.assign(pins, choose(step));
    }
    check(Object.keys(pins).length === owners.size, 'incomplete root draw');
    try {
      return { index, pins, status: 'accepted', model: resolve(pins) };
    } catch (error) {
      if (!(error instanceof SpatialCompileError)) throw error;
      return { index, pins, status: 'rejected', reason: error.message };
    }
  }
  return { names, draw };
}

type Generator = ReturnType<typeof prepare>;
function accepted(candidate: SpatialCandidate) {
  if (candidate.status === 'rejected') throw new Error(`Rejected candidate ${candidate.index}: ${candidate.reason}`);
  return candidate;
}
function restore(generator: Generator, history: Draw[]) {
  check(Array.isArray(history) && history.length <= 64, 'invalid history');
  let pins: Pins = {};
  let last;
  for (const step of history) {
    check(shape(step, ['seed', 'index', 'vary']), 'invalid draw');
    last = accepted(generator.draw(pins, step));
    pins = last.pins;
  }
  return last;
}
function sheet(generator: Generator, recipe: Recipe, history: Draw[], pins: Pins, vary: string[], { seed, count }: Options): SpatialBracket {
  integer(count, 1, 256, 'count');
  check(history.length < 64, 'branch depth limit reached');
  const candidates = Array.from({length: count}, (_, i) => generator.draw(pins, { seed, index: i + 1, vary }));
  return seal({ kind: 'SpatialBracket' as const, version: 1 as const, sampler: 'sha256-u32-v1' as const,
    recipe, history, seed, vary, candidates });
}

/** Source is a standalone model or the body returned by extractSpatialBlock. */
export function bracketSpatial(source: string, context: SpatialCompileContext, potential: SpatialPotential, options: Options, invariants: SpatialInvariant[] = []): SpatialBracket {
  const recipe: Recipe = JSON.parse(canonical({ source, context, potential, invariants }));
  const generator = prepare(recipe);
  return sheet(generator, recipe, [], {}, generator.names, options);
}

/** Freeze only an accepted draw, with enough information for standalone replay. */
export function freezeSpatial(input: SpatialBracket, index: number): SpatialLock {
  open(input, 'SpatialBracket');
  const { recipe, history, seed, vary, candidates } = structuredClone(input);
  check(Array.isArray(candidates) && candidates.length <= 256, 'invalid candidate list');
  integer(index, 1, candidates.length, 'selection');
  const step = { seed, index, vary };
  const selected = accepted(candidates[index - 1]);
  const lock = seal({ kind: 'SpatialLock' as const, version: 1 as const, sampler: 'sha256-u32-v1' as const,
    recipe, history: [...history, step], pins: selected.pins, model: selected.model });
  replaySpatial(lock);
  return lock;
}

function verifyLock(lock: SpatialLock) {
  open(lock, 'SpatialLock');
  const generator = prepare(lock.recipe);
  const actual = restore(generator, lock.history);
  check(actual && canonical(actual.pins) === canonical(lock.pins) && canonical(actual.model) === canonical(lock.model),
    'stored pins or model diverge from replay');
  return { generator, actual };
}
export function replaySpatial(lock: SpatialLock): SpatialModel {
  return verifyLock(lock).actual.model;
}
export function branchSpatial(lock: SpatialLock, options: Options & { vary: string[] }): SpatialBracket {
  const { generator, actual } = verifyLock(lock);
  check(Array.isArray(options.vary), 'expected variation channels');
  return sheet(generator, structuredClone(lock.recipe), structuredClone(lock.history), actual.pins, [...options.vary].sort(), options);
}
