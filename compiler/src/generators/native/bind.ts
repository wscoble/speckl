// HTTP binding files sit next to a speck. Behavior specs stay transport-agnostic.
// Later phases add sibling .proto.bind, .tcp.bind, and .grpc.bind files with
// the same loader shape. SpeckDL `interface` remains a type construct (enum or
// record), so an `interface http` block would collide with that parser.

import fs from 'node:fs';
import path from 'node:path';
import { nativeFail } from './error.js';
import type { NativeModel, NativeType } from './types.js';

export type BindVerb = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type BindSource = 'body' | 'path' | 'query';

export interface BindArg {
  param: string;
  source: BindSource;
  field: string;
}

export interface BindAction {
  name: string;
  method: BindVerb;
  path: string;
  args: BindArg[];
}

export interface BindQuery {
  name: string;
  method: BindVerb;
  path: string;
}

export interface HttpBind {
  name: string;
  speck: string;
  refuse: number;
  state: { method: BindVerb; path: string } | null;
  queries: BindQuery[];
  actions: BindAction[];
  sourcePath: string;
}

const VERBS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const SOURCES = new Set(['body', 'path', 'query']);

export function bindPathForSpec(specFile: string): string {
  return specFile.replace(/\.speckdl$/i, '') + '.http.bind';
}

export function findHttpBind(specFile: string): string | null {
  const candidate = bindPathForSpec(specFile);
  return fs.existsSync(candidate) ? candidate : null;
}

