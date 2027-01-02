import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AST } from '../../parser.js';
import type { IR } from '../../ir/types.js';
import { guardAst, guardIr } from '../../conservation.js';
import { nativeFail } from './error.js';
import { fillRecordFields, lowerNative } from './lower.js';
import { emitNative } from './emit.js';
import type { NativeModel } from './types.js';

export { NativeError } from './error.js';
export { lowerNative, fillRecordFields } from './lower.js';
export { NativeInterp } from './interpret.js';
export { emitNative } from './emit.js';
export type { NativeModel } from './types.js';

const runtimeDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'runtime');

export function generateNative(ir: IR, outputDir: string, ast?: AST): NativeModel[] {
  if (ast) guardAst('native', ast);
  else guardIr('native', ir);
  const sourcePath = ir.specks[0]?.sourcePath;
  const source = sourcePath && fs.existsSync(sourcePath) ? fs.readFileSync(sourcePath, 'utf8') : undefined;
  const models = lowerNative(ir, ast ?? { specks: [] }, source);
  fs.mkdirSync(outputDir, { recursive: true });
  for (const model of models) {
    fillRecordFields(model);
    if (model.skippedPrimed.length > 0) {
      console.warn(`native target (${model.name}): primed invariants are not checked at runtime: ${model.skippedPrimed.join(', ')}`);
    }
    const dir = path.join(outputDir, model.name);
    fs.mkdirSync(dir, { recursive: true });
    const { files } = emitNative(model);
    for (const [name, body] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), body);
    }
    for (const name of ['speckl_runtime.c', 'speckl_app.c', 'speckl_dst.c']) {
      const src = path.join(runtimeDir, name);
      if (!fs.existsSync(src)) nativeFail(model.name, `runtime file missing: ${name}`);
      fs.copyFileSync(src, path.join(dir, name));
    }
    console.log(`Generated native sources: ${dir}`);
  }
  return models;
}
