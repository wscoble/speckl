// Independent interpreter of NativeModel. Conformance compares native
// binaries against this interpreter, not against the C emitter.

import { nativeFail } from './error.js';
import type { NativeExpr, NativeModel, NativeStmt, NativeType } from './types.js';

export type Val =
  | { t: 'bool'; v: boolean }
  | { t: 'int'; v: bigint }
  | { t: 'str'; v: string }
  | { t: 'null' }
  | { t: 'record'; name: string; fields: Map<string, Val> }
  | { t: 'map'; entries: { k: Val; v: Val }[] }
  | { t: 'set'; elems: Val[] }
  | { t: 'list'; elems: Val[] }
  | { t: 'option'; has: boolean; v: Val };

export type State = Map<string, Val>;

export interface StepResult {
  status: 0 | 1 | 2 | 3 | 4;
  state: State;
  ret: bigint;
  invariant: boolean;
  broken: string[];
}

export class NativeInterp {
  readonly model: NativeModel;
  constructor(model: NativeModel) {
    this.model = model;
  }

  init(): State {
    const st: State = new Map();
    const env = new Map<string, Val>();
    for (const v of this.model.vars) {
      const val = this.eval(v.init, st, env, v.type);
      const coerced = this.coerce(val, v.type);
      try {
        this.checkCap(v.name, coerced);
      } catch (e) {
        if (e instanceof Trap) nativeFail(this.model.name, `init overflow for ${v.name}`);
        throw e;
      }
      st.set(v.name, coerced);
      env.set(v.name, coerced);
    }
    return st;
  }

  clone(st: State): State {
    const out: State = new Map();
    for (const [k, v] of st) out.set(k, cloneVal(v));
    return out;
  }

  hash(st: State): string {
    return this.model.vars.map(v => canon(st.get(v.name)!)).join('|');
  }

  checkInvariants(st: State): { ok: boolean; broken: string[] } {
    const broken: string[] = [];
    const env = this.stateEnv(st);
    for (const inv of this.model.invariants) {
      try {
        if (!truth(this.eval(inv.expr, st, env))) broken.push(inv.name);
      } catch {
        broken.push(inv.name);
      }
    }
    return { ok: broken.length === 0, broken };
  }

  step(st: State, actionId: number, args: bigint[]): StepResult {
    const snap = this.clone(st);
    if (actionId < 0 || actionId >= this.model.actions.length) {
      const inv = this.checkInvariants(snap);
      return { status: 2, state: snap, ret: -1n, invariant: inv.ok, broken: inv.broken };
    }
    const action = this.model.actions[actionId];
    if (args.length !== action.params.length) {
      const inv = this.checkInvariants(snap);
      return { status: 3, state: snap, ret: -1n, invariant: inv.ok, broken: inv.broken };
    }
    const work = this.clone(st);
    const env = this.stateEnv(work);
    let ret = -1n;
    try {
      action.params.forEach((p, i) => {
        env.set(p.name, argToVal(p.type, args[i], this.model));
      });
      const flow = this.exec(action.stmts, work, env);
      if (flow.refused) {
        const inv = this.checkInvariants(snap);
        return { status: 1, state: snap, ret: -1n, invariant: inv.ok, broken: inv.broken };
      }
      if (flow.ret !== undefined) ret = flow.ret;
    } catch (e) {
      if (e instanceof Trap) {
        const inv = this.checkInvariants(snap);
        return { status: 4, state: snap, ret: -1n, invariant: inv.ok, broken: inv.broken };
      }
      throw e;
    }
    this.writeBack(work, env);
    const inv = this.checkInvariants(work);
    return { status: 0, state: work, ret, invariant: inv.ok, broken: inv.broken };
  }

