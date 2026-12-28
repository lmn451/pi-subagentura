import type { Usage } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { isOrchestratorV2Enabled } from "../completion-turn";
import {
  createRoutingEngine,
  isForceJevEnabled,
  isRoutingConfigured,
  isRoutingEnabled,
} from "../routing-factory";
import {
  MAX_ORCHESTRATOR_ROUTING_DESCRIPTION_BYTES,
  buildOrchestratorAgentProjection,
  listOrchestratorRoutingAuthorityEntries,
  loadOrchestratorAgentRegistryView,
  type OrchestratorAgentRegistryView,
  type OrchestratorAgentView,
} from "../orchestrator-routing";
import type { InteractiveSubagentState } from "../interactive-tmux";
import {
  parentBranchEntries,
  resolveLiveSessionScope,
  resolveToolSessionScope,
  sessionOwner,
  type SessionScope,
  type SessionToolToken,
} from "../session-scope";
import { registerToolWithDefaultGuidance } from "../tool-guidance";
import type {
  RoutingCandidate,
  RoutingDecision,
  RoutingEngine,
  RoutingErrorReason,
  RoutingEvidence,
  RoutingNoMatchReason,
} from "../routing-engine";
import { isValidRoutingEvidence } from "../routing-engine";
import {
  readOrchestratorSplitMode,
  isOrchestratorSplitEnabled,
} from "../settings";
import {
  beginSplitAssessment,
  latestSplitRequest,
  registerSplitAdvisor,
  type PendingSplitAssessment,
} from "../split-dispatch";
import { assertNever } from "../artifact";

/** Maximum task size handed to the provider adapter. */
export const MAX_ORCHESTRATOR_ROUTE_TASK_BYTES = 16 * 1024;

const MAX_ORCHESTRATOR_ROUTE_TASK_CHARS = MAX_ORCHESTRATOR_ROUTE_TASK_BYTES;

const routingDescription = Type.String({
  minLength: 1,
  maxLength: MAX_ORCHESTRATOR_ROUTE_TASK_CHARS,
  pattern: "\\S",
  description:
    "Minimal classifier-safe description of action, scope, deliverable, and required access (max 4096 UTF-8 bytes in split mode). No embedded work material, secrets, private excerpts, or full request text. If a safe description is insufficient, do not call.",
});
const scopeCheckChildId = Type.Optional(
  Type.String({
    pattern: "^(?:[a-f0-9]{8}|[a-f0-9]{16})$",
    description:
      "Only for a separate scope check of an existing child. Omit for owner selection. Never invent an ID.",
  }),
);
const ownerConstraint = Type.Optional(
  Type.String({
    pattern: "^(?:new|[a-f0-9]{8}|[a-f0-9]{16})$",
    maxLength: 16,
    description:
      "Only when the user constrained this work: an eligible listed child ID or 'new' to exclude reuse. Applied locally before selection, never instead of assessment. Omit for normal routing.",
  }),
);
const routeFields = { routingDescription, scopeCheckChildId, ownerConstraint };
const mixedChecks = { required: ["scopeCheckChildId", "ownerConstraint"] };
const splitParams = Type.Object(
  {
    ...routeFields,
    part: Type.Optional(
      Type.Boolean({
        description:
          "Set true for one independent part after split_needed or a parent-selected split after split_uncertain.",
      }),
    ),
  },
  {
    additionalProperties: false,
    not: { anyOf: [mixedChecks, { required: ["scopeCheckChildId", "part"] }] },
  },
);
const forcedParams = Type.Object(routeFields, {
  additionalProperties: false,
  not: mixedChecks,
});
const optionalParams = Type.Object(
  {
    ...routeFields,
    routingDescription: Type.Optional(routingDescription),
    task: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: MAX_ORCHESTRATOR_ROUTE_TASK_CHARS,
        pattern: "\\S",
        description:
          "Legacy classifier-safe description only. Supply alone. Prefer routingDescription.",
      }),
    ),
  },
  {
    additionalProperties: false,
    oneOf: [{ required: ["routingDescription"] }, { required: ["task"] }],
    not: {
      anyOf: [
        mixedChecks,
        { required: ["scopeCheckChildId", "task"] },
        { required: ["ownerConstraint", "task"] },
      ],
    },
  },
);

function routeParameters(split: boolean, forced: boolean) {
  return split ? splitParams : forced ? forcedParams : optionalParams;
}

const routeCorrection =
  "Supply a safe routingDescription. Omit task and leave part unset for the whole request. Add ownerConstraint only to restrict owner selection. In split mode, add part=true only for a distinct part. For a separate scope check, supply only routingDescription and scopeCheckChildId.";

interface RouteInput {
  scopeCheckChildId?: string;
  ownerConstraint?: string;
  routingDescription?: string;
  task?: string;
  part?: boolean;
}

