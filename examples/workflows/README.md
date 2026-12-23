# Bundled workflow examples

These trusted `.mjs` scripts are included in the `pi-subagentura` npm package.
They demonstrate reusable workflow structure and provide practical planning and
conversion flows.

## Running an example

From a repository checkout, start Pi with the extension and ask the parent to
read an example and pass its complete source to the `workflow` tool:

```text
pi -e . --orchestrator
Run examples/workflows/ralplan-consensus.mjs with idea="review src/auth.ts" and maxIterations=2.
```

The equivalent agent-tool payload is:

```js
workflow({
  script: "<contents of examples/workflows/ralplan-consensus.mjs>",
  args: {
    idea: "Review src/auth.ts and produce an implementation plan",
    maxIterations: 2,
    artifactsDir: "plans",
  },
});
```

To reuse a script by name, pass the same source to `save_workflow` once, then
run it with `workflow({ name, args })` or select it with `/workflows`.

All bundled examples accept either an args object or its JSON-string form. JSON
strings are useful when another tool boundary serializes the payload:

```js
workflow({
  name: "ralplan-consensus",
  args: '{"idea":"Review src/auth.ts","maxIterations":2}',
});
```

## Background completion

Background workflows default to `completionPolicy: "each"`. The workflow
aggregate emits one TUI-only terminal notice and, when the parent is safely
ready, one compact `get_workflow_result` selector. Internal workflow-owned
agents report through workflow progress and never publish direct completion
notices or manifests. Independent terminal results that arrive while the
parent is busy coalesce into a safe-idle continuation.

