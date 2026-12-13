# From a skill to a tool boundary

A skill can ask an agent to check a package before recommending it. What if
it skips the check? In [find-skills](find-skills/Policy.speckdl), the compiled
pre hook denies the recommendation. The agent gets a reason and a next step.
A failed check leaves the stage unchanged. A successful retry earns credit.
Even then, installation needs approval.

## Try it without an agent account

From the repository root with Node 20 or later:

```sh
(cd compiler && npm ci && npm run build)
node examples/skills/replay.mjs find-skills pi
node examples/skills/replay.mjs find-skills codex
# Replace the last argument with all for the complete harness matrix.
```

Use another folder name here in place of `find-skills` to replay its policy.
Each folder contains a pinned source and scope in `README.md`, the entire
policy in `Policy.speckdl` and expected calls and stages in `trace.json`.
These are original translations of selected workflows, not upstream releases.

## What the agent sees

An excerpt from the Pi adapter, with the surrounding tool label omitted:

```text
Guard failed: stage == ReadyToRecommend && sourceReviewed && popularityReviewed (stage is PopularityReviewed).
Next: do not retry this call in stage PopularityReviewed. The spec does not allow it here. Use a tool this stage permits, or wait until an allowed step or a human sign-off moves the stage. Do not edit the state file to skip ahead.
```

The compiled tool description supplies more specific advice: "Popularity alone
is not enough. Review the publisher and repository before making a
recommendation." Prompts guide recovery. Only guards, mappings and signal
rules enforce it. The replay labels compiled descriptions `ADVICE`, prints
adapter denials and summarizes signed decision records separately.

| Harness argument | Example input | Where a pre denial appears |
| --- | --- | --- |
| `claude-code` | `Bash` | Exit 2, stderr |
| `cursor` | `Shell` | `permission: deny`, agent and user messages |
| `codex` | MCP | Exit 2, stderr |
| `gemini` | `run_shell_command` | Exit 2, stderr |
| `copilot` | `bash` | Exit 2 and `permissionDecisionReason` |
| `goose` | `shell` | Exit 2 and a block reason |
| `hermes` | `terminal` | Exit 2 and a block reason |
| `pi` | `bash` | Plugin returns a block reason |
| `opencode` | `bash` | Plugin throws before execution |
| `openclaw` | `exec` | Plugin returns `blockReason` |
| `cline` | `run_commands` | `cancel: true` and `errorMessage` |
| `kiro` | `execute_bash` | Exit 2, stderr |
| `windsurf` | MCP | Exit 2, stderr |

## Inspect the generated files

```sh
node compiler/dist/index.js examples/skills/find-skills/Policy.speckdl -t agent -o out/skills
# Optional, with Z3 installed: check the state invariant to its declared depth.
node compiler/dist/index.js verify examples/skills/find-skills/Policy.speckdl
```

Under `out/skills/agent/`, compare `AGENTS.md` and `tools.json` with
`hook.mjs`, `adapter.mjs` and `harness/<name>/`. The mappings use exact
`skill-step <folder> <tool>` commands. Codex and Windsurf use
`mcp__skill_demo__<tool>` instead because their shell posts lack exit status.
These are **example interfaces**, not programs or servers provided by the
compiler. Unmapped calls fail closed. Do not install these narrow policies as
blanket hooks on a working project.

## How to read a trace

- `ok` and `deny` use the generated adapter with [fixture events](../../compiler/src/__tests__/fixtures/harness/README.md).
  A pre allow authorizes an attempt, not success. Only a successful post
  commits the action. A denied pre never gets a post.
- `fail` uses the portable `hook.mjs` pre and `ok: false` post directly:
  not every host emits a failure event. The replay checks that state did not
  advance. For `act` tools a `prime` completion records the result and links
  back to the pre trace ID. A KPI tag names the operation; check `ok` before
  counting a success. `observe` tools do not emit these completions.
- `signal` uses the development-only CLI verifier. In a `near` wait only
  permitted observations can proceed. A timeout must be applied by a caller;
  there is no background timer. Production needs a protected state key and
  a trusted [verifier](../../docs/agent-signals.md), not `--dev`.

The replay verifies each decision chain and removes its temporary state.
It does not run third-party tools, install hooks, or launch the agents.
The [harness adapter](../../docs/harness-adapters.md) must receive every call.
Real wrappers must enforce their scope, report outcomes faithfully and roll
back partial edits or invalidate the run. Neither a replay nor a bounded
invariant check proves anything about unreported actions or external results.
