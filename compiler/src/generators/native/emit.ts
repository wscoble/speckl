// Emit C tables, a C core, ABI header, model.json, and a container recipe.
// The LLVM core is produced at build time by compiling the C core with
// clang -S -emit-llvm, then linked with the X-macro tables under LTO.

import type { NativeExpr, NativeModel, NativeStmt, NativeType } from './types.js';
import { MAX_PARAMS } from './types.js';
import { nativeFail } from './error.js';

export interface NativeSources {
  files: Record<string, string>;
}

export function emitNative(model: NativeModel): NativeSources {
  if (model.strings.length > model.caps.str) {
    nativeFail(model.name, `string table has ${model.strings.length} entries; SPECKL_STR_CAP is ${model.caps.str}`);
  }
  if (model.invariants.length > 32) {
    nativeFail(model.name, `DST supports at most 32 invariants; this spec has ${model.invariants.length}`);
  }
  if (model.actions.length > 64) {
    nativeFail(model.name, `DST supports at most 64 actions; this spec has ${model.actions.length}`);
  }
  for (const action of model.actions) {
    if (action.params.length > MAX_PARAMS) {
      nativeFail(model.name, `action ${action.name} has ${action.params.length} parameters; SPECKL_MAX_PARAMS is ${MAX_PARAMS}`);
    }
  }
  const files: Record<string, string> = {};
  files['speckl_abi.h'] = emitAbi(model);
  files[`${model.name}_tables.h`] = emitTablesH(model);
  files[`${model.name}_tables.c`] = emitTablesC(model);
  files[`${model.name}_core.c`] = emitCore(model);
  files['model.json'] = JSON.stringify(model, null, 2) + '\n';
  files['Dockerfile'] = emitDockerfile(model);
  files['speckl_config.h'] = emitConfig();
  return { files };
}

function emitAbi(m: NativeModel): string {
  const lines: string[] = [];
  lines.push('/* Generated ABI. Shared by tables, LLVM core, and runtime. */');
  lines.push('#pragma once');
  lines.push('#include <stdint.h>');
  lines.push('#include <stddef.h>');
  lines.push(`#define SPECKL_SPEC_NAME "${m.name}"`);
  lines.push(`#define SPECKL_NAT_CAP ${m.caps.nat}`);
  lines.push(`#define SPECKL_ASSOC_CAP ${m.caps.assoc}`);
  lines.push(`#define SPECKL_LIST_CAP ${m.caps.list}`);
  lines.push(`#define SPECKL_STR_CAP ${m.caps.str}`);
  lines.push('typedef struct SpecklOption { uint8_t has; int64_t val; } SpecklOption;');
  lines.push('typedef struct SpecklList { uint32_t len; int64_t items[SPECKL_LIST_CAP]; } SpecklList;');
  lines.push('typedef struct SpecklAssocSlot { uint8_t used; int64_t key; int64_t val; } SpecklAssocSlot;');
  lines.push('typedef struct SpecklAssocMap { uint32_t len; SpecklAssocSlot slots[SPECKL_ASSOC_CAP]; } SpecklAssocMap;');
  lines.push('typedef struct SpecklAssocSet { uint32_t len; int64_t keys[SPECKL_ASSOC_CAP]; } SpecklAssocSet;');
  lines.push(`#define SPECKL_MAX_PARAMS ${MAX_PARAMS}`);
  lines.push('#define SPECKL_OK 0');
  lines.push('#define SPECKL_REFUSED 1');
  lines.push('#define SPECKL_UNKNOWN_ACTION 2');
  lines.push('#define SPECKL_BAD_ARGS 3');
  lines.push('#define SPECKL_OUT_OF_BOUNDS 4');
  for (const rec of m.records) {
    lines.push(`typedef struct ${cIdent(rec.name)} {`);
    for (const f of rec.fields) lines.push(`  ${cType(f.type, m)} ${cIdent(f.name)};`);
    lines.push(`} ${cIdent(rec.name)};`);
    lines.push(`typedef struct SpecklRecSet_${cIdent(rec.name)} { uint32_t len; ${cIdent(rec.name)} items[SPECKL_ASSOC_CAP]; } SpecklRecSet_${cIdent(rec.name)};`);
  }
  lines.push('typedef struct SpecklState {');
  for (const v of m.vars) lines.push(`  ${cField(v.type, v.name, m)};`);
  lines.push('} SpecklState;');
  lines.push('typedef struct SpecklEvent {');
  lines.push('  uint32_t action;');
  lines.push('  uint32_t nargs;');
  lines.push('  int64_t args[SPECKL_MAX_PARAMS];');
  lines.push('} SpecklEvent;');
  lines.push('void speckl_init(SpecklState *s);');
  lines.push('int32_t speckl_step_checked(SpecklState *s, uint32_t action, const int64_t *args, uint32_t nargs, int64_t *ret);');
  lines.push('int32_t speckl_step_release(SpecklState *s, uint32_t action, const int64_t *args, uint32_t nargs, int64_t *ret);');
  lines.push('uint64_t speckl_step_many(SpecklState *s, const SpecklEvent *ev, uint64_t n, int release);');
  lines.push('int32_t speckl_invariant(const SpecklState *s);');
  lines.push('uint32_t speckl_invariant_count(void);');
  lines.push('const char *speckl_invariant_name(uint32_t i);');
  lines.push('int32_t speckl_invariant_at(const SpecklState *s, uint32_t i);');
  lines.push('uint32_t speckl_action_count(void);');
  lines.push('const char *speckl_action_name(uint32_t i);');
  lines.push('uint32_t speckl_action_arity(uint32_t i);');
  lines.push('int32_t speckl_action_id(const char *name);');
  lines.push('uint32_t speckl_intern(const char *s);');
  lines.push('const char *speckl_string(uint32_t id);');
  lines.push('void speckl_canon(const SpecklState *s, char *buf, size_t n);');
  lines.push('void speckl_state_json(const SpecklState *s, char *buf, size_t n);');
  lines.push('int32_t speckl_bridge_step(SpecklState *s, uint32_t action, const int64_t *args, uint32_t nargs, int64_t *ret, int32_t *invariant);');
  lines.push('#define SPECKL_INIT speckl_init');
  lines.push('#define SPECKL_INVARIANT speckl_invariant');
  lines.push('#ifdef SPECKL_RELEASE');
  lines.push('#define SPECKL_STEP speckl_step_release');
  lines.push('#else');
  lines.push('#define SPECKL_STEP speckl_step_checked');
  lines.push('#endif');
  lines.push('#ifdef SPECKL_RELEASE');
  lines.push('#define SPECKL_STEP_MANY(s, ev, n) speckl_step_many((s), (ev), (n), 1)');
  lines.push('#else');
  lines.push('#define SPECKL_STEP_MANY(s, ev, n) speckl_step_many((s), (ev), (n), 0)');
  lines.push('#endif');
  return lines.join('\n') + '\n';
}

function emitTablesH(m: NativeModel): string {
  const U = m.name.toUpperCase();
  const lines: string[] = [];
  lines.push(`/* X-macro tables for ${m.name} */`);
  lines.push(`#define ${U}_ACTIONS(X) \\`);
  m.actions.forEach((a, i) => {
    lines.push(`  X(${i}, ${a.name}, ${a.params.length})${i + 1 < m.actions.length ? ' \\' : ''}`);
  });
  lines.push(`#define ${U}_STRINGS(X) \\`);
  m.strings.forEach((s, i) => {
    lines.push(`  X(${i}, ${JSON.stringify(s)})${i + 1 < m.strings.length ? ' \\' : ''}`);
  });
  if (m.strings.length === 0) lines.push('  /* none */');
  lines.push(`#define ${U}_INVARIANTS(X) \\`);
  m.invariants.forEach((inv, i) => {
    lines.push(`  X(${i}, ${inv.name})${i + 1 < m.invariants.length ? ' \\' : ''}`);
  });
  if (m.invariants.length === 0) lines.push('  /* none */');
  lines.push(`_Static_assert(${m.actions.length} >= 1, "${m.name}: action table empty");`);
  lines.push(`_Static_assert(${m.caps.nat} >= 1, "${m.name}: NAT_CAP");`);
  return lines.join('\n') + '\n';
}

function emitTablesC(m: NativeModel): string {
  return `#include "speckl_abi.h"\n#include "${m.name}_tables.h"\n` +
    `/* Tables are consumed by the runtime through the ABI functions in the core. */\n` +
    `const char speckl_tables_anchor = 0;\n`;
}

