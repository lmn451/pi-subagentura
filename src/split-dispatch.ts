import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SessionScope } from "./session-scope";
import { assertNever } from "./assert-never";
import type { RoutingDecision } from "./routing-engine";
import {
  MAX_ORCHESTRATOR_ROUTING_DESCRIPTION_BYTES,
  MAX_ORCHESTRATOR_ROUTING_RECORDS,
} from "./orchestrator-routing";
import {
  isOrchestratorRecursiveSplitEnabled,
  isOrchestratorSplitEnabled,
} from "./settings";

const advisors = new WeakSet<ExtensionAPI>();
const plans = new WeakMap<SessionScope, Plan>();
export const MAX_LOCAL_SPLIT_PARTS = 32;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

type Assessment = { decision?: RoutingDecision };
interface Plan {
  generation: number;
  requestId: string;
  whole: string;
  assessment: Assessment;
  parts: Map<string, Assessment>;
}

export function registerSplitAdvisor(pi: ExtensionAPI): void {
  advisors.add(pi);
}

export function latestSplitRequest(branch: readonly unknown[]) {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (!isRecord(entry) || entry.type !== "message") continue;
    const message = entry.message;
    if (!isRecord(message) || message.role !== "user") continue;
    if (typeof entry.id !== "string" || !entry.id) return;
    return { id: entry.id, content: message.content };
  }
}

function currentPlan(scope: SessionScope, requestId: string) {
  const plan = plans.get(scope);
  return plan?.generation === scope.generation && plan.requestId === requestId
    ? plan
    : undefined;
}

function retirePlan(plan: Plan): void {
  // Detach the pending whole assessment as well as all its parts. Late
  // completions must not reopen a cancelled plan.
  plan.assessment = { decision: { kind: "cancelled" } };
  plan.parts.clear();
}

// Start a replacement before validation. Rejected retries must leave a blocked
// plan, not look like a fresh explicit request.
export function beginSplitAssessment(
  scope: SessionScope,
  requestId: string | undefined,
  description: string | undefined,
  part: boolean,
  signal?: AbortSignal,
):
  | ((decision: RoutingDecision) => void)
  | "planning_limit"
  | "invalid_input"
  | "cancelled"
  | undefined {
  if (!requestId) {
    const previous = plans.get(scope);
    if (previous) retirePlan(previous);
    return;
  }
  const key =
    typeof description === "string" &&
    Buffer.byteLength(description) <= MAX_ORCHESTRATOR_ROUTING_DESCRIPTION_BYTES
      ? description.trim()
      : "";
  const plan: Plan = (part && currentPlan(scope, requestId)) || {
    generation: scope.generation,
    requestId,
    whole: part ? "" : key,
    assessment: {},
    parts: new Map(),
  };
  plans.set(scope, plan);
  if (signal?.aborted) {
    retirePlan(plan);
    return "cancelled";
  }
  if (!key) return "invalid_input";
  const slot: Assessment = {};
  if (!part) plan.assessment = slot;
  else if (canAssessParts(scope, plan.assessment.decision)) {
    if (key === plan.whole) return "invalid_input";
    if (
      !plan.parts.has(key) &&
      plan.parts.size >= MAX_ORCHESTRATOR_ROUTING_RECORDS
    )
      return "planning_limit";
    plan.parts.set(key, slot);
  }
  return (decision) => {
    if (decision.kind === "cancelled") retirePlan(plan);
    else slot.decision = decision;
  };
}

function canAssessParts(scope: SessionScope, decision?: RoutingDecision) {
  return (
    decision?.kind === "split_needed" ||
    (decision?.kind === "split_uncertain" &&
      isOrchestratorRecursiveSplitEnabled(scope.pi))
  );
}

function isLeaf(assessment: Assessment): boolean {
  const decision = assessment.decision;
  return decision?.kind === "match" || decision?.kind === "no_match";
}

interface Handoff {
  routingDescription?: string;
  explicitTarget?: string;
  splitPlan?: string[];
}

