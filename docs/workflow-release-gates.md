# Workflow recovery: release checks for #82

**Do not enable automatic routing by default.** The local regression suite is
not a release decision. This snapshot compares the matcher at 5f437a1e with
the stage 28 candidate, then records a fresh evaluation for stage 29. No provider or production traffic was used.

## Routing measurements

Run from the repository root:

```sh
npm test -- tests/workflow-routing-gate.test.ts --disableConsoleIntercept
PI_WORKFLOW_STRICT_GATE=1 npm test -- tests/workflow-routing-gate.test.ts --disableConsoleIntercept
```

The first command requires zero false starts. It permits only the specific
known misses in the fresh holdout. The second requires zero errors on all sets.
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

## Acceptance evidence

| Gate                             | Local evidence                                                                                          | What is missing                                                                                          |
| -------------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Write before dispatch            | Claim, start and dispatch records precede the runner.                                                   | No separate run_created event. The store is numbered JSON files, not the requested physical NDJSON log.  |
| Replay and accounting            | Tests cover stable IDs, joined calls, failed attempts, retries and lower-bound usage.                   | Idempotence does not cover external work before commit.                                                  |
| Ownership                        | Tests exercise stale generations, epochs, approvals and revisions.                                      | Local writers share a session lease. Older clients do not enforce it.                                    |
| Sequential and parallel recovery | Tests cover interruptions, response order, races, phase barriers and partial retry.                     | No exhaustive crash injection at each publication boundary.                                              |
| Process recovery                 | Tests cover launch intent, assignment, submitted state, proof and terminal adoption with fake children. | Not a real child crash matrix. Ambiguous evidence stops recovery.                                        |
| JavaScript                       | Tests cover root script changes, deletion and replay of saved child scripts.                            | One child level only. Schema retries and replay of all error or cancellation outcomes are not supported. |
| Result and delivery              | Background checkpoints recover unacknowledged individual and grouped notices.                           | Older checkpoints and members without durable records cannot reconstruct a group.                        |
| Storage safety                   | Tests inject partial writes, ENOSPC, sync and cleanup failures.                                         | No real device power loss or exhaustive filesystem fault matrix.                                         |
| Legacy scripts                   | Default suite includes existing script and named workflow tests.                                        | Recheck the CI matrix at release time.                                                                   |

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