const ROUTING_ERROR_REASONS: ReadonlySet<string> = new Set([
  "disabled",
  "invalid_config",
  "invalid_input",
  "payload_too_large",
  "planning_limit",
  "timeout",
  "unavailable",
  "invalid_response",
  "state_changed",
  "incomplete_registry",
]);
const ROUTING_NO_MATCH_REASONS: ReadonlySet<string> = new Set([
  "new_child_recommended",
  "low_confidence",
  "ambiguous",
]);

interface UserRequestIdentity {
  id: string;
}

interface CandidateSnapshot {
  candidate: RoutingCandidate;
  state: InteractiveSubagentState;
  runtime: RuntimeSnapshot;
  view: OrchestratorAgentView;
}

interface RuntimeSnapshot {
  id: string;
  paneId?: string;
  windowName?: string;
  mux: InteractiveSubagentState["mux"];
  muxSession?: string;
  muxServer?: string;
  sessionFile: string;
  cwd: string;
  workingCwd?: string;
  artifactDir: string;
  startedAt: number;
  sessionOwner?: { id: number; generation: number };
  supervisorOwner?: { id: number; generation: number };
  parentSessionId?: string;
  workflowId?: string;
  completionOwner?: "standalone" | "workflow";
}

// Validation can stop a call before execute. Both paths must replace the same
// plan slot: whole requests retire prior advice, parts preserve their siblings,
// and separate scope checks never affect planning.
function startAssessment(
  scope: SessionScope,
  ctx: Parameters<typeof parentBranchEntries>[0],
  args: unknown,
  signal?: AbortSignal,
) {
  const input = args && typeof args === "object" ? args : {};
  const valid = Value.Check(splitParams, input);
  if (valid && input.scopeCheckChildId !== undefined) return;
  return beginSplitAssessment(
    scope,
    latestSplitRequest(parentBranchEntries(ctx))?.id,
    "routingDescription" in input &&
      typeof input.routingDescription === "string"
      ? input.routingDescription
      : undefined,
    "part" in input && input.part === true,
    valid ? input.ownerConstraint : undefined,
    signal,
  );
}

interface RouterRegistrationOptions {
  createEngine?: () => RoutingEngine | undefined;
  modelRegistry?: unknown;
}

/**
 * Register the configured routing advisor. The registration gate is repeated
 * here because this helper is also used directly by focused tests and hosts.
 */
export function registerOrchestratorRouterTool(
  pi: ExtensionAPI,
  registrationScope?: SessionScope,
  options: RouterRegistrationOptions = {},
): boolean {
  if (!isOrchestratorV2Enabled(pi)) return false;
  const forceJev = isForceJevEnabled(pi);
  if (!isRoutingConfigured(process.env, forceJev)) return false;
  // Forced mode needs an explicit unavailable result, even on older Pi hosts.
  if (
    !forceJev &&
    !options.createEngine &&
    !isRoutingEnabled(process.env, options.modelRegistry)
  ) {
    return false;
  }

  const toolToken: SessionToolToken | undefined = registrationScope
    ? { id: registrationScope.id }
    : undefined;

  const split = isOrchestratorSplitEnabled(pi);
  const parameters = routeParameters(split, forceJev);
  registerToolWithDefaultGuidance(pi, {
    name: "resolve_orchestrator_route",
    label: "Resolve Orchestrator Route",
    description:
      "Use a classifier-safe routingDescription, not a worker handoff. Apply any ownerConstraint before selection. In split mode, assess the whole request first. For any split assess at least two distinct parts with part=true before dispatch, then repeat the exact leaf routingDescription on each send or spawn. The tool only advises; it never sends, spawns, attaches, or reserves a child.",
    parameters,
    // Parallel Pi batches prepare every call before executing the first one.
    // Keep rejected replacements in order with successful assessments.
    ...(split ? { executionMode: "sequential" as const } : {}),
    prepareArguments(args) {
      if (Value.Check(parameters, args)) return args;
      // Reject before Pi can echo raw work material in a schema error.
      const scope = split && resolveToolSessionScope(toolToken);
      if (scope) startAssessment(scope, scope, args);
      throw new Error(`Invalid routing arguments. ${routeCorrection}`);
    },
    async execute(_toolCallId, params: RouteInput, signal, _onUpdate, ctx) {
      let usage: Usage | undefined;
      const forceJev = isForceJevEnabled(pi);
      const createNativeEngine = () =>
        createRoutingEngine({
          forceJev,
          modelRegistry: ctx.modelRegistry,
          onUsage: (sample) => {
            usage = sample;
          },
        });
      const scope = resolveToolSessionScope(toolToken);
      const record =
        scope && isOrchestratorSplitEnabled(pi)
          ? startAssessment(scope, ctx, params, signal)
          : undefined;
      if (record === "cancelled")
        return routingAdviceResult({ kind: "cancelled" });
      if (typeof record === "string")
        return routingAdviceResult(errorDecision(record));
      const result = await resolveOrchestratorRoute({
        pi,
        toolToken,
        params,
        record,
        signal,
        ctx,
        forceJev,
        createEngine: forceJev
          ? createNativeEngine
          : (options.createEngine ?? createNativeEngine),
      });
      record?.finish(result.details.decision);
      const advice =
        params?.scopeCheckChildId === undefined
          ? result
          : scopeAdviceResult(result.details.decision);
      return { ...advice, ...(usage ? { usage } : {}) };
    },
  });
  registerSplitAdvisor(pi);
  return true;
}

