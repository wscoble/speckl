import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nativeFail } from './error.js';

export const RUNTIME_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'runtime');

export const RUNTIME_FILES = [
  'speckl_runtime.c',
  'speckl_app.c',
  'speckl_dst.c',
  'speckl_http.c',
  'speckl_http.h',
  'vendor/picohttpparser.c',
  'vendor/picohttpparser.h',
  'vendor/LICENSE.picohttpparser',
  'vendor/PICOHTTPPARSER_REV',
];

export function copyRuntime(destDir: string, spec: string): void {
  for (const name of RUNTIME_FILES) {
    const src = path.join(RUNTIME_DIR, name);
    if (!fs.existsSync(src)) nativeFail(spec, `runtime file missing: ${name}`);
    const dest = path.join(destDir, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

export const HTTP_APP_SOURCES = [
  'speckl_app.c',
  'speckl_http.c',
  'speckl_http_bind.c',
  'vendor/picohttpparser.c',
];
