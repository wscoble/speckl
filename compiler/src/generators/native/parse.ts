// Native expression and statement parsing.
//
// IR now carries map_lit and set_lit, and structured if statements.
// parseFailed placeholders still recover from source when present.
// parseFailed without a recoverable source is an error.

import { parseExpressionComplete } from '../../expr/index.js';
import type { Expr } from '../../expr/ast.js';
import type { IRExpr } from '../../ir/types.js';
import { nativeFail } from './error.js';
import type { NativeExpr, NativeStmt } from './types.js';

export function parseNativeExpr(spec: string, src: string): NativeExpr {
  const text = src.trim();
  if (!text) nativeFail(spec, 'empty expression');
  const forall = splitForall(text);
  if (forall) {
    return {
      k: 'forall',
      name: forall.name,
      domain: parseNativeExpr(spec, forall.domain),
      body: parseNativeExpr(spec, forall.body),
    };
  }
  const subset = splitSubset(text);
  if (subset) {
    return {
      k: 'binop',
      op: 'subsetOf',
      left: parseNativeExpr(spec, subset.left),
      right: parseNativeExpr(spec, subset.right),
    };
  }
  const brace = parseBraceLiteral(spec, text);
  if (brace) return brace;
  let parsed: Expr;
  try {
    parsed = parseExpressionComplete(text);
  } catch (e) {
    nativeFail(spec, `cannot parse expression ${JSON.stringify(text)}: ${(e as Error).message}`);
  }
  return exprToNative(spec, parsed);
}

export function irExprToNative(spec: string, e: IRExpr | undefined, hint?: string): NativeExpr {
  if (!e) nativeFail(spec, `missing expression${hint ? ` (${hint})` : ''}`);
  if (e.kind === 'bool_lit' && e.parseFailed) {
    if (e.source) return parseNativeExpr(spec, e.source);
    nativeFail(spec, `untranslated expression${hint ? ` (${hint})` : ''}`);
  }
  switch (e.kind) {
    case 'bool_lit': return { k: 'bool', v: e.value };
    case 'int_lit': return { k: 'int', v: e.value };
    case 'float_lit': nativeFail(spec, `floating-point literal ${e.value} is not supported`);
    case 'string_lit': return { k: 'str', v: e.value };
    case 'ident':
      if (e.name === 'null' || e.name === 'None') return { k: 'null' };
      if (e.name === 'emptyMap' || e.name === 'emptySet' || e.name === 'emptyList') {
        return { k: 'call', fn: e.name, args: [] };
      }
      if (e.name === 'true') return { k: 'bool', v: true };
      if (e.name === 'false') return { k: 'bool', v: false };
      return { k: 'ident', name: e.name === 'this' ? 'this' : e.name };
    case 'field':
      if (e.target.kind === 'ident' && e.target.name === 'this') return { k: 'ident', name: e.field };
      return { k: 'field', target: irExprToNative(spec, e.target), field: e.field };
    case 'index':
      return { k: 'index', target: irExprToNative(spec, e.target), index: irExprToNative(spec, e.index) };
    case 'unop':
      return { k: 'unop', op: e.op === '-' ? '-' : '!', expr: irExprToNative(spec, e.operand) };
    case 'binop':
      return { k: 'binop', op: e.op, left: irExprToNative(spec, e.left), right: irExprToNative(spec, e.right) };
    case 'call':
      if (e.fn === 'implies' && e.args.length === 2) {
        return { k: 'binop', op: 'implies', left: irExprToNative(spec, e.args[0]), right: irExprToNative(spec, e.args[1]) };
      }
      return { k: 'call', fn: e.fn, args: e.args.map(a => irExprToNative(spec, a)) };
    case 'map_lit':
      return { k: 'map', entries: e.entries.map(en => ({ key: irExprToNative(spec, en.key), val: irExprToNative(spec, en.value) })) };
    case 'set_lit':
      return { k: 'set', elems: e.elements.map(el => irExprToNative(spec, el)) };
    default:
      nativeFail(spec, `unsupported IR expression kind ${(e as IRExpr).kind}`);
  }
}

