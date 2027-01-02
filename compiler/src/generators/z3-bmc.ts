// AST-driven bounded model checker.
//
// Parses SpeckDL expressions with the typed expression parser and emits
// SMT-LIB2 for init, parameterized actions, sequential assignments, if-blocks,
// and constant-range forall. A construct this encoder cannot represent is a
// loud failure: the caller marks the obligation UNCHECKED. It is never
// rewritten to `false` and never treated as a proof.

import { parseExpressionComplete } from '../expr/parser.js';
import type { Expr } from '../expr/ast.js';
import type {
  ActionNode, ActionStatement, InitNode, StateVar, TypeExpr,
} from '../parser.js';

export class EncodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EncodeError';
  }
}

export interface BmcInvariant {
  name: string;
  statements: Array<
    | { type: 'require'; expr: string }
    | { type: 'forall'; var: string; domain: string; expr: string }
    | { type: 'forall_complex'; vars: string[]; domains: string[]; expr: string }
  >;
}

export interface BmcInput {
  verifyName: string;
  temporalExpr: string;
  depth: number;
  key: string;
  invariants: BmcInvariant[];
  actions: ActionNode[];
  nextActions: string[];
  stateVars: StateVar[];
  initNode: InitNode | null;
  renameMap?: Map<string, string>;
}

interface Ctx {
  stateVars: Map<string, StateVar>;
  params: Map<string, string>;
  locals: Map<string, string>;
  binders: Map<string, string>;
  step: number | null;
  rename: (name: string) => string;
}

export function z3SortOf(t: TypeExpr | undefined): string {
  if (!t) return 'Int';
  if (t.type === 'primitive') {
    switch (t.name) {
      case 'Nat': case 'Int': return 'Int';
      case 'Real': return 'Real';
      case 'Bool': return 'Bool';
      case 'String': case 'Bytes': return 'String';
      default: return 'Int';
    }
  }
  if (t.type === 'list') return `(Array Int ${z3SortOf(t.elementType)})`;
  if (t.type === 'set') return `(Array ${z3SortOf(t.elementType)} Bool)`;
  if (t.type === 'map') return `(Array ${z3SortOf(t.keyType)} ${z3SortOf(t.valueType)})`;
  if (t.type === 'ident' && t.name) {
    const clean = t.name.startsWith('ident:') ? t.name.substring(6) : t.name;
    if (clean === 'Nat' || clean === 'Integer') return 'Int';
    if (clean === 'Bool') return 'Bool';
    if (clean === 'String' || clean === 'Bytes') return 'String';
    if (clean === 'Real') return 'Real';
    return clean.replace(/[^A-Za-z0-9_]+/g, '_') || 'Int';
  }
  if (t.type === 'record') return 'Int';
  return 'Int';
}

function renameOf(map?: Map<string, string>): (name: string) => string {
  return (name) => map?.get(name) ?? name;
}

function parseExpr(src: string): Expr {
  try {
    return parseExpressionComplete(src);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new EncodeError(`cannot parse expression \`${src}\`: ${msg}`);
  }
}

function smtString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function constArray(keySort: string, valSort: string, fill: string): string {
  return `((as const (Array ${keySort} ${valSort})) ${fill})`;
}

function emptyFor(sort: string): string {
  if (sort.startsWith('(Array ')) {
    const inner = sort.slice('(Array '.length, -1);
    const sp = splitSortPair(inner);
    const fill = sp.val === 'Bool' ? 'false' : sp.val === 'String' ? '""' : '0';
    return constArray(sp.key, sp.val, fill);
  }
  if (sort === 'Bool') return 'false';
  if (sort === 'String') return '""';
  return '0';
}

function splitSortPair(inner: string): { key: string; val: string } {
  if (inner.startsWith('(')) {
    let depth = 0;
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === '(') depth++;
      else if (inner[i] === ')') depth--;
      else if (inner[i] === ' ' && depth === 0) {
        return { key: inner.slice(0, i), val: inner.slice(i + 1) };
      }
    }
  }
  const sp = inner.indexOf(' ');
  if (sp < 0) return { key: 'Int', val: 'Int' };
  return { key: inner.slice(0, sp), val: inner.slice(sp + 1) };
}

