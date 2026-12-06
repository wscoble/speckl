// src/generators/z3-from-ir.ts
//
// IR-driven Z3 SMT-LIB2 generator. Consumes the IR's `formal_spec` facet
// (constraints, verifies) and `behavior` facet (state vars, init, actions).
//
// This is a focused translator for the IR's typed expression trees. The
// AST-based z3.ts still exists for the state-machine + transition parts
// that depend on raw-source re-parsing. The IR-based version is
// preferred for formal_spec because it walks typed trees — no string
// re-parsing, no brittle regex matching.
//
// Architecture:
//   - State variables → Z3 sort declarations and const declarations
//   - Constraints → Z3 assert statements
//   - Verifies → bounded model checking with N copies of state
//   - Expressions → walk IRExpr tree, emit SMT-LIB2
//
// The IR's IRExpr variants (IRBoolLit, IRIntLit, IRStringLit, IRIdent,
// IRBinOp, IRUnOp, IRCall, IRFieldAccess, IRIndexExpr) are translated
// directly. No string manipulation.

import * as fs from 'fs';
import * as path from 'path';
import { sanitizeSMT } from './smt-sanitize.js';
import { budgetKey, uncheckedBudget } from './budget-marker.js';
import { guardIr } from '../conservation.js';
import { obligationKey } from './obligation-key.js';
import {
  IR, IRSpeck, IRConstraint, IRVerify, IRStateVar, IRExpr, IRBinOp,
  IRFieldDef, IRTypeRef, IRBoolLit
} from '../ir/types.js';

export interface Z3FromIROptions {
  verifyDepth: number;
  /** Output directory. */
  outputDir: string;
}

const DEFAULT_OPTIONS = { verifyDepth: 10 };

/**
 * Generate Z3 SMT-LIB2 from an IR, focusing on the formal_spec facet.
 * The output includes:
 *   - Sort declarations for state variables
 *   - Constant declarations for state variables
 *   - Init assertions
 *   - One assert per constraint (the "always holds" invariants)
 *   - Bounded model checking for verifies (unrolled N times)
 */
export function generateZ3FromIR(ir: IR, options: Partial<Z3FromIROptions> = {}): void {
  guardIr('z3-ir', ir);
  const opts = { ...DEFAULT_OPTIONS, ...options };
  if (!opts.outputDir) {
    throw new Error('generateZ3FromIR requires outputDir');
  }

  for (const speck of ir.specks) {
    const raw = emitSMT(speck, opts.verifyDepth);
    const sanitized = sanitizeSMT(raw);
    const filename = path.join(opts.outputDir, `${speck.name}.ir.smt2`);
    fs.writeFileSync(filename, sanitized.text);
    if (sanitized.dropped.length > 0) {
      console.log(
        `  note: skipped ${sanitized.dropped.length} untranslatable form(s) in ${speck.name}.ir.smt2`
      );
    }
    console.log(`Generated Z3 (from IR): ${filename}`);
  }
  // The IR backend does not unroll transitions, so a domain budget is
  // declared unchecked here. The AST backend proves it, or leaves its own
  // unchecked marker when the tick cannot be lowered. No budget, no file.
  for (const domain of ir.domains ?? []) {
    if (domain.budgetPerTick === undefined) continue;
    const filename = path.join(opts.outputDir, `${domain.name}.budget.ir.smt2`);
    fs.writeFileSync(filename, uncheckedBudget(
      budgetKey(domain.name),
      'IR backend does not unroll transitions; proof delegated to the AST backend',
    ));
    console.log(`Generated Z3 (from IR): ${filename}`);
  }
}

/** True if the expression tree contains a parse-failure placeholder. */
export function containsParseFailure(e: IRExpr): boolean {
  if (e.kind === 'bool_lit' && (e as IRBoolLit).parseFailed) return true;
  const kids: IRExpr[] = [];
  const node = e as unknown as Record<string, unknown>;
  for (const key of ['left', 'right', 'operand', 'target', 'index']) {
    if (node[key]) kids.push(node[key] as IRExpr);
  }
  if (node['args']) kids.push(...(node['args'] as IRExpr[]));
  return kids.some(containsParseFailure);
}