function containsQuote(content: unknown, quote: string): boolean {
  if (typeof content === "string") return content.includes(quote);
  return (
    Array.isArray(content) &&
    content.some(
      (item) =>
        item?.type === "text" &&
        typeof item.text === "string" &&
        item.text.includes(quote),
    )
  );
}

function validLocalPlan(plan: unknown, key: string): boolean {
  if (
    !Array.isArray(plan) ||
    !plan.length ||
    plan.length > MAX_LOCAL_SPLIT_PARTS
  )
    return false;
  const scopes = new Set<string>();
  for (const description of plan) {
    if (
      typeof description !== "string" ||
      !description.trim() ||
      Buffer.byteLength(description) >
        MAX_ORCHESTRATOR_ROUTING_DESCRIPTION_BYTES
    )
      return false;
    scopes.add(description.trim());
  }
  return scopes.size === plan.length && scopes.has(key);
}

/** Check planning order only. This is not permission or semantic ownership proof. */
export function checkSplitHandoff(
  scope: SessionScope,
  readBranch: () => readonly unknown[],
  params: Handoff,
  childId?: string,
) {
  if (!isOrchestratorSplitEnabled(scope.pi)) return;
  const request = latestSplitRequest(readBranch());
  const error = splitDispatchError(scope, request, params, childId);
  if (error) return { error };
  const requestId = request?.id;
  const generation = scope.generation;
  return {
    assertCurrent() {
      const current = latestSplitRequest(readBranch());
      if (
        scope.generation !== generation ||
        current?.id !== requestId ||
        splitDispatchError(scope, current, params, childId)
      ) {
        throw new Error(
          "Split plan changed during launch. Check the current request before dispatch.",
        );
      }
    },
  };
}

function splitDispatchError(
  scope: SessionScope,
  request: ReturnType<typeof latestSplitRequest>,
  params: Handoff,
  childId?: string,
): string | undefined {
  if (!request)
    return "No current user request for split planning. Do not dispatch.";
  const plan = currentPlan(scope, request.id);
  if (params.explicitTarget !== undefined) {
    if (plan)
      return "An explicit target cannot replace a plan already started for this request.";
    const quote = params.explicitTarget;
    if (
      typeof quote === "string" &&
      quote.trim() &&
      quote.length <= 256 &&
      containsQuote(request.content, quote)
    )
      return;
    return "explicitTarget must quote the current user's explicit child selection or new-child request.";
  }
  const key =
    typeof params.routingDescription === "string"
      ? params.routingDescription.trim()
      : "";
  if (!advisors.has(scope.pi)) {
    return validLocalPlan(params.splitPlan, key)
      ? undefined
      : "Plan the independent responsibilities in the parent. Supply splitPlan with distinct descriptions and use one as routingDescription. Use one entry only for indivisible work.";
  }
  const decision = plan?.assessment.decision;
  if (!plan || !decision) {
    return "Before dispatch, call resolve_orchestrator_route with a safe routingDescription of the whole request, even with zero agents. Do not set part. Wait for the result.";
  }
  let leaf = plan.assessment;
  switch (decision.kind) {
    case "cancelled":
    case "error":
      return "The assessment failed or was cancelled. Stop and report the blocker. Do not dispatch.";
    case "split_uncertain":
    case "split_needed": {
      if (!canAssessParts(scope, decision))
        return "Ask the user whether to split before dispatch.";
      const part = plan.parts.get(key);
      if (
        !part ||
        !isLeaf(part) ||
        [...plan.parts.values()].filter(isLeaf).length < 2
      ) {
        return "The parent must assess at least two distinct independent parts with resolve_orchestrator_route and part=true before dispatch. Use one assessed leaf as routingDescription, not the combined task.";
      }
      leaf = part;
      break;
    }
    case "match":
    case "no_match":
      if (key !== plan.whole)
        return "Use the assessed routingDescription or reassess the whole request before dispatch.";
      break;
    default:
      return assertNever(decision);
  }
  if (leaf.decision?.kind === "match" && leaf.decision.childId !== childId)
    return "Check the assessed owner's current authority before sending this scope. Do not create a duplicate or send it to another child.";
}