function canon(ctx: Ctx, name: string): string {
  const renamed = ctx.rename(name);
  if (ctx.stateVars.has(renamed)) return renamed;
  if (ctx.stateVars.has(name)) return name;
  return renamed;
}

function stateSort(ctx: Ctx, name: string): string {
  const v = ctx.stateVars.get(canon(ctx, name)) ?? ctx.stateVars.get(name);
  if (!v) throw new EncodeError(`unknown state variable ${name}`);
  return z3SortOf(v.typeExpr);
}

function lookup(ctx: Ctx, name: string): string {
  if (ctx.binders.has(name)) return ctx.binders.get(name)!;
  if (ctx.params.has(name)) return ctx.params.get(name)!;
  if (ctx.locals.has(name)) return ctx.locals.get(name)!;
  const post = name.endsWith("'") ? name.slice(0, -1) : null;
  const base = post ?? name;
  const renamed = canon(ctx, base);
  if (ctx.stateVars.has(renamed) || ctx.stateVars.has(base)) {
    if (post) return ctx.step === null ? `${renamed}_post` : `${renamed}_${ctx.step + 1}`;
    return ctx.step === null ? renamed : `${renamed}_${ctx.step}`;
  }
  if (name === 'true' || name === 'false') return name;
  throw new EncodeError(`undeclared identifier ${name}`);
}

function listElemSort(ctx: Ctx, e: Expr): string | null {
  if (e.kind === 'parens') return listElemSort(ctx, e.expr);
  if (e.kind !== 'ident') return null;
  const v = ctx.stateVars.get(canon(ctx, e.name)) ?? ctx.stateVars.get(e.name);
  if (!v || v.typeExpr.type !== 'list') return null;
  return z3SortOf(v.typeExpr.elementType);
}

function encodeListLiteral(args: Expr[], ctx: Ctx, elemSort: string): string {
  let acc = constArray('Int', elemSort, elemSort === 'Bool' ? 'false' : elemSort === 'String' ? '""' : '0');
  args.forEach((el, i) => {
    acc = `(store ${acc} ${i} ${encodeExpr(el, ctx)})`;
  });
  return acc;
}

function encodeExpr(e: Expr, ctx: Ctx): string {
  switch (e.kind) {
    case 'literal':
      if (e.type === 'bool') return e.value;
      if (e.type === 'string') return smtString(e.value);
      if (e.type === 'null') throw new EncodeError('null has no SMT encoding');
      return e.value;
    case 'ident':
      if (e.name === 'emptySet' || e.name === 'emptyMap' || e.name === 'emptyList') {
        throw new EncodeError(`${e.name} needs a collection sort from its assignment target`);
      }
      return lookup(ctx, e.name);
    case 'unary':
      if (e.op === 'not') return `(not ${encodeExpr(e.operand, ctx)})`;
      return `(- ${encodeExpr(e.operand, ctx)})`;
    case 'binary':
      return encodeBinary(e.op, e.left, e.right, ctx);
    case 'parens':
      return encodeExpr(e.expr, ctx);
    case 'index':
      return `(select ${encodeExpr(e.object, ctx)} ${encodeExpr(e.index, ctx)})`;
    case 'call':
      if (e.callee === 'emptySet' || e.callee === 'emptyMap' || e.callee === 'emptyList') {
        throw new EncodeError(`${e.callee} needs a collection sort from its assignment target`);
      }
      if (e.callee === 'implies' && e.args.length === 2) {
        return `(=> ${encodeExpr(e.args[0], ctx)} ${encodeExpr(e.args[1], ctx)})`;
      }
      if (e.callee === 'not' && e.args.length === 1) {
        return `(not ${encodeExpr(e.args[0], ctx)})`;
      }
      if (e.callee === 'Array') {
        const elemSort = e.args.some(a => a.kind === 'literal' && a.type === 'string') ? 'String' : 'Int';
        return encodeListLiteral(e.args, ctx, elemSort);
      }
      throw new EncodeError(`unsupported call ${e.callee}`);
    case 'member': {
      if (e.property === 'length') {
        const elem = listElemSort(ctx, e.object);
        if (!elem) throw new EncodeError('member access .length is not encoded');
        const target = encodeExpr(e.object, ctx);
        return elem === 'Int' ? `(speckl_len_Int ${target})` : `(speckl_len_${elem} ${target})`;
      }
      throw new EncodeError(`member access .${e.property} is not encoded`);
    }
    case 'forall':
      return encodeForall(e.variable, e.domain, e.body, ctx);
    case 'if': {
      const c = encodeExpr(e.condition, ctx);
      const t = encodeExpr(e.thenBranch, ctx);
      const f = e.elseBranch ? encodeExpr(e.elseBranch, ctx) : 'false';
      return `(ite ${c} ${t} ${f})`;
    }
    case 'set':
      throw new EncodeError('set literal needs a collection sort from its assignment target');
    case 'object':
    case 'map':
      throw new EncodeError('map literal needs a collection sort from its assignment target');
    case 'range':
      throw new EncodeError('range is only valid as a forall domain');
    case 'unparsed':
      throw new EncodeError(`unparsed expression: ${e.source}`);
    default:
      throw new EncodeError('unsupported expression');
  }
}

