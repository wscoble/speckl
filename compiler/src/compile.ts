// The compile pipeline behind `speckl <file> -t <target>`. Kept apart from
// the CLI entry (index.ts) so tests can run it in-process.
import { parseSpeckFile, parsedSource, type AST } from './parser.js';
import { expandImports } from './imports.js';
import { conservationLog, guardAst, type BackendId } from './conservation.js';
import { generateCycloneDX } from './generators/cyclonedx.js';
import { generateSPDX } from './generators/spdx.js';
import { generateTypeScriptStateMachine } from './generators/typescript-state-machine.js';
import { generateProtobuf } from './generators/protobuf.js';
import { generateZ3, Z3Options } from './generators/z3.js';
import type { InvariantMemberNode } from './parser.js';
import { generateZ3FromIR } from './generators/z3-from-ir.js';
import { generateDomainBudgets } from './generators/z3-budget.js';
import { generateRust } from './generators/rust.js';
import { generateGo } from './generators/go.js';
import { generateElm } from './generators/elm.js';
import { generateK8sCRD } from './generators/k8s-crd.js';
import { generateProvenanceFromIR } from './generators/provenance-from-ir.js';
import { lower } from './ir/lower.js';
import { generateCamel } from './generators/camel.js';
import { generateN8n, N8nTranslateError } from './generators/n8n.js';
import { OpenAPITarget } from './generators/openapi.js';
import { generateAgent } from './generators/agent/index.js';
import { generateNative } from './generators/native/index.js';
import { maskInlineSpatial } from './spatial/inline.js';
import { injectSignalActions } from './generators/agent/inject-signals.js';
import fs from 'fs';
import path from 'path';

export interface CompileOptions {
  outputDir: string;
  bomFormat: 'cdx' | 'spdx' | 'both';
  target: 'typescript' | 'z3' | 'rust' | 'go' | 'protobuf' | 'k8s' | 'openapi' | 'camel' | 'n8n' | 'elm' | 'agent' | 'native' | 'all' | 'all-ir';
  verifyDepth: number;
  /** When true, verifyDepth replaces each verify block's own depth. */
  overrideVerifyDepth?: boolean;
  /** Directory imports may resolve inside. Default: the entry file's directory. */
  rootDir?: string;
}

/** Reject a member this backend does not handle, before that backend writes. */
function checked(backend: BackendId, ast: AST): void {
  guardAst(backend, ast);
}

/** Path -> mtime and size, for files already in the output directory. */
function fileStamps(dir: string): Map<string, string> {
  const stamps = new Map<string, string>();
  if (!fs.existsSync(dir)) return stamps;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    if (!current) continue;
    for (const name of fs.readdirSync(current)) {
      const child = path.join(current, name);
      const st = fs.statSync(child);
      if (st.isDirectory()) stack.push(child);
      else stamps.set(path.relative(dir, child), `${st.mtimeMs}:${st.size}`);
    }
  }
  return stamps;
}

/** True when this run created a file or replaced one that was already there. */
function wroteSince(dir: string, before: Map<string, string>): boolean {
  const after = fileStamps(dir);
  for (const [file, stamp] of after) {
    if (before.get(file) !== stamp) return true;
  }
  return false;
}

