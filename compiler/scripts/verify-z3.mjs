#!/usr/bin/env node
// scripts/verify-z3.mjs
//
// Runs real Z3 verification over every example spec.
//
// For each examples/*.speckdl:
//   1. Compile to SMT-LIB2 (both the AST-driven and IR-driven Z3 backends).
//   2. Run the z3 binary on each emitted .smt2 / .ir.smt2 file.
//   3. Compare EVERY (check-sat) answer against the `; speckl-expect:` marker
//      that precedes it. Each verify block is its own obligation; any one
//      failing fails the file (earlier ones are never masked by later ones).
//   4. On unexpected `sat` (a violated property), render a human-readable
//      counterexample: a per-step state trace from the solver model.
//
// Exit code is nonzero if any file errors in Z3, mismatches its expectation,
// or produces no solver result. Exit 2 means "z3 not available" — CI decides
// whether that is fatal.
//
// Usage: node scripts/verify-z3.mjs [<spec.speckdl|dir> ...] [--examples <dir>] [--depth <n>] [--keep]
//        speckl verify [<spec.speckdl|dir> ...] [--examples <dir>] [--depth <n>] [--keep]
//
// With no paths, verifies the repository's examples/ (or --examples <dir>).

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, readdirSync, readFileSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { judge, modelQueryFor, accountObligations } from './lib/obligations.mjs';
import { loadBaseline } from './lib/baseline.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const compilerDir = resolve(scriptDir, '..');
const repoDir = resolve(compilerDir, '..');
const compilerBin = process.env.SPECKL_BIN ?? join(compilerDir, 'dist', 'index.js');

// --- CLI args ---
const argv = process.argv.slice(2);
function argValue(flag, fallback) {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
}
const examplesDir = resolve(argValue('--examples', process.env.SPECKL_EXAMPLES ?? join(repoDir, 'examples')));
const depth = parseInt(argValue('--depth', '10'), 10);
const depthExplicit = argv.includes('--depth');
const keep = argv.includes('--keep');
if (argv.includes('--help') || argv.includes('-h')) {
  console.log('usage: speckl verify [<spec.speckdl|dir> ...] [--examples <dir>] [--depth <n>] [--keep]');
  console.log('Compiles each spec to SMT-LIB2 (AST and IR backends), runs z3, and checks every');
  console.log('verify obligation against its expected result. Exit 0 all pass, 1 any fail, 2 no z3.');
  console.log('');
  console.log('  --examples <dir>  with no spec paths, verify every spec in <dir> (default: the');
  console.log('                    repository examples/, or $SPECKL_EXAMPLES) and honour its');
  console.log('                    unchecked baseline, <dir>/.speckl-unchecked.json. Named specs');
  console.log('                    or directories get no baseline: any UNCHECKED obligation fails.');
  console.log('  --depth <n>       BMC depth (default 10). When given, overrides each');
  console.log('                    verify block\'s own depth. Without it, a verify block');
  console.log('                    keeps the depth written in the spec.');
  console.log('  --keep            keep the generated SMT files');
  process.exit(0);
}
// Positional paths: everything that is not a flag or a flag's value.
const valueFlags = new Set(['--examples', '--depth']);
const paths = [];
for (let i = 0; i < argv.length; i++) {
  if (valueFlags.has(argv[i])) { i++; continue; }
  if (!argv[i].startsWith('-')) paths.push(resolve(argv[i]));
}
if (!Number.isFinite(depth) || depth < 1) {
  console.error('verify-z3: --depth must be a positive integer');
  process.exit(1);
}

// --- Tool checks ---
const z3Path = process.env.Z3_BIN ?? 'z3';
const z3Check = spawnSync(z3Path, ['--version'], { encoding: 'utf-8' });
if (z3Check.error || z3Check.status !== 0) {
  console.error('verify-z3: z3 binary not found (set Z3_BIN to override).');
  console.error('Install z3 via your package manager (e.g. `sudo pacman -S z3` or `apt-get install z3`).');
  process.exit(2);
}
const z3Version = (z3Check.stdout ?? '').trim().replace('Z3 version ', 'v');

