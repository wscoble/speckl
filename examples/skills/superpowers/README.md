# Superpowers: verify a regression fix

A crashed test runner cannot unlock a code edit. Only `verify_red` reporting
that the intended assertion failed can do that.

The pinned Superpowers skills [test-driven-development](https://github.com/obra/superpowers/blob/522986dabe61efd8bee711a6ffe30df679cf6195/skills/test-driven-development/SKILL.md)
and [verification-before-completion](https://github.com/obra/superpowers/blob/522986dabe61efd8bee711a6ffe30df679cf6195/skills/verification-before-completion/SKILL.md)
call for testing before implementation and checking fresh evidence before
reporting success. This local policy models one regression in one isolated
checkout per run: setting a cart item's quantity to zero should remove it.

## What the wrappers must do

1. `inspect_failure` reads the report or test output without making changes.
   `write_regression` writes only the test. Revising it cancels any prior red.
2. `verify_red` runs that test. It reports success if the assertion expected
   an empty cart but found the item still present. A pass, a different failure
   or a runner error must return `ok: false`, leaving `TestWritten` unchanged.
3. `edit_implementation` makes minimal corrective changes to production code.
   The separate `refactor` tool requires `SuiteGreen`. Both clear prior
   results. `run_regression` must pass again before `run_full_suite` can run.
4. `run_full_suite` runs the project's unfiltered test command and checks the
   complete output and exit status. Report failures by name instead of claiming
   success. Only a clean pass unlocks `claim_done`, which cites the command and
   results for this fix. `Done` closes the run.

## Replay from the repository root

```sh
(cd compiler && npm ci && npm run build)
node examples/skills/replay.mjs superpowers pi
```

Watch the denied edit after a failed red check and the denied completion
claims after a refactor and a failed suite. The [replay guide](../README.md)
explains the simulated tool reports. No cart or test commands run.

Speckl gates mapped calls by order and reported success. It cannot authenticate
wrappers, inspect assertions, detect outside edits or block claims in chat.
Freshness means since the last recorded edit, not a time limit. Trust wrappers
to leave no changes on failure and start a new run if the checkout changes
outside them. Recovery prompts are advice, not guards.

## What the hook refuses

`edit_implementation` returns this guard failure in the [replay](trace.json):

```text
Guard failed: stage >= 2 && stage <= 4 (stage is TestWritten).
```

See the [SpeckDL policy](Policy.speckdl) for the guard, recovery prompts and
all 13 harness mappings.
