// IR + AST → NativeModel.
//
// Init comes only from the IR. An empty or incomplete init is an error:
// the native target does not invent defaults and does not re-read `==`
// init lines the parser dropped.
//
// Invariants are read from the AST because the IR does not carry invariant
// blocks yet (same constraint as the Rust generator). Set vs List is read
// from the AST because IR lowering currently stores both as list.

import type { AST, SpeckNode, StateNode, InterfaceNode, TypeExpr, InvariantMemberNode, ConstraintNode } from '../../parser.js';
import type { IR, IRSpeck, IRStmt, IRAction } from '../../ir/types.js';
import { nativeFail } from './error.js';
import {
  collectStrings, collectStringsStmt, irExprToNative, parseNativeExpr, parseNativeStmts,
} from './parse.js';
import {
  ASSOC_CAP, LIST_CAP, MAX_PARAMS, NAT_CAP, STR_CAP,
  type NativeAction, type NativeExpr, type NativeInv, type NativeModel,
  type NativeRecord, type NativeStmt, type NativeType, type NativeVar,
} from './types.js';

export function lowerNative(ir: IR, ast: AST, sourceText?: string): NativeModel[] {
  if (ir.specks.length === 0) nativeFail('(file)', 'no speck to compile');
  return ir.specks.map((speck, i) => lowerSpeck(speck, ast.specks[i] ?? ast.specks.find(s => s.name === speck.name), sourceText));
}

function lowerSpeck(speck: IRSpeck, astSpeck: SpeckNode | undefined, sourceText?: string): NativeModel {
  const spec = speck.name;
  if (!astSpeck) nativeFail(spec, 'AST speck is missing');
  const beh = speck.facets.behavior;
  if (beh.stateVars.length === 0) {
    nativeFail(spec, 'no state variables; this speck is not a state machine');
  }
  if (beh.actions.length === 0 && !(beh.agent && beh.agent.awaits.length > 0)) {
    nativeFail(spec, 'no actions; this speck is not a state machine');
  }

  const aliases = readAliases(sourceText ?? '');
  const records = collectRecords(astSpeck, aliases);
  const enums = collectEnums(aliases, astSpeck);

  const vars: NativeVar[] = [];
  const astState = astSpeck.members.find((m): m is StateNode => m.type === 'state');
  if (!astState) nativeFail(spec, 'state block is missing');
  const stateNames = new Set(astState.variables.map(v => v.name));
  const initLets = new Map<string, NativeExpr>();
  const initByName = new Map<string, NativeExpr>();
  for (const a of beh.init) {
    const expr = substLets(irExprToNative(spec, a.expr, `init ${a.target}`), initLets);
    if (stateNames.has(a.target)) initByName.set(a.target, expr);
    else initLets.set(a.target, expr);
  }

  for (const v of astState.variables) {
    const type = resolveType(spec, v.typeExpr, records, aliases);
    const initExpr = initByName.get(v.name);
    if (!initExpr) {
      nativeFail(spec, `state variable "${v.name}" has no init assignment (init is empty or was not captured)`);
    }
    vars.push({ name: v.name, type, init: coerceExpr(initExpr, type, records, vars) });
  }

  inferRecordsFromInits(records, vars);

  const actions: NativeAction[] = [];
  for (const action of beh.actions) {
    actions.push(lowerAction(spec, action, astSpeck, records, aliases));
  }
  coerceActions(actions, vars, records);
  if (beh.agent) {
    const stageVar = beh.agent.stages?.variable ?? 'stage';
    for (const aw of beh.agent.awaits) {
      for (const syn of aw.syntheticActions) {
        actions.push({
          name: syn.actionName,
          params: [],
          stmts: [
            { k: 'require', expr: { k: 'binop', op: '==', left: { k: 'ident', name: stageVar }, right: { k: 'int', v: syn.awaitValue } } },
            { k: 'assign', target: stageVar, value: { k: 'int', v: syn.targetValue } },
          ],
        });
      }
    }
  }

  const invariants: NativeInv[] = [];
  const skippedPrimed: string[] = [];
  for (const m of astSpeck.members) {
    if (m.type === 'invariant') {
      const inv = m as InvariantMemberNode;
      if (hasPrime(inv.expr)) {
        skippedPrimed.push(inv.name);
        continue;
      }
      invariants.push({ name: inv.name, expr: parseInvExpr(spec, sourceText, inv.name, inv.expr) });
    } else if (m.type === 'constraint') {
      const c = m as ConstraintNode;
      if (hasPrime(c.expr)) {
        skippedPrimed.push(c.name ?? 'constraint');
        continue;
      }
      invariants.push({ name: c.name ?? `constraint_${invariants.length}`, expr: parseInvExpr(spec, sourceText, c.name, c.expr) });
    }
  }

  const strings = new Set<string>(enums);
  for (const v of vars) collectStrings(v.init, strings);
  for (const a of actions) {
    for (const p of a.params) if (p.type.k === 'str') { /* names interned at runtime */ }
    a.stmts.forEach(s => collectStringsStmt(s, strings));
  }
  for (const inv of invariants) collectStrings(inv.expr, strings);
  if (strings.size === 0 && actions.some(a => a.params.some(p => p.type.k === 'str'))) {
    strings.add('');
  }

  return {
    name: spec,
    records,
    vars,
    actions,
    invariants,
    strings: [...strings].sort(),
    caps: { nat: NAT_CAP, assoc: ASSOC_CAP, list: LIST_CAP, str: STR_CAP },
    skippedPrimed,
  };
}