/** Run a command, capturing stdout/stderr. */
function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: 'utf-8', ...opts });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

/** Compile a spec file with the reference compiler. Throws on failure. */
function compile(file, outDir, target) {
  mkdirSync(outDir, { recursive: true });
  const args = [compilerBin, file, '-o', outDir, '-t', target, '-d', String(depth)];
  if (depthExplicit) args.push('--override-verify-depth');
  const res = run(process.execPath, args);
  if (res.status !== 0) {
    throw new Error(`compile failed (exit ${res.status}):\n${(res.stderr || res.stdout).slice(0, 400)}`);
  }
}

/** Run z3 on a file's contents, with a wall-clock timeout per file. */
const Z3_TIMEOUT_SECONDS = 30;
function runZ3(input) {
  return spawnSync(z3Path, ['-smt2', '-in', `-T:${Z3_TIMEOUT_SECONDS}`], {
    input,
    encoding: 'utf-8',
    timeout: (Z3_TIMEOUT_SECONDS + 10) * 1000,
  });
}

/**
 * Verdict input: the file without (get-model) — requesting a model after an
 * unsat check-sat is itself an error, which would mask the real result.
 * Models are requested separately for counterexample rendering.
 */
function stripGetModel(smt) {
  return smt.replace(/^\s*\(get-model\)\s*$/gm, '');
}

/**
 * Parse `(get-model)` output into { name: value } entries.
 * Handles the common flat cases (Bool/Int/Real values); complex values are
 * truncated by shorten() at render time.
 */
function parseModel(stdout) {
  const model = new Map();
  const re = /\(define-fun\s+(\S+)\s+\(\)\s+(\S+)\s*\n\s*([^\n]*?)\s*\)?\s*(?=\n)/g;
  let m;
  while ((m = re.exec(stdout)) !== null) {
    model.set(m[1], m[3] || '?');
  }
  return model;
}

/** Truncate a rendered value for display. */
function shorten(v) {
  return v.length > 60 ? v.slice(0, 57) + '…' : v;
}

/**
 * Render a counterexample for a violated property.
 * `modelStdout` is raw z3 stdout including the (get-model) block.
 * `smt` is the source file, used to identify invariant-instance define-funs
 * (which must not appear as "state" in the trace).
 * Returns a list of display lines.
 */
function renderCounterexample(modelStdout, smt) {
  const lines = [];
  const invariantBaseNames = new Set(
    [...smt.matchAll(/^;\s*verify\s+"([^"]+)"/gm)].map(m => m[1])
  );
  const model = parseModel(modelStdout);
  if (model.size === 0) return lines;

  // Group state-var bindings by BMC step (var_N suffix), excluding invariant
  // instances and derived define-funs.
  const steps = new Map();
  for (const [name, value] of model) {
    if (invariantBaseNames.has(name)) continue;
    const stepMatch = name.match(/^(.+)_(\d+)$/);
    if (!stepMatch) continue;
    if (invariantBaseNames.has(stepMatch[1])) continue;
    // Skip entries whose value is a compound expression (define-fun body),
    // not an atomic state value.
    if (/^\(/.test(value)) continue;
    const step = parseInt(stepMatch[2], 10);
    if (!steps.has(step)) steps.set(step, []);
    steps.get(step).push([stepMatch[1], value]);
  }

  if (steps.size > 0) {
    lines.push('      counterexample state trace (per BMC step):');
    for (const step of [...steps.keys()].sort((a, b) => a - b)) {
      const entries = steps.get(step).sort((a, b) => a[0].localeCompare(b[0]));
      lines.push(`        step ${step}: ${entries.map(([n, v]) => `${n}=${shorten(v)}`).join(', ')}`);
    }
  } else {
    lines.push('      counterexample model:');
    for (const [name, value] of [...model].sort((a, b) => a[0].localeCompare(b[0]))) {
      lines.push(`        ${name} = ${shorten(value)}`);
    }
  }
  return lines;
}

// --- Main ---

// Recurse into subdirectories so spec suites grouped by project
// (e.g. examples/speckl/) are verified too.
function findSpeckFiles(dir, prefix = '') {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...findSpeckFiles(join(dir, entry.name), rel));
    else if (entry.name.endsWith('.speckdl')) out.push(rel);
  }
  return out;
}
// Each entry: [absolute path, display name].
const specs = [];
const roots = paths.length > 0 ? paths : [examplesDir];
for (const root of roots) {
  if (!existsSync(root)) {
    console.error(`verify-z3: ${root} does not exist`
      + (paths.length === 0 ? ' (pass a spec file or directory: speckl verify <spec.speckdl|dir>)' : ''));
    process.exit(1);
  }
  if (statSync(root).isDirectory()) {
    for (const rel of findSpeckFiles(root).sort()) specs.push([join(root, rel), paths.length > 1 ? join(basename(root), rel) : rel]);
  } else {
    specs.push([root, basename(root)]);
  }
}
if (specs.length === 0) {
  console.error(`verify-z3: no .speckdl files found in ${roots.join(', ')}`);
  process.exit(1);
}

