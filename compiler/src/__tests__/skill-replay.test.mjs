import { it } from 'vitest';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSpec } from '../compile.ts';
import { replay } from '../../../examples/skills/replay.mjs';

const root = fileURLToPath(new URL('../../../examples/skills/', import.meta.url));
const examples = readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory());

// Replay one plugin end to end in CI. The public CLI also exercises all adapters.
it.each(examples.map(d => d.name))('replays the %s skill policy through Pi', slug => {
  const outputDir = mkdtempSync(join(tmpdir(), 'speckl-example-'));
  try {
    compileSpec(join(root, slug, 'Policy.speckdl'), { outputDir, target: 'agent', bomFormat: 'cdx', verifyDepth: 10 });
    replay(join(outputDir, 'agent'), slug, 'pi', () => {});
  } finally { rmSync(outputDir, { recursive: true, force: true }); }
}, 60_000);
