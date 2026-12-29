# Kubernetes BMC depth benchmark

Generated: 2026-12-29T22:25:49.040Z

Solver: Z3 version 4.8.12 - 64 bit

Depths: 8, 15, 20, 25. Z3 per-obligation timeout: 180s. Nat cap for BFS: 8.

Committed depths after review: Controller and Pod at `depth 15` (control diameters 9 and 12); the other four specs at `depth 8`. This run rewrites depths only in temp copies for timing.

## Method

- Per-verify: rewrite all verify depths, compile AST Z3 once per (spec, depth), split each (push)/(pop) obligation with the shared preamble, time z3 -T on that query alone.
- Explicit BFS over SpeckDL actions with Nat capped at 8. Transitions that would assign Nat > cap are refused. Diameter is max shortest-path distance among reachable capped states. When unbounded counters exist, a control projection drops those vars (saturating them at the cap) and reports controlDiameter.
- For finite-control machines (Finalizers, GarbageCollection), BMC depth >= diameter covers every reachable state under the model. For machines with unbounded counters, no finite depth is complete for Always over those counters; controlDiameter is a lower bound for exploring control structure only.

Always(Invariant) at depth N is a bounded check: unsat means no counterexample of length <= N, not an unbounded proof.

## Reachability

| Spec | States (cap) | Diameter | Control diameter | Deepest milestone | Unbounded counters |
|------|-------------:|---------:|-----------------:|------------------:|--------------------|
| K8sApiObjectLifecycle | 265 | 13 | 4 | 6 | generation, resourceVersion, clientResourceVersion, observedGeneration, specValue, statusValue, specWrites |
| K8sControllerReconcile | 1866 | 20 | 9 | 5 | cacheGeneration, cacheSpec, cacheStatus, observedGeneration, requeueAfter, failures, backoff |
| K8sFinalizers | 7 | 4 | n/a (finite) | 7 | (none) |
| K8sGarbageCollection | 10 | 4 | n/a (finite) | 4 | (none) |
| K8sPodLifecycle | 2048 | 34 | 12 | 8 | restarts |
| K8sWorkOrderOperator | 421 | 12 | 6 | 8 | generation, resourceVersion, observedGeneration, specTask |

### K8sApiObjectLifecycle milestones

| Milestone | Min steps | Path |
|-----------|----------:|------|
| PersistCreate | 4 | `SubmitCreate -> MutatingAdmitDefault -> ValidatingAdmit -> PersistCreate` |
| SpecThenStatus | 6 | `SubmitCreate -> MutatingAdmitDefault -> ValidatingAdmit -> PersistCreate -> UpdateSpecFresh -> WriteStatus` |
| StaleConflict | 6 | `SubmitCreate -> MutatingAdmitDefault -> ValidatingAdmit -> PersistCreate -> WriteStatus -> UpdateSpecStale` |

State growth by depth (capped BFS):

| Depth | New states | Cumulative |
|------:|-----------:|-----------:|
| 0 | 1 | 1 |
| 1 | 1 | 2 |
| 2 | 1 | 3 |
| 3 | 2 | 5 |
| 4 | 1 | 6 |
| 5 | 2 | 8 |
| 6 | 5 | 13 |
| 7 | 10 | 23 |
| 8 | 18 | 41 |
| 9 | 29 | 70 |
| 10 | 43 | 113 |
| 11 | 60 | 173 |
| 12 | 71 | 244 |
| 13 | 21 | 265 |

### K8sControllerReconcile milestones

| Milestone | Min steps | Path |
|-----------|----------:|------|
| RequeueAfter | 4 | `BecomeLeader -> WatchEvent -> StartReconcile -> ReconcileRequeueAfter` |
| ErrorBackoff | 4 | `BecomeLeader -> WatchEvent -> StartReconcile -> ReconcileError` |
| LeaderSuccess | 5 | `BecomeLeader -> WatchEvent -> StartReconcile -> ExternalBecomesReady -> ReconcileSuccess` |

