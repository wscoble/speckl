// Execute generated Speckl hooks against fixture events. Never run the skill.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const compiler = resolve(here, '../../compiler');
const fixtures = join(compiler, 'src/__tests__/fixtures/harness');
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const templates = {
  'claude-code': 'npm-test-2', cursor: 'shell-npm-test-2', codex: 'mcp-run-tests-2',
  gemini: 'shell-npm-test-2', copilot: 'bash-npm-test-2', goose: 'shell-npm-test-2',
  hermes: 'terminal-npm-test-2', pi: 'bash-npm-test-2', opencode: 'bash-npm-test-2',
  openclaw: 'exec-npm-test-3', cline: 'npm-test-2', kiro: 'bash-npm-test-2', windsurf: 'mcp-run-tests',
};

// Start with matching pre/post fixture pairs. Preserve native success fields.
function event(host, phase, project, slug, tool, id) {
  const file = `${host === 'cline' ? 'cli-' : ''}${phase}-${templates[host]}.json`;
  const p = JSON.parse(readFileSync(join(fixtures, host, file), 'utf8')
    .replaceAll('__PROJECT__', () => JSON.stringify(project).slice(1, -1))
    .replaceAll('npm test', `skill-step ${slug} ${tool}`));
  if (p.tool_use_id) p.tool_use_id = id;
  switch (host) {
    case 'codex': p.tool_name = `mcp__skill_demo__${tool}`; break;
    case 'windsurf':
      p.tool_info.mcp_server_name = 'skill_demo';
      p.tool_info.mcp_tool_name = tool;
      p.execution_id = id;
      break;
    case 'goose': p.tool_call_id = id; break;
    case 'hermes': p.extra.tool_call_id = id; break;
    case 'pi': return { ...p.event, toolCallId: id, cwd: project };
    case 'opencode': p.input.callID = id; p.directory = project; break;
    case 'openclaw': p.event.toolCallId = p.ctx.toolCallId = id; break;
    case 'cline': (p.tool_call ?? p.tool_result).id = id; break;
  }
  return p;
}

function checkPre(host, result, deny) {
  const body = JSON.parse(result.stdout || '{}');
  if (host === 'cursor') assert.equal(body.permission, deny ? 'deny' : 'allow');
  if (host === 'cline') assert.equal(body.cancel, deny);
  if (['pi', 'opencode', 'openclaw'].includes(host)) assert.equal(body.decision, deny ? 'block' : 'allow');
  if (deny) {
    assert.match(result.stderr, /Next:/);
    if (host === 'copilot') assert.equal(body.permissionDecision, 'deny');
    if (['goose', 'hermes'].includes(host)) assert.equal(body.decision, 'block');
  }
}