function encodeBinary(op: string, left: Expr, right: Expr, ctx: Ctx): string {
  if (op === 'in') {
    return `(select ${encodeExpr(right, ctx)} ${encodeExpr(left, ctx)})`;
  }
  if (op === 'notin') {
    return `(not (select ${encodeExpr(right, ctx)} ${encodeExpr(left, ctx)}))`;
  }
  if (op === 'union') {
    return encodeUnion(left, right, ctx);
  }
  const l = encodeExpr(left, ctx);
  const r = encodeExpr(right, ctx);
  switch (op) {
    case 'eq': return `(= ${l} ${r})`;
    case 'neq': return `(not (= ${l} ${r}))`;
    case 'lt': return `(< ${l} ${r})`;
    case 'gt': return `(> ${l} ${r})`;
    case 'lte': return `(<= ${l} ${r})`;
    case 'gte': return `(>= ${l} ${r})`;
    case 'add': return `(+ ${l} ${r})`;
    case 'sub': return `(- ${l} ${r})`;
    case 'mul': return `(* ${l} ${r})`;
    case 'div': return `(div ${l} ${r})`;
    case 'mod': return `(mod ${l} ${r})`;
    case 'and': return `(and ${l} ${r})`;
    case 'or': return `(or ${l} ${r})`;
    case 'implies': return `(=> ${l} ${r})`;
    default: throw new EncodeError(`unsupported operator ${op}`);
  }
}

function encodeUnion(left: Expr, right: Expr, ctx: Ctx): string {
  const base = encodeExpr(left, ctx);
  const elems = setElements(right);
  if (!elems) throw new EncodeError('union right-hand side must be a set literal');
  return elems.reduce((acc, el) => `(store ${acc} ${encodeExpr(el, ctx)} true)`, base);
}

function setElements(e: Expr): Expr[] | null {
  if (e.kind === 'set') return e.elements;
  if (e.kind === 'parens') return setElements(e.expr);
  if (e.kind === 'call' && e.callee === 'emptySet') return [];
  if (e.kind === 'ident' && e.name === 'emptySet') return [];
  return null;
}

function constantRange(domain: Expr): { start: number; end: number } | null {
  if (domain.kind === 'parens') return constantRange(domain.expr);
  if (domain.kind !== 'range') return null;
  if (domain.end.kind !== 'literal' || domain.end.type !== 'number') return null;
  const end = Number(domain.end.value);
  if (!Number.isInteger(domain.start) || !Number.isInteger(end) || end < domain.start) return null;
  if (end - domain.start > 64) return null;
  return { start: domain.start, end };
}

function encodeForall(variable: string, domain: Expr, body: Expr, ctx: Ctx): string {
  const range = constantRange(domain);
  if (!range) {
    throw new EncodeError(`forall ${variable} domain is not a constant range of at most 65 values`);
  }
  const parts: string[] = [];
  for (let i = range.start; i <= range.end; i++) {
    const next: Ctx = { ...ctx, binders: new Map(ctx.binders) };
    next.binders.set(variable, String(i));
    parts.push(encodeExpr(body, next));
  }
  if (parts.length === 0) return 'true';
  if (parts.length === 1) return parts[0];
  return `(and ${parts.join(' ')})`;
}

