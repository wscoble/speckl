/** Native mid-level model. Generators and the independent interpreter share this. */

export const NAT_CAP = 128;
export const ASSOC_CAP = 64;
export const LIST_CAP = 64;
export const STR_CAP = 256;
export const MAX_PARAMS = 8;

export type NativePrim = 'bool' | 'int' | 'str' | 'bytes';

export type NativeType =
  | { k: 'bool' }
  | { k: 'int' }
  | { k: 'str' }
  | { k: 'bytes' }
  | { k: 'null' }
  | { k: 'record'; name: string }
  | { k: 'map'; key: NativeType; val: NativeType }
  | { k: 'set'; elem: NativeType }
  | { k: 'list'; elem: NativeType }
  | { k: 'option'; of: NativeType };

export type NativeExpr =
  | { k: 'bool'; v: boolean }
  | { k: 'int'; v: number }
  | { k: 'str'; v: string }
  | { k: 'null' }
  | { k: 'ident'; name: string }
  | { k: 'field'; target: NativeExpr; field: string }
  | { k: 'index'; target: NativeExpr; index: NativeExpr }
  | { k: 'unop'; op: '!' | '-'; expr: NativeExpr }
  | { k: 'binop'; op: string; left: NativeExpr; right: NativeExpr }
  | { k: 'call'; fn: string; args: NativeExpr[] }
  | { k: 'set'; elems: NativeExpr[] }
  | { k: 'map'; entries: { key: NativeExpr; val: NativeExpr }[] }
  | { k: 'record'; fields: { name: string; val: NativeExpr }[] }
  | { k: 'forall'; name: string; domain: NativeExpr; body: NativeExpr }
  | { k: 'if'; cond: NativeExpr; then: NativeExpr; else: NativeExpr | null };

export type NativeStmt =
  | { k: 'require'; expr: NativeExpr }
  | { k: 'assign'; target: string; index?: NativeExpr; value: NativeExpr }
  | { k: 'let'; name: string; value: NativeExpr }
  | { k: 'if'; cond: NativeExpr; then: NativeStmt[]; else: NativeStmt[] }
  | { k: 'forall'; name: string; domain: NativeExpr; body: NativeStmt[] }
  | { k: 'emit'; event: string }
  | { k: 'return'; expr: NativeExpr };

export interface NativeField {
  name: string;
  type: NativeType;
}

export interface NativeRecord {
  name: string;
  fields: NativeField[];
}

export interface NativeVar {
  name: string;
  type: NativeType;
  init: NativeExpr;
}

export interface NativeParam {
  name: string;
  type: NativeType;
}

export interface NativeAction {
  name: string;
  params: NativeParam[];
  stmts: NativeStmt[];
}

export interface NativeInv {
  name: string;
  expr: NativeExpr;
}

export interface NativeModel {
  name: string;
  records: NativeRecord[];
  vars: NativeVar[];
  actions: NativeAction[];
  invariants: NativeInv[];
  strings: string[];
  caps: { nat: number; assoc: number; list: number; str: number };
  /** Primed invariants skipped at runtime; listed so they are not silent. */
  skippedPrimed: string[];
}

export function typeKey(t: NativeType): string {
  switch (t.k) {
    case 'record': return `record:${t.name}`;
    case 'map': return `map:${typeKey(t.key)}:${typeKey(t.val)}`;
    case 'set': return `set:${typeKey(t.elem)}`;
    case 'list': return `list:${typeKey(t.elem)}`;
    case 'option': return `option:${typeKey(t.of)}`;
    default: return t.k;
  }
}

export function isScalar(t: NativeType): boolean {
  return t.k === 'bool' || t.k === 'int' || t.k === 'str' || t.k === 'bytes' || t.k === 'null';
}