function emitConfig(): string {
  return `/* Default 12-factor config. Flags override env. */
#pragma once
#define SPECKL_DEFAULT_PORT 8080
#define SPECKL_EX_CONFIG 78
`;
}

function emitDockerfile(m: NativeModel): string {
  return `# Static musl native binary for ${m.name}, scratch image.
FROM debian:trixie-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends clang llvm musl-tools gcc make \\
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY . /src
RUN clang -O2 -c ${m.name}_core.c -o core.o && clang -O2 -c ${m.name}_tables.c -o tables.o \\
    && musl-gcc -static -O2 -o /${m.name.toLowerCase()} speckl_app.c speckl_http.c speckl_http_bind.c vendor/picohttpparser.c ${m.name}_core.c ${m.name}_tables.c -I. -Ivendor
RUN strip /${m.name.toLowerCase()} || true

FROM scratch
COPY --from=build /${m.name.toLowerCase()} /${m.name.toLowerCase()}
ENV PORT=8080
EXPOSE 8080
USER 65532:65532
ENTRYPOINT ["/${m.name.toLowerCase()}"]
CMD ["--listen"]
`;
}

function emitCore(m: NativeModel): string {
  const g = new CGen(m);
  return g.emit();
}

class CGen {
  m: NativeModel;
  tmp = 0;
  lines: string[] = [];
  trapLabel = 'trap';
  refuseLabel = 'refuse';
  release = false;
  inStep = false;
  constructor(m: NativeModel) { this.m = m; }

  emit(): string {
    const L = this.lines;
    L.push('#include "speckl_abi.h"');
    L.push(`#include "${this.m.name}_tables.h"`);
    L.push('#include <string.h>');
    L.push('#include <stdio.h>');
    L.push('#include <stdlib.h>');
    L.push('');
    L.push('static void speckl_init_trap(void) {');
    L.push('  fprintf(stderr, "native init overflow\\n");');
    L.push('  abort();');
    L.push('}');
    L.push('static int speckl_assoc_map_put(SpecklAssocMap *m, int64_t key, int64_t val) {');
    L.push('  for (uint32_t i = 0; i < m->len; i++) if (m->slots[i].used && m->slots[i].key == key) { m->slots[i].val = val; return 1; }');
    L.push('  if (m->len >= SPECKL_ASSOC_CAP) return 0;');
    L.push('  m->slots[m->len].used = 1; m->slots[m->len].key = key; m->slots[m->len].val = val; m->len++;');
    L.push('  return 1;');
    L.push('}');
    L.push('static int64_t speckl_assoc_map_get(const SpecklAssocMap *m, int64_t key) {');
    L.push('  for (uint32_t i = 0; i < m->len; i++) if (m->slots[i].used && m->slots[i].key == key) return m->slots[i].val;');
    L.push('  return 0;');
    L.push('}');
    L.push('static int speckl_assoc_map_has(const SpecklAssocMap *m, int64_t key) {');
    L.push('  for (uint32_t i = 0; i < m->len; i++) if (m->slots[i].used && m->slots[i].key == key) return 1;');
    L.push('  return 0;');
    L.push('}');
    L.push('static void speckl_assoc_map_del(SpecklAssocMap *m, int64_t key) {');
    L.push('  for (uint32_t i = 0; i < m->len; i++) if (m->slots[i].used && m->slots[i].key == key) { m->slots[i] = m->slots[m->len - 1]; m->len--; return; }');
    L.push('}');
    L.push('static int speckl_assoc_set_add(SpecklAssocSet *s, int64_t key) {');
    L.push('  for (uint32_t i = 0; i < s->len; i++) if (s->keys[i] == key) return 1;');
    L.push('  if (s->len >= SPECKL_ASSOC_CAP) return 0;');
    L.push('  s->keys[s->len++] = key;');
    L.push('  return 1;');
    L.push('}');
    L.push('static int speckl_assoc_set_has(const SpecklAssocSet *s, int64_t key) {');
    L.push('  for (uint32_t i = 0; i < s->len; i++) if (s->keys[i] == key) return 1;');
    L.push('  return 0;');
    L.push('}');
    L.push('static void speckl_assoc_set_del(SpecklAssocSet *s, int64_t key) {');
    L.push('  for (uint32_t i = 0; i < s->len; i++) if (s->keys[i] == key) { s->keys[i] = s->keys[s->len - 1]; s->len--; return; }');
    L.push('}');
    for (const rec of this.m.records) {
      const n = cIdent(rec.name);
      const eq = rec.fields.map(f => `a.${cIdent(f.name)} == b.${cIdent(f.name)}`).join(' && ') || '1';
      L.push(`static int speckl_eq_${n}(${n} a, ${n} b) { return ${eq}; }`);
      L.push(`static int speckl_recset_has_${n}(const SpecklRecSet_${n} *s, ${n} x) {`);
      L.push(`  for (uint32_t i = 0; i < s->len; i++) if (speckl_eq_${n}(s->items[i], x)) return 1;`);
      L.push('  return 0;');
      L.push('}');
      L.push(`static int speckl_recset_add_${n}(SpecklRecSet_${n} *s, ${n} x) {`);
      L.push(`  if (speckl_recset_has_${n}(s, x)) return 1;`);
      L.push('  if (s->len >= SPECKL_ASSOC_CAP) return 0;');
      L.push('  s->items[s->len++] = x;');
      L.push('  return 1;');
      L.push('}');
    }
    L.push('');
    this.emitStrings();
    this.emitActions();
    this.emitInit();
    this.emitCanon();
    this.emitStateJson();
    this.emitInvariants();
    this.emitStep();
    L.push('int32_t speckl_step_checked(SpecklState *s, uint32_t action, const int64_t *args, uint32_t nargs, int64_t *ret) {');
    L.push('  return speckl_step_impl(s, action, args, nargs, ret, 0);');
    L.push('}');
    L.push('int32_t speckl_step_release(SpecklState *s, uint32_t action, const int64_t *args, uint32_t nargs, int64_t *ret) {');
    L.push('  return speckl_step_impl(s, action, args, nargs, ret, 1);');
    L.push('}');
    L.push('uint64_t speckl_step_many(SpecklState *s, const SpecklEvent *ev, uint64_t n, int release) {');
    L.push('  uint64_t fired = 0;');
    L.push('  for (uint64_t i = 0; i < n; i++) {');
    L.push('    int64_t r = -1;');
    L.push('    int32_t st = release ? speckl_step_release(s, ev[i].action, ev[i].args, ev[i].nargs, &r)');
    L.push('                         : speckl_step_checked(s, ev[i].action, ev[i].args, ev[i].nargs, &r);');
    L.push('    if (st == SPECKL_OK) fired++;');
    L.push('  }');
    L.push('  return fired;');
    L.push('}');
    L.push('int32_t speckl_bridge_step(SpecklState *s, uint32_t action, const int64_t *args, uint32_t nargs, int64_t *ret, int32_t *invariant) {');
    L.push('  int32_t st = SPECKL_STEP(s, action, args, nargs, ret);');
    L.push('  if (invariant) *invariant = speckl_invariant(s);');
    L.push('  return st;');
    L.push('}');
    return L.join('\n') + '\n';
  }

  emitStrings(): void {
    const L = this.lines;
    L.push(`static const char *const speckl_strings[] = {`);
    if (this.m.strings.length === 0) L.push('  ""');
    else this.m.strings.forEach(s => L.push(`  ${JSON.stringify(s)},`));
    L.push('};');
    L.push(`static const uint32_t speckl_string_count = ${Math.max(this.m.strings.length, 1)};`);
    L.push('uint32_t speckl_intern(const char *s) {');
    L.push('  for (uint32_t i = 0; i < speckl_string_count; i++) if (strcmp(speckl_strings[i], s) == 0) return i;');
    L.push('  return 0xffffffffu;');
    L.push('}');
    L.push('const char *speckl_string(uint32_t id) { return id < speckl_string_count ? speckl_strings[id] : ""; }');
    L.push('');
  }