State growth by depth (capped BFS):

| Depth | New states | Cumulative |
|------:|-----------:|-----------:|
| 0 | 1 | 1 |
| 1 | 3 | 4 |
| 2 | 3 | 7 |
| 3 | 4 | 11 |
| 4 | 14 | 25 |
| 5 | 29 | 54 |
| 6 | 55 | 109 |
| 7 | 77 | 186 |
| 8 | 104 | 290 |
| 9 | 134 | 424 |
| 10 | 176 | 600 |
| 11 | 198 | 798 |
| 12 | 212 | 1010 |
| 14 | 199 | 1410 |
| 16 | 129 | 1698 |
| 18 | 59 | 1845 |
| 20 | 3 | 1866 |

### K8sFinalizers milestones

| Milestone | Min steps | Path |
|-----------|----------:|------|
| ExternalCreated | 3 | `Create -> AddFinalizer -> CreateExternal` |
| FullCleanup | 5 | `Create -> AddFinalizer -> DeleteWithFinalizer -> RemoveFinalizer -> RemoveFromStorage` |
| FinalizerCycle | 7 | `Create -> AddFinalizer -> CreateExternal -> DeleteWithFinalizer -> CleanupExternal -> RemoveFinalizer -> RemoveFromStorage` |

State growth by depth (capped BFS):

| Depth | New states | Cumulative |
|------:|-----------:|-----------:|
| 0 | 1 | 1 |
| 1 | 1 | 2 |
| 2 | 1 | 3 |
| 3 | 2 | 5 |
| 4 | 2 | 7 |

### K8sGarbageCollection milestones

| Milestone | Min steps | Path |
|-----------|----------:|------|
| OrphanDone | 2 | `ChooseOrphan -> DeleteOwnerOrphan` |
| BackgroundDone | 3 | `ChooseBackground -> DeleteOwnerBackground -> GcDependentBackground` |
| ForegroundDone | 4 | `ChooseForeground -> DeleteOwnerForeground -> DeleteDependentForeground -> FinishForeground` |

State growth by depth (capped BFS):

| Depth | New states | Cumulative |
|------:|-----------:|-----------:|
| 0 | 1 | 1 |
| 1 | 3 | 4 |
| 2 | 3 | 7 |
| 3 | 2 | 9 |
| 4 | 1 | 10 |

### K8sPodLifecycle milestones

| Milestone | Min steps | Path |
|-----------|----------:|------|
| ReadyRunning | 5 | `CreatePod -> SetRestartAlways -> ScheduleAndStart -> StartupProbeSuccess -> ReadinessProbeSuccess` |
| Restarted | 5 | `CreatePod -> SetRestartAlways -> ScheduleAndStart -> StartupProbeFailure -> RestartAlways` |
| TerminalFailed | 5 | `CreatePod -> SetRestartAlways -> ScheduleAndStart -> NodeLost -> NodeLostFailed` |
| TerminalSucceeded | 5 | `CreatePod -> SetRestartOnFailure -> ScheduleAndStart -> ContainerExitSuccess -> MarkSucceeded` |
| GracefulSigkill | 8 | `CreatePod -> SetRestartAlways -> ScheduleAndStart -> BeginTerminate -> RunPreStop -> SendSigterm -> GracePeriodExpires -> SendSigkill` |

State growth by depth (capped BFS):

| Depth | New states | Cumulative |
|------:|-----------:|-----------:|
| 0 | 1 | 1 |
| 1 | 1 | 2 |
| 2 | 3 | 5 |
| 3 | 3 | 8 |
| 4 | 15 | 23 |
| 5 | 41 | 64 |
| 6 | 56 | 120 |
| 7 | 69 | 189 |
| 8 | 87 | 276 |
| 9 | 92 | 368 |
| 10 | 78 | 446 |
| 11 | 74 | 520 |
| 12 | 77 | 597 |
| 14 | 74 | 743 |
| 16 | 72 | 892 |
| 18 | 77 | 1043 |
| 20 | 74 | 1189 |
| 22 | 72 | 1338 |
| 24 | 77 | 1489 |
| 26 | 74 | 1635 |
| 28 | 72 | 1784 |
| 30 | 68 | 1923 |
| 32 | 35 | 2009 |
| 34 | 12 | 2048 |

