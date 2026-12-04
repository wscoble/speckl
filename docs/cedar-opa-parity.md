# OPA, Cedar, and a Speckl gate: the same rule three ways

One rule, stated three times. A production deploy may be approved only by a
release approver, and only while the change window is open. This document
shows the rule as a Cedar policy set, as an OPA/Rego policy, and as a Speckl
spec, and states plainly what each one does and does not give you.

## The rule

- The deploy action is `approve` on `Deploy::"prod"`.
- The principal must be a member of `Role::"release-approvers"`.
- The change window must be open at approval time.
- A rejected or timed-out approval must not leave a path to the deploy.

## Cedar

```cedar
permit(
    principal in Role::"release-approvers",
    action == Action::"approve",
    resource == Deploy::"prod"
) when { context.window_open };

forbid(principal, action == Action::"approve", resource == Deploy::"prod")
when { !context.window_open };
```

Cedar evaluates one request at a time: given a principal, an action, a
resource, and context, it returns allow or deny. It does not know what states
your system can reach, and it does not watch the workflow that carries the
approval.

## OPA / Rego

```rego
default allow := false

allow if {
    input.action == "approve"
    input.resource == "prod"
    input.principal in data.roles.release_approvers
    input.window_open
}
```

Rego is the same shape: one request in, one decision out. The workflow around
the decision is your code, and the policy engine does not check it.

## The same rule as a Speckl spec

```speckdl
speck CedarParity {
    // The Cedar policy above, as a state machine. The approval gate accepts
    // only the posted outcome pairs the spec lists, the Ship action requires
    // an approved stage, and the invariant says what Cedar's forbid says -
    // but as a property over every reachable state, not one request.

    state {
        stage: Nat
        approvedByApprover: Bool
        windowOpen: Bool
    }

    init {
        stage := 0
        approvedByApprover := false
        windowOpen := false
    }

    invariant ShipMatchesPolicy {
        stage != 4 or approvedByApprover
    }

    action OpenChangeWindow {
        require stage == 0
        windowOpen := true
        stage := 1
    }

    action RequestApproval {
        require stage == 1
        stage := 2
    }

    action Approve {
        require stage == 2
        require windowOpen == true
        approvedByApprover := true
        stage := 3
    }

    action Ship {
        require stage == 3
        stage := 4
    }

    agent {
        stages stage {
            Idle = 0
            WindowOpen = 1
            AwaitingApproval = 2
            Approved = 3
            Shipped = 4
        }

        tool open_window -> OpenChangeWindow effect act
        tool request_approval -> RequestApproval effect act
        tool ship -> Ship effect act

        await AwaitingApproval {
            signal approve_prod
            mode near
            require outcome in { approve, reject! }
            on approve -> Approved
            on reject  -> Idle
            timeout 8h -> reject
        }
    }

    next: OpenChangeWindow | Ship

    verify Always(ShipMatchesPolicy) {
        depth 8
    }
}
```

Compiling this spec:

- `-t n8n` writes the approval workflow: the Wait, the Resume, the If gate that
  continues only on `approve`, the reject and timeout stops, and the invariant
  check before `Ship`.
- `-t z3` emits the SMT files. `z3` checking `Always(ShipMatchesPolicy)`
  returns `unsat`: within the BMC depth, no reachable state reaches `Shipped`
  without an approval. That is the forbid clause, proven over the whole state
  graph instead of evaluated per request.

## What each tool gives you, stated plainly

| | Cedar / OPA | Speckl |
| --- | --- | --- |
| Unit of decision | one request | every reachable state, to the BMC depth |
| Knows your workflow | no | the gate is compiled from the spec |
| Proof artifact | none | `unsat` from the solver, per property |
| Principal registry | yes | no |
| Runtime enforcement | the engine's job | the generated rails' job |

Speckl does not replace Cedar or OPA and does not evaluate principals. It
keeps their policy as the spec, proves the property over reachable states,
and compiles the same rule into the gate that carries the approval.