  emitActions(): void {
    const L = this.lines;
    const U = this.m.name.toUpperCase();
    L.push('#define ACT_NAME(id, name, arity) #name,');
    L.push(`static const char *const speckl_action_names[] = { ${U}_ACTIONS(ACT_NAME) };`);
    L.push('#undef ACT_NAME');
    L.push('#define ACT_ARITY(id, name, arity) arity,');
    L.push(`static const uint32_t speckl_action_arities[] = { ${U}_ACTIONS(ACT_ARITY) };`);
    L.push('#undef ACT_ARITY');
    L.push(`uint32_t speckl_action_count(void) { return ${this.m.actions.length}; }`);
    L.push('const char *speckl_action_name(uint32_t i) { return i < speckl_action_count() ? speckl_action_names[i] : ""; }');
    L.push('uint32_t speckl_action_arity(uint32_t i) { return i < speckl_action_count() ? speckl_action_arities[i] : 0; }');
    L.push('int32_t speckl_action_id(const char *name) {');
    L.push('  for (uint32_t i = 0; i < speckl_action_count(); i++) if (strcmp(speckl_action_names[i], name) == 0) return (int32_t)i;');
    L.push('  return -1;');
    L.push('}');
    L.push('');
  }

  emitInit(): void {
    const L = this.lines;
    L.push('void speckl_init(SpecklState *s) {');
    L.push('  memset(s, 0, sizeof(*s));');
    for (const v of this.m.vars) {
      this.emitAssignInit(v.name, v.type, v.init);
    }
    L.push('}');
    L.push('');
  }

  emitAssignInit(name: string, type: NativeType, expr: NativeExpr): void {
    if ((type.k === 'map' || type.k === 'set' || type.k === 'list') && (expr.k === 'call' || expr.k === 'ident') && (expr.k === 'call' ? ['emptyMap', 'emptySet', 'emptyList'].includes(expr.fn) : ['emptyMap', 'emptySet', 'emptyList'].includes(expr.name))) {
      this.lines.push(`  memset(&s->${cIdent(name)}, 0, sizeof(s->${cIdent(name)}));`);
      if (type.k === 'map' && type.key.k === 'int') this.lines.push(`  memset(s->${cIdent(name)}_present, 0, sizeof(s->${cIdent(name)}_present));`);
      return;
    }
    if (type.k === 'map' && expr.k === 'call' && expr.fn === 'mapKeys' && expr.args.length === 2) {
      this.lines.push(`  memset(&s->${cIdent(name)}, 0, sizeof(s->${cIdent(name)}));`);
      if (type.key.k === 'int' && isScalarC(type.val)) this.lines.push(`  memset(s->${cIdent(name)}_present, 0, sizeof(s->${cIdent(name)}_present));`);
      const keys = expr.args[0];
      const val = this.expr(expr.args[1], emptyEnv(), type.val);
      if (keys.k === 'set') {
        for (const el of keys.elems) {
          this.lines.push(`  ${this.mapStore('s->' + cIdent(name), type, this.expr(el, emptyEnv(), type.key), val)};`);
        }
        return;
      }
      nativeFail(this.m.name, `mapKeys init for ${name} needs a set literal`);
    }
    if (type.k === 'map' && expr.k === 'map') {
      for (const en of expr.entries) {
        const k = this.expr(en.key, emptyEnv());
        const v = this.expr(en.val, emptyEnv());
        if (type.key.k === 'int' && isScalarC(type.val)) {
          this.lines.push(`  { int64_t _k = ${k}; if (_k < 0 || _k >= SPECKL_NAT_CAP) speckl_init_trap(); else { s->${cIdent(name)}[_k] = ${v}; s->${cIdent(name)}_present[_k] = 1; } }`);
        } else {
          this.lines.push(`  ${this.mapStore('s->' + cIdent(name), type, k, v)};`);
        }
      }
      return;
    }
    if (type.k === 'list') {
      this.emitListInit(name, expr);
      return;
    }
    if (type.k === 'set' && (expr.k === 'set' || expr.k === 'call' || expr.k === 'ident')) {
      if (expr.k === 'set') {
        for (const el of expr.elems) {
          this.lines.push(`  ${this.setAdd('s->' + cIdent(name), type, this.expr(el, emptyEnv()))};`);
        }
        return;
      }
      nativeFail(this.m.name, `unsupported init for set ${name}: ${expr.k}`);
    }
    if (type.k === 'record' && expr.k === 'record') {
      for (const f of expr.fields) {
        this.lines.push(`  s->${cIdent(name)}.${cIdent(f.name)} = ${this.expr(f.val, emptyEnv())};`);
      }
      return;
    }
    this.lines.push(`  s->${cIdent(name)} = ${this.expr(expr, emptyEnv(), type)};`);
  }

  emitListInit(name: string, expr: NativeExpr): void {
    if ((expr.k === 'call' && expr.fn === 'emptyList') || (expr.k === 'ident' && expr.name === 'emptyList')) {
      this.lines.push(`  memset(&s->${cIdent(name)}, 0, sizeof(s->${cIdent(name)}));`);
      return;
    }
    if (expr.k === 'call' && expr.fn === 'append' && expr.args.length === 2) {
      this.emitListInit(name, expr.args[0]);
      this.lines.push(`  if (s->${cIdent(name)}.len >= SPECKL_LIST_CAP) speckl_init_trap();`);
      this.lines.push(`  s->${cIdent(name)}.items[s->${cIdent(name)}.len++] = ${this.expr(expr.args[1], emptyEnv())};`);
      return;
    }
    nativeFail(this.m.name, `unsupported init for list ${name}: ${expr.k}`);
  }

  emitCanon(): void {
    const L = this.lines;
    L.push('void speckl_canon(const SpecklState *s, char *buf, size_t n) {');
    L.push('  size_t off = 0;');
    L.push('  buf[0] = 0;');
    for (const v of this.m.vars) {
      L.push(`  off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "%s=", "${v.name}");`);
      this.emitCanonVal(`s->${cIdent(v.name)}`, v.type, '  ');
      L.push('  off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "|");');
    }
    L.push('}');
    L.push('');
  }

  emitStateJson(): void {
    const L = this.lines;
    L.push('void speckl_state_json(const SpecklState *s, char *buf, size_t n) {');
    L.push('  size_t off = 0;');
    L.push('  buf[0] = 0;');
    L.push('  off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "{");');
    this.m.vars.forEach((v, i) => {
      L.push(`  off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "%s\\"${v.name}\\":", ${i ? "\",\"" : "\"\""});`);
      this.emitJsonVal(`s->${cIdent(v.name)}`, v.type, '  ');
    });
    L.push('  off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "}");');
    L.push('}');
    L.push('');
  }