  private exec(stmts: NativeStmt[], st: State, env: Map<string, Val>): { refused: boolean; ret?: bigint } {
    for (const s of stmts) {
      if (s.k === 'require') {
        if (!truth(this.eval(s.expr, st, env))) return { refused: true };
      } else if (s.k === 'let') {
        env.set(s.name, this.eval(s.value, st, env));
      } else if (s.k === 'assign') {
        this.assign(s.target, s.index, s.value, st, env);
      } else if (s.k === 'if') {
        const branch = truth(this.eval(s.cond, st, env)) ? s.then : s.else;
        const flow = this.exec(branch, st, env);
        if (flow.refused || flow.ret !== undefined) return flow;
      } else if (s.k === 'forall') {
        const items = this.domain(s.domain, st, env);
        for (const item of items) {
          env.set(s.name, item);
          const flow = this.exec(s.body, st, env);
          if (flow.refused || flow.ret !== undefined) return flow;
        }
      } else if (s.k === 'return') {
        const v = this.eval(s.expr, st, env);
        return { refused: false, ret: asInt(v) };
      }
    }
    this.writeBack(st, env);
    return { refused: false };
  }

  private assign(target: string, index: NativeExpr | undefined, value: NativeExpr, st: State, env: Map<string, Val>): void {
    const rhs = this.eval(value, st, env);
    if (index) {
      const cur = env.get(target) ?? st.get(target);
      if (!cur || cur.t !== 'map') nativeFail(this.model.name, `index assignment on non-map ${target}`);
      const key = this.eval(index, st, env);
      const next = cloneVal(cur) as Extract<Val, { t: 'map' }>;
      const i = next.entries.findIndex(en => eqVal(en.k, key));
      if (i >= 0) next.entries[i] = { k: key, v: rhs };
      else {
        if (next.entries.length >= this.capForMap(target)) throw new Trap();
        if (key.t === 'int' && this.model.vars.find(v => v.name === target)?.type.k === 'map') {
          const t = this.model.vars.find(v => v.name === target)!.type;
          if (t.k === 'map' && t.key.k === 'int' && (key.v < 0n || key.v >= BigInt(this.model.caps.nat))) throw new Trap();
        }
        next.entries.push({ k: cloneVal(key), v: cloneVal(rhs) });
      }
      env.set(target, next);
      st.set(target, next);
      return;
    }
    this.checkCap(target, rhs);
    env.set(target, rhs);
    if (st.has(target)) st.set(target, rhs);
  }

  private checkCap(name: string, val: Val): void {
    const t = this.model.vars.find(v => v.name === name)?.type;
    if (!t) return;
    if (val.t === 'set') {
      const cap = t.k === 'set' && t.elem.k === 'int' ? this.model.caps.nat : this.model.caps.assoc;
      if (val.elems.length > cap) throw new Trap();
    }
    if (val.t === 'map' && val.entries.length > this.capForMap(name)) throw new Trap();
    if (val.t === 'list' && val.elems.length > this.model.caps.list) throw new Trap();
  }

  private capForMap(name: string): number {
    const t = this.model.vars.find(v => v.name === name)?.type;
    if (t?.k === 'map' && t.key.k === 'int') return this.model.caps.nat;
    return this.model.caps.assoc;
  }

