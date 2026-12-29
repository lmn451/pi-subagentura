---
title: "Interactive Child Artifact Ownership"
keywords:
  [
    interactive children,
    artifact identity,
    child processes,
    completions,
    troubleshooting,
  ]
---

# Interactive Child Artifact Ownership

## Why this matters

An interactive sub-agent runs in a separate Pi process. Before this fix, a nested
`pi --no-session` process could inherit the outer child's artifact directory and
child-mode marker. The extension treated those values as authority. Its lifecycle
hooks could then clear the outer child's output, replace its active turn, and
append a false completion with empty output. A `done` completion did not prove
that the nested process had produced an answer.

## How ownership works

Each interactive launch creates a private, one-use credential for its exact
artifact directory. The launcher passes the credential path to the child. The
child claims and removes the credential before it registers artifact lifecycle
hooks. The child also removes the credential variable from its environment, so a
later nested Pi process inherits no artifact authority. Every interactive child
gets a separate credential.

The artifact credential does not expire by clock. A delayed child startup can
still claim it. If the credential file is missing when the launch wrapper starts,
the wrapper exits with an error. If the extension rejects a credential, it
reports a load error and does not register child hooks or fall back to parent
mode. `PI_SUBAGENTURA_CHILD=1` and `ARTIFACT_DIR` alone do not authorize child
hooks.

Lineage authority is separate. Its bootstrap expires after 60 seconds. If that
bootstrap expires, the current child can continue to use its own artifact, but it
cannot recursively spawn interactive children until it starts with valid lineage
context.

## Investigate a suspicious completion

1. In the parent session, identify the interactive child with the status and
   artifact tools. Use the child session reference recorded for that child.
2. In the child Pi session, check that the user entry and assistant response are
   present for the turn.
3. Compare the child session's persisted user-entry identity with the `turnId` in
   the artifact's `turn_started` and `completion` events. Read events in physical
   file order. Timestamps are display metadata, not ordering authority.
4. Inspect the captured output as well as the completion outcome. `done` can
   accompany an empty output; it is not proof of a useful answer.

A completion with no matching child turn is evidence of an artifact-identity or
lifecycle issue. Do not infer a model failure from an empty snapshot alone.

## SSH attempts and recovery

The SSH launch path originally treated a local process ID as remote dispatch.
It also compared snapshot path strings, skipped local cancellation snapshots,
and waited for all hosts before reading any events. The later bulk and session
stop paths reused the same remote protocol. These gaps affect SSH; a missing
local tmux server is a separate case.

| Boundary | First attempt                                                                                                       | Retry and recovery                                                                                                                                                                                                                    |
| -------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Launch   | Wait for the remote reader before sending a launch request. Check the owner and cancellation again after dispatch.  | Never resend a task. A failed connection before any request bytes were sent cannot start a child. After dispatch, neither exit 255 nor a missing directory proves absence. Keep the same ID until a verified rejection, exit or stop. |
| Stop     | Record a local snapshot before dispatch. A claim is intent, not a stop receipt.                                     | Reuse the claim. Preserve confirmed cancellation across older events. Report natural exit separately.                                                                                                                                 |
| Mirror   | Validate physical snapshot identity inside the owned directory, size and hash. Mirror complete lines in byte order. | Replay only matching bytes. Checkpoint delivery before advancing the parent cursor. One slow host must not block local or other remote results.                                                                                       |

The alias must continue to identify the same account and filesystem. A launch
from an older version without proof of dispatch stays uncertain if recovery
cannot find the owned remote state. Do not delete the mirror to force a retry.

The original SSH path could publish group membership after a concurrent stop.
A launch stays independent until the owner can publish it. A late reply must
not restore cancelled membership on disk or after reload. Separate mirror
refreshes must not consume a regular poll's turn or change its round-robin
position. A verified exit with a fully drained mirror stays terminal even
if the next status request cannot connect.
A dead pane alone does not close a pending stop. Between pane exit and the
remote receipt, the event log can still grow. Cache the final state only
after mirroring that claim's parent event or confirming a natural exit.

This also applies to the original SSH stop path: a positive tmux reply
confirms cancellation, not wrapper exit. Keep the row until the wrapper
PID is gone and its final ledger has been read. After an interrupted kill,
wait for the original stop writer to exit. If the exact claim and its exit
observation agree, resolve the unfinished turn as a process error, not a
confirmed cancellation. Preserve any prior terminal result. If proof is
missing, keep the claim and state for recovery; never infer a verdict from
a transport error.

