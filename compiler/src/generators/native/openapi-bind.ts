// OpenAPI 3.1 document emitted from an HTTP binding plus the native model.

import type { HttpBind } from './bind.js';
import type { NativeModel, NativeType } from './types.js';

export function openApiFromBind(bind: HttpBind, model: NativeModel): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  const add = (p: string, method: string, op: Record<string, unknown>) => {
    paths[p] = paths[p] ?? {};
    paths[p][method.toLowerCase()] = op;
  };

  add(bind.state!.path, bind.state!.method, {
    summary: `Read ${model.name} state`,
    operationId: `${model.name}_state`,
    responses: {
      '200': {
        description: 'Current state',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/State' } } },
      },
    },
  });

  for (const q of bind.queries) {
    const v = model.vars.find(x => x.name === q.name)!;
    add(q.path, q.method, {
      summary: `Read ${q.name}`,
      operationId: `${model.name}_query_${q.name}`,
      responses: {
        '200': {
          description: q.name,
          content: { 'application/json': { schema: schemaOf(v.type) } },
        },
      },
    });
  }

  for (const route of bind.actions) {
    const action = model.actions.find(a => a.name === route.name)!;
    const pathParams = route.args.filter(a => a.source === 'path');
    const queryParams = route.args.filter(a => a.source === 'query');
    const bodyParams = route.args.filter(a => a.source === 'body');
    const parameters: Record<string, unknown>[] = [];
    for (const a of pathParams) {
      const p = action.params.find(x => x.name === a.param)!;
      parameters.push({ name: a.field, in: 'path', required: true, schema: schemaOf(p.type) });
    }
    for (const a of queryParams) {
      const p = action.params.find(x => x.name === a.param)!;
      parameters.push({ name: a.field, in: 'query', required: true, schema: schemaOf(p.type) });
    }
    const op: Record<string, unknown> = {
      summary: route.name,
      operationId: `${model.name}_${route.name}`,
      responses: {
        '200': {
          description: 'Step accepted',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/StepResult' } } },
        },
        [String(bind.refuse)]: {
          description: 'Precondition refused',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/StepResult' } } },
        },
        '400': { description: 'Bad request' },
        '404': { description: 'No matching route' },
      },
    };
    if (parameters.length) op.parameters = parameters;
    if (bodyParams.length) {
      const properties: Record<string, unknown> = {};
      const required: string[] = [];
      for (const a of bodyParams) {
        const p = action.params.find(x => x.name === a.param)!;
        properties[a.field] = schemaOf(p.type);
        required.push(a.field);
      }
      op.requestBody = {
        required: true,
        content: {
          'application/json': {
            schema: { type: 'object', required, properties, additionalProperties: false },
          },
        },
      };
    }
    add(route.path, route.method, op);
  }

  const stateProps: Record<string, unknown> = {};
  for (const v of model.vars) stateProps[v.name] = schemaOf(v.type);

  return {
    openapi: '3.1.0',
    info: {
      title: `${model.name} HTTP`,
      version: '0.4.0',
      description: `REST binding for speck ${model.name}. Behavior stays in the speck; this document is the transport map.`,
    },
    paths,
    components: {
      schemas: {
        State: { type: 'object', properties: stateProps, additionalProperties: false },
        StepResult: {
          type: 'object',
          required: ['status', 'ret', 'invariant', 'state'],
          properties: {
            status: { type: 'integer' },
            ret: { type: 'integer' },
            invariant: { type: 'integer' },
            state: { $ref: '#/components/schemas/State' },
          },
        },
      },
    },
  };
}

function schemaOf(t: NativeType): Record<string, unknown> {
  switch (t.k) {
    case 'bool': return { type: 'boolean' };
    case 'int': return { type: 'integer', format: 'int64' };
    case 'str': return { type: 'string' };
    case 'bytes': return { type: 'string', format: 'byte' };
    case 'null': return { type: 'null' };
    case 'record': return { type: 'object' };
    case 'map': return { type: 'object', additionalProperties: schemaOf(t.val) };
    case 'set': return { type: 'array', items: schemaOf(t.elem) };
    case 'list': return { type: 'array', items: schemaOf(t.elem) };
    case 'option': return { anyOf: [schemaOf(t.of), { type: 'null' }] };
  }
}