const splitBudgets = new WeakMap<
  SessionScope,
  { owner: ReturnType<typeof sessionOwner>; requestId?: string; calls: number }
>();
async function resolveOrchestratorRoute(params: {
  pi: ExtensionAPI;
  toolToken: SessionToolToken | undefined;
  params: RouteInput;
  record?: PendingSplitAssessment;
  signal?: AbortSignal;
  ctx: Pick<ExtensionToolContext, "cwd" | "sessionManager">;
  forceJev: boolean;
  createEngine?: () => RoutingEngine | undefined;
}): Promise<RoutingAdviceResult> {
  let decision: RoutingDecision;
  if (
    !isOrchestratorV2Enabled(params.pi) ||
    !isRoutingConfigured(process.env, params.forceJev)
  ) {
    decision = errorDecision("disabled");
    return routingAdviceResult(decision);
  }
  if (params.signal?.aborted) {
    return routingAdviceResult({ kind: "cancelled" });
  }

  const scope = resolveToolSessionScope(params.toolToken);
  if (!scope) {
    return routingAdviceResult({ kind: "cancelled" });
  }

  const splitMode = readOrchestratorSplitMode(params.pi);
  const split = splitMode !== "off";
  const args = params.params;
  if (!Value.Check(routeParameters(split, params.forceJev), args)) {
    return routingAdviceResult(errorDecision("invalid_input"));
  }
  const recursiveSplit =
    splitMode === "recursive" && args.scopeCheckChildId === undefined;
  const description = params.params.routingDescription ?? params.params.task;
  const maxBytes =
    split && params.params?.scopeCheckChildId === undefined
      ? MAX_ORCHESTRATOR_ROUTING_DESCRIPTION_BYTES
      : MAX_ORCHESTRATOR_ROUTE_TASK_BYTES;
  if (
    typeof description !== "string" ||
    description.trim().length === 0 ||
    Buffer.byteLength(description, "utf8") > maxBytes
  ) {
    return routingAdviceResult(errorDecision("invalid_input"));
  }
  const cwd = contextCwd(params.ctx, scope);
  if (!cwd) return routingAdviceResult(errorDecision("invalid_input"));

  const owner = sessionOwner(scope);
  const sessionId = sessionIdForScope(scope);
  const requestIdentity = latestUserRequestIdentity(params.ctx);
  const constraint = params.record?.ownerConstraint ?? args.ownerConstraint;
  const fresh = constraint === "new";
  const target = args.scopeCheckChildId ?? (fresh ? undefined : constraint);
  const authorityEntries = parentBranchEntries(params.ctx);
  let initialAuthority: ReturnType<typeof routingAuthoritySnapshot>;
  let initialAuthorityUnchanged: boolean;
  let initialView: OrchestratorAgentRegistryView;
  try {
    initialAuthority = routingAuthoritySnapshot(cwd, authorityEntries, target);
    initialView = await loadOrchestratorAgentRegistryView(
      cwd,
      scope.interactiveStates,
      {
        signal: params.signal,
        authorityEntries,
      },
    );
    initialAuthorityUnchanged =
      initialAuthority.digest ===
      routingAuthoritySnapshot(cwd, parentBranchEntries(params.ctx), target)
        .digest;
  } catch {
    if (params.signal?.aborted) {
      return routingAdviceResult({ kind: "cancelled" });
    }
    if (
      !isCurrentSession(scope, owner) ||
      !sameUserRequest(requestIdentity, latestUserRequestIdentity(params.ctx))
    ) {
      return routingAdviceResult({ kind: "cancelled" });
    }
    return routingAdviceResult(errorDecision("incomplete_registry"));
  }
  if (params.signal?.aborted) {
    return routingAdviceResult({ kind: "cancelled" });
  }

  const initialCandidates = eligibleCandidates(
    initialView,
    scope,
    owner,
    sessionId,
  );
  if (
    !isCurrentSession(scope, owner) ||
    !sameUserRequest(requestIdentity, latestUserRequestIdentity(params.ctx))
  ) {
    return routingAdviceResult({ kind: "cancelled" });
  }
  if (!initialAuthorityUnchanged) {
    return routingAdviceResult(errorDecision("state_changed"));
  }
  const trustedIds = initialAuthority.childIds;
  const targetIsUncertain =
    target !== undefined &&
    hasUncertainRoutingOwner(initialView, [target], scope, owner, sessionId);
  if (
    (target === undefined &&
      registryIncomplete(initialView, trustedIds, scope, owner, sessionId)) ||
    targetIsUncertain ||
    (target === undefined &&
      (fresh || initialCandidates.length === 0) &&
      hasUncertainRoutingOwner(
        initialView,
        trustedIds,
        scope,
        owner,
        sessionId,
      ))
  ) {
    return routingAdviceResult(errorDecision("incomplete_registry"));
  }
  const offered = fresh
    ? []
    : target === undefined
      ? initialCandidates
      : initialCandidates.filter(
          ({ candidate }) => candidate.childId === target,
        );
  if (target !== undefined && !offered.length)
    return routingAdviceResult(errorDecision("unavailable"));
  const assessSplit =
    args.scopeCheckChildId === undefined &&
    split &&
    (recursiveSplit || params.params.part !== true);
  if (offered.length === 0 && !assessSplit) {
    return routingAdviceResult({
      kind: "no_match",
      reason: "new_child_recommended",
    });
  }

  const snapshots = initialCandidates.map((entry) => ({
    candidate: entry.candidate,
    state: entry.state,
    runtime: entry.runtime,
    view: entry.view,
  }));
  const siblingIds =
    target === undefined && !fresh
      ? []
      : initialCandidates
          .map(({ candidate }) => candidate.childId)
          .filter((childId) => childId !== target)
          .sort(
            (left, right) =>
              right.length - left.length || left.localeCompare(right),
          );
  const redactSiblingIds = (value: string) =>
    siblingIds.reduce(
      (text, childId) => text.split(childId).join("[sibling]"),
      value,
    );
  const input = {
    ...(assessSplit ? { assessSplit } : {}),
    ...(recursiveSplit ? { recursiveSplit } : {}),
    task: redactSiblingIds(description),
    candidates: offered.map(({ candidate }) =>
      target === undefined
        ? candidate
        : {
            childId: candidate.childId,
            description: redactSiblingIds(candidate.description),
            status: candidate.status,
          },
    ),
  };

  let engineDecision: unknown;
  try {
    const engine = params.createEngine?.();
    if (!engine) return routingAdviceResult(errorDecision("unavailable"));
    if (recursiveSplit) {
      let budget = splitBudgets.get(scope);
      if (
        !budget ||
        budget.owner.generation !== owner.generation ||
        budget.requestId !== requestIdentity?.id
      ) {
        budget = { owner, requestId: requestIdentity?.id, calls: 0 };
        splitBudgets.set(scope, budget);
      }
      if (budget.calls >= 32)
        return routingAdviceResult(errorDecision("planning_limit"));
      budget.calls++;
    }
    engineDecision = await engine.decide(input, params.signal);
  } catch {
    if (params.signal?.aborted) {
      return routingAdviceResult({ kind: "cancelled" });
    }
    if (
      !isCurrentSession(scope, owner) ||
      !sameUserRequest(requestIdentity, latestUserRequestIdentity(params.ctx))
    ) {
      return routingAdviceResult({ kind: "cancelled" });
    }
    return routingAdviceResult(errorDecision("unavailable"));
  }
  if (params.signal?.aborted) {
    return routingAdviceResult({ kind: "cancelled" });
  }
  if (
    !isCurrentSession(scope, owner) ||
    !sameUserRequest(requestIdentity, latestUserRequestIdentity(params.ctx))
  ) {
    return routingAdviceResult({ kind: "cancelled" });
  }

  decision = sanitizeDecision(engineDecision, offered, assessSplit);
  if (decision.kind === "cancelled") {
    return routingAdviceResult(decision);
  }
  if (decision.kind === "error") {
    return routingAdviceResult(decision);
  }

  let currentView: OrchestratorAgentRegistryView;
  let authorityUnchanged: boolean;
  try {
    const currentAuthorityEntries = parentBranchEntries(params.ctx);
    if (
      initialAuthority.digest !==
      routingAuthoritySnapshot(cwd, currentAuthorityEntries, target).digest
    ) {
      return routingAdviceResult(errorDecision("state_changed"));
    }
    currentView = await loadOrchestratorAgentRegistryView(
      cwd,
      scope.interactiveStates,
      {
        signal: params.signal,
        authorityEntries: currentAuthorityEntries,
      },
    );
    // Liveness probes yield; recheck the same authority after the projection.
    authorityUnchanged =
      initialAuthority.digest ===
      routingAuthoritySnapshot(cwd, parentBranchEntries(params.ctx), target)
        .digest;
  } catch {
    if (params.signal?.aborted) {
      return routingAdviceResult({ kind: "cancelled" });
    }
    if (
      !isCurrentSession(scope, owner) ||
      !sameUserRequest(requestIdentity, latestUserRequestIdentity(params.ctx))
    ) {
      return routingAdviceResult({ kind: "cancelled" });
    }
    return routingAdviceResult(errorDecision("state_changed"));
  }
  if (params.signal?.aborted) {
    return routingAdviceResult({ kind: "cancelled" });
  }
  if (
    !isCurrentSession(scope, owner) ||
    !sameUserRequest(requestIdentity, latestUserRequestIdentity(params.ctx))
  ) {
    return routingAdviceResult({ kind: "cancelled" });
  }
  if (
    !authorityUnchanged ||
    !snapshotsMatchCurrentView(
      target === undefined
        ? snapshots
        : snapshots.filter(({ candidate }) => candidate.childId === target),
      currentView,
      trustedIds,
      scope,
      owner,
      sessionId,
      target !== undefined,
    )
  ) {
    return routingAdviceResult(errorDecision("state_changed"));
  }
  // Recheck live in-memory status after sibling probes yield.
  if (target !== undefined) {
    const targetState = scope.interactiveStates.get(target);
    const targetSnapshot = snapshots.find(
      ({ candidate }) => candidate.childId === target,
    );
    if (
      !targetState ||
      targetState !== targetSnapshot?.state ||
      (targetState.status !== "running" && targetState.status !== "idle") ||
      !isStandaloneRoutingRuntime(targetState, owner, sessionId)
    ) {
      return routingAdviceResult(errorDecision("state_changed"));
    }
  }
  if (
    decision.kind === "no_match" &&
    decision.reason === "new_child_recommended" &&
    target === undefined &&
    hasUncertainRoutingOwner(currentView, trustedIds, scope, owner, sessionId)
  ) {
    return routingAdviceResult(errorDecision("incomplete_registry"));
  }

  // Bind only this recipient, not unrelated siblings that can change as other parts launch.
  const recipient = decision.kind === "match" ? decision.childId : target;
  if (
    params.record &&
    recipient &&
    (decision.kind === "match" || decision.kind === "no_match")
  ) {
    const selected = offered.find(
      ({ candidate }) => candidate.childId === recipient,
    );
    if (!selected) return routingAdviceResult(errorDecision("state_changed"));
    const { state, runtime } = selected;
    const { digest } = routingAuthoritySnapshot(
      cwd,
      parentBranchEntries(params.ctx),
      recipient,
    );
    params.record.bindRecipient(
      (branch) =>
        scope.interactiveStates.get(recipient) === state &&
        sameRuntimeSnapshot(runtime, snapshotRuntime(state)) &&
        routingAuthoritySnapshot(cwd, branch, recipient).digest === digest,
    );
  }
  return routingAdviceResult(decision, recursiveSplit, target !== undefined);
}

