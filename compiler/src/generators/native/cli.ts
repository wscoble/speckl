import { buildNative, compileNativeSpec, determinismCheck } from './build.js';
import { NativeError } from './error.js';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { parseSpeckFile } from '../../parser.js';
import { expandImports } from '../../imports.js';
import { lower } from '../../ir/lower.js';
import { lowerNative, fillRecordFields } from './lower.js';
import { requireHttpBind } from './bind.js';
import { openApiFromBind } from './openapi-bind.js';
import { compileHttpApp, compileHttpStatic, conformHttp, mutationHttpCaught, runHttpSim } from './http-wire.js';
import { generateNative } from './index.js';

export async function runNativeCli(args: string[]): Promise<number> {
  const cmd = args[0];
  try {
    if (!cmd || cmd === '--help' || cmd === '-h') {
      console.log('Usage:');
      console.log('  speckl native build <file.speckdl> [-o dir] [--no-static] [--no-conform]');
      console.log('  speckl native dst <file.speckdl> [--seed0 N] [--runs N] [--steps N] [--fails FILE]');
      console.log('  speckl native determinism <file.speckdl>');
      console.log('  speckl native http-conform <file.speckdl> [-o dir]');
      console.log('  speckl native http-sim <file.speckdl> [--seed N] [--runs N] [--steps N]');
      console.log('  speckl <file.speckdl> -t native -o dir');
      console.log('  speckl openapi <file.speckdl> [-o file]');
      return cmd ? 0 : 1;
    }
    if (cmd === 'build') {
      const file = args[1];
      if (!file) throw new NativeError('(cli)', 'native build needs a spec file');
      const o = flag(args, '-o') ?? flag(args, '--output-dir') ?? './out-native';
      const results = buildNative(file, {
        outDir: o,
        staticMusl: !args.includes('--no-static'),
        conform: !args.includes('--no-conform'),
        mutate: !args.includes('--no-mutate'),
      });
      for (const r of results) {
        console.log(`built ${r.model.name}: checked=${r.checked} release=${r.release}${r.staticBin ? ` static=${r.staticBin}` : ''}`);
        if (r.invariantViolations.length) {
          console.log(`invariant violations: ${r.invariantViolations.join(', ')}`);
        }
        if (r.exploration) {
          console.log(`exploration: ${r.exploration.method} states=${r.exploration.states} exhausted=${r.exploration.exhausted}`);
        }
        if (r.conformance) console.log(`conformance: ${r.conformance.ok ? 'pass' : 'fail'}`);
        if (r.mutationCaught !== undefined) console.log(`mutation caught: ${r.mutationCaught}`);
      }
      return 0;
    }
    if (cmd === 'dst') {
      const file = args[1];
      if (!file) throw new NativeError('(cli)', 'native dst needs a spec file');
      const o = path.resolve(flag(args, '-o') ?? './out-native');
      const models = compileNativeSpec(file, o);
      if (models.length === 0) throw new NativeError('(cli)', 'native dst produced no model');
      let status = 0;
      for (const model of models) {
        if (model.invariants.length === 0) {
          throw new NativeError(model.name, 'DST requires at least one invariant; this spec has zero invariants');
        }
        const dir = path.join(o, model.name);
        const bin = path.join(dir, `${model.name}_dst`);
        const built = spawnSync('clang', ['-O2', '-DSPECKL_RELEASE', '-o', bin, 'speckl_dst.c', `${model.name}_core.c`, `${model.name}_tables.c`, '-I', dir], { cwd: dir, encoding: 'utf8' });
        if (built.status !== 0) throw new NativeError(model.name, built.stderr || 'dst compile failed');
        const dstArgs = ['--seed0', flag(args, '--seed0') ?? '1', '--runs', flag(args, '--runs') ?? '200', '--steps', flag(args, '--steps') ?? '40'];
        const fails = flag(args, '--fails');
        if (fails) dstArgs.push('--fails', fails);
        const run = spawnSync(bin, dstArgs, { encoding: 'utf8' });
        process.stdout.write(run.stdout);
        process.stderr.write(run.stderr);
        if ((run.status ?? 1) !== 0) status = run.status ?? 1;
      }
      return status;
    }
    if (cmd === 'determinism') {
      const file = args[1];
      if (!file) throw new NativeError('(cli)', 'native determinism needs a spec file');
      const r = determinismCheck(file);
      console.log(r.detail);
      return r.ok ? 0 : 1;
    }
    if (cmd === 'http-conform' || cmd === 'http-sim') {
      return await runHttpCli(cmd, args);
    }
    throw new NativeError('(cli)', `unknown native command ${cmd}`);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
}

async function runHttpCli(cmd: string, args: string[]): Promise<number> {
  const file = args[1];
  if (!file) throw new NativeError('(cli)', `native ${cmd} needs a spec file`);
  const clang = spawnSync('clang', ['--version'], { encoding: 'utf8' });
  if (clang.status !== 0) throw new NativeError('(cli)', 'clang is required');
  const o = path.resolve(flag(args, '-o') ?? './out-native');
  const parsed = parseSpeckFile(file);
  const ast = expandImports(parsed, file);
  const ir = lower(ast, { filePath: file, resolveImports: true });
  const models = generateNative(ir, o, ast);
  if (models.length === 0) throw new NativeError('(cli)', 'no model');
  const model = models[0];
  fillRecordFields(model);
  const bind = requireHttpBind(file, model);
  const dir = path.join(o, model.name);
  const bin = compileHttpApp(model, dir);
  if (cmd === 'http-sim') {
    const seed = Number(flag(args, '--seed') ?? '1');
    const runs = Number(flag(args, '--runs') ?? '40');
    const steps = Number(flag(args, '--steps') ?? '20');
    const sim = runHttpSim(bin, seed, runs, steps);
    process.stdout.write(sim.stdout);
    process.stderr.write(sim.stderr);
    return sim.status;
  }
  const conf = await conformHttp(model, bind, bin);
  if (!conf.ok) {
    console.error(conf.mismatches.join('\n'));
    return 1;
  }
  const staticBin = compileHttpStatic(model, dir);
  const st = await conformHttp(model, bind, staticBin);
  if (!st.ok) {
    console.error(st.mismatches.map(m => `static: ${m}`).join('\n'));
    return 1;
  }
  const caught = await mutationHttpCaught(model, bind, dir);
  if (!caught) {
    console.error('HTTP mutation was not caught');
    return 1;
  }
  console.log(`http exploration: ${conf.exploration.method} states=${conf.exploration.states} exhausted=${conf.exploration.exhausted}`);
  console.log('http conformance: pass');
  console.log('http mutation caught: true');
  return 0;
}

export function runOpenApiCli(args: string[]): number {
  try {
    const file = args[0];
    if (!file || file === '--help') {
      console.log('Usage: speckl openapi <file.speckdl> [-o file]');
      return file ? 0 : 1;
    }
    const parsed = parseSpeckFile(file);
    const ast = expandImports(parsed, file);
    const ir = lower(ast, { filePath: file, resolveImports: true });
    const source = fs.readFileSync(file, 'utf8');
    const [model] = lowerNative(ir, ast, source);
    fillRecordFields(model);
    const bind = requireHttpBind(file, model);
    const doc = openApiFromBind(bind, model);
    const out = flag(['openapi', ...args], '-o');
    const text = JSON.stringify(doc, null, 2) + '\n';
    if (out) fs.writeFileSync(out, text);
    else process.stdout.write(text);
    return 0;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

export { compileHttpStatic };
