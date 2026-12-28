# Bounded reachable action graphs

`exportReachableGraph` exports a deterministic reachable-state graph directly from parsed SpeckDL, without generating or executing machine JavaScript:

```ts
import { exportReachableGraph } from 'speckl';
const graph = exportReachableGraph(sourceText, 'Lamp', { maxStates: 256 });
```

The graph starts at `init`, preserves action declaration order and breadth-first discovery order, omits guard-disabled edges, retains self-loops, and records each edge's named emits and payload evaluated at the point of the emit. When the spec declares `next:`, only the listed actions are exported; an omitted `next:` or an empty `next: {}` allows every declared action. Unknown action names fail closed. `coverage` lists only declared actions admitted by that relation (or all declared actions when `next:` is omitted) that are enabled in at least one reachable state. The function throws on unsupported types, statements, expressions, unsafe values, incomplete initialization, or state-bound overflow. Supported state types are Bool, Nat, and Int; actions are parameterless. Supported expressions include literals, state identifiers, unary not/negation, comparisons, boolean and/or, and safe integer addition/subtraction/multiplication. This is bounded enumeration, not an unbounded proof.

Map state is unsupported and is rejected. The graph does not encode Map values or claim parity with the AST TypeScript runtime's Map support. Set, record, and list state are outside the graph's scalar state subset as well.

The returned graph has the public `ContactAssemblyGraph` shape and can be passed directly to `validateContactAssembly`.