  private eval(e: NativeExpr, st: State, env: Map<string, Val>, hint?: NativeType): Val {
    switch (e.k) {
      case 'bool': return { t: 'bool', v: e.v };
      case 'int': return { t: 'int', v: BigInt(e.v) };
      case 'str': return { t: 'str', v: e.v };
      case 'null': return { t: 'null' };
      case 'ident': {
        if (env.has(e.name)) return env.get(e.name)!;
        if (st.has(e.name)) return st.get(e.name)!;
        if (e.name === 'emptyMap') return { t: 'map', entries: [] };
        if (e.name === 'emptySet') return { t: 'set', elems: [] };
        if (e.name === 'emptyList') return { t: 'list', elems: [] };
        // Enum / interned name used as a bare identifier.
        return { t: 'str', v: e.name };
      }
      case 'field': {
        if (e.target.k === 'ident') {
          const base = this.eval(e.target, st, env);
          if (base.t === 'map' && (e.field === 'keys')) return { t: 'set', elems: base.entries.map(en => en.k) };
          if (base.t === 'map' && e.field === 'values') return { t: 'set', elems: base.entries.map(en => en.v) };
          if (base.t === 'list' && e.field === 'indices') {
            return { t: 'list', elems: base.elems.map((_, i) => ({ t: 'int', v: BigInt(i) })) };
          }
          if (base.t === 'record') {
            const f = base.fields.get(e.field);
            if (!f) nativeFail(this.model.name, `unknown field ${e.field}`);
            return f;
          }
        }
        const base = this.eval(e.target, st, env);
        if (e.field === 'keys' && base.t === 'map') return { t: 'set', elems: base.entries.map(en => en.k) };
        if (e.field === 'values' && base.t === 'map') return { t: 'set', elems: base.entries.map(en => en.v) };
        if (e.field === 'indices' && base.t === 'list') {
          return { t: 'list', elems: base.elems.map((_, i) => ({ t: 'int', v: BigInt(i) })) };
        }
        if (base.t === 'record') {
          const f = base.fields.get(e.field);
          if (!f) nativeFail(this.model.name, `unknown field ${e.field}`);
          return f;
        }
        nativeFail(this.model.name, `cannot read field ${e.field}`);
      }
      case 'index': {
        const base = this.eval(e.target, st, env);
        const idx = this.eval(e.index, st, env);
        if (base.t === 'map') {
          const hit = base.entries.find(en => eqVal(en.k, idx));
          if (hit) return hit.v;
          if (idx.t === 'int') return { t: 'int', v: 0n };
          return { t: 'null' };
        }
        if (base.t === 'list') {
          const i = Number(asInt(idx));
          if (i < 0 || i >= base.elems.length) throw new Trap();
          return base.elems[i];
        }
        throw new Trap();
      }
      case 'unop': {
        const v = this.eval(e.expr, st, env);
        if (e.op === '!') return { t: 'bool', v: !truth(v) };
        return { t: 'int', v: -asInt(v) };
      }
      case 'binop': return this.evalBin(e.op, e.left, e.right, st, env);
      case 'call': return this.evalCall(e.fn, e.args, st, env);
      case 'set': return { t: 'set', elems: e.elems.map(x => this.eval(x, st, env)) };
      case 'map': return { t: 'map', entries: e.entries.map(en => ({ k: this.eval(en.key, st, env), v: this.eval(en.val, st, env) })) };
      case 'record': {
        const fields = new Map<string, Val>();
        for (const f of e.fields) fields.set(f.name, this.eval(f.val, st, env));
        const name = hint?.k === 'record' ? hint.name : 'Anon';
        return { t: 'record', name, fields };
      }
      case 'forall': {
        const items = this.domain(e.domain, st, env);
        for (const item of items) {
          env.set(e.name, item);
          if (!truth(this.eval(e.body, st, env))) return { t: 'bool', v: false };
        }
        return { t: 'bool', v: true };
      }
      case 'if': {
        if (truth(this.eval(e.cond, st, env))) return this.eval(e.then, st, env, hint);
        if (!e.else) return { t: 'null' };
        return this.eval(e.else, st, env, hint);
      }
    }
  }

