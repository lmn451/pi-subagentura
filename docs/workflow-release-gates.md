# Workflow recovery: release checks for #82

**Do not enable automatic routing by default.** The local regression suite is
not a release decision. The stage 28 and 29 measurements are historical. See stage 53 for the routing sample and stage 65 for release checks. No provider or production traffic was used.

## Stage 68: approvals and cancellation after a directory move

The storage tests now move the run directory immediately after publishing an
approval, denial or cancellation but before syncing the directory. Each case
reports an uncertain write. The replacement stays empty. After restoring the
original directory, inspection finds the original prefix and one new record.
A pending request cannot override a cancellation, and a second decision cannot
reverse the first. These tests do not claim that a move is recoverable if the
original directory is lost.

## Stage 67: journal path changes during publication

The session lease alone does not detect replacement of the separate run
directory. Writers now check the device and inode of the storage root,
checkpoint directory and run directory before writing and publishing. They
compare the scratch pathname with the open file before linking or removing it.
Tests replace a directory, redirect a parent through a symlink, and move the
journal or replace the scratch file during sync. These checks detect changes
at the tested boundaries. They do not make pathname operations atomic against
an untrusted local account. Keep the storage location private.

## Stage 66: isolate tmux startup configuration

A private socket isolates the server but does not disable startup commands.
A temporary HOME with a test-only option reproduced the leak: the server
reported the inherited value before the fix. The integration suite now puts a
private launcher beside fake Pi. It calls the real tmux binary with
`-f /dev/null`, including launches through the backend and crash helpers.
The regression test checks that the inherited option is absent. This changes
no production command, timeout or retry setting. The test proves that startup
configuration was shared, not that any particular hook caused the earlier
timeouts. With the launcher, all three concurrent runs passed: 23/23 tmux
and 52/52 terminal tests on each SDK (1.2.0 and 1.11.0). After extending
the regression checks to both the backend and the writer subprocess, the
full tmux suite passed again (23/23).

## Stage 65: final local acceptance evidence

Runtime commit: `ee888de2`. The following test-only commit `58e75b5b` adds
one cross-process race test. It passed in the full development suite:
3,818 passed, 16 skipped. No timeout or retry policy changed.

| Check                      | Result                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------ |
| Pi 1.2.0, minimum          | Offline load, type checks, 3,817 passed, 16 skipped; terminal 52/52                        |
| Pi 1.11.0, latest at check | Offline load, type checks, 3,817 passed, 16 skipped; terminal 52/52                        |
| Zellij 0.44.3              | 20/20 on Linux, CI-pinned x86-64 binary in a local Node 24 container                       |
| tmux 3.8a                  | 22/22 in isolation. Three tests failed when run concurrently with the two terminal suites. |
| Package and routing        | Packed imports 12/12; strict routing 22/22                                                 |

Both SDK lanes ran from separate archives of the runtime commit. After adding
the stage 64 test and helper to each archive, the root checkpoint suite passed
14/14 on each SDK, including the new cross-process race. The tmux
failures affected initial launch, background window creation and detached
activity. Run that suite separately from terminal E2E. The isolated pass
does not explain the failures under load. This is local evidence, not a
hosted CI result. Keep routing opt-in and retain the recovery limits below.

## Stage 64: concurrent replay after writer exit

The root checkpoint suite starts two concurrent calls in a separate process.
The first stays pending. The second wins `Promise.race` and triggers a third
call, which exits the writer. A new process resumes after the root file is
removed. It must reuse the winner, preserve the order of mutations and the
budget seen at the race, and retry only the two unfinished calls. The final
five attempts include the two interrupted ones. Their usage is a lower bound.

## Stage 63: acceptance review and child identity

The new journal publishes creation before dispatch and retains old histories.
Stage 62 covers six publication boundaries. On a second interruption, the
parent previously checked the nonce and turn but could accept a changed
wrapper PID or start time. New child-start records bind the marker bytes to
the turn. Recovery checks a bounded file descriptor without following the
final symlink and verifies the marker again after reading terminal usage.
The tests change the PID or start time while keeping the nonce, turn and
completed output intact. Both must fail without a new launch. Legacy records
without marker hashes cannot prove the original bytes retroactively.