function lowerAction(
  spec: string,
  action: IRAction,
  astSpeck: SpeckNode,
  records: NativeRecord[],
  aliases: Map<string, string>,
): NativeAction {
  const astAction = astSpeck.members.find(m => m.type === 'action' && m.name === action.name);
  const params = action.params.map(p => {
    const astParam = astAction && astAction.type === 'action' ? astAction.params.find(x => x.name === p.name) : undefined;
    const type = astParam ? resolveType(spec, astParam.type, records, aliases) : resolveIrType(spec, p.type, records, aliases);
    if (type.k !== 'bool' && type.k !== 'int' && type.k !== 'str' && type.k !== 'bytes') {
      nativeFail(spec, `action ${action.name}: parameter "${p.name}" has unsupported type ${type.k}`);
    }
    return { name: p.name, type };
  });
  if (params.length > MAX_PARAMS) {
    nativeFail(spec, `action ${action.name} has ${params.length} parameters; SPECKL_MAX_PARAMS is ${MAX_PARAMS}`);
  }
  const stmts: NativeStmt[] = [];
  for (const s of action.statements) stmts.push(...lowerStmt(spec, s, action.name));
  return { name: action.name, params, stmts };
}

function lowerStmt(spec: string, s: IRStmt, action: string): NativeStmt[] {
  if (s.kind === 'if' && s.raw) return parseNativeStmts(spec, s.raw);
  if (s.raw && !s.value && !s.expr) return parseNativeStmts(spec, s.raw);
  switch (s.kind) {
    case 'require':
    case 'precondition':
      return [{ k: 'require', expr: irExprToNative(spec, s.value, `${action} require`) }];
    case 'postcondition':
      return [{ k: 'require', expr: irExprToNative(spec, s.value, `${action} postcondition`) }];
    case 'assign': {
      const target = (s.target ?? '').replace(/\.\.\.$/, '').replace(/\[\.\.\.\]$/, '');
      const name = target.endsWith('[...]') ? target.slice(0, -5) : target.replace(/^this\./, '');
      if (!name) nativeFail(spec, `action ${action}: assignment with no target`);
      return [{
        k: 'assign',
        target: name,
        ...(s.targetIndex ? { index: irExprToNative(spec, s.targetIndex, `${action} index`) } : {}),
        value: irExprToNative(spec, s.value, `${action} assign ${name}`),
      }];
    }
    case 'let':
      if (!s.letName) nativeFail(spec, `action ${action}: let with no name`);
      return [{ k: 'let', name: s.letName, value: irExprToNative(spec, s.value, `${action} let`) }];
    case 'emit':
      return [{ k: 'emit', event: s.event ?? '' }];
    case 'return':
      return [{ k: 'return', expr: irExprToNative(spec, s.expr, `${action} return`) }];
    case 'if': {
      if (!s.expr) nativeFail(spec, `action ${action}: if statement was not lowered and has no raw text`);
      return [{
        k: 'if',
        cond: irExprToNative(spec, s.expr, `${action} if`),
        then: (s.thenBlock ?? []).flatMap(inner => lowerStmt(spec, inner, action)),
        else: (s.elseBlock ?? []).flatMap(inner => lowerStmt(spec, inner, action)),
      }];
    }
    default:
      nativeFail(spec, `action ${action}: unsupported statement ${s.kind}`);
  }
}

