import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { bracketSpatial, branchSpatial, freezeSpatial, replaySpatial, type SpatialBracket } from './bracket.js';
import { extractSpatialBlock, inheritedSpatialInvariants } from './input.js';

const usage = `Usage: speckl spatial
  bracket <model> --context <json> --potential <json> --seed N --count N -o <sheet.json> [--inline]
  freeze <sheet.json> --pick N -o <lock.json>
  branch <lock.json> --vary <channel,...> --seed N --count N -o <sheet.json>
  replay <lock.json> -o <model.json>`;

export function runBracket(args: string[]): void {
  const [command, ...rest] = args;
  const options: Record<string, string[]> = {
    bracket: ['context', 'potential', 'seed', 'count'], freeze: ['pick'], branch: ['vary', 'seed', 'count'], replay: [],
  };
  if (command === '--help' || rest.includes('--help')) { console.log(usage); return; }
  const required = [...options[command], 'output'];
  const { positionals, values, tokens } = parseArgs({
    args: rest, allowPositionals: true, tokens: true,
    options: {
      ...Object.fromEntries(required.map(k => [k, { type: 'string' }])),
      output: { type: 'string', short: 'o' },
      ...(command === 'bracket' ? { inline: { type: 'boolean' as const } } : {}),
    } as Record<string, {type: 'string' | 'boolean'; short?: string}>,
  });
  const flags = tokens.filter(t => t.kind === 'option').map(t => t.name);
  if (new Set(flags).size !== flags.length) throw new Error('Duplicate spatial option');
  if (positionals.length !== 1 || required.some(k => !values[k])) throw new Error(usage);
  const file = positionals[0];
  const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
  function number(key: string): number {
    const text = String(values[key]);
    if (!/^\d+$/.test(text)) throw new Error(`Expected an unsigned integer for --${key}`);
    return Number(text);
  }
  function generate() {
    if (command === 'freeze') return freezeSpatial(read(file), number('pick'));
    if (command === 'replay') return replaySpatial(read(file));
    const parameters = { seed: number('seed'), count: number('count') };
    if (command === 'branch') return branchSpatial(read(file), { ...parameters, vary: String(values.vary).split(',') });
    const text = readFileSync(file, 'utf8');
    const source = values.inline ? extractSpatialBlock(text, file) : text;
    const invariants = values.inline ? inheritedSpatialInvariants(text, file) : [];
    return bracketSpatial(source, read(String(values.context)), read(String(values.potential)), parameters, invariants);
  }
  const result = generate();
  // An exploration must never overwrite its input, parent lock or prior selection.
  writeFileSync(String(values.output), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  if ('candidates' in result) report(result);
}

function report({ candidates }: SpatialBracket) {
  for (const c of candidates) {
    const values = Object.entries(c.pins).map(([k, v]) => `${k}=${v}`).join(' ');
    console.log(`${c.index} ${c.status} ${values}${c.status === 'rejected' ? ': ' + c.reason : ''}`);
  }
  const accepted = candidates.filter(c => c.status === 'accepted').length;
  console.log(`${accepted}/${candidates.length} accepted; ${candidates.length - accepted} rejected`);
  if (!accepted) process.exitCode = 1;
}
