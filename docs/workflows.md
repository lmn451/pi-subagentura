---
title: "Workflows"
keywords: [workflow, subagent, ralplan, planner, architect, critic, consensus]
---

# Workflows

This project ships several `.mjs` workflow scripts under
`examples/workflows/`. They orchestrate isolated sub-agents via the `workflow`
tool. Two are **generic converters**; the rest are **concrete instantiations**
of consensus planning pipelines.

Workflow scripts are trusted agent-authored JavaScript. The worker VM hides
accidental Node globals and disables string code generation, but it is not a
security boundary; do not feed arbitrary user-supplied JavaScript to the
workflow tool.

An in-process sub-agent orchestration context cannot invoke the `workflow` tool.
This topology is unsupported until cross-registry cancellation is implemented; see
GitHub issue [#62](https://github.com/lmn451/pi-subagentura/issues/62).

## Opt-in workflow routing

See the [release checks and routing measurements](workflow-release-gates.md).

Use `/workflow-plan create <task>` to start a durable background plan in the
current Pi session. This does not use the older `/workflow` script generator.
The launch notice gives a live job ID and a checkpoint ID. Use the latter to
check status after a restart. The plan contains one in-process task with the
original request. It does not split dependent steps into separate prompts.

For automatic routing, start Pi with `--workflow-eager preferred` or
`--workflow-eager always`. The default is `off`. These experimental modes use
a conservative English and Russian imperative matcher, not a language model.
`preferred` requires multiple actions or an explicit broad scope. `always` also
accepts a focused action. Questions, planning and wait instructions, commands,
attachments, child sessions, busy parents and active workflows stay on the
normal path. Only interactive text is eligible. Failed launches show the
reason and the manual command. They do not run the task on a second path.

If the host cannot list active tools, automatic routing uses model guidance
instead of direct execution. The extension reports `routing_observed` only
when it sees the matching plan and checkpoint accepted in that turn. This
confirms launch, not completion. Otherwise it reports `routing_unconfirmed`.
While this request is pending, the proposed checkpoint ID accepts the original
background plan once. It rejects a placeholder, different task text, a script
or a synchronous launch before creating the job. This check applies only to
that ID. It does not force the model to use the workflow tool.
Check status before a manual retry. The extension does not force execution or
use the legacy script generator in this mode. Direct `/workflow-plan create`
requires a host that can verify tool access.

## Declarative workflow plans (experimental)

Pass `plan` and `checkpointId` to the `workflow` tool instead of `script`,
`name` or `args`. Task prompts are data, not JavaScript.

```json
{
  "checkpointId": "checks-42",
  "plan": {
    "name": "review",
    "phases": [
      {
        "title": "Inspect",
        "mode": "parallel",
        "tasks": [
          {
            "id": "api",
            "prompt": "Review the API changes.",
            "isolation": "in-process"
          },
          {
            "id": "tests",
            "prompt": "Check the test coverage.",
            "isolation": "in-process"
          }
        ]
      },
      {
        "title": "Verify",
        "mode": "sequence",
        "tasks": [
          {
            "id": "verify",
            "prompt": "Run the project checks.",
            "isolation": "process"
          }
        ]
      }
    ]
  }
}
```

Phases run in order. A sequence runs one task at a time. Parallel tasks use
the existing process and in-process limits. Each task needs a unique ID across
the entire plan. Optional fields are `label` and `model`. A plan permits at most
1,000 tasks and 1 MiB of prompts. Results are an array of `{id, output}` in
declaration order. Tasks do not automatically receive earlier results.

On failure, no new tasks start. Active siblings can finish and save results.
To retry, supply the same plan and checkpoint ID with the current `resumeEpoch`.
Completed tasks do not run again. Changes other than the edits below require
a new checkpoint ID.

Use `get_workflow_status` with `workflowId: "checkpoint:checks-42"` to inspect
`plan.tasks`. Each row gives the ID, phase number (starting at 1), status and
attempt count. The status describes the latest attempt. Tasks that have not
started are pending. The status does not include task prompts or outputs.

### Edit an interrupted plan

In the original parent session and directory, get the current `runEpoch` and
`plan.revision` with `get_workflow_status`. Use the interactive command below.
The first argument is the checkpoint ID without the `checkpoint:` prefix.
Confirm each edit in Pi. The command does not start any tasks.

```text
/workflow-plan checks-42 1 1 block verify
/workflow-plan checks-42 1 2 unblock verify
/workflow-plan checks-42 1 3 skip verify
/workflow-plan checks-42 1 4 append {"title":"Audit","mode":"sequence","tasks":[{"id":"audit","prompt":"Review test coverage.","isolation":"in-process"}]}
```

The revision starts at 1 and increases after each edit. A stale version cannot
change the plan. Only tasks that have never started an attempt can change.
A blocked task prevents the plan from resuming. Skipping is permanent. The
result array omits skipped tasks, but status retains their IDs. An appended
phase cannot reuse any ID, including a skipped one.

To resume the example, set `resumeEpoch: 1` and `planRevision: 5` on the
`workflow` call. Supply the original plan, including skipped tasks, followed
by the appended phase. Keep the original budget and model. The journal stores
a digest of each appended phase, not its prompt text. An edit invalidates any
pending automatic handoff for the old revision.

### Approve plan changes and budget increases

A model can call `request_workflow_approval` for an interrupted plan. This
example requests a **new total**, not 12,000 additional output tokens:

```json
{
  "checkpointId": "checks-42",
  "runEpoch": 1,
  "planRevision": 5,
  "proposal": { "action": "budget", "budget": 12000 }
}
```

For a task, use `{"action":"block","taskId":"verify"}` or replace `block`
with `unblock` or `skip`. Only the parent user can decide. In the original Pi
session, run the command returned by the tool and check the change before
confirming. Alternatively, request and confirm a budget increase directly:

```text
/workflow-plan checks-42 1 5 review <requestId>
/workflow-plan checks-42 1 5 budget 12000
```

These commands are alternatives. Each decision consumes its request once.
A refusal leaves the revision unchanged. Approval increases the revision
and invalidates other pending requests for the old revision. If a directory
sync fails, check the saved decision before you try again. A visible approval
or refusal already consumes the request. Neither decision
starts work. Read `budgetTotal`, `approvals` and `plan.revision` from status.
Resume with the approved total and current revision. Saved usage still counts.

Requests cannot transfer to a new run epoch, owner generation or host policy.
After a reload, submit a new request if needed. Each run permits 64 requests;
after the first 32, only the user command can create more. Appending phases
requires the direct command with the full phase. Checkpoints created without
a saved budget cannot increase it.

## Flow: owner sessions and consultations (experimental)

In a trusted project workflow, return one `flow()` call at the root. Give the
`workflow` tool a new `checkpointId` per task, for example `refund-17`. Use
that ID in the arguments too. Define the named agents first. By default,
owners, checkers and gate transfers run as fresh in-process agents with their
profile's model, instructions and tool restrictions. No existing session is
reused unless you pin the owner.

```js
export const meta = { name: "refund", description: "Check a partial refund" };
const task = {
  id: args.id,
  version: "refund-v1",
  goal: args.goal,
  acceptance: "Displayed refund, payment record and remaining balance agree.",
  owner: { role: "returns", profile: "returns" },
};
// The project chooses the route, not a model response.
if (args.change === "copy") {
  task.gate = {
    questions: [
      {
        id: "copy",
        question: "Which term should the label use?",
        options: ["Refund", "Credit"],
      },
    ],
    timeoutMs: 3_600_000,
  };
} else if (args.change === "adjust") {
  task.checks = [
    { role: "payments", profile: "payments" },
    { role: "risk", profile: "risk" },
  ];
  task.maxCorrections = 2;
  task.gate = {
    questions: [
      {
        id: "discount",
        question: "Which discount rule applies?",
        options: ["Prorate across items", "Apply to eligible items only"],
      },
    ],
    timeoutMs: 3_600_000,
    transfer: {
      role: "merchant",
      profile: "merchant",
      reason: "Needs merchant approval",
    },
  };
}
return await flow(task);
```

Use `args: {id:'refund-17', change:'copy', goal:'Fix the refund label'}` for
one owner with a human gate, or `{id:'refund-18', change:'adjust', goal:'...'}`
for two checkers and a gate. Omit `change` for one owner without a gate.

`checks` accepts 1 to 4 roles. All roles and profiles must be distinct from
each other and from the owner. All checks must approve. `checks` and
`consultation` are mutually exclusive. Top-level `maxCorrections` is 0 to 8
and defaults to 2; a legacy `consultation` keeps its own required
`maxCorrections` and conflicts with the top-level field. Owner modes are
unchanged.

Optional `gate` has `questions` (`{id, question, options}`), `timeoutMs` and
optional `transfer` (`{role, profile, reason}`). Enable a gate per task in the
script; the host does not infer it. A gate starts after the final successful
check, or directly after owner work when there are no checks. Grouped
completion is incompatible with a human gate.

The owner returns JSON with `operation`, a new `revision` identifier and
`output`. Each checker echoes its operation and the proposal revision, then
returns `verdict` (`approved` or `changes`) and `feedback`. A correction
returns to the original role with the proposal and feedback. Checkers never
take ownership. Revision labels correlate replies; they do not verify
filesystem contents. Use trusted read-only tools for independent checkers.

Call `get_workflow_status` with `workflowId: "checkpoint:refund-17"`. The
`flow` summary lists the owner, version, pending assignment, gate and step
outcomes. Status omits proposals, gate answers, prompts and transcripts.
Use `get_workflow_result` for the final output. A finished workflow can
report a **blocked** task. Invalid or
stale replies, agent failures, exhausted corrections, rejected gates and
expired gates do not approve an output.

### Human gates

A pending gate waits without dispatching more agents. Only the parent user in
the parent session can decide it. Run:

```text
/workflow-plan <checkpointId> <epoch> gate <gateId>
```

Inspect the exact proposal in the parent gate UI and answer every question.
Ask about facts or rules, such as the discount basis, independently of the
final action. Answers do not approve or reject the proposal. Choose the
final action separately: `approve`, `reject`, `changes` or `transfer`.
`transfer` is allowed only when the gate policy sets it. `approve` accepts the
output. `reject` blocks the task. `changes` returns to the owner unless the
correction limit is reached. `transfer` starts a new owner generation and a
fresh conversation. On changes or transfer, the owner receives the brief,
last proposal, all approving reviewers' feedback separately from gate feedback,
and prior decisions, not the previous conversation. The gate deadline is
enforced on resume; no background timer or remote service watches it. The
parent command and decision are saved. Then resume with:

```text
/workflow-plan resume <checkpointId> <epoch> [JSON args]
```

Use the original JSON arguments. Resume with the original script, arguments,
session, directory and budget. Recorded checks and decisions are reused. An
interrupted dispatch without a result is **uncertain**: inspect the work before
starting a new task. Flow does not retry it automatically. Do not mix Flow and
other agent or nested workflow calls in one run. Cancellation with the current
epoch is permanent.

### Compare flow versions

Use `/workflow-plan metrics <checkpointId> ...` in the current parent session
with up to 32 checkpoints. It groups checkpoints by flow version and compares
two versions. It reports work and queue time; overlapping operations and waits
are summed, not merged. `unknown` counts missing or invalid timestamps. It also
reports rework, failed checks and human waits. Output omits prompts, outputs,
flow IDs and checkpoint IDs.

### Pin the owner to a conversation

Set `owner.assignment` in the task above. Omit it for a fresh conversation
on each turn. Checkers always start fresh.

- `{mode: "create"}` starts a conversation. Save the returned `instanceId`.
- `{mode: "require", instanceId}` continues that conversation. If it is gone,
  the task stops with `instance_missing`. It does not start a replacement.
- `{mode: "prefer", instanceId}` permits one new conversation if the original
  is missing. The result includes the new ID.
- `{mode: "reassign", instanceId, onMissing: backupId}` permits only that
  specific backup. Set this policy before starting the task. If both are
  missing, the task stops. A replacement receives the brief, last proposal
  and feedback, not the previous conversation. Check `ownerGeneration` and
  the `missing` event in the history. Uncertain work never triggers transfer.

Use a different checkpoint and task ID for each request. Turns for the same
instance wait in arrival order. Other instances can run independently.
Only reuse a conversation for tasks that can share all prior messages.
The parent keeps up to 32 conversations in memory, with up to 64 outstanding
turns each. A restart loses the conversations, not the checkpoint results.
The workspace, named profile and launch settings must match. A changed
binding is an error, not permission to switch agents.

## Manual recovery for text workflows (experimental)

Set `checkpointId` on the `workflow` tool call, for example `review-42`.
Use a new ID for each new run. Give each text agent a stable ID:

```js
export const meta = { name: "review", description: "Review a change" };
const notes = await agent(args.prompt, {
  id: "review",
  isolation: "in-process",
});
return await agent("Summarize: " + notes, {
  id: "summary",
  isolation: "in-process",
});
```

After interruption, call the tool again with the same checkpoint ID, script,
JSON arguments, budget and parent model in the same Pi session and working
directory. The new job starts the script from the beginning. It reuses saved
text and token counts in order. Interrupted or failed calls can run again,
including their side effects.

Each dispatch gets an attempt number for that operation. A retry gets the
next number. Replay and duplicate calls do not start new attempts. The run
reports the dispatch count in `usage.attempts`. It counts the last saved usage
of each attempt once, including failed attempts. The output budget includes
these tokens. Replayed responses show the budget as it was at each response.

- `usage.completeness: "exact"` means all attempts have final usage reports.
- `"lower_bound"` means the total is a minimum. An interruption can hide
  provider work. Failed attempts, missing final reports and checkpoints from
  earlier versions also cause this label. Cost estimates remain estimates.

A changed definition or request stops replay. A different session or directory
starts independent work. Automatic recovery is off by default.

### Recovery of completion notices

For a new background checkpoint with individual notifications (`completionPolicy:
"each"`), the parent saves the job ID in the same record as the final result
or explicit cancellation. A private index under `~/.pi-subagentura/workflow-notices/`
locates that record even if the session did not save the launch message.

At startup, reload or resume in the same session and directory, the parent
checks for a delivery receipt. If it finds none, it queues the notice again
through the completion coordinator. This does not run the workflow again.
The notice references `checkpoint:<id>` and contains no result text. A crash
after dispatch but before the receipt can produce a duplicate. Reading the
saved result does not erase it.

For `completionPolicy: "group"`, each background checkpoint records the group
and job IDs before dispatch. Recovery rebuilds membership before it releases
successful results. It skips members with receipts and retains the group ID.
A running member holds its group until completion or a later recovery check.
A stopped attempt without a terminal result is reported as interrupted, not
successful. The run remains available for manual recovery. Errors can bypass
the group barrier as in live delivery. Use a new group ID for a new batch.

If an indexed checkpoint cannot be read, Pi defers recovered groups rather
than send a partial success notice. Independent notices can still be sent.
After restoring access to the checkpoint, reload the original session to retry.
A successful check of a different group does not release a deferred group.

This path does not reconstruct members without durable checkpoints, inline
results or checkpoints created before the relevant notification records were
introduced. Individual interrupted runs without a terminal result have no
completion notice.

### Recovery reminder

After startup, reload or resume, the next interactive turn can include one
private context note for interrupted workflows. The extension checks up to
three recent checkpoint references from the last 128 branch entries. It reads
only checkpoints from the current session and working directory. Each check
skips directories with 128 or more entries or over 256 KiB of journal records.

The note contains IDs, versions, usage and task counts, not task text or
outputs. It does not start work, approve requests or consume results. Use
`get_workflow_status` for an explicit check, including for larger journals.

### Optional recovery on reload

Set `PI_SUBAGENTURA_WORKFLOW_RESUME=reload` before starting Pi to allow
same-process recovery on reload or resume. Use this only for trusted scripts
whose interrupted calls can safely repeat. The host records this permission
on each eligible claim. A workflow cannot enable it through a tool parameter.

Only running background checkpoints with individual completion notices and
no recorded process launches are eligible. The new owner must use the same
Pi session, real working directory and model. The handoff expires after 30
seconds. Recovery checks the saved epoch and waits for the old job to settle.
An automatic handoff has one opportunity to run. If permission changes, the
model differs or the old writer is still active, use manual recovery later.
A later reload does not retry a rejected handoff.

For automatic handoff, the root script and arguments come from the previous
owner’s memory, not the saved file. After a quit or crash, use manual recovery. A new or forked session
cannot resume the previous session's work.

After a restart, use the returned `durableId` (for example, `checkpoint:review-42`)
as `workflowId` in
`get_workflow_status` or `get_workflow_result`. These calls read the saved
state immediately. They do not start the script, wait for a live job or consume
a completion notice. The result is text or serialized JSON.

For a manual retry, set `resumeEpoch` on the `workflow` call to the `runEpoch`
from status. Supply the same checkpoint ID and original inputs. This check
prevents a delayed retry from starting a new run or taking over a newer
attempt. It rejects active, missing and terminal checkpoints. Omitting
`resumeEpoch` keeps the original create-or-replay behavior. Background jobs
return `started` only after the writer has claimed the checkpoint or verified
a completed run for replay.

A failed or abandoned run is `interrupted`. To cancel it, pass that ID and the current
`runEpoch` from status to `cancel_workflow`. Cancellation is permanent. To
stop a live job, use its original workflow ID. Explicit cancellation prevents
recovery even if a runner has not stopped yet. Shutdown or loss of a session
alone does not cancel the saved run. Older checkpoints need a
manual replay with their original inputs before inspection.

### One writer process per session

One process at a time can write checkpoints for a Pi session in a given real
working directory. Concurrent jobs in that process share the lease. Another
process can read status and results but cannot start, resume, cancel, change
a plan or recover notices in that namespace until the last writer closes.
A failed claim does not start a model call. Retry after the owner exits.

The lease uses Node's built-in SQLite support for a local file lock only.
The lock file contains no workflow data. Do not remove or replace the file.
The operating system releases the lock on process exit. Use local storage
with working file locks. Older extensions do not respect the new lease.

Keep each checkpoint on one host in one PID namespace. Each claim increments
`runEpoch`. Only one writer can claim the next record. On Linux and macOS,
the writer saves a hash of its process start identity when available. A new
process can recover a run if the old PID is gone or its start identity has
changed. If the PID is live and either identity is missing, recovery stops.
This includes old checkpoints that only saved a PID.

If a disk write fails, restore free space and check the saved status before
retrying. A failed directory sync can leave a visible record. The writer
stops appending results and the next attempt reads the journal again. The
same parent process can recover a claim that it closed after all runners
settled, even if the release write failed. Another process must still wait
for the original PID to exit. Uncommitted calls can repeat external actions.

Concurrent calls can finish in any order. Replay releases saved responses in
that same order, including the winner of a `Promise.race`. The script must
issue the same requests in the same order. A missing expected dispatch can
stop replay after five seconds. Matching calls with the same ID share one
result and one charge. Use different IDs for independent tasks.

### Recovery of process agents

For a child in a separate process, specify `isolation: "process"` and a stable
`id`. The parent records launch intent before pane creation. It saves the pane
identity and records submission before it sends the command. The launch script
writes a unique start marker. Status includes the latest process stage for
each operation. A fallback to in-process execution is possible only before
launch intent. The journal records this as `fallback`.

After a parent crash, use the same session, directory and local session root.
Resume checks the start marker and waits for the original child or reads its
verified output. When recovery first observes the child turn, it records a
digest of the wrapper marker. Later recovery must match that digest as well
as the turn. Older recorded turns without a digest retain their original
checks. Recovery does not send another command or control a saved pane.
If ownership or submission is uncertain, recovery stops. Check the original
child before starting a new run. Missing or ambiguous evidence never permits
a second launch. A cancelled recovery stops waiting but does not kill a child
through a saved pane ID. Recovered usage is a lower bound.

### Resume a saved root script

A new JavaScript checkpoint saves the root script once, in the first claim,
before it starts work. If the original file changes or is deleted, check
`get_workflow_status` for the current epoch. In the original Pi session and
working directory, use the interactive command with the original JSON arguments:

```text
/workflow-plan resume review-42 1 {"file":"api.ts"}
```

Omit the JSON argument if the original call had no arguments. Use the original
model. Confirm only if you trust the checkpoint directory. The command uses
the stored script and original output budget. It starts a background job with
individual completion notices. It does not edit or recreate the current file.
A stale epoch, different inputs, active writer or terminal run prevents resume.

The journal stores the script without encryption. It does not add a copy of
`args` to the snapshot. Earlier checkpoints without a root snapshot still
require the original script. For declarative plans, supply the plan itself.

### Saved child workflows

Call `await workflow("review", {file: "api.ts"}, {id: "review-api"})` to run
a saved child. Give each invocation a stable ID. Repeated calls with the same
ID and inputs share one invocation. Object key order does not affect identity,
even inside arrays. Array order matters. The child sees the first caller’s key
order. Use a different ID for independent work.
Child agents still require IDs and explicit isolation. Their IDs are local to
the invocation. Only one level of nesting is supported.

The first load saves the child script in the private journal. Later calls and
replays use that copy, even if the saved file changes. Child arguments and results must be JSON values. Replay
checks invocation order and child results before returning to the caller.
Script bodies run again, but completed agent calls reuse their recorded output.

### Structured results and retries

In a checkpointed JavaScript workflow, use `schema` with a stable agent ID
and explicit isolation. The parent validates the value before saving it. Replay
returns the original JSON value, not a string. A different schema requires a
new operation ID. Object key order does not change schema identity.

A failed validation uses one of three validation attempts. The journal saves
usage and up to 4,096 characters of feedback for the next attempt. If all
three responses fail validation, the operation returns `null` and records one
error. Replay does not restart the retry loop. A process failure before a
result is saved can repeat an attempt. These rules apply to JavaScript calls,
not declarative plan tasks.

If an agent returns an error or cancellation, the JavaScript call returns
`null`. Replay restores the count and usage without calling the agent again.
The checkpoint does not store the failed response or its error message.

A custom runner can throw `WorkflowAgentRejection` to certify a final agent
rejection. The parent saves the public message (up to 4,096 UTF-16 code units)
before the script can catch it. Do not include secrets. Replay rejects the
same call without dispatch or another usage charge. Without final usage,
the checkpoint reports a lower bound. An uncaught rejection
stops the script and rejects again on resume. The built-in runner normally
returns errors instead.

An ordinary exception is not proof of settlement. It stops the run and can
lead to a retry. Missing process evidence or unverified output also stops
the run. Explicit workflow cancellation stops the whole workflow.
Declarative plan failures still stop the plan. Without a checkpoint ID, the normal
workflow rules apply. Checkpoints store unencrypted output in private files
under `~/.pi-subagentura/workflow-checkpoints/` (4 MiB per record, 64 MiB per
run). Use local storage. Committed records and results are never deleted by
the extension.

### Checkpoint format

New runs use numbered, immutable NDJSON segments. The first two lines are
`run_created` and the initial claim. Read segments in number order, not by
timestamp. The `.json` names are unchanged so older readers reject the new
format instead of treating the directory as empty. Older checkpoints keep
their original format. Do not edit, merge or remove segments. If a published
segment is damaged, recovery stops rather than repeating work.

### Host storage settings

Use a private, trusted local directory. Do not move or replace the run
directory while a writer is active. A change of directory identity stops
publication even if the session lock is still valid. Restore the original
directory and inspect the run before resuming.

- `PI_SUBAGENTURA_CHECKPOINT_MAX_BYTES` sets the per-run write limit in
  bytes (4,096 to 67,108,864). Lowering it leaves existing history readable.
  Writers reserve space for cancellation and release. If a result does not fit,
  the task can repeat on retry. Verify external effects before retrying.
- Temporary file cleanup is off by default. Set
  `PI_SUBAGENTURA_CHECKPOINT_TMP_TTL_HOURS` to a whole number of at least 24.
  After a successful claim, the writer checks at most 32 temporary files in
  that run. It only removes old, private, single-link files with the reserved
  `.workflow-<UUID>.tmp` name. Reading status never runs cleanup.

## Authoring contract

Submit raw JavaScript without markdown fences. Include a top-level pure-literal
`export const meta = { name, description, phases? }`; helper declarations may
appear before or after it. Do not use TypeScript, imports, `require`, filesystem
APIs, `Date.now()`, `Math.random()`, or argless `new Date()`. For editor support,
reference the published ambient declarations at `pi-subagentura/workflow`.

Pipeline declarations preserve each awaited stage result instead of falling
back to `any` after three stages. Inline callbacks have contextual overloads
through six stages; longer pipelines can pass an explicitly typed stage tuple
to the variadic contract. A stage must accept the previous stage's awaited
result, and pipeline result entries remain nullable when a stage fails.

Use workflows only when work decomposes into independent agents or streaming
stages. The VM globals are `agent`, `parallel`, `pipeline`, `workflow`, `phase`,
`log`, `args`, immutable `cwd` (the parent execution directory), `budget`,
`console`, and guarded `Date`/`Math`. `parallel()` takes thunks; `pipeline()`
moves each item through all stages independently without a between-stage
barrier. Use unique short labels, include enough context and relevant paths in
every agent prompt, handle `null` failures, and add a final synthesis agent when
one coherent result is required.

The optional tool `budget` must be a finite, non-negative number. A budget of
zero permits scripts that make no agent calls. A script can finish without
returning a value.

Call `phase()` at real work-group transitions. Calls to `agent()` inherit the
current phase unless `phase` is set explicitly. With `schema`, use the plain
supported JSON Schema subset. In-process agents use native structured output;
process agents use textual JSON extraction and validation as a fallback. Both
reject non-finite numbers in structured results, including nested values.

## Inventory

| File                     | Size    | Purpose                                                  |
| ------------------------ | ------- | -------------------------------------------------------- |
| `skill-to-workflow.mjs`  | 12.8 KB | Generic: convert any Pi skill → workflow script          |
| `package-to-skill.mjs`   | 11.5 KB | Generic: convert any Pi package source → pure skill      |
| `ralplan-consensus.mjs`  | 24.4 KB | Workflow re-implementation of `pi-ralplan`               |
| `ralplan-occ.mjs`        | 59.6 KB | Workflow re-implementation of oh-my-claudecode's RALPLAN |
| `ralplan-from-skill.mjs` | 28.8 KB | Demo: `skill-to-workflow` output for pi-ralplan          |

The generated skill is written to the caller-selected `skillDir`; the repository does not bundle generated skill output.

## Generic converters

Both converters are reusable building blocks. Pass them through the `workflow` tool with appropriate args.

### `skill-to-workflow.mjs`

**Input:** Path to a Pi skill directory (must contain `SKILL.md`).
**Output:** Path to write the generated `.mjs` workflow file.
**Pipeline:** Discover → Analyze → Design → Generate → Validate.

```js
workflow({
  script: readFileSync("examples/workflows/skill-to-workflow.mjs", "utf8"),
  args: {
    skillPath: "/path/to/skill-dir",
    outputPath: "/path/to/output.mjs",
  },
});
```

### `package-to-skill.mjs`

**Input:** Path to a Pi package source (with `package.json` + `pi.skills`/`pi.extensions`) and a target skill directory.
**Output:** A complete pure skill (`SKILL.md` + `prompts/<role>.md` + `README.md` + `package.json`).
**Pipeline:** Survey → Distill → Generate-and-persist (combined).

```js
workflow({
  script: readFileSync("examples/workflows/package-to-skill.mjs", "utf8"),
  args: {
    sourcePath: "/path/to/pi-package",
    skillDir: "/path/to/output-skill",
    packageName: "my-skill",
    packageVersion: "0.1.0",
  },
});
```

The combined generate-and-persist phase is intentional — see [Workflow tool pitfalls](#workflow-tool-pitfalls) below.

## Concrete workflows

### `ralplan-consensus.mjs`

Re-implements the pi-ralplan consensus pipeline as a workflow. Three isolated roles (Planner → Architect → Critic) iterate up to 5 rounds until all approve or the cap is hit.

```js
workflow({
  script: readFileSync("examples/workflows/ralplan-consensus.mjs", "utf8"),
  args: { idea: "build a CLI that diffs two directories", maxIterations: 5 },
});
```

Args:

- `idea` (required, string) — task description
- `maxIterations` (optional, default `5`) — consensus rounds
- `artifactsDir` (optional, default `"plans"`) — output directory

### `ralplan-occ.mjs`

Faithful port of oh-my-claudecode's RALPLAN skill with gate detection, deliberate mode, and planning/execution boundary. Captures the OCC UX contract as closely as the workflow runtime allows.

```js
workflow({
  script: readFileSync("examples/workflows/ralplan-occ.mjs", "utf8"),
  args: {
    idea: "migrate auth module to JWT",
    deliberate: "auto", // auto-detect high-risk substrings
    gate: true, // enable gate detection
    interactive: true, // emit [pending approval] markers
  },
});
```

**Fidelity limitations** (also documented in the script header):

- Interactive AskUserQuestion checkpoints are not supported by the workflow runtime. Substituted with `[pending approval]` log markers.
- Architect and Critic model overrides are routed through their respective `agent()` calls, but each model id must be configured in Pi.
- The workflow never executes; it always returns `pending_approval: true` and `execution_halted: true`, per OCC's planning/execution boundary.

## Workflow tool pitfalls

These are the failure modes we hit while building the converters above. Document them before designing new workflows.

### 1. Defensive args parsing

Tool callers may pass `args` as an object or as a JSON-encoded string. The TypeBox `Type.Unknown` schema does not normalize the value, so reusable scripts should accept both forms:

```js
function _parseArgs(raw) {
  if (raw == null) return {};
  if (typeof raw === "object") return raw;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }
  return {};
}
const _a = _parseArgs(args);
```

All bundled examples normalize both forms, and the behavior tests exercise each script with object and JSON-string arguments.

### 2. Structured payloads and large content

The workflow runtime's `validateSchema` (in `src/workflow-core.ts`) supports a
bounded JSON Schema subset: `type`, `enum`, `properties`, `required`,
`additionalProperties: false`, `items`, `minItems`, and `maxItems`. The
validator has no fixed 10KB ceiling: nested objects, arrays, and multi-KB string
values are validated according to that schema. Provider limits and other
resource limits are separate concerns. For large content, prefer passing
bounded metadata or a path for a later agent to read instead of repeating the
content in every structured result.

### 3. Metadata-only distillation > content passthrough

When chaining agents, don't pass large content forward. Have the upstream agent return **paths** and have the downstream agent use `read` tool to fetch fresh:

```js
// Phase 2 (distill): returns metadata
{ role: "critic", filename: "prompts/critic.md", sourcePath: "/abs/path/critic.md" }

// Phase 3 (generate): reads sourcePath, inlines content into output file
const content = await readFile(sourcePath);  // via sub-agent's read tool
```

### 4. Combine generate + write phases

When the next phase would just write the previous phase's content to disk, **merge them**. The agent reads inputs, generates output, writes files via `write` tool, and returns only a small success report:

```js
// Agent prompt:
// 1. read role prompt files from distilled.rolePrompts[i].sourcePath
// 2. write each verbatim to SKILL_DIR/prompts/<role>.md
// 3. write SKILL.md, README.md, package.json
// 4. return { valid, issues, filesWritten, totalBytes }
```

This avoided the "JSON-encoding of large file map fails" failure mode in `package-to-skill.mjs` (3rd attempt).

### 5. The runtime does not inject Node APIs

The sandbox exposes only the documented workflow helpers plus immutable `cwd`,
`console`, and guarded `Date`/`Math`. No `fs`, no `path`, no `process`. Calling
`mkdirSync` or `readFileSync` in the script body throws `ReferenceError`. String
code generation is disabled, but this VM is still a determinism aid rather than
a security boundary. All file I/O must happen in sub-agents via tools.

Workflow-visible helpers and copied argument/result data are created in the VM
realm. Host RPC functions are kept behind a private bootstrap bridge so helper
constructors do not provide an accidental route around the Date and
code-generation guards. This hardening does not make hostile JavaScript safe.

### 6. `additionalProperties: false` rejects unknown keys

The `validateSchema` function in `src/workflow-core.ts` enforces `additionalProperties: false` for object schemas. Any output key not listed in `properties` produces a validation error. Use it when an agent result must not contain undeclared keys; otherwise, extra keys are allowed.

## Round-trip: package ↔ skill ↔ workflow

The two converters form a partial round-trip:

```
Pi package source
  │
  ├──[package-to-skill]──>  Pure skill (installable)
  │                              │
  │                              ├──[skill-to-workflow]──>  Workflow script
  │                              │
  │                              └── (manual) ───────────>  Other tooling
  │
  └──[skill-to-workflow]──>  Workflow script (one-way, partial)
```

`skill-to-workflow` is one-way when the source is a full Pi package (it can only see the skill files, not the TS extension). Use `package-to-skill` first if you want a pure-skill intermediate.

## Adding a new workflow

1. Copy `examples/workflows/skill-to-workflow.mjs` or `examples/workflows/package-to-skill.mjs` as a starting template.
2. Apply pitfalls 1-6 above — they are not optional.
3. Run via `workflow({ script: readFileSync("your-script.mjs", "utf8"), args: {...}, budget: 100000 })`.
4. Budget: 50k-100k for 4-agent flows, 200k+ for 5+ agent flows or flows with large content.

## Future work

- Expand converter tests to cover malformed agent output and partial writes.
- Consider whether the examples should also be installable as named presets.

## Workflow visibility and scaling

The `workflow` tool runs scripts inside a [`Worker` thread](../src/workflow-worker-thread.mjs) that communicates progress events back to the parent via an RPC protocol. This section documents what the user sees during execution and where the gaps are.

### What the TUI shows (sync mode)

Every `agent()`, `phase()`, and `log()` call emits a progress event. The parent pipes these through `renderProgress()` and streams them as `onUpdate` calls:

```
● workflow — 4 agent(s), ⚡ 3 running, 0 tokens
  → started verify:status-token-wrong-company
  → done verify:status-token-wrong-company
  → started verify:cached-status-token
◆ phase: Sweep
● workflow — 4 agent(s), 0 running, 0 tokens
  → started sweep:ui-agents
  → started sweep:backend
  → done sweep:backend
```

**Two update modes:**

| Mode                      | How progress flows                                                           | TUI effect                                                                                                                          |
| ------------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| **Sync** (`async: false`) | `onProgress` → `onUpdate` per event                                          | Live stream in the reply; each `agent()`, `phase()`, and `log()` call fires an inline update.                                       |
| **Async** (default)       | Written to `WorkflowJobState.snapshot`; artifact poller paints footer/widget | Footer shows `⚡ N workflow(s) running`; below-editor widget shows running workflow rows with phase/agent/token/last-event summary. |

### Current visibility

#### 1. Workflow footer and widget

Async workflows are discoverable without polling tools:

```
⚡ 2 workflows running
◇ pr-review (wf_ab12): 3 agents · 2 running · 120 tokens · 5s · phase: Review — → started tests
◇ ralplan (wf_cd34): 1 agent · 1 running · 80 tokens · 1m 12s · phase: Planner — ◆ phase: Planner
```

The footer uses `subagentura-workflows`; the workflow widget uses
`subagentura-workflow-activity` and is capped to 5 rows with an overflow row.
Use `/workflow-status` for the full textual status dump, or `/workflow-tree` for an interactive drill-down overlay.

#### 2. Per-agent visibility

Workflow `agent()` calls default to process isolation. Each process-backed agent
runs in tmux, Zellij, Herdr, WezTerm, kitty, or Rex when the current Rex
context is verified and
is also shown by the interactive sub-agent widget below the editor. A recognized
but unsupported host is not replaced with another mux. In-process agents still
forward live `activeTool` / output-preview updates as workflow log events when
the underlying runner exposes them.

#### 3. Interactive drill-down overlay

Run `/workflow-tree` to open an overlay over the current session. It supports:

- `↑↓` / `j` / `k` to select a workflow
- `enter` / `→` to expand or collapse phase, latest-event, and per-agent rows
- `←` to collapse
- `c` to cancel the selected running workflow
- `q` / `esc` to close

Each workflow snapshot retains the latest 50 agent-attempt records; the overlay
displays the latest 20 and reports how many older records were omitted. These
records show phase, label, model, and status, not full tool-call history.

The overlay is keyboard-driven. Mouse-clickable controls directly on widget rows
are still deferred because widgets are intentionally passive status surfaces.

#### 4. Completion and cancellation

A raw workflow `status: "done"` means its script resolved, not that every child
completed successfully. Terminal `get_workflow_status` and `get_workflow_result`
responses expose `cancelledCount` alongside `errorCount`. Cancelled children are
counted separately from errors, even when their `agent()` result is `null`.

Resolved workflows with cancelled children use a warning presentation in results,
status, and workflow summaries. Cancelled children are reported as `cancelled`
in coordinated completion notices; whole-workflow `status: "cancelled"` and an
interrupted result wait (`wait_cancelled`) remain distinct from child cancellation.

#### 5. Remaining gaps

- Workflow widget rows are summaries, not mouse-clickable controls.
- Progress event coalescing/rate limiting is still basic.
- Per-agent rows do not include full tool-call history.

### Process isolation

By default, each `agent()` call spawns a separate `pi` process inside tmux,
Zellij, Herdr, WezTerm, kitty, or Rex when the current Rex context is verified:

```js
await agent(prompt, { label: "verify:claim-x" });
```

Ambiguous or unverifiable current-mux ownership rejects the agent attempt. A
cmux or kitty allocation that cannot be confirmed also rejects the attempt:
the terminal may already have created a window. So does a kitty launch command
whose outcome cannot be confirmed: the child may already be running. None of
these cases triggers automatic in-process fallback. Other process-isolation availability failures
retain the existing fallback, including when no native mux is installed.

Use `isolation: "in-process"` only when the workflow explicitly wants the older
in-process behavior:

```js
await agent(prompt, { isolation: "in-process", label: "quick-check" });
```

Only `"process"` and `"in-process"` are valid explicit isolation values.
An invalid value is rejected before dispatch, not treated as the default.

#### How it works

1. `launchInteractiveSubagent()` creates a pane via the multiplexer backend
2. By default (`background: true`) the pane is a detached named window — invisible in the tmux bar
3. A launch script boots `pi` in that pane with a child-specific system prompt + protocol
4. The parent polls v2 artifact events and reads immutable terminal snapshots; child session logs are used for usage accounting, not activity polling. If snapshot creation rejects the output or the parent cannot read and verify the recorded snapshot, the agent call counts as an error and returns `null`. A valid empty snapshot returns an empty string for calls without a schema. Neither case falls back to mutable staging output.

#### TUI widget rows

Running process-backed agents appear below the editor:

```
▶ verify:claim-x: read src/api/agents.js (12s ago)
▶ sweep:backend: grep webapp/rest/themis_token.py (5s ago)
```

The interactive sub-agent widget is capped to 10 rows and then shows
`… and N more`, preventing large fan-outs from pushing other TUI content away.

#### Attaching to a process agent

Use `get_interactive_subagent_status` to get attach/focus commands:

```bash
get_interactive_subagent_status(id="a1b2c3d4")
→ Pane: %42, Session: pi-subagent-a1b2c3d4
→ Attach: tmux attach -t pi-subagent-a1b2c3d4
→ Focus:  tmux select-window -t verify-claim-x-a1b2c3d4
```

The `list_subagent_artifacts` tool lists all known sub-agents (including past ones whose artifacts are still on disk). `read_subagent_artifact` reads output or events.

#### Backend support

| Backend     | `createPane` behavior                                                                                       | Available outside mux                                            |
| ----------- | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| **tmux**    | Detached named window (`background: true`) or side-by-side split (`background: false`)                      | ✅ Creates a new detached session if `process.env.TMUX` is unset |
| **zellij**  | Detached named tab                                                                                          | ✅ Creates a background session if no Zellij session is attached |
| **herdr**   | Pane in the current Herdr-managed terminal; persists its socket and stable terminal identity                | ❌ Requires Pi to run inside a Herdr pane                        |
| **wezterm** | Pane in the current attached WezTerm session; persists the socket path for later operations and rehydration | ❌ Requires an attached WezTerm pane                             |
| **none**    | Throws `NoMultiplexerAvailableError` with setup hint                                                        | N/A — falls back to in-process                                   |

### Scaling

#### Concurrency

| Agent type                                                | Default max concurrent          | Cap                                  |
| --------------------------------------------------------- | ------------------------------- | ------------------------------------ |
| Process-backed default (`isolation` unset or `"process"`) | `max(1, min(4, cpuCores - 2))`  | `MAX_TOTAL_AGENTS = 1000` (lifetime) |
| Explicit in-process (`isolation: "in-process"`)           | `max(1, min(16, cpuCores - 2))` | Same                                 |

For a typical machine (8–16 cores): ~2–4 process-backed agents run in parallel by default. The rest queue on the process semaphore. Explicit in-process fan-outs can run wider when a workflow opts into them.

#### Progress event flood

`parallel()` with many thunks (`Promise.all`) fires `agent_start` for many agents nearly simultaneously. The workflow snapshot keeps only the latest summary message for the TUI widget/status path, which limits async UI churn. Sync `onUpdate` still emits each event and may need stricter rate limiting in a future drill-down UI.

### Recommendations summary

| What                                          | Status                         |
| --------------------------------------------- | ------------------------------ |
| Workflow footer (`⚡ N workflows running`)    | Done                           |
| Workflow summary widget                       | Done                           |
| Interactive sub-agent widget row cap          | Done                           |
| Default process isolation for workflow agents | Done                           |
| Drill-down workflow UI                        | Done (`/workflow-tree`)        |
| Keyboard cancel control                       | Done (`c` in `/workflow-tree`) |
| Mouse-clickable controls for widget rows      | Deferred                       |
| Full per-agent tool-call history tree         | Deferred                       |
| Strong progress-event rate limiting           | Deferred                       |