  emitJsonVal(ptr: string, t: NativeType, ind: string): void {
    const L = this.lines;
    if (t.k === 'bool') {
      L.push(`${ind}off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "%s", ${ptr} ? "true" : "false");`);
    } else if (t.k === 'int' || t.k === 'bytes') {
      L.push(`${ind}off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "%lld", (long long)${ptr});`);
    } else if (t.k === 'str') {
      L.push(`${ind}off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "\\"%s\\"", speckl_string((uint32_t)${ptr}));`);
    } else if (t.k === 'record') {
      const rec = this.rec(t.name);
      L.push(`${ind}off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "{");`);
      rec.fields.forEach((f, i) => {
        L.push(`${ind}off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "%s\\"${f.name}\\":", ${i ? "\",\"" : "\"\""});`);
        this.emitJsonVal(`${ptr}.${cIdent(f.name)}`, f.type, ind);
      });
      L.push(`${ind}off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "}");`);
    } else if (t.k === 'option') {
      L.push(`${ind}if (!${ptr}.has) off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "null");`);
      L.push(`${ind}else {`);
      this.emitJsonVal(`${ptr}.val`, t.of, ind + '  ');
      L.push(`${ind}}`);
    } else if (t.k === 'set' && t.elem.k === 'int') {
      L.push(`${ind}{ int _first = 1; off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "[");`);
      L.push(`${ind}  for (int64_t _i = 0; _i < SPECKL_NAT_CAP; _i++) if (${ptr}[_i]) {`);
      L.push(`${ind}    off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "%s%lld", _first ? "" : ",", (long long)_i); _first = 0; }`);
      L.push(`${ind}  off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "]"); }`);
    } else if (t.k === 'map' && t.key.k === 'int') {
      L.push(`${ind}{ int _first = 1; off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "{");`);
      L.push(`${ind}  for (int64_t _i = 0; _i < SPECKL_NAT_CAP; _i++) if (${ptr}_present[_i]) {`);
      L.push(`${ind}    off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "%s\\"%lld\\":", _first ? "" : ",", (long long)_i);`);
      if (t.val.k === 'record') this.emitJsonVal(`${ptr}[_i]`, t.val, ind + '    ');
      else L.push(`${ind}    off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "%lld", (long long)${ptr}[_i]);`);
      L.push(`${ind}    _first = 0; }`);
      L.push(`${ind}  off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "}"); }`);
    } else if (t.k === 'set' && t.elem.k === 'record') {
      L.push(`${ind}{ int _first = 1; off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "[");`);
      L.push(`${ind}  for (uint32_t _i = 0; _i < ${ptr}.len; _i++) {`);
      L.push(`${ind}    if (!_first) off += (size_t)snprintf(buf + off, off < n ? n - off : 0, ","); _first = 0;`);
      this.emitJsonVal(`${ptr}.items[_i]`, t.elem, ind + '    ');
      L.push(`${ind}  }`);
      L.push(`${ind}  off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "]"); }`);
    } else if (t.k === 'set' && t.elem.k === 'str') {
      L.push(`${ind}{ off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "[");`);
      L.push(`${ind}  for (uint32_t _i = 0; _i < ${ptr}.len; _i++) off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "%s\\"%s\\"", _i ? "," : "", speckl_string((uint32_t)${ptr}.keys[_i]));`);
      L.push(`${ind}  off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "]"); }`);
    } else if (t.k === 'set') {
      L.push(`${ind}{ off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "[");`);
      L.push(`${ind}  for (uint32_t _i = 0; _i < ${ptr}.len; _i++) off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "%s%lld", _i ? "," : "", (long long)${ptr}.keys[_i]);`);
      L.push(`${ind}  off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "]"); }`);
    } else if (t.k === 'map' && t.key.k === 'str' && t.val.k === 'str') {
      L.push(`${ind}{ off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "{");`);
      L.push(`${ind}  for (uint32_t _i = 0; _i < ${ptr}.len; _i++) if (${ptr}.slots[_i].used) off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "%s\\"%s\\":\\"%s\\"", _i ? "," : "", speckl_string((uint32_t)${ptr}.slots[_i].key), speckl_string((uint32_t)${ptr}.slots[_i].val));`);
      L.push(`${ind}  off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "}"); }`);
    } else if (t.k === 'map') {
      L.push(`${ind}{ off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "{");`);
      L.push(`${ind}  for (uint32_t _i = 0; _i < ${ptr}.len; _i++) if (${ptr}.slots[_i].used) off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "%s\\"%lld\\":%lld", _i ? "," : "", (long long)${ptr}.slots[_i].key, (long long)${ptr}.slots[_i].val);`);
      L.push(`${ind}  off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "}"); }`);
    } else if (t.k === 'list') {
      L.push(`${ind}{ off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "[");`);
      L.push(`${ind}  for (uint32_t _i = 0; _i < ${ptr}.len; _i++) off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "%s%lld", _i ? "," : "", (long long)${ptr}.items[_i]);`);
      L.push(`${ind}  off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "]"); }`);
    } else {
      L.push(`${ind}off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "null");`);
    }
  }

  emitCanonVal(ptr: string, t: NativeType, ind: string): void {
    const L = this.lines;
    if (t.k === 'bool' || t.k === 'int' || t.k === 'bytes') {
      L.push(`${ind}off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "%lld", (long long)${ptr});`);
    } else if (t.k === 'str') {
      L.push(`${ind}off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "%s", speckl_string((uint32_t)${ptr}));`);
    } else if (t.k === 'record') {
      const rec = this.rec(t.name);
      for (const f of rec.fields) this.emitCanonVal(`${ptr}.${cIdent(f.name)}`, f.type, ind);
    } else if (t.k === 'option') {
      L.push(`${ind}off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "%d:", ${ptr}.has);`);
      this.emitCanonVal(`${ptr}.val`, t.of, ind);
    } else if (t.k === 'set' && t.elem.k === 'int') {
      L.push(`${ind}{ int _first = 1; off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "{");`);
      L.push(`${ind}  for (int64_t _i = 0; _i < SPECKL_NAT_CAP; _i++) if (${ptr}[_i]) {`);
      L.push(`${ind}    off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "%s%lld", _first ? "" : ",", (long long)_i); _first = 0; }`);
      L.push(`${ind}  off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "}"); }`);
    } else if (t.k === 'map' && t.key.k === 'int') {
      L.push(`${ind}{ int _first = 1; off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "{");`);
      L.push(`${ind}  for (int64_t _i = 0; _i < SPECKL_NAT_CAP; _i++) if (${ptr}_present[_i]) {`);
      if (t.val.k === 'record') {
        L.push(`${ind}    off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "%s%lld=>rec", _first ? "" : ",", (long long)_i); _first = 0; }`);
      } else {
        L.push(`${ind}    off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "%s%lld=>%lld", _first ? "" : ",", (long long)_i, (long long)${ptr}[_i]); _first = 0; }`);
      }
      L.push(`${ind}  off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "}"); }`);
    } else if (t.k === 'set' && t.elem.k === 'record') {
      L.push(`${ind}off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "{}");`);
    } else if (t.k === 'set' && t.elem.k === 'str') {
      L.push(`${ind}{ off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "{");`);
      L.push(`${ind}  for (uint32_t _i = 0; _i < ${ptr}.len; _i++) off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "%s%s", _i ? "," : "", speckl_string((uint32_t)${ptr}.keys[_i]));`);
      L.push(`${ind}  off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "}"); }`);
    } else if (t.k === 'set') {
      L.push(`${ind}{ off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "{");`);
      L.push(`${ind}  for (uint32_t _i = 0; _i < ${ptr}.len; _i++) off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "%s%lld", _i ? "," : "", (long long)${ptr}.keys[_i]);`);
      L.push(`${ind}  off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "}"); }`);
    } else if (t.k === 'map' && t.key.k === 'str' && t.val.k === 'str') {
      L.push(`${ind}{ off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "{");`);
      L.push(`${ind}  for (uint32_t _i = 0; _i < ${ptr}.len; _i++) if (${ptr}.slots[_i].used) off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "%s%s=>%s", _i ? "," : "", speckl_string((uint32_t)${ptr}.slots[_i].key), speckl_string((uint32_t)${ptr}.slots[_i].val));`);
      L.push(`${ind}  off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "}"); }`);
    } else if (t.k === 'map') {
      L.push(`${ind}{ off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "{");`);
      L.push(`${ind}  for (uint32_t _i = 0; _i < ${ptr}.len; _i++) if (${ptr}.slots[_i].used) off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "%s%lld=>%lld", _i ? "," : "", (long long)${ptr}.slots[_i].key, (long long)${ptr}.slots[_i].val);`);
      L.push(`${ind}  off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "}"); }`);
    } else if (t.k === 'list') {
      L.push(`${ind}{ off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "[");`);
      L.push(`${ind}  for (uint32_t _i = 0; _i < ${ptr}.len; _i++) off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "%s%lld", _i ? "," : "", (long long)${ptr}.items[_i]);`);
      L.push(`${ind}  off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "]"); }`);
    } else {
      L.push(`${ind}off += (size_t)snprintf(buf + off, off < n ? n - off : 0, "coll");`);
    }
  }

  emitInvariants(): void {
    const L = this.lines;
    L.push(`uint32_t speckl_invariant_count(void) { return ${this.m.invariants.length}; }`);
    L.push('const char *speckl_invariant_name(uint32_t i) {');
    this.m.invariants.forEach((inv, i) => L.push(`  if (i == ${i}) return "${inv.name}";`));
    L.push('  return "";');
    L.push('}');
    L.push('int32_t speckl_invariant_at(const SpecklState *s, uint32_t i) {');
    this.m.invariants.forEach((inv, i) => {
      L.push(`  if (i == ${i}) return (${this.expr(inv.expr, { state: 's', locals: new Set() })}) ? 1 : 0;`);
    });
    L.push('  return 1;');
    L.push('}');
    L.push('int32_t speckl_invariant(const SpecklState *s) {');
    L.push('  for (uint32_t i = 0; i < speckl_invariant_count(); i++) if (!speckl_invariant_at(s, i)) return 0;');
    L.push('  return 1;');
    L.push('}');
    L.push('');
  }