### K8sWorkOrderOperator milestones

| Milestone | Min steps | Path |
|-----------|----------:|------|
| DeleteWithoutFinalizer | 2 | `AdmitAndPersist -> DeleteWithoutFinalizer` |
| ReadyLive | 5 | `BecomeLeader -> AdmitAndPersist -> AddFinalizer -> CreateWorker -> WriteReadyStatus` |
| FinalizerDelete | 8 | `BecomeLeader -> AdmitAndPersist -> AddFinalizer -> CreateWorker -> RequestDelete -> CleanupWorker -> RemoveFinalizer -> RemoveFromStorage` |

State growth by depth (capped BFS):

| Depth | New states | Cumulative |
|------:|-----------:|-----------:|
| 0 | 1 | 1 |
| 1 | 2 | 3 |
| 2 | 3 | 6 |
| 3 | 6 | 12 |
| 4 | 9 | 21 |
| 5 | 14 | 35 |
| 6 | 21 | 56 |
| 7 | 30 | 86 |
| 8 | 46 | 132 |
| 9 | 70 | 202 |
| 10 | 99 | 301 |
| 11 | 85 | 386 |
| 12 | 35 | 421 |

## Verify x depth

Status is PASS when Z3 returns the expected unsat (no counterexample within depth).

### K8sApiObjectLifecycle

| Verify | d=8 | d=15 | d=20 | d=25 | Recommended |
|--------|------|------|------|------|-------------|
| StageInRange | PASS 99ms | PASS 134ms | PASS 299ms | PASS 217ms | **8** |
| PersistedIffStage | PASS 63ms | PASS 205ms | PASS 295ms | PASS 465ms | **8** |
| PersistedHasGeneration | PASS 53ms | PASS 124ms | PASS 228ms | PASS 291ms | **8** |
| PersistedHasResourceVersion | PASS 60ms | PASS 131ms | PASS 165ms | PASS 355ms | **8** |
| GenerationTracksSpecWrites | PASS 72ms | PASS 173ms | PASS 382ms | PASS 607ms | **8** |
| ObservedGenerationBound | PASS 87ms | PASS 193ms | PASS 557ms | PASS 997ms | **8** |
| RejectedNotPersisted | PASS 73ms | PASS 324ms | PASS 450ms | PASS 960ms | **8** |
| UnpersistedHasNoGeneration | PASS 74ms | PASS 133ms | PASS 237ms | PASS 323ms | **8** |

- **StageInRange** (recommend 8): control diameter 4 and deepest milestone 6; depth 8 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 15 took 1.4x the Z3 time of depth 8.
- **PersistedIffStage** (recommend 8): control diameter 4 and deepest milestone 6; depth 8 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 15 took 3.3x the Z3 time of depth 8.
- **PersistedHasGeneration** (recommend 8): passes at depth 8; the invariant mentions unbounded counters (generation), so no finite depth is complete. Depth 8 covers the deepest measured milestone (6) and control diameter 4. Depth 15 took 2.3x the Z3 time of depth 8.
- **PersistedHasResourceVersion** (recommend 8): passes at depth 8; the invariant mentions unbounded counters (resourceVersion), so no finite depth is complete. Depth 8 covers the deepest measured milestone (6) and control diameter 4. Depth 15 took 2.2x the Z3 time of depth 8.
- **GenerationTracksSpecWrites** (recommend 8): passes at depth 8; the invariant mentions unbounded counters (generation, specWrites), so no finite depth is complete. Depth 8 covers the deepest measured milestone (6) and control diameter 4. Depth 15 took 2.4x the Z3 time of depth 8.
- **ObservedGenerationBound** (recommend 8): passes at depth 8; the invariant mentions unbounded counters (generation, observedGeneration), so no finite depth is complete. Depth 8 covers the deepest measured milestone (6) and control diameter 4. Depth 15 took 2.2x the Z3 time of depth 8.
- **RejectedNotPersisted** (recommend 8): control diameter 4 and deepest milestone 6; depth 8 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 15 took 4.4x the Z3 time of depth 8.
- **UnpersistedHasNoGeneration** (recommend 8): passes at depth 8; the invariant mentions unbounded counters (generation), so no finite depth is complete. Depth 8 covers the deepest measured milestone (6) and control diameter 4. Depth 15 took 1.8x the Z3 time of depth 8.