console.log(`Speckl Z3 verification — z3 ${z3Version}`);
console.log(`${paths.length > 0 ? 'Specs' : 'Examples'}: ${roots.join(', ')} (${specs.length} files), BMC depth ${depth}`);
console.log('');

const workDir = mkdtempSync(join(tmpdir(), 'speckl-verify-'));
const results = [];
let failed = 0;
// Acknowledged unchecked obligations (<examples>/.speckl-unchecked.json).
// Listed obligations are reported as UNCHECKED, never as passed; an entry
// that is now proven (or no longer declared) fails as stale.
// Only the examples directory run carries a baseline; explicitly named
// specs are verified with none (every unchecked obligation fails).
const namedSpecs = process.argv.slice(2).some((a, i, all) => !a.startsWith('-') && !['--examples', '--depth'].includes(all[i - 1] ?? ''));
const baseline = namedSpecs ? { path: null, entries: new Map() } : loadBaseline(examplesDir);
if (baseline.path) console.log(`Unchecked-obligation baseline: ${baseline.path}\n`);
const verifiedSpecs = new Set();

for (const [filePath, file] of specs) {
  const base = file.replace(/\.speckdl$/, '').replaceAll('/', '.');

  const specChecks = []; // every compiled SMT file for this spec, for obligation accounting
  verifiedSpecs.add(file);
  for (const [mode, target] of [['ast', 'z3'], ['ir', 'all-ir']]) {
    const outDir = join(workDir, `${base}.${mode}`);

    try {
      compile(filePath, outDir, target);
    } catch (e) {
      results.push({ file, mode, status: 'COMPILE-FAIL', detail: String(e.message).split('\n')[0].slice(0, 200) });
      failed++;
      continue;
    }

    const smtFiles = readdirSync(outDir).filter(f => f.endsWith('.smt2')).sort();
    if (smtFiles.length === 0) {
      results.push({ file, mode, status: 'NO-SMT', detail: 'no SMT output generated' });
      failed++;
      continue;
    }

    for (const smtName of smtFiles.sort()) {
      const smtPath = join(outDir, smtName);
      const smt = readFileSync(smtPath, 'utf-8');
      const check = { smt, obligations: [] };
      specChecks.push(check);
      if (!smt.includes('(check-sat')) {
        results.push({ file, mode, smt: smtName, status: 'SKIP', detail: 'nothing to check (no check-sat)' });
        continue; // not a failure — nothing verifiable in this speck
      }
      const res = runZ3(stripGetModel(smt));
      if (res.error || res.status === null) {
        results.push({ file, mode, smt: smtName, status: 'Z3-TIMEOUT', detail: `exceeded ${Z3_TIMEOUT_SECONDS}s solver budget` });
        failed++;
        continue;
      }
      const verdict = judge(smt, res.stdout, res.stderr);
      check.obligations = verdict.obligations;
      for (const o of verdict.obligations) {
        const mark = o.ok ? '✓' : '✗';
        const what = o.ok ? o.got : (o.expect === 'unsat' && o.got === 'sat' ? 'VIOLATED — sat (expected unsat)'
          : o.expect === 'sat' && o.got === 'unsat' ? 'contradiction — unsat (expected sat)' : `got ${o.got}${o.expect ? ` (expected ${o.expect})` : ''}`);
        const note = o.ok && o.degraded ? ` (consistency only, not a proof: ${o.degraded})` : '';
        console.log(`  ${mark} ${file} [${mode}] ${smtName} · ${o.label}: ${what}${note}`);
        if (!o.ok && o.expect === 'unsat' && o.got === 'sat') {
          const rerun = runZ3(modelQueryFor(smt, o));
          for (const line of renderCounterexample(rerun.stdout, smt)) console.log(line);
        }
      }
      const n = verdict.obligations.length;
      if (verdict.status === 'OK') {
        results.push({ file, mode, smt: smtName, status: 'OK', detail: `${n}/${n} check(s) answered as expected` });
      } else {
        results.push({ file, mode, smt: smtName, status: verdict.status, detail: verdict.detail });
        failed++;
      }
    }
  }

  // Fail closed: every declared verify block must be proven by some backend.
  const { unchecked } = accountObligations(specChecks);
  const acknowledged = baseline.entries.get(file) ?? new Map();
  for (const u of unchecked) {
    const why = u.reasons.join('; ');
    if (acknowledged.has(u.key)) {
      results.push({ file, mode: 'obligation', smt: u.key, status: 'UNCHECKED', detail: `acknowledged in baseline — ${why}`, acknowledged: true });
      console.log(`  ! ${file} · ${u.key}: UNCHECKED (acknowledged in baseline) — ${why}`);
    } else {
      results.push({ file, mode: 'obligation', smt: u.key, status: 'UNCHECKED', detail: why });
      console.log(`  ✗ ${file} · ${u.key}: UNCHECKED — ${why}`);
      failed++;
    }
  }
  for (const key of acknowledged.keys()) {
    if (!unchecked.some(u => u.key === key)) {
      results.push({ file, mode: 'obligation', smt: key, status: 'STALE-BASELINE', detail: 'listed as unchecked but now proven or no longer declared; remove it from the baseline' });
      failed++;
    }
  }
}
for (const [file] of baseline.entries) {
  if (!verifiedSpecs.has(file)) {
    results.push({ file, mode: 'obligation', status: 'STALE-BASELINE', detail: 'baseline names a spec that was not verified' });
    failed++;
  }
}

if (!keep) {
  rmSync(workDir, { recursive: true, force: true });
} else {
  console.log(`\nKept working dir: ${workDir}`);
}

// --- Summary ---
console.log('\n════════════════════════════════════════════════════');
console.log(' Z3 verification summary');
console.log('════════════════════════════════════════════════════');
const label = r => `${r.file} [${r.mode}]${r.smt ? ' ' + r.smt : ''}`;
const width = Math.max(...results.map(r => label(r).length), 30);
for (const r of results) {
  const icon = r.status === 'OK' ? '✓' : r.acknowledged ? '!' : '✗';
  console.log(` ${icon} ${label(r).padEnd(width + 2)} ${r.status}${r.detail ? ' — ' + r.detail : ''}`);
}
const ok = results.filter(r => r.status === 'OK').length;
const skipped = results.filter(r => r.status === 'SKIP').length;
const acked = results.filter(r => r.acknowledged).length;
console.log('────────────────────────────────────────────────────');
console.log(` ${ok}/${results.length} checks passed, ${failed} failed, ${skipped} skipped` +
  (acked ? `, ${acked} unchecked obligation(s) acknowledged in baseline (not passed)` : ''));

if (failed > 0) process.exit(1);