function exprToNative(spec: string, e: Expr): NativeExpr {
  switch (e.kind) {
    case 'literal':
      if (e.type === 'bool') return { k: 'bool', v: e.value === 'true' };
      if (e.type === 'string') return { k: 'str', v: e.value };
      if (e.type === 'null') return { k: 'null' };
      if (e.type === 'number') {
        const n = Number(e.value);
        if (!Number.isInteger(n)) nativeFail(spec, `floating-point literal ${e.value} is not supported`);
        return { k: 'int', v: n };
      }
      nativeFail(spec, `unsupported literal ${e.value}`);
    case 'ident':
      if (e.name === 'true') return { k: 'bool', v: true };
      if (e.name === 'false') return { k: 'bool', v: false };
      if (e.name === 'null' || e.name === 'None') return { k: 'null' };
      return { k: 'ident', name: e.name };
    case 'unary':
      return { k: 'unop', op: e.op === 'neg' ? '-' : '!', expr: exprToNative(spec, e.operand) };
    case 'binary':
      return { k: 'binop', op: e.op, left: exprToNative(spec, e.left), right: exprToNative(spec, e.right) };
    case 'call':
      if (e.callee === 'implies' && e.args.length === 2) {
        return { k: 'binop', op: 'implies', left: exprToNative(spec, e.args[0]), right: exprToNative(spec, e.args[1]) };
      }
      return { k: 'call', fn: e.callee, args: e.args.map(a => exprToNative(spec, a)) };
    case 'member':
      if (e.object.kind === 'ident' && e.object.name === 'this') return { k: 'ident', name: e.property };
      return { k: 'field', target: exprToNative(spec, e.object), field: e.property };
    case 'index':
      return { k: 'index', target: exprToNative(spec, e.object), index: exprToNative(spec, e.index) };
    case 'parens':
      return exprToNative(spec, e.expr);
    case 'set':
      return { k: 'set', elems: e.elements.map(x => exprToNative(spec, x)) };
    case 'map':
      return { k: 'map', entries: e.entries.map(en => ({ key: exprToNative(spec, en.key), val: exprToNative(spec, en.value) })) };
    case 'object':
      if (e.spread) nativeFail(spec, 'record spread is not supported');
      // `{0: 0}` is parsed as an object with key "0". Treat numeric keys as a map.
      if (e.fields.length > 0 && e.fields.every(f => /^-?\d+$/.test(f.key))) {
        return {
          k: 'map',
          entries: e.fields.map(f => ({ key: { k: 'int', v: Number(f.key) }, val: exprToNative(spec, f.value) })),
        };
      }
      return { k: 'record', fields: e.fields.map(f => ({ name: f.key, val: exprToNative(spec, f.value) })) };
    case 'if':
      return {
        k: 'if',
        cond: exprToNative(spec, e.condition),
        then: exprToNative(spec, e.thenBranch),
        else: e.elseBranch ? exprToNative(spec, e.elseBranch) : null,
      };
    case 'forall':
      return {
        k: 'forall',
        name: e.variable,
        domain: exprToNative(spec, e.domain),
        body: exprToNative(spec, e.body),
      };
    case 'range': {
      const end = e.end.kind === 'literal' && e.end.type === 'number'
        ? { k: 'int' as const, v: Number(e.end.value) }
        : exprToNative(spec, e.end);
      return { k: 'call', fn: 'range', args: [{ k: 'int', v: e.start }, end] };
    }
    case 'unparsed':
      nativeFail(spec, `unparsed expression: ${e.source}`);
    default:
      nativeFail(spec, `unsupported expression kind ${(e as Expr).kind}`);
  }
}

/** Map literals the shared parser rejects: `{0: 0, 1: 0}` and `{"rm1": "working"}`. */
function parseBraceLiteral(spec: string, text: string): NativeExpr | null {
  if (!text.startsWith('{') || !text.endsWith('}')) return null;
  const inner = text.slice(1, -1).trim();
  if (!inner || !inner.includes(':')) return null;
  const parts = splitTopComma(inner);
  if (parts.length === 0) return null;
  const entries: { key: NativeExpr; val: NativeExpr }[] = [];
  const fields: { name: string; val: NativeExpr }[] = [];
  let sawMapKey = false;
  let sawField = false;
  for (const part of parts) {
    const colon = findTopColon(part);
    if (colon < 0) return null;
    const key = part.slice(0, colon).trim();
    const val = part.slice(colon + 1).trim();
    if (/^-?\d+$/.test(key) || (key.startsWith('"') && key.endsWith('"'))) {
      sawMapKey = true;
      entries.push({ key: parseNativeExpr(spec, key), val: parseNativeExpr(spec, val) });
    } else if (/^[A-Za-z_]\w*$/.test(key)) {
      sawField = true;
      fields.push({ name: key, val: parseNativeExpr(spec, val) });
    } else {
      return null;
    }
  }
  if (sawMapKey && sawField) nativeFail(spec, `mixed map/record literal ${JSON.stringify(text)}`);
  if (sawMapKey) return { k: 'map', entries };
  if (sawField && parts.length > 1) return { k: 'record', fields };
  return null;
}

