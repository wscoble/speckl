# From one spec to two reviewed tickets

Even after approval, you cannot publish "Share a saved filter" if publishing
"Save a filter" failed. The second ticket needs the first ticket's ID.

This example adapts [to-spec](https://github.com/mattpocock/skills/blob/7dd7987c1ed67ba8703b93955830fc755546ec21/skills/engineering/to-spec/SKILL.md)
(context and test decisions into a spec) and [to-tickets](https://github.com/mattpocock/skills/blob/7dd7987c1ed67ba8703b93955830fc755546ec21/skills/engineering/to-tickets/SKILL.md)
(review vertical slices, then publish blockers first). The fixed pair and
24-hour review timeout are local policy choices.

One run covers one project, one new parent spec and exactly two tickets.
Start with an agreed way to test the feature. A trusted wrapper drafts and
publishes the spec once. It then drafts the pair and presents their scope and
dependency for review. While waiting, `inspect_slices` stays available.
Rejection or timeout requires revising the slices and requesting fresh review,
not rewriting the parent. Ask for feedback after timeout. Stop if the
requested change would alter the fixed dependency. No tool edits or closes the parent.

From the repository root (see the [replay guide](../README.md)):

```sh
(cd compiler && npm ci && npm run build)
node examples/skills/replay.mjs tickets pi
```

The [trace](trace.json) shows a rejected plan, rework, approval, a failed
blocker and a denied dependent. A successful retry unlocks the dependent once.
The recovery prompt is advice. Replay uses development signals and simulated
results, not a tracker. Speckl gates calls on stage and reported success; it
cannot authenticate the reviewer or check ticket contents. Trusted wrappers
must preserve the reviewed drafts, keep the parent read-only after creation,
reconcile retries and link the dependent to the actual blocker ID.

## What the hook refuses

`publish_dependent` returns this guard failure in the [replay](trace.json):

```text
Guard failed: stage == BlockerPublished && blockerFromApproval (stage is Approved).
```

See the [SpeckDL policy](Policy.speckdl) for the guard, recovery prompts and
all 13 harness mappings.
