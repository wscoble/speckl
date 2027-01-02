#!/usr/bin/env node

import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { compileSpec, type CompileOptions } from './compile.js';
import { runVerify, packageVersion } from './cli-support.js';
import { runDoctor } from './doctor.js';
import { runTrace } from './trace-report.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { runBracket } from './spatial/bracket-cli.js';
import { compileSpatialInput } from './spatial/input.js';
import { exportReachableGraph } from './reachable-graph.js';
import { validateContactAssembly } from './spatial/contact-assembly.js';

export { runVerify, runDoctor, runTrace, compileSpatialInput, exportReachableGraph, validateContactAssembly };

function runSpatial(args: string[]): void {
  if (['bracket', 'branch', 'freeze', 'replay', '--help'].includes(args[0])) return runBracket(args);
  const [file, ...flags] = args;
  let contextFile = '', outputFile = '', inline = false;
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === '--context') contextFile = flags[++i] ?? '';
    else if (flags[i] === '--output' || flags[i] === '-o') outputFile = flags[++i] ?? '';
    else if (flags[i] === '--inline') inline = true;
    else throw new Error(`Unknown spatial option ${flags[i]}`);
  }
  if (!file || !contextFile || !outputFile) throw new Error('Usage: speckl spatial <input.spatial|input.speckdl> --context <context.json> --output <model.json> [--inline]');
  const context = JSON.parse(readFileSync(contextFile, 'utf8'));
  const result = compileSpatialInput(readFileSync(file, 'utf8'), context, { file, inline });
  writeFileSync(outputFile, `${JSON.stringify(result.model, null, 2)}\n`);
}

async function main() {
  if (process.argv[2] === 'verify') {
    process.exit(runVerify(process.argv.slice(3)));
  }
  if (process.argv[2] === 'doctor') {
    process.exit(runDoctor(process.argv.slice(3)));
  }
  if (process.argv[2] === 'trace') {
    process.exit(runTrace(process.argv.slice(3)));
  }
  if (process.argv[2] === 'spatial') {
    runSpatial(process.argv.slice(3));
    return;
  }
  if (process.argv[2] === 'native') {
    const { runNativeCli } = await import('./generators/native/cli.js');
    process.exit(await runNativeCli(process.argv.slice(3)));
  }
  if (process.argv[2] === 'openapi') {
    const { runOpenApiCli } = await import('./generators/native/cli.js');
    process.exit(runOpenApiCli(process.argv.slice(3)));
  }
  const argv = await yargs(hideBin(process.argv))
    .scriptName('speckl')
    .version(packageVersion())
    .usage('Usage:\n  $0 <file> [options]\n  $0 verify [paths..] [--depth <n>]\n  $0 native --help\n  $0 openapi <file>\n  $0 spatial --help\n  $0 doctor [files..]\n  $0 trace report (--log <file> | --state <file>) [--key <file>]')
    .command('$0 <file>', 'Compile a SpeckDL specification', (yargsCmd) => {
      return yargsCmd
        .positional('file', {
          describe: 'SpeckDL file to compile',
          type: 'string',
          demandOption: true,
        })
        .option('output-dir', {
          alias: 'o',
          describe: 'Output directory for compiled artifacts',
          type: 'string',
          default: './out',
        })
        .option('target', {
          alias: 't',
          describe: 'Compilation target',
          type: 'string',
          choices: ['typescript', 'z3', 'rust', 'go', 'protobuf', 'k8s', 'openapi', 'camel', 'n8n', 'elm', 'agent', 'native', 'all', 'all-ir'],
          default: 'typescript' as const,
        })
        .option('verify-depth', {
          alias: 'd',
          describe: 'Bounded model checking depth for Z3 verification',
          type: 'number',
          default: 10,
        })
        .option('override-verify-depth', {
          describe: 'Use --verify-depth even when a verify block declares its own depth',
          type: 'boolean',
          default: false,
        })
        .option('bom-format', {
          alias: 'b',
          describe: 'BOM output format',
          type: 'string',
          choices: ['cdx', 'spdx', 'both'],
          default: 'both' as const,
        })
        .option('root', {
          describe: 'Directory imports may resolve inside, after following symlinks. Default: the entry file\'s directory. Absolute import paths are rejected, and a path whose real location leaves this directory is an error.',
          type: 'string',
        });
    })
    .command('verify [paths..]', 'Check every verify block with Z3 (needs the z3 binary; see `speckl verify --help`)')
    .help()
    .argv;

  const file = argv.file as string;
  const options = {
    outputDir: argv.outputDir as string,
    bomFormat: argv.bomFormat as 'cdx' | 'spdx' | 'both',
    target: argv.target as CompileOptions['target'],
    verifyDepth: argv.verifyDepth as number,
    overrideVerifyDepth: argv.overrideVerifyDepth as boolean,
    rootDir: argv.root as string | undefined,
  };

  compileSpec(file, options);
}

main().catch((err) => {
  console.error('Compilation failed:', err);
  process.exit(1);
});