function splitTopComma(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let q = false;
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"') q = !q;
    if (!q) {
      if (c === '{' || c === '[' || c === '(') depth++;
      if (c === '}' || c === ']' || c === ')') depth--;
      if (c === ',' && depth === 0) {
        if (cur.trim()) parts.push(cur.trim());
        cur = '';
        continue;
      }
    }
    cur += c;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function splitForall(text: string): { name: string; domain: string; body: string } | null {
  const m = text.match(/^forall\s+(\w+)\s+in\s+([\s\S]+)$/);
  if (!m) return null;
  const rest = m[2];
  const colon = findTopColon(rest);
  if (colon < 0) return null;
  return { name: m[1], domain: rest.slice(0, colon).trim(), body: rest.slice(colon + 1).trim() };
}

function splitSubset(text: string): { left: string; right: string } | null {
  const idx = findTopWord(text, 'subsetOf');
  if (idx < 0) return null;
  return { left: text.slice(0, idx).trim(), right: text.slice(idx + 'subsetOf'.length).trim() };
}

function findTopColon(s: string): number {
  let depth = 0;
  let q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"') q = !q;
    if (q) continue;
    if (c === '{' || c === '[' || c === '(') depth++;
    else if (c === '}' || c === ']' || c === ')') depth--;
    else if (c === ':' && depth === 0) return i;
  }
  return -1;
}

function findTopWord(s: string, word: string): number {
  let depth = 0;
  let q = false;
  for (let i = 0; i <= s.length - word.length; i++) {
    const c = s[i];
    if (c === '"') q = !q;
    if (q) continue;
    if (c === '{' || c === '[' || c === '(') depth++;
    else if (c === '}' || c === ']' || c === ')') depth--;
    else if (depth === 0 && s.slice(i, i + word.length) === word) {
      const before = i === 0 ? ' ' : s[i - 1];
      const after = s[i + word.length] ?? ' ';
      if (!/\w/.test(before) && !/\w/.test(after)) return i;
    }
  }
  return -1;
}

/** Parse a raw statement block (if / forall / this.assign) into native statements. */
export function parseNativeStmts(spec: string, raw: string): NativeStmt[] {
  const text = raw.trim().replace(/;+\s*$/, '');
  if (!text) return [];
  if (text.startsWith('forall ')) return [parseForallStmt(spec, text)];
  if (text.startsWith('if ')) return [parseIfStmt(spec, text)];
  const assign = text.match(/^(?:this\.)?(\w+)(?:\[(.+)\])?\s*:=\s*([\s\S]+)$/);
  if (assign) {
    return [{
      k: 'assign',
      target: assign[1],
      ...(assign[2] !== undefined ? { index: parseNativeExpr(spec, assign[2]) } : {}),
      value: parseNativeExpr(spec, assign[3]),
    }];
  }
  if (text.startsWith('require ')) return [{ k: 'require', expr: parseNativeExpr(spec, text.slice(8)) }];
  if (text.startsWith('let ')) {
    const m = text.match(/^let\s+(\w+)\s*:=\s*([\s\S]+)$/);
    if (!m) nativeFail(spec, `cannot parse let: ${text}`);
    return [{ k: 'let', name: m[1], value: parseNativeExpr(spec, m[2]) }];
  }
  if (text.startsWith('return ')) return [{ k: 'return', expr: parseNativeExpr(spec, text.slice(7)) }];
  nativeFail(spec, `unsupported raw statement: ${text}`);
}

