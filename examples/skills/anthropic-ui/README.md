# Ferry board handoff

Even a last-minute spacing change invalidates the filter test. After a rebuild,
the agent must inspect the rendered board and exercise the route filter again
before handoff.

Anthropic's [frontend-design](https://github.com/anthropics/skills/blob/c82f95bc9d46711013adb11f692bcd915f559ce0/skills/frontend-design/SKILL.md)
asks for a plan critiqued against the brief. Its [webapp-testing](https://github.com/anthropics/skills/blob/c82f95bc9d46711013adb11f692bcd915f559ce0/skills/webapp-testing/SKILL.md)
describes finding controls on a settled dynamic page before interacting.
The ferry example, mandatory gates and reset rule are local policy.

Use one run for one mobile departure board, one commuter brief and one fixed
timetable. Each tool assumes a trusted wrapper working on that same scope:

1. `plan_board` sketches type, color and layout for finding the next ferry.
   `critique_plan` records a specific tradeoff and revision: for example,
   replace tall cards that hide the next sailing with aligned time rows.
2. `build_board` builds or revises the board under that plan. All edits must
   go through this wrapper; a failed build must leave the prior board intact.
3. `inspect_rendered_dom` waits for network idle, saves a phone screenshot and
   records locators. `exercise_route_filter` uses them to select Harbor and
   compares the visible departures with the fixture in time order.
4. `hand_off_board` packages the current build and evidence once.
   `inspect_evidence` only reads existing notes before handoff.

From the repository root, follow the [replay guide](../README.md):

```sh
(cd compiler && npm ci && npm run build)
node examples/skills/replay.mjs anthropic-ui pi
```

In the trace, a failed inspection leaves `BoardBuilt`. The filter call is
denied; retry inspection, not the filter. The recovery prompt is advisory.
Replay simulates tool results without running a browser. Speckl gates the
order of reported successes, not the authenticity of results, the content of
the critique or the quality of the design. It cannot detect outside edits.

## What the hook refuses

`exercise_route_filter` returns this guard failure in the [replay](trace.json):

```text
Guard failed: stage == DomInspected && domInspected (stage is BoardBuilt).
```

See the [SpeckDL policy](Policy.speckdl) for the guard, recovery prompts and
all 13 harness mappings.
