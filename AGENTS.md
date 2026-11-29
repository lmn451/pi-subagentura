# pi-subagentura — Agent Guidelines

A public [Pi](https://pi.dev) extension that adds in-process and attachable sub-agent tools. This file is for AI coding agents (and humans) working on the codebase.

## What this project is

- **npm package** `pi-subagentura` — published via OIDC trusted publishing on push of a `v*` tag.
- **Pi extension** — single entry point: `./src/subagent.ts` (declared in `package.json#pi.extensions`).
- **TypeScript, ESM, strict mode**, `target: ESNext`, Node ≥ 22.23.2, Pi SDK ≥ 1.2.0 (development pin 1.4.0). CI verifies the minimum Node runtime and both the minimum and latest published Pi SDKs.
- **Runtime deps** are `@juanibiapina/pi-extension-settings`, `acorn`, and `is-path-inside`. Pi SDKs are peer dependencies.
- **Tests** are Vitest suites under `tests/` as `*.test.ts`; the npm scripts define the unit, property, multiplexer, Pi-session, and terminal subsets.
- **CI** is a single GitHub Actions workflow: typecheck → tests → published-tarball smoke → pack dry-run.

## Build / test / verify

Always run all of these before committing:

```bash
npm run typecheck   # source/test compilation plus scoped boundary checks
npm test            # vitest run
npm run format:check  # oxfmt --check
npm run pack:check  # npm pack --dry-run, mirrors the publish step
```

The pre-commit hook (`simple-git-hooks` → `lint-staged` → `oxfmt`) formats staged files. The pre-push hook runs the third command across the repository. Install or refresh both with `npm run hooks:install`. Skip either for emergencies with `SKIP_SIMPLE_GIT_HOOKS=1`.

`tsconfig.core.json` incrementally enables `noUncheckedIndexedAccess` and
`exactOptionalPropertyTypes` for dependency-light identifier and usage modules
and the public workflow declarations. Additional negative compile-time
contracts live in `typechecks/`, outside the ordinary test compilation.
`tsconfig.worker.json` checks the JavaScript worker and RPC decoder with
`checkJs`. Keep both checks in the mandatory `typecheck` script.

## Source layout (the 30-second tour)

The table below is abbreviated; see [architecture.md §13](./architecture.md#13-complete-src-inventory) for the exhaustive source map.

| File                                                                 | Purpose                                                                                                                                                                                                           |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/subagent.ts`                                                    | **Entrypoint/barrel.** Default export registers all tool groups and session handlers; re-exports internals for test access.                                                                                       |
| `src/tools/in-process.ts`                                            | `subagent_with_context`, `subagent_isolated`, async job management tools (`get_subagent_status`, `get_subagent_result`, `cancel_subagent`, `prune_subagent_jobs`), and `list_available_models`.                   |
| `src/tools/interactive.ts`                                           | Interactive sub-agent tools (`subagent_interactive`, `get_interactive_subagent_status`, `cancel_interactive_subagent`, `send_interactive_subagent_message`, `list_subagent_artifacts`, `read_subagent_artifact`). |
| `src/session-handlers.ts`                                            | `session_start`/`session_shutdown` handlers; poller interval setup/teardown on extension load/reload/shutdown.                                                                                                    |
| `src/artifact-poller.ts`                                             | Per-tick byte-ordered v2 artifact walk, coordinated delivery enqueue, and UI activity updates.                                                                                                                    |
| `src/rehydrate.ts`                                                   | Reconstruct persisted cursors, queues, and delivery receipts on session start/reload/resume.                                                                                                                      |
| `src/helpers.ts`                                                     | `startSubagentJob` primitive (in-process sub-agent runner), `formatUsage`, job registry and cleanup.                                                                                                              |
| `src/launch-model.ts`                                                | Exact child launch model choice and assistant model evidence.                                                                                                                                                     |
| `src/artifact.ts`                                                    | Protocol-v2 artifacts, immutable `outputs/<eventId>.md`, byte readers, and current state-v2 helpers.                                                                                                              |
| `src/child-protocol.ts`                                              | Child Pi lifecycle hooks registered only after one-use artifact ownership validation.                                                                                                                             |
| `src/child-artifact-ownership.ts`                                    | Parent-issued, mode-0600 one-use bootstrap credentials bound to a child artifact directory.                                                                                                                       |
| `src/delivery.ts`                                                    | Bounded durable coordinated delivery queue and deterministic delivery IDs.                                                                                                                                        |
| `src/completion-coordinator.ts`                                      | TUI-only completion entries, each/group barriers, manual consumption, human-priority manifest attachment, and parent continuation.                                                                                |
| `src/interactive-tmux.ts`                                            | `InteractiveSubagentState` and registry, launch-script builder, mux backend dispatch (is-alive, send-keys, kill-pane).                                                                                            |
| `src/multiplexer{,-contracts,-tmux,-zellij,-herdr,-rex,-wezterm}.ts` | Dependency-light mux contracts/helpers, pluggable tmux/Zellij/Herdr/Rex/WezTerm backends, and runtime backend selection.                                                                                          |
| `src/usage.ts`                                                       | SDK-free usage normalization and aggregation primitives shared by workflow and Pi helpers.                                                                                                                        |
| `src/subagent-artifact-cli.ts`                                       | Tiny `cli.mjs` wrapper called by the child: `cli.mjs done N` / `cli.mjs error "msg"`.                                                                                                                             |
| `src/notifications.ts`                                               | Shared output sanitization and v2 completion classification.                                                                                                                                                      |
| `src/rendering.ts`                                                   | TUI rendering helpers: `renderSubagentCall`, `renderSubagentResult`, `renderInteractiveStateSummary`.                                                                                                             |
| `src/schemas.ts`                                                     | TypeBox schemas for tool parameter validation (`BaseParams`, `InteractiveParams`, etc.).                                                                                                                          |
| `src/workflow*.ts`                                                   | Workflow tool/core/worker/job/UI modules. Worker execution is isolated from the parent thread but the VM is not a security boundary.                                                                              |
| `tests/test-utils.ts`                                                | `importFresh` helper used by tests to reset module-local state; session scopes and mux test state have separate cleanup.                                                                                          |

## Code conventions

- **Follow existing project style.** This codebase uses 2-space indents, double quotes, semicolons, trailing commas, and ~80-char lines (matches the `.oxfmtrc.json` configuration). Don't reformat unrelated code.
- **Functions under ~50 lines** is the soft guideline; the per-tool blocks in `src/tools/in-process.ts` and `src/tools/interactive.ts`, and the per-test `it()` blocks run longer when they need to.
- **Comments only for non-obvious logic** — protocol invariants, the "why" of a guard, the "what this is NOT" of a deliberate limitation. No restating the code.
- **Declare all variables BEFORE conditional blocks that may return early.** `const`/`let` are hoisted into the TDZ; `if (cond) { return ... }` references before declaration throw at runtime. TypeScript's `no-use-before-define` (strict mode) catches this.
- **Errors must be explicit.** No silent `catch {}`. If you must swallow, comment why. `try { ... } catch { /* reason */ }` is the pattern.
- **Runtime logging uses `debugLog`.** Do not call the host `console.*` methods from published runtime source; route diagnostics through `debugLog` from `src/helpers.ts` so logging stays opt-in and cannot corrupt the Pi TUI. The workflow sandbox's injected `console` API is allowed only when its methods route through the workflow logger.
- **Never hardcode secrets, API keys, or tokens.** This package is published publicly; anything sensitive goes through the Pi SDK's auth path.

## Project-specific gotchas

These are non-obvious behaviors that have bitten people. Read them before touching the relevant code.

### Child launch model selection

Read the launch tool description and the current conversation. Pass the user's
model choice explicitly as `model: "provider/exact-model"`. Use
`inheritModel: true` only to request the immediate caller's exact current
model. Otherwise, you can omit both fields. An in-process launch then uses the
caller model or the Pi SDK default; child Pi startup selects the model for a
process launch. A permitted workflow fallback uses the in-process defaults.
Do not report a request as the actual model without assistant/provider
evidence. See [child model selection](README.md#child-model-selection).

### Configuration sources and telemetry opt-outs

Configuration has three source families: environment variables, persisted
extension settings, and launch flags. Persisted extension settings use
`~/.pi/agent/settings-extensions.json` globally and
`<authoritative-session-cwd>/.pi/settings-extensions.json` locally when an
authoritative cwd is available. Without an authoritative cwd, read only the
global file; never fall back to Node's process cwd.

Persisted settings use these precedence rules:

- `telemetry`: project-local value, then global value, then the default
  `"true"`. Both persisted strings `"true"` and `"false"` are valid; a local
  `"true"` can explicitly override a global `"false"`, and a local `"false"`
  can override a global `"true"`.
- `max-depth`: project-local value, then global value, then the default `2`
  (`4` for `--orchestratorv2 --split`). Explicit values, including `2` and `0`,
  override the split default.
- `hide-agent-list`: global-only; any project-local value is ignored.

Environment opt-outs and the `--no-subagentura-telemetry` negative launch flag
are evaluated before persisted telemetry settings and cannot be overridden by a
persisted `"true"` value. The positive `--subagentura-telemetry` launch flag is
not an opt-out. The `--subagentura-max-depth` launch flag overrides persisted
`max-depth` for the current run, while `--subagentura-hide-agent-list` can only
turn hiding on.

Malformed persisted files or values are non-fatal in every scope that is read:
report the validation failure without exposing file contents, ignore the
invalid candidate, and continue to the next applicable scope or default.

### Telemetry schema invariants

The authoritative schema, privacy, provenance, attribution, and reporting
contracts are maintained in [docs/telemetry.md](./docs/telemetry.md). Keep
implementation aligned with that reference and `src/telemetry.ts`.

### Physical byte order is authoritative

Protocol-v2 event identity is `eventId` plus Pi-derived `turnId`. The poller
advances `eventByteCursor` using complete NDJSON line offsets. Timestamps are
display/TTL metadata only; never use them for ordering, deduplication, snapshot
association, injection, or delivery cursors.

### `cli.mjs done` is the contract for interactive sub-agents

The child lifecycle hooks capture `agent_end` messages and append the
authoritative completion only at `agent_settled`, after retries, compaction, and
queued continuations. The first `turn_start` binds the provisional turn to the
persisted Pi user-entry id. `cli.mjs done N` remains an explicit compatible
signal, but is idempotent by `turnId`; a late call cannot duplicate a snapshot
or delivery. Protocol v2 has no timeout-based auto-done heuristic.

Pi treats Enter during streaming as steering within the existing agent run and
does not emit another `before_agent_start`. The child protocol must rotate to
the newly persisted user-entry id in `before_provider_request`; otherwise that
turn's `done` is deduplicated against the prior turn and its output is lost.

Snapshot writers must enforce `MAX_OUTPUT_SNAPSHOT_BYTES` before reading or
copying child-controlled `output.md`. Oversized staging output records explicit
`outputError` metadata and must never be loaded synchronously into the parent.

### `extractJson` in `src/workflow-core.ts` is dependency-free on purpose

The runtime validation in the workflow tool (`validateSchema`, `extractJson`) is a hand-rolled JSON Schema subset, not a dep. This is intentional: the tool is in-process and must not pull `ajv` or similar into the parent Pi install. Don't replace it with a library without a strong reason.

### The `workflow` VM is a determinism aid, not a security boundary

`runInNewContext` is not an escape-proof jail. The workflow VM uses null-prototype sandboxes, guarded `Date`/`Math`, and disabled string/wasm code generation to block known accidental escapes (including constructor-chain `Function` calls), but workflow scripts are still trusted agent-authored code. Do not expose workflow execution to arbitrary user-supplied JavaScript without adding real process-level isolation and a security review.

### Coordinated completion is two-channel

The coordinated async default is `completionPolicy="each"`; grouped work must
use `completionPolicy="group"` and a bounded explicit `completionGroupId`.
Registration happens at spawn. Every parent `agent_settled` seals its registered
groups, and a group itself becomes ready only after all members are terminal.
Error records bypass the group barrier for delivery before the group is ready;
this does not complete the group. Successful and `cancelled` records remain
gated until the group is ready. Late members are rejected.

Each parent-visible standalone terminal record and each background workflow
aggregate appends
one deterministic `subagentura-completion` entry. Workflow-owned child turns are
suppressed. The entry is rendered in the TUI with
`appendEntry`/`registerEntryRenderer` and must never enter model context. The only
automatic model payload is one bounded, hidden `subagent-manifest` with immutable
artifact references or explicit result tool IDs. Independent ready work coalesces
while the parent is busy. Human input wins: `before_agent_start` attaches the
manifest to the natural turn instead of queuing a competing follow-up.

Successful terminal reads through `get_subagent_result`,
`get_workflow_result`, or output-bearing `read_subagent_artifact` must append a
consumption receipt before returning. Workflow-owned child agents never publish
directly; only their background workflow aggregate does. Preserve that suppression
on both
process and in-process runner paths.

Manual consumption appends and calls `fsyncSync` on the private receipt ledger beneath the parent Pi session directory before mirroring
the receipt into Pi. Pi can expose an entry in memory before its disk write fails;
that entry alone must not unlock result collection. Receipt-ledger reads also call `fsyncSync`
their snapshot before accepting it. Lifecycle retirement may still use Pi when
the ledger is unavailable, because the corresponding jobs are being removed.

Durable notice persistence gates parent manifests. Retain failed notice appends for
a later bounded retry, reconcile append-then-throw against session entries, and
never spin while storage remains unavailable. Keep groups bounded to 32
`source:sourceId` members, 512 groups per parent session, and safe 1–128 character
IDs. A source satisfies a group once; later turns are independent `each` records.

### Background workflows are parent-session scoped

Background workflow jobs and in-process async sub-agent jobs do **not** survive
parent session replacement. On every `session_shutdown` reason (`reload`,
`resume`, `quit`, `new`, and similar), `src/session-handlers.ts` suppresses late
workflow completion hooks, aborts running workflow workers, and clears
`workflowJobRegistry`. Suppression must happen **before** abort/clear so a promise
that settles during shutdown cannot notify the next parent session through the
global Pi reference.

This intentionally differs from interactive sub-agents: their mux processes and
artifact-backed state can survive reload/resume/quit and be rehydrated. Do not
make background workflows survive reload by merely retaining the global
registry; safe survival requires persisted job state plus rebinding `runAgent`
and notification delivery to the new parent context.

### Rehydrate state file (`<cwd>/.pi/subagentura-state.json`)

The interactive sub-agent registry is persisted to a per-(cwd) state file on
`launchInteractiveSubagent`. The file stores the minimum fields needed to
rehydrate pane/artifact identity plus completion policy/group metadata. On
`session_start`, the schema-v2 reader reconstructs artifact/session byte cursors,
the active turn, pending delivery intents, and delivery receipts. Coordinated
completion and consumption entries remain parent-session records; rehydrate
reconciles them, registers restored interactive group members, and seals recovered
groups before polling.

**Crash-safe ordering at both write sites:**

- **Spawn** — write the state file BEFORE registering the child in its owning
  `SessionScope.interactiveStates` map.
  A crash between the two is recoverable on next reload.
  A crash before the write leaves no zombie.
- **Poll enqueue** — persist the delivery intent before advancing the artifact
  byte cursor. A crash may duplicate dispatch, but cannot silently drop it.

**Rehydrate on startup, reload, and resume:**

The `session_start` handler checks `event.reason` and rehydrates when the
reason is `"startup"`, `"reload"`, or `"resume"`. This means subagents that
survived a Ctrl+D (quit) will reappear in the registry on the next pi launch.
On explicit fresh starts (`"new"`, `"fork"`), the state file is ignored: the
prior owner is never rehydrated. On shutdown for either reason, under the
state-file lock, retire only rows whose persisted `parentSessionId` exactly
matches the outgoing parent; remove its telemetry header only if it also
matches. Preserve every other row, including rows written by peer processes in
the same cwd, and do not remove the shared
`.pi/subagentura-routing.json` cache. On `session_shutdown(reason="quit")`, panes
and state are preserved so subagents survive a restart.

Standalone interactive panes are preserved for continuity transitions (`startup`,
`reload`, `resume`, and `quit`) and unknown lifecycle reasons. Automatic lifecycle
cleanup destroys them only for intentional fresh-session transitions (`new` and
`fork`); workflow-owned panes retain their generation-scoped cleanup. Parent
cancellation completion events keep `source="parent"` for compatibility and add
closed-enum `cancellationOrigin` and `cancellationLifecycleReason` diagnostics.

Lineage authority is explicit process state, never ambient `PI_SUBAGENTURA_*`
metadata. The active `SessionScope` carries a typed lineage context. Child launchers
write that context to a mode-0600 one-use bootstrap and export only its path. The child
atomically claims and unlinks the bootstrap before registration; lineage credentials expire
after 60 seconds, cancellation/fresh transitions retire unclaimed files, and reloads
reuse the process-local copy. Without an explicit context, the supervisor may show
and act on direct registry entries but must not project persisted lineage.

Child artifact lifecycle authority uses a separate mode-0600 one-use bootstrap,
bound to the exact artifact directory. It does not expire by clock, so a delayed
launch can still claim it. The launcher exports its path in
`PI_SUBAGENTURA_ARTIFACT_BOOTSTRAP`; the child atomically claims and removes it
before registering `child-protocol`. Cancellation and fresh transitions retire
unclaimed credentials. Cleanup removes claim files only after their owner process
has exited. If cleanup runs before exit, it preserves the claim for a later pass;
the claimed filename cannot authorize hooks. `PI_SUBAGENTURA_CHILD=1` and
`ARTIFACT_DIR` are not authority. This prevents nested Pi processes from
registering hooks under an outer child's artifact identity after inheriting the
launch environment. It is an accidental-inheritance boundary, not an OS security
boundary against malicious same-UID code, which can already access the user's
files and mux.

Vitest setup strips lineage/bootstrap variables globally, and lineage tests opt into
temporary contexts. Legacy lineage identity/depth environment variables are
intentionally ignored. A mixed-version child without a bootstrap degrades to
direct-registry-only lineage and cannot recursively spawn interactive children until
it is respawned; it must never reconstruct cancellation authority from inherited env.

**Delivery receipts:** Rehydrate reconciles deterministic interactive
`deliveryId` values plus coordinated completion, manifest, and consumption
entries in the matching parent session. The synchronous Pi API proves dispatch,
not durable commit, so automatic manifest delivery is at-least-once and a
crash-window duplicate remains possible. In-process jobs and background workflows
remain process/session scoped and are retired rather than rehydrated.

**Edge cases:**

- If `parentSessionId` is omitted (e.g. programmatic spawns from tests),
  the file is not written; no rehydrate happens on reload.
- If the state file is missing on `session_start`, rehydrate is a silent no-op.
- If a rehydrated entry's pane is dead, `deriveInteractiveSubagentStatus`
  sets `status="exited"` or `status="unknown"`; registry entry is retained
  so `list_subagent_artifacts` can still surface it before the next cleanup.
- The schema is versioned (`schemaVersion: 2`). Unsupported older or removed-field
  state is preserved, not migrated or rewritten; runtime operations requiring
  unsupported state fail closed.

### Debug-skill trigger

When Pi exposes the repository's `pi-subagentura-debug` skill, explicitly load it (`/skill:pi-subagentura-debug`) before diagnosing relevant errors. This includes unsupported schema or removed-field errors and read/write/rehydration failures for `.pi/subagentura-state.json`, `subagent_interactive` launch failures even when no pane was created, multiplexer failures, and missing artifacts or completion. This is prompt guidance for the agent, not runtime error interception; if the host does not expose the skill, use the repository documentation and do not claim it was automatically invoked.

## Git

- **Conventional Commits**: `feat:` / `fix:` / `refactor:` / `docs:` / `test:` / `chore:` / `perf:`. Scopes are welcome but not required.
- **One concern per commit.** Bug fixes and the tests that prove them go in the same commit. A doc clarification of a previous fix is a separate commit.
- **Never force-push to `master`.** Feature branches are disposable; the trunk is not.
- **Branch naming**: `feat/<short-desc>`, `fix/<short-desc>`, `chore/<short-desc>`. No ticket numbers unless the repo uses them (it doesn't, yet).
- **Releases**: see [CONTRIBUTING.md](./CONTRIBUTING.md#release-flow) for the full release flow and version/tag collision recovery. The `publish.yml` workflow uses OIDC trusted publishing — no `NPM_TOKEN` secret exists or should exist.

## Workflow

- **Read before write.** This codebase has lots of small invariants that aren't documented anywhere except inline. Open the file you'll change before you start.
- **Minimal changes.** Don't refactor unrelated code, don't rename for taste, don't reformat the file you're in. One concern per commit.
- **Handle closed alternatives exhaustively.** When behavior depends on a parsed discriminated union, switch on its tag and use `default: return assertNever(value)` from `src/assert-never.ts`. Do not cast to `never`. Keep guards for independent conditions and keep safe fallback behavior for unknown inputs, external events, and partial observers.
- **Parse external input at the boundary.** Treat decoded JSON as unknown. Return typed domain values from parsers; use the existing identifier brands only after validation. Represent related fields with discriminated unions when their combinations matter. Recheck live state and authority at the time of an action.
- **Verify after every change.** `npm test` and `npm run typecheck` are fast. Run them. If your change is in a hot path (`subagent.ts`), also exercise the relevant test file in isolation.
- **Write the regression test first** for any bug fix. Watch it fail on the unfixed code, then fix, then watch it pass. No "I'll add the test later."
- **When spawning sub-agents to review your work**, give them the exact diff/commit, a focused angle, and ask for a written report. Don't ask them to fix anything — they will, and you'll have a fight.

## Safety

- **The published package is public.** Anything in `src/` is published to npm. No secrets, no personal data, no localhost URLs, no debug paths.
- **User input is from an LLM.** Treat all tool params as adversarial: the parent agent that calls `subagent_with_context` is the trusted caller, but the _content_ of `task`, `persona`, and the `args` of `workflow` are model-generated. Validate, bound, and quote carefully. The `MAX_TOTAL_AGENTS` and `MAX_ITEMS_PER_CALL` caps in `workflow.ts` are the shape of "bounded resource use" this codebase expects.
- **The `vm` sandbox in `workflow.ts` is not a security boundary.** It's a determinism aid. Do not extend it to less-trusted authors without first adding `codeGeneration: { strings: false }` and a thorough review.
- **No `require`/`process` from inside the workflow sandbox** — that's the one Node-injection we genuinely do block, because `vm.runInNewContext` doesn't pass the `node` global into the sandbox by default. If you ever need to add a Node-side helper for the script, expose it as an injected global, not as a require.

## File map at a glance

This abbreviated map is not exhaustive; see [architecture.md §13](./architecture.md#13-complete-src-inventory) for the complete source inventory.

```
src/
  subagent.ts                      # Entrypoint/barrel — registers tools, re-exports internals
  tools/
    in-process.ts                  # subagent_with_context, subagent_isolated, async tools
    interactive.ts                 # subagent_interactive, get/send/cancel/read/list tools
  session-handlers.ts              # session_start/shutdown handlers, poller setup
  artifact-poller.ts               # byte-ordered event fold, durable enqueue, activity UI
  child-protocol.ts                # child-only Pi lifecycle hooks and completion writer
  delivery.ts                      # bounded coordinated-delivery queue and receipt reconciliation
  completion-coordinator.ts         # TUI notices, barriers, manifests, consumption
  rehydrate.ts                     # restore persisted cursors, queues, and receipts
  helpers.ts                       # startSubagentJob, job registry
  launch-model.ts                  # exact model choice and runtime evidence
  artifact.ts                      # v2-only events, immutable outputs, current state schema
  interactive-tmux.ts              # InteractiveSubagentState, registry, mux dispatch
  multiplexer{,-contracts,-tmux,-zellij,-herdr,-rex,-wezterm}.ts # mux contracts/helpers and backends (tmux + Zellij + Herdr + Rex + WezTerm)
  subagent-artifact-cli.ts         # cli.mjs wrapper
  notifications.ts                 # shared output sanitization and completion classification
  rendering.ts                     # TUI render helpers
  schemas.ts                       # TypeBox tool-param schemas
  workflow.ts                      # Internal workflow barrel and registration re-export
  usage.ts                         # SDK-free usage normalization and aggregation

tests/
  test-utils.ts                    # importFresh helper for module-reset tests
  *.test.ts                        # Vitest unit, integration, property, and terminal suites
.github/
  workflows/                       # CI (ci.yml) and publish (publish.yml)
docs/                              # Repository-owned documentation source; pi-docs indexes it
```

## When in doubt

- The existing tests in the same directory are the best documentation of intended behavior.
- `tests/completion-coordinator.test.ts`, `tests/artifact-delivery.integration.test.ts`, `tests/pi-session-delivery.integration.test.ts`, `tests/subagent-notify.test.ts`, and the rehydrate tests together define coordinated completion and protocol-v2 delivery.
- The release flow is in `CONTRIBUTING.md`. The dev loop (typecheck + test + format) is above. If a step seems to be missing from this file, it probably is — add it.
