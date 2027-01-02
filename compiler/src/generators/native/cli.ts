import { buildNative, compileNativeSpec, determinismCheck } from './build.js';
import { NativeError } from './error.js';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

export function runNativeCli(args: string[]): number {
  const cmd = args[0];
  try {
    if (!cmd || cmd === '--help' || cmd === '-h') {
      console.log('Usage:');
      console.log('  speckl native build <file.speckdl> [-o dir] [--no-static] [--no-conform]');
      console.log('  speckl native dst <file.speckdl> [--seed0 N] [--runs N] [--steps N] [--fails FILE]');
      console.log('  speckl native determinism <file.speckdl>');
      console.log('  speckl <file.speckdl> -t native -o dir');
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
    throw new NativeError('(cli)', `unknown native command ${cmd}`);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}
