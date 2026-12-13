# Find skills: popularity is not permission

Even a popular search result cannot be recommended before its source is
reviewed. A recommendation still cannot trigger an install without the user's
approval.

The [upstream find-skills guide](https://github.com/vercel-labs/skills/blob/d6a9216cb6f70efaec9906aa923dd4a3d4b1f5a3/skills/find-skills/SKILL.md)
asks for discovery and quality checks, then offers installation. This local
policy narrows one run to one React performance request, one current project
and one candidate: [vercel-react-best-practices](https://github.com/vercel-labs/agent-skills/blob/18e8440f8e9eebe072fe1617bf19af957e942a97/skills/react-best-practices/SKILL.md). Unlike the
guide's global example, there is no global install tool or scope argument.

1. `discover_skill` checks the leaderboard, then searches if needed.
2. `review_source` checks publisher and repository reputation. `review_popularity`
   checks installs and stars. Either can go first; both must succeed.
3. `recommend_skill` shows the fit, evidence, link and project-only plan.
   While waiting for the user's `review`, only `inspect_candidate` can run.
4. Rejection or a recorded 24-hour timeout blocks installation. If the user
   asks to reconsider, discovery clears both checks. A fresh recommendation
   needs fresh approval. One successful `install_project_skill` ends the run.

## Replay from the repository root

```sh
(cd compiler && npm ci && npm run build)
node examples/skills/replay.mjs find-skills pi
```

Watch for `recommend_skill` denied after a failed source check, then again
when the retry lacks a popularity check. The last denial blocks a second
install. See the [replay guide](../README.md) for harness details.

Replay simulates tool results and development signals. It does not search,
download or install anything. Speckl gates calls on stage and reported success.
Trusted wrappers must keep the same candidate and project throughout, perform
each check honestly, show the evidence and limit writes to that project.
The policy cannot verify the evidence or installed contents. Approval covers
the stage, not a package digest; the demo does not authenticate a real user.

A `review` signal does not approve when the reviewer claim is missing,
empty, only spaces, or not a string. The spec writes `reviewer: String nonblank`,
so this example's generated `signal.mjs` rejects those. The stage stays
`AwaitingUser`. An outcome outside `approve` and `reject` does not approve.
A failed review post does not advance the stage. `install_project_skill` also
requires both review flags, so a stage value of Approved with either flag
false is still denied. Rejection does not itself clear the flags.
`discover_skill` does, and it is the only way back toward a recommendation.
The dev CLI verifier is not a signed approval.
`compiler/src/__tests__/skill-consent-fail-closed.test.ts` covers these refusals,
including a spaces-only CLI claim and a plug-in that returns a numeric reviewer.

## What the hook refuses

`recommend_skill` returns this guard failure in the [replay](trace.json):

```text
Guard failed: stage == ReadyToRecommend && sourceReviewed && popularityReviewed (stage is PopularityReviewed).
```

See the [SpeckDL policy](Policy.speckdl) for the guard, recovery prompts and
all 13 harness mappings.