  emitStep(): void {
    const L = this.lines;
    this.inStep = true;
    L.push('static int32_t speckl_step_impl(SpecklState *s, uint32_t action, const int64_t *args, uint32_t nargs, int64_t *ret, int release) {');
    L.push('  (void)release;');
    L.push('  SpecklState snap = *s;');
    L.push('  if (ret) *ret = -1;');
    L.push('  if (action >= speckl_action_count()) return SPECKL_UNKNOWN_ACTION;');
    L.push('  if (nargs != speckl_action_arity(action)) return SPECKL_BAD_ARGS;');
    L.push('  int32_t status = SPECKL_OK;');
    L.push('  switch (action) {');
    this.m.actions.forEach((a, i) => {
      L.push(`  case ${i}: {`);
      a.params.forEach((p, pi) => {
        if (p.type.k === 'str') {
          L.push(`    if (args[${pi}] < 0 || args[${pi}] >= ${this.m.strings.length}) goto trap;`);
        }
        L.push(`    int64_t ${cIdent(p.name)} = args[${pi}];`);
      });
      const env: Env = { state: 's', locals: new Set(a.params.map(p => p.name)) };
      this.emitStmts(a.stmts, env, '    ');
      L.push('    break;');
      L.push('  }');
    });
    L.push('  default: return SPECKL_UNKNOWN_ACTION;');
    L.push('  }');
    L.push('  return status;');
    L.push('refuse:');
    L.push('  *s = snap;');
    L.push('  return SPECKL_REFUSED;');
    L.push('trap:');
    L.push('  *s = snap;');
    L.push('  return SPECKL_OUT_OF_BOUNDS;');
    L.push('}');
    L.push('');
    this.inStep = false;
  }

  emitStmts(stmts: NativeStmt[], env: Env, ind: string): void {
    for (const s of stmts) {
      if (s.k === 'require') {
        this.lines.push(`${ind}if (!(${this.expr(s.expr, env)})) goto refuse;`);
      } else if (s.k === 'let') {
        const t = s.value.k === 'record' ? this.inferLetRecord(s, env) : this.infer(s.value, env);
        if (t.k === 'record') {
          this.lines.push(`${ind}${cIdent(t.name)} ${cIdent(s.name)};`);
          this.emitRecordAssign(cIdent(s.name), t, s.value, env, ind);
        } else {
          this.lines.push(`${ind}${cType(t, this.m)} ${cIdent(s.name)} = ${this.expr(s.value, env, t)};`);
        }
        env.locals.add(s.name);
        env.types = env.types ?? new Map();
        env.types.set(s.name, t);
      } else if (s.k === 'assign') {
        this.emitAssign(s.target, s.index, s.value, env, ind);
      } else if (s.k === 'if') {
        this.lines.push(`${ind}if (${this.expr(s.cond, env)}) {`);
        this.emitStmts(s.then, cloneEnv(env), ind + '  ');
        this.lines.push(`${ind}} else {`);
        this.emitStmts(s.else, cloneEnv(env), ind + '  ');
        this.lines.push(`${ind}}`);
      } else if (s.k === 'forall') {
        this.emitForall(s, env, ind);
      } else if (s.k === 'return') {
        this.lines.push(`${ind}if (ret) *ret = (int64_t)(${this.expr(s.expr, env)});`);
      }
    }
  }

  emitAssign(target: string, index: NativeExpr | undefined, value: NativeExpr, env: Env, ind: string): void {
    const vt = this.varType(target, env);
    if (index) {
      if (!vt || vt.k !== 'map') nativeFail(this.m.name, `index assignment on non-map ${target}`);
      const k = this.expr(index, env);
      if (vt.val.k === 'record') {
        const tmp = `_rv${this.tmp++}`;
        this.lines.push(`${ind}${cIdent(vt.val.name)} ${tmp};`);
        this.emitRecordAssign(tmp, vt.val, value, env, ind);
        this.lines.push(`${ind}${this.mapStore(this.place(target, env), vt, k, tmp)};`);
        return;
      }
      const v = this.expr(value, env, vt.val);
      this.lines.push(`${ind}${this.mapStore(this.place(target, env), vt, k, v)};`);
      return;
    }
    if (vt && (vt.k === 'set' || vt.k === 'list' || vt.k === 'map') && value.k === 'binop' && (value.op === 'union' || value.op === 'diff' || value.op === '\\')) {
      this.emitCollUpdate(target, vt, value, env, ind);
      return;
    }
    if (vt && vt.k === 'record') {
      this.emitRecordAssign(this.place(target, env), vt, value, env, ind);
      return;
    }
    if (vt && (vt.k === 'set' || vt.k === 'map' || vt.k === 'list') && (value.k === 'call' || value.k === 'ident' || value.k === 'set' || value.k === 'map')) {
      this.emitCollReset(target, vt, value, env, ind);
      return;
    }
    this.lines.push(`${ind}${this.place(target, env)} = ${this.expr(value, env, vt)};`);
  }

  emitRecordAssign(place: string, vt: Extract<NativeType, { k: 'record' }>, value: NativeExpr, env: Env, ind: string): void {
    if (value.k === 'record') {
      const rec = this.rec(vt.name);
      this.lines.push(`${ind}memset(&${place}, 0, sizeof(${place}));`);
      for (const f of rec.fields) {
        const got = value.fields.find(x => x.name === f.name);
        if (got) this.lines.push(`${ind}${place}.${cIdent(f.name)} = ${this.expr(got.val, env, f.type)};`);
      }
      return;
    }
    this.lines.push(`${ind}${place} = ${this.expr(value, env, vt)};`);
  }

  emitCollUpdate(target: string, vt: NativeType, value: Extract<NativeExpr, { k: 'binop' }>, env: Env, ind: string): void {
    const place = this.place(target, env);
    const add = value.op === 'union';
    const rhs = value.right;
    const elems = rhs.k === 'set' ? rhs.elems : [rhs];
    for (const el of elems) {
      const x = this.expr(el, env);
      if (vt.k === 'set' && vt.elem.k === 'int') {
        this.lines.push(add
          ? `${ind}{ int64_t _k = ${x}; if (_k < 0 || _k >= SPECKL_NAT_CAP) goto trap; ${place}[_k] = 1; }`
          : `${ind}{ int64_t _k = ${x}; if (_k < 0 || _k >= SPECKL_NAT_CAP) goto trap; ${place}[_k] = 0; }`);
      } else if (vt.k === 'map' && vt.key.k === 'int') {
        if (!add) this.lines.push(`${ind}{ int64_t _k = ${x}; if (_k < 0 || _k >= SPECKL_NAT_CAP) goto trap; ${place}_present[_k] = 0; }`);
        else nativeFail(this.m.name, 'map union is not supported');
      } else if (vt.k === 'set' && vt.elem.k === 'record') {
        if (!add) nativeFail(this.m.name, 'record set delete is not supported');
        this.lines.push(`${ind}if (!speckl_recset_add_${cIdent(vt.elem.name)}(&${place}, ${this.expr(el, env, vt.elem)})) goto trap;`);
      } else if (vt.k === 'set') {
        this.lines.push(add ? `${ind}if (!speckl_assoc_set_add(&${place}, ${x})) goto trap;` : `${ind}speckl_assoc_set_del(&${place}, ${x});`);
      } else if (vt.k === 'map') {
        if (!add) this.lines.push(`${ind}speckl_assoc_map_del(&${place}, ${x});`);
        else nativeFail(this.m.name, 'assoc map union is not supported');
      } else {
        nativeFail(this.m.name, `collection update on ${vt.k} is not supported`);
      }
    }
  }

  emitCollReset(target: string, vt: NativeType, value: NativeExpr, env: Env, ind: string): void {
    const place = this.place(target, env);
    if (value.k === 'ident' && (value.name === 'emptySet' || value.name === 'emptyMap' || value.name === 'emptyList')
      || value.k === 'call' && (value.fn === 'emptySet' || value.fn === 'emptyMap' || value.fn === 'emptyList')) {
      this.lines.push(`${ind}memset(&${place}, 0, sizeof(${place}));`);
      if (vt.k === 'map' && vt.key.k === 'int' && isScalarC(vt.val)) {
        this.lines.push(`${ind}memset(${place}_present, 0, sizeof(${place}_present));`);
      }
      return;
    }
    if (vt.k === 'map' && value.k === 'map') {
      this.lines.push(`${ind}memset(&${place}, 0, sizeof(${place}));`);
      if (vt.key.k === 'int' && isScalarC(vt.val)) {
        this.lines.push(`${ind}memset(${place}_present, 0, sizeof(${place}_present));`);
      }
      for (const en of value.entries) {
        this.lines.push(`${ind}${this.mapStore(place, vt, this.expr(en.key, env), this.expr(en.val, env))};`);
      }
      return;
    }
    if (vt.k === 'set' && value.k === 'set') {
      this.lines.push(`${ind}memset(&${place}, 0, sizeof(${place}));`);
      for (const el of value.elems) {
        this.emitCollUpdate(target, vt, { k: 'binop', op: 'union', left: { k: 'ident', name: target }, right: { k: 'set', elems: [el] } }, env, ind);
      }
      return;
    }
    nativeFail(this.m.name, `cannot assign collection value ${value.k} to ${target}`);
  }

