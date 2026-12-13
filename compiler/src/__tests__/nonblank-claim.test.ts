// Opt-in `nonblank` on a required claim. A spec that omits the word keeps
// the old empty-string check, and its signal.mjs has no trim.
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSpec } from '../compile.js';
import { emitSignalMjs } from '../generators/agent/signal-template.js';

function run(script: string, args: string[], key: string): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf-8',
    env: { ...process.env, SPECKL_STATE_KEY_FILE: key },
  });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

const mixedSpeck = [
  'speck MixedClaim {',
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
].join('\n');

const plainSpeck = [
  'speck PlainClaim {',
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
  '            require claims { note: String }',
  '            on approve -> Done',
  '            on reject -> Nope',
  '        }',
  '    }',
  '    next: Go',
  '}',
  '',
].join('\n');

function stageOf(state: string): number {
  return JSON.parse(readFileSync(state, 'utf8')).machine.state.stage;
}

describe('nonblank claim is opt-in', () => {
  it('keeps the old empty-string check unless the claim says nonblank', () => {
    const plain = emitSignalMjs('AgentPolicy');
    const strict = emitSignalMjs('MixedClaim', { nonblankClaims: true });
    expect(plain).not.toContain('value.trim()');
    expect(strict).toContain('c.nonblank');
    expect(strict).toContain("value.trim()");

    const dir = mkdtempSync(join(tmpdir(), 'speckl-nonblank-mix-'));
    const out = join(dir, 'out');
    const state = join(dir, 'rails', 'state.json');
    const key = join(dir, 'state.key');
    const speck = join(dir, 'Mixed.speckdl');
    writeFileSync(speck, mixedSpeck);
    compileSpec(speck, { outputDir: out, target: 'agent', bomFormat: 'cdx', verifyDepth: 1 });
    const generated = readFileSync(join(out, 'agent', 'signal.mjs'), 'utf8');
    expect(generated).toContain('c.nonblank');
    expect(generated).toContain("value.trim()");
    const config = JSON.parse(readFileSync(join(out, 'agent', 'agent-config.json'), 'utf8'));
    expect(config.awaits[0].claims).toEqual([
      { name: 'note', typeName: 'String' },
      { name: 'reviewer', typeName: 'String', nonblank: true },
    ]);
    mkdirSync(join(dir, 'rails'), { recursive: true });
    const init = run(join(out, 'agent', 'signal.mjs'), ['init', '--dev', '--key', key, '--state', state], key);
    expect(init.status, init.stderr).toBe(0);

    function hook(phase: 'pre' | 'post', msg: object) {
      const r = spawnSync(process.execPath, [join(out, 'agent', 'hook.mjs'), phase, '--state', state], {
        input: JSON.stringify(msg),
        encoding: 'utf-8',
        env: { ...process.env, SPECKL_STATE_KEY_FILE: key },
      });
      return { status: r.status, stderr: r.stderr || '' };
    }
    expect(hook('pre', { tool: 'go', input: {}, call_id: 'g' }).status).toBe(0);
    expect(hook('post', { tool: 'go', input: {}, call_id: 'g', ok: true }).status).toBe(0);
    expect(stageOf(state)).toBe(1);

    const missing = run(join(out, 'agent', 'signal.mjs'), ['apply', '--verifier', 'cli', '--outcome', 'approve', '--as', 'demo', '--claim_note', 'hello', '--key', key, '--state', state], key);
    expect(missing.status, missing.stderr).toBe(2);
    expect(missing.stderr).toContain('missing claim: reviewer');
    expect(stageOf(state)).toBe(1);

    const empty = run(join(out, 'agent', 'signal.mjs'), ['apply', '--verifier', 'cli', '--outcome', 'approve', '--as', 'demo', '--claim_note', 'hello', '--claim', 'reviewer=', '--key', key, '--state', state], key);
    expect(empty.status, empty.stderr).toBe(2);
    expect(empty.stderr).toContain('missing claim: reviewer');
    expect(stageOf(state)).toBe(1);

    const spaces = run(join(out, 'agent', 'signal.mjs'), ['apply', '--verifier', 'cli', '--outcome', 'approve', '--as', 'demo', '--claim_note', 'hello', '--claim_reviewer', '   ', '--key', key, '--state', state], key);
    expect(spaces.status, spaces.stderr).toBe(2);
    expect(spaces.stderr).toContain('missing claim: reviewer');
    expect(stageOf(state)).toBe(1);

    const spacesFlag = run(join(out, 'agent', 'signal.mjs'), ['apply', '--verifier', 'cli', '--outcome', 'approve', '--as', 'demo', '--claim_note', 'hello', '--reviewer', '   ', '--key', key, '--state', state], key);
    expect(spacesFlag.status, spacesFlag.stderr).toBe(2);
    expect(spacesFlag.stderr).toContain('missing claim: reviewer');
    expect(stageOf(state)).toBe(1);

    const spacesNote = run(join(out, 'agent', 'signal.mjs'), ['apply', '--verifier', 'cli', '--outcome', 'approve', '--as', 'demo', '--claim_note', '   ', '--claim_reviewer', 'demo', '--key', key, '--state', state], key);
    expect(spacesNote.status, spacesNote.stderr).toBe(0);
    expect(stageOf(state)).toBe(2);
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it('refuses a non-string nonblank claim from a plug-in', () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nonblank-num-'));
    const out = join(dir, 'out');
    const state = join(dir, 'rails', 'state.json');
    const key = join(dir, 'state.key');
    const speck = join(dir, 'Mixed.speckdl');
    const plugin = join(dir, 'number-claim.mjs');
    writeFileSync(speck, mixedSpeck);
    writeFileSync(plugin, [
      'export const name = "number-claim";',
      'export async function verify(opts, expect, ctx) {',
      '  return { ok: true, signal: {',
      '    signal: expect.signal, outcome: "approve", claims: { note: "hello", reviewer: 1 },',
      '    evidence: "num:" + Math.random(), run: ctx.runId, nonce: opts.nonce || "n-1",',
      '  } };',
      '}',
      '',
    ].join('\n'));
    writeFileSync(join(dir, 'plugins.json'), JSON.stringify({ n: { module: plugin } }));
    compileSpec(speck, { outputDir: out, target: 'agent', bomFormat: 'cdx', verifyDepth: 1 });
    mkdirSync(join(dir, 'rails'), { recursive: true });
    const init = run(join(out, 'agent', 'signal.mjs'), ['init', '--dev', '--key', key, '--plugins', join(dir, 'plugins.json'), '--state', state], key);
    expect(init.status, init.stderr).toBe(0);
    function hook(phase: 'pre' | 'post', msg: object) {
      const r = spawnSync(process.execPath, [join(out, 'agent', 'hook.mjs'), phase, '--state', state], {
        input: JSON.stringify(msg),
        encoding: 'utf-8',
        env: { ...process.env, SPECKL_STATE_KEY_FILE: key },
      });
      return { status: r.status, stderr: r.stderr || '' };
    }
    expect(hook('pre', { tool: 'go', input: {}, call_id: 'g' }).status).toBe(0);
    expect(hook('post', { tool: 'go', input: {}, call_id: 'g', ok: true }).status).toBe(0);
    const numeric = run(join(out, 'agent', 'signal.mjs'), ['apply', '--verifier', 'plugin:n', '--outcome', 'approve', '--nonce', 'n-1', '--state', state], key);
    expect(numeric.status, numeric.stderr).toBe(2);
    expect(numeric.stderr).toContain('missing claim: reviewer');
    expect(stageOf(state)).toBe(1);
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it('still accepts a spaces-only string when the claim omits nonblank', () => {
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nonblank-plain-'));
    const out = join(dir, 'out');
    const state = join(dir, 'rails', 'state.json');
    const key = join(dir, 'state.key');
    const speck = join(dir, 'Plain.speckdl');
    writeFileSync(speck, plainSpeck);
    compileSpec(speck, { outputDir: out, target: 'agent', bomFormat: 'cdx', verifyDepth: 1 });
    const generated = readFileSync(join(out, 'agent', 'signal.mjs'), 'utf8');
    expect(generated).not.toContain('value.trim()');
    expect(generated).toBe(emitSignalMjs('PlainClaim'));
    mkdirSync(join(dir, 'rails'), { recursive: true });
    const init = run(join(out, 'agent', 'signal.mjs'), ['init', '--dev', '--key', key, '--state', state], key);
    expect(init.status, init.stderr).toBe(0);
    function hook(phase: 'pre' | 'post', msg: object) {
      const r = spawnSync(process.execPath, [join(out, 'agent', 'hook.mjs'), phase, '--state', state], {
        input: JSON.stringify(msg),
        encoding: 'utf-8',
        env: { ...process.env, SPECKL_STATE_KEY_FILE: key },
      });
      return { status: r.status, stderr: r.stderr || '' };
    }
    expect(hook('pre', { tool: 'go', input: {}, call_id: 'g' }).status).toBe(0);
    expect(hook('post', { tool: 'go', input: {}, call_id: 'g', ok: true }).status).toBe(0);
    const empty = run(join(out, 'agent', 'signal.mjs'), ['apply', '--verifier', 'cli', '--outcome', 'approve', '--as', 'demo', '--claim', 'note=', '--key', key, '--state', state], key);
    expect(empty.status, empty.stderr).toBe(2);
    expect(empty.stderr).toContain('missing claim: note');
    expect(stageOf(state)).toBe(1);
    const spaces = run(join(out, 'agent', 'signal.mjs'), ['apply', '--verifier', 'cli', '--outcome', 'approve', '--as', 'demo', '--claim_note', '   ', '--key', key, '--state', state], key);
    expect(spaces.status, spaces.stderr).toBe(0);
    expect(stageOf(state)).toBe(2);
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it('keeps an existing example signal.mjs byte-identical when the spec omits nonblank', () => {
    const speck = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..', 'examples', 'AgentPolicy.speckdl');
    const dir = mkdtempSync(join(tmpdir(), 'speckl-nonblank-existing-'));
    const out = join(dir, 'out');
    compileSpec(speck, { outputDir: out, target: 'agent', bomFormat: 'cdx', verifyDepth: 1 });
    const generated = readFileSync(join(out, 'agent', 'signal.mjs'), 'utf8');
    expect(generated).toBe(emitSignalMjs('AgentPolicy'));
    expect(generated).not.toContain('value.trim()');
    const config = JSON.parse(readFileSync(join(out, 'agent', 'agent-config.json'), 'utf8'));
    expect(config.awaits[0].claims.some((c: { nonblank?: boolean }) => c.nonblank)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);
});
