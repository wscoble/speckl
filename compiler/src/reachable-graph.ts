import { parseSpeckContent, type AST, type ActionNode, type StateNode, type InitNode, type NextMemberNode } from './parser.js';
import { parseExpressionComplete, type Expr } from './expr/index.js';

export interface ReachableGraph {
  name: string;
  handlers: string[];
  nodes: {
    state: Record<string, boolean | number>;
    next: Record<string, {
      to: number;
      effects: { kind: string; data: Record<string, boolean | number | string> }[];
    }>;
  }[];
  coverage: string[];
}

export interface ReachableGraphOptions {
  maxStates?: number;
}

const fail = (message: string): never => {
  throw new Error(`reachable graph: ${message}`);
};

type Value = boolean | number | string;

function expr(source: string): Expr {
  const parsed = parseExpressionComplete(source.trim().replace(/;$/, '').trim());
  if (!parsed) fail(`unsupported expression: ${source}`);
  return parsed;
}

function value(node: Expr, state: Record<string, Value>): Value {
  switch (node.kind) {
    case 'literal': {
      if (node.type === 'bool') return node.value === 'true';
      if (node.type === 'number') {
        const number = Number(node.value);
        if (!Number.isSafeInteger(number)) fail('unsafe numeric literal');
        return number;
      }
      if (node.type === 'string') return node.value;
      return fail('null is unsupported');
    }
    case 'ident':
      if (!Object.hasOwn(state, node.name)) fail(`unknown identifier ${node.name}`);
      return state[node.name];
    case 'parens':
      return value(node.expr, state);
    case 'unary': {
      const operand = value(node.operand, state);
      if (node.op === 'not' && typeof operand === 'boolean') return !operand;
      if (node.op === 'neg' && typeof operand === 'number') return -operand;
      return fail('invalid unary operand');
    }
    case 'binary': {
      const left = value(node.left, state);
      const right = value(node.right, state);
      switch (node.op) {
        case 'and':
          if (typeof left === 'boolean' && typeof right === 'boolean') return left && right;
          break;
        case 'or':
          if (typeof left === 'boolean' && typeof right === 'boolean') return left || right;
          break;
        case 'eq':
          return left === right;
        case 'neq':
          return left !== right;
        case 'lt':
          if (typeof left === 'number' && typeof right === 'number') return left < right;
          break;
        case 'gt':
          if (typeof left === 'number' && typeof right === 'number') return left > right;
          break;
        case 'lte':
          if (typeof left === 'number' && typeof right === 'number') return left <= right;
          break;
        case 'gte':
          if (typeof left === 'number' && typeof right === 'number') return left >= right;
          break;
        case 'add':
        case 'sub':
        case 'mul': {
          if (typeof left === 'number' && typeof right === 'number') {
            const result = node.op === 'add'
              ? left + right
              : node.op === 'sub'
                ? left - right
                : left * right;
            if (Number.isSafeInteger(result)) return result;
          }
          break;
        }
      }
      return fail(`unsupported or invalid binary operation ${node.op}`);
    }
    default:
      return fail(`unsupported expression node ${node.kind}`);
  }
}

function typedState(
  state: Record<string, Value>,
  types: Map<string, string>,
): Record<string, boolean | number> {
  const result: Record<string, boolean | number> = {};
  for (const [name, current] of Object.entries(state)) {
    const type = types.get(name);
    if (
      (type === 'Bool' && typeof current !== 'boolean') ||
      ((type === 'Nat' || type === 'Int') && (
        typeof current !== 'number' ||
        !Number.isSafeInteger(current) ||
        (type === 'Nat' && current < 0)
      ))
    ) {
      fail(`invalid state value ${name}`);
    }
    if (typeof current === 'string') fail(`string state ${name} is unsupported`);
    result[name] = current as boolean | number;
  }
  return result;
}