  emitForall(s: Extract<NativeStmt, { k: 'forall' }>, env: Env, ind: string): void {
    const id = this.tmp++;
    // Domain evaluated as a temp collection is hard in C without a generic type.
    // Support range, set/list vars, and .keys.
    if (s.domain.k === 'call' && s.domain.fn === 'range') {
      const lo = this.expr(s.domain.args[0], env);
      const hi = this.expr(s.domain.args[1], env);
      this.lines.push(`${ind}for (int64_t ${cIdent(s.name)} = ${lo}; ${cIdent(s.name)} <= ${hi}; ${cIdent(s.name)}++) {`);
      const inner = cloneEnv(env);
      inner.locals.add(s.name);
      this.emitStmts(s.body, inner, ind + '  ');
      this.lines.push(`${ind}}`);
      return;
    }
    const items = this.expr(s.domain, env);
    this.lines.push(`${ind}/* forall ${s.name} */`);
    this.lines.push(`${ind}{`);
    this.lines.push(`${ind}  (void)(${items});`);
    // Fallback: iterate Nat cap when domain is a Nat set; otherwise refuse unsupported domain at compile time if not a named set/list.
    if (s.domain.k === 'ident') {
      const t = this.varType(s.domain.name, env);
      if (t?.k === 'set' && t.elem.k === 'int') {
        this.lines.push(`${ind}  for (int64_t ${cIdent(s.name)} = 0; ${cIdent(s.name)} < SPECKL_NAT_CAP; ${cIdent(s.name)}++) {`);
        this.lines.push(`${ind}    if (!${this.place(s.domain.name, env)}[${cIdent(s.name)}]) continue;`);
        const inner = cloneEnv(env);
        inner.locals.add(s.name);
        this.emitStmts(s.body, inner, ind + '    ');
        this.lines.push(`${ind}  }`);
        this.lines.push(`${ind}}`);
        return;
      }
      if (t?.k === 'set') {
        this.lines.push(`${ind}  for (uint32_t _i${id} = 0; _i${id} < ${this.place(s.domain.name, env)}.len; _i${id}++) {`);
        this.lines.push(`${ind}    int64_t ${cIdent(s.name)} = ${this.place(s.domain.name, env)}.keys[_i${id}];`);
        const inner = cloneEnv(env);
        inner.locals.add(s.name);
        this.emitStmts(s.body, inner, ind + '    ');
        this.lines.push(`${ind}  }`);
        this.lines.push(`${ind}}`);
        return;
      }
    }
    nativeFail(this.m.name, `forall statement domain is not supported in C emission: ${JSON.stringify(s.domain)}`);
  }

  expr(e: NativeExpr, env: Env, hint?: NativeType): string {
    switch (e.k) {
      case 'bool': return e.v ? '1' : '0';
      case 'int': return `${e.v}LL`;
      case 'str': {
        const id = this.m.strings.indexOf(e.v);
        return `${id < 0 ? 0 : id}u`;
      }
      case 'null': return '0';
      case 'ident': {
        if (env.locals.has(e.name) || this.m.vars.some(v => v.name === e.name)) return this.place(e.name, env);
        if (e.name === 'emptyMap' || e.name === 'emptySet' || e.name === 'emptyList') return '0';
        const id = this.m.strings.indexOf(e.name);
        if (id >= 0) return `${id}u`;
        // Bare enum / undeclared name: intern if present, else treat as 0 and fail? Keep as intern miss.
        return `speckl_intern(${JSON.stringify(e.name)})`;
      }
      case 'field': {
        if (e.field === 'keys' || e.field === 'values' || e.field === 'indices') return this.expr(e.target, env);
        return `${this.expr(e.target, env)}.${cIdent(e.field)}`;
      }
      case 'index': {
        const t = this.infer(e.target, env);
        if (t.k === 'map') return this.mapLoad(this.expr(e.target, env), t, this.expr(e.index, env));
        if (t.k === 'list') {
          const place = this.expr(e.target, env);
          const idx = this.expr(e.index, env);
          if (this.inStep) return `({ int64_t _k = ${idx}; if (_k < 0 || _k >= (int64_t)${place}.len) goto trap; ${place}.items[_k]; })`;
          return `({ int64_t _k = ${idx}; (_k >= 0 && _k < (int64_t)${place}.len) ? ${place}.items[_k] : 0; })`;
        }
        nativeFail(this.m.name, 'index on non-collection');
      }
      case 'unop':
        return e.op === '!' ? `(!(${this.expr(e.expr, env)}))` : `(-(${this.expr(e.expr, env)}))`;
      case 'binop': return this.binop(e, env);
      case 'call': return this.call(e, env);
      case 'record': {
        const recName = hint?.k === 'record' ? hint.name : this.m.records.find(r => e.fields.every(f => r.fields.some(x => x.name === f.name)))?.name;
        if (!recName) nativeFail(this.m.name, 'record literal used without a record type');
        const rec = this.rec(recName);
        const inits = rec.fields.map(f => {
          const got = e.fields.find(x => x.name === f.name);
          return `.${cIdent(f.name)} = ${got ? this.expr(got.val, env, f.type) : '0'}`;
        });
        return `((${cIdent(recName)}){ ${inits.join(', ')} })`;
      }
      case 'set':
      case 'map':
        return this.literal(e, env, hint);
      case 'forall': return this.forallExpr(e, env);
      case 'if': {
        const els = e.else ? this.expr(e.else, env, hint) : '0';
        return `((${this.expr(e.cond, env)}) ? (${this.expr(e.then, env, hint)}) : (${els}))`;
      }
    }
  }

  binop(e: Extract<NativeExpr, { k: 'binop' }>, env: Env): string {
    const op = e.op;
    if (op === '&&' || op === 'and') return `((${this.expr(e.left, env)}) && (${this.expr(e.right, env)}))`;
    if (op === '||' || op === 'or') return `((${this.expr(e.left, env)}) || (${this.expr(e.right, env)}))`;
    if (op === 'implies' || op === '->') return `(!(${this.expr(e.left, env)}) || (${this.expr(e.right, env)}))`;
    if (op === 'in' || op === 'eq' || op === '==') {
      if (op === 'in') return this.contains(e.right, e.left, env);
      return this.eq(e.left, e.right, env);
    }
    if (op === '!=' || op === 'neq') return `(!(${this.eq(e.left, e.right, env)}))`;
    if (op === '!in' || op === 'notin' || op === 'notIn') return `(!(${this.contains(e.right, e.left, env)}))`;
    if (op === 'union') return this.unionExpr(e.left, e.right, env);
    if (op === 'diff' || op === '\\') return this.diffExpr(e.left, e.right, env);
    if (op === 'subsetOf') return this.subsetExpr(e.left, e.right, env);
    const cmap: Record<string, string> = { '<': '<', '>': '>', '<=': '<=', '>=': '>=', '+': '+', '-': '-', '*': '*', '/': '/', '%': '%', lt: '<', gt: '>', lte: '<=', gte: '>=', add: '+', sub: '-', mul: '*', div: '/', mod: '%' };
    const c = cmap[op];
    if (!c) nativeFail(this.m.name, `unsupported operator ${op}`);
    return `((${this.expr(e.left, env)}) ${c} (${this.expr(e.right, env)}))`;
  }

  eq(a: NativeExpr, b: NativeExpr, env: Env): string {
    const ta = this.infer(a, env);
    const tb = this.infer(b, env);
    if (ta.k === 'set' && tb.k === 'set' && a.k === 'ident' && b.k === 'ident') {
      const id = this.tmp++;
      if (ta.elem.k === 'int') {
        return `({ int _ok${id}=1; for (int64_t _i=0; _i<SPECKL_NAT_CAP; _i++) { if (${this.place(a.name, env)}[_i] != ${this.place(b.name, env)}[_i]) { _ok${id}=0; break; } } _ok${id}; })`;
      }
      return `({ int _ok${id}=1; if (${this.place(a.name, env)}.len != ${this.place(b.name, env)}.len) _ok${id}=0; else for (uint32_t _i=0; _i<${this.place(a.name, env)}.len; _i++) { if (!speckl_assoc_set_has(&${this.place(b.name, env)}, ${this.place(a.name, env)}.keys[_i])) { _ok${id}=0; break; } } _ok${id}; })`;
    }
    if (ta.k === 'record' && tb.k === 'record') {
      return `speckl_eq_${cIdent(ta.name)}(${this.expr(a, env, ta)}, ${this.expr(b, env, tb)})`;
    }
    return `((${this.expr(a, env)}) == (${this.expr(b, env)}))`;
  }