Remaining limits: ambiguous panes are not automatically removed or retried,
only explicitly certified exceptions replay, and no device power-loss claim
is made. The matrix below predates the marker change.

## Stage 61: release matrix at 6cb83cb1

Historical snapshot before the stage 63 wrapper identity checks.
The SDK checks used separate archives of the same commit on macOS, Node
26.2.0. Each installed the four matching Pi packages. Both offline help
checks reported the requested version and the workflow routing flag.

| Pi SDK                               | Type checks | Default tests            | Terminal E2E |
| ------------------------------------ | ----------- | ------------------------ | ------------ |
| 1.2.0 (minimum)                      | pass        | 3,791 passed, 16 skipped | 52 passed    |
| 1.11.0 (registry latest at run time) | pass        | 3,791 passed, 16 skipped | 52 passed    |

- Packed tarball: 12/12. Strict routing: 22/22 test cases. Formatting and
  package dry run passed. Keep automatic routing off by default.
- Real tmux 3.8a: 22/22 on rerun. The first run failed the duplicate-window
  base-index test while other suites were running. No timeout was changed.
- Real Zellij 0.44.3: 20/20 on Linux in a disposable Node 24 container,
  using the CI-pinned x86-64 musl binary on an ARM host. This was a local
  check, not a hosted CI run. The minimum SDK terminal suite ran separately.

The crash tests use fixture agents and local storage. Unconfirmed launches
remain blocked, not automatically retried. The segmented format for new
runs and legacy compatibility are described in stage 60. Do not interpret
these results as proof of safe automatic removal of stale panes, power-loss
recovery on every filesystem, or exactly-once external side effects.

## Routing measurements

Run from the repository root:

```sh
npm test -- tests/workflow-routing-gate.test.ts --disableConsoleIntercept
PI_WORKFLOW_STRICT_GATE=1 npm test -- tests/workflow-routing-gate.test.ts --disableConsoleIntercept
```

Both commands now require zero errors on all regression sets. The environment
variable no longer changes the result.
This is a local conservative criterion. Issue #82 does not specify a numerical
threshold. Neither command changes the default. Both test only the text
matcher. Lifecycle, launch and model-policy receipts have separate tests in
`tests/workflow-eager.test.ts`.

The regression set contains 32 English and 32 Russian inputs, labelled before
running the baseline. Each language has 16 exclusions, 8 focused requests and
8 broad requests. A false positive (FP) routes an excluded request. A false
negative (FN) misses eligible work. Focused work is eligible only in always.

| Mode      | Baseline FP / FN | After fixes FP / FN | Correct after fixes |
| --------- | ---------------- | ------------------- | ------------------- |
| off       | 0 / 0            | 0 / 0               | 64 / 64             |
| preferred | 0 / 2            | 0 / 0               | 64 / 64             |
| always    | 5 / 2            | 0 / 0               | 64 / 64             |

The fixes cover additional action verbs, plan requests, waiting conditions and
workflow management. These 64 examples were used to tune the matcher. The
**separate diagnostic set** below was added after tuning. Its small size and
synthetic origin do not support a production accuracy claim.

| Mode      | True positive | True negative |  FP |  FN | Strict result |
| --------- | ------------: | ------------: | --: | --: | ------------- |
| off       |             0 |            16 |   0 |   0 | pass          |
| preferred |             2 |            12 |   0 |   2 | fail          |
| always    |             6 |             3 |   5 |   2 | fail          |

In particular, a request to wait for confirmation can be mistaken for an
immediate instruction. Treat false starts as higher risk than missed work.
Keep the examples, and use fresh examples for the next independent evaluation.

### Stage 29: separate evaluation after the routing changes

Stage 29 expanded permission and planning exclusions and recognized additional
verbs. The previous 16 diagnostic prompts are now regression tests. All 80
regression prompts pass in each mode. They no longer measure generalization.

