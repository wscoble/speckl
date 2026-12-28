import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { exportReachableGraph } from '../reachable-graph.js';
import { parseSpeckContent } from '../parser.js';
import { generateTypeScriptStateMachine } from '../generators/typescript-state-machine.js';

const SPEC = `speck LampRuntime {
  event Click {
    value: Nat
  }

  state {
    lit: Bool,
    count: Nat
  }

  init {
    lit := false,
    count := 0
  }

  action On {
    require not lit
    lit := true
    count := 1
    emit Click { value: count }
  }

  action Off {
    require lit
    lit := false
    emit Click { value: count }
  }
}
`;

type State = { lit: boolean; count: number };
type ExpectedAction = { state: State; effects: { kind: string; data: Record<string, boolean | number | string> }[] };
const ORACLE = new Map<string, Record<string, ExpectedAction>>([
  ['false,0', { On: { state: { lit: true, count: 1 }, effects: [{ kind: 'Click', data: { value: 1 } }] } }],
  ['true,1', { Off: { state: { lit: false, count: 1 }, effects: [{ kind: 'Click', data: { value: 1 } }] } }],
  ['false,1', { On: { state: { lit: true, count: 1 }, effects: [{ kind: 'Click', data: { value: 1 } }] } }],
]);

const TEST_DIR = fileURLToPath(new URL('../../test-output/', import.meta.url));
let outputDir = '';
const generatedDirs: string[] = [];
let Lamp: any;

beforeAll(async () => {
  mkdirSync(TEST_DIR, { recursive: true });
  outputDir = mkdtempSync(join(TEST_DIR, 'reachable-graph-runtime-'));
  generateTypeScriptStateMachine(parseSpeckContent(SPEC), outputDir);
  const sourceFile = join(outputDir, 'LampRuntime.ts');
  const source = readFileSync(sourceFile, 'utf8');
  const program = ts.createProgram([sourceFile], {
    strict: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    skipLibCheck: true,
  });
  const diagnostics = ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
  if (diagnostics.length) throw new Error(`generated runtime typecheck failed: ${diagnostics.join('\n')}`);
  const js = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  const runtimeFile = join(outputDir, 'LampRuntime.mjs');
  writeFileSync(runtimeFile, js);
  Lamp = (await import(pathToFileURL(runtimeFile).href)).LampRuntimeMachine;
});

afterAll(() => {
  if (outputDir) rmSync(outputDir, { recursive: true, force: true });
  for (const dir of generatedDirs) rmSync(dir, { recursive: true, force: true });
});