/** Compile one SpeckDL file to the requested target(s). Throws on invalid input. */
export function compileSpec(file: string, options: CompileOptions): void {
  conservationLog.length = 0;
  console.log(`Compiling ${file}...`);
  
  const parsed = parseSpeckFile(file);
  const inlineSpatial = maskInlineSpatial(parsedSource(parsed) ?? '').found;
  const ast = expandImports(parsed, file, { rootDir: options.rootDir });
  if (inlineSpatial) console.warn('Inline Spatial block recognized; geometry is not validated by SpeckDL compile. Use `speckl spatial --inline` with an explicit context to validate geometry.');
  // Synthetic __signal_* actions are injected only for Z3 BMC (and again
  // inside the agent target). Other backends keep the source AST clean.
  const astForProof = injectSignalActions(ast);

  const speckCount = ast.specks.length;
  const memberCount = ast.specks.reduce((sum, s) => sum + s.members.length, 0);
  console.log(`AST parsed successfully: ${speckCount} speck(s), ${memberCount} member(s)`);

  if (!fs.existsSync(options.outputDir)) {
    fs.mkdirSync(options.outputDir, { recursive: true });
  }
  // Taken before any backend writes. A file that was already in the directory
  // does not count as output from this run.
  const filesAtStart = fileStamps(options.outputDir);

  const irAst = lower(ast, { filePath: file, resolveImports: true, rootDir: options.rootDir });
  const domainErrors = irAst.diagnostics.filter(d => d.level === 'error' && d.message.startsWith('domain:'));
  if (domainErrors.length > 0) {
    throw new Error(domainErrors.map(d => d.message).join('\n'));
  }
  const isIRTarget = (t: string) => ['k8s', 'openapi', 'camel', 'n8n', 'all-ir'].includes(t);
  const useIR = options.target === 'all' || options.target === 'all-ir' || isIRTarget(options.target);
  const broad = options.target === 'all' || options.target === 'all-ir';
  // Set only when `-t all` or `-t all-ir` skips n8n. Every other backend still throws.
  let n8nSkip: string | null = null;

  // K8s CRDs
  if (options.target === 'k8s' || broad) {
    console.log('\nGenerating Kubernetes CustomResourceDefinitions...');
    checked('k8s', ast);
    generateK8sCRD(irAst, { outputDir: options.outputDir });
  }

  // OpenAPI 3.1
  if (options.target === 'openapi' || broad) {
    console.log('\nGenerating OpenAPI 3.1 specification...');
    checked('openapi', ast);
    new OpenAPITarget().generate(irAst, { outputDir: options.outputDir });
  }

  // Camel (camel-quarkus Java routes + processors)
  if (options.target === 'camel' || broad) {
    console.log('\nGenerating Apache Camel (camel-quarkus) routes...');
    checked('camel', ast);
    generateCamel(irAst, { outputDir: options.outputDir });
  }

  // n8n workflow + verify script. Focused like z3 and rust:
  // `-t n8n` does not also emit the timestamped provenance graph.
  // Every n8n failure becomes N8nTranslateError. `-t n8n` throws it and
  // writes no n8n file. `-t all` and `-t all-ir` skip only that error,
  // print "Skipped backend: n8n", and still run the other backends.
  // A rejection from any other backend still stops the run. generateN8n
  // throws before it creates the n8n directory.
  if (options.target === 'n8n' || broad) {
    console.log('\nGenerating n8n workflow...');
    try {
      checked('n8n', ast);
      generateN8n(irAst, { outputDir: options.outputDir, ast });
    } catch (err) {
      const wrapped = err instanceof N8nTranslateError
        ? err
        : new N8nTranslateError(err instanceof Error ? err.message : String(err));
      if (!broad) throw wrapped;
      n8nSkip = wrapped.message;
      console.log(`Skipped backend: n8n. ${wrapped.message}`);
    }
  }

  // Rust
  if (options.target === 'go' || options.target === 'all') {
    // go backend
    checked('go', ast);
    generateGo(ast, options.outputDir);
  }
  if (options.target === 'rust' || options.target === 'all') {
    console.log('\nGenerating Rust state machine...');
    checked('rust', ast);
    generateRust(irAst, options.outputDir, ast);
  }

  // Elm
  if (options.target === 'elm' || options.target === 'all') {
    checked('elm', ast);
    generateElm(ast, options.outputDir);
  }

  // Protobuf
  if (options.target === 'protobuf' || options.target === 'all') {
    console.log('\nGenerating protobuf schema (.proto)...');
    checked('protobuf', ast);
    generateProtobuf(ast, options.outputDir);
  }

  // Provenance (core output)
  const sharedArtifacts = options.target !== 'z3' && options.target !== 'rust' && options.target !== 'n8n' && options.target !== 'native';

  if (sharedArtifacts) {
    console.log('\nGenerating provenance graph (PROV-O JSON-LD) from IR...');
    checked('provenance', ast);
    generateProvenanceFromIR(irAst, options.outputDir);
  }

  // Z3 SMT-LIB2
  if (options.target === 'z3' || options.target === 'all') {
    console.log('\nGenerating Z3 SMT-LIB2 (IR-driven, focused on formal_spec)...');
    checked('z3-ir', ast);
    generateZ3FromIR(irAst, { outputDir: options.outputDir, verifyDepth: options.verifyDepth });
    console.log('\nGenerating Z3 SMT-LIB2 (AST-driven, state machine + transitions)...');
    for (const speck of astForProof.specks) {
      // Invariants are first-class AST members now; wrap their expression in
      // the statement shape the Z3 generator consumes. (The legacy raw-source
      // invariant scraper has been removed.)
      const invariants = speck.members
        .filter((m): m is InvariantMemberNode => m.type === 'invariant')
        .map((m) => ({
          type: 'invariant' as const,
          name: m.name,
          statements: [{ type: 'require' as const, expr: m.expr }],
        }));
      (speck as any)._invariants = invariants;
    }
    const z3Options: Z3Options = {
      verifyDepth: options.verifyDepth,
      overrideVerifyDepth: options.overrideVerifyDepth === true,
    };
    checked('z3', astForProof);
    generateZ3(astForProof, options.outputDir, z3Options);
    // Domain budgets are a separate obligation. Specs with no budget get no
    // extra file, so existing Z3 output stays byte-identical.
    generateDomainBudgets(astForProof, irAst.domains ?? [], options.outputDir, options.verifyDepth);
  }

  // IR-driven Z3 for the all-ir target (formal_spec facet only)
  if (options.target === 'all-ir') {
    console.log('\nGenerating Z3 SMT-LIB2 (IR-driven, focused on formal_spec)...');
    checked('z3-ir', ast);
    generateZ3FromIR(irAst, { outputDir: options.outputDir, verifyDepth: options.verifyDepth });
  }

  // TypeScript state machine + BOMs
  if (sharedArtifacts) {
    console.log('\nGenerating TypeScript state machine...');
    checked('typescript', ast);
    // Agent specs expose the synthetic await actions on the TypeScript
    // machine too, so the generated class can take those transitions.
    generateTypeScriptStateMachine(injectSignalActions(ast), options.outputDir);

    if (options.bomFormat === 'cdx' || options.bomFormat === 'both') {
      console.log('\nGenerating CycloneDX BOM...');
      checked('cyclonedx', ast);
      generateCycloneDX(ast, options.outputDir);
    }

    if (options.bomFormat === 'spdx' || options.bomFormat === 'both') {
      console.log('\nGenerating SPDX BOM...');
      checked('spdx', ast);
      generateSPDX(ast, options.outputDir);
    }
  }

  if (options.target === 'native') {
    console.log('\nGenerating native C/LLVM sources...');
    checked('native', ast);
    generateNative(irAst, options.outputDir, ast);
  }

  // Agent target (AGENTS.md + tools + hook + signal verifiers)
  if (options.target === 'agent' || options.target === 'all') {
    console.log('\nGenerating agent target (AGENTS.md, tools.json, hook, signals)...');
    // Never emit rails from an agent block that failed validation.
    const agentErrors = irAst.diagnostics.filter(d => d.level === 'error' && d.message.startsWith('agent'));
    if (agentErrors.length > 0) {
      throw new Error('agent block is invalid:\n' + agentErrors.map(d => `  ${d.speck}: ${d.message}`).join('\n'));
    }
    checked('typescript', ast);
    checked('agent', ast);
    generateAgent(ast, { outputDir: options.outputDir, sourcePath: file });
  }

  // An n8n skip that wrote nothing in this run must not look like success.
  // A file that was already in the output directory does not count.
  if (n8nSkip !== null && !wroteSince(options.outputDir, filesAtStart)) {
    throw new N8nTranslateError(`Skipped backend: n8n, and no file was written. ${n8nSkip}`);
  }

  console.log(`\nCompilation complete. Output: ${options.outputDir}/`);
}