A separate AI evaluator wrote 46 new prompts without access to the matcher.
The new matcher was frozen before reading the prompts. Each language has
11 exclusions, 6 focused requests and 6 broad requests. The two languages
include translations, so the examples are not statistically independent.

| Mode      | True positive | True negative |  FP |  FN | Recall on eligible prompts |
| --------- | ------------: | ------------: | --: | --: | -------------------------- |
| off       |             0 |            46 |   0 |   0 | not applicable             |
| preferred |             5 |            34 |   0 |   7 | 5/12 (42%)                 |
| always    |            23 |            22 |   0 |   1 | 23/24 (96%)                |

The strict check fails for English preferred, Russian preferred and Russian
always. Examples with a second deliverable but no second imperative are
particularly easy to miss. Zero false starts in this sample does not establish
safety outside the sample. Do not change the default based on these results.

## Stage 51: acceptance audit of 513da5f6

**Keep #82 open.** This checks the implementation against the issue, not just
against the default test command. Evidence below is local. No real provider,
remote host, daemon, or arbitrary side-effect deduplication is assumed.

1. **Creation and dispatch — contract differs.** The first claim precedes
   start and dispatch. The parent publishes immutable numbered JSON records,
   not a versioned physical NDJSON stream with a separate `run_created`.
   Agree on the format or implement migration and torn-tail recovery before
   claiming conformance. Do not reinterpret existing files as NDJSON.
2. **Identity and replay — partial.** Checkpoint and nested tests cover
   explicit IDs, joins, changed requests, immutable definitions and replay
   before runner acquisition. Nested request comparison uses JSON member
   order (`workflow-worker-thread.mjs`), unlike schema comparison. Reordered
   object keys can reject an otherwise equivalent nested invocation.
3. **Authority — tested locally.** Lease, approval, owner-boundary and plan
   tests cover competing writers, stale epochs, revisions, single-use decisions
   and historical task IDs. Reload tickets require opt-in and a matching live
   session. After a process exit, use trusted resume, not automatic execution.
4. **Sequence and parallelism — partial.** Plan and checkpoint tests cover
   phase barriers, draining siblings, replay and stable result order. They do
   not exercise a real crash at every scheduler or response boundary.
5. **Accounting — tested locally.** Usage, schema and cap tests distinguish
   exact totals from lower bounds. Retries count against the dispatch cap.
   Work before settlement can repeat. Do not promise exact external billing.
6. **Process windows — partial.** Intent, assignment, submission and verified
   child completion have fixture coverage. Missing proof stops adoption; it
   does not prove that a stale pane was fenced. Exercise real crashes on both
   sides of pane creation, assignment and command submission before release.
7. **JavaScript ordering — partial.** Tests cover concurrent awaits, races,
   one nested level, returned errors, cancellation and schema exhaustion.
   Agent results use journal order and nested returns use boundary checks.
   A thrown runner exception stops the durable worker instead of replaying
   a worker-visible rejection. Do not treat interruption as a settled error.
8. **Results and delivery — partial.** The delivery tests recover individual
   and grouped intents after writer exit. A send before receipt can repeat.
   A missing group record cannot be inferred from the transcript alone.
9. **Storage — partial.** Fault tests cover unsafe paths, corrupt records,
   quota, ENOSPC and interrupted publication. Cleanup applies to old temporary
   files only. Committed history is retained; there is no automatic eviction.
10. **Legacy behavior — regression tested.** Non-checkpointed script and
    named calls do not require operation IDs. Keep this path opt-in for durability.
11. **Release matrix — incomplete.** See the stage 51 measurements below.
    The local Zellij version is not the CI pin. Do not infer release readiness
    from a passing default suite.

### Stage 52: nested identity follow-up

The worker and parent now compare nested JSON requests with sorted object
keys, without changing the child input. Arrays stay ordered. Initial replay
of an older unsorted journal still requires the original key order because
that journal contains only the old digest. Result comparisons remain exact.

### Cross-cutting checks