describe('reachable graph against generated TypeScript runtime and independent oracle', () => {
  it('matches ordered same-target and cross-variable writes across graph and generated runtime', async () => {
    const source = `speck OrderedRuntime {
      event Updated { value: Nat }
      state { x: Nat; y: Nat }
      init { x := 0; y := 0 }
      action Twice {
        require x < 2
        x := x + 1
        y := x
        require y == 1
        x := x + 1
        emit Updated { value: x }
      }
      next: Twice
    }`;
    const graph = exportReachableGraph(source);
    expect(graph.nodes.map(node => node.state)).toEqual([{ x: 0, y: 0 }, { x: 2, y: 1 }]);
    const dir = mkdtempSync(join(TEST_DIR, 'reachable-graph-ordered-runtime-'));
    generatedDirs.push(dir);
    generateTypeScriptStateMachine(parseSpeckContent(source), dir);
    const tsFile = join(dir, 'OrderedRuntime.ts'), tsSource = readFileSync(tsFile, 'utf8');
    const program = ts.createProgram([tsFile], { strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, skipLibCheck: true });
    expect(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([]);
    const runtimeFile = join(dir, 'OrderedRuntime.mjs');
    writeFileSync(runtimeFile, ts.transpileModule(tsSource, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText);
    const { OrderedRuntimeMachine } = await import(pathToFileURL(runtimeFile).href);
    const machine = new OrderedRuntimeMachine();
    machine.Twice();
    const target = graph.nodes[graph.nodes[0].next.Twice.to];
    expect({ x: machine.x, y: machine.y }).toEqual(target.state);
    expect(machine.decisionLog).toEqual(graph.nodes[0].next.Twice.effects.map(effect => effect.data));
  });

  it('matches reachable edges, enabled actions, target states, and effects', () => {
    const graph = exportReachableGraph(SPEC);
    expect(graph.handlers).toEqual(['On', 'Off']);
    expect(graph.coverage).toEqual(['On', 'Off']);
    expect(graph.nodes.map(node => `${node.state.lit},${node.state.count}`).sort()).toEqual([
      'false,0', 'false,1', 'true,1',
    ]);

    for (const node of graph.nodes) {
      const stateKey = `${node.state.lit},${node.state.count}`;
      const oracleActions = ORACLE.get(stateKey);
      expect(oracleActions, `oracle state ${stateKey}`).toBeDefined();
      expect(Object.keys(node.next).sort(), `graph enabled actions at ${stateKey}`)
        .toEqual(Object.keys(oracleActions!).sort());

      for (const action of graph.handlers) {
        const expected = oracleActions![action];
        const machine = new Lamp();
        machine.lit = node.state.lit;
        machine.count = node.state.count;
        const before = { lit: machine.lit, count: machine.count, log: [...machine.decisionLog] };
        if (!expected) {
          expect(() => machine[action](), `disabled ${action} at ${stateKey}`).toThrow(/Guard failed/);
          expect({ lit: machine.lit, count: machine.count, log: machine.decisionLog }).toEqual(before);
          continue;
        }

        const edge = node.next[action];
        expect(edge, `graph edge ${action} at ${stateKey}`).toBeDefined();
        expect(graph.nodes[edge!.to].state).toEqual(expected.state);
        expect(edge!.effects).toEqual(expected.effects);
        machine[action]();
        expect({ lit: machine.lit, count: machine.count }).toEqual(expected.state);
        expect(machine.decisionLog).toEqual(expected.effects.map(effect => effect.data));
      }
    }
  });

  it('matches varied generated boolean machines against a separate finite-state runtime oracle', async () => {
    type Mutation = { target: 'x' | 'y'; op: 'toggle' | 'set'; value: boolean };
    type GeneratedAction = { name: string; guardVar: 'x' | 'y'; guardValue: boolean; mutations: Mutation[] };
    type VariedState = { x: boolean; y: boolean };
    type VariedActionResult = { state: VariedState; effects: ExpectedAction['effects'] };
    type OracleNode = { state: VariedState; next: Record<string, VariedActionResult> };

    let seed = 0x1a73b;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x1_0000_0000;
    };

    const generatedFiles: string[] = [];
    for (let round = 0; round < 10; round++) {
      const init: { x: boolean; y: boolean } = { x: random() < 0.5, y: random() < 0.5 };
      const actions = Array.from({ length: 1 + Math.floor(random() * 4) }, (_, index): GeneratedAction => {
        const target: 'x' | 'y' = random() < 0.5 ? 'x' : 'y';
        const mutations: Mutation[] = [{ target, op: 'toggle', value: false }];
        if (random() < 0.6) mutations.push({ target: target === 'x' ? 'y' : 'x', op: 'set', value: random() < 0.5 });
        return {
          name: `A${index}`,
          guardVar: random() < 0.5 ? 'x' : 'y',
          guardValue: random() < 0.5,
          mutations,
        };
      });
      const speckName = `GeneratedRuntime${round}`;
      const source = `speck ${speckName} {\n` +
        ` event Changed {\n  action: String\n  x: Bool\n  y: Bool\n }\n` +
        ` state {\n  x: Bool\n  y: Bool\n }\n` +
        ` init {\n  x := ${init.x}\n  y := ${init.y}\n }\n` +
        actions.map(action => ` action ${action.name} {\n` +
          `  require ${action.guardVar} == ${action.guardValue}\n` +
          action.mutations.map(mutation => `  ${mutation.target} := ${mutation.op === 'toggle' ? `not ${mutation.target}` : String(mutation.value)}\n`).join('') +
          `  emit Changed { action: "${action.name}", x: x, y: y }\n` +
          ` }`).join('\n') + '\n}';

      const oracleNodes = new Map<string, OracleNode>();
      const queue: { x: boolean; y: boolean }[] = [];
      const addOracleState = (state: { x: boolean; y: boolean }) => {
        const key = `${state.x},${state.y}`;
        if (!oracleNodes.has(key)) {
          oracleNodes.set(key, { state: { ...state }, next: {} });
          queue.push({ ...state });
        }
        return key;
      };
      addOracleState(init);
      for (let cursor = 0; cursor < queue.length; cursor++) {
        const before = queue[cursor];
        const node = oracleNodes.get(`${before.x},${before.y}`)!;
        for (const action of actions) {
          if (before[action.guardVar] !== action.guardValue) continue;
          const after = { ...before };
          for (const mutation of action.mutations) {
            after[mutation.target] = mutation.op === 'toggle' ? !after[mutation.target] : mutation.value;
          }
          addOracleState(after);
          node.next[action.name] = {
            state: { ...after },
            effects: [{ kind: 'Changed', data: { action: action.name, x: after.x, y: after.y } }],
          };
        }
      }

      const graph = exportReachableGraph(source);
      expect(graph.nodes.map(node => `${node.state.x},${node.state.y}`).sort(), `graph states ${round}`)
        .toEqual([...oracleNodes.keys()].sort());
      const dir = mkdtempSync(join(TEST_DIR, 'reachable-graph-runtime-seeded-'));
      generatedDirs.push(dir);
      generateTypeScriptStateMachine(parseSpeckContent(source), dir);
      const sourceFile = join(dir, `${speckName}.ts`);
      const tsSource = readFileSync(sourceFile, 'utf8');
      generatedFiles.push(sourceFile);
      const runtimeFile = join(dir, `${speckName}.mjs`);
      writeFileSync(runtimeFile, ts.transpileModule(tsSource, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText);
      const GeneratedMachine = (await import(pathToFileURL(runtimeFile).href))[`${speckName}Machine`];

      for (const node of graph.nodes) {
        const stateKey = `${node.state.x},${node.state.y}`;
        const expected = oracleNodes.get(stateKey)!;
        expect(Object.keys(node.next).sort(), `enabled graph actions ${round}/${stateKey}`)
          .toEqual(Object.keys(expected.next).sort());
        for (const action of actions) {
          const expectedAction = expected.next[action.name];
          const machine = new GeneratedMachine();
          machine.x = node.state.x;
          machine.y = node.state.y;
          const unchanged = { x: machine.x, y: machine.y, log: [...machine.decisionLog] };
          if (!expectedAction) {
            expect(() => machine[action.name](), `disabled runtime action ${round}/${stateKey}/${action.name}`).toThrow(/Guard failed/);
            expect({ x: machine.x, y: machine.y, log: machine.decisionLog }).toEqual(unchanged);
            continue;
          }
          const edge = node.next[action.name];
          expect(graph.nodes[edge.to].state, `graph target ${round}/${stateKey}/${action.name}`).toEqual(expectedAction.state);
          expect(edge.effects, `graph effects ${round}/${stateKey}/${action.name}`).toEqual(expectedAction.effects);
          machine[action.name]();
          expect({ x: machine.x, y: machine.y }, `runtime target ${round}/${stateKey}/${action.name}`).toEqual(expectedAction.state);
          expect(machine.decisionLog, `runtime effects ${round}/${stateKey}/${action.name}`).toEqual(expectedAction.effects.map(effect => effect.data));
        }
      }
    }
    // One strict program checks every module without reloading all libraries
    // and ambient declarations for each seed under coverage instrumentation.
    const program = ts.createProgram(generatedFiles, {
      strict: true, noEmit: true, target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext, skipLibCheck: true,
    });
    const diagnostics = ts.getPreEmitDiagnostics(program).map(d =>
      `${d.file?.fileName}: ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`);
    expect(diagnostics).toEqual([]);
  }, 30_000);
});