### K8sControllerReconcile

| Verify | d=8 | d=15 | d=20 | d=25 | Recommended |
|--------|------|------|------|------|-------------|
| ObservedGenerationBound | PASS 118ms | PASS 313ms | PASS 233ms | PASS 321ms | **15** |
| LastResultInRange | PASS 108ms | PASS 194ms | PASS 214ms | PASS 279ms | **15** |
| BackoffAtLeastOne | PASS 87ms | PASS 161ms | PASS 143ms | PASS 237ms | **15** |
| ReadyNotDegraded | PASS 82ms | PASS 149ms | PASS 121ms | PASS 238ms | **15** |
| ReadyImpliesCaughtUp | PASS 84ms | PASS 140ms | PASS 171ms | PASS 363ms | **15** |
| ReadyImpliesStatusMatchesSpec | PASS 107ms | PASS 175ms | PASS 257ms | PASS 236ms | **15** |
| ProcessingRequiresLeader | PASS 62ms | PASS 98ms | PASS 148ms | PASS 179ms | **15** |

- **ObservedGenerationBound** (recommend 15): passes at depth 15; the invariant mentions unbounded counters (cacheGeneration, observedGeneration), so no finite depth is complete. Depth 15 covers the deepest measured milestone (5) and control diameter 9. Depth 8 is below the completeness lower bound (9). Depth 20 took 0.7x the Z3 time of depth 15.
- **LastResultInRange** (recommend 15): control diameter 9 and deepest milestone 5; depth 15 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 8 is below the completeness lower bound (9). Depth 20 took 1.1x the Z3 time of depth 15.
- **BackoffAtLeastOne** (recommend 15): passes at depth 15; the invariant mentions unbounded counters (backoff), so no finite depth is complete. Depth 15 covers the deepest measured milestone (5) and control diameter 9. Depth 8 is below the completeness lower bound (9). Depth 20 took 0.9x the Z3 time of depth 15.
- **ReadyNotDegraded** (recommend 15): control diameter 9 and deepest milestone 5; depth 15 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 8 is below the completeness lower bound (9). Depth 20 took 0.8x the Z3 time of depth 15.
- **ReadyImpliesCaughtUp** (recommend 15): passes at depth 15; the invariant mentions unbounded counters (cacheGeneration, observedGeneration), so no finite depth is complete. Depth 15 covers the deepest measured milestone (5) and control diameter 9. Depth 8 is below the completeness lower bound (9). Depth 20 took 1.2x the Z3 time of depth 15.
- **ReadyImpliesStatusMatchesSpec** (recommend 15): passes at depth 15; the invariant mentions unbounded counters (cacheSpec, cacheStatus), so no finite depth is complete. Depth 15 covers the deepest measured milestone (5) and control diameter 9. Depth 8 is below the completeness lower bound (9). Depth 20 took 1.5x the Z3 time of depth 15.
- **ProcessingRequiresLeader** (recommend 15): control diameter 9 and deepest milestone 5; depth 15 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 8 is below the completeness lower bound (9). Depth 20 took 1.5x the Z3 time of depth 15.