function parseForallStmt(spec: string, text: string): NativeStmt {
  const forall = splitForall(text);
  if (!forall) nativeFail(spec, `cannot parse forall statement: ${text}`);
  const body = forall.body.trim();
  const stmts = body.includes(':=') || body.startsWith('if ') || body.startsWith('forall ')
    ? parseNativeStmts(spec, body)
    : [{ k: 'require' as const, expr: parseNativeExpr(spec, body) }];
  return { k: 'forall', name: forall.name, domain: parseNativeExpr(spec, forall.domain), body: stmts };
}

function parseIfStmt(spec: string, text: string): NativeStmt {
  const brace = text.indexOf('{');
  if (brace >= 0) {
    const cond = text.slice(2, brace).trim();
    const close = matchingBrace(text, brace);
    const thenRaw = text.slice(brace + 1, close).trim();
    let rest = text.slice(close + 1).trim();
    let elseStmts: NativeStmt[] = [];
    if (rest.startsWith('else')) {
      rest = rest.slice(4).trim();
      if (rest.startsWith('{')) {
        const eb = matchingBrace(rest, 0);
        elseStmts = splitStmtList(spec, rest.slice(1, eb));
      } else {
        elseStmts = parseNativeStmts(spec, rest);
      }
    }
    return { k: 'if', cond: parseNativeExpr(spec, cond), then: splitStmtList(spec, thenRaw), else: elseStmts };
  }
  const colon = findTopColon(text);
  if (colon < 0) nativeFail(spec, `cannot parse if statement: ${text}`);
  const cond = text.slice(2, colon).trim();
  const body = text.slice(colon + 1).trim();
  return { k: 'if', cond: parseNativeExpr(spec, cond), then: parseNativeStmts(spec, body), else: [] };
}

function matchingBrace(s: string, open: number): number {
  let depth = 0;
  let q = false;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === '"') q = !q;
    if (q) continue;
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  nativeFail('stmt', `unbalanced braces in: ${s}`);
}

function splitStmtList(spec: string, raw: string): NativeStmt[] {
  const parts: string[] = [];
  let depth = 0;
  let q = false;
  let cur = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '"') q = !q;
    if (!q) {
      if (c === '{' || c === '(' || c === '[') depth++;
      if (c === '}' || c === ')' || c === ']') depth--;
      if ((c === ';' || c === '\n') && depth === 0) {
        if (cur.trim()) parts.push(cur.trim());
        cur = '';
        continue;
      }
    }
    cur += c;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts.flatMap(p => parseNativeStmts(spec, p));
}

export function collectStrings(e: NativeExpr, into: Set<string>): void {
  switch (e.k) {
    case 'str': into.add(e.v); break;
    case 'field': collectStrings(e.target, into); break;
    case 'index': collectStrings(e.target, into); collectStrings(e.index, into); break;
    case 'unop': collectStrings(e.expr, into); break;
    case 'binop': collectStrings(e.left, into); collectStrings(e.right, into); break;
    case 'call': e.args.forEach(a => collectStrings(a, into)); break;
    case 'set': e.elems.forEach(a => collectStrings(a, into)); break;
    case 'map': e.entries.forEach(en => { collectStrings(en.key, into); collectStrings(en.val, into); }); break;
    case 'record': e.fields.forEach(f => collectStrings(f.val, into)); break;
    case 'forall': collectStrings(e.domain, into); collectStrings(e.body, into); break;
    case 'if':
      collectStrings(e.cond, into);
      collectStrings(e.then, into);
      if (e.else) collectStrings(e.else, into);
      break;
    default: break;
  }
}

export function collectStringsStmt(s: NativeStmt, into: Set<string>): void {
  switch (s.k) {
    case 'require': collectStrings(s.expr, into); break;
    case 'assign':
      if (s.index) collectStrings(s.index, into);
      collectStrings(s.value, into);
      break;
    case 'let': collectStrings(s.value, into); break;
    case 'if':
      collectStrings(s.cond, into);
      s.then.forEach(x => collectStringsStmt(x, into));
      s.else.forEach(x => collectStringsStmt(x, into));
      break;
    case 'forall':
      collectStrings(s.domain, into);
      s.body.forEach(x => collectStringsStmt(x, into));
      break;
    case 'return': collectStrings(s.expr, into); break;
    default: break;
  }
}