function collectRecords(astSpeck: SpeckNode, aliases: Map<string, string>): NativeRecord[] {
  const records: NativeRecord[] = [];
  for (const m of astSpeck.members) {
    if (m.type !== 'interface') continue;
    const iface = m as InterfaceNode;
    if (iface.kind === 'record' || (iface.fields && iface.fields.length > 0 && iface.kind !== 'enum')) {
      records.push({
        name: iface.name,
        fields: iface.fields.map(f => ({
          name: f.name,
          type: resolveType(astSpeck.name, f.type, records, aliases),
        })),
      });
    }
  }
  return records;
}

function collectEnums(aliases: Map<string, string>, astSpeck: SpeckNode): string[] {
  const out: string[] = [];
  for (const m of astSpeck.members) {
    if (m.type === 'interface' && (m as InterfaceNode).kind === 'enum') {
      for (const v of (m as InterfaceNode).methods) out.push(v.name);
    }
  }
  for (const [, rhs] of aliases) {
    if (rhs.includes('|')) {
      for (const part of rhs.split('|')) {
        const name = part.trim();
        if (/^[A-Za-z_]\w*$/.test(name)) out.push(name);
      }
    }
  }
  return out;
}

function resolveType(
  spec: string,
  t: TypeExpr,
  records: NativeRecord[],
  aliases: Map<string, string>,
): NativeType {
  if (t.type === 'primitive') return primType(spec, t.name ?? 'Unknown');
  if (t.type === 'set') return { k: 'set', elem: resolveType(spec, t.elementType ?? { type: 'primitive', name: 'Unknown' }, records, aliases) };
  if (t.type === 'list') return { k: 'list', elem: resolveType(spec, t.elementType ?? { type: 'primitive', name: 'Unknown' }, records, aliases) };
  if (t.type === 'map') {
    return {
      k: 'map',
      key: resolveType(spec, t.keyType ?? { type: 'primitive', name: 'Unknown' }, records, aliases),
      val: resolveType(spec, t.valueType ?? { type: 'primitive', name: 'Unknown' }, records, aliases),
    };
  }
  if (t.type === 'record') {
    const name = t.name ?? `Anon${records.length}`;
    if (!records.some(r => r.name === name) && t.fields) {
      records.push({ name, fields: t.fields.map(f => ({ name: f.name, type: resolveType(spec, f.type, records, aliases) })) });
    }
    return { k: 'record', name };
  }
  if (t.type === 'ident') {
    const name = t.name ?? 'Unknown';
    const opt = name.match(/^Option\((.+)\)$/);
    if (opt) return { k: 'option', of: resolveNamed(spec, opt[1], records, aliases) };
    return resolveNamed(spec, name, records, aliases);
  }
  nativeFail(spec, `unsupported type ${JSON.stringify(t)}`);
}

function resolveIrType(
  spec: string,
  t: { kind: string; primitive?: string; name?: string; elementType?: unknown; keyType?: unknown; valueType?: unknown },
  records: NativeRecord[],
  aliases: Map<string, string>,
): NativeType {
  if (t.kind === 'primitive') return primType(spec, t.primitive ?? 'Unknown');
  if (t.kind === 'ident') return resolveNamed(spec, t.name ?? 'Unknown', records, aliases);
  if (t.kind === 'set') return { k: 'set', elem: resolveIrType(spec, t.elementType as never, records, aliases) };
  if (t.kind === 'list') return { k: 'list', elem: resolveIrType(spec, t.elementType as never, records, aliases) };
  if (t.kind === 'map') {
    return {
      k: 'map',
      key: resolveIrType(spec, t.keyType as never, records, aliases),
      val: resolveIrType(spec, t.valueType as never, records, aliases),
    };
  }
  nativeFail(spec, `unsupported IR type ${t.kind}`);
}

