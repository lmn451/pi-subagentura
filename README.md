# pi-subagentura

[![npm](https://img.shields.io/npm/v/pi-subagentura?label=npm)](https://npmjs.com/package/pi-subagentura) [![GitHub](https://img.shields.io/github/v/tag/lmn451/pi-subagentura?label=github)](https://github.com/lmn451/pi-subagentura)

> **Docs ownership:** this repository is the source of truth for `docs/`.
> [`pi-docs`](https://github.com/lmn451/pi-docs) is the separately published doc
> injector that can index these files; it does not manage or sync them.

Give the parent Pi agent one task and let it build the team. pi-subagentura adds
reusable multi-agent workflows, lightweight background delegation, and real
child Pi sessions you can watch, attach to, and continue in tmux, Zellij, Herdr,
Herdr Core, WezTerm, cmux, kitty, or a verified live Superlogical Rex block.

For routing-first delegation, start Pi with `--orchestratorv2`. The prompt
guides the parent to route clear work to attachable specialists, ask for
clarification when a request is ambiguous, and leave repository work to
specialists. Add `--split` to route independent parts and get one combined
result. Add `--recursive-split` as well to consider smaller parts at each
level. Shared host-aware parent prompt guidance applies in ordinary sessions
and both orchestration modes; see
[host-aware interactive agent spawning](#host-aware-interactive-agent-spawning).
Pi adds the detailed Orca guide only to parent sessions in the matching Orca
context. It does not add the guide to child sessions or other hosts.

To opt into reusable workflow orchestration, start Pi with the workflow-oriented
`--orchestrator` mode or explicitly ask for a workflow (for example, with
`/workflow`). General tasks are not routed to the workflow tool automatically
when no workflow mode is selected and the user has not asked for one.

Read the [flow guide](https://github.com/lmn451/pi-subagentura/blob/master/FLOWS.md)
to compare the modes and run two Pi sessions in one checkout.

## Demo

[![Watch the pi-subagentura workflow demo (8:06)](https://subagentura.tech/media/pi-subagentura/workflow-poster.webp)](https://subagentura.tech/pi-subagentura/#workflow-video)

Watch a real session in WezTerm + tmux: delegate work to interactive subagents,
switch between their panes, and follow their progress. The full 97:56 session
plays in 8:06, with quiet stretches accelerated and English translations included.

[Watch the demo](https://subagentura.tech/pi-subagentura/#workflow-video) ·
[Read the English transcript](https://subagentura.tech/media/pi-subagentura/workflow.english-transcript.md)

## Installation

See [CHANGELOG.md](./CHANGELOG.md) for breaking changes between major versions.

Pi SDK 1.2.0 or newer and Node.js 22.23.2 or newer are required.

Install globally:

```bash
pi install npm:pi-subagentura
```

Install for just the current project:

```bash
pi install -l npm:pi-subagentura
```

Try it for a single run without installing:

```bash
pi -e npm:pi-subagentura
```

You can also install directly from GitHub:

```bash
pi install git:github.com/lmn451/pi-subagentura
```

## Quick start

Try routing mode for a single run without installing:

```bash
pi -e npm:pi-subagentura --orchestratorv2
```

For routing-first interactive delegation:

```text
pi --orchestratorv2
Review the authentication layer across the API and database boundaries.
```

The parent routes work to attachable interactive subagents and asks for
clarification when a request is ambiguous. A clear scoped request may create
one child when fresh discovery establishes that no suitable owner exists.
Add `--split` for a single level of decomposition, or `--split --recursive-split`
for recursive planning. Neither option enables the Jev classifier. For reusable
workflows, use the workflow-oriented `--orchestrator` mode:

```text
pi --orchestrator
/workflow review the authentication layer
/workflows
/workflow-tree
```

`/workflow` asks the parent to create, save, and immediately run a reusable
workflow. `/workflows` runs saved workflows, and `/workflow-tree` shows live
phases, agents, and cancellation controls.

### Resume a session with or without orchestration

`pi --session <ID>` restores the conversation, not the orchestration mode.
Even if you started the session with `--orchestrator`, Pi does not add those
instructions to the system prompt unless you specify the flag again.

| Command                              | Mode for the resumed conversation       |
| ------------------------------------ | --------------------------------------- |
| `pi --session <ID>`                  | Straight (no orchestrator instructions) |
| `pi --session <ID> --orchestrator`   | Orchestrator (workflows)                |
| `pi --session <ID> --orchestratorv2` | Orchestratorv2 (routing)                |

Repeat any optional flags you still need, such as `--split` with Orchestratorv2.

Within the same Pi process, `/resume`, `/new`, `/fork`, and `/reload` keep the
mode you selected at launch. For example, if you start Pi with
`--orchestratorv2` and use `/resume` to open a Straight session, the next
request uses Orchestratorv2 instructions.

## Reusable workflows

Workflow files are ordinary `.mjs` scripts with static metadata and a small set
of injected orchestration primitives:

- `agent()` runs an isolated role with optional schema validation, persona,
  model, thinking level, phase label, and process/in-process isolation.
- `parallel()` starts independent agent thunks concurrently and waits at a
  barrier before continuing.
- `pipeline()` streams each item through a sequence of stages without waiting
  for every item to finish a stage first.
- `phase()` names progress in the TUI. Saved workflows may call another saved
  workflow with `workflow(name, args)`, with one level of nesting.

Execution is async by default: the tool returns a workflow id while Pi remains
usable, with status and results available through the UI, slash commands, and
agent tools. Workflow agents default to separate Pi processes in tmux, Zellij,
Herdr, WezTerm, kitty, or Rex when the current Rex block is verified, so they are observable
and attachable; when no multiplexer is
available, the runtime falls back to in-process execution. Intermediate agent
results stay in workflow variables outside the parent model context. Only the
workflow completion enters coordinated parent delivery; the retained final
result is available through `get_workflow_result`.

An omitted workflow `budget` defaults to the finite `100_000_000_000` completed
output tokens. This is a high safety ceiling with significant cost/runtime risk,
not a spending recommendation; use a lower explicit budget when practical.
Existing agent/item caps, concurrency, timeouts, cancellation, and errors still apply.

Workflow scripts are trusted agent-authored JavaScript. The VM improves
determinism but is not a security boundary, so never run untrusted JavaScript.
Background workflow jobs are scoped to the current parent session and are
cancelled by reload, resume, quit, or a new session. Standalone attachable
interactive sub-agents use durable artifacts and survive parent `reload`,
`resume`, and `quit` continuity transitions. A fresh `new` or `fork` transition
cleans up their owned panes and state entries; workflow-owned interactive panes
are also cleaned up with their owning workflow.

See the [workflow guide](./docs/workflows.md) and
[bundled examples](./examples/workflows/README.md).

## Why use it?

- Route work to attachable interactive specialists with `--orchestratorv2`
- **Let Jev help choose the right agent.** The [optional classifier](#enable-the-optional-classifier-advisor)
  can recommend an existing specialist. In split mode, it can also suggest
  dividing a task. The parent agent decides where to send the work.
- Resume interactive artifacts, routing state, pending deliveries, and receipts
  within the matching parent session; delivery is bounded and at-least-once,
  while in-process jobs and background workflows remain session-scoped
- Watch a real child Pi session and its tool activity live in tmux, Zellij, Herdr, WezTerm, cmux, kitty, or a verified Rex block
- Supervise a bounded recursive tree of interactive children and grandchildren
- Focus or capture a descendant pane locally, or attach from another terminal
- Inspect bounded lifecycle, recent-event, and output previews without leaving Pi
- Continue true follow-up turns without losing the child's model context
- Inspect durable per-turn outputs and lifecycle events after detach or restart
- Run lightweight sub-agents in-process or in the background
- Compare context-aware and isolated reasoning
- Poll, collect, or cancel background jobs on demand
- Build reusable review, research, migration, and conversion workflows
- Use bundled orchestration defaults for scout/plan, oracle checks, parallel review, and review loops

## User commands

These commands are intended for people at the Pi prompt.

| Command               | Purpose                                                           |
| --------------------- | ----------------------------------------------------------------- |
| `/workflow-plan`      | Start a durable plan with `create <task>` or confirm edits        |
| `/workflow`           | Create, save, and run a reusable workflow from a task             |
| `/workflows`          | Select and run a saved workflow                                   |
| `/list-workflows`     | Alias for `/workflows`                                            |
| `/workflow-status`    | List workflow jobs and their live or terminal status              |
| `/workflow-tree`      | Open the specialized workflow progress tree                       |
| `/subagentura-agents` | List available named agent profiles                               |
| `/subagents`          | Supervise all async work (`Ctrl+Alt+A`)                           |
| `/delete-workflow`    | Delete a saved workflow by name or picker                         |
| `/cancel-all-flows`   | Cancel active jobs, workflows, and running interactive sub-agents |

## Agent-facing tools

The extension registers these public tools for parent agents.

| Tool                                    | Purpose                                                                           |
| --------------------------------------- | --------------------------------------------------------------------------------- |
| `workflow`                              | Run a trusted workflow script or saved workflow                                   |
| `save_workflow`                         | Validate and save a reusable workflow                                             |
| `list_workflows`                        | List saved workflows                                                              |
| `delete_workflow`                       | Delete a saved workflow                                                           |
| `get_workflow_status`                   | Inspect a background workflow                                                     |
| `get_workflow_result`                   | Wait for and return a workflow result                                             |
| `request_workflow_approval`             | Request a plan edit or higher budget. Only the user can decide.                   |
| `cancel_workflow`                       | Cancel a background workflow                                                      |
| `subagent_with_context`                 | Delegate with the parent conversation                                             |
| `subagent_isolated`                     | Delegate with a fresh context                                                     |
| `get_subagent_status`                   | Inspect an async in-process job                                                   |
| `get_subagent_result`                   | Retrieve current or final async job output                                        |
| `cancel_subagent`                       | Cancel an async job                                                               |
| `prune_subagent_jobs`                   | Remove completed and failed jobs                                                  |
| `list_available_models`                 | List configured model identifiers                                                 |
| `get_current_pane_activity`             | Check current pane activity when the mux can verify user focus                    |
| `list_orchestrator_agents`              | List bounded Orchestratorv2 routing metadata and runtime pointers                 |
| `update_orchestrator_agent_description` | Update a child's confirmed routing description and aliases                        |
| `subagent_interactive`                  | Launch an attachable Pi child in the verified terminal, including cmux and kitty. |
| `get_interactive_subagent_status`       | Inspect attachable child sessions                                                 |
| `cancel_interactive_subagent`           | Kill an attachable child pane                                                     |
| `send_interactive_subagent_message`     | Send a follow-up while preserving child context                                   |
| `list_subagent_artifacts`               | List durable interactive-agent artifacts                                          |
| `read_subagent_artifact`                | Read lifecycle events and output snapshots                                        |
| `cleanup_subagent_artifacts`            | Remove expired artifact directories and stale registry entries                    |

### Structured results

All 11 read-only tools declare an `outputSchema` and return typed
`structuredContent` while retaining their existing human-readable
content/details:

- **Jobs and workflows:** `get_subagent_status`, `get_subagent_result`,
  `get_workflow_status`, `get_workflow_result`.
- **Interactive artifacts:** `get_interactive_subagent_status`,
  `list_subagent_artifacts`, `read_subagent_artifact`.
- **Discovery and activity:** `list_available_models`,
  `get_current_pane_activity`, `list_workflows`,
  `list_orchestrator_agents`.

Structured status, error, pending, and wait states are explicit. Terminal
results preserve exact raw output: an empty string stays distinct from the
literal `"(no output)"`, which is only a human-presentation sentinel. Artifact
output remains sanitized and capped at 64 KiB with allowlisted metadata;
artifact listings omit task text, paths, and raw events.

Successful terminal reads through `get_subagent_result`,
`get_workflow_result`, or output-bearing `read_subagent_artifact` persist a
consumption receipt before returning. Receipt-storage failure blocks collection.

## How it compares with other Pi sub-agent extensions

There is no single best extension; the useful distinction is what kind of
control you want after delegation. This table compares the most widely used Pi
sub-agent extensions as of July 2026, based on their published documentation.

| Extension                                                                                | Strongest fit                                                        | Pros                                                                                                                                                                                                                                                                                                     | Cons / tradeoffs                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **pi-subagentura**                                                                       | Work you may want to watch, attach to, or continue interactively     | Combines lightweight in-process jobs with real child Pi sessions; recursive supervisor with focus, bounded capture, and subtree cancellation; attach in tmux/Zellij/Herdr/Herdr Core/WezTerm/Rex/cmux/kitty; follow-ups; durable per-turn artifacts; reload/restart rehydration; bounded workflow runner | Interactive mode uses a verified terminal or detached tmux when no current host is recognized. It starts a separate process; in-process jobs and workflows do not survive parent-session replacement; workflow JavaScript is trusted code, not a security sandbox; smaller community than the alternatives below |
| [`@adamjen/pi-interactive-subagents`](https://github.com/HazAT/pi-interactive-subagents) | Fully asynchronous, multiplexer-native agent workflows               | Dedicated panes in cmux, tmux, Zellij, or WezTerm; live status widget; interruption and session resume; custom agents; child-to-parent help requests; bundled `/plan` and `/iterate` workflows                                                                                                           | Child-process/multiplexer-only design with no lightweight in-process path; its help-request flow exits and later resumes the child; no documented immutable per-turn output and durable delivery-receipt protocol comparable to pi-subagentura's                                                                 |
| [`pi-subagents`](https://github.com/nicobailon/pi-subagents)                             | Feature-rich orchestration and automated multi-step coding workflows | Large built-in agent/workflow set; foreground and background runs; chains, parallel groups, worktrees, lifecycle artifacts, fleet UI, watchdog review, supervisor messaging, and nested delegation                                                                                                       | Much larger configuration and tool surface; more concepts to learn; does not provide an attachable terminal session—the fleet view is an inspector inside Pi                                                                                                                                                     |
| [`@tintinweb/pi-subagents`](https://github.com/tintinweb/pi-subagents)                   | Claude Code-style sub-agents inside Pi                               | Polished live widget and FleetView; foreground/background execution; steering and resume; custom agent definitions; worktree isolation; scheduling; model/tool/extension controls                                                                                                                        | Broad feature/configuration surface; UI and control stay inside the parent Pi experience rather than exposing a normal attachable child terminal; persistent sessions/artifacts are optional rather than the default source of truth                                                                             |
| [`@mjakl/pi-subagent`](https://github.com/mjakl/pi-subagent)                             | A small, predictable delegation primitive                            | Simple tool shape; fresh or parent-seeded context; parallel calls; named persistent sessions; depth/cycle guards; rich streaming TUI                                                                                                                                                                     | Fewer orchestration features; no background job manager or durable event protocol; no live attachable pane; a stale persistent-session lock can require manual cleanup after a killed process                                                                                                                    |

If you want multiplexer-native async agents with broader terminal support, try
`@adamjen/pi-interactive-subagents`. If you want the broadest orchestration
toolbox, start with `pi-subagents`. If you want a Claude Code-like UI, try
`@tintinweb/pi-subagents`. If you want the smallest conventional child-process
implementation, try `@mjakl/pi-subagent`. pi-subagentura is for the narrower
case where a delegated agent should remain a real session you can observe and
re-enter, while still offering cheap in-process delegation for short tasks.

### Adjacent coding-agent implementations

These are not Pi extensions, so the comparison is secondary. They are useful
reference points for the interaction model.

| Tool                                                                | Pros                                                                                                                                                                     | Cons / difference from pi-subagentura                                                                                                                                                                                        |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Claude Code subagents](https://code.claude.com/docs/en/sub-agents) | Mature built-in delegation; foreground/background execution; custom prompts, models, tools, permissions, and skills; context forking; automatic or explicit routing      | Subagents are normally task workers that return results to the parent; they cannot spawn subagents; direct multi-session collaboration is a separate agent-teams feature; no tmux/Zellij/Herdr attach-and-rehydrate protocol |
| [Codex subagents](https://developers.openai.com/codex/)             | First-class agent threads in the app, CLI, and IDE; inspect, steer, interrupt, and switch threads; custom agent configurations; bounded nesting and concurrency controls | Part of the Codex product rather than a portable Pi extension; delegation can consume substantially more tokens; no artifact contract designed for attaching to a normal child terminal process                              |
| [OpenCode agents](https://opencode.ai/docs/agents/)                 | Simple primary/subagent model; automatic or explicit `@` invocation; custom prompts, models, tools, and permissions; built-in parent/child session navigation            | Navigation stays inside OpenCode's session UI; no separate attachable mux pane or pi-subagentura-compatible durable artifact/delivery protocol                                                                               |

![Sub-agent demo](working.png)

## Bundled orchestration defaults

Automatic workflow routing is off by default. Use `--workflow-eager preferred`
for broad requests or `--workflow-eager always` for focused tasks too. See
[workflow routing](docs/workflows.md#opt-in-workflow-routing) for eligibility.

The package also ships parent-only orchestration guidance for common multi-agent workflows in `ORCHESTRATOR_SYSTEM_PROMPT.md`. Enable it with the extension's `--orchestrator` flag:

```bash
pi --orchestrator
```

The guidance gives the parent agent reasonable default behavior when the user asks for things like:

- “review this codebase” — inspect first, then run fresh-context reviewers with focused angles
- “review my changes” — use read-only reviewers, synthesize findings, and only edit when authorized
- “plan this work” — scout relevant files, then produce a concrete implementation plan
- “check my approach” — run a context-aware oracle to challenge assumptions and drift
- “implement and review” — use one writer, parallel reviewers, and capped fix/review rounds

The defaults prefer async `subagent_isolated` for fresh scouts/reviewers,
`subagent_with_context` for oracle checks, coordinated reference manifests
instead of polling or full-output injection, and one writer at a time for
implementation. Asynchronous completion defaults to `completionPolicy: "each"`:
each terminal record becomes immediately eligible, while records that finish
while the parent is busy coalesce into a safe-idle continuation. Related work
uses an explicit `completionPolicy: "group"` and caller-declared
`completionGroupId`; relatedness is never inferred from being launched in the
same turn or from task text. For cheap fan-out, the guidance suggests
validating model availability before using optional model overrides.

### Orchestratorv2 thin-router mode

Enable the separate prompt-directed thin router with:

```bash
pi --orchestratorv2
```

This flag adds `ORCHESTRATOR_V2_SYSTEM_PROMPT.md` to the parent prompt. Select
the parent model separately. Do not use `--orchestrator` and
`--orchestratorv2` in the same command.

The prompt tells the parent to use interactive specialists, not workflows or
in-process sub-agents. The flag does not remove those tools. If no verified
host-managed surface applies, the parent uses native interactive specialists.
It uses its own session records to check which children it can use. The project
routing cache does not give it authority to use a child.

### Split mode: automatic task decomposition

Add `--split` to opt into automatic decomposition of broad requests. This
option changes how Pi delegates work. It does not split your terminal or
require a multiplexer that supports pane splits.

```bash
pi --orchestratorv2 --split
```

With an applicable classifier advisor, the parent assesses the whole request
first, even if no children are eligible. In ordinary `--split`, each independent
part gets an **owner decision**,
not another split decision. A complete registry with no eligible owners for
that part needs no classifier request.

The native parent checks the plan before `subagent_interactive` and
`send_interactive_subagent_message`. When splitting, assess at least two
distinct parts before dispatching either. Repeat the exact assessed
`routingDescription` on each handoff. Without an advisor, include a `splitPlan`
array of 1–32 distinct responsibility descriptions, with one entry only for
indivisible work. The parent assigns the independent parts, keeps dependent
steps together, and combines the reports. See the [planning checks](docs/jev-routing.md#whole-first-flow-with---split).

To consider **whether each part should itself split**, start Pi with:

```bash
pi --orchestratorv2 --split --recursive-split
```

`--recursive-split` requires `--orchestratorv2 --split`. Neither split flag
enables Jev. Without an advisor, the parent plans from scope and current
authority. With an applicable advisor, assess every part even when no child
is eligible. The engine allows up to 32 assessments per user request, counting
the whole request and its parts. Extra classifier calls may incur charges.
The prompt tells the parent to stop after four levels of decomposition or if
a part is not strictly smaller than its parent. These are planning limits,
not child-process depth settings.

On `split_uncertain`, the parent decides whether to split, in both modes.
It assesses independent parts separately. For indivisible work it reassesses
once or reports a blocker. It never dispatches an uncertain scope or asks for
split approval. It still clarifies unclear scope or permissions. If only
ownership is uncertain, consult current authority and ask “Which owner?” if
the choice remains unresolved. The advisor never dispatches work. The parent
makes each authorized handoff, reads the reports, and combines the results.

### Host-aware interactive agent spawning

`ORCA_INTERACTIVE_SYSTEM_PROMPT.md` is the detailed Orca host/UX guide.
`REX_INTERACTIVE_SYSTEM_PROMPT.md` holds Rex-specific external-worker guidance.
`INTERACTIVE_SUBAGENT_SYSTEM_PROMPT.md` is the shared host layer for recognized
Orca, Agterm, and Rex parent contexts. Orca skills are external; use the
installed, version-matched skills for exact commands and live discovery.

At extension activation, one bounded environment snapshot captures closed
prompt-eligibility and telemetry categories. On every parent
`before_agent_start`, a matching non-child root receives the relevant prompt
asset through Pi's `systemPrompt`: Orca and Rex roots get their respective
host-specific guide and shared host layer; Agterm roots get only the shared
layer. Unrecognized or unrelated roots and native interactive child processes receive no host-specific prompt,
even if they inherit host markers. The snapshot retains no raw host values,
paths, or identifiers; it proves neither current host ownership nor mux
selection.

This guidance does not select a backend or authorize an operation. Orca is a
host/UX context, not a native mux; after fresh live session/runtime evidence
verifies the current caller, Orca may be the default when no explicit target is
selected. Rex is a native mux backend, but environment hints alone do not
establish the active block: current ownership checks must verify it. Agterm is
a recognized prompt host, not a native mux backend. Explicit user-selected
targets take precedence. If live ownership or the requested target is
uncertain, report that and ask rather than silently switching. See
[the canonical Orca guide](ORCA_INTERACTIVE_SYSTEM_PROMPT.md) and
[the canonical Rex guide](REX_INTERACTIVE_SYSTEM_PROMPT.md), alongside
[the shared host layer](INTERACTIVE_SUBAGENT_SYSTEM_PROMPT.md).

For host attribution and the boundary around extension launch telemetry, see
[telemetry documentation](docs/telemetry.md).

### Extension settings

Install the optional settings panel once with:

```bash
pi install npm:@juanibiapina/pi-extension-settings
```

The extension exposes three settings: `max-depth`, `hide-agent-list`, and
`telemetry`. Use `/extension-settings` for global settings. Whether a project
value can override the global one is per-setting — see the scope rules below;
`max-depth` and `telemetry` are project-overridable, while `hide-agent-list`
alone remains global-only. The optional package's
`/extension-settings-local` command is not session-cwd-correct in the pinned
`@juanibiapina/pi-extension-settings@0.9.1`: it resolves local settings from
Node's process cwd instead of Pi's command context. Do not use that command for
cross-project sessions. It also still renders a `hide-agent-list` row, but
setting it there is a no-op because that setting is global-only. For a
session-local `max-depth` or `telemetry`, edit
`<session-cwd>/.pi/settings-extensions.json` manually, using the exact cwd of
the Pi session. `max-depth` controls Orchestratorv2 lineage depth and defaults
to `2`, or `4` with `--orchestratorv2 --split` when no persisted or CLI override
is set. An explicit persisted `2` still wins in split mode. The settings panel
shows the ordinary default of `2`. `hide-agent-list` defaults to `false` and only hides the compact
per-agent activity widget rows. `telemetry` controls anonymous product
analytics, defaults to the string `"true"` (enabled), and is
project-overridable. Persisted `telemetry` values must be `"true"` or
`"false"`.

The running footer, list/status tools, and visual agent supervisor remain
available.

All three settings can also be configured without the panel. The global file
`~/.pi/agent/settings-extensions.json` accepts these keys:

```json
{
  "pi-subagentura": {
    "max-depth": "4",
    "hide-agent-list": "true",
    "telemetry": "false"
  }
}
```

The project-local file `<project>/.pi/settings-extensions.json` is read for
`max-depth` and `telemetry`; `hide-agent-list` remains global-only:

```json
{
  "pi-subagentura": {
    "max-depth": "6",
    "telemetry": "true"
  }
}
```

Here `<project>` must be the authoritative Pi session cwd. When no
authoritative cwd is available, only the global file is read; the extension
never uses Node's process cwd for a local lookup.

Scope rules:

- `max-depth` is read project-local first, with the global file as fallback.
- `hide-agent-list` is read **only** from the global file. A checked-out
  repository must not be able to hide agent activity from whoever opens it, so a
  project-local `hide-agent-list` is ignored.
- `telemetry` is read project-local first, with the global file as fallback, and
  defaults to `"true"` when neither scope supplies a valid value. Both
  persisted values are authoritative at project scope: local `"true"` and local
  `"false"` each override the global value.

An invalid persisted value never aborts a session. Every global or project
file that is read is validated; malformed files or values are reported without
exposing file contents, the invalid candidate is ignored, and resolution
continues to the next applicable scope or documented defaults (`max-depth` `2`, or `4` with `--split`,
`hide-agent-list` `false`, `telemetry` `"true"`). The extension reports the
ignored setting in the TUI at the start of a root session, and to the debug log
otherwise.

Telemetry configuration has three source families: environment variables,
persisted extension settings, and launch flags. The extension also exposes these
validated launch flags for advanced configurations:

- `--subagentura-max-depth <n>` — override `max-depth` for the current run; legacy orchestration keeps its existing depth of `8`. Unlike the persisted setting, an invalid value here fails fast.
- `--split` — automatically decompose broad requests; requires `--orchestratorv2` without `--orchestrator`.
- `--recursive-split` — consider further splits for individual parts; requires `--orchestratorv2 --split` and does not enable classifier advice.
- `--subagentura-hide-agent-list` — force `hide-agent-list` on for the current run without changing the persisted global setting. It also works without the optional settings panel. The flag is on-only: it cannot override a persisted `hide-agent-list` of `true`, so to show the rows again clear the global setting.
- `--subagentura-telemetry` — presence-only boolean flag, enabled by default; it
  is not an opt-out and does not bypass persisted telemetry precedence.
- `--no-subagentura-telemetry` — presence-only opt-out for anonymous product analytics. The exact events and other opt-outs are documented in [Anonymous product telemetry](#anonymous-product-telemetry).

Telemetry precedence is explicit: environment opt-outs and the
presence-only `--no-subagentura-telemetry` flag are evaluated first and cannot
be overridden. If neither applies, persisted telemetry resolves from the
project-local value, then the global value, then the default `"true"`. A
project-local `telemetry: "true"` deliberately overrides a global persisted
`telemetry: "false"`; local `"false"` likewise overrides global `"true"`.

#### See the thin-router flow

> **A small real-session story:** [open the parent replay](https://htmlpreview.github.io/?https://gist.githubusercontent.com/lmn451/7da0271b7e863c1a215e2b7aec822c18/raw/index.html) to see one user talking with a lightweight Orchestratorv2 parent while it fans work out to many attachable child sessions. The highlighted spawn point shows the thin router creating a second Pi session for the reusable workflow-child work.

> [Open the child-session replay](https://htmlpreview.github.io/?https://gist.githubusercontent.com/lmn451/e4570ecfd640872efeeed72630d08f37/raw/index.html) to see that child session create two interactive specialists—a recovery-safety reviewer and a package/API reviewer—and supervise their work in its own conversation.

This is the core v2 model in miniature: **you can keep talking with the orchestrator, or attach and talk directly with a child.** Children can create and supervise their own descendants, while important outcomes flow back through the child and the parent’s existing artifact and notification paths. The replay annotations mark the parent-to-child handoff and the two specialist launches.

> Replays generated with [vibe-replay](https://github.com/tuo-lei/vibe-replay), an interactive replay and sharing tool for AI coding sessions.

For interactive children in the matching parent session, artifacts, routing state,
pending deliveries, and receipts persist and rehydrate across same-session
restart, reload, and resume paths. Delivery is bounded and at-least-once; in-process
jobs and background workflows remain session-scoped.

Orchestratorv2 adds exactly two routing-metadata tools:
`list_orchestrator_agents` and `update_orchestrator_agent_description`.
A native classifier advisor can recommend an existing child or advise on
splitting; the parent still sends each authorized handoff separately. See
[Enable the optional classifier advisor](#enable-the-optional-classifier-advisor)
and [Jev routing](docs/jev-routing.md) for setup, privacy, and failure behavior.

Confirmed records include explicit `provenance`: `user` or `orchestratorv2`.
Responsibility updates use a server-issued, single-use confirmation token bound
to the exact payload, current session generation, and a later user message; a
model-supplied `confirmed: true` is not sufficient by itself.

The parent session's current branch is the authority ledger. Every approved
top-level spawn and confirmed update persists the bounded project-local record
first, then appends an exact versioned parent custom entry. On reload/resume,
the latest valid authority entry for each child is selected by physical branch
order. Those parent entries are the sole trusted/actionable source; the project
file is only untrusted cache/proposal data and may be missing, stale, malformed,
or over capacity. Cache-only or mismatched rows may be shown as non-actionable
diagnostics, but they never gate actionability, capacity, confirmation CAS, or
repair writes. Missing cache rows do not erase valid parent authority.

When no valid parent authority exists, cache metadata remains visible only as
non-actionable metadata with a closed-enum untrusted reason. Approved writes
rebuild the cache from the latest parent authority plus the incoming record, so
forged cache rows cannot consume the 128-record capacity or become
authoritative.

The parent-entry ledger is an application-level boundary, not an OS security
boundary: a same-UID process that can tamper with the parent session file can
forge parent entries. This limitation is intentional and documented; the
ledger does not claim to defend against arbitrary same-UID session-file
tampering. Routing metadata is never a lifecycle registry or semantic resolver.

The interactive runtime launches before its initial routing metadata is
persisted. If persistence fails, the child intentionally remains live and the
spawn result includes an explicit warning; the extension does not cancel, roll
back, replace, or respawn that child. Capacity exhaustion fails closed without
evicting or deleting metadata.

Interactive children retain `subagent_interactive` and may autonomously create
nested children without top-level approval. Nested children belong to the
immediate child session and are not automatically actionable in the top-level
Orchestratorv2 routing registry; their important outcomes return through that
child or the existing artifact and notification paths.

New native split-enabled v2 lineages propagate an explicit `splitMode` field through
their one-use lineage bootstraps. Every descendant of that lineage includes the
bundled [child coordination policy](CHILD_COORDINATION_SYSTEM_PROMPT.md) before
the lifecycle protocol, independently of persona or conversation-context choice.
Each parent supplies complete handoffs, reads exact child/turn reports,
coordinates failures and dependencies, and aggregates its children's results.
Descendants escalate blockers to their immediate parent. Existing children
launched without this field must be respawned to receive the policy; reload does
not replace their launch prompts. Ordinary V2 and legacy orchestration do not
inject this policy. Their existing ability to launch children remains available.
Lineage plumbing is not an OS security boundary.

#### Enable the optional classifier advisor

With pi-subagentura installed on **Pi ≥ 1.2.0** (`pi --version`), set
`PI_ORCHESTRATOR_ROUTER=jev` and start Pi with `--orchestratorv2`. Configure
provider authentication through Pi, then ask the parent to use
`resolve_orchestrator_route` for a clear task whose child owner is ambiguous.
The classifier recommends an existing child; it does not replace your chat
model or automatically send work.

For the default OpenRouter Jev classifier, configure authentication through Pi
(for example, `/login openrouter`) and start Pi with:

```bash
PI_ORCHESTRATOR_ROUTER=jev pi --orchestratorv2
```

To select OpenAI's Decisions classifier, use the exact provider/model IDs only
when the installed Pi classifier catalog exposes `openai/gpt-6-luna`:

```bash
PI_ORCHESTRATOR_ROUTER=jev \
PI_ORCHESTRATOR_ROUTER_PROVIDER=openai \
PI_ORCHESTRATOR_ROUTER_MODEL=gpt-6-luna \
pi --orchestratorv2
```

Configure an OpenAI API key through Pi's normal provider authentication;
ChatGPT OAuth does not authorize Decisions API requests, and a stored OpenAI
login can take precedence over `OPENAI_API_KEY`. Catalog/auth configuration is
not a live provider health check. Provider/model settings select the
classifier, not a child agent. Give the advisor a minimal safe
`routingDescription`, not the full request or work material. If no safe
description is sufficient, do not call it; ask for safe rephrasing.
See [Jev routing](docs/jev-routing.md) for payload disclosure and failure behavior.

To require advice from the configured classifier for native owner decisions,
start Pi with `pi --orchestratorv2 --force-jev`. This does not need
`PI_ORCHESTRATOR_ROUTER=jev` or change your classifier settings. It applies
even when only one child is eligible. A requested child or fresh start
constrains candidate selection before assessment; it never skips planning.
Attach, focus, and host-managed routing stay separate. Outside split mode
this requirement remains prompt policy. See the
[launch examples and failure behavior](docs/jev-routing.md#require-classifier-advice-for-native-routing).

## Cancellation context snapshots (opt-in)

Cancellation snapshots are **disabled by default**. To enable bounded snapshots before parent-initiated cancellation, set:

```bash
SUBAGENT_CANCEL_SNAPSHOT=full pi
```

In-process sub-agents write a private atomic JSON snapshot of the canonical active branch plus bounded partial streaming state. Interactive/process sub-agents write a private manifest that points to their already-persisted Pi session JSONL and artifact files; the transcript is not duplicated. Cancellation results expose receipt paths and errors, never snapshot contents.

Optional configuration:

- `SUBAGENT_CANCEL_SNAPSHOT_DIR` — override the private snapshot root. The directory and files are created with `0700`/`0600` permissions.
- `SUBAGENT_CANCEL_SNAPSHOT_MAX_BYTES` — maximum raw in-process snapshot size. The default is `1048576` bytes (1 MiB); accepted values range from `4096` bytes to `16777216` bytes (16 MiB). Invalid values use the default. Oversized snapshots preserve as much context as fits and record explicit truncation/error metadata.

Snapshots use schema version 1, temp-file + rename writes, deterministic per-session/job paths, and idempotent receipts so overlapping cancellation and shutdown paths do not duplicate files. They may contain sensitive prompts, tool arguments, and model output; keep the snapshot directory private and do not commit it.

## Tools

### Named agents

Save a profile as `~/.pi/agent/agents/reviewer.md` (or under `agents/` in
Pi's configured agent directory):

```markdown
---
name: reviewer
description: Check code changes for defects
tools: [read, grep, find, ls]
thinkingLevel: high
---

Report each defect with the file, line number, and a way to reproduce it.
```

Run `/subagentura-agents` to see available names and descriptions. For example,
call `subagent_isolated` with:

```json
{ "agent": "reviewer", "task": "Review the changes in src/settings.ts." }
```

- `subagent_with_context` and `subagent_interactive` accept the same `agent` field.
  Interactive `name` is a display label, not a profile selector. An explicit
  `model` or `thinkingLevel` overrides the profile value. Pi appends the call's
  `persona` after the profile prompt.
- For named agents, specify an exact registered `provider/id`, including any
  slashes in the model ID. A bare ID must match exactly one provider. Empty,
  unknown, or ambiguous values stop the launch. An ambiguity error lists the
  matching choices. Omit the model from both the call and the profile to keep
  the usual defaults. If an interactive child selects a different model at
  startup, it reports an error instead of sending the task to that model.
- Use a regular file named `<name>.md`, up to 64 KiB. The YAML header must contain
  the matching `name` and a one-line `description`. The Markdown body is the required
  system prompt. The only optional fields are `model`, `thinkingLevel` (`off`,
  `minimal`, `low`, `medium`, `high`, `xhigh` or `max`) and `tools`. Other fields,
  including `tool` and `excludeTools`, cause an error.
- Use up to 128 literal tool names in a YAML list or comma-separated string.
  Agent and tool names start with an ASCII letter, digit or underscore. They
  can also contain `.`, `:` and `-` after the first character (128 characters total).
  Omit `tools` for the usual tools. Use `tools: []` to disable tools. Pi applies the
  list through the SDK or child CLI. **This is not an OS sandbox.** Extensions
  can still run. Use only trusted profiles and extensions.
- If an interactive profile's tool list omits `bash` or `write`, the child returns
  its result in its final response. The extension saves the final text without
  enabling more tools. It does not save reasoning or partial error responses.
- Project profiles are off by default. Set `PI_SUBAGENTURA_PROJECT_AGENTS=1`
  before starting Pi to enable them. Pi must also report the parent project as
  trusted. Only then can `.pi/agents/<name>.md` in that project override a user
  profile. The child's `cwd` does not change this location. An invalid project
  file or a symbolic link blocks the lookup instead of selecting the user file.
- A call with `agent` checks only that name. The list command scans up to 256
  Markdown files per directory and omits invalid or ambiguous profiles.
  No bundled or package profiles are loaded. The workflow API is unchanged.

Extensions such as a pstack adapter can register profiles on the Pi event bus
after pi-subagentura loads. Use `pi-subagentura:runtime-agent-register:v1`,
not the separate `pi-subagents:runtime-agent-register:v1` event:

```js
const request = {
  version: 1,
  name: "pistack-reviewer",
  definition: {
    description: "Review a change",
    systemPrompt: "Report defects with file and line numbers.",
    tools: ["read", "grep"],
  },
};
pi.events.emit("pi-subagentura:runtime-agent-register:v1", request);
if (!request.result) throw new Error("pi-subagentura is not loaded");
if (!request.result.ok) throw request.result.error;
const { registration } = request.result;
```

Call `registration.dispose()` to remove the profile. Runtime definitions take
an optional tool array, `model` and `thinkingLevel`. A second registration with
the same name fails. If a file has the same name, lookup fails instead of
silently selecting one definition.

If Pi loads a global copy of pi-subagentura before it checks project trust
and then selects a project copy, update both copies. They share runtime
profiles through the same Pi event bus. An older global copy can accept a
registration that the project copy cannot see. Use `/subagentura-agents` to
check which profiles the active copy can see.

### `subagent_with_context`

Starts a sub-agent with the parent's canonical projected conversation included
in its prompt. The extension passes `buildSessionProjection().messages`
directly rather than serializing raw branch entries.

Parameters:

- `task` — required task for the sub-agent
- `agent` — optional [named agent](#named-agents) profile
- `persona` — optional system-style persona
- `model` — optional model override like `anthropic/claude-sonnet-4-5`
- `cwd` — optional working directory override
- `async` — run in background; returns a jobId immediately instead of blocking
- `completionPolicy` — async completion coordination: `"each"` (default) or `"group"`; group errors are eligible before the barrier, while success and cancellation wait for it
- `completionGroupId` — caller-declared named group ID required with `completionPolicy: "group"`; safe 1–128 character ID shared by related jobs (max 32 members per group, 512 groups per parent session)
- `maxAge` — optional integer TTL in milliseconds for async completed-job retention (0–2,147,483,647). Omitted or `0` retains results indefinitely; a positive TTL removes ordinary terminal results when it elapses, while an uncollected coordinated result stays protected and is removed when collected after expiry (or when its TTL later elapses).

Best for:

- review tasks that depend on prior discussion
- continuing a line of reasoning in parallel
- focused implementation or research using the current context
- background side-quests that report results later

### `subagent_isolated`

Starts a sub-agent with no inherited conversation history.

Parameters:

- `task` — required task for the sub-agent
- `agent` — optional [named agent](#named-agents) profile
- `persona` — optional system-style persona
- `model` — optional model override like `anthropic/claude-sonnet-4-5`
- `cwd` — optional working directory override
- `async` — run in background; returns a jobId immediately instead of blocking
- `completionPolicy` — async completion coordination: `"each"` (default) or `"group"`; group errors are eligible before the barrier, while success and cancellation wait for it
- `completionGroupId` — caller-declared named group ID required with `completionPolicy: "group"`; safe 1–128 character ID shared by related jobs (max 32 members per group, 512 groups per parent session)
- `maxAge` — optional integer TTL in milliseconds for async completed-job retention (0–2,147,483,647). Omitted or `0` retains results indefinitely; a positive TTL removes ordinary terminal results when it elapses, while an uncollected coordinated result stays protected and is removed when collected after expiry (or when its TTL later elapses).

Async spawn results describe the selected coordinated behavior.

Best for:

- second opinions
- clean-room summaries
- avoiding context contamination from the parent session
- background analysis without polluting the main conversation

### Async Workflow Tools

When you spawn a sub-agent with `async: true`, it returns a **jobId**
immediately and runs in the background. The coordinated default is
`completionPolicy: "each"`: terminal records become independently eligible
immediately, and records that finish while the parent is busy coalesce into one
safe-idle continuation rather than a burst of turns. A related group is formed
only when the caller explicitly selects `completionPolicy: "group"` and supplies
a shared `completionGroupId`; same-turn launch or task text never infers a
group. The default reports compact result references rather than injecting full
output, so you usually do not need to poll. Use these tools only when the user
asks for status or explicit collection, when a job appears stuck, or when manual
follow-up is needed:

Background jobs are scoped to the current parent session. This includes both
`async: true` sub-agent jobs and jobs started by the `workflow` tool. They are
cancelled on `/reload`, `/resume`, quit, and `/new`; their in-memory registries
are not rehydrated into the next parent context. Interactive sub-agents are
different: their mux panes and artifact-backed registry can survive reloads and
restarts as described in [Interactive Sub-agent Tools](#interactive-sub-agent-tools).

#### `get_subagent_status`

Poll an async subagent job by jobId. Returns a live preview of the subagent's current turn, active tool, and partial output.

Parameters:

- `jobId` — required job ID returned by the async spawn

#### `get_subagent_result`

Retrieve an async subagent job's current or final result and usage summary. A
running job returns immediately unless explicit bounded waiting is requested.
Successfully retrieving a terminal result consumes its pending coordinated
delivery, so it is not sent again automatically.

Parameters:

- `jobId` — required job ID returned by the async spawn
- `wait` — optional; set to `true` to wait for a running job
- `timeoutMs` — optional wait timeout from 1 to 300,000 ms; defaults to 30,000 ms

#### `cancel_subagent`

Abort a running async subagent job by jobId.

Parameters:

- `jobId` — required job ID returned by the async spawn

#### `prune_subagent_jobs`

Remove all completed and failed subagent jobs from the registry. Running and cancelled jobs are preserved.

### Interactive Sub-agent Tools

Observability and attachability are the primary design goals of interactive
sub-agents—not debugging afterthoughts. Each child is a separate Pi process in a
tmux, Zellij, Herdr, WezTerm, or cmux pane, a kitty window, a Herdr Core
terminal, or a verified Rex block. You can watch it live, attach to it, or send follow-ups through the
parent without losing the child's context. The pane is the live view; durable
artifacts are the source of truth.

#### Remote agents over SSH

Only the root Pi session can launch remote agents. The extension blocks SSH
launches from local children so the parent can cancel the whole subtree.
Give `subagent_interactive` an OpenSSH alias and an existing **remote**
directory. The extension does not copy your checkout.

```json
{ "host": "build", "cwd": "/srv/project", "task": "Run the unit tests." }
```

1. Install Node.js ≥ 22.23.2, Pi ≥ 1.2.0 and the same SSH-capable version of
   pi-subagentura on both machines. On the remote account, enable the extension,
   configure Pi provider access and check project trust. Make `sh`, `bash`,
   `node`, `pi` and the selected multiplexer available on the **noninteractive** `PATH`. Keep
   shell startup output off stdout. The account needs a writable home directory.
2. Configure the local OpenSSH client in `~/.ssh/config`. Use a trusted alias,
   not `user@host`, `host:port` or SSH flags. Verify the server key out of band
   and provision it in `known_hosts`. Use noninteractive authentication, such
   as a key already loaded in your local agent. Do not disable host key checks.

   ```sshconfig
   Host build
     HostName build.example.org
     User builder
     StrictHostKeyChecking yes
   ```

3. From the package root, run this check **only with permission to connect**.
   It sends the directory path, not a task. Compare the reported versions with
   step 1. It does not test Pi authentication, extension loading or a child turn.

   ```sh
   node skills/pi-subagentura-debug/scripts/ssh-check.mjs --probe build /srv/project
   ```

**Approval and data.** In the interactive UI, approve each alias once per parent
session for tasks and launch instructions. Approval is in memory only. Pi asks
separately on **each** launch with parent history (`includeContext: true`) or
explicit `context`. Split planning can read the branch locally before approval.
Pi assembles and sends the remote launch payload only after approval. Declining
or having no UI blocks launch; there is no local fallback. Keep sensitive data
out of tasks and follow-ups too. The remote account and its Pi provider can see
the work. Remote session and artifact files remain under `~/.pi/ssh/<id>/`.

**Connection options.** These use ordinary `ssh`, not a built-in AWS or
Tailscale client. The offline tests verify OpenSSH configuration only.

- **AWS Systems Manager (SSM):** For an existing [port forward](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-sessions-start.html)
  (`AWS-StartPortForwardingSession`) to SSH port 22, set `HostName 127.0.0.1`,
  `Port 2222` (your local port) and a unique `HostKeyAlias` for that instance.
  Keep the tunnel open. Alternatively,
  use [SSH over Session Manager](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-getting-started-enable-ssh-connections.html)
  with the instance ID as `HostName` and the following directive. This starts
  a proxy for each new connection, not a listener. Both routes need SSM access,
  the CLI and plugin for the session, and working SSH authentication.

  ```sshconfig
  ProxyCommand aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p
  ```

- **Tailscale:** A tailnet IP or MagicDNS name can route to ordinary `sshd`
  with normal SSH authentication. If enabled, [Tailscale SSH](https://tailscale.com/kb/1193/tailscale-ssh)
  handles tailnet port 22 instead. Both network and SSH policy must permit
  the connection and user. A required interactive recheck can block automation.

**Operation and recovery.** Omit `mux` or use `auto` for remote tmux. To use
Zellij instead, specify `"mux": "zellij"` with `host` (tested with Zellij 0.46.2).
The SSH check above checks tmux only. Remote children run in a detached session and cannot spawn interactive descendants. Use
the returned `ssh -t` attach command to view one. The parent uses `ssh -T`
with `BatchMode=yes` for launch, polling, messages and cancellation. Each call
must complete within 15 seconds, including proxy setup. This is not a task
timeout. A lost reply does not prove that a launch or cancellation failed.
The parent waits for the remote reader before sending the task. After dispatch,
it keeps an uncertain launch registered. If the launch was interrupted, the
parent retries its stop with the same identifier when the route recovers.
Restore the route, resume the same parent in the same project, then check
status and artifacts before retrying. Model delivery is at least once. See the
[SSH troubleshooting steps](skills/pi-subagentura-debug/SKILL.md#remote-ssh-agents).

#### `subagent_interactive`

Starts a separate interactive `pi` process and returns launch details without waiting for task completion:

- sub-agent id
- pane/block id and mux backend (tmux, zellij, herdr, herdr-core, rex, wezterm, cmux, or kitty)
- `attach` command (works from outside the mux session)
- `focus` command (works from inside the same mux session)
- child Pi session file path
- artifact directory (events.ndjson + output.md)
- the window/tab name (in background mode, when reported by the backend)

Parameters:

- `task` — required initial task
- `agent` — optional [named agent](#named-agents) profile
- `name` — optional display name for the pane/session
- `persona` — optional system prompt appended to the child session
- `model` — optional model override
- `host` — optional OpenSSH alias for [remote execution](#remote-agents-over-ssh); omit for local execution
- `cwd` — optional local working directory; required absolute remote path with `host`
- `includeContext` — context mode selector: `true` includes the canonical parent session projection (including omission and replacement edits); `false` permits an explicit `context`; omitting both fields keeps the legacy independent mode
- `context` — optional explicit handoff when `includeContext: false`; capped at 64 KiB and never concatenated with the parent branch
- `routingDescription` — bounded responsibility persisted for top-level Orchestratorv2 routing; required by Orchestratorv2 policy and rejected outside that top-level mode
- `routingAliases` — optional bounded exact aliases for the responsibility; requires `routingDescription`
- `mux`: optional backend: `"auto"` (default), `"tmux"`, `"zellij"`, `"herdr"`, `"herdr-core"`, `"rex"`, `"wezterm"`, `"cmux"`, or `"kitty"`. For local launches in `auto` mode, environment markers identify candidates. Pi checks the live backend and this process's ancestry or controlling TTY to verify ownership. It uses the nearest verified terminal, not the focused tab. Detached tmux is the fallback only when there is no recognized host evidence. A conflict or unverified ownership blocks the launch. Auto does not switch to an unrelated backend or skip an unverified nearer mux for a verified outer one. An explicit choice overrides auto detection but retains that backend's launch checks. WezTerm requires `WEZTERM_PANE` and `WEZTERM_UNIX_SOCKET` from an attached pane and persists the socket for later operations. Rex requires a live Rex block and persists its server endpoint, session ID, and block ID for reload/rehydration. kitty requires `KITTY_WINDOW_ID` and a `unix:` `KITTY_LISTEN_ON` from the parent window and persists the remote-control address and a per-child nonce. See [Rex multiplexer support](docs/rex-multiplexer.md) for capability limits.

  **Herdr and Herdr Core use different backends.**

  - **Herdr (`herdr`)** uses the `herdr` CLI. Start Pi in a Herdr pane. A child opens in a background tab by default, or to the right of the parent pane with `background: false`.
  - **[Herdr Core](https://github.com/herdrdev/herdr-core) (`herdr-core`)** uses the `hc` CLI. On macOS or Linux, start Pi with `hc run --bg pi`, then `hc attach <id>`. The extension verifies `HC_TERMINAL_ID` and `HC_TERMINAL_SOCKET` and saves the child terminal ID and socket for reattachment. Each child gets an independent terminal, even with `background: false`. Use the returned `hc attach` command to view it and Ctrl+\ to detach. There is no pane split, native focus, or overlay.
    - The parent checks artifacts every five seconds. For idle Core terminals, it normally checks liveness every 30 seconds. A silent exit can therefore take longer to appear. New artifact data triggers a check on the same poll. Status requests and follow-ups check the terminal directly.
  - **cmux (`cmux`)** on macOS requires a local v2 Unix socket with caller TTY lookup and terminal paste. Auto and explicit selection both require cmux to resolve this Pi process's controlling TTY to the workspace and surface named by its `CMUX_*` markers. Background launches create a non-focused surface; `background: false` creates a focused split. Follow-ups, focus, and cancellation target the persisted socket, workspace, and surface. Bounded capture and current-client activity are not supported.
  - **kitty (`kitty`)** uses kitty remote control (`kitty @`) through the socket named by `KITTY_LISTEN_ON`. Enable remote control on a Unix socket in `kitty.conf`, for example `allow_remote_control socket-only` with `listen_on unix:/tmp/kitty`, and start Pi in a kitty window. pi-subagentura is tested with kitty 0.51.1; the runtime does not check kitty versions. Only `unix:/absolute/path` and Linux abstract `unix:@name` addresses are accepted; `tcp:` and other forms are not.
    - **Auto selection.** Auto selects kitty when `KITTY_WINDOW_ID` and a `unix:` `KITTY_LISTEN_ON` are set and `kitty @ ls` over that socket lists the window with a process that is Pi or one of its ancestors. `KITTY_WINDOW_ID` without a usable `KITTY_LISTEN_ON` is not host evidence, so auto uses detached tmux. A usable `KITTY_LISTEN_ON` with a missing or invalid window ID, or a window that cannot be verified, blocks the launch. When Pi runs in tmux inside a kitty window, the tmux pane is the nearer verified owner and auto selects tmux. Earlier releases used detached tmux in kitty windows; to keep that, pass `mux: "tmux"` or unset `KITTY_LISTEN_ON` for Pi.
    - **Password-protected remote control is not supported.** Every command passes `--use-password=never`, and `KITTY_RC_PASSWORD` is removed from the command environment. If remote control requires a password, the ownership probe gets no listing and auto blocks with `host ownership not verified`. Use `mux: "tmux"` in that case.
    - **Environment.** Children run `/bin/bash --noprofile --norc` in a window kitty launches, so they receive kitty's own environment plus Pi's `PATH`, which the launch wrapper adds. Variables exported only in your shell startup files, such as provider API keys, are not inherited. Herdr Core launches children the same way. Configure credentials through Pi's provider authentication or in the environment kitty starts with.
    - **Placement.** A background launch opens a new tab in the parent's OS window; `background: false` opens a window in the parent's tab. Both keep focus on the parent. kitty's current layout places the window; pi-subagentura does not change layouts, tab order, or window sizes.
    - **Identity.** kitty reuses window IDs, so each child gets a random `pi_subagentura` user variable. Follow-ups, focus, capture, and cancellation match both the window ID and that value.
    - **Launch.** kitty reports `send-text` and `send-key` as successful even when it delivered nothing, so Pi does not treat their exit status as proof. Pi types the launch command after a step that creates a file in a private temporary directory, then sends Enter, and counts the child as started only when the shell creates that file. If the file does not appear within the timeout, Pi renames the directory first, so a line the shell reads later fails before it runs, and then reports the launch as failed. If Pi cannot check the file, the outcome is unknown, and a workflow does not retry that agent in-process.
    - **Follow-ups.** Pi checks the window identity before sending text and after sending Enter. If the final check fails, delivery is uncertain. Check the child before retrying. A matching window does not prove that the child read the message.
    - **Liveness.** A child is `dead` only when a successful `kitty @ ls` omits its window. A missing or changed `pi_subagentura` value, an unreachable socket, a failed or timed-out command, or an invalid or oversized listing gives `unknown`. Pi cannot confirm cancellation in these cases. After kitty exits, its children report `unknown`. There is no detach or reattach.
    - **Capture and viewer.** Capture reads `get-text --extent=all` under a 1 MiB read limit. If scrollback exceeds it, capture retries with `--extent=screen` and marks the result truncated. The supervisor's native viewer writes the snapshot to a private temporary file and opens a kitty overlay over Pi's own window that reads and deletes it, so the snapshot never appears in a command line. The overlay closes with Enter. Pi reports the viewer open only after the overlay has read the file; otherwise it closes the overlay and removes the file. Without kitty markers in Pi's environment, or when kitty runs on another host, it falls back to the portable Pi overlay. Attach and focus commands are both `kitty @ --to=<socket> --use-password=never focus-window '--match=id:<window> and var:pi_subagentura=<nonce>'`.

  Attached Zellij ownership limits are documented in [Rex multiplexer support](docs/rex-multiplexer.md).

- `background` — defaults to `true`. On backends that support pane splits, use `false` to open a visible pane beside the parent instead of a background window or tab. Herdr Core opens an independent terminal with either value. Use the returned `attach` command to view it.
- `completionPolicy` — `"each"` (default) or `"group"`; group errors are eligible before the named barrier, while success and cancellation wait for it
- `completionGroupId` — caller-declared named group ID required with `completionPolicy: "group"`; safe 1–128 character ID shared by related agents (max 32 members per group, 512 groups per parent session)

When an interactive Pi session starts, pi-subagentura checks native pane
ownership in the background, without Intercom. The agent's startup guidance
distinguishes detected candidates from a verified mux and pane. This check does
not measure focus and does not select a launch target. If automatic selection
fails before creating a pane, use `get_current_pane_activity` for a fresh check
instead of forcing a backend or repeating the failed launch. If the check
cannot verify a detected host, the tool text explains whether process
inspection failed or host ownership could not be verified. A verified pane
can still have `unknown` focus.

**Example inside cmux.** In the parent Pi, ask: “Start an interactive child to
review the diff against `master`. Report findings only.” Leave `mux` unset. If
Pi can verify the caller's surface, the child opens in the same cmux workspace,
even when tmux is installed. To require cmux explicitly, add `mux: "cmux"`;
the same ownership check still applies.

The spawn result describes the selected coordinated behavior.

The sub-agent's artifact contains protocol-v2 `events.ndjson`, mutable
`output.md` staging for an active turn, and immutable
`outputs/<eventId>.md` terminal snapshots selected by `turnId`. Unsupported
protocol-v1 artifacts are left untouched but are not readable by this runtime.

- Interactive children also have `get_current_pane_activity`, which reports
  whether their tmux, Zellij, or WezTerm pane is active for the user's current client,
  or whether their kitty window is focused (its OS window is focused, its tab is
  the active tab, and the window is that tab's focused window). Herdr, Herdr Core, cmux, and Rex do not expose a verified current-user focused-client probe, so
  their activity result remains neutral `unknown` rather than claiming user
  attention. Only children launched directly by a top-level Orchestratorv2
  session receive protocol guidance to check this before tools or extensions
  that may wait for user input. Other children and parent sessions receive the
  neutral activity result without changing their user-attention behavior.

The standalone interactive sub-agent **registry state** survives parent reloads and restarts. When spawned,
a per-(cwd) state file is written to `<cwd>/.pi/subagentura-state.json`.

Standalone interactive registry state and panes behave across these lifecycle actions as follows:

| Action                                            | State file                   | Panes                  | Rehydrated next start?                       |
| ------------------------------------------------- | ---------------------------- | ---------------------- | -------------------------------------------- |
| **Ctrl+D (quit) → restart with `--session`/`-r`** | Kept                         | Preserved              | ✅ Same session, parentSessionId matches     |
| **Ctrl+D → fresh `pi` (no session)**              | Kept                         | Preserved              | ❌ Different session, no match               |
| **`/reload`**                                     | Kept                         | Preserved              | ✅ Same session                              |
| **`/resume`** (switch to another session)         | Kept                         | Preserved              | ✅ If parentSessionId matches                |
| **`/new`**                                        | Removed if empty             | Tracked panes targeted | ❌ Clean slate                               |
| **`/fork`**                                       | Kept (owned entries removed) | Tracked panes targeted | ❌ Fresh fork does not rehydrate prior state |

> **Note:** `/new` keeps recovery records for other sessions. For standalone
> Herdr Core children, each live owner stops its children before exiting.
> An unconfirmed stop produces a warning and keeps the record. Reopen the
> original saved parent to check that tree. See [reset recovery](docs/ownership.md#herdr-core-reset-recovery).
>
> `/fork` targets the outgoing parent's own tracked panes. Neither operation
> can reliably stop a child whose recovery record cannot be read.
>
> Do not use `/new` or `/fork` to recover a child. Use `/reload` or reopen the
> same saved parent to recover supported records that still exist.

On `/reload` and `/resume`, the `session_start` handler rehydrates
the in-memory registry, filtering by `parentSessionId` so only subagents
created in the current session are restored. Protocol-v2 byte cursors, pending
delivery intents, receipts, coordinated policy, and group membership are
restored. Recovered groups are sealed before polling begins. Parent-session
completion and consumption entries reconcile notices and manifests so reload
does not unconditionally replay already-delivered work.

Implementation details for crash-safe ordering and delivery recovery are in the
[state-file invariants in the source repository](https://github.com/lmn451/pi-subagentura/blob/master/AGENTS.md#rehydrate-state-file-cwdpisubagentura-state-json).

#### Unified async supervisor and recursive children

Run `/subagents` or press `Ctrl+Alt+A` to open the portable async supervisor.
It combines standalone async in-process jobs, workflow jobs and their agent
records, and the persisted lineage of interactive children and grandchildren.
`/workflow-tree` remains available as a specialized workflow-only view.
The supervisor uses a subtle theme-colored dither texture to simulate a dimmed
backdrop behind its modal controls; terminal cells do not support true blur.

Standalone jobs are owner-scoped to the current parent session. Expanding a
workflow shows its recent agent attempts, phases, usage, and bounded omission
counts. Agent records are observational; cancelling the workflow signals its
in-flight agents. Interactive lineage can include descendants created from
different working directories. Interactive
children receive a minimal child runtime that can launch more interactive
children, but does not register in-process or workflow orchestration tools.
Recursion is bounded by the active orchestration policy: legacy orchestration
retains its depth of 8, while Orchestratorv2 defaults to depth 2, or depth 4 with
`--split` (main agent at depth 0). Three or more descendant levels are available
with split mode or an explicit override when useful; no minimum
nesting is required. Set `max-depth` or launch with
`pi --orchestratorv2 --split --subagentura-max-depth 6` for a different limit. Explicit
lower limits, including 0, remain authoritative throughout the native tree. Both
policies also cap the tree at 256 **live**
lineage nodes; manifests of exited agents are pruned so a long-lived session's
all-time spawn total never exhausts the budget. The supervisor shows active,
actionable work only. Cancelled, completed, malformed, orphaned, cyclic, and stale entries remain
available through retained artifacts but are hidden from the overlay. A footer
line reports how many nodes were hidden and why, whether the view is truncated,
and whether lineage refresh is failing, so hiding is never silent. Subtree
cancellation walks the raw lineage manifests rather than the displayed tree, so a
descendant past the depth or node cap is still cancelled and reported.

The overlay supports these controls:

| Key                    | Action                                                                                                                                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `↑`/`↓`, `j`/`k`       | Select an async job, workflow, or interactive lineage node                                                                                                                                              |
| `Enter`/`→`            | Expand type-specific activity, usage, agent records, or bounded artifact details                                                                                                                        |
| `x`                    | Cancel the selected running item; workflow and in-process cancellation propagates to owned agents                                                                                                       |
| `v`                    | For interactive agents, capture a bounded terminal snapshot through tmux/Zellij/Herdr/Herdr Core/Rex/WezTerm/kitty; Rex rejects reads beyond its hard 1 MiB buffer                                      |
| `n`                    | For interactive agents, open the optional native tmux popup, Zellij floating viewer, or kitty overlay; Herdr, Herdr Core, Rex, and WezTerm have no native overlay                                       |
| `f`                    | For interactive agents, focus the persisted pane/window; Herdr uses native `pane.focus`, Rex its public CLI, WezTerm `activate-pane`, and kitty `focus-window`                                          |
| `a`                    | For interactive agents, show the terminal-scoped attach command; Herdr Core uses `hc attach`, Herdr uses `herdr terminal attach`, Rex its public CLI, WezTerm `activate-pane`, and kitty `focus-window` |
| `X`                    | For interactive agents, confirm and cancel an actionable subtree deepest-first                                                                                                                          |
| `r`                    | Refresh registries, lineage, and pane liveness                                                                                                                                                          |
| `q`/`Esc`/`Ctrl+Alt+A` | Close the overlay without stopping agents                                                                                                                                                               |

**Known Herdr limitation:** the supervisor's optional `n` action cannot open
arbitrary content in a Herdr-native overlay. Herdr currently exposes overlay and
popup panes through installed plugin entrypoints rather than a generic public
viewer API, so pi-subagentura does not add a hidden plugin dependency. Bounded
capture (`v`), native pane focus (`f`), terminal attach commands, messaging,
status, and cancellation continue to work normally. Herdr's returned focus and
attach commands use the stable terminal ID rather than a transient pane ID.

Interactive row prefixes identify whether the item came from the live `[registry]`
or persisted `[lineage]`. Expanding a row shows its owner, root and parent IDs, cwd,
artifact directory, and Pi session file. A cancelled row disappears immediately.

Before pressing `f`, expand the selected interactive row to see its native return
hint. With default keymaps, tmux uses prefix + `;` for a split pane or prefix +
`l` for a detached window. Zellij uses `Ctrl+p`, then `p` for a split pane or
`Ctrl+t`, then `Tab` for a named tab. Herdr's supervisor `f` uses the native
`pane.focus` API; its returned focus/attach command is the truthful
`herdr terminal attach <terminal-id>` command. Rex focus commands target the persisted
server, session, and block through the public Rex CLI.
cmux focus and attach commands name the persisted socket, workspace, and surface.
kitty focus and attach commands name the persisted socket, window ID, and
per-child nonce.

Terminal capture is bounded by both bytes and lines. Expanded interactive
artifact details read only regular files and bound lifecycle-event reads to 8
KiB, output reads to 4 KiB, and displayed previews to 512 characters. Direct
interactive children remain in the root registry, while descendant completion
delivery remains owned by the Pi session that spawned that descendant.
Cancelling a descendant therefore does not inject its completion into the root
session, and cancellation preserves its artifact directory for later inspection.

#### Sub-agent completion protocol

Every interactive child runs protocol-only Pi lifecycle hooks and therefore
requires Pi SDK `>=1.2.0`. `before_agent_start` creates a provisional
turn, the first `turn_start` binds it to the persisted Pi user-entry id, tool
hooks record activity, and `agent_settled` records the authoritative completion
after retries, compaction, and queued continuations. When Pi accepts Enter while
streaming, it treats the message as steering inside the current agent run and
does not emit another `before_agent_start`. The child protocol therefore detects
the newly persisted steering user entry before its provider request and starts a
distinct artifact turn for it. The explicit CLI remains supported:

```bash
"${ARTIFACT_DIR}/cli.mjs" done 0       # success — parent reads the literal output.md path baked into the child prompt
"${ARTIFACT_DIR}/cli.mjs" error "msg"  # unrecoverable failure
# 'cancelled' is only set by the parent via cancel_interactive_subagent
```

The explicit completion command is mandatory for every initial and follow-up
turn. The child must complete these steps in order: write the final result to
`output.md`, run `cli.mjs done 0`, wait until exactly one completion event is
recorded successfully, then send its final assistant response. The command must
be the final tool call of the turn. If it fails to execute, the child must not
finalize; it fixes the failure and retries until completion is recorded. The
child lifecycle hook at `agent_settled` is a crash-safety fallback, not a
substitute for the explicit command. The system prompt, initial task footer,
and every injected follow-up prompt repeat this requirement so the command
remains the model's most recent instruction.

At each child turn start, mutable `output.md` is atomically reset without
touching earlier snapshots. Before each completion event, the current staging
file (including an empty file when the turn wrote nothing) is copied atomically to
`outputs/<eventId>.md` with byte count and SHA-256 metadata. Events are consumed
in physical NDJSON byte order; timestamps are display-only. The runtime accepts
protocol-v2 events and immutable `turnId` snapshots only. Existing protocol-v1
logs and numeric `output-N.md` files are left untouched but are not readable here.

See the [protocol-v1 compatibility inventory](docs/protocol-v1-compatibility.md)
for the current breaking-removal status and user-data behavior.

Immutable snapshots are limited to 1 MiB. The parent and generated child CLI
check the staging file size before reading it. If `output.md` exceeds the limit,
the completion is still recorded with `outputError.code = "output_too_large"`
and its observed byte count, but no immutable snapshot is created. The
coordinated manifest therefore has no snapshot reference. No completion path
injects mutable output into the parent context. The staging file remains available
for manual inspection in the artifact directory.

#### Coordinated completion delivery

Coordinated delivery is the default for asynchronous in-process jobs,
interactive agents, and background workflows. It separates the human channel
from the parent-model channel:

1. Every parent-visible standalone `done`, `error`, or `cancelled` completion,
   plus every background workflow aggregate completion, appends one deterministic
   `subagentura-completion` entry rendered in the TUI. This entry is excluded
   from LLM context, and event replay does not append it again. Workflow-owned
   child turns remain visible through workflow progress but do not publish
   directly.
2. The parent model receives one bounded, hidden `subagent-manifest` containing
   statuses and references—not child output. Interactive records point to the
   immutable `outputs/<eventId>.md` snapshot when available plus
   `events.ndjson`; legacy artifact fallback is not supported. In-process and
   workflow records point to `get_subagent_result` and `get_workflow_result`.
3. A ready manifest attaches to a pending human-initiated turn when possible.
   Otherwise Pi receives one triggered follow-up after the parent is safely
   idle. Human prompts and steering always take priority.

`completionPolicy` controls readiness:

- `"each"` (default) makes every independent result eligible immediately. Results that finish while the parent is busy are coalesced into one manifest at the next safe-idle dispatch; this is the default independent-delivery behavior.
- `"group"` requires the caller to provide one shared, explicit
  `completionGroupId`. Same-turn launch and task text do not infer relatedness.
  Register all members before the spawning parent turn settles; settlement seals
  the group and rejects late members. Error records bypass the group barrier and
  become eligible for model delivery before the group completes; this does not
  complete the group.
  Successful and cancelled results remain gated until every registered member is
  terminal. Per-member TUI notices still appear immediately, while busy-parent
  manifests wait for a safe-idle dispatch. An entirely consumed group does not
  trigger an empty turn.

A named group is advanced cross-call control. A group supports at most 32 distinct `source:sourceId` members, with at most 512 groups per parent session. `completionGroupId` is 1–128 characters and must match `[A-Za-z0-9][A-Za-z0-9._:-]*`. A source can satisfy a group only once; later turns from the same source/group are delivered independently as `each`.

The completion coordinator owns readiness, group barriers, TUI notice persistence, and compact manifest construction. When an idle manifest is ready, it passes through `sendCompletionTurn` with the actual parent streaming state. Non-v2 modes fall through to Pi's native `sendMessage`; idle Orchestratorv2 records its wake request, sends the hidden `subagent-manifest` with `triggerTurn:false`, then sends a separate hidden custom message of type `orchestratorv2-completion-wakeup` with `triggerTurn:true` and `details.orchestratorV2WakeId`. This native custom wake is not a synthetic user message. A streaming parent keeps Pi's native follow-up behavior.

Wake state is process-global because Pi can load delivery and lifecycle extension graphs as separate module instances. `before_agent_start` acknowledges only a message with `messageType:"custom"`, custom type `orchestratorv2-completion-wakeup`, and `details.orchestratorV2WakeId` matching the active wake ID; natural user messages and unrelated custom messages cannot acknowledge it. The request/acknowledgement ledger types and schema are unchanged. A missing run start receives at most three wake attempts separated by a 30-second watchdog, while durable acknowledgement writes retry at most three times with a one-second delay. Session replacement and shutdown clear both timers; reload/resume recover only delivered, unacknowledged wakes from the active parent branch. Coalescing and human-input priority are unchanged.

Successful terminal retrieval through `get_subagent_result`,
`get_workflow_result`, or `read_subagent_artifact` with output consumes the
matching pending record before returning it. Automatic and manual delivery share
the same receipts, so a consumed record is suppressed from normal subsequent
dispatch. This is not an exactly-once delivery guarantee: a crash around parent
dispatch can still replay a manifest as described below.
Workflow-owned process or in-process children never publish directly; only the
background workflow aggregate completion participates in coordinated delivery.

Interactive coordinated policy, group membership, and intents survive
same-session startup/reload/resume through `.pi/subagentura-state.json` and
parent session entries. Manual consumption first persists its receipt to a
private, session-scoped ledger beneath the parent Pi session directory, then
best-effort mirrors it into a parent session entry. If the ledger write fails,
result collection fails before the mirror is attempted; lifecycle retirement
has a separate best-effort path. In-process jobs and background workflows
remain parent-session scoped and are retired on session replacement. `new` and
`fork` do not import prior completion work.

Parent delivery fails closed behind durable notice storage. If `appendEntry`
fails, the notice remains pending and the manifest is withheld; later coordinator
activity retries without a tight loop. If the entry was written before an
exception, session-entry reconciliation prevents a duplicate. Deterministic
identities prevent routine replay, but Pi's synchronous `sendMessage` proves
dispatch rather than durable commit, so a crash in that separate window can still
replay a manifest.

#### Consumption-receipt persistence

Manual result consumption first appends its receipt and calls `fsyncSync` in a private,
session-scoped NDJSON ledger beneath the parent Pi session directory, outside
the project working tree. The path is keyed by the parent session identity and
is not shared across sessions. After the ledger append succeeds, the
coordinator best-effort mirrors the receipt into a parent session entry. A
ledger write failure blocks result collection even when `appendEntry` is
available; lifecycle retirement has a separate best-effort path. A partial
manager without a session directory uses a random process-private temporary
root and does not claim restart durability.

Readers take a fixed snapshot and enforce total byte, record-count, line,
identifier, and selector bounds. An over-budget or truncated snapshot is ignored
and advances to its end; this deliberately risks a duplicate manifest instead of
letting unchecked file data consume or retire trusted completions. Turn-scoped
receipts require the exact `turnId`, so source-only receipts cannot suppress
later interactive turns. Reconciliation resumes from the bounded high-water
mark for receipts appended afterward.

Session shutdown clears live coordinator state and records lifecycle
retirements: non-interactive session-scoped work is retired, while interactive
state and receipts remain eligible for same-session reload, resume, or restart.
`/new` and `/fork` also retire interactive work and do not import prior
completion work. Cleanup does not truncate or delete protected consumption ledgers,
so old private files can remain after a replacement session starts.

#### `get_interactive_subagent_status`

Lists tracked interactive sub-agents, attach/select commands, and session paths. It intentionally does **not** capture pane output to avoid consuming model context.

Parameters:

- `jobId` — optional interactive sub-agent id; omit it to list all tracked sessions

#### `cancel_interactive_subagent`

Kills the mux pane for an interactive sub-agent by id. Writes a `cancelled`
event and immutable output snapshot before killing the pane, so artifacts remain
self-describing. The tool result acknowledges the cancellation to the parent.
Under coordinated delivery, cancellation also creates one TUI-only terminal
entry and satisfies an `all-terminal` group barrier; any later manifest contains
only the bounded cancellation reference.

Parameters:

- `jobId` — required interactive sub-agent id returned by `subagent_interactive`

#### `send_interactive_subagent_message`

Sends a follow-up prompt to a running or idle interactive sub-agent by id. The
message is delivered into the child's existing REPL via the sub-agent's mux
backend (tmux send-keys, zellij write-chars + write 13, or kitty
`send-text --bracketed-paste=auto` followed by `send-key enter`), so the child's model
context is preserved — this is a true follow-up turn, not a fresh spawn.

Every persisted user entry produces a distinct artifact turn and immutable
completion snapshot. An idle follow-up resets future delivery to independent
`each`. A source can satisfy a completion group only once, so later turns from
that source/group are also delivered independently as `each`, even when steering
retained the active turn's persisted group metadata.

Workflow-owned children reject follow-ups until the workflow has consumed the
current result and the pane is idle. The first successful follow-up then promotes
the pane to standalone. The child calls `cli.mjs done 0` again when finished.

The tool refuses to send if the sub-agent is not registered, is neither `running`
nor `idle`, remains workflow-owned, or the mux rejects the send call. Each failure
returns a structured `isError: true` result.

Parameters:

- `id` — required sub-agent id
- `message` — required follow-up prompt text

#### `list_subagent_artifacts`

Lists all known interactive sub-agents: id, name, status, artifact directory, and
last-update timestamp. Use this to discover sub-agents that finished while the
parent was away.

#### `read_subagent_artifact`

Reads a sub-agent's protocol-v2 lifecycle events and, by default, the output for
the latest turn in physical event order. A completed turn returns its immutable
snapshot; a running turn returns its current staging `output.md`, even when an
earlier turn has completed. Empty or missing current staging never falls back to
an earlier snapshot.

For SSH agents, reads use the last synchronized local copy. The parent polls
hosts independently, backs off on failure and fetches a backlog in batches.
A running turn can return `pending` and `null` until a stable, bounded draft is
available for that turn. A status request for one agent refreshes its mirror;
listing all agents does not wait for unreachable hosts.

For a selected terminal `error`, the model-facing response includes a separate
status and explicitly untrusted diagnostic, even when the immutable snapshot is
empty. The recorded `errorMessage` or `message` is passed through without parsing
or credential redaction; provider diagnostics may include credential-shaped text.
Markup delimiters are escaped before insertion into the wrapper, and the
diagnostic is capped at 512 UTF-8 bytes including any truncation marker. The
boundary labels the text as data but
is not a prompt-injection defense. Existing snapshot output sanitization,
snapshots, manifests, and telemetry are unchanged.

`since` filters only the returned events, not output selection. A successful read
that returns a terminal snapshot consumes that turn's pending coordinated
delivery; staging and events-only reads do not.

Protocol-v2 completions map each Pi-derived `turnId` to an immutable
`outputs/<eventId>.md` snapshot. Pass `turnId` to select a historical snapshot
even while a follow-up runs. The response's `details.outputHistory` lists the
available `turnId`/`eventId` mappings. Unsupported protocol-v1 artifacts and numeric
`output-N.md` snapshots are not read or migrated.

Parameters:

- `id` — required sub-agent id
- `since` — optional unix-ms timestamp; only return events with `ts >= since`
- `includeOutput` — include the output (default `true`)
- `turnId` — optional protocol-v2 Pi turn id, up to 256 characters; read its immutable `outputs/<eventId>.md` snapshot

### `list_available_models`

List all available AI models with auth status. Use this to validate model identifiers before passing them to subagent tools — prevents silent fallback to the parent session model.

Parameters:

- `filter` — optional substring filter for provider or model name
- `authOnly` — if true (default), only return models with configured auth

## Example prompts

- “Use a sub-agent to review this change and list risks.”
- “Use an isolated sub-agent to propose a README outline for this repo.”
- “Spawn a context-aware sub-agent to continue debugging while we keep planning here.”
- “Run a sub-agent in the background to run the test suite, then notify me when done.”
- “Spawn two isolated async sub-agents to review this code from different angles, then collect both results.”
- “Start an interactive sub-agent in tmux for investigating the auth bug; give me the attach command.”
- “Open an interactive sub-agent in a visible zellij pane so I can watch its tool calls live.”
- “Attach to the existing interactive sub-agent and send it a follow-up without losing context.”

## Anonymous product telemetry

Anonymous product telemetry is enabled by default. The extension sends
best-effort lifecycle and operation events directly to PostHog's public capture endpoint so
the maintainers can understand which execution modes are useful and where
sub-agent completion or collection breaks down.

Each root session/tree uses a random correlation UUID, not a person, installation,
machine, repository, or project identity. Telemetry excludes prompts, tasks,
arguments, messages, outputs, raw errors, provider responses, paths, and runtime
agent/job/workflow/session identifiers. Capture is best-effort and is not retried;
missing completion events do not prove a crash or failed task.

The authoritative event schema, closed dimensions, recovery behavior, privacy
limits, measurement caveats, and PostHog report queries live in
[User-impact telemetry and PostHog reports](docs/telemetry.md).

### Traffic provenance

Every event includes closed `traffic_origin`: `usage`, `development`, `test`, or
`unknown`. Missing or invalid provenance is `unknown`, never evidence of
production use. To label a deliberately classified run:

```bash
PI_SUBAGENTURA_TELEMETRY_ORIGIN=usage pi
PI_SUBAGENTURA_TELEMETRY_ORIGIN=development pi
```

Marking a run `test` disables normal capture, as do the existing CI/Vitest/test
and privacy opt-outs; origin cannot re-enable any of them. For marker
normalization, child inheritance, and recovery precedence, see the
[telemetry reference](docs/telemetry.md).

### Disable telemetry

For a persistent opt-out across Pi sessions, set the global `telemetry` setting
to `"false"` with `/extension-settings`, or edit
`~/.pi/agent/settings-extensions.json` directly:

```json
{
  "pi-subagentura": {
    "telemetry": "false"
  }
}
```

To disable telemetry for one project, add the same setting to
`<project>/.pi/settings-extensions.json`, using the authoritative session cwd:

```json
{
  "pi-subagentura": {
    "telemetry": "false"
  }
}
```

Project-local persisted telemetry is resolved before the global value. Both
local `"true"` and local `"false"` override whatever global value is stored.
Consequently, a checked-in project-local `"true"` can re-enable telemetry in
that project even when the global persisted value is `"false"`; this is an
explicit privacy tradeoff. A local `"false"` can conversely disable telemetry
when the global value is `"true"`. If neither scope has a valid value,
telemetry defaults to `"true"`.

Environment opt-outs and `--no-subagentura-telemetry` are higher-priority than
persisted settings and are evaluated first. They still disable telemetry even
when either global or project-local persistence says `"true"`.

You can also make the opt-out persistent through the shell environment that
launches Pi. For example, add this to `~/.zshrc`, `~/.bashrc`, or the
equivalent shell profile:

```bash
export PI_SUBAGENTURA_TELEMETRY=0
```

Reload the profile and restart Pi. The environment opt-out is inherited by
recursive interactive children.

For a single invocation, use any of:

```bash
pi --no-subagentura-telemetry
PI_SUBAGENTURA_TELEMETRY=0 pi
DO_NOT_TRACK=1 pi
PI_OFFLINE=1 pi
```

Telemetry is also disabled automatically under `PI_OFFLINE`, `CI`, `VITEST`,
or `NODE_ENV=test`.

For every switch below except `NODE_ENV`, surrounding whitespace and letter case
never change how the value is read, and an unset or empty variable is never a
decision. `NODE_ENV` is the exception: it is compared literally, so only the
exact lower-case `test` counts. Which values mean "false" depends on which way
the switch points:

| Variable                   | Disables telemetry when                                     | Does **not** disable telemetry when        |
| -------------------------- | ----------------------------------------------------------- | ------------------------------------------ |
| `PI_SUBAGENTURA_TELEMETRY` | set to `0`, `false`, `off`, or `no`                         | set to anything else, or unset             |
| `DO_NOT_TRACK`             | set to anything except `0` or `false` (`1`, `off`, `no`, …) | unset, empty, `0`, or `false`              |
| `PI_OFFLINE`               | set to anything except `0` or `false` (`1`, `off`, `no`, …) | unset, empty, `0`, or `false`              |
| `CI`, `VITEST`             | set to anything except `0`, `false`, `off`, or `no`         | unset, empty, `0`, `false`, `off`, or `no` |
| `NODE_ENV`                 | exactly `test` (compared literally)                         | any other value                            |

The asymmetry is deliberate. `DO_NOT_TRACK` and `PI_OFFLINE` are opt-out
requests, so setting them to a value this code does not recognize keeps
telemetry off — `DO_NOT_TRACK=off` and `DO_NOT_TRACK=no` still opt out, and only
the unambiguous `DO_NOT_TRACK=false` or `DO_NOT_TRACK=0` cancels the request.
`CI` and `VITEST` merely describe an environment, so `CI=off` reads as "not CI"
and leaves telemetry enabled. To turn telemetry off without ambiguity, use
`pi --no-subagentura-telemetry` or `PI_SUBAGENTURA_TELEMETRY=0`.

With telemetry disabled the extension performs no telemetry-related writes: it
does not create `.pi/`, take the state lock, or touch
`.pi/subagentura-state.json` — except once, to clear a correlation an earlier
opted-in run left behind.

## Development

Use pnpm 12.31.0 for local development. See [worktree setup](docs/bun.md).

```bash
pnpm install --frozen-lockfile
pnpm test
pnpm run pack:check
```

### Testing the checkout in Pi

Editing this repository does not update a separately installed
`npm:pi-subagentura`. Check `pi list` and the enabled extension path in
`pi config` before debugging a missing feature. To try the checkout for one
invocation from the repository root, without loading the installed extensions:

```bash
pi --no-extensions -e ./src/subagent.ts --skill ./skills/pi-subagentura-debug
```

This disables other discovered/configured extensions for that invocation too.
It does not change package settings or select the checkout for interactive
children, which launch their own `pi` process in the requested `cwd`. For an
existing session, enable the local checkout and disable the npm extension in
that project's configuration before `/reload`. Collect any running in-process
or background workflow results first; `/reload` cancels those jobs.

### Branch preview releases

Maintainers can create a non-npm preview release from any branch through the **Branch Preview Release** GitHub Action. It verifies the branch, moves a `branch-<sanitized-branch>` tag to that commit, creates/updates a prerelease, and uploads the `npm pack` tarball plus checksums for inspection.

Pi consumes the preview through the git tag:

```bash
pi install git:github.com/lmn451/pi-subagentura@branch-feat-example
pi -e git:github.com/lmn451/pi-subagentura@branch-feat-example
```

The attached release tarball is for manual download/auditing; Pi installs the package from the git ref.

### Debug logging

Set `SUBAGENT_DEBUG_LOG_DIR` to a private directory before starting Pi to enable
local JSONL diagnostics. The logger appends to `debug-YYYY-MM-DD.jsonl` with
`timestamp`, `level`, `event`, and event-specific fields; it is inactive when
the variable is unset.

- `tool_start` records `toolName` and full `args` for tools invoked by
  **in-process** sub-agents.
- `extension_tool_call` records `toolName` and full `args` for pi-subagentura
  tool executions in the Pi process where the extension is loaded.

Logs can include task/persona text, paths, identifiers, and tool contents.
Keep them private and redact entries before sharing. These local diagnostics
are separate from anonymous telemetry.

The normal and mutation test configurations clear an inherited
`SUBAGENT_DEBUG_LOG_DIR` to keep synthetic test failures out of runtime logs.
Logging tests explicitly opt into temporary test-owned destinations; see
[test isolation](docs/interactive-subagent-test-isolation.md#vitest-worker-quarantine).

Unknown interactive mux liveness probes also write one `interactive_mux_probe_unknown` event per tracked pane per outage. Herdr includes the closed `failureReason` values `timeout`, `command_error`, or `malformed_response`; the event omits pane and session identifiers, raw errors, and command output. This local diagnostic is separate from anonymous telemetry; see the [telemetry reference](docs/telemetry.md) for runtime-failure attribution.

```bash
mkdir -p .pi-debug
SUBAGENT_DEBUG_LOG_DIR="$PWD/.pi-debug" pi
```

For **interactive children**, configure `SUBAGENT_DEBUG_LOG_DIR` in the
multiplexer session/server or the child's shell environment before launching
the child. The generated launch script does not explicitly export this variable;
do not assume an inline setting on the parent Pi command reaches a new mux pane.
Use an absolute path to avoid resolving the directory relative to a different
child `cwd`. This enables the child's local extension diagnostics, not a trace
of every built-in tool it invokes.

### Inspecting tool arguments

On this branch (unreleased), press **Ctrl+O** (Pi's default tool-output expansion
shortcut) in the TUI. Pi-subagentura calls retain their compact summary when
collapsed; expanded calls add a **Parameters:** block containing the supplied
arguments as JSON.
This displays the call arguments, not a list of every schema parameter or
omitted default. It does not require debug logging.

The [pi-subagentura-debug skill](./skills/pi-subagentura-debug/SKILL.md) covers
launch, working-directory, multiplexer, state-persistence, and artifact
troubleshooting. It is included in the package tarball and registered under
`pi.skills`, so Pi discovers it for agent selection and the `/skill:` command
when the package is loaded as a Pi package. Discovery is agent guidance, not a
guaranteed invocation or runtime error hook. For unsupported state/schema or
persistence errors, interactive spawn failures (including before pane creation),
or mux/artifact/completion symptoms, explicitly ask the agent to load
`/skill:pi-subagentura-debug` when exposed. Loading the checkout's extension file
alone does not load package skills; pass `--skill ./skills/pi-subagentura-debug`
when running that extension directly. Use `pi list` and `pi config` to confirm
the package and version Pi actually loaded.

Interactive spawning also validates that the resolved `cwd` exists and is a
directory before creating a pane; create a requested worktree before spawning.

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](./CONTRIBUTING.md).

A pre-commit hook formats staged files (via `simple-git-hooks` + `lint-staged`). A pre-push hook runs `pnpm run format:check` across the repository.

Install or refresh the hooks with `pnpm run hooks:install`. To skip a hook once, set `SKIP_SIMPLE_GIT_HOOKS=1`. To reformat the repository:

`pnpm run format`.

## License

[MIT](./LICENSE)
