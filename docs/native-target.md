# Native compile target

`speckl <file> -t native` writes C tables, a C core, a shared ABI header, and a container recipe. `speckl native build` compiles checked, release, and static musl binaries, then checks the binaries against an independent interpreter.

## Commands

```bash
speckl ../examples/ReviewGate.speckdl -t native -o out
speckl native build ../examples/ReviewGate.speckdl -o out-native
speckl native dst ../examples/PodcastPublishing.speckdl --seed0 1 --runs 200 --steps 40
speckl native determinism ../examples/ReviewGate.speckdl
```

Native is opt-in. `-t all` does not emit it.

## Architecture

- X-macro tables hold action names, arities, interned strings, and invariants, with `_Static_assert` on table shape.
- The core is C compiled to LLVM IR (`clang -S -emit-llvm`) and linked with LTO for the release binary.
- `speckl_abi.h` is the shared layout for tables, core, and runtime.
- Capacities are declared in the header: `SPECKL_NAT_CAP` 128, `SPECKL_ASSOC_CAP` 64, `SPECKL_LIST_CAP` 64, `SPECKL_STR_CAP` 256. A Nat index outside the capacity, or a full associative store, traps with status 4 and restores the previous state.

## Conformance

The build replays a seeded trace against the checked, release, and static binaries and compares status, return value, invariant bit, and canonical state with an independent TypeScript interpreter of the native model. Specs whose reachable state space closes under a bounded argument set are checked exhaustively. Specs that do not close run DST on the release binary.

Mutation flips the first action guard, return, or assignment in the core and requires the conformance gate to fail.

Invariant violations are reported. They do not disable the gate. The native build still requires the binary to match the model.

DST refuses a spec with zero invariants and exits nonzero. DST also refuses more than 32 invariants or more than 64 actions. A DST run that finds a violation also exits nonzero. Capacity overflow traps: a Nat index outside `SPECKL_NAT_CAP`, a full associative store, an oversized list, or a string argument outside the intern table restores the previous state and returns status 4. Init overflow aborts. An action with more than `SPECKL_MAX_PARAMS` parameters fails at compile time. A missing `musl-gcc` fails a static build. A conformance mismatch, an uncaught mutation, or a non-deterministic rebuild fails the native build.

## Init

Init comes from the IR. A missing `init` assignment fails with `state variable "…" has no init assignment`. The native target does not invent defaults. Init-block `let` bindings that are not state variables are substituted into later init assignments.

## Runtime

The generated app reads `PORT` and `--port` (flags override env), exits 78 on config errors, writes JSON logs, and stops on SIGTERM. The container recipe builds a static musl binary and copies it into `scratch`.

## Examples

ToggleSwitch, SQLiteWAL, SQLitePager, AccountLedger, TwoPhaseCommit, ReviewGate, HeaderAuthGate, AgentPolicy, DeployGate, ClaudeCodePolicy, PodcastPublishing, PanelSpec, and WeatherGate compile natively. The native build checks conformance and mutation for those specs.

## Gaps

RetryHandler is not a state machine. TEF uses nested record constructors the expression parser does not accept. KafkaKRaft list parameters and primed invariants remain unsupported. Paxos, KafkaKRaft, Raft, TigerBeetleLedger, and OAuth2AuthorizationCode are not in the native CI matrix. Spatial specs are out of scope beyond PanelSpec, which compiles.