### K8sFinalizers

| Verify | d=8 | d=15 | d=20 | d=25 | Recommended |
|--------|------|------|------|------|-------------|
| FinalizerKeepsObject | PASS 58ms | PASS 52ms | PASS 42ms | PASS 52ms | **8** |
| ExternalRequiresFinalizer | PASS 40ms | PASS 42ms | PASS 85ms | PASS 48ms | **8** |
| ExternalRequiresObject | PASS 47ms | PASS 106ms | PASS 46ms | PASS 59ms | **8** |
| DeletionImpliesExists | PASS 34ms | PASS 57ms | PASS 74ms | PASS 128ms | **8** |
| GoneMeansClean | PASS 47ms | PASS 60ms | PASS 58ms | PASS 72ms | **8** |

- **FinalizerKeepsObject** (recommend 8): diameter 4 and deepest milestone 7; depth 8 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 15 took 0.9x the Z3 time of depth 8.
- **ExternalRequiresFinalizer** (recommend 8): diameter 4 and deepest milestone 7; depth 8 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 15 took 1.1x the Z3 time of depth 8.
- **ExternalRequiresObject** (recommend 8): diameter 4 and deepest milestone 7; depth 8 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 15 took 2.3x the Z3 time of depth 8.
- **DeletionImpliesExists** (recommend 8): diameter 4 and deepest milestone 7; depth 8 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 15 took 1.7x the Z3 time of depth 8.
- **GoneMeansClean** (recommend 8): diameter 4 and deepest milestone 7; depth 8 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 15 took 1.3x the Z3 time of depth 8.

### K8sGarbageCollection

| Verify | d=8 | d=15 | d=20 | d=25 | Recommended |
|--------|------|------|------|------|-------------|
| PolicyInRange | PASS 125ms | PASS 90ms | PASS 124ms | PASS 149ms | **8** |
| DependentOwnerImpliesOwnerPresentOrBackground | PASS 70ms | PASS 101ms | PASS 126ms | PASS 152ms | **8** |
| ForegroundKeepsOwnerUntilDependentGone | PASS 38ms | PASS 45ms | PASS 87ms | PASS 110ms | **8** |
| ForegroundDeletingWhileFinalizer | PASS 37ms | PASS 51ms | PASS 71ms | PASS 82ms | **8** |
| OrphanClearsOwnerRef | PASS 124ms | PASS 57ms | PASS 110ms | PASS 83ms | **8** |
| DependentStartsOwned | PASS 73ms | PASS 52ms | PASS 94ms | PASS 106ms | **8** |

- **PolicyInRange** (recommend 8): diameter 4 and deepest milestone 4; depth 8 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 15 took 0.7x the Z3 time of depth 8.
- **DependentOwnerImpliesOwnerPresentOrBackground** (recommend 8): diameter 4 and deepest milestone 4; depth 8 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 15 took 1.4x the Z3 time of depth 8.
- **ForegroundKeepsOwnerUntilDependentGone** (recommend 8): diameter 4 and deepest milestone 4; depth 8 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 15 took 1.2x the Z3 time of depth 8.
- **ForegroundDeletingWhileFinalizer** (recommend 8): diameter 4 and deepest milestone 4; depth 8 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 15 took 1.4x the Z3 time of depth 8.
- **OrphanClearsOwnerRef** (recommend 8): diameter 4 and deepest milestone 4; depth 8 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 15 took 0.5x the Z3 time of depth 8.
- **DependentStartsOwned** (recommend 8): diameter 4 and deepest milestone 4; depth 8 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 15 took 0.7x the Z3 time of depth 8.

### K8sPodLifecycle