- `workflow-checkpoint.ts` reads at most three validated checkpoint hints from
  the last 128 branch entries. Reminder scans stop at 128 directory entries
  or 256 KiB. Hints do not authorize resume. Normal reads enforce exact record
  schemas and 4 MiB per record, 64 MiB per run. These are storage limits, not
  a guarantee about memory used to construct an oversized input.
- `workflow-worker.ts` commits a new result before posting its RPC reply.
  `workflow-tool.ts` reads saved status and results from the journal, not a
  delivery receipt. The implementation maintains a leased projection; it does
  not reread the physical prefix on every RPC as the issue describes.
- `workflow-eager.ts` checks interactive origin, child context, busy state,
  slash commands and text exclusions before routing. Launch exceptions show
  the cause and `/workflow-plan create <task>`. A missing receipt reports
  `routing_unconfirmed`. The matcher tests do not prove these lifecycle guards.

### Stage 51 measurements

Isolated source archives at `513da5f6` used Pi 1.2.0 (minimum) and 1.11.0
(registry latest at audit time). Both passed offline extension loading, type
checks and the default suite (3,761 passed, 16 skipped per SDK, two workers).
The isolated terminal E2E suite passed 52/52 with Pi 1.2.0.

Node 26.2.0, macOS. On the development SDK, packed-package smoke passed
12/12, isolated tmux 3.8a passed 13/13 and isolated Zellij 0.46.2 passed
15/15. The strict routing check failed 3 of 16 tests: preferred missed 3
English and 4 Russian requests; always missed 1 Russian request. There were
no false starts. Keep routing off by default. The host starts the plan only
on the supported input path; model-policy receipts are not host enforcement.

### Stage 62: process-exit matrix

The storage suite now tests six publication boundaries in separate writer
processes: creation, operation start, dispatch, usage observation, result and
terminal outcome. Each writer exits during a partial write, before linking,
after linking or after directory sync. The reader verifies that all previously
published bytes survive. A start without a dispatch costs no attempt. An
interrupted dispatch counts as an attempt and yields lower-bound accounting.
An observed sample survives retry only if published. Completed results are
reused even if the terminal record was not published. These 24 scenarios
cover process exits, not device power loss.

### Stage 60: creation and physical record order

New runs use version 2 segmented NDJSON. The first immutable slot contains
`run_created` and the claim in that order. The first hash binds the exact
header to the definition and the directory identity. The parent syncs the
slot and directory before dispatch. Later slots each hold one complete line.
Concatenate slots by ascending number. Reject gaps, unexpected lines,
malformed UTF-8, missing line endings and digest mismatches. No second log
or migration is required. Earlier runs retain the old format.

The storage fault suite interrupts scratch writes before publication. A torn
scratch file is not authoritative. A damaged published slot is corruption,
not permission to truncate or discard a possibly committed model result.
This is a segmented stream, not an in-place append to one file.

### Stage 59: dispatch limit during a live claim

The lease wrapper copied a getter and froze the attempt count at claim time.
The worker now reads the live count before every dispatch. The cap suite
uses a two-attempt limit and checks sequential calls, parallel calls and
schema retries across two claims. A separate case recovers a submitted child
at the cap without a third dispatch.

### Stage 57: Zellij launch recovery

Run `npm run test:zellij -- -t 'workflow parent exit'`. Each case uses a
separate background session and the same writer fixture as the tmux suite.
The writer exits before or after recording pane assignment, before sending
the command, or after the CLI accepts the text or Enter. The first four cases
must not start Pi. The last case must recover and replay the saved output
with one fixture start. No recovery may invoke the runner again. This is
local coverage on Zellij 0.46.2. Stage 61 repeated the suite with the
CI-pinned Linux 0.44.3 binary in a container.

### Stage 55: parent exit during real tmux launch

Run `npm run test:tmux -- -t 'workflow parent exit'`. An isolated writer
exits without unwinding the production launch stack. Each case uses a new
detached tmux socket, a private directory and a fake Pi executable.

