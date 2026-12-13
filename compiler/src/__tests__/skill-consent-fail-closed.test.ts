// Consent and review refusals for examples/skills/find-skills.
// A missing, empty, whitespace-only, or non-string reviewer claim must not approve.
// A failed review must not advance. Install still requires both review flags.
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileSpec } from '../compile.js';
import { emitSignalMjs } from '../generators/agent/signal-template.js';

const policy = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'examples', 'skills', 'find-skills', 'Policy.speckdl');

function run(script: string, args: string[], payload: object | undefined, key: string): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [script, ...args], {
    input: payload === undefined ? undefined : JSON.stringify(payload),
    encoding: 'utf-8',
    env: { ...process.env, SPECKL_STATE_KEY_FILE: key },
  });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

describe('find-skills consent and review fail closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'speckl-consent-'));
  const out = join(dir, 'out');
  const project = join(dir, 'project');
  const state = join(dir, 'rails', 'state.json');
  const key = join(dir, 'state.key');

  function hook(phase: 'pre' | 'post', msg: object) {
    return run(join(out, 'agent', 'hook.mjs'), [phase, '--state', state], msg, key);
  }
  function signal(args: string[]) {
    return run(join(out, 'agent', 'signal.mjs'), [...args, '--state', state], undefined, key);
  }
  function stage(): number {
    return JSON.parse(readFileSync(state, 'utf8')).machine.state.stage;
  }
  function act(tool: string, id: string, ok = true) {
    expect(hook('pre', { tool, input: {}, call_id: id }).status, tool + ' pre').toBe(0);
    expect(hook('post', { tool, input: {}, call_id: id, ok }).status, tool + ' post').toBe(0);
  }

  it('refuses a bad review, a bad consent claim, and an install that lacks both reviews', async () => {
    compileSpec(policy, { outputDir: out, target: 'agent', bomFormat: 'cdx', verifyDepth: 1 });
    mkdirSync(project, { recursive: true });
    mkdirSync(join(dir, 'rails'), { recursive: true });
    const init = signal(['init', '--dev', '--key', key]);
    expect(init.status, init.stderr).toBe(0);

    act('discover_skill', 'd1');
    expect(stage()).toBe(1);
    const failed = hook('pre', { tool: 'review_source', input: {}, call_id: 'bad-review' });
    expect(failed.status).toBe(0);
    expect(hook('post', { tool: 'review_source', input: {}, call_id: 'bad-review', ok: false }).status).toBe(0);
    expect(stage()).toBe(1);
    const early = hook('pre', { tool: 'recommend_skill', input: {}, call_id: 'early' });
    expect(early.status).toBe(2);
    expect(early.stderr).toMatch(/Speckl denied/);
    expect(stage()).toBe(1);

    act('review_source', 'src');
    act('review_popularity', 'pop');
    act('recommend_skill', 'rec');
    expect(stage()).toBe(5);

    const install = hook('pre', { tool: 'install_project_skill', input: {}, call_id: 'inst' });
    expect(install.status).toBe(2);
    expect(install.stderr).toMatch(/awaiting signal|can\(\) refused/);
    expect(stage()).toBe(5);

    const missing = signal(['apply', '--verifier', 'cli', '--outcome', 'approve', '--as', 'demo', '--key', key]);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain('missing claim: reviewer');
    expect(stage()).toBe(5);

    const empty = signal(['apply', '--verifier', 'cli', '--outcome', 'approve', '--as', 'demo', '--claim', 'reviewer=', '--key', key]);
    expect(empty.status).toBe(2);
    expect(empty.stderr).toContain('missing claim: reviewer');
    expect(stage()).toBe(5);

    const other = signal(['apply', '--verifier', 'cli', '--outcome', 'ship', '--as', 'demo', '--claim_reviewer', 'demo', '--key', key]);
    expect(other.status).toBe(2);
    expect(other.stderr).toContain('disallowed outcome');
    expect(stage()).toBe(5);

    const look = hook('pre', { tool: 'inspect_candidate', input: {}, call_id: 'look' });
    expect(look.status).toBe(0);
    expect(hook('post', { tool: 'inspect_candidate', input: {}, call_id: 'look', ok: true }).status).toBe(0);
    expect(stage()).toBe(5);

    const earlyTimeout = signal(['timeout', '--key', key]);
    expect(earlyTimeout.status).not.toBe(0);
    expect(stage()).toBe(5);

    const rejected = signal(['apply', '--verifier', 'cli', '--outcome', 'reject', '--as', 'demo', '--claim_reviewer', 'demo', '--key', key]);
    expect(rejected.status, rejected.stderr).toBe(0);
    expect(stage()).toBe(7);
    const afterReject = hook('pre', { tool: 'install_project_skill', input: {}, call_id: 'no-inst' });
    expect(afterReject.status).toBe(2);
    expect(stage()).toBe(7);

    act('discover_skill', 'd2');
    expect(stage()).toBe(1);
    const stale = hook('pre', { tool: 'recommend_skill', input: {}, call_id: 'stale' });
    expect(stale.status).toBe(2);
    expect(stage()).toBe(1);
    act('review_popularity', 'pop2');
    const oneSide = hook('pre', { tool: 'recommend_skill', input: {}, call_id: 'one' });
    expect(oneSide.status).toBe(2);
    expect(stage()).toBe(3);
    act('review_source', 'src2');
    act('recommend_skill', 'rec2');
    expect(stage()).toBe(5);

    const machineUrl = pathToFileURL(join(out, 'agent', 'ReactSkillRecommendation.mjs')).href;
    const mod = await import(machineUrl);
    const bare = mod.ReactSkillRecommendationMachine.restore({
      speck: 'ReactSkillRecommendation',
      version: 1,
      state: { stage: 6, sourceReviewed: false, popularityReviewed: true },
      decisionLog: [],
    });
    expect(bare.can('InstallProjectSkill', {})).not.toBe(true);

    const spacesClaim = signal(['apply', '--verifier', 'cli', '--outcome', 'approve', '--as', 'demo', '--claim', 'reviewer=   ', '--key', key]);
    expect(spacesClaim.status).toBe(2);
    expect(spacesClaim.stderr).toContain('missing claim: reviewer');
    expect(stage()).toBe(5);
    const spaces = signal(['apply', '--verifier', 'cli', '--outcome', 'approve', '--as', 'demo', '--claim_reviewer', '   ', '--key', key]);
    expect(spaces.status).toBe(2);
    expect(spaces.stderr).toContain('missing claim: reviewer');
    expect(stage()).toBe(5);
    const spacesFlag = signal(['apply', '--verifier', 'cli', '--outcome', 'approve', '--as', 'demo', '--reviewer', '   ', '--key', key]);
    expect(spacesFlag.status).toBe(2);
    expect(spacesFlag.stderr).toContain('missing claim: reviewer');
    expect(stage()).toBe(5);

    const approved = signal(['apply', '--verifier', 'cli', '--outcome', 'approve', '--as', 'demo', '--claim_reviewer', 'demo', '--key', key]);
    expect(approved.status, approved.stderr).toBe(0);
    expect(stage()).toBe(6);
    act('install_project_skill', 'inst2');
    expect(stage()).toBe(8);
    const lines = readFileSync(state + '.decisions/log.jsonl', 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const posted = lines.filter(line => line.phase === 'post' && line.tool === 'install_project_skill' && line.ok === true);
    expect(posted.at(-1).kpis).toEqual(['skills.project_install']);
    const again = hook('pre', { tool: 'install_project_skill', input: {}, call_id: 'inst3' });
    expect(again.status).toBe(2);
    expect(stage()).toBe(8);

    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it('refuses a non-string reviewer claim from a plug-in', () => {
    const dir2 = mkdtempSync(join(tmpdir(), 'speckl-consent-num-'));
    const out = join(dir2, 'out');
    const state = join(dir2, 'rails', 'state.json');
    const key = join(dir2, 'state.key');
    const plugin = join(dir2, 'number-claim.mjs');
    writeFileSync(plugin, [
      'export const name = "number-claim";',
      'export async function verify(opts, expect, ctx) {',
      '  return { ok: true, signal: {',
      '    signal: expect.signal, outcome: "approve", claims: { reviewer: 1 },',
      '    evidence: "num:" + Math.random(), run: ctx.runId, nonce: opts.nonce || "n-1",',
      '  } };',
      '}',
      '',
    ].join('\n'));
    writeFileSync(join(dir2, 'plugins.json'), JSON.stringify({ n: { module: plugin } }));
    compileSpec(policy, { outputDir: out, target: 'agent', bomFormat: 'cdx', verifyDepth: 1 });
    mkdirSync(join(dir2, 'rails'), { recursive: true });
    const init = run(join(out, 'agent', 'signal.mjs'), ['init', '--dev', '--key', key, '--plugins', join(dir2, 'plugins.json'), '--state', state], undefined, key);
    expect(init.status, init.stderr).toBe(0);
    function hook2(phase: 'pre' | 'post', msg: object) {
      return run(join(out, 'agent', 'hook.mjs'), [phase, '--state', state], msg, key);
    }
    for (const [tool, id] of [['discover_skill', 'd'], ['review_source', 's'], ['review_popularity', 'p'], ['recommend_skill', 'r']] as const) {
      expect(hook2('pre', { tool, input: {}, call_id: id }).status, tool).toBe(0);
      expect(hook2('post', { tool, input: {}, call_id: id, ok: true }).status, tool).toBe(0);
    }
    const numeric = run(join(out, 'agent', 'signal.mjs'), ['apply', '--verifier', 'plugin:n', '--outcome', 'approve', '--nonce', 'n-1', '--state', state], undefined, key);
    expect(numeric.status, numeric.stderr).toBe(2);
    expect(numeric.stderr).toContain('missing claim: reviewer');
    expect(JSON.parse(readFileSync(state, 'utf8')).machine.state.stage).toBe(5);
    rmSync(dir2, { recursive: true, force: true });
  }, 60_000);

  it('keeps the old empty-string check unless the claim says nonblank', () => {
    const plain = emitSignalMjs('AgentPolicy');
    const strict = emitSignalMjs('ReactSkillRecommendation', { nonblankClaims: true });
    expect(plain).not.toContain('value.trim()');
    expect(strict).toContain('c.nonblank');
    expect(strict).toContain("value.trim()");

    const dir3 = mkdtempSync(join(tmpdir(), 'speckl-nonblank-mix-'));
    const out = join(dir3, 'out');
    const state = join(dir3, 'rails', 'state.json');
    const key = join(dir3, 'state.key');
    const speck = join(dir3, 'Mini.speckdl');
    writeFileSync(speck, [
      'speck Mini {',
      '    state { stage: Nat }',
      '    init { stage := 0 }',
      '    action Go {',
      '        require stage == 0',
      '        stage := 1',
      '    }',
      '    agent {',
      '        stages stage {',
      '            Idle = 0',
      '            Awaiting = 1',
      '            Done = 2',
      '            Nope = 3',
      '        }',
      '        tool go -> Go effect act',
      '        await Awaiting {',
      '            signal review',
      '            mode near',
      '            require outcome in { approve, reject! }',
      '            require claims { note: String, reviewer: String nonblank }',
      '            on approve -> Done',
      '            on reject -> Nope',
      '        }',
      '    }',
      '    next: Go',
      '}',
      '',
    ].join('\n'));
    compileSpec(speck, { outputDir: out, target: 'agent', bomFormat: 'cdx', verifyDepth: 1 });
    mkdirSync(join(dir3, 'rails'), { recursive: true });
    const init = run(join(out, 'agent', 'signal.mjs'), ['init', '--dev', '--key', key, '--state', state], undefined, key);
    expect(init.status, init.stderr).toBe(0);
    const pre = run(join(out, 'agent', 'hook.mjs'), ['pre', '--state', state], { tool: 'go', input: {}, call_id: 'g' }, key);
    const post = run(join(out, 'agent', 'hook.mjs'), ['post', '--state', state], { tool: 'go', input: {}, call_id: 'g', ok: true }, key);
    expect(pre.status, pre.stderr).toBe(0);
    expect(post.status, post.stderr).toBe(0);
    const blankReviewer = run(join(out, 'agent', 'signal.mjs'), ['apply', '--verifier', 'cli', '--outcome', 'approve', '--as', 'demo', '--claim_note', 'hello', '--claim_reviewer', '   ', '--key', key, '--state', state], undefined, key);
    expect(blankReviewer.status, blankReviewer.stderr).toBe(2);
    expect(blankReviewer.stderr).toContain('missing claim: reviewer');
    expect(JSON.parse(readFileSync(state, 'utf8')).machine.state.stage).toBe(1);
    const spacesNote = run(join(out, 'agent', 'signal.mjs'), ['apply', '--verifier', 'cli', '--outcome', 'approve', '--as', 'demo', '--claim_note', '   ', '--claim_reviewer', 'demo', '--key', key, '--state', state], undefined, key);
    expect(spacesNote.status, spacesNote.stderr).toBe(0);
    expect(JSON.parse(readFileSync(state, 'utf8')).machine.state.stage).toBe(2);
    rmSync(dir3, { recursive: true, force: true });
  }, 60_000);
});