| Verify | d=8 | d=15 | d=20 | d=25 | Recommended |
|--------|------|------|------|------|-------------|
| PhaseInRange | PASS 142ms | PASS 204ms | PASS 281ms | PASS 348ms | **15** |
| ContainerStateInRange | PASS 116ms | PASS 150ms | PASS 212ms | PASS 284ms | **15** |
| RestartPolicyInRange | PASS 73ms | PASS 124ms | PASS 235ms | PASS 375ms | **15** |
| ReadyImpliesRunning | PASS 96ms | PASS 190ms | PASS 233ms | PASS 394ms | **15** |
| ReadyImpliesContainerRunning | PASS 118ms | PASS 209ms | PASS 267ms | PASS 480ms | **15** |
| ReadyImpliesStartup | PASS 105ms | PASS 193ms | PASS 150ms | PASS 189ms | **15** |
| LiveImpliesStartup | PASS 92ms | PASS 155ms | PASS 376ms | PASS 260ms | **15** |
| SucceededNotReady | PASS 84ms | PASS 160ms | PASS 204ms | PASS 336ms | **15** |
| FailedNotReady | PASS 130ms | PASS 216ms | PASS 241ms | PASS 293ms | **15** |
| TerminatedNotReady | PASS 66ms | PASS 225ms | PASS 223ms | PASS 310ms | **15** |
| SigkillAfterGrace | PASS 68ms | PASS 165ms | PASS 158ms | PASS 291ms | **15** |
| SigtermAfterPreStop | PASS 65ms | PASS 163ms | PASS 237ms | PASS 213ms | **15** |

- **PhaseInRange** (recommend 15): control diameter 12 and deepest milestone 8; depth 15 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 8 is below the completeness lower bound (12). Depth 20 took 1.4x the Z3 time of depth 15.
- **ContainerStateInRange** (recommend 15): control diameter 12 and deepest milestone 8; depth 15 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 8 is below the completeness lower bound (12). Depth 20 took 1.4x the Z3 time of depth 15.
- **RestartPolicyInRange** (recommend 15): control diameter 12 and deepest milestone 8; depth 15 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 8 is below the completeness lower bound (12). Depth 20 took 1.9x the Z3 time of depth 15.
- **ReadyImpliesRunning** (recommend 15): control diameter 12 and deepest milestone 8; depth 15 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 8 is below the completeness lower bound (12). Depth 20 took 1.2x the Z3 time of depth 15.
- **ReadyImpliesContainerRunning** (recommend 15): control diameter 12 and deepest milestone 8; depth 15 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 8 is below the completeness lower bound (12). Depth 20 took 1.3x the Z3 time of depth 15.
- **ReadyImpliesStartup** (recommend 15): control diameter 12 and deepest milestone 8; depth 15 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 8 is below the completeness lower bound (12). Depth 20 took 0.8x the Z3 time of depth 15.
- **LiveImpliesStartup** (recommend 15): control diameter 12 and deepest milestone 8; depth 15 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 8 is below the completeness lower bound (12). Depth 20 took 2.4x the Z3 time of depth 15.
- **SucceededNotReady** (recommend 15): control diameter 12 and deepest milestone 8; depth 15 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 8 is below the completeness lower bound (12). Depth 20 took 1.3x the Z3 time of depth 15.
- **FailedNotReady** (recommend 15): control diameter 12 and deepest milestone 8; depth 15 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 8 is below the completeness lower bound (12). Depth 20 took 1.1x the Z3 time of depth 15.
- **TerminatedNotReady** (recommend 15): control diameter 12 and deepest milestone 8; depth 15 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 8 is below the completeness lower bound (12). Depth 20 took 1.0x the Z3 time of depth 15.
- **SigkillAfterGrace** (recommend 15): control diameter 12 and deepest milestone 8; depth 15 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 8 is below the completeness lower bound (12). Depth 20 took 1.0x the Z3 time of depth 15.
- **SigtermAfterPreStop** (recommend 15): control diameter 12 and deepest milestone 8; depth 15 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 8 is below the completeness lower bound (12). Depth 20 took 1.5x the Z3 time of depth 15.

### K8sWorkOrderOperator

