# Native compile target

`speckl <file> -t native` writes C tables, a C core, a shared ABI header, and a container recipe. `speckl native build` compiles checked, release, and static musl binaries, then checks the binaries against an independent interpreter.

## Commands

```bash
speckl ../examples/ReviewGate.speckdl -t native -o out
speckl native build ../examples/ReviewGate.speckdl -o out-native
speckl native dst ../examples/PodcastPublishing.speckdl --seed0 1 --runs 200 --steps 40
speckl native determinism ../examples/ReviewGate.speckdl
speckl openapi ../examples/ToggleSwitch.speckdl
speckl native http-conform ../examples/ToggleSwitch.speckdl
speckl native http-sim ../examples/AccountLedger.speckdl --seed 1 --runs 40 --steps 20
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

## HTTP binding (Phase 1)

Behavior specs stay transport-agnostic. REST routes live in a sibling file named `<Speck>.http.bind`. SpeckDL `interface` remains a type construct (enum or record), so the binding is not an `interface http` block. Later phases can add sibling `.proto.bind`, `.tcp.bind`, and `.grpc.bind` files with the same loader shape.

```
bind http ToggleSwitch {
  speck ToggleSwitch
  refuse 409
  state GET /state
  query isOn GET /isOn
  action TurnOn POST /toggle/on
  action TurnOff POST /toggle/off
}
```

`refuse` is the HTTP status for a failed precondition. The default is 409. 422 is accepted.

`speckl openapi <spec>` writes an OpenAPI 3.1 document from that binding. Tests validate the document with `@apidevtools/swagger-parser`.

The native runtime is split in two. The C layer owns sockets, an epoll loop, timeouts, connection backpressure, HTTP/1.1 parsing with vendored picohttpparser (MIT), and JSON encode/decode. The generated core stays a pure step: route dispatch is a switch over action IDs, precondition guards return status codes, and invariants are checked after each accepted step. The bridge is `speckl_bridge_step(state, action, args, nargs, ret, invariant)`. One writer owns each state instance. Connection reads can overlap in the event loop; steps run one at a time.

`--listen` serves the binding. `HTTP_TIMEOUT_MS` (default 5000) closes idle connections. A full connection table returns 503. `--sim --seed N` runs the same binary against a deterministic simulated network that can drop, duplicate, delay, reorder, and retry requests. An invariant violation prints the seed and trace and exits nonzero. Specs whose HTTP state space closes are checked exhaustively by `speckl native http-conform`, which starts the real clang binary and the static musl binary on a socket and replays explorer paths. Specs that do not close run the directed walk plus sim DST. A missing binding, a missing clang, a missing musl-gcc, or a response mismatch exits nonzero.

TLS is out of scope. Terminate TLS at a proxy.

## Runtime

The generated app reads `PORT`, `--port`, and `HTTP_TIMEOUT_MS` (flags override env), exits 78 on config errors, writes JSON logs, and stops on SIGTERM. The container recipe builds a static musl HTTP binary and copies it into `scratch`.

## Examples

ToggleSwitch, SQLiteWAL, SQLitePager, AccountLedger, TwoPhaseCommit, ReviewGate, HeaderAuthGate, AgentPolicy, DeployGate, ClaudeCodePolicy, PodcastPublishing, PanelSpec, and WeatherGate compile natively. The native build checks conformance and mutation for those specs.

ToggleSwitch, AccountLedger, and TwoPhaseCommit have HTTP bindings. CI runs sim DST with network faults and socket conformance replay for those three specs.

## Gaps

RetryHandler is not a state machine. TEF uses nested record constructors the expression parser does not accept. KafkaKRaft list parameters and primed invariants remain unsupported. Paxos, KafkaKRaft, Raft, TigerBeetleLedger, and OAuth2AuthorizationCode are not in the native CI matrix. Spatial specs are out of scope beyond PanelSpec, which compiles.
