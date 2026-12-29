---
title: "Native classifier routing"
keywords:
  [
    orchestratorv2,
    jev,
    force-jev,
    recursive-split,
    openai-decisions,
    classifier,
    routing,
    agents,
    configuration,
  ]
---

# Native classifier routing

Orchestratorv2 can ask a Pi classifier to advise on the owner of a clear task.
The extension builds eligible native interactive candidates from the current
parent session's routing authority and live runtime, then calls Pi's native
classifier API. An owner assessment offers the eligible candidates and `none`.
A split assessment also offers `split`: it applies to the whole request in
either split mode and to individual parts only with `--recursive-split`.
The classifier cannot create, message, attach to, or change a child's responsibilities.

Jev models such as `~typesafe/jev-latest` use Pi's native System One path.
`gpt-6-luna` may be used through Pi's native OpenAI Decisions classifier
support when the installed catalog exposes it under provider `openai`; Pi owns
the model-to-transport mapping, and the extension does not construct provider
HTTP requests. Provider/model settings select the classifier, not the child
owner. Rex is a native mux backend, so a Rex child may be recommended only when
it is already an eligible, live, authorized native child. Orca host-managed
agents are outside this registry and cannot be selected by the advisor.

## Require classifier advice for native routing

To use the default `openrouter/~typesafe/jev-latest` classifier, configure
OpenRouter authentication in Pi (for example, `/login openrouter`). This
command clears any provider and model overrides for this launch:

```bash
env -u PI_ORCHESTRATOR_ROUTER_PROVIDER -u PI_ORCHESTRATOR_ROUTER_MODEL \
  pi --orchestratorv2 --force-jev
```

To use a different classifier, set its exact Pi provider and model IDs. For
example, if the catalog exposes `typesafe/jev-latest` and you have configured
TypeSafe authentication:

```bash
PI_ORCHESTRATOR_ROUTER_PROVIDER=typesafe \
PI_ORCHESTRATOR_ROUTER_MODEL=jev-latest \
pi --orchestratorv2 --force-jev
```

`--force-jev` applies only to parent Orchestratorv2 sessions. It does not
require `PI_ORCHESTRATOR_ROUTER=jev` or override provider, model, threshold, or
limit settings. Provider and model defaults are independent: setting one does
not change the other. Invalid settings do not fall back to defaults. The
selected pair must be an authenticated Pi classifier that supports the typed
choice request. Compatible non-Jev classifiers are supported. The flag does
not change the parent or worker chat model.

List current native owners first. For a clear owner decision, give
`resolve_orchestrator_route` a safe `routingDescription` before reusing or
creating a child, even when there is only one eligible child. An owner-only
decision needs no classifier request if the registry is complete and no child
is eligible. A split assessment still needs classification in that case.
This includes user-selected children and requests for a new specialist.
Attach and focus are not task dispatch. Host-managed routing is separate.

In forced mode, the advisor stays registered even if Pi cannot use the
configured classifier. If a decision needs classification and the classifier
is unavailable, the tool returns `unavailable`. Report the blocker instead of
using another classifier or falling back to prompt-only routing. A successful
`no_match`, including `low_confidence` or `ambiguous`, completes the required
assessment without selecting an owner. Apply the owner-selection rule below.
Do not treat stale, unknown, or incomplete ownership as proof of absence. On
`state_changed`, recheck current authority before making a new decision.

The advisor validates input shape, bounds, and classifier results. Outside
split mode the choice to call it remains prompt policy. In split mode the
parent also checks the plan before native sends and spawns. This does not
verify the meaning of free text or grant permission to dispatch.

## Enable optional advice without the flag

Routing requires Pi **1.2.0 or newer**, a catalog classifier with configured
provider authentication, and both explicit opt-ins:

```bash
export PI_ORCHESTRATOR_ROUTER="jev"
pi --orchestratorv2
```

The default classifier is `openrouter/~typesafe/jev-latest`. Authenticate with
Pi's `/login openrouter`, or use the provider's normal environment credentials.
Pi owns request-time authentication, provider endpoints, and model configuration;
the extension does not resolve keys or construct authorization headers.
Codemode is not required for extension classifier calls.

