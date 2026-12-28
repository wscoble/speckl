/** Read-only validation for generic JSON ContactAssembly route tables. */
export interface ContactAssemblyGraph { handlers: readonly string[]; nodes: readonly { state: Readonly<Record<string, unknown>>; next: Readonly<Record<string, unknown>> }[] }
export interface ContactAssemblyRoute { when: readonly string[]; action: string; response: string }
export interface ContactAssembly { kind: 'ContactAssembly'; inputs: readonly string[]; routes: readonly ContactAssemblyRoute[]; responses: Readonly<Record<string, unknown>> }
export interface ContactAssemblyReport { inputs: readonly string[]; routeCount: number; actions: readonly string[]; responses: readonly string[]; masksCovered: number; masksExpected: number }
const fail = (message: string): never => { throw new Error(`ContactAssembly: ${message}`); };
const id = /^[A-Za-z][A-Za-z0-9_]*$/;
export function validateContactAssembly(value: unknown, graph: ContactAssemblyGraph, maxInputs = 20): ContactAssemblyReport {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('expected an object');
  const a = value as Partial<ContactAssembly>;
  if (a.kind !== 'ContactAssembly' || !Array.isArray(a.inputs) || !Array.isArray(a.routes) || !a.responses || typeof a.responses !== 'object' || Array.isArray(a.responses)) fail('invalid ContactAssembly shape');
  if (!Number.isInteger(maxInputs) || maxInputs < 0 || maxInputs > 30) fail('invalid input bound');
  const assembly = a as ContactAssembly;
  if (assembly.inputs.length > maxInputs) fail(`input count exceeds safe bound ${maxInputs}`);
  const inputs = new Set<string>();
  for (const input of assembly.inputs) { if (typeof input !== 'string' || !id.test(input) || inputs.has(input)) fail(`invalid or duplicate input ${String(input)}`); inputs.add(input); }
  const handlers = new Set(graph.handlers);
  const masks = new Set<string>();
  const responseNames = new Set(Object.keys(assembly.responses));
  for (const [name, response] of Object.entries(assembly.responses)) {
    if (!name || !response || typeof response !== 'object' || Array.isArray(response) || !Object.keys(response as object).length) fail(`invalid response ${name}`);
    for (const [field, datum] of Object.entries(response as Record<string, unknown>)) {
      if (!field || !(typeof datum === 'string' || typeof datum === 'boolean' || (typeof datum === 'number' && Number.isFinite(datum)))) fail(`invalid response value ${name}.${field}`);
    }
  }
  for (const r of assembly.routes) {
    if (!r || !Array.isArray(r.when) || typeof r.action !== 'string' || typeof r.response !== 'string') fail('invalid route');
    const seen = new Set<string>();
    for (const input of r.when) { if (!inputs.has(input) || seen.has(input)) fail(`unknown or duplicate route input ${String(input)}`); seen.add(input); }
    const mask = [...seen].sort().join('\0');
    if (masks.has(mask)) fail(`duplicate route mask ${mask}`);
    masks.add(mask);
    if (!handlers.has(r.action)) fail(`unknown action ${r.action}`);
    if (!responseNames.has(r.response)) fail(`unknown response ${r.response}`);
  }
  const expected = 2 ** inputs.size;
  if (masks.size !== expected) fail(`route masks are not exhaustive: ${masks.size}/${expected}`);
  return { inputs: [...assembly.inputs], routeCount: assembly.routes.length, actions: [...new Set(assembly.routes.map(r => r.action))].sort(), responses: [...new Set(assembly.routes.map(r => r.response))].sort(), masksCovered: masks.size, masksExpected: expected };
}