/**
 * Source text of the first parse-failure placeholder in the tree, flattened to
 * one line for an SMT comment, or '' when none carries its source.
 */
export function parseFailureSource(e: IRExpr): string {
  if (e.kind === 'bool_lit' && (e as IRBoolLit).parseFailed) {
    return ((e as IRBoolLit).source ?? '').replace(/\s+/g, ' ').trim();
  }
  const node = e as unknown as Record<string, unknown>;
  const kids: IRExpr[] = [];
  for (const key of ['left', 'right', 'operand', 'target', 'index']) {
    if (node[key]) kids.push(node[key] as IRExpr);
  }
  if (node['args']) kids.push(...(node['args'] as IRExpr[]));
  for (const k of kids) {
    const src = parseFailureSource(k);
    if (src) return src;
  }
  return '';
}

/** Collect all named (ident) type references in a type tree. */
function collectIdentTypeNames(t: IRTypeRef): string[] {
  const names: string[] = [];
  if (t.kind === 'ident' && t.name) {
    names.push(t.name);
  } else if (t.kind === 'list' || t.kind === 'set') {
    if (t.elementType) names.push(...collectIdentTypeNames(t.elementType));
  } else if (t.kind === 'map') {
    if (t.keyType) names.push(...collectIdentTypeNames(t.keyType));
    if (t.valueType) names.push(...collectIdentTypeNames(t.valueType));
  }
  return names;
}

/**
 * Map of state-variable name → its record sort name, used by translateExpr
 * to resolve field accesses on record-typed state variables to datatype
 * accessors (`(Record_field var)`) instead of the array-style select.
 * Set at the start of emitSMT for the speck being translated.
 */
let currentRecordOfVar: Map<string, string> = new Map();

