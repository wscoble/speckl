import { parseSpeckContent } from '../parser.js';
import { compileSpatial, SpatialCompileError, validateContext, type SpatialModel } from './index.js';
import { inlineSpatialSpan } from './inline.js';
import type { SpatialInvariant } from './invariants.js';

export interface SpatialInputResult { model: SpatialModel; source: string }

/** Extract one additive `spatial { ... }` block without confusing braces in comments or strings. */
export function extractSpatialBlock(text: string, file = 'input.speckdl'): string {
  const block = inlineSpatialSpan(text, file);
  if (!block) throw new SpatialCompileError(file, 1, 'expected exactly one spatial block, found 0');
  return text.slice(block.body, block.end);
}

/** Invariants on the speck that encloses an inline spatial block spill into Spatial. */
export function inheritedSpatialInvariants(text: string, file = 'input.speckdl'): SpatialInvariant[] {
  const block = inlineSpatialSpan(text, file);
  if (!block) return [];
  const line = text.slice(0, block.start).split('\n').length;
  const ast = parseSpeckContent(text, file);
  const speck = ast.specks.find(s => (s.startLine ?? 0) <= line && line <= (s.endLine ?? 0)) ?? ast.specks[0];
  return (speck?.members ?? []).filter((m): m is { type: 'invariant'; name: string; expr: string } => m.type === 'invariant')
    .map(m => ({ name: m.name, expr: m.expr }));
}

/** Compile either a standalone Spatial v1 document or its inline block body. */
export function compileSpatialInput(text: string, rawContext: unknown, options: { file?: string; inline?: boolean } = {}): SpatialInputResult {
  const file = options.file ?? (options.inline ? 'input.speckdl' : 'model.spatial');
  const context = validateContext(rawContext);
  const source = options.inline ? extractSpatialBlock(text, file) : text;
  const inherited = options.inline ? inheritedSpatialInvariants(text, file) : [];
  return { model: compileSpatial(source, context, file, inherited), source };
}

export { bracketSpatial, branchSpatial, freezeSpatial, replaySpatial } from './bracket.js';
export type { SpatialBracket, SpatialCandidate, SpatialLock, SpatialPotential } from './bracket.js';
export { assertSpatialMeshIntact, tessellateSpatialMesh, validateMeshIntegrity, SpatialMeshError } from './mesh.js';
export type { SpatialMesh, SpatialMeshReport, SpatialVec3 } from './mesh.js';
export { checkSpatialInvariants, MESH_INTACT } from './invariants.js';
export type { SpatialInvariant } from './invariants.js';