The same provider and model overrides work for optional advice. Use Pi's
normal provider authentication; setting the IDs does not authenticate the
provider.

For OpenAI Decisions, configure `openai` and `gpt-6-luna` only if the installed
Pi model catalog exposes that exact provider/model as a classifier. The
extension asks Pi's registry for the classifier entry and invokes its native
classifier API; the package's minimum Pi version does not guarantee that every
catalog contains this model.

```bash
export PI_ORCHESTRATOR_ROUTER="jev"
export PI_ORCHESTRATOR_ROUTER_PROVIDER="openai"
export PI_ORCHESTRATOR_ROUTER_MODEL="gpt-6-luna"
pi --orchestratorv2
```

Provide an OpenAI API key through Pi's normal provider authentication, commonly
`OPENAI_API_KEY`; ChatGPT OAuth does not authorize Decisions API requests. A
stored OpenAI login can take precedence over that environment variable. The
extension checks Pi's configured-auth status but does not verify the key, live
provider service, permissions, or billing. Classification requests may incur
provider charges. See Pi's model documentation for which catalog entry and
credential Pi will use.

In optional mode, if the host lacks the classifier APIs, the configured model
is absent, or provider authentication is not configured, the advisor and its
guidance are omitted. If availability disappears after registration, a call
returns `unavailable` without a classifier request or transport fallback.
Pi's request-time authentication or service can still fail even when
credentials are configured; that also produces a closed result, never another
backend.

Restart Pi after changing environment configuration. To turn classifier advice
off, omit `--force-jev` and unset `PI_ORCHESTRATOR_ROUTER`. The old value
`PI_ORCHESTRATOR_ROUTER=openrouter` is no longer supported. A provider key alone
does not enable routing. Project settings cannot enable it or alter thresholds;
legacy `--orchestrator` behavior is unchanged.

Enabling either mode opts into sending the bounded payload below to the
configured classifier provider. There is no additional confirmation dialog.

Optional settings are read only from the process environment:

| Setting                                      | Default                | Valid range                                                   |
| -------------------------------------------- | ---------------------- | ------------------------------------------------------------- |
| `PI_ORCHESTRATOR_ROUTER_PROVIDER`            | `openrouter`           | Non-empty, no surrounding whitespace, at most 256 UTF-8 bytes |
| `PI_ORCHESTRATOR_ROUTER_MODEL`               | `~typesafe/jev-latest` | Non-empty, no surrounding whitespace, at most 256 UTF-8 bytes |
| `PI_ORCHESTRATOR_ROUTER_MIN_CONFIDENCE`      | `0.8`                  | `0..1`                                                        |
| `PI_ORCHESTRATOR_ROUTER_MIN_TOP_PROBABILITY` | `0.8`                  | `0..1`                                                        |
| `PI_ORCHESTRATOR_ROUTER_MIN_MARGIN`          | `0.2`                  | `0..1`; exact ties always abstain                             |
| `PI_ORCHESTRATOR_ROUTER_TIMEOUT_MS`          | `3000`                 | Integer `1..30000`                                            |
| `PI_ORCHESTRATOR_ROUTER_MAX_CANDIDATES`      | `64`                   | Integer `1..128`                                              |
| `PI_ORCHESTRATOR_ROUTER_MAX_REQUEST_BYTES`   | `65536`                | Integer `1..262144`                                           |
| `PI_ORCHESTRATOR_ROUTER_MAX_RESPONSE_BYTES`  | `65536`                | Integer `1..262144`                                           |
| `PI_ORCHESTRATOR_ROUTER_MAX_TASK_BYTES`      | `16384`                | Integer `1..65536`; tool ceiling is `16384` bytes             |

The llama.cpp `llama-cpp-classify` API supports 62 choice labels. A split
assessment fits **60 children plus `split` and `none`**, including for a
recursive part. An owner-only assessment fits **61 children plus `none`**,
including for an ordinary `--split` part. Oversized candidate sets are
rejected, never truncated. This is not a universal Jev limit.

