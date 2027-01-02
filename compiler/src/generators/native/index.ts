import fs from 'node:fs';
import path from 'node:path';
import type { AST } from '../../parser.js';
import type { IR } from '../../ir/types.js';
import { guardAst, guardIr } from '../../conservation.js';
import { nativeFail } from './error.js';
import { fillRecordFields, lowerNative } from './lower.js';
import { emitNative } from './emit.js';
import type { NativeModel } from './types.js';
import { findHttpBind, loadHttpBind, validateHttpBind } from './bind.js';
import { emitHttpBindC } from './emit-http.js';
import { openApiFromBind } from './openapi-bind.js';
import { copyRuntime } from './runtime-files.js';

export { NativeError } from './error.js';
export { lowerNative, fillRecordFields } from './lower.js';
export { NativeInterp } from './interpret.js';
export { emitNative } from './emit.js';
export type { NativeModel } from './types.js';
export { parseHttpBind, loadHttpBind, validateHttpBind, findHttpBind, requireHttpBind } from './bind.js';
export { openApiFromBind } from './openapi-bind.js';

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
    copyRuntime(dir, model.name);
    const speckFile = ir.specks.find(s => s.name === model.name)?.sourcePath ?? sourcePath;
    const bindFile = speckFile ? findHttpBind(speckFile) : null;
    let bind = null;
    if (bindFile) {
      bind = loadHttpBind(bindFile);
      validateHttpBind(bind, model);
      fs.writeFileSync(path.join(dir, `${model.name}.openapi.json`), JSON.stringify(openApiFromBind(bind, model), null, 2) + '\n');
    }
    fs.writeFileSync(path.join(dir, 'speckl_http_bind.c'), emitHttpBindC(bind, model));
    console.log(`Generated native sources: ${dir}`);
  }
  return models;
}