function resolveNamed(spec: string, name: string, records: NativeRecord[], aliases: Map<string, string>): NativeType {
  if (records.some(r => r.name === name)) return { k: 'record', name };
  const alias = aliases.get(name);
  if (alias) {
    if (alias.includes('|')) return { k: 'str' };
    return resolveNamed(spec, alias.trim(), records, aliases);
  }
  if (name === 'Integer' || name === 'Nat' || name === 'Int' || name === 'Number' || name === 'NodeId') return { k: 'int' };
  if (name === 'Boolean' || name === 'Bool') return { k: 'bool' };
  if (name === 'String' || name === 'Value') return { k: 'str' };
  if (name === 'Bytes') return { k: 'bytes' };
  if (name === 'State') return { k: 'str' };
  // Undeclared named types used as records (Paxos Ballot, TwoPhaseCommit Message).
  if (!records.some(r => r.name === name)) records.push({ name, fields: [] });
  return { k: 'record', name };
}

function primType(spec: string, name: string): NativeType {
  if (name === 'Bool' || name === 'Boolean') return { k: 'bool' };
  if (name === 'Nat' || name === 'Int' || name === 'Integer' || name === 'Number') return { k: 'int' };
  if (name === 'String') return { k: 'str' };
  if (name === 'Bytes') return { k: 'bytes' };
  nativeFail(spec, `unsupported primitive type ${name}`);
}

function inferRecordsFromInits(records: NativeRecord[], vars: NativeVar[]): void {
  const visit = (e: NativeExpr) => {
    if (e.k === 'record') {
      // filled later when we know the target type
    }
    if (e.k === 'field') visit(e.target);
    if (e.k === 'index') { visit(e.target); visit(e.index); }
    if (e.k === 'unop') visit(e.expr);
    if (e.k === 'binop') { visit(e.left); visit(e.right); }
    if (e.k === 'call') e.args.forEach(visit);
    if (e.k === 'set') e.elems.forEach(visit);
    if (e.k === 'map') e.entries.forEach(en => { visit(en.key); visit(en.val); });
    if (e.k === 'record') e.fields.forEach(f => visit(f.val));
    if (e.k === 'forall') { visit(e.domain); visit(e.body); }
    if (e.k === 'if') { visit(e.cond); visit(e.then); if (e.else) visit(e.else); }
  };
  vars.forEach(v => visit(v.init));
  for (const rec of records) {
    if (rec.fields.length > 0) continue;
    // Leave empty; interpret/emit will fill from first record literal of that type.
  }
}

function readAliases(source: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of source.matchAll(/^\s*type\s+(\w+)\s*=\s*([^\n{]+)$/gm)) {
    out.set(m[1], m[2].replace(/\/\/.*$/, '').trim());
  }
  return out;
}

function flattenInv(expr: string): string {
  return expr.replace(/\/\/[^\n]*/g, ' ').replace(/\s+/g, ' ').trim();
}

function parseInvExpr(spec: string, source: string | undefined, name: string | undefined, expr: string): NativeExpr {
  const fromSource = source && name ? extractBlock(source, name) : undefined;
  const text = fromSource ?? expr;
  const raw = text.split('\n').map(line => line.replace(/\/\/.*$/, '').trim()).filter(Boolean);
  const parts: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    let line = raw[i];
    while (/\bforall\b/.test(line) && !line.includes(':') && i + 1 < raw.length) {
      i++;
      line += ' ' + raw[i];
    }
    if (line.endsWith(':') && i + 1 < raw.length) {
      i++;
      line += ' ' + raw[i];
    }
    parts.push(line);
  }
  if (parts.length <= 1) return parseNativeExpr(spec, flattenInv(parts[0] ?? text));
  const parsed = parts.map(p => parseNativeExpr(spec, p));
  return parsed.reduce((left, right) => ({ k: 'binop' as const, op: 'and', left, right }));
}

