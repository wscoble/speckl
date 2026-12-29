/** Read-only compiler for Spatial v1 companion text models. */
import { checkSpatialInvariants, lowerNever, parseSpatialInvariantHeader, type SpatialInvariant } from './invariants.js';
export type SpatialPinType = 'mm' | 'count' | 'pct' | 'rgb';
export interface SpatialArticle { pattern: string; init: readonly string[] }
export interface SpatialPattern { model: string; cut_mm: number; thickness_mm: number }
export interface SpatialContract { render: Readonly<Record<string, readonly string[]>>; construction: readonly string[] }
export interface SpatialGraphNode { state: Readonly<Record<string, unknown>>; next: Readonly<Record<string, { to: number }>> }
export interface SpatialGraph { handlers: readonly string[]; nodes: readonly SpatialGraphNode[] }
export interface SpatialCompileContext {
  patterns: Readonly<Record<string, SpatialPattern>>;
  contracts: Readonly<Record<string, SpatialContract>>;
  graphs: Readonly<Record<string, SpatialGraph>>;
  cast: readonly SpatialArticle[];
  spatialPins: Readonly<Record<string, SpatialPinType>>;
}
export type SpatialValue = number | string;
export interface SpatialPart { id: string; kind: string; args: Record<string, SpatialValue>; parent?: string; creases?: number[][] }
export interface SpatialModel { version: 1; name: string; pattern: string; dye: SpatialValue[]; parts: SpatialPart[] }
export class SpatialCompileError extends Error {
  constructor(readonly file: string, readonly line: number, message: string) {
    super(`${file}:${line}: ${message}`); this.name = 'SpatialCompileError';
  }
}

export function validateContext(value: unknown): SpatialCompileContext {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Spatial context must be a JSON object');
  const context = value as Partial<SpatialCompileContext>;
  for (const key of ['patterns', 'contracts', 'graphs', 'spatialPins'] as const) {
    if (!context[key] || typeof context[key] !== 'object' || Array.isArray(context[key])) throw new Error(`Spatial context requires object field ${key}`);
  }
  if (!Array.isArray(context.cast)) throw new Error('Spatial context requires array field cast');
  return context as SpatialCompileContext;
}

const kernels = {
  OvalBand: { cut: 'mm', gauge: 'mm', height: 'mm', aspect: 'ratio', front: 'signed', wave: 'signed' },
  GatheredShell: { on: 'OvalBand.upper', lift: 'mm', fullness: 'mm', panels: 'count', lean: 'signed', offsetX: 'signed', offsetY: 'signed' },
  CurvedPeak: { on: 'OvalBand.front', reach: 'mm', camber: 'mm', wear: 'pct', sweep: 'arc', flare: 'mm', drop: 'mm', curl: 'mm' },
  EdgeTape: { on: 'CurvedPeak.outer' },
  Stud: { on: 'OvalBand.side', diameter: 'mm', angle: 'angle', level: 'fraction' },
} as const;
type ValueKind = 'mm' | 'signed' | 'ratio' | 'count' | 'pct' | 'angle' | 'arc' | 'fraction' | 'reach' | 'rgb';
const rules: Record<ValueKind, { suffix: string; min: number; max: number; integer?: boolean }> = {
  mm: { suffix: 'mm', min: 0.1, max: 2000 }, signed: { suffix: 'mm', min: -500, max: 500 }, ratio: { suffix: '', min: 0.5, max: 2 },
  count: { suffix: '', min: 1, max: 64, integer: true }, pct: { suffix: '%', min: 0, max: 100 }, angle: { suffix: 'rad', min: -Math.PI, max: Math.PI },
  arc: { suffix: 'rad', min: 0.01, max: Math.PI / 2 }, fraction: { suffix: '', min: 0, max: 1 }, reach: { suffix: '', min: 0.01, max: 1 }, rgb: { suffix: '', min: 0, max: 255, integer: true },
};
const identifier = /^[A-Za-z][A-Za-z0-9_]*(?::[LR])?$/;
const own = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