export function exportReachableGraph(
  input: string | AST,
  machineName?: string,
  options: ReachableGraphOptions = {},
): ReachableGraph {
  // Phase 1: select one machine and its required state and init blocks.
  const ast = typeof input === 'string' ? parseSpeckContent(input) : input;
  const specs = ast.specks.filter(spec => !machineName || spec.name === machineName);
  if (specs.length !== 1) {
    fail(machineName ? `machine not uniquely found: ${machineName}` : 'expected one machine');
  }
  const spec = specs[0];
  const states = spec.members.filter((member): member is StateNode => member.type === 'state');
  const inits = spec.members.filter((member): member is InitNode => member.type === 'init');
  const actions = spec.members.filter((member): member is ActionNode => member.type === 'action');
  if (states.length !== 1) fail('exactly one state block required');
  if (inits.length !== 1) fail('missing init block');

  // Phase 2: validate the supported scalar state domain and compute its initial value.
  const max = options.maxStates ?? 256;
  if (!Number.isInteger(max) || max < 1 || max > 10000) fail('invalid state bound');

  const types = new Map<string, string>();
  for (const variable of states[0].variables) {
    const rawType = variable.typeExpr.type === 'primitive' || variable.typeExpr.type === 'ident'
      ? (variable.typeExpr.name ?? variable.typeExpr.type)
      : variable.typeExpr.type;
    const typeName = rawType === 'map' ? 'Map' : rawType === 'list' ? 'List' : rawType === 'set' ? 'Set' : rawType;
    if (
      variable.typeExpr.type !== 'primitive' ||
      !['Bool', 'Nat', 'Int'].includes(variable.typeExpr.name ?? '')
    ) {
      fail(`unsupported ${typeName} state ${variable.name}`);
    }
    if (types.has(variable.name)) fail(`duplicate state ${variable.name}`);
    types.set(variable.name, variable.typeExpr.name!);
  }

  const initial: Record<string, Value> = {};
  for (const variable of states[0].variables) {
    if (variable.defaultInit !== undefined) initial[variable.name] = value(expr(variable.defaultInit), initial);
  }
  for (const assignment of inits[0].assignments) {
    if (!types.has(assignment.name)) fail(`unknown init target ${assignment.name}`);
    initial[assignment.name] = value(expr(assignment.expr), initial);
  }
  if (Object.keys(initial).length !== types.size) fail('incomplete init state');
  typedState(initial, types);

  // Phase 3: resolve the action subset and validate every action's supported syntax.
  const nextMembers = spec.members.filter((member): member is NextMemberNode => member.type === 'next');
  if (nextMembers.length > 1) fail('multiple next relations');
  const declared = nextMembers[0];
  const handlers = actions.map(action => action.name);
  if (new Set(handlers).size !== handlers.length) fail('duplicate action');
  if (declared && !declared.anyAction) {
    for (const name of declared.actions) {
      if (!handlers.includes(name)) fail(`next relation names unknown action ${name}`);
    }
  }

  const allowed = new Set(declared && !declared.anyAction ? declared.actions : handlers);
  for (const action of actions) {
    if (action.params.length) fail(`parameterized action ${action.name} is unsupported`);
    for (const statement of action.statements) {
      if (statement.type === 'return') fail(`return in action ${action.name} is unsupported`);
      if (!['require', 'precondition', 'assign', 'emit'].includes(statement.type)) {
        fail(`unsupported ${statement.type} statement in ${action.name}`);
      }
      if (
        statement.type === 'require' ||
        statement.type === 'precondition' ||
        statement.type === 'assign'
      ) {
        expr(statement.expr);
      }
      if (statement.type === 'emit') {
        for (const field of statement.fields) expr(field.value);
      }
    }
  }

  // Phase 4: breadth-first enumerate interned states and ordered action transitions.
  const nodes: ReachableGraph['nodes'] = [];
  const statesByKey = new Map<string, number>();
  const queue: Record<string, Value>[] = [];
  const add = (state: Record<string, Value>): number => {
    const normalized = typedState(state, types);
    const key = JSON.stringify(normalized);
    let id = statesByKey.get(key);
    if (id !== undefined) return id;
    if (nodes.length >= max) fail(`state bound exceeded (${max})`);
    id = nodes.length;
    statesByKey.set(key, id);
    nodes.push({ state: normalized, next: {} });
    queue.push({ ...state });
    return id;
  };

  add(initial);
  const covered = new Set<string>();
  for (let index = 0; index < queue.length; index++) {
    const prior = queue[index];
    for (const action of actions) {
      if (!allowed.has(action.name)) continue;
      const current: Record<string, Value> = { ...prior };
      const effects: ReachableGraph['nodes'][number]['next'][string]['effects'] = [];
      let enabled = true;
      for (const statement of action.statements) {
        if (statement.type === 'require' || statement.type === 'precondition') {
          const guard = value(expr(statement.expr), current);
          if (typeof guard !== 'boolean') fail(`non-boolean guard in ${action.name}`);
          if (!guard) {
            enabled = false;
            break;
          }
        } else if (statement.type === 'assign') {
          if (!types.has(statement.target)) fail(`unknown assignment target ${statement.target}`);
          current[statement.target] = value(expr(statement.expr), current);
          typedState(current, types);
        } else if (statement.type === 'emit') {
          const data: Record<string, boolean | number | string> = {};
          for (const field of statement.fields) {
            if (Object.hasOwn(data, field.name)) fail(`duplicate effect field ${field.name}`);
            data[field.name] = value(expr(field.value), current);
          }
          effects.push({ kind: statement.event, data });
        } else {
          fail(`unsupported ${statement.type} statement in ${action.name}`);
        }
      }
      if (enabled) {
        const to = add(current);
        nodes[index].next[action.name] = { to, effects };
        covered.add(action.name);
      }
    }
  }

  return { name: spec.name, handlers, nodes, coverage: handlers.filter(handler => covered.has(handler)) };
}