function extractBlock(source: string, name: string): string | undefined {
  const lines = source.split('\n');
  const start = lines.findIndex(l => new RegExp(`^\\s*(?:invariant|constraint)\\s+${name}\\b`).test(l));
  if (start < 0) return undefined;
  const body: string[] = [];
  const first = lines[start].replace(/^\s*(?:invariant|constraint)\s+\w+\s*:?\s*/, '').replace(/\{\s*$/, '').trim();
  if (first) body.push(first);
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*\}/.test(lines[i])) break;
    if (/^\s*(?:invariant|constraint|action|verify|agent|init|state)\b/.test(lines[i]) || /^\s*next\s*:/.test(lines[i])) break;
    body.push(lines[i]);
  }
  const text = body.join('\n').trim();
  return text || undefined;
}

function hasPrime(expr: string): boolean {
  return /[A-Za-z_]\w*'/.test(expr);
}

export function fillRecordFields(model: NativeModel): void {
  const names = new Map<string, NativeType>();
  for (const v of model.vars) names.set(v.name, v.type);
  for (const a of model.actions) for (const p of a.params) names.set(p.name, p.type);
  const consider = (typeName: string, expr: NativeExpr) => {
    const rec = model.records.find(r => r.name === typeName);
    if (!rec) return;
    if (expr.k === 'record') {
      for (const f of expr.fields) {
        const guessed = guessType(f.val, names);
        const existing = rec.fields.find(x => x.name === f.name);
        if (!existing) rec.fields.push({ name: f.name, type: guessed });
        else if (existing.type.k === 'int' && guessed.k !== 'int') existing.type = guessed;
      }
    }
  };
  const anonymous: NativeExpr[] = [];
  const walk = (e: NativeExpr, hint?: NativeType) => {
    if (e.k === 'record' && hint?.k === 'record') consider(hint.name, e);
    else if (e.k === 'record') anonymous.push(e);
    if (e.k === 'field') walk(e.target);
    if (e.k === 'index') { walk(e.target); walk(e.index); }
    if (e.k === 'unop') walk(e.expr);
    if (e.k === 'binop') { walk(e.left); walk(e.right); }
    if (e.k === 'call') e.args.forEach(a => walk(a));
    if (e.k === 'set') e.elems.forEach(x => walk(x, hint?.k === 'set' ? hint.elem : undefined));
    if (e.k === 'map') e.entries.forEach(en => { walk(en.key); walk(en.val, hint?.k === 'map' ? hint.val : undefined); });
    if (e.k === 'record') e.fields.forEach(f => walk(f.val));
    if (e.k === 'forall') { walk(e.domain); walk(e.body); }
    if (e.k === 'if') { walk(e.cond); walk(e.then); if (e.else) walk(e.else); }
  };
  for (const v of model.vars) walk(v.init, v.type);
  for (const a of model.actions) {
    for (const s of a.stmts) walkStmt(s, model, walk);
  }
  const empty = model.records.filter(r => r.fields.length === 0);
  if (empty.length === 1) {
    for (const lit of anonymous) consider(empty[0].name, lit);
  } else if (empty.length > 1) {
    for (const rec of empty) {
      for (const lit of anonymous) consider(rec.name, lit);
    }
  }
  for (const rec of model.records) {
    if (rec.fields.length === 0) {
      nativeFail(model.name, `record type "${rec.name}" has no fields (declare the record or use a record literal)`);
    }
  }
}

function walkStmt(s: NativeStmt, model: NativeModel, walk: (e: NativeExpr, hint?: NativeType) => void): void {
  const varType = (name: string) => model.vars.find(v => v.name === name)?.type;
  switch (s.k) {
    case 'require': walk(s.expr); break;
    case 'assign': {
      const t = varType(s.target);
      if (s.index) walk(s.index, t?.k === 'map' ? t.key : undefined);
      walk(s.value, s.index && t?.k === 'map' ? t.val : t);
      break;
    }
    case 'let': walk(s.value); break;
    case 'if':
      walk(s.cond);
      s.then.forEach(x => walkStmt(x, model, walk));
      s.else.forEach(x => walkStmt(x, model, walk));
      break;
    case 'forall':
      walk(s.domain);
      s.body.forEach(x => walkStmt(x, model, walk));
      break;
    case 'return': walk(s.expr); break;
    default: break;
  }
}