/** Scope checks never return a route, a creation recommendation, or dispatch authority. */
function scopeAdviceResult(decision: RoutingDecision) {
  const outcome =
    decision.kind === "match"
      ? { kind: "fit" }
      : decision.kind === "no_match"
        ? {
            kind:
              decision.reason === "new_child_recommended" && decision.evidence
                ? "mismatch"
                : "uncertain",
          }
        : decision.kind === "cancelled" || decision.kind === "error"
          ? decision
          : errorDecision("invalid_response");
  const invalid =
    decision.kind === "error" && decision.reason === "invalid_input";
  const text = `Handoff scope check: ${JSON.stringify(outcome)}. Advice only; no authorization or dispatch.`;
  return {
    ...(invalid ? { isError: true } : {}),
    content: [
      {
        type: "text" as const,
        text: invalid ? `${text} ${routeCorrection}` : text,
      },
    ],
    details: { status: "scope_advice" as const, decision: outcome },
  };
}

function routingAuthoritySnapshot(
  cwd: string,
  authorityEntries: readonly unknown[],
  target?: string,
): { digest: string; childIds: string[] } {
  const records = listOrchestratorRoutingAuthorityEntries(
    cwd,
    authorityEntries,
  ).filter((record) => target === undefined || record.childId === target);
  records.sort((left, right) => left.childId.localeCompare(right.childId));
  return {
    digest: JSON.stringify(records),
    childIds: records.map(({ childId }) => childId),
  };
}