- Before creation, after creation but before recording the pane, and after
  assignment: recovery refuses a second launch. No child starts.
- After recording submission but before sending text, and after sending text
  but before Enter: the journal cannot prove execution. Recovery stops after
  bounded checks. It does not send Enter or retry the model call.
- After Enter: recovery adopts either a completed turn or a live child held
  until the new owner records its turn. Replay returns the same output. Both
  cases retain one attempt and report lower-bound usage.

The test harness removes its own server. These checks do not establish
provider billing or behavior on other multiplexers.

### Stage 56: child death and pane reuse

The same suite kills the fake Pi child after it writes a usage sample.
The surviving wrapper records a process-exit error. Recovery and replay
return null with one error, one attempt and seven output tokens marked as a
lower bound, even after the pane closes. A separate test replaces the shell
after the launch text but before Enter. The new process has the same tmux
pane ID. Recovery refuses to retry, leaves its PID unchanged and sends it
no bytes. Refusal protects the replacement; it is not stale-pane cleanup.

### Stage 54: terminal rejections

A runner can explicitly certify a terminal rejection with
`WorkflowAgentRejection`. Checkpoint tests cover caught, uncaught and joined
rejections, a concurrent schema call, an interruption and a late abort.
Unmarked exceptions remain retryable interruptions. This does not infer
settlement from a failed launch, storage error or missing process evidence.

### Stage 53: compound requests

The stage 29 holdout is now regression coverage. The matcher recognizes
additional follow-up verbs and a limited set of second deliverables. A
conjunction alone does not authorize a launch. The default is still off.

A separate evaluator supplied 28 new synthetic prompts without seeing the
matcher. Before tuning on them, preferred recognized 7/8 broad requests and
always recognized 16/16 eligible requests. Neither mode started excluded work.
Preferred missed a Russian request for an import command and documentation.
After adding that follow-up verb, all 165 prompts pass in all three modes.
The tests allow no known misses. This is regression evidence, not an estimate
of production accuracy or a reason to enable routing by default.

## Acceptance evidence

| Gate                             | Local evidence                                                                              | What is missing                                                                    |
| -------------------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Write before dispatch            | New runs atomically publish run_created and claim before start and dispatch.                | Legacy runs retain the earlier single-record JSON format.                          |
| Replay and accounting            | Tests cover stable IDs, joined calls, failed attempts, retries and lower-bound usage.       | Idempotence does not cover external work before commit.                            |
| Ownership                        | Tests exercise stale generations, epochs, approvals and revisions.                          | Local writers share a session lease. Older clients do not enforce it.              |
| Sequential and parallel recovery | Tests cover interruptions, response order, races, phase barriers and partial retry.         | No exhaustive crash injection at each publication boundary.                        |
| Process recovery                 | Real tmux and Zellij parent exits cover assignment, command submission and terminal replay. | Fake Pi child. Ambiguous evidence stops recovery. No automatic stale pane cleanup. |
| JavaScript                       | Tests cover root script changes, deletion and replay of saved child scripts.                | One child level only. Only explicitly certified thrown rejections replay.          |
| Result and delivery              | Background checkpoints recover unacknowledged individual and grouped notices.               | Older checkpoints and members without durable records cannot reconstruct a group.  |
| Storage safety                   | Tests inject partial writes, ENOSPC, sync and cleanup failures.                             | No real device power loss or exhaustive filesystem fault matrix.                   |
| Legacy scripts                   | Default suite includes existing script and named workflow tests.                            | Recheck the CI matrix at release time.                                             |

### Root and child snapshot recovery

Run `npm test -- tests/workflow-root-checkpoint.test.ts`. A separate Node
process loads a root and a child from an isolated workflow directory. It
commits the first agent result and exits during the second call. The test
removes both source files before another process resumes. Only the unfinished
call can run again. The test checks output, attempts and known token counts.
The agent is a fixture. Separate tests use a simulated Pi confirmation dialog.

### Session writer checks