function guessType(e: NativeExpr, names?: Map<string, NativeType>): NativeType {
  if (e.k === 'bool') return { k: 'bool' };
  if (e.k === 'int') return { k: 'int' };
  if (e.k === 'str') return { k: 'str' };
  if (e.k === 'null') return { k: 'null' };
  if (e.k === 'ident' && names?.has(e.name)) return names.get(e.name)!;
  if (e.k === 'record') return { k: 'record', name: 'Anon' };
  return { k: 'int' };
}

function substLets(expr: NativeExpr, lets: Map<string, NativeExpr>): NativeExpr {
  if (expr.k === 'ident' && lets.has(expr.name)) return lets.get(expr.name)!;
  switch (expr.k) {
    case 'field': return { ...expr, target: substLets(expr.target, lets) };
    case 'index': return { ...expr, target: substLets(expr.target, lets), index: substLets(expr.index, lets) };
    case 'unop': return { ...expr, expr: substLets(expr.expr, lets) };
    case 'binop': return { ...expr, left: substLets(expr.left, lets), right: substLets(expr.right, lets) };
    case 'call': return { ...expr, args: expr.args.map(a => substLets(a, lets)) };
    case 'set': return { ...expr, elems: expr.elems.map(a => substLets(a, lets)) };
    case 'map': return { ...expr, entries: expr.entries.map(en => ({ key: substLets(en.key, lets), val: substLets(en.val, lets) })) };
    case 'record': return { ...expr, fields: expr.fields.map(f => ({ ...f, val: substLets(f.val, lets) })) };
    case 'forall': return { ...expr, domain: substLets(expr.domain, lets), body: substLets(expr.body, lets) };
    case 'if': return { ...expr, cond: substLets(expr.cond, lets), then: substLets(expr.then, lets), else: expr.else ? substLets(expr.else, lets) : null };
    default: return expr;
  }
}

function mapAsRecord(expr: Extract<NativeExpr, { k: 'map' }>): Extract<NativeExpr, { k: 'record' }> | null {
  if (!expr.entries.every(en => en.key.k === 'str')) return null;
  return { k: 'record', fields: expr.entries.map(en => ({ name: (en.key as Extract<NativeExpr, { k: 'str' }>).v, val: en.val })) };
}

