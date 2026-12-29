# Kubernetes lifecycle in SpeckDL

These examples model Kubernetes object and controller behavior as SpeckDL
state machines. They are talking pieces for control-plane semantics, not a
cluster simulator and not generated controller-runtime code.

Each spec uses Nat and Bool encodings so Z3 can check the listed invariants
with bounded model checking (BMC). A passing Always check means no
counterexample within the stated depth, not an unbounded proof. Read the
comments in each `.speckdl` file for the encoding of phases, policies, and
results. See [bench/k8s-bmc/](bench/k8s-bmc/) for depth timing and
completeness notes.

| Spec | What it models |
|------|----------------|
| [K8sApiObjectLifecycle.speckdl](K8sApiObjectLifecycle.speckdl) | Create, mutating then validating admission, persist, spec vs status, generation, resourceVersion, stale-write conflict |
| [K8sControllerReconcile.speckdl](K8sControllerReconcile.speckdl) | Watch enqueue, deduplicated work queue, leader-only Reconcile, status conditions, requeue, requeue-after, error backoff |
| [K8sFinalizers.speckdl](K8sFinalizers.speckdl) | Finalizer before external create, deletionTimestamp, cleanup, then removal from storage |
| [K8sGarbageCollection.speckdl](K8sGarbageCollection.speckdl) | Owner references with Background, Foreground, and Orphan propagation |
| [K8sPodLifecycle.speckdl](K8sPodLifecycle.speckdl) | Pod phases, container states, restartPolicy, probes, graceful termination |
| [K8sWorkOrderOperator.speckdl](K8sWorkOrderOperator.speckdl) | A small WorkOrder operator that ties admission, reconcile, status, and finalizers together |

## Mapping to Kubernetes

### API object lifecycle

`K8sApiObjectLifecycle` follows the API request path: a create is submitted,
mutating admission may default `specValue` from 0 to 1, validating admission
accepts or rejects, and only an accepted object is persisted. On persist,
`generation` and `resourceVersion` become 1.

A later spec update with a matching `clientResourceVersion` increments both
`generation` and `resourceVersion`. A status write updates `statusValue` and
`observedGeneration` and increments `resourceVersion` only. A spec update
whose `clientResourceVersion` is stale sets `conflict` and leaves the stored
object unchanged, which is the SpeckDL stand-in for HTTP 409 Conflict.

Official docs:

