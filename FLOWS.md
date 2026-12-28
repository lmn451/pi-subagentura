# How a request moves through pi-subagentura

Choose a **parent mode** to set the delegation policy. In Orchestrator v2, `--split` asks whether the request has independent parts. `--recursive-split` adds the same question for each part and requires `--orchestratorv2 --split`. Classifier advice is a separate opt-in. None of these settings selects a terminal backend, changes the parent model, or grants permission to edit files.

## Run two independent Pi sessions in one checkout

Install pi-subagentura. Open two terminals in the same Git checkout. To use
native interactive sub-agents, start Pi in a supported terminal multiplexer.

In terminal A, start Pi with the workflow prompt:

```bash
pi --orchestrator --name "Release notes audit"
```

Ask Pi: “Audit the release notes. Do not edit files. Report missing or incorrect
entries.” This parent can do the work, send it to a sub-agent, or run a trusted
workflow. For a background workflow, the parent reads the combined result with
`get_workflow_result`. For a background in-process job, it uses
`get_subagent_result`.

In terminal B, start Pi with the routing prompt:

```bash
pi --orchestratorv2 --name "Parser compatibility review"
```

Ask Pi: “Review the parser for compatibility. Do not edit files. Report the
findings with file references.” This parent sends the repository work to an
interactive specialist. On the native path, it checks its own list of children.
It uses a child with the necessary authority or starts one only if a complete
check shows that no child is suitable. To read the report, it gives the child
ID and turn ID from the completion reference to `read_subagent_artifact`. If a
[verified host manages the children](README.md#host-aware-interactive-agent-spawning),
the parent uses that host's controls and reports instead.

### Keep the sessions and their results separate

Each command starts a new parent. Neither parent is the child of the other.
`--name` sets only the display name. To reopen a saved parent, use
`--session <path|id>` with that parent's file or ID and the same mode flag.
Do not open the same saved session in both terminals. Do not use `--continue`
to start a second parent. It opens the most recent session in the checkout.

Each parent has its own conversation, list of children, and completion notices.
A shared directory, child name, or project routing cache does not give one
parent permission to use the other parent's children. Collect each result in
the parent that started the work. If you need one report, share the results
explicitly. Background in-process jobs and workflows do not survive parent
shutdown. See the [ownership rules](docs/ownership.md) for native children.

### Protect the shared working tree and recovery records

The two sessions use the same files, uncommitted changes, Git index, and
build outputs. Two read-only tasks can share a checkout. A writer can change
the files during a review. Do not let two sessions edit the same worktree
at the same time. Do not change branches while the other session uses the
worktree. Use separate Git worktrees for concurrent edits or for a review
that needs a fixed set of files.

The shared `.pi/subagentura-state.json` file can contain child records for
both parents. On resume, each parent reads only its own records that still
exist. If A is the only active session in its Pi process, `/new` in A can
delete the shared file. Terminal B can then lose its child list after
`/reload` even if its children stay open. In this setup, `/fork` in A
removes A's tracked child records, not B's records. Neither command recovers
a child. Use a separate Git worktree if you need separate recovery files.

## Trace a prompt to its task

Example prompt: **“Review the parser for compatibility and independently audit the release notes.”** Read from left to right. Each numbered row is one launch configuration, not a step after the previous row. The v2 paths assume a clear request, native routing, no named target, and a safe classifier description.

```text
Prompt
├─ 1  Ordinary                 → parent works or delegates → answer
├─ 2  Workflow orchestrator    → choose procedure → run workers by phase → collect results → answer
└─ Orchestrator v2             → list live children and check their responsibilities
   ├─ Without --split
   │  ├─ 3  Advisor off        → parent selects owner → handoff → result
   │  ├─ 4  Advisor optional   → clear owner? use it; unclear choice? ask advisor → resolve owner → handoff → result
   │  └─ 5  Advisor forced     → assess implicit owner choice → resolve owner → handoff → result
   └─ With --split (add --recursive-split to consider further splits)
      ├─ 6  Advisor off        → parent plans parts without classifier calls → resolve owners → handoffs → combine results
      ├─ 7  Advisor optional   → no advisor registered? use path 6; otherwise assess the whole request → follow the result below
      └─ 8  Advisor forced     → assess the whole request → follow the result below; report the problem if required advice is not available
```

| Path | Launch command                                           |
| ---- | -------------------------------------------------------- |
| 1    | `pi`                                                     |
| 2    | `pi --orchestrator`                                      |
| 3    | `pi --orchestratorv2`                                    |
| 4    | `PI_ORCHESTRATOR_ROUTER=jev pi --orchestratorv2`         |
| 5    | `pi --orchestratorv2 --force-jev`                        |
| 6    | `pi --orchestratorv2 --split`                            |
| 7    | `PI_ORCHESTRATOR_ROUTER=jev pi --orchestratorv2 --split` |
| 8    | `pi --orchestratorv2 --split --force-jev`                |

Add `--recursive-split` to any launch on paths 6–8. For example, `pi --orchestratorv2 --split --recursive-split` uses no classifier if `PI_ORCHESTRATOR_ROUTER` is unset. Adding `--force-jev` selects required advice, with or without the environment switch. On path 5, a complete registry with no eligible children needs no classification. On paths 7 and 8 with an applicable advisor, assess the whole request even with no children: **one task or several?** is separate from **who owns it?**

### Follow the whole-prompt result (paths 7 and 8 with an advisor)

```mermaid
flowchart TD
    P[Assess whole request] -->|match or no_match| O[Resolve owner from advice and current authority]
    P -->|split_uncertain| U{Recursive split enabled?}
    U -->|No| Q[Ask whether to split and wait]
    U -->|Yes| D{Parent finds independent parts?}
    D -->|Yes| B
    D -->|No| T[Reassess that scope once with a clearer description or report a blocker]
    P -->|split_needed| S{Recursive split enabled?}
    S -->|No| N[Check only the owner candidates for each part]
    N --> O
    S -->|Yes| B{Smaller scope and within limits?}
    B -->|No| X[Stop this branch without dispatch]
    B -->|Yes| A[Assess each smaller part even with no eligible children]
    A -->|split_needed| B
    A -->|split_uncertain| D
    A -->|match or no_match| O
    P & N & A -->|error or unavailable| E[Ask a specific question or report the problem]
    P & N & A -->|cancelled| C[Stop routing the request]
    P & N & A -->|state_changed| R[Check current records before a new decision]
    O -->|owner choice unresolved| W[Ask which owner and wait]
    O -->|owner resolved| H[Parent makes authorized handoff]
    H --> F[Parent collects reports and combines results]
```

**Explicit target takes a different path.** “Send the parser review to child A” → verify A and its authority → send the authorized task to A. Do not run implicit owner selection, even in forced mode. On versions with the [selected-child scope check](#4-use-an-explicit-target-does-advice-override-the-user), the parent may ask about A before sending: `fit` → proceed if authorized; `mismatch` → do not assign out-of-scope work; `uncertain` → clarify. None of these results sends the task.

## 1. Receive a request: who does the work?

| Start Pi with                 | One clear task                                                                                                                                    | Several deliverables                                                                                                                |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `pi`                          | The parent can do the work or use a sub-agent. A general request does not start a workflow automatically.                                         | The parent can delegate or run a workflow when requested. No automatic split policy applies.                                        |
| `pi --orchestrator`           | The parent can do the work or delegate it. This mode does not use the v2 advisor.                                                                 | A trusted workflow can assign work and collect the results. The script controls the sequence.                                       |
| `pi --orchestratorv2`         | The parent sends repository work to an interactive specialist. It checks for an existing child with the necessary authority before it starts one. | The parent can split the task. Several steps do not always need several owners.                                                     |
| `pi --orchestratorv2 --split` | Keep one coherent handoff together.                                                                                                               | Route independent parts separately, respect dependencies, and return one combined answer. `--split` does not split a terminal pane. |

Do not combine `--orchestrator` and `--orchestratorv2`. Use `--split` only with v2. Without `--recursive-split`, the parent resolves one owner per part; it does not assess parts for another split. In any mode, clarify an unresolved requirement or permission rather than guessing. A request to inspect a problem is not permission to implement a fix.

## 2. Select an owner: when does the classifier run?

This table applies to a **parent v2 session** with a clear request and no explicit target. First list current owners. For native children, use the parent's authority records and live runtime state. A name, alias, or project cache is not proof of ownership.

| Classifier mode                         | Without `--split`                                                                                                                                                                      | With `--split`                                                                                                                                                                                                                            |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Off (default)                           | Use confirmed responsibility, access, and liveness to select the owner. No classifier call.                                                                                            | The parent identifies independent parts and applies the same ownership rules to each.                                                                                                                                                     |
| Optional (`PI_ORCHESTRATOR_ROUTER=jev`) | Use the advisor when the choice is not clear. If the advisor is not available, use the usual owner rules.                                                                              | If no advisor is registered, plan the split without the classifier. Otherwise, assess the whole request first. If that assessment fails, ask a specific question or report the problem. Do not switch to planning without the classifier. |
| Forced (`--force-jev`)                  | Assess a choice even if only one native child is eligible. Do not assess if the registry is complete and no child is eligible. Report the problem if required advice is not available. | Assess the whole request even if no child is eligible. Assess each part when splitting. If an assessment fails, ask a specific question or report the problem. Do not use another classifier.                                             |

For example, use `pi --orchestratorv2 --split --force-jev` for required whole-request assessment. Forced mode does not need the environment switch. Both advisor modes need a configured, supported classifier. Send only a minimal safe description of the action, scope, deliverable, and access. Do not send transcripts, secrets, code excerpts, or the worker's full message. See [classifier setup and the no-call path](docs/jev-routing.md).

After `split_needed`, use `part: true` with `--split` to check only the owner. If the registry is complete and has no eligible owner for a part, do not ask the advisor about that part. With `--recursive-split` and an advisor, check each part for a split, even if no child is eligible. The engine permits up to 32 assessments per request, including the first assessment. With `--recursive-split`, split each branch at most four times. Make each part smaller in scope than its parent. These limits do not change child nesting limits. More assessments can incur provider charges.

## 3. Act on advice: what happens next?

| Result               | Parent action                                                                                                                                                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `match`              | Check current authority and send the assessed work to that child. Advice does not send or reserve anything.                                                                                                                                |
| `no_match`           | No owner was selected. Reuse an exact authorized owner if current records establish one. Ask if multiple plausible owners remain. Create one specialist only when complete discovery shows no suitable owner.                              |
| `split_needed`       | Identify independent authorized parts. Resolve each part's owner in ordinary split mode. Only recursive mode assesses each part for another split.                                                                                         |
| `split_uncertain`    | With ordinary `--split`, ask whether to split and wait. In recursive mode the parent decides at each level. Clarify unclear scope or permissions. Never dispatch an uncertain scope.                                                       |
| `state_changed`      | Refresh the relevant ownership and runtime evidence before deciding. Do not act on stale advice.                                                                                                                                           |
| Unavailable or error | For a split assessment or required advice, do not guess how to split or where to send work. Ask a specific question or report the problem. For optional advice without `--split`, use current authority records and the usual owner rules. |
| `cancelled`          | Stop routing the request.                                                                                                                                                                                                                  |

**Example:** A whole-request `match` gives one handoff, even if the request asks for more than one result. If the advisor returns `split_needed`, use a separate safe description for the parser review and the release notes audit. With `--split`, use `part: true` for each part that needs an owner check. With `--recursive-split`, check each part for another split and send only parts that need no further split. The parent sends only work it has permission to send. It reads each report and combines the results. The advisor does not send work or give permission to edit files.

## 4. Use an explicit target: does advice override the user?

No. Naming a child, requesting a new child, attaching to a pane, and focusing a pane are not implicit owner choices. Even in forced mode, do not use owner selection to substitute a different child. Verify the requested target and the caller's authority. On a host-managed route, use that host's live discovery and controls, not the native classifier.

**Version note:** [PR #280](https://github.com/lmn451/pi-subagentura/pull/280) adds a separate **selected-child scope check**. Use this only on a version that includes `scopeCheckChildId`. With optional or forced advice enabled, the parent can explicitly call `resolve_orchestrator_route` with that ID and a safe `routingDescription`. Sending a message does not trigger the check.

For a read-only parser reviewer:

- `fit`: “Review the parser and report errors.” The scope fits. Sending is a separate action.
- `mismatch`: “Edit the parser.” The task exceeds the role. Do not treat the answer as permission to edit or as a replacement-owner recommendation.
- `uncertain`: “Handle the parser issue.” The evidence does not establish fit. Clarify the action or responsibility. An unavailable classifier is not an `uncertain` judgment.

## 5. Execute, collect results, and continue

| Execution path    | Start and follow up                                                                                                                                                                                                            |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| In-process job    | Use `subagent_with_context` when the worker needs parent context, or `subagent_isolated` for a separate context. For an async job, check status, get its result, or cancel it by job ID. No terminal pane is required.         |
| Interactive child | Launch or reuse a verified child. Send authorized follow-up work to the same child. Inspect status and artifacts, attach, or cancel as needed. If the target cannot be verified, do not silently switch backends.              |
| Workflow          | Run a trusted workflow script. Follow workflow progress and read its aggregate result. Workflow-owned child completions do not also notify the parent as standalone jobs. An in-process child cannot invoke the workflow tool. |

These are ways to run work, not additional parent modes. Ordinary parents and parents in `--orchestrator` mode can use interactive children. In `--orchestratorv2` mode, use interactive specialists. Do not use workflows or in-process sub-agents even if Pi shows those tools. If a verified host manages the children, use its targets and reports, not the native registry or artifacts. A host marker alone does not prove that a pane belongs to this session.

For background work, the default completion path shows a human-readable event and gives the parent a manifest with references, not the child's full output. Read the referenced result before reporting it. With independent delivery (`each`), ready results can arrive together when the parent is idle. Use `group` with an explicit shared group ID when results must be coordinated. A completion notice is not permission for a new assignment.

See the [tool and completion reference](README.md#tools), [workflow guide](docs/workflows.md), and [ownership rules](docs/ownership.md).
