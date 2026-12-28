import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseSpeckContent } from '../parser.js';
import { parseSpeckContent as parseWalker } from '../line-walker/parser.js';
import { maskInlineSpatial } from '../spatial/inline.js';
import { extractSpatialBlock } from '../spatial/input.js';

const source = readFileSync(new URL('../../../examples/spatial/PanelInline.speckdl', import.meta.url), 'utf8');
describe('inline Spatial parser boundary', () => {
  it('recognizes and masks inline geometry for ordinary SpeckDL parsing without claiming geometry validation', () => {
    expect(maskInlineSpatial(source).found).toBe(true);
    expect(parseSpeckContent(source).specks[0].name).toBe('PanelSpec');
    expect(parseWalker(source).specks[0].name).toBe('PanelSpec');
  });
  it('does not treat declarations named spatial as inline blocks', () => {
    const declarations = `speck Names {\n  action spatial { ready := true }\n  invariant spatial { ready }\n}`;
    expect(maskInlineSpatial(declarations)).toEqual({ text: declarations, found: false });
    expect(parseSpeckContent(declarations).specks[0].members.length).toBe(2);
    expect(parseWalker(declarations).specks[0].members.length).toBe(2);
    expect(() => extractSpatialBlock(declarations)).toThrow(/exactly one spatial block, found 0/);
  });
  it('finds the real block when a declaration named spatial is also present', () => {
    const mixed = `speck Names {\n  action spatial { ready := true }\n  spatial {\n    model Panel for panel { }\n  }\n}`;
    expect(maskInlineSpatial(mixed).found).toBe(true);
    expect(extractSpatialBlock(mixed)).toContain('model Panel');
  });
  it('respects primes, named events, nested statements and CRLF source offsets', () => {
    const prefix = [
      'speck Test {', '  invariant Rising { n\' >= n }', '  event spatial { n: Nat }',
      '  action A {', '    if spatial { n := 1 }', '  }',
    ].join('\r\n');
    const text = prefix + '\r\n  spatial {\r\n    model Panel for p { }\r\n  }\r\n}';
    expect(extractSpatialBlock(text)).toContain('model Panel');
    const masked = maskInlineSpatial(text).text;
    expect(masked.startsWith(prefix)).toBe(true);
    expect(masked.split('\r\n').map(s => s.length)).toEqual(text.split('\r\n').map(s => s.length));
    expect(masked).not.toContain('model Panel');
  });
  it('rejects malformed or duplicate inline Spatial blocks', () => {
    expect(() => maskInlineSpatial(source.replace(/\n  }\n}/, '\n'))).toThrow(/unterminated/);
    expect(() => maskInlineSpatial(source + source)).toThrow(/exactly one/);
  });
});
