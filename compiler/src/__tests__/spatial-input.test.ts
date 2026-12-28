import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { compileSpatialInput, extractSpatialBlock } from '../spatial/input.js';

const root = new URL('../../../examples/spatial/', import.meta.url);
const context = JSON.parse(readFileSync(new URL('context.json', root), 'utf8'));
const standalone = readFileSync(new URL('Panel.spatial', root), 'utf8');
const inline = readFileSync(new URL('PanelInline.speckdl', root), 'utf8');

describe('Spatial standalone and inline input', () => {
  it('compiles inline and standalone forms to identical output', () => {
    const a = compileSpatialInput(standalone, context).model;
    const b = compileSpatialInput(inline, context, { inline: true, file: 'PanelInline.speckdl' }).model;
    expect(b).toEqual(a);
  });
  it('ignores braces and block markers in comments and strings while balancing an inline block', () => {
    const source = 'speck S { // spatial {\n state: { n: Nat }\n spatial { // }\n "spatial { }"\n model A for a { }\n } }';
    expect(extractSpatialBlock(source)).toContain('model A for a');
  });
  it('rejects missing blocks and invalid context instead of ignoring input', () => {
    expect(() => compileSpatialInput('speck S {}', context, { inline: true })).toThrow(/exactly one spatial block/);
    expect(() => compileSpatialInput(standalone, {}, {})).toThrow(/requires object field patterns/);
  });
  it('preserves identifiers named spatial outside block-marker position', () => {
    const text = 'speck spatial { state: { n: Nat } init { n := 0 } }';
    expect(() => extractSpatialBlock(text)).toThrow(/exactly one spatial block/);
  });
});