function encodeValue(src: string, sort: string, ctx: Ctx): string {
  const e = parseExpr(src);
  return encodeValueExpr(e, sort, ctx);
}

function encodeValueExpr(e: Expr, sort: string, ctx: Ctx): string {
  if (e.kind === 'parens') return encodeValueExpr(e.expr, sort, ctx);
  if (e.kind === 'ident' && (e.name === 'emptySet' || e.name === 'emptyMap' || e.name === 'emptyList')) {
    return emptyFor(sort);
  }
  if (e.kind === 'call' && (e.callee === 'emptySet' || e.callee === 'emptyMap' || e.callee === 'emptyList')) {
    return emptyFor(sort);
  }
  if (e.kind === 'object' || e.kind === 'map') {
    return encodeMapLiteral(e, sort, ctx);
  }
  if (e.kind === 'set') {
    let acc = emptyFor(sort);
    for (const el of e.elements) {
      acc = `(store ${acc} ${encodeExpr(el, ctx)} true)`;
    }
    return acc;
  }
  if (e.kind === 'call' && e.callee === 'Array' && sort.startsWith('(Array Int ')) {
    const elem = sort.slice('(Array Int '.length, -1);
    return encodeListLiteral(e.args, ctx, elem);
  }
  if (e.kind === 'binary' && e.op === 'union') {
    return encodeUnion(e.left, e.right, ctx);
  }
  return encodeExpr(e, ctx);
}

function encodeMapLiteral(e: Expr, sort: string, ctx: Ctx): string {
  if (!sort.startsWith('(Array ')) {
    throw new EncodeError(`map literal assigned to non-array sort ${sort}`);
  }
  const pair = splitSortPair(sort.slice('(Array '.length, -1));
  const fill = pair.val === 'Bool' ? 'false' : pair.val === 'String' ? '""' : '0';
  let acc = constArray(pair.key, pair.val, fill);
  if (e.kind === 'object') {
    if (e.spread) throw new EncodeError('map spread is not encoded');
    for (const f of e.fields) {
      const key = /^-?\d+$/.test(f.key) ? f.key : smtString(f.key);
      acc = `(store ${acc} ${key} ${encodeValueExpr(f.value, pair.val, ctx)})`;
    }
    return acc;
  }
  if (e.kind === 'map') {
    for (const entry of e.entries) {
      acc = `(store ${acc} ${encodeExpr(entry.key, ctx)} ${encodeValueExpr(entry.value, pair.val, ctx)})`;
    }
    return acc;
  }
  throw new EncodeError('expected a map literal');
}

function encodeGuard(src: string, ctx: Ctx): string {
  return encodeExpr(parseExpr(src), ctx);
}

function parseTarget(target: string): { name: string; index: string | null } {
  const m = target.match(/^([A-Za-z_]\w*)(?:\[(.+)\])?$/);
  if (!m) throw new EncodeError(`unsupported assignment target ${target}`);
  return { name: m[1], index: m[2] ?? null };
}

function currentOf(ctx: Ctx, name: string): string {
  if (ctx.locals.has(name)) return ctx.locals.get(name)!;
  const renamed = canon(ctx, name);
  return ctx.step === null ? renamed : `${renamed}_${ctx.step}`;
}

function applyAssign(target: string, expr: string, ctx: Ctx): void {
  const parsed = parseTarget(target);
  const name = canon(ctx, parsed.name);
  const index = parsed.index;
  const sort = stateSort(ctx, name);
  if (index === null) {
    ctx.locals.set(name, encodeValue(expr, sort, ctx));
    return;
  }
  const pair = sort.startsWith('(Array ')
    ? splitSortPair(sort.slice('(Array '.length, -1))
    : null;
  if (!pair) throw new EncodeError(`indexed assignment to non-collection ${name}`);
  const idx = encodeExpr(parseExpr(index), ctx);
  const val = encodeValue(expr, pair.val, ctx);
  ctx.locals.set(name, `(store ${currentOf(ctx, name)} ${idx} ${val})`);
}

interface IfParts {
  cond: string;
  thenRaw: string;
  elseRaw: string | null;
}

