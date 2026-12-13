# HyperFrames render gate

**Zero sampled frames do not count as a passing check.** In this replay,
`check_frames` reports failure, so `review_snapshots` is denied at `Linted`.
The recovery prompt points back to sampling. It is advice, not the guard.

The pinned [HyperFrames](https://github.com/heygen-com/hyperframes/blob/ea9bfac12909dfa1c1c4bc55affb89ac1d312fa9/skills/hyperframes/SKILL.md)
and [CLI](https://github.com/heygen-com/hyperframes/blob/ea9bfac12909dfa1c1c4bc55affb89ac1d312fa9/skills/hyperframes-cli/SKILL.md)
skills describe checking the composition, inspecting snapshots and sharing a
preview. They allow direct delivery on request. This local policy always
requires preview approval. Rejection or a 24-hour timeout calls for an edit.
Every successful edit, even after approval, clears the evidence and starts
again at lint. One successful render closes the run.

## Replay from the repository root

```sh
(cd compiler && npm ci && npm run build)
node examples/skills/replay.mjs hyperframes pi
```

See the [replay guide](../README.md). The trace simulates tool results and
review signals. It does not start HyperFrames, serve a preview or render video.

Use one state file for one composition and its assets. Each mapped step assumes
a trusted wrapper. `check_frames` requires no errors and positive sample counts
for both layout and contrast. `review_snapshots` must confirm visual review of
each scene midpoint. `share_preview` must check HTTP 200 and deliver the link.
Route all edits through `edit_composition`; failed edits must leave inputs
unchanged. Restart if files change outside the gate. Speckl checks order and reported success,
not pixels, artifact identity or the authenticity of replay approvals.

## What the hook refuses

`review_snapshots` returns this guard failure in the [replay](trace.json):

```text
Guard failed: stage == FramesChecked && framesSampled (stage is Linted).
```

See the [SpeckDL policy](Policy.speckdl) for the guard, recovery prompts and
all 13 harness mappings.
