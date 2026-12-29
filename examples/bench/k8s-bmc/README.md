# Kubernetes BMC depth benchmark

Times each `verify Always(...)` block in the six Kubernetes SpeckDL examples
at BMC depths 8, 15, 20, and 25. Committed specs still say `depth 8`; this
folder only measures what happens if those depths change.

## Run

From the repository root, with a built compiler and `z3` on `PATH`:

```bash
cd compiler && npm run build && cd ..
node examples/bench/k8s-bmc/run.mjs
node examples/bench/k8s-bmc/run.mjs --depths 8,15,20,25 --timeout 180 --nat-cap 8
```

Writes [results.json](results.json) and [results.md](results.md) here.

## What "PASS" means

`Always(Invariant)` at depth N is bounded model checking. Z3 returning
`unsat` means there is no counterexample of length <= N under the SpeckDL
transition model. It is not an unbounded proof.

## Completeness signals

The script BFS-explores each machine with Nat values capped (`--nat-cap`,
default 8):

- **Diameter**: longest shortest path among reachable capped states.
- **Control diameter**: same after dropping unbounded counters (generation,
  resourceVersion, backoff, restarts, and friends), saturating them at the
  cap. Useful when the control state is finite even if counters are not.
- **Milestones**: shortest path to a deep lifecycle event (finalizer cleanup,
  foreground GC finish, graceful SIGKILL, WorkOrder finalizer delete).

If an invariant names an unbounded counter, no finite BMC depth is complete
for that Always check. Depth then only buys confidence and coverage of the
control skeleton.

## Artifacts

| File | Role |
|------|------|
| `run.mjs` | Benchmark driver |
| `results.json` | Raw per-verify timings, reachability, recommendations |
| `results.md` | Tables and recommended depth per verify |

Do not change committed `depth` values in the `.speckdl` files until the
owner picks a depth from these results.