function contextCwd(
  ctx: Pick<ExtensionToolContext, "cwd">,
  scope: SessionScope,
): string | undefined {
  const cwd = ctx?.cwd;
  if (typeof cwd === "string" && cwd.length > 0) return cwd;
  return typeof scope.cwd === "string" && scope.cwd.length > 0
    ? scope.cwd
    : undefined;
}

function sessionIdForScope(scope: SessionScope): string | undefined {
  try {
    return scope.sessionManager?.getSessionId?.();
  } catch {
    return undefined;
  }
}

function latestUserRequestIdentity(
  ctx: Pick<ExtensionToolContext, "sessionManager">,
): UserRequestIdentity | undefined {
  return latestSplitRequest(parentBranchEntries(ctx));
}

/** Recheck only the selected direct child. Liveness can yield to a session or plan change. */
export async function isCurrentSplitRecipient(
  scope: SessionScope,
  state: InteractiveSubagentState,
  ctx: Pick<ExtensionToolContext, "cwd" | "sessionManager">,
  signal?: AbortSignal,
): Promise<boolean> {
  const cwd = contextCwd(ctx, scope);
  const owner = sessionOwner(scope);
  const sessionId = sessionIdForScope(scope);
  if (!cwd || !isStandaloneRoutingRuntime(state, owner, sessionId))
    return false;
  const runtime = snapshotRuntime(state);
  const authority = () =>
    listOrchestratorRoutingAuthorityEntries(cwd, parentBranchEntries(ctx)).find(
      ({ childId }) => childId === state.id,
    );
  const record = authority();
  if (!record) return false;
  const view = await buildOrchestratorAgentProjection(
    [record],
    new Map([[state.id, state]]),
    { signal },
  );
  return (
    !signal?.aborted &&
    view.agents[0]?.actionable === true &&
    isCurrentSession(scope, owner) &&
    sessionIdForScope(scope) === sessionId &&
    (state.status === "idle" || state.status === "running") &&
    scope.interactiveStates.get(runtime.id) === state &&
    sameRuntimeSnapshot(runtime, snapshotRuntime(state)) &&
    JSON.stringify(authority()) === JSON.stringify(record)
  );
}