  private evalBin(op: string, left: NativeExpr, right: NativeExpr, st: State, env: Map<string, Val>): Val {
    if (op === '&&' || op === 'and') {
      if (!truth(this.eval(left, st, env))) return { t: 'bool', v: false };
      return { t: 'bool', v: truth(this.eval(right, st, env)) };
    }
    if (op === '||' || op === 'or') {
      if (truth(this.eval(left, st, env))) return { t: 'bool', v: true };
      return { t: 'bool', v: truth(this.eval(right, st, env)) };
    }
    if (op === 'implies' || op === '->') {
      if (!truth(this.eval(left, st, env))) return { t: 'bool', v: true };
      return { t: 'bool', v: truth(this.eval(right, st, env)) };
    }
    const a = this.eval(left, st, env);
    const b = this.eval(right, st, env);
    switch (op) {
      case '==': case 'eq': return { t: 'bool', v: eqVal(a, b) };
      case '!=': case 'neq': return { t: 'bool', v: !eqVal(a, b) };
      case '<': case 'lt': return { t: 'bool', v: asInt(a) < asInt(b) };
      case '>': case 'gt': return { t: 'bool', v: asInt(a) > asInt(b) };
      case '<=': case 'lte': return { t: 'bool', v: asInt(a) <= asInt(b) };
      case '>=': case 'gte': return { t: 'bool', v: asInt(a) >= asInt(b) };
      case '+': case 'add':
        if (a.t === 'set' && b.t === 'set') return unionVal(a, b);
        return { t: 'int', v: asInt(a) + asInt(b) };
      case '-': case 'sub': return { t: 'int', v: asInt(a) - asInt(b) };
      case '*': case 'mul': return { t: 'int', v: asInt(a) * asInt(b) };
      case '/': case 'div': {
        const d = asInt(b);
        if (d === 0n) throw new Trap();
        return { t: 'int', v: asInt(a) / d };
      }
      case '%': case 'mod': return { t: 'int', v: asInt(a) % asInt(b) };
      case 'in': return { t: 'bool', v: contains(b, a) };
      case '!in': case 'notin': case 'notIn': return { t: 'bool', v: !contains(b, a) };
      case 'union': {
        const u = unionVal(asSet(a), asSet(b));
        if (u.t === 'set' && u.elems.length > this.model.caps.assoc) throw new Trap();
        return u;
      }
      case 'diff': case '\\': {
        if (a.t === 'map') {
          const drop = b.t === 'set' || b.t === 'list' ? b.elems : [b];
          return { t: 'map', entries: a.entries.filter(en => !drop.some(k => eqVal(en.k, k))).map(en => ({ k: cloneVal(en.k), v: cloneVal(en.v) })) };
        }
        return diffVal(asSet(a), asSet(b));
      }
      case 'subsetOf': return { t: 'bool', v: asSet(a).elems.every(x => contains(b, x)) };
      default:
        nativeFail(this.model.name, `unsupported operator ${op}`);
    }
  }

  private evalCall(fn: string, args: NativeExpr[], st: State, env: Map<string, Val>): Val {
    if (fn === 'emptySet') return { t: 'set', elems: [] };
    if (fn === 'emptyMap') return { t: 'map', entries: [] };
    if (fn === 'emptyList') return { t: 'list', elems: [] };
    if (fn === 'range' && args.length === 2) {
      const lo = Number(asInt(this.eval(args[0], st, env)));
      const hi = Number(asInt(this.eval(args[1], st, env)));
      const elems: Val[] = [];
      for (let i = lo; i <= hi; i++) elems.push({ t: 'int', v: BigInt(i) });
      return { t: 'list', elems };
    }
    if (fn === 'length' || fn === 'size') {
      const v = this.eval(args[0], st, env);
      if (v.t === 'list') return { t: 'int', v: BigInt(v.elems.length) };
      if (v.t === 'set') return { t: 'int', v: BigInt(v.elems.length) };
      if (v.t === 'map') return { t: 'int', v: BigInt(v.entries.length) };
      if (v.t === 'str') return { t: 'int', v: BigInt(v.v.length) };
      throw new Trap();
    }
    if (fn === 'append' && args.length === 2) {
      const list = this.eval(args[0], st, env);
      const item = this.eval(args[1], st, env);
      if (list.t !== 'list') throw new Trap();
      if (item.t === 'list') {
        if (list.elems.length + item.elems.length > this.model.caps.list) throw new Trap();
        return { t: 'list', elems: [...list.elems, ...item.elems].map(cloneVal) };
      }
      if (list.elems.length + 1 > this.model.caps.list) throw new Trap();
      return { t: 'list', elems: [...list.elems.map(cloneVal), cloneVal(item)] };
    }
    if (fn === 'min' && args.length === 2) {
      const a = asInt(this.eval(args[0], st, env));
      const b = asInt(this.eval(args[1], st, env));
      return { t: 'int', v: a < b ? a : b };
    }
    if (fn === 'mapKeys' && args.length === 2) {
      const keys = asSet(this.eval(args[0], st, env));
      const val = this.eval(args[1], st, env);
      return { t: 'map', entries: keys.elems.map(k => ({ k: cloneVal(k), v: cloneVal(val) })) };
    }
    if (fn === 'Some' && args.length === 1) return { t: 'option', has: true, v: this.eval(args[0], st, env) };
    if (fn === 'None') return { t: 'option', has: false, v: { t: 'null' } };
    nativeFail(this.model.name, `unsupported call ${fn}`);
  }

