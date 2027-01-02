// Emit C tables that map HTTP routes onto native action IDs.

import type { HttpBind } from './bind.js';
import type { NativeModel, NativeType } from './types.js';

export function emitHttpBindC(bind: HttpBind | null, model: NativeModel): string {
  if (!bind) {
    return `/* No HTTP binding for ${model.name}. Listen mode fails closed. */
#include "speckl_http.h"
const int speckl_http_bound = 0;
const int speckl_http_refuse = 409;
const char *speckl_http_state_path = "/state";
int speckl_http_route_count(void) { return 0; }
int speckl_http_match(const char *method, const char *path, SpecklHttpMatch *out) {
  (void)method; (void)path; (void)out; return 0;
}
int speckl_http_query_json(const SpecklState *s, const char *name, char *buf, size_t n) {
  (void)s; (void)name; (void)buf; (void)n; return 0;
}
int speckl_http_sim_request(uint32_t action, const int64_t *args, uint32_t nargs, char *out, size_t n) {
  (void)action; (void)args; (void)nargs; (void)out; (void)n; return 0;
}
`;
  }
  const lines: string[] = [];
  lines.push(`/* HTTP binding for ${model.name}. Generated from ${bind.sourcePath}. */`);
  lines.push('#include "speckl_http.h"');
  lines.push('#include "speckl_abi.h"');
  lines.push('#include <string.h>');
  lines.push('#include <stdio.h>');
  lines.push('#include <stdlib.h>');
  lines.push('const int speckl_http_bound = 1;');
  lines.push(`const int speckl_http_refuse = ${bind.refuse};`);
  lines.push(`const char *speckl_http_state_path = ${JSON.stringify(bind.state!.path)};`);
  lines.push('');
  lines.push('static int path_eq(const char *pat, const char *path, char caps[][128], const char *names[], int nnames) {');
  lines.push('  const char *p = pat, *s = path;');
  lines.push('  int ci = 0;');
  lines.push('  while (*p && *s) {');
  lines.push('    if (*p == \'{\') {');
  lines.push('      const char *e = strchr(p, \'}\');');
  lines.push('      if (!e) return 0;');
  lines.push('      const char *slash = strchr(s, \'/\');');
  lines.push('      size_t n = slash ? (size_t)(slash - s) : strlen(s);');
  lines.push('      if (n == 0 || n >= 128 || ci >= nnames) return 0;');
  lines.push('      memcpy(caps[ci], s, n); caps[ci][n] = 0;');
  lines.push('      names[ci] = p + 1; /* unused: names filled by caller via pattern */');
  lines.push('      (void)names;');
  lines.push('      ci++; p = e + 1; s += n;');
  lines.push('      continue;');
  lines.push('    }');
  lines.push('    if (*p != *s) return 0;');
  lines.push('    p++; s++;');
  lines.push('  }');
  lines.push('  return *p == 0 && (*s == 0 || *s == \'?\');');
  lines.push('}');
  lines.push('');
  lines.push('static int cap_named(const char *pat, const char *path, const char *want, char *out, size_t n) {');
  lines.push('  const char *p = pat, *s = path;');
  lines.push('  while (*p && *s) {');
  lines.push('    if (*p == \'{\') {');
  lines.push('      const char *e = strchr(p, \'}\');');
  lines.push('      if (!e) return 0;');
  lines.push('      size_t nl = (size_t)(e - p - 1);');
  lines.push('      const char *slash = strchr(s, \'/\');');
  lines.push('      size_t vn = slash ? (size_t)(slash - s) : strlen(s);');
  lines.push('      if (nl == strlen(want) && strncmp(p + 1, want, nl) == 0) {');
  lines.push('        if (vn >= n) return 0;');
  lines.push('        memcpy(out, s, vn); out[vn] = 0; return 1;');
  lines.push('      }');
  lines.push('      p = e + 1; s += vn; continue;');
  lines.push('    }');
  lines.push('    if (*p != *s) return 0;');
  lines.push('    p++; s++;');
  lines.push('  }');
  lines.push('  return 0;');
  lines.push('}');
  lines.push('');
  lines.push(`int speckl_http_route_count(void) { return ${bind.actions.length + bind.queries.length + 1}; }`);
  lines.push('int speckl_http_match(const char *method, const char *path, SpecklHttpMatch *out) {');
  lines.push('  memset(out, 0, sizeof(*out));');
  lines.push('  out->kind = SPECKL_HTTP_NONE;');
  lines.push(`  if (strcmp(method, ${JSON.stringify(bind.state!.method)}) == 0 && path_eq(${JSON.stringify(bind.state!.path)}, path, (char(*)[128])0, NULL, 0)) {`);
  lines.push('    out->kind = SPECKL_HTTP_STATE; return 1;');
  lines.push('  }');
  for (const q of bind.queries) {
    lines.push(`  if (strcmp(method, ${JSON.stringify(q.method)}) == 0 && path_eq(${JSON.stringify(q.path)}, path, (char(*)[128])0, NULL, 0)) {`);
    lines.push(`    out->kind = SPECKL_HTTP_QUERY; strncpy(out->query, ${JSON.stringify(q.name)}, sizeof(out->query) - 1); return 1;`);
    lines.push('  }');
  }
  bind.actions.forEach((route, ri) => {
    const action = model.actions.find(a => a.name === route.name)!;
    const id = model.actions.indexOf(action);
    lines.push(`  if (strcmp(method, ${JSON.stringify(route.method)}) == 0) {`);
    lines.push(`    char caps_${ri}[8][128]; const char *nm_${ri}[8];`);
    lines.push(`    if (path_eq(${JSON.stringify(route.path)}, path, caps_${ri}, nm_${ri}, 8)) {`);
    lines.push('      out->kind = SPECKL_HTTP_ACTION;');
    lines.push(`      out->action = ${id};`);
    lines.push(`      out->nargs = ${action.params.length};`);
    action.params.forEach((p, pi) => {
      const arg = route.args.find(a => a.param === p.name)!;
      lines.push(`      out->src[${pi}] = ${srcConst(arg.source)};`);
      lines.push(`      strncpy(out->field[${pi}], ${JSON.stringify(arg.field)}, sizeof(out->field[${pi}]) - 1);`);
      lines.push(`      out->ptype[${pi}] = ${ptypeConst(p.type)};`);
      if (arg.source === 'path') {
        lines.push(`      if (!cap_named(${JSON.stringify(route.path)}, path, ${JSON.stringify(arg.field)}, out->cap[${pi}], sizeof(out->cap[${pi}]))) return 0;`);
      }
    });
    lines.push('      return 1;');
    lines.push('    }');
    lines.push('  }');
  });
  lines.push('  return 0;');
  lines.push('}');
  lines.push('');
  lines.push('int speckl_http_query_json(const SpecklState *s, const char *name, char *buf, size_t n) {');
  for (const q of bind.queries) {
    const v = model.vars.find(x => x.name === q.name)!;
    lines.push(`  if (strcmp(name, ${JSON.stringify(q.name)}) == 0) {`);
    lines.push(`    ${queryPrint(v.type, `s->${cIdent(q.name)}`, 'buf', 'n')}`);
    lines.push('    return 1;');
    lines.push('  }');
  }
  lines.push('  (void)s; (void)buf; (void)n;');
  lines.push('  return 0;');
  lines.push('}');
  lines.push('');
  lines.push('int speckl_http_sim_request(uint32_t action, const int64_t *args, uint32_t nargs, char *out, size_t n) {');
  bind.actions.forEach(route => {
    const action = model.actions.find(a => a.name === route.name)!;
    const id = model.actions.indexOf(action);
    lines.push(`  if (action == ${id} && nargs == ${action.params.length}) {`);
    const pathArgs = route.args.filter(a => a.source === 'path');
    const bodyArgs = route.args.filter(a => a.source === 'body');
    const queryArgs = route.args.filter(a => a.source === 'query');
    lines.push('    char path[256];');
    if (pathArgs.length === 0) {
      lines.push(`    snprintf(path, sizeof path, ${JSON.stringify(route.path)});`);
    } else {
      lines.push(`    snprintf(path, sizeof path, ${JSON.stringify(route.path)});`);
      for (const a of pathArgs) {
        const pi = action.params.findIndex(p => p.name === a.param);
        const p = action.params[pi];
        lines.push('    { char tmp[256]; char val[128];');
        if (p.type.k === 'str') {
          lines.push(`      { const char *_sv = speckl_string((uint32_t)args[${pi}]); snprintf(val, sizeof val, "%s", _sv && _sv[0] ? _sv : speckl_string(0)); }`);
        } else {
          lines.push(`      snprintf(val, sizeof val, "%lld", (long long)args[${pi}]);`);
        }
        lines.push(`      char *hit = strstr(path, "{${a.field}}");`);
        lines.push('      if (!hit) return 0;');
        lines.push('      snprintf(tmp, sizeof tmp, "%.*s%s%s", (int)(hit - path), path, val, hit + ' + (`{${a.field}}`.length) + ');');
        lines.push('      strncpy(path, tmp, sizeof path - 1); }');
      }
    }
    if (queryArgs.length) {
      lines.push('    char q[256]; q[0] = 0;');
      queryArgs.forEach((a, qi) => {
        const pi = action.params.findIndex(p => p.name === a.param);
        const p = action.params[pi];
        if (p.type.k === 'str') {
          lines.push(`    snprintf(q + strlen(q), sizeof q - strlen(q), "%s${a.field}=%s", ${qi} ? "&" : "?", speckl_string((uint32_t)args[${pi}]));`);
        } else {
          lines.push(`    snprintf(q + strlen(q), sizeof q - strlen(q), "%s${a.field}=%lld", ${qi} ? "&" : "?", (long long)args[${pi}]);`);
        }
      });
      lines.push('    strncat(path, q, sizeof path - strlen(path) - 1);');
    }
    if (bodyArgs.length) {
      lines.push('    char body[512]; size_t bo = 0; body[bo++] = \'{\';');
      bodyArgs.forEach((a, bi) => {
        const pi = action.params.findIndex(p => p.name === a.param);
        const p = action.params[pi];
        if (bi) lines.push('    body[bo++] = \',\';');
        if (p.type.k === 'str') {
          lines.push(`    bo += (size_t)snprintf(body + bo, sizeof body - bo, "\\"${a.field}\\":\\"%s\\"", speckl_string((uint32_t)args[${pi}]));`);
        } else if (p.type.k === 'bool') {
          lines.push(`    bo += (size_t)snprintf(body + bo, sizeof body - bo, "\\"${a.field}\\":%s", args[${pi}] ? "true" : "false");`);
        } else {
          lines.push(`    bo += (size_t)snprintf(body + bo, sizeof body - bo, "\\"${a.field}\\":%lld", (long long)args[${pi}]);`);
        }
      });
      lines.push('    body[bo++] = \'}\'; body[bo] = 0;');
      lines.push(`    snprintf(out, n, "${route.method} %s HTTP/1.1\\r\\nHost: sim\\r\\nContent-Type: application/json\\r\\nContent-Length: %zu\\r\\n\\r\\n%s", path, strlen(body), body);`);
    } else {
      lines.push(`    snprintf(out, n, "${route.method} %s HTTP/1.1\\r\\nHost: sim\\r\\nContent-Length: 0\\r\\n\\r\\n", path);`);
    }
    lines.push('    return 1;');
    lines.push('  }');
  });
  lines.push('  (void)args;');
  lines.push('  return 0;');
  lines.push('}');
  lines.push('');
  return lines.join('\n');
}

function srcConst(s: string): string {
  if (s === 'path') return 'SPECKL_SRC_PATH';
  if (s === 'query') return 'SPECKL_SRC_QUERY';
  return 'SPECKL_SRC_BODY';
}

function ptypeConst(t: NativeType): string {
  if (t.k === 'bool') return 'SPECKL_P_BOOL';
  if (t.k === 'str') return 'SPECKL_P_STR';
  return 'SPECKL_P_INT';
}

function queryPrint(t: NativeType, expr: string, buf: string, n: string): string {
  if (t.k === 'bool') return `snprintf(${buf}, ${n}, "{\\"value\\":%s}", ${expr} ? "true" : "false");`;
  if (t.k === 'str') return `snprintf(${buf}, ${n}, "{\\"value\\":\\"%s\\"}", speckl_string((uint32_t)${expr}));`;
  return `snprintf(${buf}, ${n}, "{\\"value\\":%lld}", (long long)${expr});`;
}

function cIdent(name: string): string {
  return name.replace(/[^A-Za-z0-9_]/g, '_');
}