function eligibleCandidates(
  view: OrchestratorAgentRegistryView,
  scope: SessionScope,
  owner: ReturnType<typeof sessionOwner>,
  sessionId: string | undefined,
): CandidateSnapshot[] {
  const snapshots: CandidateSnapshot[] = [];
  for (const agent of view.agents) {
    if (!agent.actionable) continue;
    if (
      typeof agent.description !== "string" ||
      agent.description.length === 0
    ) {
      continue;
    }
    const state = scope.interactiveStates.get(agent.childId);
    if (!state || !isStandaloneRoutingRuntime(state, owner, sessionId)) {
      continue;
    }
    const candidate: RoutingCandidate = {
      childId: agent.childId,
      description: agent.description,
      ...(agent.aliases === undefined ? {} : { aliases: [...agent.aliases] }),
      status: agent.status,
    };
    snapshots.push({
      candidate,
      state,
      runtime: snapshotRuntime(state),
      view: agent,
    });
  }
  snapshots.sort((left, right) =>
    left.candidate.childId.localeCompare(right.candidate.childId),
  );
  return snapshots;
}

function directRuntimeBelongsToScope(
  state: {
    sessionOwner?: { id: number; generation: number };
    supervisorOwner?: { id: number; generation: number };
    parentSessionId?: string;
  },
  owner: { id: number; generation: number },
  sessionId: string | undefined,
): boolean {
  const runtimeOwner = state.sessionOwner ?? state.supervisorOwner;
  if (runtimeOwner) {
    if (
      runtimeOwner.id !== owner.id ||
      runtimeOwner.generation !== owner.generation
    ) {
      return false;
    }
  } else if (sessionId === undefined || state.parentSessionId !== sessionId) {
    return false;
  }
  return (
    sessionId === undefined ||
    state.parentSessionId === undefined ||
    state.parentSessionId === sessionId
  );
}

function isStandaloneRoutingRuntime(
  state: InteractiveSubagentState,
  owner: ReturnType<typeof sessionOwner>,
  sessionId: string | undefined,
): boolean {
  return (
    state.workflowId === undefined &&
    state.completionOwner !== "workflow" &&
    directRuntimeBelongsToScope(state, owner, sessionId)
  );
}

function registryIncomplete(
  view: OrchestratorAgentRegistryView,
  trustedIds: readonly string[],
  scope: SessionScope,
  owner: ReturnType<typeof sessionOwner>,
  sessionId: string | undefined,
): boolean {
  if (view.omitted <= 0) return false;
  const represented = new Set(view.agents.map((agent) => agent.childId));
  return trustedIds.some((childId) => {
    if (represented.has(childId)) return false;
    const state = scope.interactiveStates.get(childId);
    return (
      state !== undefined && isStandaloneRoutingRuntime(state, owner, sessionId)
    );
  });
}

function hasUncertainRoutingOwner(
  view: OrchestratorAgentRegistryView,
  trustedIds: readonly string[],
  scope: SessionScope,
  owner: ReturnType<typeof sessionOwner>,
  sessionId: string | undefined,
): boolean {
  const represented = new Map(
    view.agents.map((agent) => [agent.childId, agent]),
  );
  return trustedIds.some((childId) => {
    const state = scope.interactiveStates.get(childId);
    if (!state) return true;
    if (!isStandaloneRoutingRuntime(state, owner, sessionId)) return false;
    const agent = represented.get(childId);
    if (!agent || agent.stale) return true;
    return (
      agent.reason === "pane_liveness_unknown" ||
      agent.reason === "runtime_status_unknown"
    );
  });
}

function snapshotsMatchCurrentView(
  snapshots: readonly CandidateSnapshot[],
  currentView: OrchestratorAgentRegistryView,
  trustedIds: readonly string[],
  scope: SessionScope,
  owner: ReturnType<typeof sessionOwner>,
  sessionId: string | undefined,
  selectedChildScope: boolean,
): boolean {
  if (
    !selectedChildScope &&
    registryIncomplete(currentView, trustedIds, scope, owner, sessionId)
  ) {
    return false;
  }
  const allCurrent = eligibleCandidates(currentView, scope, owner, sessionId);
  const current = selectedChildScope
    ? allCurrent.filter(({ candidate }) =>
        snapshots.some(
          (snapshot) => snapshot.candidate.childId === candidate.childId,
        ),
      )
    : allCurrent;
  if (current.length !== snapshots.length) return false;
  const currentById = new Map(
    current.map((snapshot) => [snapshot.candidate.childId, snapshot]),
  );
  for (const snapshot of snapshots) {
    const next = currentById.get(snapshot.candidate.childId);
    if (!next || next.state !== snapshot.state) return false;
    if (!sameRuntimeSnapshot(snapshot.runtime, snapshotRuntime(next.state))) {
      return false;
    }
    if (!sameRoutingView(snapshot.view, next.view)) return false;
  }
  return true;
}