Request/response bounds cover the extension's serialized classifier context and
decoded answer, respectively. Pi owns HTTP buffering; the response bound is not
a network-stream memory limit. The deadline covers the native classification
call. Registry liveness checks can add time before and after it. Thresholds are
conservative defaults, not measured accuracy guarantees.

## Parent flow and authority

This flow describes unsplit optional advice. For forced mode or split
assessment, follow the stricter call and error rules for that mode.

1. Call `list_orchestrator_agents` and inspect current authoritative
   responsibilities and runtimes before deciding whether to reuse or create a
   native specialist. For Orca, first discover currently owned agents through
   the version-matched skills.
2. Reuse an exact, live, authorized owner when its confirmed responsibility
   covers the requested action, scope, deliverable, and access. When only the
   choice among plausible owners is uncertain, call
   `resolve_orchestrator_route({ routingDescription: "Read-only review of API compatibility; report findings" })`.
3. On `kind: "match"`, send the authorized handoff for the assessed work to
   the returned `childId` through `send_interactive_subagent_message`. The
   handoff is separate from the classifier description. A match does not expand
   the owner's responsibility or permissions.
4. On `kind: "no_match"` (`new_child_recommended`, `low_confidence`, or
   `ambiguous`), the advisor selected no owner. Do not treat the result as a
   match or proof of absence. Use current authoritative metadata: reuse an
   unambiguous, exact, live, authorized owner. Ask which owner to use only if
   two or more current owners remain plausible and the choice is unresolved.
   If complete discovery establishes that no suitable exact owner exists and
   there is no unresolved choice, create exactly one specialist for the clear
   request without asking for approval. This includes narrow read-only
   investigation; “look at this issue” means inspect and report, not implement.
5. On `error`, or if the advisor is unavailable, use current authoritative
   registry metadata and the base policy for unsplit optional advice. Never
   follow an erroneous recommendation. On `kind: "cancelled"`, stop routing
   the request.

### Whole-first flow with `--split`

With an applicable advisor (optional or forced), assess a clear
native request **before splitting or dispatching**. Call with a safe
`routingDescription` of the whole request and leave `part` unset. Even with
zero eligible children, this assessment offers `split` and `none`. A
whole-request match gives one handoff to an authorized owner. On `no_match`,
apply the owner-selection rule and any user constraint to the whole request.
Do not infer a split from an uncertain owner.

**Native planning checks.** On both `subagent_interactive` and
`send_interactive_subagent_message`, repeat the exact `routingDescription`
for the assessed scope. A match requires that recipient. A `no_match` still
requires the normal ownership checks. For any split, the parent must
assess at least two distinct parts before the first handoff. The combined
request and intermediate split decisions cannot serve as parts. Only the
assigned part's material belongs in `task`, `context`, or `message`.

Use at most 4,096 UTF-8 bytes per split description so the exact value fits a
new child's responsibility. Ordinary split plans can track up to 128 distinct
parts. The next distinct part returns `planning_limit` instead of a recommendation.
Reassessing a part replaces it in place. Recursive mode keeps its smaller
assessment budget. Cancellation retires the current plan, including siblings.
Stop routing on cancellation, even when the cancelled input was invalid.
Before the first whole assessment, no handoff is ready. A rejected retry
must not restore earlier advice.
If the user asks to resume, assess the whole request again before dispatch.

A missing plan returns `split_plan_required` before dispatch. A named-child
scope check does not count. Reassess after a new user request, session change,
or reload. Plans are local to the live parent, not saved routing authority.
Without an advisor, include `splitPlan` on each call: an array of 1–32 distinct
responsibility descriptions, with `routingDescription` equal to one entry.
Use one entry only for indivisible work. A user-selected or fresh child still
needs the same plan. Nested children and host-managed work use their own rules.

**Completion-only turns.** A native wake is not a new user request. Reassess
the work before dispatch. The parent can resume only one verified request on
the current branch. Its recipient constraints and recursive assessment count
still apply. A retry never gains a new recipient or restores old advice.
A natural user turn, including one with an attached manifest, uses the user's
request instead. A later user message takes priority over an active wake.