export function compileSpatial(text: string, context: SpatialCompileContext, file = 'model.spatial', inherited: readonly SpatialInvariant[] = []): SpatialModel {
  let line = 0, model: { version: 1; name: string; pattern: string; dye?: SpatialValue[] } | undefined;
  let contract: SpatialContract | undefined, closed = false;
  let invKind: 'invariant' | 'never' | undefined, invName = '', invExpr = '';
  const declared: SpatialInvariant[] = [...inherited];
  const parts = new Map<string, SpatialPart>();
  const fail = (message: string): never => { throw new SpatialCompileError(file, line, message); };
  const require: (condition: unknown, message: string) => asserts condition = (condition, message) => { if (!condition) fail(message); };
  const value = (raw: string, kind: ValueKind): SpatialValue => {
    const rule = rules[kind];
    const literal = /^(-?\d+(?:\.\d+)?)(mm|rad|%)?$/.exec(raw);
    if (literal) {
      const n = Number(literal[1]);
      require((literal[2] ?? '') === rule.suffix && Number.isFinite(n) && n >= rule.min && n <= rule.max && (!rule.integer || Number.isInteger(n)), `expected ${kind}, got ${raw}`);
      return n;
    }
    const pieces = raw.split('.');
    require(pieces.length === 2 && pieces.every(x => identifier.test(x)), `invalid source ${raw}`);
    if (raw === 'cloth.cut_mm' || raw === 'attachment.thickness_mm') {
      const pattern = context.patterns[model!.pattern];
      const source = raw === 'cloth.cut_mm' ? pattern.cut_mm : pattern.thickness_mm;
      require(kind === 'mm' && Number.isFinite(source) && source >= rules.mm.min && source <= rules.mm.max, `bad measurement ${raw}`);
      return raw;
    }
    const [part, pin] = pieces;
    require(!!contract && own(contract.render, part) && contract.render[part].includes(pin), `not a render pin: ${raw}`);
    require(own(context.spatialPins, raw) && context.spatialPins[raw] === kind, `expected ${kind} from ${raw}`);
    const graph = context.graphs[part];
    const articles = context.cast.filter(a => a.pattern === model!.pattern);
    require(!!graph && graph.nodes.length > 0 && articles.length > 0, `no construction states for ${raw}`);
    const reached = new Set<number>();
    for (const article of articles) {
      let index = 0;
      for (const action of article.init) if (graph.handlers.includes(action)) {
        const edge = graph.nodes[index]?.next[ action ];
        require(!!edge && !!graph.nodes[edge.to], `invalid construction ${action}`);
        index = edge.to;
      }
      reached.add(index);
    }
    for (const index of reached) {
      const node = graph.nodes[index];
      const n = node?.state[pin];
      require(typeof n === 'number' && Number.isFinite(n) && n >= rule.min && n <= rule.max && (!rule.integer || Number.isInteger(n)), `out of range ${raw}`);
      for (const [action, edge] of Object.entries(node.next)) if (!contract!.construction.includes(action)) {
        require(!!graph.nodes[edge.to], `invalid transition ${action}`);
        reached.add(edge.to);
      }
    }
    return `outputs.${raw}`;
  };
  for (const source of text.split('\n')) {
    line++;
    const row = source.split('//', 1)[0].trim();
    if (!row) continue;
    require(!closed, 'trailing statement');
    if (!model) {
      const header = /^model ([A-Za-z][A-Za-z0-9_]*) for ([a-z][a-z0-9-]*) \{$/.exec(row);
      require(!!header && own(context.patterns, header[2]), 'bad model header or unknown pattern');
      const pattern = context.patterns[header[2]];
      contract = context.contracts[pattern.model];
      require(!!contract, `missing contract for ${pattern.model}`);
      model = { version: 1, name: header[1], pattern: header[2] };
      continue;
    }
    if (invKind) {
      if (row === '}') {
        require(!!invExpr, 'invariant expression is empty');
        declared.push({ name: invName, expr: lowerNever(invKind, invExpr) });
        invKind = undefined; invExpr = '';
        continue;
      }
      require(!invExpr, 'invariant expression must be one line');
      invExpr = row;
      continue;
    }
    if (row === '}') { closed = true; continue; }
    let header: ReturnType<typeof parseSpatialInvariantHeader> = null;
    try { header = parseSpatialInvariantHeader(row); }
    catch (error) { fail(error instanceof Error ? error.message : String(error)); }
    if (header) {
      require(!declared.some(inv => inv.name === header!.name), `duplicate invariant ${header.name}`);
      if (header.inline) declared.push({ name: header.name, expr: lowerNever(header.kind, header.inline) });
      else { invKind = header.kind; invName = header.name; invExpr = ''; }
      continue;
    }
    const [tag, kind, ...args] = row.split(/\s+/);
    if (tag === 'dye') {
      require(!model.dye && args.length === 2, 'expected one RGB triple');
      model.dye = [kind, ...args].map(x => value(x, 'rgb'));
      continue;
    }
    if (tag === 'crease') {
      const shell = parts.get(kind);
      require(!!shell && shell.kind === 'GatheredShell' && args.length === 6 && (shell.creases?.length ?? 0) < 64, 'invalid crease');
      const kinds: ValueKind[] = ['angle', 'fraction', 'angle', 'arc', 'reach', 'mm'];
      const values = args.map((x, i) => value(x, kinds[i]));
      require(values.every(v => typeof v === 'number'), 'crease requires constants');
      shell.creases!.push(values as number[]);
      continue;
    }
    const id = tag.endsWith(':') ? tag.slice(0, -1) : '';
    require(!!id && identifier.test(id) && !parts.has(id) && parts.size < 128, `invalid or duplicate part ${tag}`);
    require(own(kernels, kind), `unknown kernel ${kind}`);
    const schema = kernels[kind as keyof typeof kernels] as Record<string, string>;
    const part: SpatialPart = { id, kind, args: {} };
    if (kind === 'GatheredShell') part.creases = [];
    const seen = new Set<string>();
    for (const arg of args) {
      const eq = arg.indexOf('=');
      const key = arg.slice(0, eq), raw = arg.slice(eq + 1);
      require(eq > 0 && !!raw && own(schema, key) && !seen.has(key), `invalid argument ${arg}`);
      seen.add(key);
      if (key === 'on') {
        const [parent, socket, ...tail] = raw.split('.');
        const target = parts.get(parent);
        require(!tail.length && !!target && `${target.kind}.${socket}` === schema.on, `invalid or forward socket ${raw}`);
        part.parent = parent;
      } else part.args[key] = value(raw, schema[key] as ValueKind);
    }
    require(seen.size === Object.keys(schema).length, `missing arguments for ${id}`);
    parts.set(id, part);
  }
  require(!invKind, 'unclosed invariant block');
  require(!!model && closed && !!model.dye && parts.size > 0, 'incomplete model');
  const compiled = { version: 1 as const, name: model.name, pattern: model.pattern, dye: model.dye, parts: [...parts.values()] };
  // SpeckDL invariants spill into Spatial. The mesh must never be broken.
  try { checkSpatialInvariants(compiled, context, declared); }
  catch (error) { fail(error instanceof Error ? error.message : String(error)); }
  return compiled;
}