function snapshotRuntime(state: InteractiveSubagentState): RuntimeSnapshot {
  return {
    id: state.id,
    ...(state.paneId === undefined ? {} : { paneId: state.paneId }),
    ...(state.windowName === undefined ? {} : { windowName: state.windowName }),
    mux: state.mux,
    ...(state.muxSession === undefined ? {} : { muxSession: state.muxSession }),
    ...(state.muxServer === undefined ? {} : { muxServer: state.muxServer }),
    sessionFile: state.sessionFile,
    cwd: state.cwd,
    ...(state.workingCwd === undefined ? {} : { workingCwd: state.workingCwd }),
    artifactDir: state.artifactDir,
    startedAt: state.startedAt,
    ...(state.sessionOwner === undefined
      ? {}
      : {
          sessionOwner: {
            id: state.sessionOwner.id,
            generation: state.sessionOwner.generation,
          },
        }),
    ...(state.supervisorOwner === undefined
      ? {}
      : {
          supervisorOwner: {
            id: state.supervisorOwner.id,
            generation: state.supervisorOwner.generation,
          },
        }),
    ...(state.parentSessionId === undefined
      ? {}
      : { parentSessionId: state.parentSessionId }),
    ...(state.workflowId === undefined ? {} : { workflowId: state.workflowId }),
    ...(state.completionOwner === undefined
      ? {}
      : { completionOwner: state.completionOwner }),
  };
}

function sameRuntimeSnapshot(
  left: RuntimeSnapshot,
  right: RuntimeSnapshot,
): boolean {
  return (
    left.id === right.id &&
    left.paneId === right.paneId &&
    left.windowName === right.windowName &&
    left.mux === right.mux &&
    left.muxSession === right.muxSession &&
    left.muxServer === right.muxServer &&
    left.sessionFile === right.sessionFile &&
    left.cwd === right.cwd &&
    left.workingCwd === right.workingCwd &&
    left.artifactDir === right.artifactDir &&
    left.startedAt === right.startedAt &&
    sameOwnerToken(left.sessionOwner, right.sessionOwner) &&
    sameOwnerToken(left.supervisorOwner, right.supervisorOwner) &&
    left.parentSessionId === right.parentSessionId &&
    left.workflowId === right.workflowId &&
    left.completionOwner === right.completionOwner
  );
}

function sameOwnerToken(
  left: RuntimeSnapshot["sessionOwner"],
  right: RuntimeSnapshot["sessionOwner"],
): boolean {
  return left?.id === right?.id && left?.generation === right?.generation;
}

function isCurrentSession(
  scope: SessionScope,
  owner: ReturnType<typeof sessionOwner>,
): boolean {
  return (
    scope.generation === owner.generation &&
    resolveLiveSessionScope(owner) === scope
  );
}

function sameRoutingView(
  left: OrchestratorAgentView,
  right: OrchestratorAgentView,
): boolean {
  return (
    left.childId === right.childId &&
    left.description === right.description &&
    left.provenance === right.provenance &&
    left.updatedAt === right.updatedAt &&
    sameStrings(left.aliases, right.aliases) &&
    left.status === right.status &&
    left.liveness === right.liveness &&
    left.stale === right.stale &&
    left.actionable === right.actionable
  );
}