The parent checks the complete handoff, including a random correlation ID,
against the exact child runtime, Pi turn and completion IDs in the live wake.
The ID gives no authority. Multiple completions can resume one request. Each
part keeps its own recipient constraint. The parent keeps up to 128 pending
handoffs and 128 turn bindings in memory. Older bindings can expire.

One provider request must have one new handoff. Pi can save queued messages
one at a time. A timer that observes only part of that batch cannot change
the request boundary. Retries use the same check. The parent accounts for
Pi's normal paste handling of tabs, line endings and leading space on
follow-ups. File-based launch prompts use their original text.

If a wake mixes requests or lacks a verified binding, the parent can still
retrieve and report each result. It must not dispatch more work. This includes
reloads, older children, edited or combined inputs, and missing branch records.
Give a new instruction that names the work and any required recipient, for
example, “Continue the API review with the same reviewer.” The parent must
check current authority, reassess the request and verify liveness before sending.

**Constraints before selection.** Interpret the conversation, not a phrase in
isolation. For example, ask “Branch A, branch B, or both?” if the scope is
unclear. After “both”, plan the independent reviews and combine the results.
Do not ask whether to split. A short reply can resume agreed work but does not
add scope, permissions, or a recipient preference. The parent model interprets
intent; the runtime checks the plan and the action, not the user's wording.

For any owner assessment, use `ownerConstraint` only if the user constrained the
selection for that work. For “use Sam”, supply Sam's verified eligible child ID,
not a name. If two eligible children are named Sam, ask which one. For “start
fresh”, use `"new"` to exclude reuse. Otherwise omit the field. The advisor
narrows eligible candidates locally before classification. A whole-request
constraint also applies to its parts. For a constraint on just one part, set it
on that assessment. Split plans keep the whole constraint and same-description
part constraints across retries, even when a retry fails. A conflicting retry
is invalid. A new user request or session generation starts a new plan. Repeat
any applicable constraint when describing a part differently. Do not combine
this field with `scopeCheckChildId` or legacy `task`. A constraint never replaces
assessment, authorizes work, or overrides an existing match at dispatch.
Even on `no_match`, check the requested owner's authority. If the owner is
unavailable or ineligible, report the blocker rather than substituting.
Without an advisor, apply the same constraints when planning locally.

**Both split modes.** On `split_needed`, separate independent work. On
`split_uncertain`, the parent decides whether the assessed work has independent
parts. Clarify unclear scope or permissions, not split approval. Assess each
independent part separately. For indivisible work, retry once with a clearer
safe description of the same scope and the same `part` setting. If it remains
unresolved, stop and report the blocker. Never dispatch an uncertain scope.

**Ordinary `--split`: one level.**
For each independent part, call the advisor with `part: true` and that part's
own safe description. It resolves ownership only; `split` is not a choice.
A complete registry with no eligible children for the part needs no classifier
request. On `no_match`, use the same owner-selection rule as for the whole
request. Do not split the part again.

**`--recursive-split`: assess each part for another split.** Launch with
`pi --orchestratorv2 --split --recursive-split`. Both `--orchestratorv2` and
`--split` are required. Neither split flag enables Jev. With an applicable
advisor, assess every part with `part: true`, even with zero eligible children.
The engine permits up to **32 assessments per user request** across the
whole request and all its parts.
The prompt requires strictly smaller scopes and at most four levels of
decomposition. Stop at a limit or if the scope does not shrink; do not send
unassessed or intermediate work. Extra assessments can incur provider charges.

**Ask the right question.** An uncertain owner (`no_match` with
`low_confidence` or `ambiguous`) does not mean the work needs a split. Check
current authority: reuse an exact authorized owner, ask **which owner** if
the choice remains unresolved, or create one specialist if complete discovery
shows no suitable owner. An error or unavailable result authorizes neither a
split nor a handoff. The advisor never dispatches; the parent sends each
authorized handoff separately.