export function parseHttpBind(text: string, sourcePath = '(bind)'): HttpBind {
  const lines = text.split(/\r?\n/);
  let i = 0;
  const skip = () => {
    while (i < lines.length) {
      const t = lines[i].trim();
      if (!t || t.startsWith('//') || t.startsWith('#')) { i++; continue; }
      break;
    }
  };
  skip();
  const header = lines[i]?.trim() ?? '';
  const hm = header.match(/^bind\s+http\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{$/);
  if (!hm) nativeFail(sourcePath, 'binding must start with `bind http Name {`');
  i++;
  const bind: HttpBind = {
    name: hm[1],
    speck: '',
    refuse: 409,
    state: null,
    queries: [],
    actions: [],
    sourcePath,
  };
  let current: BindAction | null = null;
  let closed = false;
  for (; i < lines.length; i++) {
    const raw = lines[i];
    const t = raw.trim();
    if (!t || t.startsWith('//') || t.startsWith('#')) continue;
    if (t === '}') { closed = true; i++; break; }
    const speck = t.match(/^speck\s+([A-Za-z_][A-Za-z0-9_]*)$/);
    if (speck) { bind.speck = speck[1]; current = null; continue; }
    const refuse = t.match(/^refuse\s+(\d+)$/);
    if (refuse) {
      const n = Number(refuse[1]);
      if (n < 400 || n > 499) nativeFail(sourcePath, `refuse status ${n} is not a 4xx code`);
      bind.refuse = n;
      current = null;
      continue;
    }
    const state = t.match(/^state\s+(GET|POST|PUT|PATCH|DELETE)\s+(\S+)$/);
    if (state) {
      bind.state = { method: state[1] as BindVerb, path: state[2] };
      current = null;
      continue;
    }
    const query = t.match(/^query\s+([A-Za-z_][A-Za-z0-9_]*)\s+(GET|POST|PUT|PATCH|DELETE)\s+(\S+)$/);
    if (query) {
      bind.queries.push({ name: query[1], method: query[2] as BindVerb, path: query[3] });
      current = null;
      continue;
    }
    const action = t.match(/^action\s+([A-Za-z_][A-Za-z0-9_]*)\s+(GET|POST|PUT|PATCH|DELETE)\s+(\S+)$/);
    if (action) {
      current = { name: action[1], method: action[2] as BindVerb, path: action[3], args: [] };
      bind.actions.push(current);
      continue;
    }
    const arg = t.match(/^arg\s+([A-Za-z_][A-Za-z0-9_]*)\s+(body|path|query)\s+([A-Za-z_][A-Za-z0-9_]*)$/);
    if (arg) {
      if (!current) nativeFail(sourcePath, `arg ${arg[1]} is not inside an action`);
      current.args.push({ param: arg[1], source: arg[2] as BindSource, field: arg[3] });
      continue;
    }
    nativeFail(sourcePath, `cannot parse binding line: ${t}`);
  }
  if (!closed) nativeFail(sourcePath, 'binding is missing a closing `}`');
  skip();
  if (i < lines.length && lines.slice(i).some(l => l.trim() && !l.trim().startsWith('//') && !l.trim().startsWith('#'))) {
    nativeFail(sourcePath, 'trailing text after the binding block');
  }
  if (!bind.speck) nativeFail(sourcePath, 'binding is missing `speck Name`');
  return bind;
}

export function loadHttpBind(file: string): HttpBind {
  return parseHttpBind(fs.readFileSync(file, 'utf8'), file);
}

export function validateHttpBind(bind: HttpBind, model: NativeModel): void {
  if (bind.speck !== model.name) {
    nativeFail(model.name, `binding speck ${bind.speck} does not match model ${model.name}`);
  }
  if (!bind.state) nativeFail(model.name, 'binding is missing a state route');
  if (bind.state.method !== 'GET') nativeFail(model.name, 'state route must be GET');
  const paths = new Set<string>();
  const take = (method: string, p: string) => {
    const key = `${method} ${p}`;
    if (paths.has(key)) nativeFail(model.name, `duplicate route ${key}`);
    paths.add(key);
    if (!p.startsWith('/')) nativeFail(model.name, `route ${p} must start with /`);
  };
  take(bind.state.method, bind.state.path);
  for (const q of bind.queries) {
    if (q.method !== 'GET') nativeFail(model.name, `query ${q.name} must be GET`);
    if (!model.vars.some(v => v.name === q.name)) nativeFail(model.name, `query ${q.name} is not a state variable`);
    take(q.method, q.path);
  }
  const seen = new Set<string>();
  for (const route of bind.actions) {
    if (seen.has(route.name)) nativeFail(model.name, `action ${route.name} is bound twice`);
    seen.add(route.name);
    const action = model.actions.find(a => a.name === route.name);
    if (!action) nativeFail(model.name, `binding names unknown action ${route.name}`);
    take(route.method, route.path);
    const mapped = new Set(route.args.map(a => a.param));
    for (const p of action.params) {
      if (!mapped.has(p.name)) nativeFail(model.name, `action ${route.name} is missing arg ${p.name}`);
      if (!supportedParam(p.type)) {
        nativeFail(model.name, `action ${route.name} parameter ${p.name} has unsupported HTTP type ${p.type.k}`);
      }
    }
    for (const a of route.args) {
      if (!action.params.some(p => p.name === a.param)) {
        nativeFail(model.name, `action ${route.name} maps unknown parameter ${a.param}`);
      }
    }
    const placeholders = [...route.path.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map(m => m[1]);
    for (const a of route.args.filter(x => x.source === 'path')) {
      if (!placeholders.includes(a.field)) {
        nativeFail(model.name, `action ${route.name} path arg ${a.field} is not in ${route.path}`);
      }
    }
  }
  for (const action of model.actions) {
    if (!seen.has(action.name)) nativeFail(model.name, `action ${action.name} has no HTTP route`);
  }
}

function supportedParam(t: NativeType): boolean {
  return t.k === 'bool' || t.k === 'int' || t.k === 'str';
}

export function requireHttpBind(specFile: string, model: NativeModel): HttpBind {
  const file = findHttpBind(specFile);
  if (!file) nativeFail(model.name, `missing HTTP binding ${path.basename(bindPathForSpec(specFile))}`);
  const bind = loadHttpBind(file);
  validateHttpBind(bind, model);
  return bind;
}

export { VERBS, SOURCES };