function emitSMT(speck: IRSpeck, verifyDepth: number): string {
  const lines: string[] = [];
  lines.push(`; SMT-LIB2 generated from Speckl IR for ${speck.name}`);
  lines.push(`; Speckl v0.3 — IR-driven Z3 backend`);
  lines.push(';');

  // 1. Declare sorts for state variables and types
  lines.push('; --- Sorts ---');
  const stateVars = speck.facets.behavior.stateVars;

  const recordTypes = collectRecordTypes(speck);
  const knownRecordNames = new Set(recordTypes.keys());

  // Collect every named (ident) type referenced by state variables AND by
  // record fields — nested references like `Term` inside `LogEntry` need
  // declarations too. Non-record idents become uninterpreted sorts; garbage
  // (unparseable inline types) is left for the sanitizer to skip.
  const aliasNames = new Set<string>();
  const isBuiltinSort = (id: string) =>
    ['Int', 'Bool', 'Real', 'String', 'Array', 'Seq', 'Set', 'Nat', 'Integer'].includes(id);
  for (const v of stateVars) {
    for (const name of collectIdentTypeNames(v.type)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !knownRecordNames.has(name) && !isBuiltinSort(name)) {
        aliasNames.add(name);
      }
    }
  }
  for (const [, fields] of recordTypes) {
    for (const sortText of fields.values()) {
      for (const id of sortText.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []) {
        if (!isBuiltinSort(id) && !knownRecordNames.has(id)) {
          aliasNames.add(id);
        }
      }
    }
  }

  // Declaration order matters: alias sorts must precede the datatypes that
  // reference them, and both must precede the constants that use them.
  // Datatypes may reference each other (BuildStep → EnvVar → EnvVarSource),
  // so emit them in dependency order: repeatedly emit datatypes whose field
  // sorts are all already declared.
  for (const name of aliasNames) {
    lines.push(`(declare-sort ${name} 0)`);
  }
  const knownSortNames = new Set<string>(['Int', 'Bool', 'Real', 'String', 'Array', 'Seq', 'Set', ...aliasNames]);
  // Collection constructor constants (X.empty sugar) — unconstrained Ints;
  // present so `Map.empty` / `List.empty` references resolve.
  lines.push('(declare-const speckl_empty_Map Int)');
  lines.push('(declare-const speckl_empty_List Int)');
  lines.push('(declare-const speckl_empty_Set Int)');
  const pending = [...recordTypes.entries()];
  let progress = true;
  while (pending.length > 0 && progress) {
    progress = false;
    for (let i = pending.length - 1; i >= 0; i--) {
      const [name, fields] = pending[i];
      const sortIds = [...fields.values()].flatMap(s => s.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []);
      const allKnown = sortIds.every(id => knownSortNames.has(id));
      if (!allKnown) continue;
      lines.push(`(declare-datatypes ((${name} 0)) ((${mkConstructor(name, fields)})))`);
      knownSortNames.add(name);
      pending.splice(i, 1);
      progress = true;
    }
  }
  // Datatypes with unresolvable dependencies — declare the missing sorts as
  // opaque, then emit; the sanitizer drops anything still invalid.
  const leftoverSorts = new Set<string>();
  for (const [, fields] of pending) {
    for (const sortText of fields.values()) {
      for (const id of sortText.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []) {
        if (!['Int', 'Bool', 'Real', 'String', 'Array', 'Seq', 'Set', 'Nat', 'Integer'].includes(id) && !knownSortNames.has(id)) {
          leftoverSorts.add(id);
        }
      }
    }
  }
  for (const id of leftoverSorts) {
    lines.push(`(declare-sort ${id} 0)`);
    knownSortNames.add(id);
  }
  for (const [name, fields] of pending) {
    lines.push(`(declare-datatypes ((${name} 0)) ((${mkConstructor(name, fields)})))`);
  }
  for (const v of stateVars) {
    lines.push(`(declare-const ${v.name} ${z3Sort(v.type)})`);
    // Record-typed state vars register for field-accessor translation.
    const sort = z3Sort(v.type);
    if (recordTypes.has(sort)) {
      currentRecordOfVar.set(v.name, sort);
    }
  }

  // 2. Declarative specs (v0.2 style) have no state block — their constraints
  // range over input/output fields. Declare those as free constants so the
  // formal contract is checkable.
  const formal = speck.facets.formal_spec;
  const ioFields = [...formal.inputs, ...formal.outputs];
  if (ioFields.length > 0) {
    lines.push('');
    lines.push('; --- Inputs / Outputs (declarative spec free variables) ---');
    for (const f of ioFields) {
      lines.push(`(declare-const ${f.name} ${z3Sort(f.type)})`);
    }
  }

  lines.push('');

  // 3. Init assertions
  lines.push('; --- Init ---');
  // Returns the line to emit (an assert or a named skip comment); null is
  // never returned, so the caller can push unconditionally.
  const emitInitEquality = (assign: { target: string; expr: IRExpr }): string => {
    // Skip parse-failure placeholders (bool_lit false emitted by parseExprSafe
    // when the source expression couldn't be parsed - already reported as a
    // warning diagnostic). Asserting them would make the spec spuriously UNSAT.
    if (containsParseFailure(assign.expr)) {
      const src = parseFailureSource(assign.expr);
      return `; skipped init ${assign.target}: expression failed to parse${src ? `: ${src}` : ''}`;
    }
    let translated = translateExpr(assign.expr);
    if (translated === SPECKL_EMPTY_SEQ_MARKER) {
      // Zero-element list literal: resolve (as seq.empty (Seq Elem)) from the
      // target's declared element type, or skip with a reason when the
      // element sort cannot be determined.
      const listVar = stateVars.find((v) => v.name === assign.target);
      const elemSort = listVar && listVar.type.kind === 'list'
        ? z3Sort(listVar.type.elementType || { kind: 'primitive', primitive: 'Unknown' })
        : undefined;
      if (elemSort) {
        translated = `(as seq.empty (Seq ${elemSort}))`;
      } else {
        return `; skipped init ${assign.target}: zero-element list literal has no inferable element sort`;
      }
    }
    return `(assert (= ${assign.target} ${translated}))`;
  };
  for (const assign of speck.facets.behavior.init) {
    lines.push(emitInitEquality(assign));
  }
  // `name == expr` init lines are step-0 constraints, not assignments.
  // They constrain the initial state the same way, so they are asserted
  // here too (GRE-1294: they used to be dropped, leaving the initial state
  // unconstrained and every proof green).
  for (const assign of speck.facets.behavior.initAssertions ?? []) {
    lines.push(emitInitEquality(assign));
  }

  lines.push('');

  // 4. Constraints (the "always holds" invariants)
  lines.push('; --- Invariants (formal_spec.constraints) ---');
  for (const c of speck.facets.formal_spec.constraints) {
    // Skip expressions containing parse-failure placeholders — asserting
    // them would make the spec spuriously UNSAT.
    if (containsParseFailure(c.expr)) {
      const src = parseFailureSource(c.expr);
      lines.push(`; skipped constraint${c.name ? ` ${c.name}` : ''}: expression failed to parse${src ? `: ${src}` : ''}`);
      continue;
    }
    const label = c.name ? ` ; ${c.name}` : '';
    lines.push(`(assert ${translateExpr(c.expr)})${label}`);
  }

  lines.push('');

  // 5. Verifies. This backend does not unroll actions, so it cannot prove a
  // verify block. Each one is declared as an unchecked obligation instead of
  // being asserted as a stuttering trace (which proved nothing) or silently
  // dropped. The verifier fails a spec unless another backend (the AST Z3
  // generator) proves every obligation declared here.
  if (speck.facets.formal_spec.verifies.length > 0) {
    lines.push(`; --- Verifies (depth=${verifyDepth}) ---`);
    for (const [i, v] of speck.facets.formal_spec.verifies.entries()) {
      const reason = containsParseFailure(v.temporalExpr)
        ? 'expression failed to parse'
        : 'IR backend does not unroll transitions; proof delegated to the AST backend';
      lines.push(`; speckl-unchecked: ${obligationKey(v.name, i)}: ${reason}`);
    }
  }

  // 6. Check sat
  lines.push('');
  lines.push('; --- Check ---');
  // Init + constraints are asserted positively:
  // sat means the spec is internally consistent, unsat means contradictory
  // constraints (or a generator bug).
  lines.push('; speckl-expect: sat');
  lines.push('(check-sat)');

  return lines.join('\n') + '\n';
}