For example, suppose the user asks for two read-only reviews and supplies an
internal compatibility matrix and draft release notes. With
`pi --orchestratorv2 --force-jev --split`, the parent first calls
`resolve_orchestrator_route` for the whole request:

```json
{
  "routingDescription": "Review API compatibility and release notes. Read-only; report findings for each."
}
```

If the decision is `split_needed`, or the parent identifies independent work
after `split_uncertain`, it calls the advisor for the API review:

```json
{
  "part": true,
  "routingDescription": "Review API compatibility. Read-only; report breaking changes."
}
```

The separate release notes review gets its own call:

```json
{
  "part": true,
  "routingDescription": "Review release notes. Read-only; report missing user-facing changes."
}
```

Keep the matrix and the draft out of all advisor calls. If a part has an
authorized owner, include its material or an approved reference only in that
worker's handoff: the matrix for the API review, the draft for the release
notes review.

Without an applicable advisor, use the base scope, authority, and ambiguity
rules to decompose broad requests into independent handoffs. The advisor never
applies to attach, focus, or host-managed routing.

Apart from the owner-selection and privacy rules, ask for clarification only
when a substantive request requirement or permission remains unclear, such as
target, deliverable, read/write/PR scope, or continuation versus new work.
Do not expand read-only/reviewer permissions. Aliases remain discovery hints.

The advisor builds candidates from the current parent session's authority and
runtime state, not a model-supplied list. Only live, actionable, non-stale direct
children with confirmed responsibilities are eligible. Project routing caches
cannot authorize candidates.

The classifier chooses a request-local candidate token, `none`, or `split`
when offered for the whole request or a recursive part. The host validates the choice,
complete probability map, finite values, unit sum, argmax, confidence, and
separation between the leading options. Scores never expand permissions.
After advice, the tool rechecks authority, runtime identity, cwd, ownership, and
availability. Changed state invalidates the recommendation. The normal bounded
liveness projection is reused, without an extra uncached mux probe.

Advice does not reserve a child. Messaging checks still apply; surface failed
sends rather than silently spawning replacements. Virtual-model chat routing is
a separate Pi feature and is not enabled by this integration.

### Check a proposed handoff against one child's responsibility

When routing advice is enabled, use `resolve_orchestrator_route` with
`scopeCheckChildId` and a minimal classifier-safe `routingDescription` to
check a selected child's scope. For example, check “Implement the parser fix”
against a child whose confirmed responsibility is read-only parser review.
Do not include the worker message or use `task` or `part` in this mode.
If the scope cannot be described safely, do not call the classifier.

Only the selected eligible child is offered, without discovery aliases.
Classifier-bound free text, including task descriptions and generated criteria,
is scrubbed of known eligible sibling IDs. The IDs are not added as a list.
The result has `status: scope_advice`. `fit` means the description fits; `mismatch`
means it does not; `uncertain` means the evidence is insufficient. Errors and
cancellation are not judgments about fit. This opt-in check is separate from
owner selection, never runs automatically on send, and cannot change a child's
permissions. It neither dispatches work nor recommends a replacement.

## Payload, privacy, and accounting

Use `routingDescription` for **only** the minimal action, scope, deliverable,
and required access the classifier needs. Do not send the original request,
transcripts, document or code excerpts, secrets, or other private material.
Keep that material, if needed and authorized, in the separate worker handoff.
For a part, omit other parts' instructions and materials.

If no safe description is sufficient at either stage, **do not call** the
advisor, even with zero eligible children. Report the blocker and ask for a
safe rephrasing. Do not infer a route from the omitted call. Older optional
non-split callers may still supply `task` alone
without `part`; these callers have the same duty to send only safe routing
text. Forced mode and split mode require `routingDescription`. The tool
rejects missing, blank, oversized, or conflicting input rather than using a
raw task as a substitute.

Pi receives the supplied routing description and bounded candidate
responsibilities, aliases, and statuses under opaque request-local tokens.
Child IDs, runtime paths, attach commands, artifacts, child output, and
transcripts are not added as structured payload fields. Keep candidate
responsibilities and aliases safe for external processing too. Do not call
if those fields contain private material that is not safe to send.