Use `completionPolicy: "group"` only with a caller-declared shared
`completionGroupId` for related top-level background work. Same-turn launch and
task text never infer membership. Named groups are advanced cross-call control
and seal when the spawning parent turn settles. See [coordinated completion](../../README.md#coordinated-completion-delivery)
for delivery behavior.
Human input takes priority, successful terminal retrieval consumes pending
automatic delivery, and an entirely consumed group creates no turn. Jobs and
results remain scoped to the current parent session.

Parent-session consumption receipts are preferred; when unavailable, a private
session-scoped append-only fallback ledger is read from fixed snapshots in
bounded chunks and line buffers. It has no fixed disk-size bound during a
prolonged outage; truncating it could resurrect results already collected when
parent entries become available again. The parent-model channel is not exactly
once: a crash after synchronous `sendMessage` dispatch can replay a manifest,
so delivery is at-least-once.

## Authoring guidance

Write raw JavaScript without fences. Include a top-level pure-literal
`export const meta = { name, description, phases? }` statement; helper
declarations may appear before or after it. Do not use TypeScript, imports,
`require`, filesystem APIs, `Date.now()`, `Math.random()`, or argless `new Date()`.
Ambient authoring types are published at `pi-subagentura/workflow`. The runtime
exposes `agent`, `parallel`, `pipeline`, `workflow`, `phase`, `log`, `args`,
immutable parent `cwd`, `budget`, `console`, and guarded `Date`/`Math`.

Use a workflow only for decomposable multi-agent work. Pass thunks to
`parallel()`; `pipeline()` streams each item through every stage independently.
Call `phase()` at real group transitions: later agents inherit that phase unless
their options explicitly override it. Give agents unique short labels and enough
context and paths to work independently, handle `null` failures, and use a final
synthesis agent when the result must be coherent.

Schemas must use the runtime's plain JSON Schema subset. In-process agents use
native structured output; process-isolated agents fall back to textual JSON
extraction and validation. Workflow snapshots retain the latest 50 per-agent
records, while `/workflow-tree` displays the latest 20 and reports omissions.

## Planning workflows

### `ralplan-consensus.mjs`

A Planner → Architect → Critic loop that asks agents to write review artifacts
and a final plan.

| Argument        | Required | Meaning                               |
| --------------- | -------- | ------------------------------------- |
| `idea`          | yes      | Planning problem                      |
| `maxIterations` | no       | Positive iteration cap; defaults to 3 |
| `artifactsDir`  | no       | Output directory; defaults to `plans` |

### `ralplan-occ.mjs`

An OCC-style RALPLAN flow with a short-prompt gate, deliberate-mode checks,
per-reviewer model routing, and explicit approval markers. It never executes
the resulting plan.

| Argument             | Required | Meaning                                                   |
| -------------------- | -------- | --------------------------------------------------------- |
| `idea`               | yes      | Planning problem                                          |
| `deliberate`         | no       | `true`, `false`, or `"auto"` risk-triggered mode          |
| `maxIterations`      | no       | Iteration cap from 1 to 5; defaults to 5                  |
| `artifactsDir`       | no       | Final-plan directory; defaults to `.omc/plans`            |
| `draftsDir`          | no       | Draft directory; defaults to `.omc/drafts`                |
| `planName`           | no       | Final plan basename; defaults to `ralplan`                |
| `architectModel`     | no       | Model id passed to the Architect `agent()` call           |
| `criticModel`        | no       | Model id passed to the Critic `agent()` call              |
| `executeOnConsensus` | no       | Changes the reported approval status; never executes code |

### `ralplan-from-skill.mjs`

A self-contained RALPLAN workflow example with role prompts inlined from the upstream skill.

| Argument        | Required | Meaning                                        |
| --------------- | -------- | ---------------------------------------------- |
| `idea`          | yes      | Planning problem                               |
| `workingDir`    | yes      | Absolute project directory                     |
| `specPath`      | no       | Optional spec file                             |
| `planName`      | no       | Plan filename without extension                |
| `deliberate`    | no       | Boolean override; otherwise inferred from idea |
| `maxIterations` | no       | Positive iteration cap; defaults to 5          |

## Converter workflows

### `skill-to-workflow.mjs`

Converts a small Pi skill into a self-contained workflow:

```js
workflow({
  script: "<contents of examples/workflows/skill-to-workflow.mjs>",
  args: {
    skillPath: "/absolute/path/to/my-skill",
    outputPath: "/absolute/path/to/generated-flow.mjs",
  },
});
```

### `package-to-skill.mjs`

Distills a Pi extension package into an installable skill:

```js
workflow({
  script: "<contents of examples/workflows/package-to-skill.mjs>",
  args: {
    sourcePath: "/absolute/path/to/package",
    skillDir: "/absolute/path/to/generated-skill",
    packageName: "my-generated-skill",
    packageVersion: "1.0.0",
  },
});
```

Both converters delegate filesystem inspection and writes to agents because
the workflow VM does not expose Node filesystem APIs. Their generated workflow
source is parsed in the test suite before it is accepted.

## Limitations

- Scripts are trusted JavaScript, not untrusted-input sandboxes.
- Workflow jobs are async by default and live only for the current parent
  session. Reload, resume, quit, and new-session transitions cancel them.
- Process-isolated agents require tmux or Zellij; otherwise the runtime falls
  back to in-process execution.
- Interactive user-question pauses are represented by pending-approval output;
  a workflow cannot suspend and later resume at an `AskUserQuestion` checkpoint.
- File-writing examples depend on the delegated agents having appropriate read
  and write tools and permissions.
- Model overrides must name models configured in the active Pi installation.

## Verified delivery (named profiles)

`deliver.mjs` is a deliberately small staged delivery workflow. Define three
named profiles (`analyst`, `worker`, `reviewer`) using the named-agents
configuration and select a different model for the reviewer. The worker needs
tools to implement and locally commit; the reviewer needs a way to inspect the
candidate by SHA (for example a trusted read-only Git tool). If the reviewer
uses unrestricted bash for Git inspection, read-only behavior is a prompt
constraint, not enforcement. Run only in a disposable, trusted checkout.

For example, create `~/.pi/agent/agents/analyst.md` with the following contents,
and similarly create `worker.md` and `reviewer.md` with their respective
names, instructions, allowed tools and exact available model IDs:

```markdown
---
name: analyst
description: Scope and risk assessment
tools: [read, grep, find, ls]
---

Identify the minimal change and any unresolved product decisions. Do not edit.
```

1. Run with `args: { task: "..." }`. Triage and implementation return
   `needs-human` with `nextArgs`; the model cannot certify its own checks.
2. From the trusted caller, run the repository's approved test command against
   the clean committed candidate. For example, from that checkout run
   `node /path/to/examples/workflows/delivery/verify.mjs npm test`.
   The helper runs the real command without a shell and emits a receipt for the
   HEAD it checked. It rejects dirty or changed HEAD and marks timeouts or
   abnormal exits unconfirmed. It does not sandbox untrusted code.
3. Re-run the same workflow with the returned `nextArgs`, plus the actual
   `candidate` SHA and `verification` receipt. A failed or missing check never
   reaches review; a passing check triggers an independent review of that SHA.
4. If review finds a defect, confirm the checkout is clean and HEAD still matches
   the verified SHA. Run the workflow with the returned `fix` stage `nextArgs`
   for one repair. Reject the original baseline and the reviewed SHA. Run the verifier
   again on the new candidate and use the new receipt with the returned
   `nextArgs`. The prior SHA cannot certify the fix.

The caller owns the state and evidence (use trusted CI receipts in production);
the example only checks that the evidence is internally consistent. Never
pass a receipt generated by a model, and independently confirm the review
did not change the candidate. This is not durable state, an authenticated
attestation, or a security boundary. A completed result means an advisory
review passed for the externally verified revision, not that a PR was merged.

### One-call delivery on Pi with nested-tool support

The manual stages above remain useful if CI verification happens outside the
host. For local delivery, explicitly load the example extension. It sequences
the **same** staged workflow using in-process children, with a trusted check command executed by the
host, and does not ask a model to supply verification receipts.

Create a JSON config outside the disposable checkout, using actual model IDs
from your Pi installation:

```json
{
  "cwd": "/absolute/path/to/disposable/checkout",
  "workerModel": "provider-a/model-id",
  "reviewerModel": "provider-b/model-id",
  "check": ["npm", "test"]
}
```

Run Pi in that checkout with pi-subagentura and the example extension:

```sh
pi -e /path/to/pi-subagentura -e /path/to/examples/workflows/delivery/extension.mjs \
  --delivery-config /absolute/path/to/config.json
```

Ask Pi to call `verified_delivery({ task: "..." })` once. Its only
model-supplied input is the task; the check argv and distinct model
identities are loaded from the user-selected configuration at session start.
Requires Pi with nested tool execution support (feature-detected). Configure
the analyst, worker and reviewer profiles as above. The host requires a new
clean committed candidate, verifies it before review, and independently
checks the candidate again after each review, before any repair. A fix gets a new
verification on a different SHA; there is no second fix. Cancelled, timed-out,
dirty or mismatched checks never become success. Only successful checks plus
an advisory review can produce `completed`.

This example requires POSIX process groups and refuses to start on Windows.
The verifier locks the Git checkout during checks. Cancellation or
timeout stops the check's process group. Do not run checks that detach from
that group. If cleanup cannot be confirmed,
the lock remains under the Git directory. Discard the disposable checkout;
do not remove the lock and retry there.

This example runs checks without a shell (not a security sandbox); choose a
trusted check command and preferably keep its acceptance criteria outside the
agent-editable checkout. No persistent queue, auto-merge or deploy.
