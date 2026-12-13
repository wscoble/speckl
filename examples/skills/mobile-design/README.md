# Mobile screen handoff

A late version pin invalidates a reviewed screen. Before showing the user a
preview, the agent must load the pinned HTML, rebuild and compare again.

The [design-mobile-apps skill](https://github.com/designed-by-ai/skills/blob/f47b51b1bccec1eb6394709edd0230db0c32863f/skills/design-mobile-apps/SKILL.md)
and [implementation guide](https://github.com/designed-by-ai/skills/blob/f47b51b1bccec1eb6394709edd0230db0c32863f/skills/design-mobile-apps/implementing.md)
distinguish the HTML used to build a screen, the full-height shot used to
check it and the viewport-height shot shown to the user. This local policy
orders those steps for **one native screen, one component, one handoff**.
Any revision clears the comparison. Showing the user shot ends the run.

## Replay from the repository root

```sh
(cd compiler && npm ci && npm run build)
node examples/skills/replay.mjs mobile-design pi
```

Watch for `PinPending` refusing the active version and `VersionSelected`
refusing implementation after a failed HTML load. Load the HTML successfully
to continue. After a revision, repeat `check_review_shot` before delivery.
See the [replay guide](../README.md) for the harness feedback.

## Trust boundary

The replay simulates tool results without contacting Sleek or using credentials.
Each step assumes a trusted wrapper scoped to the same component. It must:

- Apply revisions atomically. Roll back on failure. Record every new pin,
  including a replacement, before proceeding.
- Match the supplied pin string ID exactly. Stop on a missing pin or empty version list. Only without a pin, match the active
  number or use the highest numeric version if there is no active match.
- Read the selected entry's HTML and use its version ID for both renders.
  Compare only this component at full height, then present a separate phone
  viewport shot. Report a failed comparison as failure.

Speckl gates the order of reported successes. It cannot verify the request,
version IDs, HTML, pixels or wrapper behavior. Historical theme reproduction
and platform acceptance checks are outside this example.

## What the hook refuses

`show_user_shot` returns this guard failure in the [replay](trace.json):

```text
Guard failed: stage == Reviewed && reviewPassed (stage is PinPending).
```

See the [SpeckDL policy](Policy.speckdl) for the guard, recovery prompts and
all 13 harness mappings.