  private domain(e: NativeExpr, st: State, env: Map<string, Val>): Val[] {
    const v = this.eval(e, st, env);
    if (v.t === 'set' || v.t === 'list') return v.elems;
    if (v.t === 'map') return v.entries.map(en => en.k);
    nativeFail(this.model.name, 'forall domain is not a collection');
  }

  private coerce(v: Val, t: NativeType): Val {
    if (t.k === 'map' && v.t === 'map') return v;
    if (t.k === 'set' && (v.t === 'set' || v.t === 'list')) return v.t === 'set' ? v : { t: 'set', elems: v.elems };
    if (t.k === 'list' && (v.t === 'list' || v.t === 'set')) return v.t === 'list' ? v : { t: 'list', elems: v.elems };
    if (t.k === 'option' && v.t === 'null') return { t: 'option', has: false, v: { t: 'null' } };
    if (t.k === 'option' && v.t === 'option') return v;
    if (t.k === 'record' && v.t === 'record') return { ...v, name: t.name };
    if (t.k === 'bool' && v.t === 'bool') return v;
    if (t.k === 'int' && v.t === 'int') return v;
    if (t.k === 'str' && v.t === 'str') return v;
    if (t.k === 'str' && v.t === 'int') return v;
    return v;
  }

  private stateEnv(st: State): Map<string, Val> {
    return new Map(st);
  }

  private writeBack(st: State, env: Map<string, Val>): void {
    for (const v of this.model.vars) {
      if (env.has(v.name)) st.set(v.name, env.get(v.name)!);
    }
  }
}

class Trap extends Error {}

function argToVal(t: NativeType, n: bigint, model: NativeModel): Val {
  if (t.k === 'bool') return { t: 'bool', v: n !== 0n };
  if (t.k === 'str') {
    const i = Number(n);
    if (!Number.isInteger(i) || i < 0 || i >= model.strings.length) throw new Trap();
    return { t: 'str', v: model.strings[i] };
  }
  return { t: 'int', v: n };
}

function truth(v: Val): boolean {
  if (v.t === 'bool') return v.v;
  if (v.t === 'int') return v.v !== 0n;
  if (v.t === 'null') return false;
  if (v.t === 'option') return v.has;
  return true;
}

function asInt(v: Val): bigint {
  if (v.t === 'int') return v.v;
  if (v.t === 'bool') return v.v ? 1n : 0n;
  if (v.t === 'null') return 0n;
  nativeFail('interp', `expected integer, got ${v.t}`);
}