- [Kubernetes API concepts](https://kubernetes.io/docs/reference/using-api/api-concepts/)
- [Admission controllers](https://kubernetes.io/docs/reference/access-authn-authz/admission-controllers/)
- [Dynamic admission control](https://kubernetes.io/docs/reference/access-authn-authz/extensible-admission-controllers/)
- [API conventions: spec and status](https://github.com/kubernetes/community/blob/master/contributors/devel/sig-architecture/api-conventions.md#spec-and-status)

Bounded checks include: a persisted object has `generation >= 1`;
`generation` equals the number of persisted spec writes; and
`observedGeneration <= generation`.

### Controller reconcile loop

`K8sControllerReconcile` is a controller-runtime shaped loop for one key.
A watch event sets `queued`. A second event while the key is already queued
leaves `queued` true, which is the deduplicated work queue. A watch during
an in-flight reconcile also sets `queued`, so the key is processed again
after the current pass. `StartReconcile` requires `isLeader`. Reconcile
reads cached `cacheGeneration`, `cacheSpec`, and `cacheStatus`, so it is
level-triggered.

`ReconcileSuccess` writes status, sets `observedGeneration` to the cached
generation, and sets Ready. `ReconcileNoop` is the idempotent path: if status
already matches spec and Ready is true, the pass leaves that observation
unchanged. Other results are requeue, requeue-after (`requeueAfter := 5`),
or error. Error doubles `backoff` and sets Degraded.

Official docs:

- [Controllers](https://kubernetes.io/docs/concepts/architecture/controller/)
- [controller-runtime Reconcile](https://pkg.go.dev/sigs.k8s.io/controller-runtime/pkg/reconcile)
- [API conventions: typical status properties](https://github.com/kubernetes/community/blob/master/contributors/devel/sig-architecture/api-conventions.md#typical-status-properties)

Bounded checks include: `observedGeneration <= cacheGeneration`; Ready
implies the controller has caught up to the cached generation; Ready and
Degraded are not both true; and processing requires leadership.

### Finalizers and deletion

`K8sFinalizers` adds the controller finalizer before creating
`externalResource`. DELETE with no finalizer removes the object immediately.
DELETE with a finalizer sets `deletionTimestamp` and keeps the object.
After `deletionTimestamp` is set, `AddFinalizer` cannot fire. Cleanup drops
the external resource, then the finalizer, then storage removes the object.

Official docs:

- [Finalizers](https://kubernetes.io/docs/concepts/overview/working-with-objects/finalizers/)
- [Using finalizers to control deletion](https://kubernetes.io/docs/tasks/extend-kubernetes/custom-resources/custom-resource-definitions/#finalizers)

Bounded checks include: `finalizer` implies the object still exists; an
external resource implies the finalizer is present; and a removed object has
no finalizer and no external resource.

### Owner references and garbage collection

`K8sGarbageCollection` starts with one owner and one dependent.
Background deletion removes the owner immediately; `GcDependentBackground`
later deletes the dependent. Foreground deletion sets `ownerDeleting` and
`foregroundFinalizer`; the owner stays until the dependent is gone. Orphan
deletion removes the owner and clears `dependentHasOwner` while the
dependent remains.

Official docs:

- [Garbage collection](https://kubernetes.io/docs/concepts/architecture/garbage-collection/)
- [Cascading deletion](https://kubernetes.io/docs/tasks/administer-cluster/use-cascading-deletion/)

### Pod lifecycle

`K8sPodLifecycle` uses one app container. Phases are Pending, Running,
Succeeded, Failed, and Unknown. Container states are Waiting, Running, and
Terminated. `restartPolicy` is Always, OnFailure, or Never.

The startup probe must pass before liveness or readiness can succeed.
Liveness failure terminates the container so restartPolicy can restart it.
Readiness failure only clears `ready`. `Always` restarts on any exit.
`OnFailure` restarts only after a failed exit and marks Succeeded after a
zero exit. `Never` does not restart: a zero exit becomes Succeeded and a
failed exit becomes Failed. `NodeLost` sets Unknown; `NodeLostFailed` then
sets Failed, matching the documented node-loss policy. Termination runs
`preStop`, then SIGTERM, then SIGKILL after `graceExpired`.

Official docs:

- [Pod lifecycle](https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/)
- [Liveness, readiness, and startup probes](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/)
- [Pod termination](https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/#termination-of-pods)

### WorkOrder operator

`K8sWorkOrderOperator` is a compact custom resource loop. The leader adds
the finalizer, creates `externalWorker`, then writes Ready with
`observedGeneration`. Delete with a finalizer sets `deletionTimestamp`,
cleans the worker, removes the finalizer, and only then drops the object
from storage. Delete before the finalizer is present removes the object
immediately.

Official docs:

- [Custom resources](https://kubernetes.io/docs/concepts/extend-kubernetes/api-extension/custom-resources/)
- [Operator pattern](https://kubernetes.io/docs/concepts/extend-kubernetes/operator/)

## SpeckDL gaps

These models stay inside current SpeckDL and the Z3 backend:

- BMC unrolls `require` and `:=` only. Branches are separate actions, not
  `if` bodies, so each Kubernetes case is its own transition.
- There is no wall clock. `requeueAfter`, probe periods, CrashLoopBackOff
  delay, and `terminationGracePeriodSeconds` are discrete flags or tick
  counts.
- Pod deletion is modeled from Running. A Pending Pod can also be deleted
  in a real cluster; that path is omitted.
- `resourceVersion` is a Nat counter, not an opaque etcd revision string.
- One object, one dependent, and one container keep the models finite.
  Quantifiers over a full cluster store are not used.
- Condition `lastTransitionTime`, HTTP status codes, Lease objects, and
  webhook HTTP round trips are not represented. Conflict, leadership, and
  admission are Bool or Nat flags.
- SpeckDL has no built-in "this action is idempotent" operator.
  Idempotence is modeled as `ReconcileNoop`, which leaves observed status
  unchanged when the cache already matches spec.
- Named `verify Always(Invariant)` blocks currently generate TypeScript
  that references the invariant name as a value. The same pattern is
  already recorded for ReviewGate and other examples.
- Chosen BMC depths (from [bench/k8s-bmc/](bench/k8s-bmc/)):
  `K8sControllerReconcile` and `K8sPodLifecycle` use `depth 15` because
  their control diameters are 9 and 12; the other four specs stay at
  `depth 8`. That is still a BMC bound, not an unbounded proof. Specs
  with unbounded counters (generation, resourceVersion, backoff,
  restarts) stay incomplete at any finite depth.

## Try it

```bash
cd compiler
npm ci && npm run build
node dist/index.js ../examples/K8sApiObjectLifecycle.speckdl -t all -o out/k8s-api
node dist/index.js verify ../examples/K8sApiObjectLifecycle.speckdl
node dist/index.js verify ../examples/K8sControllerReconcile.speckdl
node dist/index.js verify ../examples/K8sFinalizers.speckdl
node dist/index.js verify ../examples/K8sGarbageCollection.speckdl
node dist/index.js verify ../examples/K8sPodLifecycle.speckdl
node dist/index.js verify ../examples/K8sWorkOrderOperator.speckdl
```