/**
 * Translate an IR expression tree to SMT-LIB2 s-expression form.
 * Walks the tree directly — no string manipulation.
 */
interface TranslateOpts {
  /** State-variable names that should receive the suffix (BMC step unrolling). */
  stateVars?: Set<string>;
  /** Suffix appended to state-variable identifiers, e.g. `_3`. */
  suffix?: string;
  /** Rename identifiers at emission (SMT reserved-word collision avoidance). */
  rename?: (name: string) => string;
  /**
   * List variables with a known element sort (name-to-element sort), used to
   * lower member `length` when the consuming list model is not Seq.
   */
  lengthElemSorts?: Map<string, string>;
  /**
   * True when the consuming backend models lists as (Array Int T) - the AST
   * Z3 backend - in which case member `length` emits the declared per-sort
   * speckl_len function and Seq constructors are unavailable. Default
   * (false) is the IR-driven backend's Seq list model.
   */
  lengthOnArray?: boolean;
}

/** Placeholder for a zero-element list literal; resolvable only where the
 *  target's element sort is known (init assignment emitters). */
export const SPECKL_EMPTY_SEQ_MARKER = '__speckl_empty_seq__';

/**
 * Translate an IR expression tree to SMT-LIB2 s-expression form.
 * Walks the tree directly - no string manipulation.
 * opts suffices state-variable references for per-step BMC instances.
 */