| Verify | d=8 | d=15 | d=20 | d=25 | Recommended |
|--------|------|------|------|------|-------------|
| StageInRange | PASS 61ms | PASS 143ms | PASS 172ms | PASS 277ms | **8** |
| ObservedGenerationBound | PASS 82ms | PASS 257ms | PASS 460ms | PASS 664ms | **8** |
| FinalizerKeepsObject | PASS 47ms | PASS 123ms | PASS 114ms | PASS 180ms | **8** |
| WorkerRequiresFinalizer | PASS 43ms | PASS 98ms | PASS 159ms | PASS 157ms | **8** |
| ReadyImpliesCaughtUp | PASS 45ms | PASS 150ms | PASS 238ms | PASS 371ms | **8** |
| ReadyImpliesWorker | PASS 50ms | PASS 151ms | PASS 361ms | PASS 313ms | **8** |
| TerminatingHasDeletionTimestamp | PASS 54ms | PASS 129ms | PASS 379ms | PASS 353ms | **8** |
| GoneIsClean | PASS 82ms | PASS 129ms | PASS 193ms | PASS 473ms | **8** |

- **StageInRange** (recommend 8): control diameter 6 and deepest milestone 8; depth 8 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 15 took 2.3x the Z3 time of depth 8.
- **ObservedGenerationBound** (recommend 8): passes at depth 8; the invariant mentions unbounded counters (generation, observedGeneration), so no finite depth is complete. Depth 8 covers the deepest measured milestone (8) and control diameter 6. Depth 15 took 3.1x the Z3 time of depth 8.
- **FinalizerKeepsObject** (recommend 8): control diameter 6 and deepest milestone 8; depth 8 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 15 took 2.6x the Z3 time of depth 8.
- **WorkerRequiresFinalizer** (recommend 8): control diameter 6 and deepest milestone 8; depth 8 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 15 took 2.3x the Z3 time of depth 8.
- **ReadyImpliesCaughtUp** (recommend 8): passes at depth 8; the invariant mentions unbounded counters (generation, observedGeneration), so no finite depth is complete. Depth 8 covers the deepest measured milestone (8) and control diameter 6. Depth 15 took 3.3x the Z3 time of depth 8.
- **ReadyImpliesWorker** (recommend 8): control diameter 6 and deepest milestone 8; depth 8 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 15 took 3.0x the Z3 time of depth 8.
- **TerminatingHasDeletionTimestamp** (recommend 8): control diameter 6 and deepest milestone 8; depth 8 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 15 took 2.4x the Z3 time of depth 8.
- **GoneIsClean** (recommend 8): control diameter 6 and deepest milestone 8; depth 8 covers every reachable control state under the model and the measured lifecycle paths. Deeper depths only raise Z3 time. Depth 15 took 1.6x the Z3 time of depth 8.

## Failures and timeouts

None. Every obligation PASSed at every measured depth.

## Chosen depths (approved)

Do not treat these depths as an unbounded proof. Controller and Pod use 15 because their control diameters are 9 and 12; the other four stay at 8. Unbounded counters remain incomplete at any finite depth.

| Spec | Chosen depth for all verifies | Why |
|------|------------------------------:|-----|
| K8sApiObjectLifecycle | 8 | deepest milestone 6; control diameter 4; unbounded counters remain incomplete at any finite depth |
| K8sControllerReconcile | 15 | deepest milestone 5; control diameter 9; unbounded counters remain incomplete at any finite depth |
| K8sFinalizers | 8 | finite diameter 4; deepest milestone 7 |
| K8sGarbageCollection | 8 | finite diameter 4; deepest milestone 4 |
| K8sPodLifecycle | 15 | deepest milestone 8; control diameter 12; unbounded counters remain incomplete at any finite depth |
| K8sWorkOrderOperator | 8 | deepest milestone 8; control diameter 6; unbounded counters remain incomplete at any finite depth |

Raw machine-readable output: [results.json](results.json).
