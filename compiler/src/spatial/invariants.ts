/** Spatial evaluation of SpeckDL invariants that spill into geometry. */
import type { SpatialCompileContext, SpatialModel } from './index.js';
import { SpatialMeshError, assertSpatialMeshIntact } from './mesh.js';

export interface SpatialInvariant {
  name: string;
  expr: string;
}

/** Always-on built-in: the mesh must never be broken. */
export const MESH_INTACT: SpatialInvariant = { name: 'MeshIntact', expr: 'not (mesh.broken)' };

function fail(message: string): never {
  throw new Error(message);
}

export function isSpatialInvariant(expr: string, context: SpatialCompileContext): boolean {
  if (/\bmesh\.[A-Za-z_][A-Za-z0-9_]*\b/.test(expr)) return true;
  if (/\b(cloth\.cut_mm|attachment\.thickness_mm)\b/.test(expr)) return true;
  if (Object.keys(context.spatialPins).some(pin => expr.includes(pin))) return true;
  // A constant expression (literals, not/and/or, comparisons) names no machine
  // state, so it is a Spatial invariant and is evaluated rather than skipped.
  const names = expr.match(/[A-Za-z_][A-Za-z0-9_.]*/g) ?? [];
  return names.every(name => name === 'not' || name === 'and' || name === 'or' || name === 'true' || name === 'false');
}

function tokenize(expr: string): string[] {
  const tokens = expr.match(/not|and|or|true|false|<=|>=|==|!=|<|>|\(|\)|-?\d+(?:\.\d+)?|[A-Za-z_][A-Za-z0-9_.]*/g);
  if (!tokens || tokens.join('') !== expr.replace(/\s+/g, '')) fail(`cannot evaluate invariant expression ${expr}`);
  return tokens;
}

function meshBroken(model: SpatialModel, context: SpatialCompileContext): boolean {
  try {
    assertSpatialMeshIntact(model, context);
    return false;
  } catch (error) {
    if (error instanceof SpatialMeshError && !/too many|unresolved|numeric|construction|transition/.test(error.message)) return true;
    throw error;
  }
}

function pinValue(name: string, model: SpatialModel, context: SpatialCompileContext, pins: Record<string, number>): number | boolean {
  if (name === 'mesh.broken') return meshBroken(model, context);
  if (name === 'cloth.cut_mm') return context.patterns[model.pattern].cut_mm;
  if (name === 'attachment.thickness_mm') return context.patterns[model.pattern].thickness_mm;
  if (name in pins) return pins[name];
  fail(`unknown Spatial invariant name ${name}`);
}

function evaluate(expr: string, model: SpatialModel, context: SpatialCompileContext, pins: Record<string, number>): boolean {
  const tokens = tokenize(expr);
  let i = 0;
  const peek = () => tokens[i];
  const take = () => tokens[i++];
  const parseOr = (): boolean => {
    let value = parseAnd();
    while (peek() === 'or') { take(); value = parseAnd() || value; }
    return value;
  };
  const parseAnd = (): boolean => {
    let value = parseNot();
    while (peek() === 'and') { take(); value = parseNot() && value; }
    return value;
  };
  const parseNot = (): boolean => peek() === 'not' ? (take(), !parseNot()) : parseCmp();
  const parseCmp = (): boolean => {
    const left = parseAtom();
    const op = peek();
    if (op === '>=' || op === '<=' || op === '>' || op === '<' || op === '==' || op === '!=') {
      take();
      const right = parseAtom();
      if (typeof left !== 'number' || typeof right !== 'number') fail(`invariant comparison needs numbers in ${expr}`);
      if (op === '>=') return left >= right;
      if (op === '<=') return left <= right;
      if (op === '>') return left > right;
      if (op === '<') return left < right;
      if (op === '==') return left === right;
      return left !== right;
    }
    if (typeof left !== 'boolean') fail(`invariant ${expr} is not boolean`);
    return left;
  };
  const parseAtom = (): number | boolean => {
    const token = take();
    if (token === '(') {
      const value = parseOr();
      if (take() !== ')') fail(`unbalanced invariant expression ${expr}`);
      return value;
    }
    if (token === 'true') return true;
    if (token === 'false') return false;
    if (token && /^-?\d/.test(token)) return Number(token);
    if (!token) fail(`incomplete invariant expression ${expr}`);
    return pinValue(token, model, context, pins);
  };
  const value = parseOr();
  if (i !== tokens.length) fail(`trailing tokens in invariant ${expr}`);
  return value;
}

function mentionedPins(expr: string, context: SpatialCompileContext): string[] {
  return Object.keys(context.spatialPins).filter(pin => expr.includes(pin)).sort();
}

function pinMaps(expr: string, context: SpatialCompileContext): Record<string, number>[] {
  const pins = mentionedPins(expr, context);
  const options = pins.map(pin => {
    const [part, field] = pin.split('.');
    const graph = context.graphs[part];
    if (!graph?.nodes.length) fail(`no construction states for ${pin}`);
    const values = [...new Set(graph.nodes.map(node => node.state[field]).filter((n): n is number => typeof n === 'number' && Number.isFinite(n)))];
    if (!values.length) fail(`unresolved ${pin}`);
    return values;
  });
  let count = 1;
  for (const values of options) {
    count *= values.length;
    if (count > 256) fail('too many construction states to check Spatial invariants');
  }
  let rows: Record<string, number>[] = [{}];
  pins.forEach((pin, i) => {
    const next: Record<string, number>[] = [];
    for (const row of rows) for (const value of options[i]) next.push({ ...row, [pin]: value });
    rows = next;
  });
  return rows;
}

/** Check spilled Spatial invariants. Geometric failures are never skipped. */
export function checkSpatialInvariants(model: SpatialModel, context: SpatialCompileContext, declared: readonly SpatialInvariant[]): void {
  for (const inv of declared) {
    if (inv.name === MESH_INTACT.name && inv.expr !== MESH_INTACT.expr && inv.expr !== 'not mesh.broken') {
      fail(`invariant ${inv.name} cannot disable the built-in mesh integrity rule`);
    }
  }
  const pending = [MESH_INTACT, ...declared.filter(inv => isSpatialInvariant(inv.expr, context))];
  for (const inv of pending) {
    for (const pins of pinMaps(inv.expr, context)) {
      let holds = false;
      try { holds = evaluate(inv.expr, model, context, pins); }
      catch (error) {
        throw new Error(`invariant ${inv.name} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!holds) throw new Error(`invariant ${inv.name} failed: ${inv.expr}`);
    }
  }
}

export function parseSpatialInvariantHeader(row: string): { kind: 'invariant' | 'never'; name: string; inline?: string } | null {
  const match = /^(invariant|never)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{(.*)$/.exec(row);
  if (!match) {
    if (/^(invariant|never)\b/.test(row)) fail('invariant or never requires Name { expression }');
    return null;
  }
  const rest = match[3].trim();
  if (!rest) return { kind: match[1] as 'invariant' | 'never', name: match[2] };
  if (!rest.endsWith('}')) fail('invariant header must close on the same line or use a block');
  const expr = rest.slice(0, -1).trim();
  if (!expr) fail('invariant expression is empty');
  return { kind: match[1] as 'invariant' | 'never', name: match[2], inline: expr };
}

export function lowerNever(kind: 'invariant' | 'never', expr: string): string {
  return kind === 'never' ? `not (${expr})` : expr;
}
