import { compileSpatial, SpatialCompileError, validateContext, type SpatialModel } from './index.js';
import { inlineSpatialSpan } from './inline.js';

export interface SpatialInputResult { model: SpatialModel; source: string }

/** Extract one additive `spatial { ... }` block without confusing braces in comments or strings. */
export function extractSpatialBlock(text: string, file = 'input.speckdl'): string {
  const block = inlineSpatialSpan(text, file);
  if (!block) throw new SpatialCompileError(file, 1, 'expected exactly one spatial block, found 0');
  return text.slice(block.body, block.end);
}

/** Compile either a standalone Spatial v1 document or its inline block body. */
export function compileSpatialInput(text: string, rawContext: unknown, options: { file?: string; inline?: boolean } = {}): SpatialInputResult {
  const file = options.file ?? (options.inline ? 'input.speckdl' : 'model.spatial');
  const context = validateContext(rawContext);
  const source = options.inline ? extractSpatialBlock(text, file) : text;
  return { model: compileSpatial(source, context, file), source };
}

export { bracketSpatial, branchSpatial, freezeSpatial, replaySpatial } from './bracket.js';
export type { SpatialBracket, SpatialCandidate, SpatialLock, SpatialPotential } from './bracket.js';