The adapter applies best-effort scrubbing for known patterns and values.
It cannot identify arbitrary private text, infer whether a description is
safe, or verify it against the original user message. Review the provider's
privacy policy before enabling external processing.

Results contain local candidate IDs, numeric evidence, and closed failure reasons,
not raw provider errors or credentials. Validated classifier usage is returned as
tool usage so Pi can account for the nested call. Session storage may retain the
local tool result. Anonymous product telemetry retains only standard bounded
operation events, never task/candidate metadata, decisions, provider responses,
credentials, usage details, or identifiers.

## Failures and evaluation

The extension makes at most one native classification call per decision, with a
bounded deadline and no extension retries. Missing capabilities/model/auth,
classifier errors, malformed answers, oversized payloads, incomplete registry
projections, low confidence, close scores, and `none` prevent automatic selection.
Cancellation aborts the host request and invalidates late answers.

Configured authentication is an availability gate, not a successful service
health check. A provider can still reject a request for permissions, billing, or
other reasons. For example, HTTP 402 from OpenRouter for insufficient credits
becomes `kind: "error", reason: "unavailable"`; raw provider diagnostics are not
included in advice. Check the provider account rather than lowering confidence
thresholds. Switching to TypeSafe requires both `typesafe` and `jev-latest` IDs
plus its own authentication; it does not guarantee free service.

Unit tests mock Pi's classifier registry. Native-SDK integration tests exercise
the real catalog, authentication resolution, System One and OpenAI Decisions
transports, answer parsing, usage, and HTTP 402 handling with synthetic
credentials and stubbed HTTP responses. A real-session test checks advisor
registration after startup and reload. None requires live provider credentials
or paid requests.

These tests do not establish live service availability or routing accuracy.
Evaluate labeled requests before tuning thresholds, including overlapping
responsibilities, read-only versus implementation tasks, no suitable child,
explicit-new/attach requests, and unclear scope. Keep sensitive evaluation tasks
local unless external processing is separately approved.

### Split wording with no eligible children

From a source checkout with development dependencies and Bun installed, run
`bun scripts/eval-jev-split.mjs --dry-run fresh` to inspect the synthetic tasks
and labels without a provider call. To opt in to 24 potentially billable calls,
set `TYPESAFE_API_KEY` and use `--live fresh`. Use `pilot` instead of `fresh`
to repeat the initial comparison. Neither run is part of CI or the extension.
The offline schedule regression test runs with
`node --test tests/eval-jev-split-schedule.test.mjs`; it checks both datasets,
the 3:3 first-variant balance in each label group, paired inputs, and the exact
48-request total. It makes no provider calls.

Each dataset has six single-handoff and six independent-deliverable tasks.
Both variants use `typesafe/jev-latest`, the same request state and choice labels,
and the default routing thresholds. The revised procedure keeps each pair
together and gives each label group three cases with current first, then three
with comparison first. This schedule change affects only the evaluation script;
production routing remains unchanged.

The table below reports historical results collected under the previous
globally alternating order. They are not results of the revised counterbalanced
procedure and must not be relabeled or treated as a replication. No live run of
the revised procedure is included here.

Here, abstention means the evidence failed a threshold, not a claim about what
the parent subsequently did. Errors are counted separately.

| Dataset | Wording                          | Correct single | Correct split | Wrong above threshold | Abstained | Errors |
| ------- | -------------------------------- | -------------: | ------------: | --------------------: | --------: | -----: |
| Pilot   | Current                          |              5 |             0 |                     0 |         7 |      0 |
| Pilot   | Split only                       |              3 |             6 |                     0 |         3 |      0 |
| Fresh   | Current                          |              5 |             0 |                     0 |         7 |      0 |
| Fresh   | Refined single-handoff criterion |              1 |             6 |                     0 |         5 |      0 |

The refined prompt recognized all six independent pairs on the fresh set, but
cleared the thresholds for only one of six single handoffs. Keep production
wording unchanged. These are small synthetic samples, not accuracy estimates;
the `jev-latest` alias can also change between runs.