function parseIfBlock(raw: string): IfParts {
  const text = raw.trim();
  if (!text.startsWith('if ')) throw new EncodeError(`unsupported block: ${text.slice(0, 80)}`);
  const open = text.indexOf('{');
  if (open < 0) throw new EncodeError(`if-block missing '{': ${text.slice(0, 80)}`);
  const cond = text.slice(3, open).trim();
  let depth = 0;
  let close = -1;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0) { close = i; break; }
    }
  }
  if (close < 0) throw new EncodeError(`if-block missing '}': ${text.slice(0, 80)}`);
  const thenRaw = text.slice(open + 1, close).trim();
  const rest = text.slice(close + 1).trim();
  let elseRaw: string | null = null;
  if (rest.startsWith('else')) {
    const elseOpen = rest.indexOf('{');
    const elseClose = rest.lastIndexOf('}');
    if (elseOpen < 0 || elseClose < elseOpen) {
      throw new EncodeError(`else-block is malformed: ${rest.slice(0, 80)}`);
    }
    elseRaw = rest.slice(elseOpen + 1, elseClose).trim();
  } else if (rest.length > 0) {
    throw new EncodeError(`trailing text after if-block: ${rest.slice(0, 80)}`);
  }
  return { cond, thenRaw, elseRaw };
}

function applyRawAssigns(raw: string, ctx: Ctx): void {
  if (!raw) return;
  const lines = raw.split(/\n|;/).map(s => s.trim()).filter(Boolean);
  for (const line of lines) {
    const m = line.match(/^([A-Za-z_]\w*(?:\[[^\]]+\])?)\s*:=\s*(.+)$/);
    if (!m) throw new EncodeError(`if-block statement is not an assignment: ${line}`);
    applyAssign(m[1], m[2], ctx);
  }
}

function cloneLocals(ctx: Ctx): Map<string, string> {
  return new Map(ctx.locals);
}

function applyIf(raw: string, ctx: Ctx): void {
  const parts = parseIfBlock(raw);
  const cond = encodeGuard(parts.cond, ctx);
  const before = cloneLocals(ctx);
  const thenCtx: Ctx = { ...ctx, locals: cloneLocals(ctx) };
  applyRawAssigns(parts.thenRaw, thenCtx);
  const elseCtx: Ctx = { ...ctx, locals: cloneLocals(ctx) };
  if (parts.elseRaw) applyRawAssigns(parts.elseRaw, elseCtx);
  const names = new Set([...thenCtx.locals.keys(), ...elseCtx.locals.keys(), ...before.keys()]);
  for (const name of names) {
    const t = thenCtx.locals.get(name) ?? before.get(name) ?? `${ctx.rename(name)}_${ctx.step}`;
    const f = elseCtx.locals.get(name) ?? before.get(name) ?? `${ctx.rename(name)}_${ctx.step}`;
    ctx.locals.set(name, t === f ? t : `(ite ${cond} ${t} ${f})`);
  }
}

function applyStatements(statements: ActionStatement[], ctx: Ctx, guards: string[]): void {
  for (const s of statements) {
    if (s.type === 'require' || s.type === 'precondition') {
      guards.push(encodeGuard(s.expr, ctx));
    } else if (s.type === 'assign') {
      applyAssign(s.target, s.expr, ctx);
    } else if (s.type === 'ifblock') {
      applyIf(s.raw, ctx);
    } else if (s.type === 'let') {
      ctx.locals.set(s.name, encodeValue(s.expr, 'Int', ctx));
    } else if (s.type === 'emit' || s.type === 'return' || s.type === 'cost' || s.type === 'priority' || s.type === 'postcondition') {
      continue;
    } else {
      throw new EncodeError(`unsupported statement ${(s as { type: string }).type}`);
    }
  }
}

function paramSort(t: TypeExpr): string {
  return z3SortOf(t);
}

