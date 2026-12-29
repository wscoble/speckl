#!/usr/bin/env node
// Benchmark BMC depths for the six Kubernetes SpeckDL examples.
//
 // Depth lives on each verify block. This script rewrites depths in temp
 // copies, compiles the AST Z3 backend, times each obligation, and BFS-
 // explores the Nat/Bool state machine for a completeness signal.
 //
 // Usage (from repo root or this directory):
 //   node examples/bench/k8s-bmc/run.mjs
 //   node examples/bench/k8s-bmc/run.mjs --depths 8,15,20,25 --timeout 180
 //
 // Writes results.json and results.md next to this script. Does not change
 // committed verify depths in the example specs.

import { spawnSync } from 'node:child_process';
import {
  mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const here = dirname(fileURLToPath(import.meta.url));
const repoDir = resolve(here, '../../..');
const compilerDir = join(repoDir, 'compiler');
const examplesDir = join(repoDir, 'examples');

function argValue(flag, fallback) {
  const i = process.argv.indexOf(flag);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}

const DEPTHS = argValue('--depths', '8,15,20,25').split(',').map((s) => parseInt(s.trim(), 10));
const Z3_TIMEOUT_S = parseInt(argValue('--timeout', '180'), 10);
const NAT_CAP = parseInt(argValue('--nat-cap', '8'), 10);
const SPECS = [
  'K8sApiObjectLifecycle',
  'K8sControllerReconcile',
  'K8sFinalizers',
  'K8sGarbageCollection',
  'K8sPodLifecycle',
  'K8sWorkOrderOperator',
];

// Vars that grow without a natural enum bound. No finite BMC depth is complete
// for Always properties that depend on them continuing to increase.
const UNBOUNDED = {
  K8sApiObjectLifecycle: [
    'generation', 'resourceVersion', 'clientResourceVersion',
    'observedGeneration', 'specValue', 'statusValue', 'specWrites',
  ],
  K8sControllerReconcile: [
    'cacheGeneration', 'cacheSpec', 'cacheStatus', 'observedGeneration',
    'requeueAfter', 'failures', 'backoff',
  ],
  K8sFinalizers: [],
  K8sGarbageCollection: [],
  K8sPodLifecycle: ['restarts'],
  K8sWorkOrderOperator: [
    'generation', 'resourceVersion', 'observedGeneration', 'specTask',
  ],
};

// Deepest meaningful milestone used as a completeness lower bound for the
 // surrounding Always checks on that machine (min path length from init).
const MILESTONES = {
  K8sApiObjectLifecycle: {
    PersistCreate: (s) => s.persisted === true && s.stage === 4,
    SpecThenStatus: (s) => s.persisted === true && s.specWrites >= 2 && s.observedGeneration >= 1,
    StaleConflict: (s) => s.conflict === true,
  },
  K8sControllerReconcile: {
    LeaderSuccess: (s) => s.isLeader === true && s.lastResult === 1 && s.conditionReady === true,
    ErrorBackoff: (s) => s.lastResult === 4 && s.backoff >= 2,
    RequeueAfter: (s) => s.lastResult === 3 && s.requeueAfter === 5,
  },
  K8sFinalizers: {
    ExternalCreated: (s) => s.externalResource === true && s.finalizer === true,
    // Init is already clean; require a real RemoveFromStorage on the path.
    FullCleanup: (s, path) => path.includes('RemoveFromStorage')
      && s.exists === false && s.finalizer === false && s.externalResource === false,
    FinalizerCycle: (s, path, flags = []) => (flags.includes('CreateExternal') || path.includes('CreateExternal'))
      && path.includes('RemoveFromStorage') && s.exists === false,
  },
  K8sGarbageCollection: {
    BackgroundDone: (s) => s.policy === 0 && s.ownerExists === false && s.dependentExists === false,
    ForegroundDone: (s) => s.policy === 1 && s.ownerExists === false && s.dependentExists === false
      && s.foregroundFinalizer === false,
    OrphanDone: (s) => s.policy === 2 && s.ownerExists === false && s.dependentExists === true
      && s.dependentHasOwner === false,
  },
  K8sPodLifecycle: {
    ReadyRunning: (s) => s.phase === 1 && s.ready === true && s.startupPassed === true,
    Restarted: (s) => s.restarts >= 1,
    GracefulSigkill: (s) => s.sigkillSent === true && s.graceExpired === true,
    TerminalSucceeded: (s) => s.phase === 2,
    TerminalFailed: (s) => s.phase === 3,
  },
  K8sWorkOrderOperator: {
    ReadyLive: (s) => s.stage === 2 && s.statusReady === true && s.externalWorker === true,
    DeleteWithoutFinalizer: (s, path) => path.includes('DeleteWithoutFinalizer') && s.stage === 4,
    FinalizerDelete: (s, path) => path.includes('CreateWorker') && path.includes('RemoveFromStorage')
      && s.stage === 4 && s.persisted === false,
  },
};

const z3Path = process.env.Z3_BIN ?? 'z3';
const z3Check = spawnSync(z3Path, ['--version'], { encoding: 'utf-8' });
if (z3Check.error || z3Check.status !== 0) {
  console.error('bench-k8s-bmc: z3 not found (set Z3_BIN)');
  process.exit(2);
}

const { parseSpeckContent } = await import(pathToFileURL(join(compilerDir, 'dist/parser.js')).href);
const { compileSpec } = await import(pathToFileURL(join(compilerDir, 'dist/compile.js')).href);
const { obligationsOf, judge, modelQueryFor } = await import(
  pathToFileURL(join(compilerDir, 'scripts/lib/obligations.mjs')).href
);

function parseLiteral(tok) {
  if (tok === 'true') return true;
  if (tok === 'false') return false;
  if (/^\d+$/.test(tok)) return parseInt(tok, 10);
  return undefined;
}

function tokenize(expr) {
  const out = [];
  let i = 0;
  while (i < expr.length) {
    const c = expr[i];
    if (/\s/.test(c)) { i++; continue; }
    if ('()'.includes(c)) { out.push(c); i++; continue; }
    if (expr.startsWith('==', i) || expr.startsWith('!=', i) || expr.startsWith('<=', i) || expr.startsWith('>=', i)) {
      out.push(expr.slice(i, i + 2)); i += 2; continue;
    }
    if ('<>+-*/'.includes(c)) { out.push(c); i++; continue; }
    const m = expr.slice(i).match(/^[A-Za-z_][A-Za-z0-9_]*|^\d+/);
    if (!m) throw new Error(`bad token in ${JSON.stringify(expr)} at ${i}`);
    out.push(m[0]);
    i += m[0].length;
  }
  return out;
}

// Pratt parser for the Nat/Bool subset used by the K8s examples.
function evalExpr(expr, state) {
  const toks = tokenize(String(expr).trim());
  let p = 0;
  function peek() { return toks[p]; }
  function take() { return toks[p++]; }
  function parsePrimary() {
    const t = take();
    if (t === '(') {
      const v = parseOr();
      if (take() !== ')') throw new Error(`expected ) in ${expr}`);
      return v;
    }
    if (t === 'not') return !parsePrimary();
    const lit = parseLiteral(t);
    if (lit !== undefined) return lit;
    if (!(t in state)) throw new Error(`unknown var ${t}`);
    return state[t];
  }
  function parseMul() {
    let v = parsePrimary();
    while (peek() === '*' || peek() === '/') {
      const op = take();
      const r = parsePrimary();
      v = op === '*' ? v * r : Math.floor(v / r);
    }
    return v;
  }
  function parseAdd() {
    let v = parseMul();
    while (peek() === '+' || peek() === '-') {
      const op = take();
      const r = parseMul();
      v = op === '+' ? v + r : v - r;
    }
    return v;
  }
  function parseCmp() {
    let v = parseAdd();
    while (['==', '!=', '<', '>', '<=', '>='].includes(peek())) {
      const op = take();
      const r = parseAdd();
      if (op === '==') v = v === r;
      else if (op === '!=') v = v !== r;
      else if (op === '<') v = v < r;
      else if (op === '>') v = v > r;
      else if (op === '<=') v = v <= r;
      else v = v >= r;
    }
    return v;
  }
  function parseAnd() {
    let v = parseCmp();
    while (peek() === 'and') { take(); v = Boolean(v) && Boolean(parseCmp()); }
    return v;
  }
  function parseOr() {
    let v = parseAnd();
    while (peek() === 'or') { take(); v = Boolean(v) || Boolean(parseAnd()); }
    return v;
  }
  const v = parseOr();
  if (p !== toks.length) throw new Error(`trailing tokens in ${expr}: ${toks.slice(p)}`);
  return v;
}

function loadMachine(specName) {
  const file = join(examplesDir, `${specName}.speckdl`);
  const ast = parseSpeckContent(readFileSync(file, 'utf8'), `${specName}.speckdl`);
  const speck = ast.specks[0];
  const stateNode = speck.members.find((m) => m.type === 'state');
  const initNode = speck.members.find((m) => m.type === 'init');
  const nextNode = speck.members.find((m) => m.type === 'next');
  const actions = speck.members.filter((m) => m.type === 'action');
  const verifies = speck.members.filter((m) => m.type === 'verify');
  const invariants = speck.members.filter((m) => m.type === 'invariant');
  const vars = {};
  for (const v of stateNode.variables) vars[v.name] = v.typeExpr.name;
  const init = {};
  for (const a of initNode.assignments) init[a.name] = parseLiteral(a.expr);
  const actionMap = new Map(actions.map((a) => [a.name, a]));
  return {
    name: specName,
    vars,
    init,
    next: nextNode.actions,
    actions: actionMap,
    verifies,
    invariants,
    unbounded: UNBOUNDED[specName] ?? [],
    milestones: MILESTONES[specName] ?? {},
  };
}

function keyState(state, projectAway = []) {
  const skip = new Set(projectAway);
  return Object.keys(state).filter((k) => !skip.has(k)).sort()
    .map((k) => `${k}=${state[k]}`).join('|');
}

function applyAction(machine, state, actionName, natCap) {
  const action = machine.actions.get(actionName);
  if (!action) return null;
  for (const st of action.statements) {
    if (st.type === 'require') {
      if (!evalExpr(st.expr, state)) return null;
    }
  }
  const next = { ...state };
  for (const st of action.statements) {
    if (st.type === 'assign') {
      let val = evalExpr(st.expr, next);
      if (machine.vars[st.target] === 'Nat') {
        if (typeof val !== 'number' || val < 0) return null;
        if (val > natCap) return null; // refuse transitions that exceed the cap
      }
      next[st.target] = val;
    }
  }
  return next;
}

function explore(machine, natCap) {
  const start = { ...machine.init };
  // Sticky flags are a tiny set of actions that mark "we took the long
  // cycle", so BFS does not drop that path when it merges into a state
  // already reached by a shorter route.
  const stickyActions = new Set(
    machine.name === 'K8sFinalizers' ? ['CreateExternal']
      : machine.name === 'K8sWorkOrderOperator' ? ['CreateWorker']
        : [],
  );
  const queue = [{ state: start, dist: 0, path: [], flags: [] }];
  const seen = new Map(); // stateKey|flags -> dist
  seen.set(`${keyState(start)}|`, 0);
  const stateDist = new Map([[keyState(start), 0]]);
  const byDepth = new Map(); // shortest-path dist -> new state count
  const actionPairs = new Set();
  const milestoneHits = {};

  while (queue.length) {
    const { state, dist, path, flags } = queue.shift();
    if (stateDist.get(keyState(state)) === dist) {
      byDepth.set(dist, (byDepth.get(dist) ?? 0) + 1);
    }
    for (const [name, pred] of Object.entries(machine.milestones)) {
      if (milestoneHits[name] === undefined && pred(state, path, flags)) {
        milestoneHits[name] = { dist, path: path.slice() };
      }
    }
    for (const aName of machine.next) {
      const next = applyAction(machine, state, aName, natCap);
      if (!next) continue;
      actionPairs.add(`${keyState(state)}>${aName}`);
      const nextPath = path.concat(aName);
      const nextFlags = stickyActions.has(aName) && !flags.includes(aName)
        ? flags.concat(aName)
        : flags;
      const nextDist = dist + 1;
      // Path-sensitive milestones must fire on the edge: RemoveFromStorage
      // returns to the init state, which BFS already visited at dist 0.
      for (const [name, pred] of Object.entries(machine.milestones)) {
        if (milestoneHits[name] === undefined && pred(next, nextPath, nextFlags)) {
          milestoneHits[name] = { dist: nextDist, path: nextPath.slice() };
        }
      }
      const sk = keyState(next);
      if (!stateDist.has(sk)) stateDist.set(sk, nextDist);
      const k = `${sk}|${nextFlags.join(',')}`;
      if (seen.has(k)) continue;
      seen.set(k, nextDist);
      queue.push({ state: next, dist: nextDist, path: nextPath, flags: nextFlags });
    }
  }
  const diameter = Math.max(0, ...stateDist.values());

  // Finite control projection: drop unbounded counters, recompute diameter.
  let controlDiameter = null;
  let controlStates = null;
  if (machine.unbounded.length) {
    const cStart = { ...machine.init };
    const cQueue = [{ state: cStart, dist: 0 }];
    const cSeen = new Set([keyState(cStart, machine.unbounded)]);
    let cDiam = 0;
    while (cQueue.length) {
      const { state, dist } = cQueue.shift();
      cDiam = Math.max(cDiam, dist);
      for (const aName of machine.next) {
        const next = applyAction(machine, state, aName, natCap);
        if (!next) continue;
        // In the control projection, saturate unbounded counters at the cap
        // so growth does not invent new control states forever.
        for (const u of machine.unbounded) {
          if (typeof next[u] === 'number' && next[u] > natCap) next[u] = natCap;
        }
        const k = keyState(next, machine.unbounded);
        if (cSeen.has(k)) continue;
        cSeen.add(k);
        cQueue.push({ state: next, dist: dist + 1 });
      }
    }
    controlDiameter = cDiam;
    controlStates = cSeen.size;
  }

  const cumulative = [];
  let total = 0;
  for (let d = 0; d <= diameter; d++) {
    total += byDepth.get(d) ?? 0;
    cumulative.push({ depth: d, newStates: byDepth.get(d) ?? 0, reachableStates: total });
  }

  return {
    natCap,
    states: stateDist.size,
    diameter,
    actionEdges: actionPairs.size,
    controlDiameter,
    controlStates,
    milestones: milestoneHits,
    growth: cumulative,
    deepestMilestone: Object.values(milestoneHits).reduce(
      (m, h) => Math.max(m, h.dist),
      0,
    ),
  };
}

function splitObligations(smt) {
  const lines = smt.split('\n');
  const firstPush = lines.findIndex((l) => /^\(push\)\s*$/.test(l.trim()));
  if (firstPush < 0) return { preamble: smt, blocks: [] };
  const preamble = lines.slice(0, firstPush).join('\n');
  const blocks = [];
  let i = firstPush;
  while (i < lines.length) {
    if (!/^\(push\)\s*$/.test(lines[i].trim())) { i++; continue; }
    const start = i;
    let depth = 0;
    for (; i < lines.length; i++) {
      if (/^\(push\)\s*$/.test(lines[i].trim())) depth++;
      if (/^\(pop\)\s*$/.test(lines[i].trim())) {
        depth--;
        if (depth === 0) { i++; break; }
      }
    }
    const body = lines.slice(start, i).join('\n');
    const key = (body.match(/;\s*speckl-obligation:\s*(\S+)/) || [])[1] ?? `block${blocks.length}`;
    const label = (body.match(/\(echo\s+"Checking:\s*([^"]*)"\)/) || [])[1] ?? key;
    blocks.push({ key, label, smt: `${preamble}\n${body}\n` });
  }
  return { preamble, blocks };
}

function runZ3(smt, timeoutS) {
  const t0 = performance.now();
  const res = spawnSync(z3Path, ['-smt2', '-in', `-T:${timeoutS}`], {
    input: smt,
    encoding: 'utf-8',
    timeout: (timeoutS + 15) * 1000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const ms = performance.now() - t0;
  return { res, ms };
}

function renderCounterexample(modelStdout) {
  const lines = [];
  const model = new Map();
  const re = /\(define-fun\s+(\S+)\s+\(\)\s+(\S+)\s*\n\s*([^\n]*?)\s*\)?\s*(?=\n)/g;
  let m;
  while ((m = re.exec(modelStdout)) !== null) model.set(m[1], m[3] || '?');
  const steps = new Map();
  for (const [name, value] of model) {
    const stepMatch = name.match(/^(.+)_(\d+)$/);
    if (!stepMatch || /^\(/.test(value)) continue;
    const step = parseInt(stepMatch[2], 10);
    if (!steps.has(step)) steps.set(step, []);
    steps.get(step).push([stepMatch[1], value]);
  }
  for (const step of [...steps.keys()].sort((a, b) => a - b)) {
    const entries = steps.get(step).sort((a, b) => a[0].localeCompare(b[0]));
    lines.push(`step ${step}: ${entries.map(([n, v]) => `${n}=${v}`).join(', ')}`);
  }
  return lines;
}

function rewriteDepths(source, depth) {
  return source.replace(/depth\s+\d+/g, `depth ${depth}`);
}

function silenceCompile(fn) {
  const log = console.log;
  const warn = console.warn;
  console.log = () => {};
  console.warn = () => {};
  try { return fn(); }
  finally { console.log = log; console.warn = warn; }
}

const machines = Object.fromEntries(SPECS.map((n) => [n, loadMachine(n)]));
const reachability = {};
for (const name of SPECS) {
  console.log(`explore ${name} (nat cap ${NAT_CAP})...`);
  reachability[name] = explore(machines[name], NAT_CAP);
  const r = reachability[name];
  console.log(`  states=${r.states} diameter=${r.diameter} deepestMilestone=${r.deepestMilestone}`
    + (r.controlDiameter != null ? ` controlDiameter=${r.controlDiameter}` : ''));
  for (const [m, hit] of Object.entries(r.milestones)) {
    console.log(`  milestone ${m}: ${hit.dist} steps (${hit.path.join(' -> ')})`);
  }
}

const results = {
  z3: (z3Check.stdout || '').trim(),
  generatedAt: new Date().toISOString(),
  depths: DEPTHS,
  z3TimeoutSeconds: Z3_TIMEOUT_S,
  natCap: NAT_CAP,
  method: {
    timing: 'Per-verify: rewrite all verify depths, compile AST Z3 once per (spec, depth), split each (push)/(pop) obligation with the shared preamble, time z3 -T on that query alone.',
    reachability: `Explicit BFS over SpeckDL actions with Nat capped at ${NAT_CAP}. Transitions that would assign Nat > cap are refused. Diameter is max shortest-path distance among reachable capped states. When unbounded counters exist, a control projection drops those vars (saturating them at the cap) and reports controlDiameter.`,
    completeness: 'For finite-control machines (Finalizers, GarbageCollection), BMC depth >= diameter covers every reachable state under the model. For machines with unbounded counters, no finite depth is complete for Always over those counters; controlDiameter is a lower bound for exploring control structure only.',
  },
  reachability,
  runs: [],
};

const workRoot = mkdtempSync(join(tmpdir(), 'speckl-k8s-bmc-'));
try {
  for (const depth of DEPTHS) {
    for (const specName of SPECS) {
      console.log(`\n=== ${specName} depth ${depth} ===`);
      const src = rewriteDepths(readFileSync(join(examplesDir, `${specName}.speckdl`), 'utf8'), depth);
      const dir = join(workRoot, `${specName}-d${depth}`);
      mkdirSync(dir, { recursive: true });
      const specPath = join(dir, `${specName}.speckdl`);
      writeFileSync(specPath, src);
      const outDir = join(dir, 'out');
      const tCompile0 = performance.now();
      silenceCompile(() => compileSpec(specPath, {
        outputDir: outDir,
        target: 'z3',
        bomFormat: 'both',
        verifyDepth: depth,
      }));
      const compileMs = performance.now() - tCompile0;
      const smtPath = join(outDir, `${specName}.smt2`);
      if (!existsSync(smtPath)) throw new Error(`missing ${smtPath}`);
      const smt = readFileSync(smtPath, 'utf8');
      const { blocks } = splitObligations(smt);
      console.log(`  compile ${compileMs.toFixed(0)}ms, ${blocks.length} obligations, smt ${smt.length} bytes`);

      for (const block of blocks) {
        const { res, ms } = runZ3(block.smt, Z3_TIMEOUT_S);
        let status = 'OK';
        let got = null;
        let expect = null;
        let counterexample = null;
        if (res.error || res.status === null) {
          status = 'TIMEOUT';
        } else {
          const verdict = judge(block.smt, res.stdout ?? '', res.stderr ?? '');
          const ob = verdict.obligations[0];
          if (!ob) {
            status = verdict.status;
          } else {
            got = ob.got;
            expect = ob.expect;
            status = ob.ok ? 'PASS' : (ob.got === 'unknown' ? 'UNKNOWN' : 'FAIL');
            if (!ob.ok && ob.expect === 'unsat' && ob.got === 'sat') {
              const rerun = runZ3(modelQueryFor(block.smt, ob), Z3_TIMEOUT_S);
              counterexample = renderCounterexample(rerun.res.stdout ?? '');
            }
          }
        }
        const row = {
          spec: specName,
          verify: block.key,
          label: block.label,
          depth,
          status,
          expect,
          got,
          z3Ms: Math.round(ms),
          compileMs: Math.round(compileMs),
          counterexample,
        };
        results.runs.push(row);
        console.log(`  ${status.padEnd(7)} ${block.key.padEnd(40)} ${Math.round(ms)}ms`
          + (got ? ` got=${got}` : ''));
      }
    }
  }
} finally {
  rmSync(workRoot, { recursive: true, force: true });
}

function recommend(specName, verifyName) {
  const machine = machines[specName];
  const reach = reachability[specName];
  const runs = results.runs.filter((r) => r.spec === specName && r.verify === verifyName);
  const times = Object.fromEntries(runs.map((r) => [r.depth, r]));
  const unbounded = machine.unbounded;
  const inv = machine.invariants.find((i) => i.name === verifyName);
  const mentionsUnbounded = unbounded.some((u) => (inv?.expr ?? '').includes(u));
  const deepest = reach.deepestMilestone;
  const diam = reach.controlDiameter ?? reach.diameter;

  // Prefer the smallest depth that (a) passes, (b) is >= deepest milestone,
  // (c) is >= diameter when finite, else note incompleteness.
  let recommended = DEPTHS[DEPTHS.length - 1];
  let reason = '';
  const passed = runs.filter((r) => r.status === 'PASS');
  if (passed.length === 0) {
    recommended = DEPTHS[0];
    reason = 'no PASS in the measured depths; keep baseline until a failure is understood';
  } else {
    const need = Math.max(deepest, diam);
    const candidates = passed.filter((r) => r.depth >= need);
    const pick = (candidates.length ? candidates : passed)
      .slice()
      .sort((a, b) => a.depth - b.depth)[0];
    recommended = pick.depth;
    const deeper = passed.filter((r) => r.depth > pick.depth);
    const below = passed.filter((r) => r.depth < need);
    if (mentionsUnbounded) {
      reason = `passes at depth ${pick.depth}; the invariant mentions unbounded counters (${unbounded.filter((u) => (inv?.expr ?? '').includes(u)).join(', ') || unbounded.join(', ')}), so no finite depth is complete. Depth ${pick.depth} covers the deepest measured milestone (${deepest})`
        + (reach.controlDiameter != null ? ` and control diameter ${reach.controlDiameter}` : '')
        + '.';
    } else if (pick.depth >= diam) {
      const diamLabel = reach.controlDiameter != null ? 'control diameter' : 'diameter';
      reason = `${diamLabel} ${diam} and deepest milestone ${deepest}; depth ${pick.depth} covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time.`;
    } else {
      reason = `deepest milestone ${deepest}, diameter ${diam}; depth ${pick.depth} is the smallest measured PASS at or above that need.`;
    }
    if (below.length) {
      const shallow = below.sort((a, b) => b.depth - a.depth)[0];
      reason += ` Depth ${shallow.depth} is below the completeness lower bound (${need}).`;
    }
    if (deeper.length) {
      const next = deeper.sort((a, b) => a.depth - b.depth)[0];
      const ratio = next.z3Ms / Math.max(pick.z3Ms, 1);
      reason += ` Depth ${next.depth} took ${ratio.toFixed(1)}x the Z3 time of depth ${pick.depth}.`;
    }
  }
  return { recommended, reason, mentionsUnbounded, deepestMilestone: deepest, diameter: diam, times };
}

const recommendations = {};
for (const specName of SPECS) {
  recommendations[specName] = {};
  for (const v of machines[specName].verifies) {
    recommendations[specName][v.name] = recommend(specName, v.name);
  }
}
results.recommendations = recommendations;

writeFileSync(join(here, 'results.json'), JSON.stringify(results, null, 2) + '\n');

function mdEscape(s) { return String(s).replace(/\|/g, '\\|'); }

let md = '';
md += '# Kubernetes BMC depth benchmark\n\n';
md += `Generated: ${results.generatedAt}\n\n`;
md += `Solver: ${results.z3}\n\n`;
md += `Depths: ${DEPTHS.join(', ')}. Z3 per-obligation timeout: ${Z3_TIMEOUT_S}s. Nat cap for BFS: ${NAT_CAP}.\n\n`;
md += 'Committed depths after review: Controller and Pod at `depth 15` (control diameters 9 and 12); the other four specs at `depth 8`. This run rewrites depths only in temp copies for timing.\n\n';
md += '## Method\n\n';
md += `- ${results.method.timing}\n`;
md += `- ${results.method.reachability}\n`;
md += `- ${results.method.completeness}\n\n`;
md += 'Always(Invariant) at depth N is a bounded check: unsat means no counterexample of length <= N, not an unbounded proof.\n\n';

md += '## Reachability\n\n';
md += '| Spec | States (cap) | Diameter | Control diameter | Deepest milestone | Unbounded counters |\n';
md += '|------|-------------:|---------:|-----------------:|------------------:|--------------------|\n';
for (const name of SPECS) {
  const r = reachability[name];
  const u = (UNBOUNDED[name] ?? []).join(', ') || '(none)';
  md += `| ${name} | ${r.states} | ${r.diameter} | ${r.controlDiameter ?? 'n/a (finite)'} | ${r.deepestMilestone} | ${u} |\n`;
}
md += '\n';

for (const name of SPECS) {
  const r = reachability[name];
  md += `### ${name} milestones\n\n`;
  md += '| Milestone | Min steps | Path |\n';
  md += '|-----------|----------:|------|\n';
  for (const [m, hit] of Object.entries(r.milestones)) {
    md += `| ${m} | ${hit.dist} | \`${hit.path.join(' -> ')}\` |\n`;
  }
  md += '\n';
  md += 'State growth by depth (capped BFS):\n\n';
  md += '| Depth | New states | Cumulative |\n';
  md += '|------:|-----------:|-----------:|\n';
  const show = r.growth.filter((g) => g.depth <= Math.max(25, r.diameter) && (g.depth <= 12 || g.depth % 2 === 0 || g.depth === r.diameter));
  for (const g of show) {
    md += `| ${g.depth} | ${g.newStates} | ${g.reachableStates} |\n`;
  }
  md += '\n';
}

md += '## Verify x depth\n\n';
md += 'Status is PASS when Z3 returns the expected unsat (no counterexample within depth).\n\n';

for (const specName of SPECS) {
  md += `### ${specName}\n\n`;
  const verifies = machines[specName].verifies.map((v) => v.name);
  md += '| Verify | ' + DEPTHS.map((d) => `d=${d}`).join(' | ') + ' | Recommended |\n';
  md += '|--------|' + DEPTHS.map(() => '------').join('|') + '|-------------|\n';
  for (const v of verifies) {
    const cells = DEPTHS.map((d) => {
      const row = results.runs.find((r) => r.spec === specName && r.verify === v && r.depth === d);
      if (!row) return '-';
      return `${row.status} ${row.z3Ms}ms`;
    });
    const rec = recommendations[specName][v];
    md += `| ${v} | ${cells.join(' | ')} | **${rec.recommended}** |\n`;
  }
  md += '\n';
  for (const v of verifies) {
    const rec = recommendations[specName][v];
    md += `- **${v}** (recommend ${rec.recommended}): ${rec.reason}\n`;
  }
  md += '\n';
}

const fails = results.runs.filter((r) => r.status === 'FAIL' || r.status === 'TIMEOUT' || r.status === 'UNKNOWN');
md += '## Failures and timeouts\n\n';
if (fails.length === 0) {
  md += 'None. Every obligation PASSed at every measured depth.\n\n';
} else {
  for (const f of fails) {
    md += `- ${f.spec} / ${f.verify} @ depth ${f.depth}: ${f.status}`
      + (f.got ? ` got=${f.got}` : '') + '\n';
    if (f.counterexample?.length) {
      for (const line of f.counterexample) md += `  - ${line}\n`;
    }
  }
  md += '\n';
}

md += '## Summary recommendation\n\n';
md += 'Do not treat depth 8 as an unbounded proof. For interview demos, prefer a depth that covers the deepest milestone and, when the control state is finite, the control diameter.\n\n';
md += '| Spec | Suggested depth for all verifies | Why |\n';
md += '|------|--------------------------------:|-----|\n';
for (const name of SPECS) {
  const recs = Object.values(recommendations[name]);
  const suggested = Math.max(...recs.map((r) => r.recommended));
  const r = reachability[name];
  const why = (UNBOUNDED[name] ?? []).length
    ? `deepest milestone ${r.deepestMilestone}; control diameter ${r.controlDiameter}; unbounded counters remain incomplete at any finite depth`
    : `finite diameter ${r.diameter}; deepest milestone ${r.deepestMilestone}`;
  md += `| ${name} | ${suggested} | ${why} |\n`;
}
md += '\n';
md += 'Raw machine-readable output: [results.json](results.json).\n';

writeFileSync(join(here, 'results.md'), md);
console.log(`\nWrote ${join(here, 'results.json')}`);
console.log(`Wrote ${join(here, 'results.md')}`);
