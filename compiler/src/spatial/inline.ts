import { SpatialCompileError } from './index.js';

// Spatial literals such as 9mm cannot pass through the ordinary SpeckDL
// lexer. Find the span once, using SpeckDL comment, string and prime rules.
// A declaration named spatial or a reference in an action is not a block.
export function inlineSpatialSpan(text: string, file = 'input.speckdl') {
  if (!text.includes('spatial')) return null;
  let depth = 0, start = -1, body = -1, end = -1;
  let lineComment = false, blockComment = false, quote = false, escape = false;
  let memberStart = true;
  for (let i = 0; i < text.length; i++) {
    const c = text[i], n = text[i + 1];
    if (c === '\n') { lineComment = false; memberStart = true; continue; }
    if (lineComment) continue;
    if (blockComment) { if (c === '*' && n === '/') { blockComment = false; i++; } continue; }
    if (quote) {
      if (escape) escape = false;
      else if (c === '\\') escape = true;
      else if (c === '"') quote = false;
      continue;
    }
    if (c === '/' && n === '/') { lineComment = true; i++; continue; }
    if (c === '/' && n === '*') { blockComment = true; i++; continue; }
    if (/\s/.test(c)) continue;
    if (c === '"') { quote = true; memberStart = false; continue; }
    if (memberStart && depth === 1 && text.startsWith('spatial', i) && /^\s*\{/.test(text.slice(i + 7))) {
      if (start >= 0) throw new SpatialCompileError(file, 1, 'expected exactly one inline spatial block');
      start = i;
      body = text.indexOf('{', start + 7) + 1;
    }
    if (c === '{') depth++;
    if (c === '}') {
      depth--;
      if (start >= 0 && end < 0 && depth === 1) end = i;
    }
    memberStart = c === '{' || c === '}';
  }
  if (start < 0) return null;
  if (end < 0) throw new SpatialCompileError(file, text.slice(0, start).split('\n').length, 'unterminated inline spatial block');
  return { start, body, end };
}

/** Preserve line and column positions for ordinary SpeckDL diagnostics. */
export function maskInlineSpatial(text: string): { text: string; found: boolean } {
  const block = inlineSpatialSpan(text);
  if (!block) return { text, found: false };
  const masked = text.slice(block.start, block.end + 1).replace(/[^\r\n]/g, ' ');
  return { text: text.slice(0, block.start) + masked + text.slice(block.end + 1), found: true };
}
