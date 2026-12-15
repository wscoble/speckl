# React review on one snapshot

An edit after the last check blocks the report. Even a one-line change can move a `file:line` finding, so the review starts over.

[React Best Practices](https://github.com/vercel-labs/agent-skills/blob/18e8440f8e9eebe072fe1617bf19af957e942a97/skills/react-best-practices/SKILL.md) prioritizes request waterfalls and bundle size. [Web Design Guidelines](https://github.com/vercel-labs/agent-skills/blob/18e8440f8e9eebe072fe1617bf19af957e942a97/skills/web-design-guidelines/SKILL.md) calls for a review against bundled rules and concise source locations. Combining those checks, resetting on edit and allowing one report are local policy choices.

## One run

Use a fresh state for one fixed set of files, for example `app/page.tsx` and `app/Chart.tsx`. The demo assumes trusted wrappers for each step:

1. `snapshot_files` captures those files. `assess_waterfalls` and `assess_bundle` can analyze that snapshot in parallel. Record their results in either order, one hook call at a time.
2. `load_guidelines` reads the [bundled rules](https://github.com/vercel-labs/agent-skills/blob/18e8440f8e9eebe072fe1617bf19af957e942a97/skills/web-design-guidelines/references/command.md) offline and checks SHA-256 `d246b026f4f29b5823a9cc857f9edf3d2507002e055e32040cadeaf3b38e0234`. Only then can `assess_design` apply all rules to the same files.
3. `check_findings` repairs missing references and validates locations from all three reviews against the snapshot, for example `app/page.tsx:18 - Independent requests run in sequence`. `report_review` delivers the checked results once.

A failed step earns no credit. Use `inspect_review` to see what is missing and retry that step. Route every edit through `edit_files`, then take a new snapshot. Failed edits must roll back completely. Speckl gates reported success; it cannot detect outside edits, verify file identity, authenticate results or check the digest and findings itself. The replay simulates wrapper outcomes without running the skills.

## Replay from the repository root

```sh
(cd compiler && npm ci && npm run build)
node examples/skills/replay.mjs vercel-react pi
```

The [replay guide](../README.md) explains the harness setup. The trace shows a failed guideline load, a report blocked after an edit and a successful second review with the React checks reversed.

## What the hook refuses

`report_review` returns this guard failure in the [replay](trace.json):

```text
Guard failed: stage == FindingsReady && locationsChecked (stage is NeedSnapshot).
```

See the [SpeckDL policy](Policy.speckdl) for the guard, recovery prompts and
all 13 harness mappings.