function coerceExpr(expr: NativeExpr, hint: NativeType | undefined, records: NativeRecord[], vars: NativeVar[] = []): NativeExpr {
  switch (expr.k) {
    case 'map': {
      const mapped: NativeExpr = {
        k: 'map',
        entries: expr.entries.map(en => ({
          key: coerceExpr(en.key, hint?.k === 'map' ? hint.key : undefined, records, vars),
          val: coerceExpr(en.val, hint?.k === 'map' ? hint.val : undefined, records, vars),
        })),
      };
      if (hint?.k === 'record') {
        const rec = mapAsRecord(mapped as Extract<NativeExpr, { k: 'map' }>);
        if (!rec) nativeFail('coerce', 'record literal keys must be strings');
        return { k: 'record', fields: rec.fields.map(f => ({ ...f, val: coerceExpr(f.val, records.find(r => r.name === hint.name)?.fields.find(x => x.name === f.name)?.type, records, vars) })) };
      }
      return mapped;
    }
    case 'set':
      return { k: 'set', elems: expr.elems.map(el => coerceExpr(el, hint?.k === 'set' ? hint.elem : undefined, records, vars)) };
    case 'record':
      return { k: 'record', fields: expr.fields.map(f => ({ ...f, val: coerceExpr(f.val, undefined, records, vars) })) };
    case 'field': return { ...expr, target: coerceExpr(expr.target, undefined, records, vars) };
    case 'index': return { ...expr, target: coerceExpr(expr.target, undefined, records, vars), index: coerceExpr(expr.index, undefined, records, vars) };
    case 'unop': return { ...expr, expr: coerceExpr(expr.expr, undefined, records, vars) };
    case 'binop': {
      const membership = expr.op === 'in' || expr.op === '!in' || expr.op === 'notin' || expr.op === 'notIn';
      const rightName = membership && expr.right.k === 'ident' ? expr.right.name : undefined;
      const rightType = rightName ? vars.find(v => v.name === rightName)?.type : undefined;
      const leftHint = membership && rightType?.k === 'set' ? rightType.elem : hint;
      const rightHint = expr.op === 'union' || expr.op === 'diff' || expr.op === '\\' ? hint : undefined;
      return { ...expr, left: coerceExpr(expr.left, leftHint, records, vars), right: coerceExpr(expr.right, rightHint, records, vars) };
    }
    case 'call': return { ...expr, args: expr.args.map(a => coerceExpr(a, undefined, records, vars)) };
    case 'forall': return { ...expr, domain: coerceExpr(expr.domain, undefined, records, vars), body: coerceExpr(expr.body, undefined, records, vars) };
    case 'if': return { ...expr, cond: coerceExpr(expr.cond, undefined, records, vars), then: coerceExpr(expr.then, hint, records, vars), else: expr.else ? coerceExpr(expr.else, hint, records, vars) : null };
    default: return expr;
  }
}

function coerceLet(expr: NativeExpr, records: NativeRecord[], vars: NativeVar[]): NativeExpr {
  const coerced = coerceExpr(expr, undefined, records, vars);
  if (coerced.k !== 'map') return coerced;
  const rec = mapAsRecord(coerced);
  if (!rec) return coerced;
  const names = rec.fields.map(f => f.name);
  const match = records.find(r => names.every(n => r.fields.length === 0 || r.fields.some(f => f.name === n)));
  return match ? coerceExpr(coerced, { k: 'record', name: match.name }, records, vars) : coerced;
}

function coerceStmt(stmt: NativeStmt, vars: NativeVar[], records: NativeRecord[], locals: Map<string, NativeType>): NativeStmt {
  if (stmt.k === 'assign') {
    const t = vars.find(v => v.name === stmt.target)?.type ?? locals.get(stmt.target);
    const hint = stmt.index && t?.k === 'map' ? t.val : t;
    return { ...stmt, index: stmt.index ? coerceExpr(stmt.index, t?.k === 'map' ? t.key : undefined, records, vars) : undefined, value: coerceExpr(stmt.value, hint, records, vars) };
  }
  if (stmt.k === 'let') {
    const value = coerceLet(stmt.value, records, vars);
    if (value.k === 'record') {
      const rec = records.find(r => value.fields.every(f => r.fields.length === 0 || r.fields.some(x => x.name === f.name)));
      if (rec) locals.set(stmt.name, { k: 'record', name: rec.name });
    }
    return { ...stmt, value };
  }
  if (stmt.k === 'if') {
    return {
      ...stmt,
      cond: coerceExpr(stmt.cond, undefined, records, vars),
      then: stmt.then.map(s => coerceStmt(s, vars, records, new Map(locals))),
      else: stmt.else.map(s => coerceStmt(s, vars, records, new Map(locals))),
    };
  }
  if (stmt.k === 'forall') {
    return { ...stmt, domain: coerceExpr(stmt.domain, undefined, records, vars), body: stmt.body.map(s => coerceStmt(s, vars, records, new Map(locals))) };
  }
  if (stmt.k === 'require') return { ...stmt, expr: coerceExpr(stmt.expr, undefined, records, vars) };
  if (stmt.k === 'return') return { ...stmt, expr: coerceExpr(stmt.expr, undefined, records, vars) };
  return stmt;
}

function coerceActions(actions: NativeAction[], vars: NativeVar[], records: NativeRecord[]): void {
  for (const action of actions) {
    const locals = new Map<string, NativeType>();
    action.stmts = action.stmts.map(s => coerceStmt(s, vars, records, locals));
  }
}