function sameStrings(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

function sameUserRequest(
  left: UserRequestIdentity | undefined,
  right: UserRequestIdentity | undefined,
): boolean {
  return left?.id === right?.id;
}

function sanitizeDecision(
  value: unknown,
  snapshots: readonly CandidateSnapshot[],
  assessSplit: boolean,
): RoutingDecision {
  const candidateIds = new Set(
    snapshots.map(({ candidate }) => candidate.childId),
  );
  if (!value || typeof value !== "object") {
    return errorDecision("invalid_response");
  }
  const raw = value as Record<string, unknown>;
  if (raw.kind === "cancelled") return { kind: "cancelled" };
  const evidence = safeEvidence(raw.evidence);
  if (raw.kind === "split_needed" && assessSplit && evidence)
    return { kind: "split_needed", evidence };
  if (
    raw.kind === "split_uncertain" &&
    assessSplit &&
    evidence &&
    (raw.reason === "low_confidence" || raw.reason === "ambiguous")
  )
    return { kind: "split_uncertain", reason: raw.reason, evidence };
  if (raw.kind === "match") {
    if (
      typeof raw.childId !== "string" ||
      !candidateIds.has(raw.childId) ||
      !evidence
    ) {
      return errorDecision("invalid_response");
    }
    return { kind: "match", childId: raw.childId, evidence };
  }
  if (raw.kind === "no_match") {
    if (!isRoutingNoMatchReason(raw.reason)) {
      return errorDecision("invalid_response");
    }
    if (raw.evidence !== undefined && evidence === undefined) {
      return errorDecision("invalid_response");
    }
    return {
      kind: "no_match",
      reason: raw.reason,
      ...(evidence === undefined ? {} : { evidence }),
    };
  }
  if (raw.kind === "error" && isRoutingErrorReason(raw.reason)) {
    return { kind: "error", reason: raw.reason };
  }
  return errorDecision("invalid_response");
}

function safeEvidence(value: unknown): RoutingEvidence | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const confidence = boundedProbability(raw.confidence);
  const topProbability = boundedProbability(raw.topProbability);
  const runnerUpProbability = boundedProbability(raw.runnerUpProbability);
  const margin = boundedProbability(raw.margin);
  if (
    confidence === undefined ||
    topProbability === undefined ||
    runnerUpProbability === undefined ||
    margin === undefined
  ) {
    return undefined;
  }
  const evidence = { confidence, topProbability, runnerUpProbability, margin };
  return isValidRoutingEvidence(evidence) ? evidence : undefined;
}

function boundedProbability(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1
    ? value
    : undefined;
}

function isRoutingErrorReason(value: unknown): value is RoutingErrorReason {
  return typeof value === "string" && ROUTING_ERROR_REASONS.has(value);
}

function isRoutingNoMatchReason(value: unknown): value is RoutingNoMatchReason {
  return typeof value === "string" && ROUTING_NO_MATCH_REASONS.has(value);
}

function errorDecision(reason: RoutingErrorReason): RoutingDecision {
  return { kind: "error", reason };
}

type ReadyDecision =
  | Extract<RoutingDecision, { kind: "match" }>
  | (Extract<RoutingDecision, { kind: "no_match" }> & {
      reason: "new_child_recommended";
    });
type AdviceDetails = { status: "advice" } & (
  | { decision: ReadyDecision; readyForOneOwner: true }
  | { decision: RoutingDecision; readyForOneOwner?: never }
);
interface RoutingAdviceResult {
  isError?: boolean;
  content: [{ type: "text"; text: string }];
  details: AdviceDetails;
}
function isReadyDecision(decision: RoutingDecision): decision is ReadyDecision {
  return (
    decision.kind === "match" ||
    (decision.kind === "no_match" &&
      decision.reason === "new_child_recommended")
  );
}
function adviceText(
  decision: RoutingDecision,
  recursiveSplit: boolean,
): string {
  switch (decision.kind) {
    case "split_uncertain":
      return "Decide in the parent. Ask only if scope or permissions are unclear. For independent work, assess at least two smaller parts with part=true. For indivisible work, reassess that scope once with a clearer safe description. Stop if unresolved. Do not dispatch this uncertain scope.";
    case "split_needed":
      return recursiveSplit
        ? "Separate the independent parts. Resolve each part with part=true and its own safe routingDescription. Do not dispatch intermediate tasks."
        : "Separate the independent parts. Resolve each part with part=true and its own safe routingDescription. If no safe description is sufficient, abstain for that part. Send only the authorized part to its owner, not the combined request.";
    case "match":
      return `Routing advisor selected existing child ${decision.childId}.`;
    case "no_match":
      if (recursiveSplit && decision.reason !== "new_child_recommended") {
        return "No owner selected. Check confirmed responsibilities. If the owner choice remains unclear, clarify who should own this task; do not dispatch unresolved work.";
      }
      return decision.reason === "new_child_recommended"
        ? "Routing advisor recommends creating a new child for this task; this is advice only."
        : `Routing advisor abstained (${decision.reason}).`;
    case "cancelled":
      return "Routing advisor cancelled this routing request.";
    case "error":
      return decision.reason === "invalid_input"
        ? `Invalid routing input. ${routeCorrection}`
        : `Routing advisor could not decide (${decision.reason}).`;
    default:
      return assertNever(decision);
  }
}
function routingAdviceResult(
  decision: RoutingDecision,
  recursiveSplit = false,
  restrictedOwner = false,
): RoutingAdviceResult {
  const restrictedAbstention = restrictedOwner && decision.kind === "no_match";
  const guidance = restrictedAbstention
    ? "No owner selected. Check the requested child's confirmed responsibility and access. If it does not fit, report the blocker. Do not substitute another child."
    : adviceText(decision, recursiveSplit);
  const details: AdviceDetails =
    recursiveSplit && !restrictedAbstention && isReadyDecision(decision)
      ? { status: "advice", decision, readyForOneOwner: true }
      : { status: "advice", decision };
  return {
    ...(decision.kind === "error" && decision.reason === "invalid_input"
      ? { isError: true }
      : {}),
    content: [
      {
        type: "text",
        text: `${guidance}\n${JSON.stringify(decision)}`,
      },
    ],
    details,
  };
}