function encodeAction(
  action: ActionNode,
  stateVars: StateVar[],
  step: number,
  rename: (name: string) => string,
): string {
  const ctx: Ctx = {
    stateVars: new Map(stateVars.map(v => [v.name, v])),
    params: new Map(),
    locals: new Map(),
    binders: new Map(),
    step,
    rename,
  };
  const binders: string[] = [];
  const natBounds: string[] = [];
  for (const p of action.params) {
    const id = `${p.name}_${step}`;
    ctx.params.set(p.name, id);
    binders.push(`(${id} ${paramSort(p.type)})`);
    if (p.type.type === 'primitive' && p.type.name === 'Nat') {
      natBounds.push(`(>= ${id} 0)`);
    }
  }
  const guards: string[] = [...natBounds];
  applyStatements(action.statements, ctx, guards);
  const posts: string[] = [];
  for (const v of stateVars) {
    const next = ctx.locals.get(v.name) ?? `${rename(v.name)}_${step}`;
    posts.push(`(= ${rename(v.name)}_${step + 1} ${next})`);
  }
  const body = `(and ; Action: ${action.name}\n      ${[...guards, ...posts].join('\n      ')}\n    )`;
  if (binders.length === 0) return body;
  return `(exists (${binders.join(' ')}) ${body})`;
}

export function encodeInvariantBare(
  inv: BmcInvariant,
  stateVars: StateVar[],
  renameMap?: Map<string, string>,
): string {
  return encodeInvariantAt(inv, stateVars, null, renameMap);
}

export function encodeInvariantInstance(
  inv: BmcInvariant,
  stateVars: StateVar[],
  step: number,
  renameMap?: Map<string, string>,
): string {
  return encodeInvariantAt(inv, stateVars, step, renameMap);
}

function encodeInvariantAt(
  inv: BmcInvariant,
  stateVars: StateVar[],
  step: number | null,
  renameMap?: Map<string, string>,
): string {
  const ctx: Ctx = {
    stateVars: new Map(stateVars.map(v => [v.name, v])),
    params: new Map(),
    locals: new Map(),
    binders: new Map(),
    step,
    rename: renameOf(renameMap),
  };
  const parts: string[] = [];
  for (const stmt of inv.statements) {
    if (stmt.type === 'require') {
      if (stmt.expr.startsWith('; WARNING:')) continue;
      parts.push(encodeGuard(stmt.expr, ctx));
    } else if (stmt.type === 'forall') {
      const src = `forall ${stmt.var} in ${stmt.domain}: ${stmt.expr}`;
      parts.push(encodeGuard(src, ctx));
    } else {
      throw new EncodeError(`invariant ${inv.name} uses a multi-binder forall`);
    }
  }
  if (parts.length === 0) return 'true';
  if (parts.length === 1) return parts[0];
  return `(and ${parts.join(' ')})`;
}

function encodeInit(
  initNode: InitNode | null,
  stateVars: StateVar[],
  rename: (name: string) => string,
): string[] {
  const ctx: Ctx = {
    stateVars: new Map(stateVars.map(v => [v.name, v])),
    params: new Map(),
    locals: new Map(),
    binders: new Map(),
    step: 0,
    rename,
  };
  const lines: string[] = [];
  const assigned = new Set<string>();
  for (const a of initNode?.assignments ?? []) {
    const renamed = rename(a.name);
    const v = stateVars.find(s => s.name === renamed || s.name === a.name);
    if (!v) {
      // `let q := ...` in init binds a name used by later assignments.
      ctx.locals.set(a.name, encodeValue(a.expr, 'Int', ctx));
      continue;
    }
    const sort = z3SortOf(v.typeExpr);
    lines.push(`(= ${v.name}_0 ${encodeValue(a.expr, sort, ctx)})`);
    assigned.add(v.name);
  }
  for (const v of stateVars) {
    if (assigned.has(v.name)) {
      if (v.typeExpr.type === 'primitive' && v.typeExpr.name === 'Nat') {
        lines.push(`(>= ${rename(v.name)}_0 0)`);
      }
      continue;
    }
    if (v.defaultInit) {
      lines.push(`(= ${rename(v.name)}_0 ${encodeValue(v.defaultInit, z3SortOf(v.typeExpr), ctx)})`);
    } else if (v.typeExpr.type === 'primitive' && (v.typeExpr.name === 'Nat' || v.typeExpr.name === 'Int')) {
      lines.push(`(>= ${rename(v.name)}_0 0)`);
    }
  }
  return lines;
}