  contains(coll: NativeExpr, item: NativeExpr, env: Env): string {
    const x = this.expr(item, env);
    if (coll.k === 'set') {
      if (coll.elems.length === 0) return '0';
      return '(' + coll.elems.map(el => `((${x}) == (${this.expr(el, env)}))`).join(' || ') + ')';
    }
    if (coll.k === 'field' && coll.field === 'keys') {
      const mt = this.infer(coll.target, env);
      if (mt.k === 'map') return this.mapHas(this.expr(coll.target, env), mt, x);
    }
    const t = this.infer(coll, env);
    const c = this.expr(coll, env);
    if (t.k === 'set' && t.elem.k === 'int') {
      if (this.inStep) return `({ int64_t _k = ${x}; if (_k < 0 || _k >= SPECKL_NAT_CAP) goto trap; ${c}[_k]; })`;
      return `({ int64_t _k = ${x}; (_k >= 0 && _k < SPECKL_NAT_CAP) ? ${c}[_k] : 0; })`;
    }
    if (t.k === 'map') return this.mapHas(c, t, x);
    if (t.k === 'set' && t.elem.k === 'record') return `speckl_recset_has_${cIdent(t.elem.name)}(&${c}, ${this.expr(item, env, t.elem)})`;
    if (t.k === 'set' || t.k === 'list') return this.assocHas(c, t, x);
    return this.assocHas(c, t, x);
  }

  call(e: Extract<NativeExpr, { k: 'call' }>, env: Env): string {
    if (e.fn === 'emptySet' || e.fn === 'emptyMap' || e.fn === 'emptyList') return '0';
    if (e.fn === 'length' || e.fn === 'size') {
      const t = this.infer(e.args[0], env);
      const c = this.expr(e.args[0], env);
      if (t.k === 'list') return `${c}.len`;
      if (t.k === 'set' && t.elem.k === 'int') {
        const id = this.tmp++;
        return `({ int64_t _n${id}=0; for (int i=0;i<SPECKL_NAT_CAP;i++) if (${c}[i]) _n${id}++; _n${id}; })`;
      }
      return `${c}.len`;
    }
    if (e.fn === 'min') return `(((${this.expr(e.args[0], env)}) < (${this.expr(e.args[1], env)})) ? (${this.expr(e.args[0], env)}) : (${this.expr(e.args[1], env)}))`;
    if (e.fn === 'Some') return this.expr(e.args[0], env);
    if (e.fn === 'None') return '0';
    if (e.fn === 'range') nativeFail(this.m.name, 'range used as a scalar; expected a forall domain');
    if (e.fn === 'append' || e.fn === 'mapKeys') {
      nativeFail(this.m.name, `call ${e.fn} needs a collection assignment path`);
    }
    nativeFail(this.m.name, `unsupported call ${e.fn}`);
  }

  forallExpr(e: Extract<NativeExpr, { k: 'forall' }>, env: Env): string {
    const id = this.tmp++;
    if (e.domain.k === 'call' && e.domain.fn === 'range') {
      const lo = this.expr(e.domain.args[0], env);
      const hi = this.expr(e.domain.args[1], env);
      const inner = cloneEnv(env);
      inner.locals.add(e.name);
      return `({ int _ok${id}=1; for (int64_t ${cIdent(e.name)}=${lo}; ${cIdent(e.name)}<=${hi}; ${cIdent(e.name)}++) { if (!(${this.expr(e.body, inner)})) { _ok${id}=0; break; } } _ok${id}; })`;
    }
    if (e.domain.k === 'ident' || (e.domain.k === 'field' && (e.domain.field === 'keys' || e.domain.field === 'values'))) {
      const inner = cloneEnv(env);
      inner.locals.add(e.name);
      const dt = this.infer(e.domain, env);
      if (dt.k === 'set' && dt.elem.k === 'int' && e.domain.k === 'ident') {
        return `({ int _ok${id}=1; for (int64_t ${cIdent(e.name)}=0; ${cIdent(e.name)}<SPECKL_NAT_CAP; ${cIdent(e.name)}++) { if (!${this.place(e.domain.name, env)}[${cIdent(e.name)}]) continue; if (!(${this.expr(e.body, inner)})) { _ok${id}=0; break; } } _ok${id}; })`;
      }
      if (e.domain.k === 'field' && e.domain.field === 'keys') {
        const mt = this.infer(e.domain.target, env);
        if (mt.k === 'map' && mt.key.k === 'int') {
          const place = this.expr(e.domain.target, env);
          return `({ int _ok${id}=1; for (int64_t ${cIdent(e.name)}=0; ${cIdent(e.name)}<SPECKL_NAT_CAP; ${cIdent(e.name)}++) { if (!${place}_present[${cIdent(e.name)}]) continue; if (!(${this.expr(e.body, inner)})) { _ok${id}=0; break; } } _ok${id}; })`;
        }
        if (mt.k === 'map') {
          const place = this.expr(e.domain.target, env);
          return `({ int _ok${id}=1; for (uint32_t _i=0; _i<${place}.len; _i++) { int64_t ${cIdent(e.name)} = ${place}.slots[_i].key; if (!(${this.expr(e.body, inner)})) { _ok${id}=0; break; } } _ok${id}; })`;
        }
      }
      if (dt.k === 'set' && e.domain.k === 'ident') {
        const place = this.place(e.domain.name, env);
        return `({ int _ok${id}=1; for (uint32_t _i=0; _i<${place}.len; _i++) { int64_t ${cIdent(e.name)} = ${place}.keys[_i]; if (!(${this.expr(e.body, inner)})) { _ok${id}=0; break; } } _ok${id}; })`;
      }
      nativeFail(this.m.name, `forall domain not supported: ${JSON.stringify(e.domain)}`);
    }
    nativeFail(this.m.name, `forall domain not supported: ${JSON.stringify(e.domain)}`);
  }

  literal(e: NativeExpr, env: Env, hint?: NativeType): string {
    nativeFail(this.m.name, `literal expression used where a scalar was required: ${e.k}${hint ? '' : ''}`);
  }

  unionExpr(left: NativeExpr, right: NativeExpr, env: Env): string {
    nativeFail(this.m.name, 'union used as a scalar; expected assignment');
  }
  diffExpr(left: NativeExpr, right: NativeExpr, env: Env): string {
    nativeFail(this.m.name, 'diff used as a scalar; expected assignment');
  }
  subsetExpr(left: NativeExpr, right: NativeExpr, env: Env): string {
    const id = this.tmp++;
    if (left.k === 'ident' && right.k === 'ident') {
      const lt = this.varType(left.name, env);
      const rt = this.varType(right.name, env);
      if (lt?.k === 'set' && lt.elem.k === 'int' && rt?.k === 'set' && rt.elem.k === 'int') {
        return `({ int _ok${id}=1; for (int64_t _i=0; _i<SPECKL_NAT_CAP; _i++) { if (${this.place(left.name, env)}[_i] && !${this.place(right.name, env)}[_i]) { _ok${id}=0; break; } } _ok${id}; })`;
      }
      if (lt?.k === 'set' && rt?.k === 'set') {
        return `({ int _ok${id}=1; for (uint32_t _i=0; _i<${this.place(left.name, env)}.len; _i++) { if (!speckl_assoc_set_has(&${this.place(right.name, env)}, ${this.place(left.name, env)}.keys[_i])) { _ok${id}=0; break; } } _ok${id}; })`;
      }
    }
    if (left.k === 'field' && left.field === 'values') {
      const mt = this.infer(left.target, env);
      if (mt.k === 'map' && mt.key.k === 'str') {
        const place = this.expr(left.target, env);
        const checks = this.subsetMemberChecks(right, `${place}.slots[_i].val`, env);
        return `({ int _ok${id}=1; for (uint32_t _i=0; _i<${place}.len; _i++) { if (!(${checks})) { _ok${id}=0; break; } } _ok${id}; })`;
      }
    }
    nativeFail(this.m.name, 'subsetOf C emission is not implemented for this shape');
  }

  subsetMemberChecks(right: NativeExpr, item: string, env: Env): string {
    if (right.k === 'set') {
      if (right.elems.length === 0) return '0';
      return right.elems.map(el => `((${item}) == (${this.expr(el, env)}))`).join(' || ');
    }
    if (right.k === 'ident') {
      const rt = this.varType(right.name, env);
      if (rt?.k === 'set' && rt.elem.k !== 'int') return `speckl_assoc_set_has(&${this.place(right.name, env)}, ${item})`;
    }
    nativeFail(this.m.name, 'subsetOf C emission is not implemented for this shape');
  }