Run `npm test -- tests/workflow-lease.test.ts`. Two Node processes wait for
a start signal and then try to resume work in one session. The winner keeps
the lock until both processes have reported their results. The test requires
one winner, one refusal and no epoch change for the losing run. It covers
both the same checkpoint and different checkpoints in one session.

The eight lease tests passed locally on Node 22.23.2, 24.15.0 and 26.2.0.
The first run on Node 22 exposed a race during exclusive lock acquisition.
The lease now reserves a writer with `BEGIN IMMEDIATE`. The tests use local
storage. They do not establish lock behavior on network file systems.

### Storage failure checks

Run `npm test -- tests/workflow-storage-faults.test.ts`. The tests inject
write, sync, link and scratch cleanup errors without filling a real disk.
They also check that a failed approval write does not consume the request.

A separate Node process exits at one of four points during its second result
write: after a partial scratch write, before the link, after the link, or after
the directory sync. The reader checks the original record bytes and usage.
It retries only an unpublished result. After publication, the reader reuses
the result. A visible link before directory sync does not prove that the
record would survive power loss. These tests cover process exit only.

### Group delivery after a writer exits

Run `npm test -- tests/workflow-delivery.test.ts`. A separate Node process
uses a temporary home and writes three group members. It saves one result,
cancels one member and leaves the third running. It exits with code 77 before
it releases the claims or publishes any notice. The next owner must send one
group manifest, keep the three statuses distinct and retain the saved result.
A later owner must not send the group again after it finds the receipt.

This test uses a real writer process and a simulated Pi transcript. It does
not test power loss, a real provider, or a terminal multiplexer crash.

## Local integration snapshot

Node 26.2.0, Pi SDK 1.5.0. The default test command excludes the real
multiplexer and terminal suites. These separate checks used isolated sessions.

- Packed tarball import checks: 12 passed. Real tmux 3.8a: 13 passed.
- Terminal E2E: 52 passed with the development SDK. See the minimum SDK run below.
- Stage 30: Zellij 0.46.2 passed all 14 real CLI tests. In the earlier run,
  11 failed. A detached session could list no initial shell yet, or acknowledge
  a new tab while the welcome plugin was floating without creating a tab.
  The adapter now waits for a terminal baseline and uses a directionless
  pane when a startup plugin floats. A padded client header is accepted.
  The suite does not retry pane creation or raise the test timeout. This is
  local evidence for 0.46.2, not a run on CI's pinned Linux 0.44.3.
- Stage 31: Zellij 0.46.2 passed 15/15, including asynchronous launch command
  delivery. The adapter uses asynchronous CLI calls for pane allocation, writes
  the command once and checks cancellation before Enter. Allocations for the
  same session are serialized on the adapter. An isolated unit test checks
  overlap across two sessions.
- Stage 33: Zellij cancellation records intent before requesting an asynchronous
  pane close. Concurrent closes share one request per session and terminal ID.
  Failed launches await cleanup without blocking the event loop. A close is
  best effort, not proof of process exit. Missing sessions and plugin IDs
  never target the ambient terminal. Manual key operations remain synchronous.

## Stage 32: local SDK matrix

Tested commit `02725265` in isolated snapshots on macOS, Node 26.2.0.
Each snapshot used the same version of pi-agent-core, pi-ai, pi-coding-agent
and pi-tui. Pi 1.11.0 was the registry's latest version at the time of the run.
No project dependency pins changed.

| Pi SDK          | Offline extension load | Type check | Default suite            | Terminal E2E |
| --------------- | ---------------------- | ---------- | ------------------------ | ------------ |
| 1.2.0 (minimum) | pass                   | pass       | 3,665 passed, 16 skipped | 52 passed    |
| 1.11.0          | pass                   | pass       | 3,665 passed, 16 skipped | not run      |

The load check verified the Pi version and the extension's `--workflow-eager`
flag in offline help. Tests used two workers. The minimum terminal run used
the snapshot's Pi executable and the repository's fixture provider. These
runs do not replace Linux CI with its pinned Zellij build or the strict
routing gate. Keep automatic routing off by default.