function unchecked(lines: string[], input: BmcInput, reason: string): void {
  lines.push(`; Verification: ${input.temporalExpr}`);
  lines.push(`; BMC depth: ${input.depth}`);
  lines.push(`; speckl-unchecked: ${input.key}: ${reason}`);
  lines.push('(assert true)');
  lines.push(`(echo "Checking: ${input.temporalExpr}")`);
  lines.push(`; speckl-obligation: ${input.key}`);
  lines.push(`; speckl-expect: sat (degraded: ${reason})`);
  lines.push('(check-sat)');
}

/** Emit one verify block. On encode failure the obligation is UNCHECKED. */
export function emitEncodedBMC(lines: string[], input: BmcInput): void {
  const rename = renameOf(input.renameMap);
  const out: string[] = [];
  try {
    const isAlways = /^always\(/i.test(input.temporalExpr);
    const isEventually = /^eventually\(/i.test(input.temporalExpr);
    const inv = input.invariants.find(i => i.name === input.verifyName);
    if ((isAlways || isEventually) && !inv) {
      throw new EncodeError(`invariant "${input.verifyName}" not found in spec`);
    }
    if (!isAlways && !isEventually) {
      throw new EncodeError(`temporal expression not lowered: ${input.temporalExpr}`);
    }

    out.push(`; Verification: ${input.temporalExpr}`);
    out.push(`; BMC depth: ${input.depth}`);
    out.push('');
    out.push(`; Declare state copies for ${input.depth} steps`);
    for (const v of input.stateVars) {
      const sort = z3SortOf(v.typeExpr);
      for (let i = 0; i <= input.depth; i++) {
        out.push(`(declare-const ${rename(v.name)}_${i} ${sort})`);
      }
    }

    out.push('');
    out.push('; Initial state constraints');
    out.push('(assert');
    out.push('  (and');
    for (const c of encodeInit(input.initNode, input.stateVars, rename)) {
      out.push(`    ${c}`);
    }
    out.push('  )');
    out.push(')');

    const valid = input.nextActions.filter(n => input.actions.some(a => a.name === n));
    if (valid.length === 0) {
      throw new EncodeError('next relation names no actions to unroll');
    }
    out.push('');
    out.push('; Transition constraints');
    for (let i = 0; i < input.depth; i++) {
      out.push(`(assert ; Step ${i} → ${i + 1}`);
      out.push('  (or');
      for (const name of valid) {
        const action = input.actions.find(a => a.name === name)!;
        out.push(`    ${encodeAction(action, input.stateVars, i, rename)}`);
      }
      out.push('    ; Stuttering');
      out.push('    (and');
      for (const v of input.stateVars) {
        out.push(`      (= ${rename(v.name)}_${i + 1} ${rename(v.name)}_${i})`);
      }
      out.push('    )');
      out.push('  )');
      out.push(')');
    }

    out.push('');
    out.push('; Property assertion: not(invariant at some step)');
    for (let i = 0; i <= input.depth; i++) {
      const body = encodeInvariantInstance(inv!, input.stateVars, i, input.renameMap);
      out.push(`(define-fun ${inv!.name}_${i} () Bool`);
      out.push(`  ${body}`);
      out.push(')');
    }

    if (isAlways) {
      out.push('(assert');
      out.push('  (or');
      for (let i = 0; i <= input.depth; i++) {
        out.push(`    (not ${inv!.name}_${i})`);
      }
      out.push('  )');
      out.push(')');
      out.push('');
      out.push(`(echo "Checking: Always(${inv!.name}) for ${input.depth} steps")`);
      out.push(`; speckl-obligation: ${input.key}`);
      out.push('; speckl-expect: unsat');
      out.push('(check-sat)');
    } else {
      out.push('(assert');
      out.push('  (and');
      for (let i = 0; i <= input.depth; i++) {
        out.push(`    (not ${inv!.name}_${i})`);
      }
      out.push('  )');
      out.push(')');
      out.push(`(echo "Checking: Eventually(${inv!.name})")`);
      out.push(`; speckl-obligation: ${input.key}`);
      out.push('; speckl-expect: unsat');
      out.push('(check-sat)');
    }
    lines.push(...out);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    unchecked(lines, input, reason);
  }
}