export function translateExpr(expr: IRExpr, opts: TranslateOpts = {}): string {
  switch (expr.kind) {
    case 'bool_lit':
      return expr.value ? 'true' : 'false';
    case 'int_lit':
      return String(expr.value);
    case 'float_lit':
      return String(expr.value);
    case 'string_lit':
      return `"${expr.value.replace(/"/g, '""')}"`;
    case 'ident': {
      const name = opts.rename ? opts.rename(expr.name) : expr.name;
      return opts.suffix && opts.stateVars?.has(name) ? `${name}${opts.suffix}` : name;
    }
    case 'field': {
      // Collection constructor sugar: Map.empty / List.empty / Set.empty —
      // translate to a pre-declared constant (see header declarations).
      if (expr.target.kind === 'ident' && expr.field === 'empty') {
        return `speckl_empty_${expr.target.name}`;
      }
      // Field access on a record-typed state variable → datatype accessor
      // `(Record_field target)`. Datatype fields are qualified with the
      // constructor name (see mkConstructor).
      if (expr.target.kind === 'ident' && currentRecordOfVar.has(expr.target.name)) {
        const record = currentRecordOfVar.get(expr.target.name)!;
        return `(${record}_${expr.field} ${expr.target.name})`;
      }
      // Member `length` on a Seq list state variable lowers to (seq.len v).
      // The default IR-driven list model is Seq; backends with a different
      // list model (the AST Z3 backend's (Array Int T)) pass opts.
      // lengthElemSorts/lengthOnArray so this case emits their length form.
      if (expr.field === 'length' && expr.target.kind === 'ident') {
        const vname = opts.rename ? opts.rename(expr.target.name) : expr.target.name;
        if (opts.lengthElemSorts?.has(vname)) {
          const target = opts.suffix && opts.stateVars?.has(vname) ? `${vname}${opts.suffix}` : vname;
          return opts.lengthOnArray
            ? `(speckl_len_${opts.lengthElemSorts.get(vname)} ${target})`
            : `(seq.len ${target})`;
        }
      }
      // Field access - only valid on record sorts; emit as a select
      return `(select ${translateExpr(expr.target, opts)} "${expr.field}")`;
    }
    case 'index':
      return `(select ${translateExpr(expr.target, opts)} ${translateExpr(expr.index, opts)})`;
    case 'binop':
      return translateBinOp(expr, opts);
    case 'unop':
      return translateUnOp(expr, opts);
    case 'call':
      return translateCall(expr, opts);
    default:
      return 'undefined';
  }
}

function translateBinOp(expr: IRBinOp, opts: TranslateOpts = {}): string {
  const op = expr.op;
  const l = translateExpr(expr.left, opts);
  const r = translateExpr(expr.right, opts);
  switch (op) {
    case '+': return `(+ ${l} ${r})`;
    case '-': return `(- ${l} ${r})`;
    case '*': return `(* ${l} ${r})`;
    case '/': return `(div ${l} ${r})`;
    case '%': return `(mod ${l} ${r})`;
    case '==': return `(= ${l} ${r})`;
    case '!=': return `(not (= ${l} ${r}))`;
    case '<': return `(< ${l} ${r})`;
    case '<=': return `(<= ${l} ${r})`;
    case '>': return `(> ${l} ${r})`;
    case '>=': return `(>= ${l} ${r})`;
    case '&&': return `(and ${l} ${r})`;
    case '||': return `(or ${l} ${r})`;
    case 'in': return `(contains ${r} ${l})`;
    default: return `(${op} ${l} ${r})`;
  }
}

function translateUnOp(expr: { op: string; operand: IRExpr }, opts: TranslateOpts = {}): string {
  const inner = translateExpr(expr.operand, opts);
  switch (expr.op) {
    case '!': return `(not ${inner})`;
    case '-': return `(- ${inner})`;
    default: return `(${expr.op} ${inner})`;
  }
}