Publish an immutable writer generation before starting the stop transaction.
A retry needs the same claim, proof that the previous writer is gone, and
another check of the live pane and wrapper. Only one retry can acquire the
next generation. If the wrapper exited before the transaction began, require
its existing terminal event and matching exit. Keep the recovered claim and
verdict through reload until the final mirror and delivery checkpoint permit
retirement.

## Herdr Core reset recovery

On `/new`, a parent asks each standalone Herdr Core child to close its own
children first. This uses the child's one-use artifact ownership and current
session generation, not the lineage viewer, terminal labels or inherited
variables. The parent does not signal PIDs. It waits for the child to report
that it has no unresolved children, for its Pi process to exit and for the
backend to confirm the pane is gone. A previous task result is not proof of
exit. The correlated stop records a separate administrative cancellation.

If an owner is missing, uses an older version, cannot confirm a descendant
stop or does not reply in time, a warning identifies the unresolved branch.
The new session does not adopt that branch. Reopen the original saved parent
and inspect its children before another reset. A later reset reuses the
pending claim; it never resubmits the task. A damaged claim, missing owner or
unreadable state can require manual investigation. Do not delete the state,
claim or artifact files to force a retry. Reload, resume and quit do not
request this cleanup.

A dead owner can leave a live child after quit. A parent checks the dead
owner's saved child records before it removes a terminal row. These records
can prevent removal but do not authorize a stop. An allocation without an
acknowledged terminal ID leaves a private attempt marker under
`.pi/subagentura-core-allocations/` until the launcher records its recovery
row or confirms that the allocation is gone. A missing reply is not proof
that no terminal was created. An unacknowledged child cannot start another
interactive child while its launch is pending.

## Pending interactive launches

An asynchronous launch can have a pane before the multiplexer acknowledges the
child command. The launch owner keeps the allocation reference during this
interval. A local supervisor can request a stop through that exact launch owner
and generation. The request blocks command dispatch before the stop is sent.
A confirmed stop is not sent twice. A rejected or unconfirmed stop does not
authorize another execution of the task.

For a lineage-only child, the supervisor rechecks the recorded attempt and
requires live backend evidence that the child process still owns the pane. It
does not treat a live selector as ownership. If the child has no process claim,
the route changed, or the backend cannot provide matching evidence, the
supervisor does not send a stop. The tracked owner retains its direct controls.

This lineage-only process proof is currently supported only on Linux. It combines
the recorded PID, `/proc` start ticks, and kernel boot ID. This is a stronger
process-instance check than second-resolution `ps lstart`, but start ticks have
kernel granularity and the process can change after a check. The check is neither
mathematically unique nor atomic with the mux stop: PID reuse within one kernel
tick, followed by reuse of the same mux selector, can still pass. No supported
backend provides an atomic process-identity-and-stop operation, so this remains
a documented residual risk. If proof is unavailable or changes at the stop
boundary, the supervisor fails closed. Darwin and other unsupported platforms
cannot use lineage-only stop; direct owner and pending-launch controls remain
available.

The `.pending-launch` file in the artifact directory prevents recovery of an
unacknowledged pane as an active child. The launcher creates the file before it
allocates the pane and removes it after acknowledgement and live registration.
If Pi exits before then, the supervisor can still show the lineage entry, but it
cannot act on the stored pane label. A `.cancelled` marker from another process
records cancellation intent, not proof that a stop succeeded.

When a pre-create check rejects, a backend proves that its current attempt did
not dispatch an allocation, or an owned pane stop is confirmed, the launcher
records retirement. Artifact cleanup can then remove the payload after the
normal retention period. It keeps the fence and its metadata because a reader
can still hold an old pane record. An allocation error alone is not proof that
the operation was not dispatched. Without retirement proof, cleanup keeps the
entire fenced artifact. Do not remove these markers to force recovery.

The recovery guard applies to versions that understand `.pending-launch`. Older
versions can ignore the marker. It does not reconcile an unconfirmed stop or
prove that a stored pane selector still refers to the original allocation.

## Limits

The one-use credential prevents accidental environment inheritance. It is not an
OS security boundary against malicious code running as the same user. Such code
can already access the user's files and multiplexer.

A crash during the atomic claim can leave a claim file. Cleanup preserves it while
the recorded owner process is alive. If that process exits after the first cleanup
pass, the residue remains until a later cancellation, fresh-session, or artifact
cleanup pass. The claimed filename cannot authorize lifecycle hooks.
