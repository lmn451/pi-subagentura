import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SessionScope } from "./session-scope";
import { assertNever } from "./assert-never";
import type { RoutingDecision } from "./routing-engine";
import {
  MAX_ORCHESTRATOR_ROUTING_DESCRIPTION_BYTES,
  MAX_ORCHESTRATOR_ROUTING_RECORDS,
} from "./orchestrator-routing";
import { isOrchestratorSplitEnabled } from "./settings";

const advisors = new WeakSet<ExtensionAPI>();
const plans = new WeakMap<SessionScope, Plan>();
export const MAX_LOCAL_SPLIT_PARTS = 32;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

type RecipientCheck = (branch: readonly unknown[]) => boolean;
interface Assessment {
  decision?: RoutingDecision;
  ownerConstraint?: string;
  recipientCurrent?: RecipientCheck;
}
export interface PendingSplitAssessment {
  ownerConstraint?: string;
  bindRecipient(check: RecipientCheck): void;
  finish(decision: RoutingDecision): void;
}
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
    return { id: entry.id };
  }
}

function currentPlan(scope: SessionScope, requestId: string) {
  const plan = plans.get(scope);
  return plan?.generation === scope.generation && plan.requestId === requestId
    ? plan
    : undefined;
}

// A replacement invalidates advice, not the user's declared recipient. Copy
// only constrained slots so late completions cannot restore earlier decisions.
function retainedParts(plan?: Plan) {
  const parts = new Map<string, Assessment>();
  if (plan) {
    for (const [key, { ownerConstraint }] of plan.parts)
      if (ownerConstraint) parts.set(key, { ownerConstraint });
  }
  return parts;
}

function retirePlan(plan: Plan): void {
  plan.assessment = {
    ownerConstraint: plan.assessment.ownerConstraint,
    decision: { kind: "cancelled" },
  };
  plan.parts = retainedParts(plan);
}

// Start a replacement before validation. Rejected retries must block stale advice.
export function beginSplitAssessment(
  scope: SessionScope,
  requestId: string | undefined,
  description: string | undefined,
  part: boolean,
  ownerConstraint: string | undefined,
  signal?: AbortSignal,
):
  | PendingSplitAssessment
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
  const previous = currentPlan(scope, requestId);
  const plan: Plan = (part && previous) || {
    generation: scope.generation,
    requestId,
    whole: part ? "" : key,
    assessment: { ownerConstraint: previous?.assessment.ownerConstraint },
    parts: retainedParts(previous),
  };
  plans.set(scope, plan);
  if (signal?.aborted) {
    retirePlan(plan);
    return "cancelled";
  }
  if (!key) return "invalid_input";
  const inherited =
    plan.assessment.ownerConstraint ??
    (part ? plan.parts.get(key)?.ownerConstraint : undefined);
  const slot: Assessment = { ownerConstraint: inherited ?? ownerConstraint };
  if (!part) {
    if (
      ownerConstraint &&
      [...plan.parts.values()].some(
        (entry) =>
          entry.ownerConstraint && entry.ownerConstraint !== ownerConstraint,
      )
    )
      return "invalid_input";
    plan.assessment = slot;
  } else if (
    plan.assessment.decision?.kind === "split_needed" ||
    plan.assessment.decision?.kind === "split_uncertain"
  ) {
    if (key === plan.whole) return "invalid_input";
    if (
      !plan.parts.has(key) &&
      plan.parts.size >= MAX_ORCHESTRATOR_ROUTING_RECORDS
    )
      return "planning_limit";
    plan.parts.set(key, slot);
  }
  if (inherited && ownerConstraint && inherited !== ownerConstraint)
    return "invalid_input";
  return {
    ownerConstraint: slot.ownerConstraint,
    bindRecipient(check) {
      slot.recipientCurrent = check;
    },
    finish(decision) {
      if (decision.kind === "cancelled") retirePlan(plan);
      else slot.decision = decision;
    },
  };
}

function isLeaf(assessment: Assessment): boolean {
  const decision = assessment.decision;
  return decision?.kind === "match" || decision?.kind === "no_match";
}

interface Handoff {
  routingDescription?: string;
  splitPlan?: string[];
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
  const branch = readBranch();
  const request = latestSplitRequest(branch);
  const error = splitDispatchError(scope, request, branch, params, childId);
  if (error) return { error };
  const requestId = request?.id;
  const generation = scope.generation;
  return {
    assertCurrent() {
      const branch = readBranch();
      const current = latestSplitRequest(branch);
      if (
        scope.generation !== generation ||
        current?.id !== requestId ||
        splitDispatchError(scope, current, branch, params, childId)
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
  branch: readonly unknown[],
  params: Handoff,
  childId?: string,
): string | undefined {
  if (!request)
    return "No current user request for split planning. Do not dispatch.";
  const plan = currentPlan(scope, request.id);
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
  const recipient =
    leaf.decision?.kind === "match"
      ? leaf.decision.childId
      : leaf.ownerConstraint;
  if (
    recipient !== undefined &&
    (recipient !== (childId ?? "new") ||
      (recipient !== "new" && !leaf.recipientCurrent?.(branch)))
  )
    return "Use only the assessed recipient for this scope. If unavailable, report the blocker; do not substitute another child.";
}