function eqVal(a: Val, b: Val): boolean {
  if (a.t === 'null' || b.t === 'null') {
    if (a.t === 'null' && b.t === 'null') return true;
    if (a.t === 'option') return !a.has;
    if (b.t === 'option') return !b.has;
    return a.t === 'null' && b.t === 'null';
  }
  if (a.t === 'option' && b.t === 'option') return a.has === b.has && (!a.has || eqVal(a.v, b.v));
  if (a.t !== b.t) {
    if ((a.t === 'int' && b.t === 'bool') || (a.t === 'bool' && b.t === 'int')) return asInt(a) === asInt(b);
    return false;
  }
  if (a.t === 'bool' && b.t === 'bool') return a.v === b.v;
  if (a.t === 'int' && b.t === 'int') return a.v === b.v;
  if (a.t === 'str' && b.t === 'str') return a.v === b.v;
  if (a.t === 'record' && b.t === 'record') {
    const keys = new Set([...a.fields.keys(), ...b.fields.keys()]);
    for (const k of keys) {
      if (!eqVal(a.fields.get(k) ?? { t: 'null' }, b.fields.get(k) ?? { t: 'null' })) return false;
    }
    return true;
  }
  if (a.t === 'set' && b.t === 'set') {
    return a.elems.length === b.elems.length && a.elems.every(x => b.elems.some(y => eqVal(x, y)));
  }
  if (a.t === 'list' && b.t === 'list') {
    return a.elems.length === b.elems.length && a.elems.every((x, i) => eqVal(x, b.elems[i]));
  }
  if (a.t === 'map' && b.t === 'map') {
    if (a.entries.length !== b.entries.length) return false;
    return a.entries.every(en => {
      const hit = b.entries.find(o => eqVal(o.k, en.k));
      return !!hit && eqVal(hit.v, en.v);
    });
  }
  return false;
}

function contains(coll: Val, item: Val): boolean {
  if (coll.t === 'set' || coll.t === 'list') return coll.elems.some(x => eqVal(x, item));
  if (coll.t === 'map') return coll.entries.some(en => eqVal(en.k, item));
  return false;
}

function asSet(v: Val): Extract<Val, { t: 'set' }> {
  if (v.t === 'set') return v;
  if (v.t === 'list') return { t: 'set', elems: v.elems };
  nativeFail('interp', `expected set, got ${v.t}`);
}

function unionVal(a: Extract<Val, { t: 'set' }>, b: Extract<Val, { t: 'set' }>): Val {
  const elems = a.elems.map(cloneVal);
  for (const x of b.elems) if (!elems.some(y => eqVal(x, y))) elems.push(cloneVal(x));
  return { t: 'set', elems };
}

function diffVal(a: Extract<Val, { t: 'set' }>, b: Extract<Val, { t: 'set' }>): Val {
  return { t: 'set', elems: a.elems.filter(x => !b.elems.some(y => eqVal(x, y))).map(cloneVal) };
}

function cloneVal(v: Val): Val {
  switch (v.t) {
    case 'record': {
      const fields = new Map<string, Val>();
      for (const [k, x] of v.fields) fields.set(k, cloneVal(x));
      return { t: 'record', name: v.name, fields };
    }
    case 'map': return { t: 'map', entries: v.entries.map(en => ({ k: cloneVal(en.k), v: cloneVal(en.v) })) };
    case 'set': return { t: 'set', elems: v.elems.map(cloneVal) };
    case 'list': return { t: 'list', elems: v.elems.map(cloneVal) };
    case 'option': return { t: 'option', has: v.has, v: cloneVal(v.v) };
    default: return { ...v };
  }
}

function canon(v: Val): string {
  switch (v.t) {
    case 'bool': return v.v ? '1' : '0';
    case 'int': return v.v.toString();
    case 'str': return JSON.stringify(v.v);
    case 'null': return 'null';
    case 'option': return v.has ? `some(${canon(v.v)})` : 'none';
    case 'record': return `{${[...v.fields.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => `${k}:${canon(x)}`).join(',')}}`;
    case 'set': return `{${v.elems.map(canon).sort().join(',')}}`;
    case 'list': return `[${v.elems.map(canon).join(',')}]`;
    case 'map': return `{${v.entries.map(en => `${canon(en.k)}=>${canon(en.v)}`).sort().join(',')}}`;
  }
}

export function hashState(model: NativeModel, st: State): string {
  return new NativeInterp(model).hash(st);
}