function translateCall(expr: { fn: string; args: IRExpr[] }, opts: TranslateOpts = {}): string {
  // List literals ["a", "b"] lower to Array(...) call nodes (expr/parser.ts).
  // A bare (Array ...) application is invalid SMT-LIB2 (Array is a
  // parameterized sort, not a function). Under the Seq list model the literal
  // is built element by element; under the AST backend's (Array Int T) list
  // model a literal needs element-sort context this node does not carry.
  if (expr.fn === 'Array') {
    if (opts.lengthOnArray) {
      throw new Error('list literal unsupported in the array-list Z3 backend (no element-sort context)');
    }
    const elems = expr.args.map((a) => translateExpr(a, opts));
    if (elems.length === 0) {
      // Element sort is undecidable without assignment context; emit a marker
      // the init emitter resolves (or explicitly skips) using the target type.
      return SPECKL_EMPTY_SEQ_MARKER;
    }
    if (elems.length === 1) return `(seq.unit ${elems[0]})`;
    return `(seq.++ ${elems.map((e) => `(seq.unit ${e})`).join(' ')})`;
  }
  const args = expr.args.map((a) => translateExpr(a, opts)).join(' ');
  // implies is SpeckDL sugar for SMT-LIB2's right-leaning implication
  if (expr.fn === 'implies' && args) return `(=> ${args})`;
  return `(${expr.fn} ${args})`;
}

/**
 * Map an IR type to a Z3 sort.
 * Records → (Record name)
 * Lists → (Seq ElemType)
 * Maps → (Array KeyType ValueType)
 * Primitives → Int, Real, Bool, String
 */
function z3Sort(t: IRTypeRef): string {
  if (t.nullable) {
    // Optional<T> in SMT is (Option T) — for simplicity, lift the underlying
    return z3Sort({ ...t, nullable: false });
  }
  if (t.kind === 'primitive') {
    switch (t.primitive) {
      case 'String': return 'String';
      case 'Nat':
      case 'Int': return 'Int';
      case 'Real': return 'Real';
      case 'Bool': return 'Bool';
      case 'Bytes': return 'String';  // bytes as String
      case 'Date': return 'String';   // ISO 8601 as String
      default: return 'String';
    }
  }
  if (t.kind === 'list' || t.kind === 'set') {
    return `(Seq ${z3Sort(t.elementType || { kind: 'primitive', primitive: 'Unknown' })})`;
  }
  if (t.kind === 'map') {
    return `(Array ${z3Sort(t.keyType || { kind: 'primitive', primitive: 'String' })} ${z3Sort(t.valueType || { kind: 'primitive', primitive: 'Unknown' })})`;
  }
  if (t.kind === 'ident') {
    const name = t.name || 'Unknown';
    // Primitive-named idents (from unresolved unions) map to builtin sorts.
    if (name === 'Nat' || name === 'Integer') return 'Int';
    if (['Bool', 'Real', 'String'].includes(name)) return name;
    return name;
  }
  return 'Unknown';
}

/**
 * Collect record-type definitions from the IR for sort declarations.
 * Returns Map<typeName, Map<fieldName, fieldTypeStr>>
 */
function collectRecordTypes(speck: IRSpeck): Map<string, Map<string, string>> {
  const result = new Map<string, Map<string, string>>();
  for (const [name, type] of speck.facets.typed_schema.types) {
    if (type.kind === 'record') {
      const fields = new Map<string, string>();
      for (const f of type.fields) {
        fields.set(f.name, z3Sort(f.type));
      }
      result.set(name, fields);
    }
  }
  return result;
}

function mkConstructor(name: string, fields: Map<string, string>): string {
  const parts: string[] = [`(mk-${name}`];
  for (const [fname, ftype] of fields) {
    // Qualify field names with the constructor name — datatype accessors share
    // a global namespace in SMT, and unqualified names like `totalDelay` would
    // collide with free constants of the same name (ambiguous reference).
    parts.push(`(${name}_${fname} ${ftype})`);
  }
  parts.push(')');
  return parts.join(' ');
}