  mapStore(place: string, t: Extract<NativeType, { k: 'map' }>, k: string, v: string): string {
    if (t.key.k === 'int' && isScalarC(t.val)) {
      return `({ int64_t _k = ${k}; if (_k < 0 || _k >= SPECKL_NAT_CAP) goto trap; ${place}[_k] = ${v}; ${place}_present[_k] = 1; })`;
    }
    if (t.key.k === 'int' && t.val.k === 'record') {
      return `({ int64_t _k = ${k}; if (_k < 0 || _k >= SPECKL_NAT_CAP) goto trap; ${place}[_k] = ${v}; ${place}_present[_k] = 1; })`;
    }
    if (this.inStep) return `({ if (!speckl_assoc_map_put(&${place}, ${k}, ${v})) goto trap; (int64_t)0; })`;
    return `({ if (!speckl_assoc_map_put(&${place}, ${k}, ${v})) speckl_init_trap(); (int64_t)0; })`;
  }
  mapLoad(place: string, t: Extract<NativeType, { k: 'map' }>, k: string): string {
    if (t.key.k === 'int' && (isScalarC(t.val) || t.val.k === 'record')) {
      if (this.inStep) return `({ int64_t _k = ${k}; if (_k < 0 || _k >= SPECKL_NAT_CAP) goto trap; ${place}[_k]; })`;
      return `({ int64_t _k = ${k}; (_k >= 0 && _k < SPECKL_NAT_CAP) ? ${place}[_k] : 0; })`;
    }
    return `speckl_assoc_map_get(&${place}, ${k})`;
  }
  mapHas(place: string, t: Extract<NativeType, { k: 'map' }>, k: string): string {
    if (t.key.k === 'int') return `({ int64_t _k = ${k}; (_k >= 0 && _k < SPECKL_NAT_CAP && ${place}_present[_k]); })`;
    return `speckl_assoc_map_has(&${place}, ${k})`;
  }
  setAdd(place: string, t: NativeType, x: string): string {
    if (t.k === 'set' && t.elem.k === 'int') {
      if (this.inStep) return `({ int64_t _k = ${x}; if (_k < 0 || _k >= SPECKL_NAT_CAP) goto trap; ${place}[_k] = 1; })`;
      return `({ int64_t _k = ${x}; if (_k < 0 || _k >= SPECKL_NAT_CAP) speckl_init_trap(); ${place}[_k] = 1; })`;
    }
    if (t.k === 'set' && t.elem.k === 'record') {
      if (this.inStep) return `({ if (!speckl_recset_add_${cIdent(t.elem.name)}(&${place}, ${x})) goto trap; 0; })`;
      return `({ if (!speckl_recset_add_${cIdent(t.elem.name)}(&${place}, ${x})) speckl_init_trap(); 0; })`;
    }
    if (t.k === 'set') {
      if (this.inStep) return `({ if (!speckl_assoc_set_add(&${place}, ${x})) goto trap; 0; })`;
      return `({ if (!speckl_assoc_set_add(&${place}, ${x})) speckl_init_trap(); 0; })`;
    }
    nativeFail(this.m.name, 'set add for this element type is not supported yet');
  }
  assocHas(place: string, t: NativeType, x: string): string {
    if (t.k === 'set') return `speckl_assoc_set_has(&${place}, ${x})`;
    if (t.k === 'map') return `speckl_assoc_map_has(&${place}, ${x})`;
    nativeFail(this.m.name, `membership on ${t.k} is not supported yet`);
  }

  infer(e: NativeExpr, env: Env): NativeType {
    if (e.k === 'bool') return { k: 'bool' };
    if (e.k === 'int') return { k: 'int' };
    if (e.k === 'str') return { k: 'str' };
    if (e.k === 'ident') {
      const v = this.m.vars.find(x => x.name === e.name);
      if (v) return v.type;
      if (env.types?.has(e.name)) return env.types.get(e.name)!;
      return { k: 'int' };
    }
    if (e.k === 'index') {
      const t = this.infer(e.target, env);
      if (t.k === 'map') return t.val;
      if (t.k === 'list') return t.elem;
    }
    if (e.k === 'field') {
      const t = this.infer(e.target, env);
      if (e.field === 'keys' && t.k === 'map') return { k: 'set', elem: t.key };
      if (e.field === 'values' && t.k === 'map') return { k: 'set', elem: t.val };
      if (e.field === 'indices' && t.k === 'list') return { k: 'list', elem: { k: 'int' } };
      if (t.k === 'record') {
        const f = this.rec(t.name).fields.find(x => x.name === e.field);
        if (f) return f.type;
      }
    }
    if (e.k === 'binop' && ['==', '!=', '<', '>', '<=', '>=', 'in', 'notin', 'and', 'or', '&&', '||', 'implies'].includes(e.op)) return { k: 'bool' };
    return { k: 'int' };
  }

  inferLetRecord(s: Extract<NativeStmt, { k: 'let' }>, env: Env): NativeType {
    if (s.value.k === 'index') {
      const t = this.infer(s.value.target, env);
      if (t.k === 'map' && t.val.k === 'record') return t.val;
    }
    const rec = this.m.records.find(r => s.value.k === 'record' && r.fields.every(f => s.value.k === 'record' && s.value.fields.some(x => x.name === f.name || true)));
    if (s.value.k === 'record') {
      const match = this.m.records.find(r => r.fields.some(f => s.value.k === 'record' && s.value.fields.some(x => x.name === f.name)));
      if (match) return { k: 'record', name: match.name };
    }
    void rec;
    return this.infer(s.value, env);
  }

  varType(name: string, env: Env): NativeType | undefined {
    return this.m.vars.find(v => v.name === name)?.type ?? env.types?.get(name);
  }
  place(name: string, env: Env): string {
    if (env.locals.has(name)) return cIdent(name);
    return `${env.state ?? 's'}->${cIdent(name)}`;
  }
  rec(name: string) {
    const r = this.m.records.find(x => x.name === name);
    if (!r) nativeFail(this.m.name, `unknown record ${name}`);
    return r;
  }
}

interface Env {
  state?: string;
  locals: Set<string>;
  types?: Map<string, NativeType>;
}

function emptyEnv(): Env {
  return { locals: new Set() };
}

function cloneEnv(e: Env): Env {
  return { state: e.state, locals: new Set(e.locals), types: e.types ? new Map(e.types) : undefined };
}

function cIdent(name: string): string {
  return name.replace(/[^A-Za-z0-9_]/g, '_');
}

function isScalarC(t: NativeType): boolean {
  return t.k === 'bool' || t.k === 'int' || t.k === 'str' || t.k === 'bytes' || t.k === 'null';
}

function cType(t: NativeType, m: NativeModel): string {
  switch (t.k) {
    case 'bool': return 'uint8_t';
    case 'int': case 'bytes': return 'int64_t';
    case 'str': return 'uint32_t';
    case 'record': return cIdent(t.name);
    case 'option': return 'SpecklOption';
    case 'map':
      if (t.key.k === 'int' && isScalarC(t.val)) return 'int64_t';
      if (t.key.k === 'int' && t.val.k === 'record') return cIdent(t.val.name);
      return 'SpecklAssocMap';
    case 'set':
      if (t.elem.k === 'int') return 'uint8_t';
      if (t.elem.k === 'record') return `SpecklRecSet_${cIdent(t.elem.name)}`;
      return 'SpecklAssocSet';
    case 'list': return 'SpecklList';
    default: return 'int64_t';
  }
}

function cField(t: NativeType, name: string, m: NativeModel): string {
  const n = cIdent(name);
  if (t.k === 'map' && t.key.k === 'int' && isScalarC(t.val)) return `int64_t ${n}[SPECKL_NAT_CAP]; uint8_t ${n}_present[SPECKL_NAT_CAP]`;
  if (t.k === 'map' && t.key.k === 'int' && t.val.k === 'record') return `${cIdent(t.val.name)} ${n}[SPECKL_NAT_CAP]; uint8_t ${n}_present[SPECKL_NAT_CAP]`;
  if (t.k === 'set' && t.elem.k === 'int') return `uint8_t ${n}[SPECKL_NAT_CAP]`;
  if (t.k === 'list') return `SpecklList ${n}`;
  if (t.k === 'map') return `SpecklAssocMap ${n}`;
  if (t.k === 'set' && t.elem.k === 'record') return `SpecklRecSet_${cIdent(t.elem.name)} ${n}`;
  if (t.k === 'set') return `SpecklAssocSet ${n}`;
  return `${cType(t, m)} ${n}`;
}
