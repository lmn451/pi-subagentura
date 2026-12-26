import type { WorkflowPlan } from "./workflow-plan";
import { realpathSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  isSessionOwnerLive,
  sessionOwner,
  type SessionScope,
  type SessionOwnerToken,
} from "./session-scope";
import type { WorkflowJobState } from "./workflow-jobs";
import {
  inspectCheckpoint,
  type CheckpointOptions,
} from "./workflow-checkpoint";

// Never evaluate script text read from a checkpoint. Only a live, admitted job
// can hand its original inputs to the next generation in this Pi process.
interface Inputs {
  interactive?: boolean;
  script?: string;
  plan?: WorkflowPlan;
  args?: unknown;
  budget?: number;
  checkpointId: string;
  resumeEpoch: number;
  planRevision?: number;
}
const handoffMs = 30_000;
interface Ticket {
  expires: number;
  cwd: string;
  sessionId: string;
  model: string;
  inputs: Inputs;
  drained: Promise<void>;
}
type Launch = (inputs: Inputs, ctx: ExtensionContext) => Promise<boolean>;
const handlers = new WeakMap<SessionScope, Launch>();
const admitted = new WeakMap<WorkflowJobState, Ticket>();
const host = globalThis as typeof globalThis & {
  __piSubagenturaReloadTickets?: Set<Ticket>;
};
const pending = (host.__piSubagenturaReloadTickets ??= new Set<Ticket>());
export function reloadEnabled() {
  return process.env.PI_SUBAGENTURA_WORKFLOW_RESUME === "reload";
}
export function bindWorkflowReload(scope: SessionScope, launch: Launch) {
  handlers.set(scope, launch);
}
export function trackWorkflowReload(
  job: WorkflowJobState,
  checkpoint: CheckpointOptions,
  cwd: string,
  script: string,
  args: unknown,
  budget?: number,
  plan?: WorkflowPlan,
) {
  if (!checkpoint.resumeOnReload || !reloadEnabled()) return;
  try {
    const record = inspectCheckpoint(checkpoint, cwd);
    if (!record?.resumeOnReload || record.status !== "running") return;
    const inputs = {
      ...(plan
        ? { plan: structuredClone(plan) }
        : { script, args: structuredClone(args) }),
      budget,
      checkpointId: checkpoint.runId,
      ...(checkpoint.interactive ? { interactive: true } : {}),
      resumeEpoch: record.runEpoch,
      ...(record.plan ? { planRevision: record.plan.revision } : {}),
    };
    const drained = job.promise.then(
      () => {},
      () => {},
    );
    void drained.then(() => admitted.delete(job));
    admitted.set(job, {
      expires: 0,
      cwd: realpathSync(cwd),
      sessionId: checkpoint.sessionId,
      model: checkpoint.model,
      inputs,
      drained,
    });
  } catch {
    /* Manual recovery remains available. */
  }
}
export function transferWorkflowReload(job: WorkflowJobState, reason?: string) {
  const ticket = admitted.get(job);
  admitted.delete(job);
  if (
    !ticket ||
    job.status !== "running" ||
    !reloadEnabled() ||
    (reason !== "reload" && reason !== "resume") ||
    pending.size >= 100
  )
    return;
  ticket.expires = performance.now() + handoffMs;
  pending.add(ticket);
  setTimeout(() => pending.delete(ticket), handoffMs).unref();
}
export function resumeWorkflows(
  scope: SessionScope,
  ctx: ExtensionContext,
  reason: string,
) {
  if (scope.lineageMode === "child" || !pending.size) return;
  const owner = sessionOwner(scope);
  const launch = handlers.get(scope);
  const sessionId = ctx.sessionManager?.getSessionId?.();
  if (!sessionId) return;
  let cwd: string;
  try {
    cwd = realpathSync(ctx.cwd);
  } catch {
    return;
  }
  // One opportunity only. A rejected transfer must not run unexpectedly on
  // a later reload (for example after policy revocation or a fork).
  for (const ticket of [...pending]) {
    if (
      ticket.sessionId !== sessionId ||
      ticket.cwd !== cwd ||
      !pending.delete(ticket)
    )
      continue;
    if (reason !== "reload" && reason !== "resume") continue;
    if (!launch || !reloadEnabled() || performance.now() >= ticket.expires) {
      notify(ctx, owner, ticket);
      continue;
    }
    void continueReload(ticket, owner, scope, ctx, launch).catch(() =>
      notify(ctx, owner, ticket),
    );
  }
}
function notify(
  ctx: ExtensionContext,
  owner: SessionOwnerToken,
  ticket: Ticket,
) {
  try {
    if (
      isSessionOwnerLive(owner) &&
      ctx.hasUI &&
      ctx.sessionManager?.getSessionId?.() === ticket.sessionId &&
      realpathSync(ctx.cwd) === ticket.cwd
    )
      ctx.ui?.notify?.(
        "Workflow " +
          ticket.inputs.checkpointId +
          " was not resumed. Check its status before a manual retry.",
        "warning",
      );
  } catch {
    /* A closing UI must not reject the handoff. */
  }
}
async function continueReload(
  ticket: Ticket,
  owner: SessionOwnerToken,
  scope: SessionScope,
  ctx: ExtensionContext,
  launch: Launch,
) {
  await ticket.drained;
  if (
    !isSessionOwnerLive(owner) ||
    ctx.sessionManager.getSessionId() !== ticket.sessionId ||
    realpathSync(ctx.cwd) !== ticket.cwd
  )
    return;
  if (
    scope.workflowAdmissionClosed ||
    !reloadEnabled() ||
    performance.now() >= ticket.expires
  ) {
    notify(ctx, owner, ticket);
    return;
  }
  const record = inspectCheckpoint(
    { sessionId: ticket.sessionId, runId: ticket.inputs.checkpointId },
    ticket.cwd,
  );
  if (record?.status === "done" || record?.status === "cancelled") return;
  // Reading a large journal can consume the remaining handoff time.
  if (
    performance.now() >= ticket.expires ||
    !record?.resumeOnReload ||
    record.runEpoch !== ticket.inputs.resumeEpoch ||
    record.plan?.revision !== ticket.inputs.planRevision ||
    record.status !== "interrupted" ||
    record.processes?.length ||
    !ctx.model ||
    JSON.stringify([ctx.model.provider, ctx.model.id]) !== ticket.model
  ) {
    notify(ctx, owner, ticket);
    return;
  }
  if (!(await launch(ticket.inputs, ctx))) notify(ctx, owner, ticket);
}
