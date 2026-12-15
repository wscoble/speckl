# Agent Browser: stale gallery refs

Opening the Coast album invalidates the gallery refs. Even if the album title
is visible, `select_photo` stays blocked until `snapshot_view` succeeds again.

The pinned [agent-browser skill](https://github.com/vercel-labs/agent-browser/blob/8e9f220d597179f9176e1b0c99f569fd2ef40f8e/skills/agent-browser/SKILL.md)
points to the [core workflow](https://github.com/vercel-labs/agent-browser/blob/8e9f220d597179f9176e1b0c99f569fd2ef40f8e/skill-data/core/SKILL.md).
The guide distinguishes navigation to a new document from updates where
refs can survive. This local policy treats opening an album and resetting the
gallery as new documents. It adds a separate check of the selected photo.

## Replay one gallery task

From the repository root, run the Pi trace (see the [replay guide](../README.md)):

```sh
(cd compiler && npm ci && npm run build)
node examples/skills/replay.mjs agent-browser pi
```

Watch for `AlbumNeedsSnapshot` after both a title inspection and a failed
snapshot. Retry the snapshot once Dunes is available. Selecting it reaches
`PhotoSelected`, not `Confirmed`. In the trace, a failed preview check leads
to `reset_gallery`, so both views need new snapshots before the next check.
A successful check ends the run and a repeat is denied.

The replay simulates wrapper reports only. It runs no browser and manages no
sessions. Start in the gallery in one isolated browser session and tab per run.
On a failed open, reset and take a new snapshot. Each wrapper must capture refs
only when the expected target is present, resolve selections from the current
snapshot, and report confirmation only for a Coast / Dunes preview. Speckl
gates the order of reported successes; it cannot inspect refs, detect outside
view changes, or authenticate the wrapper's report.

## What the hook refuses

`select_photo` returns this guard failure in the [replay](trace.json):

```text
Guard failed: stage == AlbumReady && refsFresh (stage is AlbumNeedsSnapshot).
```

See the [SpeckDL policy](Policy.speckdl) for the guard, recovery prompts and
all 13 harness mappings.