// Each replay gets a fresh project, key and chain. Nothing is installed.
export function replay(agent, slug, host, log = console.log) {
  const cfg = json(join(agent, 'agent-config.json'));
  const tools = json(join(agent, 'tools.json')).tools;
  const steps = json(join(here, slug, 'trace.json'));
  assert.deepEqual(Object.keys(cfg.harness).sort(), Object.keys(templates).sort());
  assert.deepEqual(readdirSync(join(agent, 'harness')).sort(), Object.keys(templates).sort());
  assert.deepEqual(new Set(steps.filter(([op]) => op === 'ok').map(([, t]) => t)), new Set(tools.map(t => t.name)));
  for (const kind of ['deny', 'fail', 'ok']) assert(steps.some(([op]) => op === kind), `missing ${kind}`);
  const dir = mkdtempSync(join(tmpdir(), 'speckl-trace-'));
  const project = join(dir, 'project');
  const state = join(dir, 'rails', 'state.json');
  const machine = () => json(state).machine.state;
  const labels = new Map(Object.entries(cfg.stages).map(([label, n]) => [n, label]));
  const stage = () => labels.get(machine()[cfg.stageVariable]);
  const decisions = () => readFileSync(`${state}.decisions/log.jsonl`, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  function run(script, args, payload, status = 0) {
    const r = spawnSync(process.execPath, [join(agent, script), ...args, '--state', state], {
      input: JSON.stringify(payload), encoding: 'utf8', cwd: project, timeout: 15000,
      env: { ...process.env, SPECKL_STATE_KEY_FILE: join(dir, 'state.key') },
    });
    if (r.error) throw r.error;
    assert.equal(r.status, status, `${host} ${args.join(' ')}: ${r.stderr || r.stdout}`);
    return r;
  }
  function adapter(phase, tool, id, deny = false) {
    const r = run('adapter.mjs', [host, phase, '--project', project], event(host, phase, project, slug, tool, id), deny ? 2 : 0);
    if (phase === 'pre') checkPre(host, r, deny);
    return r.stderr.trim();
  }
  try {
    mkdirSync(project);
    mkdirSync(dirname(state));
    run('signal.mjs', ['init', '--dev']);
    log(`${slug} / ${host} / ${cfg.speck} (fixture events, dev signals)`);
    const unmapped = adapter('pre', 'outside_policy', 'probe', true);
    assert.match(unmapped, /unmapped harness tool/);
    log(`DENY  ${unmapped}`);
    const hints = tools.filter(t => t.description.includes('[Advisory: stage '));
    assert(hints.length > 0, 'missing recovery prompt in compiled tools');
    for (const hint of hints) log(`ADVICE ${hint.name}: ${hint.description}`);
    for (const [i, [op, tool, expected]] of steps.entries()) {
      const id = `step-${i}`;
      const before = machine();
      const from = stage();
      let feedback = '';
      if (op === 'signal') {
        run('signal.mjs', ['apply', '--verifier', 'cli', '--outcome', tool, '--as', 'demo', '--claim_reviewer', 'demo']);
      } else if (op === 'deny') {
        feedback = adapter('pre', tool, id, true);
        assert.match(feedback, /Speckl denied/);
        const denial = decisions().at(-1);
        assert.equal(denial.verdict, 'deny');
        assert.equal(denial.tool, tool);
        assert.match(denial.reason, /can\(\) refused|while awaiting signal/);
      } else {
        if (op === 'fail') {
          // Some hosts send no failure event. Use the portable hook contract here.
          const msg = { tool, input: {}, call_id: id };
          run('hook.mjs', ['pre'], msg);
          run('hook.mjs', ['post'], { ...msg, ok: false });
        } else {
          assert.equal(op, 'ok');
          adapter('pre', tool, id);
          adapter('post', tool, id);
        }
        const [pre, post] = decisions().slice(-2);
        assert.equal(pre.phase, 'pre');
        assert.equal(pre.tool, tool);
        assert.equal(pre.verdict, 'allow');
        assert.equal(post.tool, tool);
        assert.equal(post.phase, 'post');
        assert.equal(post.verdict, 'allow');
        const binding = tools.find(t => t.name === tool)['x-speckl'];
        if (binding.effect === 'act') {
          assert.deepEqual(post.kpis, binding.kpis ?? []);
          assert(pre.trace_id);
          assert.equal(post.trace_id, pre.trace_id);
          assert.equal(post.signal, 'prime');
          assert.equal(post.ok, op === 'ok');
          feedback = `prime ok=${post.ok} ${post.kpis.join(',')}`;
        } else assert.equal(post.signal, undefined);
      }
      if (op === 'fail' || op === 'deny') assert.deepEqual(machine(), before);
      assert.equal(json(state).pending, null);
      assert.equal(stage(), expected, `${host} after ${op} ${tool}: got ${stage()}, expected ${expected}`);
      log(`${op.toUpperCase().padEnd(6)} ${tool}: ${from} -> ${stage()} ${feedback}`.trim());
    }
    const result = JSON.parse(run('signal.mjs', ['verify']).stdout);
    assert.equal(result.ok, true);
    assert.equal(result.uncommitted, 0);
    assert.equal(result.decisions, decisions().length);
    log(`Verified ${result.decisions} decisions.\n`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , slug, host = 'pi'] = process.argv;
  assert(slug && /^[a-z0-9-]+$/.test(slug), 'Usage: node examples/skills/replay.mjs <library> [harness|all]');
  assert(host === 'all' || Object.hasOwn(templates, host), `Choose all or ${Object.keys(templates).join(', ')}`);
  const out = mkdtempSync(join(tmpdir(), 'speckl-build-'));
  try {
    execFileSync(process.execPath, [join(compiler, 'dist/index.js'), join(here, slug, 'Policy.speckdl'), '-t', 'agent', '-o', out]);
    for (const h of host === 'all' ? Object.keys(templates) : [host]) replay(join(out, 'agent'), slug, h);
  } finally { rmSync(out, { recursive: true, force: true }); }
}
