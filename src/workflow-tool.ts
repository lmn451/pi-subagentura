import { SessionManager } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import {
  type FlowInstances,
  missingInstanceMessage,
  type GateDecision,
  type FlowMetricRow,
  requireFlowProvider,
} from "./flow-host";
import { resolveAgentLaunch } from "./named-agent-launch";
import { registerWorkflowEager } from "./workflow-eager";
import { realpathSync } from "node:fs";
import { Value } from "typebox/value";
import {
  WorkflowPlanSchema,
  validateWorkflowPlan,
  planMeta,
  type WorkflowPlan,
} from "./workflow-plan";
import {
  bindWorkflowReload,
  reloadEnabled,
  trackWorkflowReload,
} from "./workflow-reload";
import { Type, type Static } from "typebox";
import { abortableWait } from "./abortable-wait";
import {
  debugLog,
  MAX_REGISTRY_SIZE,
  registerInProcessJob,
  removeInProcessJob,
  spawnFailureStage,
  startSubagentJob,
  type JobState,
  type StartSubagentJobResult,
} from "./helpers";
import {
  InteractiveLaunchCancelledError,
  InteractiveLaunchPublicationError,
  InteractiveLaunchRollbackError,
  launchInteractiveSubagent,
  type InteractiveSubagentState,
} from "./interactive-tmux";
import {
  MultiplexerContextUnavailableError,
  UnconfirmedLaunchSubmissionError,
  UnconfirmedPaneAllocationError,
} from "./multiplexer";
import {
  DEFAULT_WORKFLOW_OUTPUT_BUDGET,
  MAX_ITEMS_PER_CALL,
  INTERACTIVE_POLL_MS,
  MAX_TOTAL_AGENTS,
  assertWorkflowBudget,
  listSavedWorkflows,
  loadWorkflowScript,
  parseWorkflow,
  saveWorkflowScript,
  deleteWorkflowScript,
  type WorkflowAgentRunner,
  FlowSuspended,
  WorkflowExecutionError,
  WorkflowAgentRejection,
  type WorkflowMeta,
  type WorkflowProgress,
  type WorkflowRunResult,
  type WorkflowUsage,
  formatWorkflowUsage,
  presentWorkflowUsage,
  workflowUsageFromUsage,
  zeroUsage,
} from "./workflow-core";
import {
  cancelWorkflowJob,
  discardWorkflowJob,
  getWorkflowCompletionPresentation,
  getWorkflowJobForOwner,
  normalizeCancelledWorkflowState,
  startWorkflowJob,
  workflowJobsForOwner,
  type WorkflowJobState,
  type WorkflowJobStatus,
} from "./workflow-jobs";
import { renderProgress } from "./workflow-ui";
import { awaitInteractiveResult, stringify } from "./workflow-worker";
import { completionDisplayLabel } from "./completion-presentation";
import { showWorkflowTree } from "./workflow-tree-ui";
import {
  type WorkflowPickerAction,
  type WorkflowPickerChoice,
  showWorkflowPicker,
} from "./workflow-picker-ui";
import type {
  AgentToolResult,
  ExtensionAPI,
  ToolDefinition,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { cancellationSnapshotsEnabled } from "./cancellation-snapshots";
import {
  getOrchestrationContext,
  resolveSpawnDepth,
  type SpawnDepthDecision,
} from "./orchestration-context";
import {
  isSessionOwnerLive,
  resolveLiveSessionScope,
  sessionOwner,
  type SessionOwnerToken,
  type SessionScope,
} from "./session-scope";
import { attachAsyncJobSettlement } from "./job-settlement";
import { registerToolWithDefaultGuidance } from "./tool-guidance";
import { registerCommandWithTelemetry } from "./telemetry-operations";
import {
  assertCompletionGroupOpen,
  reserveCompletionGroup,
  releaseCompletionGroup,
  consumeCompletionSource,
  publishCompletion,
  registerCompletionMember,
  resolveCompletionPolicy,
  type ResolvedCompletionPolicy,
  type CompletionGroupReservation,
} from "./completion-coordinator";
import {
  captureTelemetry,
  telemetryDepth,
  telemetryDepthBucket,
  type TelemetryCompletionPolicy,
  type TelemetryResultReadOutcome,
  type TelemetrySpawnFailureMux,
  type TelemetrySpawnFailureOperation,
  type TelemetrySpawnFailureStage,
} from "./telemetry";
import { createLaunchResolutionReporter } from "./telemetry-launch";
import {
  inspectCheckpoint,
  inspectCheckpointMessages,
  type FlowReport,
  readRootSnapshot,
  PlanChangeSchema,
  approvalJournal,
  ApprovalProposal,
} from "./workflow-checkpoint";
import { parseJsonValue } from "./json-input";
import { sanitizeOutput } from "./notifications";

// A read-only pager, not an editor or a notification in the transcript.
// ASCII JSON preserves every code unit without terminal or bidi interpretation.
function reviewFlowProposal(
  ui: ExtensionContext["ui"],
  proposal: string,
  authorized: () => boolean,
) {
  const text = JSON.stringify(proposal).replace(
    /[^ -~]/g,
    (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"),
  );
  return ui.custom<boolean>((tui, _theme, _keys, done) => {
    let page = 0;
    let capacity = 0;
    let rendered = false;
    return {
      invalidate() {},
      render(width) {
        rendered = false;
        if (!authorized()) return [];
        const rows = tui.terminal.rows - 6;
        if (width < 40 || rows < 1)
          return ["Enlarge terminal or Esc to cancel".slice(0, width)];
        const columns = width - 4;
        if (capacity !== rows * columns) page = 0;
        capacity = rows * columns;
        const start = page * capacity;
        const lines = [
          "UNTRUSTED PROPOSAL (JSON string)",
          "Page " + (page + 1) + "/" + Math.ceil(text.length / capacity),
        ];
        for (
          let i = start;
          i < Math.min(start + capacity, text.length);
          i += columns
        )
          lines.push("| " + text.slice(i, i + columns) + " |");
        lines.push(
          "End of untrusted page",
          start + capacity < text.length
            ? "n: next   p: back   Esc: cancel"
            : "Enter: continue   p: back   Esc: cancel",
        );
        rendered = true;
        return lines;
      },
      handleInput(key) {
        if (matchesKey(key, "escape") || !authorized()) return done(false);
        if (!rendered) return;
        const last = (page + 1) * capacity >= text.length;
        if (matchesKey(key, "enter") && last) return done(true);
        if (matchesKey(key, "n") && !last) page++;
        else if (matchesKey(key, "p") && page > 0) page--;
        else return;
        rendered = false;
        tui.requestRender();
      },
    };
  });
}

function terminalSafeGateText(value: string): string {
  return value
    .replace(
      /[\u0000-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069]/g,
      " ",
    )
    .slice(0, 512);
}

// RPC clients can supply UI responses too. Only the original parent TUI
// may review or decide a gate, including after each asynchronous prompt.
function flowParent(ctx: ExtensionContext, owner: SessionOwnerToken) {
  try {
    const ui = ctx.ui;
    const sessionId = ctx.sessionManager.getSessionId();
    const cwd = realpathSync(ctx.cwd);
    const authorized = () => {
      try {
        const scope = resolveLiveSessionScope(owner);
        return (
          !!sessionId &&
          !!scope &&
          scope.lineageMode === "root" &&
          scope.pi.getActiveTools().includes("workflow") &&
          !scope.workflowAdmissionClosed &&
          !getOrchestrationContext() &&
          ctx.mode === "tui" &&
          ctx.hasUI === true &&
          ctx.ui === ui &&
          (!scope.ui || scope.ui === ui) &&
          sessionId === ctx.sessionManager.getSessionId() &&
          sessionId === scope.sessionManager?.getSessionId?.() &&
          !!scope.cwd &&
          cwd === realpathSync(scope.cwd) &&
          cwd === realpathSync(ctx.cwd)
        );
      } catch {
        return false;
      }
    };
    if (authorized()) return { sessionId, cwd, authorized, ui };
  } catch {
    /* No live UI or directory. */
  }
  return undefined;
}

const WORKFLOW_SESSION_SCOPE_MESSAGE =
  "Workflow jobs are scoped to the current parent session and do not survive reload/resume/new/quit.";

const WorkflowUsageOutputSchema = Type.Object({
  input: Type.Number(),
  output: Type.Number(),
  cacheRead: Type.Number(),
  cacheWrite: Type.Number(),
  totalTokens: Type.Number(),
  costUsd: Type.Number(),
  turns: Type.Number(),
  costSource: Type.Optional(
    Type.Union([
      Type.Literal("provider"),
      Type.Literal("estimated"),
      Type.Literal("unavailable"),
      Type.Literal("mixed"),
    ]),
  ),
});
const CheckpointOutput = Type.Object({
  status: Type.Union([
    Type.Literal("running"),
    Type.Literal("interrupted"),
    Type.Literal("done"),
    Type.Literal("cancelled"),
  ]),
  workflowId: Type.String(),
  runEpoch: Type.Integer(),
  resumeOnReload: Type.Optional(Type.Boolean()),
  budgetTotal: Type.Optional(Type.Number()),
  approvals: Type.Optional(
    Type.Array(
      Type.Object({
        requestId: Type.String(),
        version: Type.Integer(),
        action: Type.String(),
        status: Type.String(),
      }),
    ),
  ),
  plan: Type.Optional(
    Type.Object({
      name: Type.String(),
      revision: Type.Integer(),
      tasks: Type.Array(
        Type.Object({
          id: Type.String(),
          phase: Type.Integer(),
          status: Type.String(),
          attempts: Type.Integer(),
        }),
      ),
    }),
  ),
  processes: Type.Optional(
    Type.Array(
      Type.Object({
        id: Type.String(),
        attempt: Type.Integer(),
        stage: Type.String(),
      }),
    ),
  ),
  usage: WorkflowUsageOutputSchema,
  result: Type.Optional(Type.String()),
});
const WorkflowStatusOutputSchema = Type.Union([
  CheckpointOutput,
  Type.Object({
    status: Type.Union([
      Type.Literal("running"),
      Type.Literal("done"),
      Type.Literal("error"),
      Type.Literal("cancelled"),
    ]),
    workflowId: Type.String(),
    name: Type.String(),
    presentationStatus: Type.String(),
    elapsedMs: Type.Number(),
    agentsSpawned: Type.Number(),
    runningCount: Type.Optional(Type.Number()),
    errorCount: Type.Number(),
    cancelledCount: Type.Number(),
    usage: Type.Optional(WorkflowUsageOutputSchema),
    liveUsage: Type.Optional(WorkflowUsageOutputSchema),
    budgetTotal: Type.Optional(Type.Number()),
    currentPhase: Type.Optional(Type.String()),
    error: Type.Optional(Type.String()),
  }),
  Type.Object({
    status: Type.Literal("not_found"),
    workflowId: Type.String(),
  }),
]);
const WorkflowResultOutputSchema = Type.Union([
  CheckpointOutput,
  Type.Object({
    status: Type.Union([
      Type.Literal("not_found"),
      Type.Literal("wait_cancelled"),
      Type.Literal("running"),
      Type.Literal("done"),
      Type.Literal("error"),
      Type.Literal("cancelled"),
    ]),
    workflowId: Type.String(),
    name: Type.Optional(Type.String()),
    presentationStatus: Type.Optional(Type.String()),
    result: Type.Optional(Type.String()),
    agentsSpawned: Type.Optional(Type.Number()),
    errorCount: Type.Optional(Type.Number()),
    cancelledCount: Type.Optional(Type.Number()),
    usage: Type.Optional(WorkflowUsageOutputSchema),
    budgetTotal: Type.Optional(Type.Number()),
    error: Type.Optional(Type.String()),
  }),
]);
const WorkflowListOutputSchema = Type.Object({
  status: Type.Literal("ok"),
  workflows: Type.Array(
    Type.Object({
      name: Type.String(),
      description: Type.String(),
    }),
  ),
});

type StructuredResult<Details, Output = Details> = AgentToolResult<Details> & {
  structuredContent: Output;
};

type WorkflowError = { status: "error"; error: string };
type WorkflowNotFound = { status: "not_found"; workflowId: string };
type DurableDetails =
  | WorkflowNotFound
  | (Static<typeof CheckpointOutput> & { usage: WorkflowUsage });

type WorkflowProgressDetails = Pick<
  WorkflowProgress,
  "agentsSpawned" | "runningCount" | "errorCount" | "tokensSpent"
> & {
  status: "running";
  usage: WorkflowProgress["usage"];
  budgetTotal: WorkflowProgress["budgetTotal"];
};

// A settled job retains its own status, even when the caller catches an error.
type WorkflowSummary = Pick<
  WorkflowRunResult,
  "agentsSpawned" | "errorCount" | "tokensSpent" | "phases"
> & {
  status: WorkflowJobStatus;
  presentationStatus: string;
  name: string;
  cancelledCount: number;
  usage: WorkflowRunResult["usage"];
  budgetTotal: WorkflowJobState["snapshot"]["budgetTotal"];
};

export type WorkflowDetails =
  | WorkflowError
  | { status: "session_unavailable"; error: string }
  | {
      status: "interrupted";
      runEpoch: FlowSuspended["epoch"];
      deadline: FlowSuspended["deadline"];
      gateId: FlowSuspended["gateId"];
      durableId?: string;
      command: string;
    }
  | { status: "started"; workflowId: string; name: string; durableId?: string }
  | (WorkflowSummary & { usage: WorkflowUsage; durableId?: string })
  | {
      status: WorkflowJobStatus;
      error: string;
      cancelledCount: number;
      budgetTotal: number;
      usage?: WorkflowUsage;
      durableId?: string;
    };

type WorkflowStatusDetails =
  | DurableDetails
  | (WorkflowJobState["snapshot"] & {
      status: WorkflowJobStatus;
      presentationStatus: string;
      workflowId: string;
      name: string;
      elapsedMs: number;
      cancelledCount: number;
    });

type WorkflowResultDetails =
  | DurableDetails
  | { status: "wait_cancelled"; workflowId: string }
  | (WorkflowSummary & { workflowId: string })
  | {
      status: WorkflowJobStatus;
      workflowId: string;
      error: string;
      errorCount: number;
      cancelledCount: number;
      budgetTotal?: number;
      usage?: WorkflowUsage;
    };

type WorkflowStatusResponse = StructuredResult<
  WorkflowStatusDetails,
  Static<typeof WorkflowStatusOutputSchema>
>;
export type WorkflowResultResponse = StructuredResult<
  WorkflowResultDetails,
  Static<typeof WorkflowResultOutputSchema>
>;
type WorkflowListResponse = StructuredResult<
  Static<typeof WorkflowListOutputSchema>
>;

export type WorkflowCancelDetails =
  | DurableDetails
  | { status: "done" | "error"; workflowId: string; cancelled: false }
  | {
      status: "cancelled";
      workflowId: string;
      cancelled: true;
      snapshots: NonNullable<WorkflowJobState["cancellationSnapshots"]>;
    };

type WorkflowApprovalDetails =
  | WorkflowError
  | { status: "pending"; requestId: string; version: number };
type WorkflowSaveDetails =
  | WorkflowError
  | { status: "saved"; name: string; file: string };
type WorkflowDeleteDetails =
  | WorkflowError
  | { status: "deleted" | "not_found"; name: string };

/**
 * One derivation of the reported completion-policy dimension for every workflow
 * entry point. Each caller already knows the coordination settings it is about
 * to install, so deriving here keeps a saved-workflow command from reporting a
 * policy the run does not actually use.
 */
function workflowTelemetryCompletionPolicy(
  runAsync: boolean,
  completion: ResolvedCompletionPolicy,
): TelemetryCompletionPolicy {
  return runAsync ? completion.policy : "inline";
}

type SpawnContext = Partial<Pick<ExtensionContext, "sessionManager">>;

/**
 * Resolve the depth a workflow's children occupy, plus the root session id for
 * their logs. Mirrors `resolveSpawn` in the in-process tools: the ambient
 * orchestration context is authoritative, and the parent's own session id is
 * the fallback when there is no ambient context to inherit from.
 */

function resolveWorkflowSpawn(ctx: SpawnContext): SpawnDepthDecision {
  const spawn = resolveSpawnDepth();
  if (spawn.rootSessionId) return spawn;
  let rootSessionId: string | undefined;
  try {
    rootSessionId = ctx.sessionManager?.getSessionId?.();
  } catch {
    // A stale parent context has no reliable session identity.
    rootSessionId = undefined;
  }
  return { ...spawn, rootSessionId };
}

function workflowNotFoundMessage(workflowId: string): string {
  return (
    `Workflow ${workflowId} not found in the current parent session. ` +
    "It may have been created in another session or removed by reload/resume/new/quit."
  );
}

const CANCELLATION_RECEIPT_GRACE_MS = INTERACTIVE_POLL_MS + 250;

/** Tear down a prepared workflow child that must never be started. */
function discardWorkflowChildSpawn(
  abort: AbortController,
  prepared: {
    session: { abort: () => Promise<unknown> };
    disposeBeforeStart?: () => void;
  },
): void {
  prepared.disposeBeforeStart?.();
  try {
    abort.abort({
      source: "session_shutdown" as const,
      reason: "parent session shut down before workflow child registration",
    });
  } catch {
    /* controller may already be aborted */
  }
  try {
    void Promise.resolve(prepared.session.abort()).catch(() => {
      /* child session may already be disposed */
    });
  } catch {
    /* child session may already be disposed */
  }
}

async function waitForCancellationReceipts(
  state: WorkflowJobState,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pendingRuns = [...(state.activeAgentRuns ?? [])];
  if (pendingRuns.length === 0) return;

  const grace = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, CANCELLATION_RECEIPT_GRACE_MS);
  });
  try {
    await Promise.race([Promise.all(pendingRuns).then(() => undefined), grace]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function workflowErrorUsage(error: unknown): WorkflowUsage | undefined {
  return error instanceof WorkflowExecutionError
    ? presentWorkflowUsage(error.usage)
    : undefined;
}

function workflowReadLatencyMs(job: WorkflowJobState): number | undefined {
  if (job.completedAt === undefined) return undefined;
  try {
    const now = Date.now();
    if (
      !Number.isFinite(now) ||
      now < 0 ||
      !Number.isFinite(job.completedAt) ||
      job.completedAt < 0 ||
      now < job.completedAt
    ) {
      return undefined;
    }
    return now - job.completedAt;
  } catch {
    return undefined;
  }
}

function emitWorkflowResultReadTelemetry(
  job: WorkflowJobState | undefined,
  owner: SessionOwnerToken | undefined,
  outcome: TelemetryResultReadOutcome,
): void {
  const readLatencyMs = job ? workflowReadLatencyMs(job) : undefined;
  const session =
    job?.telemetry?.session ?? resolveLiveSessionScope(owner)?.telemetry;
  captureTelemetry(
    session,
    {
      event: "result_read",
      source: "workflow",
      outcome,
      ...(readLatencyMs === undefined
        ? {}
        : { read_latency_ms: readLatencyMs }),
    },
    { allowInactive: true },
  );
}

type CheckpointFlow = NonNullable<
  NonNullable<ReturnType<typeof inspectCheckpoint>>["flow"]
>;
const v1ReportRoles = [
  "nt-planner",
  "nt-architect",
  "nt-critic",
  "nt-implementer",
  "nt-reviewer",
  "nt-refuter",
  "nt-simplifier",
];
const reportPolicies = {
  "next-tick-v1": { ready: v1ReportRoles, changes: ["nt-critic"] },
  "next-tick-v2": {
    ready: [...v1ReportRoles, "nt-analyst", "nt-team-lead"],
    changes: ["nt-analyst", "nt-team-lead", "nt-critic", "nt-refuter"],
  },
};

function acceptedReports(flow: CheckpointFlow, reports: readonly FlowReport[]) {
  if (flow.version !== "next-tick-v1" && flow.version !== "next-tick-v2")
    return [];
  const { ready, changes } = reportPolicies[flow.version];
  const maxRecipients = ready.length + 1; // All roles plus the gate.
  const accepted = new Set(
    flow.history
      .filter(
        ({ role, outcome }) =>
          (outcome === "ready" && ready.includes(role)) ||
          (outcome === "changes" && changes.includes(role)),
      )
      .map(({ operation }) => operation),
  );
  const result: FlowReport[] = [];
  for (const { operation, output, recipients } of reports) {
    if (
      !accepted.delete(operation) ||
      typeof output !== "string" ||
      !output.trim() ||
      output.length > 16384 ||
      !Array.isArray(recipients) ||
      recipients.length > maxRecipients ||
      !recipients.every(
        (role) =>
          typeof role === "string" && (role === "gate" || ready.includes(role)),
      ) ||
      sanitizeOutput(output) !== output ||
      /<\/?(?:think(?:ing)?|reasoning|analysis|tool[_-]?(?:call|result))\b|(?:password|api[_-]?key|secret|token)\s*["']?\s*[:=]|bearer\s+\S/i.test(
        output,
      )
    )
      continue;
    result.push({ operation, output, recipients: [...recipients] });
  }
  return result;
}

function answerWorkflowStatus(
  request: unknown,
  scope: SessionScope,
  messages = false,
): void {
  try {
    if (!request || typeof request !== "object" || Array.isArray(request))
      return;
    const query = request as Record<string, unknown>;
    const { version, sessionId, cwd, runId } = query;
    const receive = messages ? query.receive : undefined;
    if (messages && (query.messages !== true || typeof receive !== "function"))
      return;
    if (
      version !== 1 ||
      query.result !== undefined ||
      typeof runId !== "string" ||
      !runId ||
      typeof sessionId !== "string" ||
      !sessionId ||
      typeof cwd !== "string" ||
      !cwd ||
      getOrchestrationContext() ||
      scope.lineageMode !== "root" ||
      scope.workflowAdmissionClosed ||
      resolveLiveSessionScope(sessionOwner(scope)) !== scope ||
      scope.cwd !== cwd ||
      scope.sessionManager?.getSessionId?.() !== sessionId
    )
      return;
    const location = { sessionId, runId };
    const snapshot = messages
      ? inspectCheckpointMessages(location, cwd)
      : undefined;
    const data = messages ? snapshot?.data : inspectCheckpoint(location, cwd);
    if (!data) return;
    // Never forward checkpoint objects: even a decision can contain free text.
    const { status, flow } = data;
    const summary = flow
      ? {
          status,
          flow: {
            id: flow.id,
            version: flow.version,
            state: flow.state,
            reason: flow.reason,
            history: flow.history.map(
              ({ role, outcome, operation, revision }) => ({
                role,
                outcome,
                ...(messages ? { operation, revision } : {}),
              }),
            ),
            next: flow.next ? { role: flow.next.role } : null,
            decisions: flow.decisions.map(({ action }) => ({ action })),
            ...(flow.gate ? { gate: { deadline: flow.gate.deadline } } : {}),
          },
        }
      : { status };
    if (!messages) query.result = summary;
    else if (typeof receive === "function") {
      receive(
        flow && snapshot?.reports
          ? { ...summary, reports: acceptedReports(flow, snapshot.reports) }
          : summary,
      );
    }
  } catch {
    // Invalid requests and unreadable checkpoints are indistinguishable from missing runs.
  }
}

export function registerWorkflowTool(
  pi: ExtensionAPI,
  sessionScope?: SessionScope,
): void {
  debugLog("info", "workflow_registered", {});
  if (sessionScope) {
    pi.events?.on?.("pi-subagentura:workflow-status:v1", (request) =>
      answerWorkflowStatus(request, sessionScope),
    );
    pi.events?.on?.("pi-subagentura:workflow-messages:v1", (request) =>
      answerWorkflowStatus(request, sessionScope, true),
    );
  }
  const owner = (): SessionOwnerToken | undefined =>
    sessionScope ? sessionOwner(sessionScope) : undefined;
  const instances = new WeakMap<SessionScope, FlowInstances<SessionManager>>();
  function durableQuery(
    workflowId: string,
    ctx: ExtensionContext,
    action: "status" | "result" | "cancel",
    epoch?: number,
  ): StructuredResult<DurableDetails> | undefined {
    if (!workflowId.startsWith("checkpoint:")) return;
    const current = owner();
    const sessionId = ctx?.sessionManager?.getSessionId?.();
    if (
      !sessionId ||
      !current ||
      !isSessionOwnerLive(current) ||
      getOrchestrationContext()
    )
      throw new Error("Checkpoint requires the current parent session.");
    if (action === "cancel" && (!Number.isSafeInteger(epoch) || !epoch))
      throw new Error("Read checkpoint status and supply runEpoch to cancel.");
    const data = inspectCheckpoint(
      { sessionId, runId: workflowId.slice("checkpoint:".length) },
      ctx.cwd,
      action === "cancel" ? epoch : undefined,
      current,
    );
    if (!data) {
      const details: WorkflowNotFound = { status: "not_found", workflowId };
      return {
        content: [
          {
            type: "text",
            text: "Checkpoint not found in this session and directory.",
          },
        ],
        details,
        structuredContent: details,
        isError: true,
      };
    }
    const { result, ...summary } = data;
    const details = {
      workflowId,
      ...summary,
      ...(action === "result" && result !== undefined ? { result } : {}),
    };
    return {
      content: [{ type: "text", text: JSON.stringify(details) }],
      details,
      structuredContent: details,
    };
  }
  // Build the real spawn function from the tool ctx. Switches backend on `isolation`.
  function makeRunAgent(
    ctx: Pick<ExtensionContext, "cwd" | "model" | "modelRegistry"> & {
      isProjectTrusted?: () => boolean;
    },
    ownedWorkflowId: string,
    supervisorOwner: SessionOwnerToken | undefined,
    workflowAsync: boolean,
    telemetryCompletionPolicy: TelemetryCompletionPolicy,
    /**
     * Resolved by the caller rather than here: agents are launched later from a
     * worker message handler, where the ambient orchestration context of the
     * originating tool call is already gone.
     */
    spawn: SpawnDepthDecision,
  ): WorkflowAgentRunner {
    return async ({
      prompt,
      agent,
      persona,
      model,
      signal,
      isolation,
      label,
      schema,
      thinkingLevel,
      onProgress,
      onCancellationSnapshot,
      processJournal,
      flowProfile,
      flowInstance,
      onFlowStart,
    }) => {
      const launchRequestedAt = Date.now();
      const tryProcess = isolation !== "in-process";
      const childScope = resolveLiveSessionScope(supervisorOwner);
      const childOwner = supervisorOwner;
      const childTelemetry = childScope?.telemetry;
      const launchResolution = createLaunchResolutionReporter(
        childTelemetry,
        {
          requested_execution: tryProcess ? "interactive" : "in-process",
          requested_mux: tryProcess ? "auto" : "none",
          invocation_source: "workflow",
          async: workflowAsync,
          depth: telemetryDepth(spawn.childDepth),
          depth_bucket: telemetryDepthBucket(spawn.childDepth),
          completion_policy: telemetryCompletionPolicy,
        },
        launchRequestedAt,
      );
      let initialFailure:
        | {
            stage: TelemetrySpawnFailureStage;
            mux?: TelemetrySpawnFailureMux;
            operation?: TelemetrySpawnFailureOperation;
          }
        | undefined;
      let finalFailure: TelemetrySpawnFailureStage | undefined;
      let finalFailureOperation: TelemetrySpawnFailureOperation | undefined;
      let fallbackAttempted = false;
      const resolveFailedLaunch = (outcome: "rejected" | "cancelled"): void => {
        launchResolution({
          outcome,
          mux: initialFailure?.mux ?? (finalFailure ? "none" : "unknown"),
          fallback_attempted: fallbackAttempted,
          ...(initialFailure
            ? {
                initial_failure_stage: initialFailure.stage,
                initial_failure_operation: initialFailure.operation,
              }
            : {}),
          ...(finalFailure
            ? {
                final_failure_stage: finalFailure,
                final_failure_operation: finalFailureOperation,
              }
            : {}),
        });
      };
      if (signal?.aborted) {
        resolveFailedLaunch("cancelled");
        throw new Error("Workflow agent cancelled before launch.");
      }
      if (supervisorOwner && !isSessionOwnerLive(supervisorOwner)) {
        resolveFailedLaunch("cancelled");
        throw new Error(
          "Workflow agent cancelled: its parent session is no longer live.",
        );
      }

      let named: ReturnType<typeof resolveAgentLaunch> | undefined;
      try {
        if (tryProcess && flowProfile) {
          if (!childScope || childScope.workflowAdmissionClosed || flowInstance)
            throw new Error(
              "Interactive Flow requires a live parent and an unpinned profile.",
            );
          named = resolveAgentLaunch(pi, ctx, { agent: flowProfile });
        } else if (agent !== undefined)
          named = resolveAgentLaunch(pi, ctx, {
            agent,
            persona,
            model,
            thinkingLevel,
          });
      } catch (error) {
        resolveFailedLaunch("rejected");
        throw error;
      }
      let lastUpdateTs = 0;
      const THROTTLE_MS = 2000;

      const maybeEmitUpdate = (msg: string, liveUsage?: WorkflowUsage) => {
        const now = Date.now();
        if (now - lastUpdateTs >= THROTTLE_MS) {
          lastUpdateTs = now;
          onProgress?.({ kind: "log", message: msg, label, liveUsage });
        }
      };

      if (tryProcess) {
        let state: InteractiveSubagentState | undefined;
        try {
          state = await launchInteractiveSubagent({
            processJournal,
            signal,
            name: (label || "wf-agent").slice(0, 40),
            task: prompt,
            persona: named?.systemPrompt ?? persona,
            model: named?.model ?? model,
            modelProvider: named?.resolvedModel?.provider,
            tools: named?.tools,
            cwd: ctx.cwd,
            contextText: null,
            background: true,
            thinkingLevel: named?.thinkingLevel ?? thinkingLevel,
            supervisorOwner,
            sessionScope: childScope,
            spawnTreeContext: childScope?.spawnTreeContext,
            workflowId: ownedWorkflowId,
            completionOwner: "workflow",
            completionPolicy: "each",
            telemetryInvocationSource: "workflow",
            telemetryAsync: workflowAsync,
            telemetryCompletionPolicy,
            spawnRequestedAt: launchRequestedAt,
            onSpawnFailure: (failure) => {
              initialFailure = failure;
            },
          });
        } catch (err) {
          initialFailure ??= {
            stage: spawnFailureStage(err) ?? "unknown",
          };
          if (
            signal?.aborted ||
            (supervisorOwner && !isSessionOwnerLive(supervisorOwner))
          ) {
            resolveFailedLaunch("cancelled");
            throw err;
          }
          if (err instanceof InteractiveLaunchCancelledError) {
            resolveFailedLaunch("cancelled");
            return {
              cancelled: true,
              isError: false,
              output: "",
              usage: zeroUsage(),
            };
          }
          if (
            flowProfile !== undefined ||
            err instanceof MultiplexerContextUnavailableError ||
            err instanceof UnconfirmedPaneAllocationError ||
            err instanceof UnconfirmedLaunchSubmissionError ||
            err instanceof InteractiveLaunchRollbackError ||
            err instanceof InteractiveLaunchPublicationError
          ) {
            resolveFailedLaunch("rejected");
            throw err;
          }
          const msg = err instanceof Error ? err.message : String(err);
          processJournal?.fallback();
          debugLog("warn", "isolation_process_fallback", { reason: msg });
          onProgress?.({
            kind: "log",
            message: `⚠ isolation:process unavailable — ${msg}. Falling back to in-process.`,
            label,
          });
        }
        if (state) {
          launchResolution({
            outcome: "started",
            execution: "interactive",
            mux: state.mux,
            fallback_attempted: false,
          });
          const result = await awaitInteractiveResult(
            state,
            signal,
            undefined,
            onCancellationSnapshot,
            childTelemetry,
          );
          state.workflowResultConsumed = true;
          return result;
        }
      }
      if (signal?.aborted) {
        resolveFailedLaunch("cancelled");
        throw new Error("Workflow agent cancelled before in-process fallback.");
      }
      fallbackAttempted = tryProcess;

      const captureSpawnFailure = (
        failureStage: TelemetrySpawnFailureStage,
        attemptStartedAt: number,
      ): void => {
        finalFailure = failureStage;
        finalFailureOperation = undefined;
        captureTelemetry(
          childTelemetry,
          {
            event: "agent_spawn_failed",
            execution: "in-process",
            mux: "none",
            invocation_source: "workflow",
            model: undefined,
            async: workflowAsync,
            depth: telemetryDepth(spawn.childDepth),
            depth_bucket: telemetryDepthBucket(spawn.childDepth),
            completion_policy: telemetryCompletionPolicy,
            failure_stage: failureStage,
            spawn_duration_ms: Date.now() - attemptStartedAt,
          },
          { allowInactive: true },
        );
      };

      const resolveLaunch = () =>
        flowProfile
          ? resolveAgentLaunch(pi, ctx, { agent: flowProfile })
          : named;
      const binding = (launch: ReturnType<typeof resolveLaunch>) =>
        JSON.stringify([
          supervisorOwner?.generation,
          realpathSync(ctx.cwd),
          flowProfile,
          launch?.systemPrompt,
          launch?.tools,
          launch?.model ?? ctx.model?.provider,
          ctx.model?.id,
          launch?.thinkingLevel,
        ]);
      if (flowInstance) {
        if (!childScope || !flowProfile || tryProcess)
          throw new Error(
            "Pinned Flow requires a live parent and an in-process profile.",
          );
        let pool = instances.get(childScope);
        if (!pool) {
          pool = new (requireFlowProvider().FlowInstances)(() =>
            SessionManager.inMemory(),
          );
          instances.set(childScope, pool);
        }
        const key = binding(resolveLaunch());
        let failed: Awaited<ReturnType<WorkflowAgentRunner>> | undefined;
        try {
          return await pool.turn(flowInstance, key, signal, async (session) => {
            if (
              resolveLiveSessionScope(supervisorOwner) !== childScope ||
              childScope.workflowAdmissionClosed
            )
              throw new Error("Flow parent closed.");
            // A pinned turn starts only once its instance queue has drained.
            onFlowStart?.();
            const result = await executeTurn(session, key);
            if (result.isError || result.cancelled) {
              failed = result;
              throw new Error("Failed Flow turn.");
            }
            return result;
          });
        } catch (error) {
          if (failed) return failed;
          if (error instanceof requireFlowProvider().MissingInstance)
            throw new WorkflowAgentRejection(missingInstanceMessage);
          throw error;
        }
      }
      return executeTurn();
      async function executeTurn(flowSession?: SessionManager, key?: string) {
        // Own the child session so its parent abort cascades to it and exact-scope
        // shutdown can drain it from the authoritative job map.
        const abort = new AbortController();
        const forwardAbort = () => abort.abort(signal?.reason);
        signal?.addEventListener("abort", forwardAbort, { once: true });
        const spawnRequestedAt = Date.now();
        let prepared: StartSubagentJobResult;
        try {
          const launch = resolveLaunch();
          if (flowSession && key !== binding(launch))
            throw new Error("Flow profile changed while queued.");
          prepared = await startSubagentJob({
            ...(flowSession ? { flowSession } : {}),
            task: prompt,
            persona: named ? named.persona : persona,
            modelOverride: launch?.resolvedModel ? undefined : model,
            ...(launch
              ? {
                  resolvedModel: launch.resolvedModel,
                  systemPrompt: launch.systemPrompt,
                  tools: launch.tools,
                }
              : {}),
            cwd: ctx.cwd,
            contextText: null,
            signal: abort.signal,
            onUpdate: (partial) => {
              const liveUsage = workflowUsageFromUsage(
                partial.details?.subagentStatus?.usage,
              );
              const status = partial.details?.subagentStatus;
              if (status?.activeTool) {
                maybeEmitUpdate(`⚙ ${status.activeTool.name}`, liveUsage);
              } else if (status?.output) {
                const preview = (status.output || "")
                  .slice(0, 60)
                  .replace(/\s+/g, " ")
                  .trim();
                if (preview) maybeEmitUpdate(`💭 ${preview}`, liveUsage);
              } else if (liveUsage) maybeEmitUpdate("↻ usage", liveUsage);
            },
            defaultModel: ctx.model,
            parentModelRegistry: ctx.modelRegistry,
            onCancellationSnapshot,
            cancellationSource: "workflow",
            thinkingLevel: launch?.thinkingLevel ?? thinkingLevel,
            // The child binds this depth into its own orchestration context, so a
            // sub-agent it spawns counts from here. Left unset, the child bound
            // depth 0 and its own children reported depth 1 — the same value as
            // their parent — so the dimension was non-monotone within one spawn
            // tree and the depth cap never saw a workflow grandchild.
            depth: spawn.childDepth,
            rootSessionId: spawn.rootSessionId,
            owner: childOwner,
            telemetry: childTelemetry
              ? {
                  session: childTelemetry,
                  invocationSource: "workflow",
                  async: workflowAsync,
                  depth: spawn.childDepth,
                  completionPolicy: telemetryCompletionPolicy,
                }
              : undefined,
            ...(isolation === "in-process" && schema !== undefined
              ? { workflowStructuredOutputSchema: schema }
              : {}),
            spawnRequestedAt,
          });
        } catch (error) {
          const failureStage = spawnFailureStage(error) ?? "unknown";
          captureSpawnFailure(failureStage, spawnRequestedAt);
          signal?.removeEventListener("abort", forwardAbort);
          resolveFailedLaunch(signal?.aborted ? "cancelled" : "rejected");
          throw error;
        }
        if (signal?.aborted) {
          signal.removeEventListener("abort", forwardAbort);
          discardWorkflowChildSpawn(abort, prepared);
          resolveFailedLaunch("cancelled");
          throw new Error(
            "Workflow agent cancelled before the child was registered.",
          );
        }
        // The parent session can shut down while startSubagentJob is awaited above.
        // session_shutdown drains the SessionScope registry, so registering now would re-insert
        // into an already-drained registry and start a model turn that no abort path
        // can reach (the PR #59 shutdown-escape hole).
        if (childOwner && !isSessionOwnerLive(childOwner)) {
          signal?.removeEventListener("abort", forwardAbort);
          captureSpawnFailure("parent_shutdown", spawnRequestedAt);
          discardWorkflowChildSpawn(abort, prepared);
          resolveFailedLaunch("cancelled");
          throw new Error(
            "Workflow agent cancelled: parent session shut down before the child was registered.",
          );
        }

        const childJob: JobState = {
          id: prepared.jobId,
          status: "running",
          liveStatus: prepared.liveStatus,
          session: prepared.session,
          startedAt: Date.now(),
          cwd: ctx.cwd,
          promise: prepared.jobPromise,
          modelLabel: prepared.modelLabel,
          thinkingLevel: prepared.thinkingLevel,
          abort,
          workflowId: ownedWorkflowId,
          completionOwner: "workflow",
          deliveryOwner: {
            pi,
            sessionScopeId: childOwner?.id,
            sessionScopeGeneration: childOwner?.generation,
          },
        };
        if (childOwner) {
          let registered: boolean;
          try {
            registered = registerInProcessJob(childJob, childOwner);
          } catch (error) {
            signal?.removeEventListener("abort", forwardAbort);
            captureSpawnFailure("registration", spawnRequestedAt);
            discardWorkflowChildSpawn(abort, prepared);
            resolveFailedLaunch("rejected");
            throw error;
          }
          if (!registered) {
            const failureStage = isSessionOwnerLive(childOwner)
              ? "registration"
              : "parent_shutdown";
            signal?.removeEventListener("abort", forwardAbort);
            captureSpawnFailure(failureStage, spawnRequestedAt);
            discardWorkflowChildSpawn(abort, prepared);
            resolveFailedLaunch(
              failureStage === "parent_shutdown" ? "cancelled" : "rejected",
            );
            throw new Error(
              `Workflow agent could not start: ${MAX_REGISTRY_SIZE} in-process sub-agent jobs are retained or running.`,
            );
          }
          // Without settlement the row would stay "running" forever: cancellable in
          // the supervisor after it finished, double-counted against its own
          // workflow in the footer, and given a false cancellation record on quit.
          attachAsyncJobSettlement(childJob.id, childJob);
        } else {
          debugLog("warn", "workflow_child_unregistered", {
            jobId: childJob.id,
            workflowId: ownedWorkflowId,
            reason: "no live session scope to own the child",
          });
        }
        const started = prepared.start?.() ?? false;
        launchResolution({
          outcome: started
            ? fallbackAttempted
              ? "recovered"
              : "started"
            : "cancelled",
          ...(started ? { execution: "in-process" as const } : {}),
          mux: started ? "none" : (initialFailure?.mux ?? "unknown"),
          fallback_attempted: fallbackAttempted,
          ...(initialFailure
            ? {
                initial_failure_stage: initialFailure.stage,
                initial_failure_operation: initialFailure.operation,
              }
            : {}),
        });
        try {
          return await prepared.jobPromise;
        } finally {
          signal?.removeEventListener("abort", forwardAbort);
          if (childOwner) removeInProcessJob(childJob.id, childOwner);
        }
      }
    };
  }

  function configureWorkflowCompletion(
    job: WorkflowJobState,
    completion: ResolvedCompletionPolicy,
    workflowOwner: SessionOwnerToken | undefined,
    reservation?: CompletionGroupReservation,
  ): void {
    job.completionPolicy = completion.policy;
    job.completionGroupId = completion.groupId;
    if (completion.policy) {
      registerCompletionMember(
        "workflow",
        job.id,
        completion.policy,
        completion.groupId,
        workflowOwner,
        reservation,
      );
    }
  }

  function workflowCompletionLabel(job: WorkflowJobState): string {
    return completionDisplayLabel(job.name, "workflow");
  }

  function notifyWorkflowCompletion(
    job: WorkflowJobState,
    durableId?: string,
  ): void {
    const errorCount = job.result?.errorCount ?? job.snapshot.errorCount;
    const cancelledCount =
      job.result?.cancelledCount ?? job.snapshot.cancelledCount ?? 0;
    const presentation = getWorkflowCompletionPresentation(
      job.status,
      errorCount,
      cancelledCount,
    );
    if (!job.completionPolicy) {
      debugLog("warn", "workflow_completion_policy_missing", {
        workflowId: job.id,
      });
      return;
    }
    publishCompletion(
      {
        schemaVersion: 1,
        completionId: `workflow:${job.id}`,
        source: "workflow",
        sourceId: job.id,
        label: workflowCompletionLabel(job),
        status:
          job.status === "cancelled"
            ? "cancelled"
            : job.status === "error" || errorCount > 0
              ? "error"
              : cancelledCount > 0
                ? "cancelled"
                : "done",
        ...(job.status === "done" && errorCount > 0
          ? { presentation: "completed-with-errors" as const }
          : {}),
        policy: job.completionPolicy,
        ...(job.completionGroupId ? { groupId: job.completionGroupId } : {}),
        references: [
          ...(durableId && job.status !== "error"
            ? [{ label: "checkpoint", value: durableId }]
            : []),
          ...(job.status === "cancelled"
            ? [{ label: "status", value: "cancelled; no result retained" }]
            : errorCount > 0 || cancelledCount > 0
              ? [{ label: "status", value: presentation.label }]
              : []),
          ...(errorCount > 0
            ? [{ label: "errors", value: String(errorCount) }]
            : []),
          ...(cancelledCount > 0
            ? [{ label: "cancellations", value: String(cancelledCount) }]
            : []),
          ...(job.status === "cancelled"
            ? []
            : [
                {
                  label: "result",
                  value: `call get_workflow_result with workflowId ${JSON.stringify(job.id)}`,
                },
              ]),
        ],
        completedAt: Date.now(),
      },
      job.parentSessionOwner,
    );
  }

  const workflowParameters = Type.Object({
    plan: Type.Optional(WorkflowPlanSchema),
    script: Type.Optional(
      Type.String({
        description:
          "The workflow script (export const meta + top-level body). Omit if using `name`.",
      }),
    ),
    name: Type.Optional(
      Type.String({
        description: "Name of a saved workflow to run (instead of `script`).",
      }),
    ),
    args: Type.Optional(
      Type.Unknown({
        description: "JSON value exposed to the script as `args`.",
      }),
    ),
    planRevision: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: Number.MAX_SAFE_INTEGER,
        description:
          "Current revision from plan status. Required with resumeEpoch after a plan edit.",
      }),
    ),
    resumeEpoch: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: Number.MAX_SAFE_INTEGER,
        description:
          "Resume only an interrupted checkpoint at this runEpoch. Requires checkpointId and the original inputs.",
      }),
    ),
    interactive: Type.Optional(
      Type.Boolean({
        description:
          "Run unpinned Flow roles in isolated interactive panes. Requires checkpointId and a multiplexer. No in-process fallback.",
      }),
    ),
    checkpointId: Type.Optional(
      Type.String({
        pattern: "^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$",
        description:
          'Opt in to manual replay. Reuse this ID with the same script and args in this Pi session to recover. Text calls need a stable id and explicit isolation: "in-process" or "process". In-process retries can repeat effects. Unconfirmed process launches are never resent.',
      }),
    ),
    budget: Type.Optional(
      Type.Number({
        minimum: 0,
        description:
          "Optional soft completed-output-token target; in-flight calls may overshoot it, especially in parallel.",
      }),
    ),
    async: Type.Optional(
      Type.Boolean({
        description:
          "Run in the background and return a workflowId immediately.",
      }),
    ),
    completionPolicy: Type.Optional(
      Type.Union([Type.Literal("each"), Type.Literal("group")], {
        description:
          'Completion coordination policy for this background workflow. Defaults to "each"; "group" waits with other workflows/jobs sharing completionGroupId until parent settlement seals the group and every member is terminal.',
      }),
    ),
    completionGroupId: Type.Optional(
      Type.String({
        maxLength: 128,
        pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]*$",
        description:
          'Required with completionPolicy="group". Safe 1–128 character identifier shared by related background work; at most 32 members per group and 512 groups per parent session.',
      }),
    ),
  });
  const workflowTool = {
    name: "workflow",
    label: "Workflow",
    description: [
      "Only use this tool when the user explicitly requests a workflow or the active CLI mode explicitly selects it.",
      "Without either, do not choose it automatically based on task suitability.",
      "For a declarative workflow, pass plan and checkpointId instead of script, name or args. Phases run in order. Use mode sequence or parallel and explicit task IDs and isolation. Results follow declaration order.",
      "Run an agent-authored JavaScript workflow that deterministically orchestrates ISOLATED",
      "sub-agents. Intermediate results live in script variables, not your context window — fan out",
      "dozens of sub-agents (review pipelines, research sweeps, migrations) without context pressure.",
      "Workflow scripts are trusted agent-authored code, not arbitrary user input;",
      "the VM sandbox limits accidental Node globals but is not a security boundary.",
      "Do not run untrusted/user-supplied JavaScript as a workflow.",
      "In-process sub-agents cannot invoke this tool; this topology is unsupported",
      "until cross-registry cancellation is implemented (GitHub issue #62).",
      "",
      "Script shape:",
      "  export const meta = { name: 'my-flow', description: '...', phases: [{ title: 'Scan' }] };",
      "  phase('Scan');",
      "  const out = await parallel([() => agent('task A'), () => agent('task B')]);",
      "  return out;",
      "",
      "Injected helpers/globals:",
      "  agent(prompt, opts?)   -> spawn one isolated sub-agent. opts: { schema?, label?, phase?,",
      "                            agent? (named profile), model?, persona?, isolation?, agentType? (compatibility no-op), thinkingLevel? (off|minimal|low|medium|high|xhigh|max) }. Without schema returns the final text;",
      "                            with schema returns a value validated against the supported JSON Schema",
      "                            subset (type, enum, required/properties, additionalProperties, items,",
      "                            minItems, maxItems), or null after retries. Returns null on error",
      "                            (filter with Boolean).",
      "                            Defaults to attachable multiplexer process isolation;",
      "                            falls back to in-process if no multiplexer is available.",
      "Model selection: By default, prefer the current/parent provider and model.",
      "Honor any provider or model explicitly requested by the user.",
      "If a requested model omits its provider, qualify it with the current/parent provider unless the user explicitly requested another provider.",
      "For example, 'anthropic/claude-sonnet-4-5'.",
      "  parallel(thunks)       -> run `() => Promise` thunks concurrently (barrier); failures -> null.",
      "  pipeline(items, ...st) -> stream each item through stages, no barrier between stages.",
      "  workflow(name, args?)  -> run a saved workflow inline (one level deep).",
      "  phase(title) / log(msg)-> progress UI only. args -> your `args`; cwd -> immutable parent working directory; budget -> soft completed-output-token target; parallel in-flight calls may overshoot.",
      "",
      "Default: run in the background and return a workflowId immediately (async). Use async: false for synchronous execution.",
      "Poll with get_workflow_status / get_workflow_result. Up to 100 jobs; cancel with cancel_workflow.",
      "Background completionPolicy defaults to each: the user gets one TUI-only notice and the parent resumes with a compact get_workflow_result reference.",
      "Use completionPolicy=group with a shared safe 1–128 character completionGroupId when related background workflows must reach one all-terminal barrier before the parent resumes (max 32 members per group, 512 groups per parent session).",
      "Constraints: Date.now()/Math.random()/argless new Date() throw; concurrency capped automatically;",
      `>${MAX_TOTAL_AGENTS} agents or >${MAX_ITEMS_PER_CALL} items per call throws. meta MUST be a pure literal.`,
    ].join("\n"),
    promptSnippet:
      "Orchestrate decomposable multi-agent work with trusted raw JavaScript workflows.",
    promptGuidelines: [
      "Use workflows only for decomposable multi-agent work; handle simple or sequential tasks directly.",
      "Omit async for the default background behavior; use async: false only when synchronous execution is required.",
      "Pass raw JavaScript with no markdown fences. Include a top-level pure-literal `export const meta = { name, description, phases? }`.",
      "Do not use TypeScript, imports, require, fs, or other Node APIs. Date.now(), Math.random(), and argless new Date() are unavailable.",
      "Available globals are agent, parallel, pipeline, workflow, phase, log, args, immutable cwd, budget, console, guarded Date, and guarded Math.",
      "Call phase(title) at real work-group transitions. Agent phase defaults to the current phase; an explicit agent phase overrides it.",
      "parallel() takes thunks such as `() => agent(...)`; pipeline() streams each item through every stage independently, with no barrier between stages.",
      "Give agent calls unique short labels, include enough task context and relevant paths, and treat failed agents or stages as null.",
      "By default, prefer the current/parent provider and model.",
      "Honor any provider or model explicitly requested by the user.",
      "If a requested model omits its provider, qualify it with the current/parent provider unless the user explicitly requested another provider.",
      "Use only the documented plain JSON Schema subset for schema outputs; in-process agents use native structured output while process agents use validated textual JSON fallback.",
      "Filter or handle null results, then use a final synthesis agent when the workflow needs one coherent answer.",
    ],
    parameters: workflowParameters,

    async execute(
      _toolCallId,
      params,
      signal,
      onUpdate,
      ctx: ExtensionContext,
    ): Promise<AgentToolResult<WorkflowDetails>> {
      const orchestrationContext = getOrchestrationContext();
      if (orchestrationContext) {
        const error =
          "Workflow tool unavailable inside an in-process sub-agent orchestration context; " +
          "this topology is unsupported until cross-registry cancellation is implemented " +
          "(GitHub issue #62).";
        return {
          content: [{ type: "text", text: `Workflow not run: ${error}` }],
          details: { status: "error", error },
          isError: true,
        };
      }
      const workflowOwner = owner();
      if (!workflowOwner || !isSessionOwnerLive(workflowOwner)) {
        const error =
          "Workflow tool registration is no longer attached to a live session.";
        return {
          content: [{ type: "text", text: `Workflow not run: ${error}` }],
          details: { status: "session_unavailable", error },
          isError: true,
        };
      }

      let completion: ResolvedCompletionPolicy;
      let plan: WorkflowPlan | undefined;
      try {
        if (
          params.interactive !== undefined &&
          typeof params.interactive !== "boolean"
        )
          throw new Error("interactive must be a boolean.");
        if (
          params.interactive &&
          (!params.checkpointId || params.plan !== undefined)
        )
          throw new Error(
            "Interactive Flow requires a checkpointed script, not a plan.",
          );
        if (params.plan !== undefined) {
          if (
            !params.checkpointId ||
            params.script !== undefined ||
            params.name !== undefined ||
            params.args !== undefined
          )
            throw new Error(
              "A plan requires checkpointId and cannot be combined with script, name or args.",
            );
          plan = validateWorkflowPlan(params.plan);
        }
        eager?.checkProposal(
          params.checkpointId,
          plan,
          params.async !== false,
          ctx,
        );
        if (
          params.planRevision !== undefined &&
          (!plan || params.resumeEpoch === undefined)
        )
          throw new Error("planRevision requires plan and resumeEpoch.");
        if (params.resumeEpoch !== undefined && !params.checkpointId)
          throw new Error("resumeEpoch requires checkpointId.");
        if (params.budget !== undefined) assertWorkflowBudget(params.budget);
        completion =
          params.async === false
            ? { policy: "each" }
            : resolveCompletionPolicy(params);
        if (
          params.async === false &&
          (params.completionPolicy !== undefined ||
            params.completionGroupId !== undefined)
        ) {
          throw new Error(
            "completionPolicy is available only for background workflows",
          );
        }
        assertCompletionGroupOpen(
          completion.policy,
          completion.groupId,
          workflowOwner,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `Workflow not run: ${message}` }],
          details: { status: "error", error: message },
          isError: true,
        };
      }
      const script: string | null = plan
        ? "workflow-plan:v1"
        : typeof params.script === "string" && params.script.trim()
          ? params.script
          : params.name
            ? loadWorkflowScript(params.name)
            : null;
      if (!script) {
        const why = params.name
          ? `no saved workflow named "${params.name}"`
          : "provide `script` or `name`";
        return {
          content: [{ type: "text", text: `Workflow not run: ${why}.` }],
          details: { status: "error", error: why },
          isError: true,
        };
      }

      // Resolved here, inside the tool call, while the caller's orchestration
      // context and session manager are both still reachable. The guard above
      // refuses a workflow started from inside an in-process sub-agent (issue
      // #62), so today the depth is always the root's own and the session id
      // always comes from the fallback; resolving both properly keeps the
      // values correct if that restriction is ever lifted.
      const spawn = resolveWorkflowSpawn(ctx);
      const checkpoint =
        params.checkpointId === undefined
          ? undefined
          : {
              runId: params.checkpointId,
              expectedEpoch: params.resumeEpoch,
              interactive: params.interactive,
              savedName: !params.script?.trim() ? params.name : undefined,
              expectedRevision: params.planRevision,
              resumeOnReload:
                sessionScope?.lineageMode !== "child" &&
                params.async !== false &&
                completion.policy === "each" &&
                reloadEnabled(),
              sessionId: ctx.sessionManager?.getSessionId?.() ?? "",
              model: ctx.model
                ? JSON.stringify([ctx.model.provider, ctx.model.id])
                : "",
            };
      if (checkpoint && (!checkpoint.sessionId || !checkpoint.model)) {
        const error = "Workflow checkpoints require a Pi session and model.";
        return {
          content: [{ type: "text", text: error }],
          details: { status: "error", error },
          isError: true,
        };
      }
      const durableId = checkpoint
        ? `checkpoint:${checkpoint.runId}`
        : undefined;
      const parent = checkpoint && flowParent(ctx, workflowOwner);
      function suspension(error: FlowSuspended) {
        const command = `/workflow-plan ${params.checkpointId} ${error.epoch} gate ${error.gateId}`;
        const text = `Workflow ${durableId} suspended at gate ${error.gateId}. Parent user review required: ${command}`;
        try {
          if (parent?.authorized()) parent.ui.notify(text, "info");
        } catch {
          /* Notification failure must not change the durable outcome. */
        }
        return { command, text };
      }
      const baseOpts = (workflowId: string) => ({
        checkpoint:
          checkpoint && params.async !== false
            ? {
                ...checkpoint,
                noticeJobId: workflowId,
                noticeGroupId: completion.groupId,
              }
            : checkpoint,
        ...(plan ? { plan } : {}),
        args: params.args,
        cwd: ctx.cwd,
        budgetTotal: params.budget ?? DEFAULT_WORKFLOW_OUTPUT_BUDGET,
        runAgent: makeRunAgent(
          ctx,
          workflowId,
          workflowOwner,
          params.async !== false,
          workflowTelemetryCompletionPolicy(params.async !== false, completion),
          spawn,
        ),
        loadWorkflow: (n: string) => loadWorkflowScript(n),
      });

      // ── Async (background) path — default ──
      if (params.async !== false) {
        let meta: WorkflowMeta;
        try {
          meta = plan ? planMeta(plan) : parseWorkflow(script).meta;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            content: [{ type: "text", text: `Workflow not started: ${msg}` }],
            details: { status: "error", error: msg },
            isError: true,
          };
        }
        let completionReservation: CompletionGroupReservation | undefined;
        try {
          completionReservation = reserveCompletionGroup(
            completion.policy,
            completion.groupId,
            workflowOwner,
          );
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          return {
            content: [{ type: "text", text: `Workflow not started: ${msg}` }],
            details: { status: "error", error: msg },
            isError: true,
          };
        }
        const jobStartedAt = Date.now();
        let job: WorkflowJobState;
        try {
          job = startWorkflowJob(
            meta.name,
            script,
            baseOpts,
            jobStartedAt,
            (job) => notifyWorkflowCompletion(job, durableId),
            workflowOwner,
            "async",
            {
              invocation: "tool",
              async: true,
              completionPolicy: workflowTelemetryCompletionPolicy(
                true,
                completion,
              ),
            },
          );
        } catch (err) {
          releaseCompletionGroup(completionReservation);
          const msg = err instanceof Error ? err.message : String(err);
          return {
            content: [{ type: "text", text: `Workflow not started: ${msg}` }],
            details: { status: "error", error: msg },
            isError: true,
          };
        }
        try {
          configureWorkflowCompletion(
            job,
            completion,
            workflowOwner,
            completionReservation,
          );
        } catch (error) {
          discardWorkflowJob(job);
          releaseCompletionGroup(completionReservation);
          const msg = error instanceof Error ? error.message : String(error);
          return {
            content: [{ type: "text", text: `Workflow not started: ${msg}` }],
            details: { status: "error", error: msg },
            isError: true,
          };
        }
        if (checkpoint?.resumeOnReload)
          trackWorkflowReload(
            job,
            checkpoint,
            ctx.cwd,
            script,
            params.args,
            params.budget,
            plan,
          );
        if (plan && checkpoint) eager?.observe(checkpoint.runId, plan, ctx);
        void job.promise.catch((error) => {
          if (
            checkpoint &&
            error instanceof FlowSuspended &&
            job.status !== "cancelled"
          )
            suspension(error);
        });
        return {
          content: [
            {
              type: "text",
              text:
                `Workflow "${meta.name}" started in background as ${job.id}. ` +
                `Completion coordination will notify the user and resume the parent with a compact result reference; use get_workflow_status / get_workflow_result only for explicit inspection. ${WORKFLOW_SESSION_SCOPE_MESSAGE}` +
                (durableId ? ` After restart, query ${durableId}.` : ""),
            },
          ],
          details: {
            status: "started",
            workflowId: job.id,
            name: meta.name,
            ...(durableId ? { durableId } : {}),
          },
        };
      }

      // ── Synchronous (block-and-stream) path ──
      let job: WorkflowJobState | undefined;
      try {
        const meta = plan ? planMeta(plan) : parseWorkflow(script).meta;
        const syncProgress = (p: WorkflowProgress) => {
          try {
            onUpdate?.({
              content: [{ type: "text", text: renderProgress(p) }],
              details: {
                status: "running",
                agentsSpawned: p.agentsSpawned,
                runningCount: p.runningCount,
                errorCount: p.errorCount,
                tokensSpent: p.tokensSpent,
                usage: p.usage,
                budgetTotal: p.budgetTotal,
              },
            });
          } catch {
            /* onUpdate is best-effort */
          }
        };
        job = startWorkflowJob(
          meta.name,
          script,
          (workflowId) => ({
            ...baseOpts(workflowId),
            signal,
            onProgress: syncProgress,
          }),
          Date.now(),
          undefined,
          workflowOwner,
          "sync",
          {
            invocation: "tool",
            async: false,
            completionPolicy: workflowTelemetryCompletionPolicy(
              false,
              completion,
            ),
          },
        );
        const run = await job.promise;
        const resultText =
          typeof run.result === "string" ? run.result : stringify(run.result);
        emitWorkflowResultReadTelemetry(
          job,
          workflowOwner,
          resultText.length > 0 ? "consumed" : "empty",
        );
        const cancelledCount =
          run.cancelledCount ?? job.snapshot.cancelledCount ?? 0;
        const presentation = getWorkflowCompletionPresentation(
          job.status,
          run.errorCount,
          cancelledCount,
        );
        const completionPrefix = presentation.icon
          ? `${presentation.icon} `
          : "";
        const completionLabel = presentation.icon
          ? presentation.label
          : presentation.label === "done"
            ? "complete"
            : presentation.label;
        const cancellationSummary =
          cancelledCount > 0
            ? `, ${cancelledCount} cancellation${cancelledCount === 1 ? "" : "s"}`
            : "";
        const usage = presentWorkflowUsage(run.usage);
        const summary =
          `${completionPrefix}Workflow "${run.meta.name}" ${completionLabel} — ` +
          `${run.agentsSpawned} agent(s), ${run.errorCount} error(s)${cancellationSummary}${
            usage
              ? `, ${formatWorkflowUsage(usage, {
                  outputBudget: job.snapshot.budgetTotal,
                })}`
              : ""
          }.`;
        return {
          content: [{ type: "text", text: `${summary}\n\n${resultText}` }],
          details: {
            status: job.status,
            presentationStatus: presentation.label,
            name: run.meta.name,
            agentsSpawned: run.agentsSpawned,
            errorCount: run.errorCount,
            cancelledCount,
            tokensSpent: run.tokensSpent,
            usage: run.usage,
            budgetTotal: job.snapshot.budgetTotal,
            phases: run.phases,
            ...(durableId ? { durableId } : {}),
          },
        };
      } catch (err) {
        if (
          checkpoint &&
          err instanceof FlowSuspended &&
          job?.status !== "cancelled"
        ) {
          const { command, text } = suspension(err);
          return {
            content: [{ type: "text", text }],
            details: {
              runEpoch: err.epoch,
              deadline: err.deadline,
              status: "interrupted",
              gateId: err.gateId,
              ...(durableId ? { durableId } : {}),
              command,
            },
          };
        }
        const msg = err instanceof Error ? err.message : String(err);
        emitWorkflowResultReadTelemetry(
          job,
          workflowOwner,
          job?.status === "cancelled" ? "cancelled" : "error",
        );
        const usage = workflowErrorUsage(err);
        const usageDetails = usage ? { usage } : {};
        const budgetTotal = params.budget ?? DEFAULT_WORKFLOW_OUTPUT_BUDGET;
        const status = job?.status ?? "error";
        const cancelledCount =
          job?.result?.cancelledCount ?? job?.snapshot.cancelledCount ?? 0;
        const cancellationSummary =
          cancelledCount > 0
            ? ` (${cancelledCount} cancellation${cancelledCount === 1 ? "" : "s"})`
            : "";
        return {
          content: [
            {
              type: "text",
              text: `Workflow ${status === "error" ? "failed" : status}: ${msg}${cancellationSummary}${
                usage
                  ? ` (${formatWorkflowUsage(usage, {
                      outputBudget: budgetTotal,
                    })})`
                  : ""
              }`,
            },
          ],
          details: {
            status,
            error: msg,
            cancelledCount,
            budgetTotal,
            ...usageDetails,
            ...(durableId ? { durableId } : {}),
          },
          isError: true,
        };
      }
    },
  } satisfies ToolDefinition<
    typeof workflowParameters,
    WorkflowDetails | WorkflowProgressDetails,
    unknown
  >;

  registerToolWithDefaultGuidance(pi, workflowTool);
  const eager = sessionScope
    ? registerWorkflowEager(
        pi,
        sessionScope,
        (input, ctx) =>
          workflowTool.execute(
            "workflow-eager",
            input,
            undefined,
            undefined,
            ctx,
          ),
        () => !!getOrchestrationContext(),
      )
    : undefined;
  if (sessionScope)
    bindWorkflowReload(sessionScope, async (inputs, ctx) => {
      const result = await workflowTool.execute(
        "workflow-reload",
        inputs,
        undefined,
        undefined,
        ctx,
      );
      return !result.isError;
    });

  // ── get_workflow_status ──
  registerToolWithDefaultGuidance(pi, {
    name: "get_workflow_status",
    label: "Workflow Status",
    description:
      "Poll a background workflow's live progress (agents, errors, canonical usage, output budget, and current phase). Usage icons: ↑ input, ↓ output, R/W cache, $ cost.",
    parameters: Type.Object({
      workflowId: Type.String({
        description:
          "Live workflow ID or checkpoint:<checkpointId> for durable status.",
      }),
    }),
    outputSchema: WorkflowStatusOutputSchema,
    async execute(
      _id,
      params,
      _signal,
      _update,
      ctx,
    ): Promise<WorkflowStatusResponse> {
      const durable = durableQuery(params.workflowId, ctx, "status");
      if (durable) return durable;
      const st = getWorkflowJobForOwner(params.workflowId, owner());
      if (!st) {
        return {
          content: [
            { type: "text", text: workflowNotFoundMessage(params.workflowId) },
          ],
          details: { status: "not_found", workflowId: params.workflowId },
          isError: true,
          structuredContent: {
            status: "not_found",
            workflowId: params.workflowId,
          },
        };
      }
      const errorCount = st.result?.errorCount ?? st.snapshot.errorCount;
      const cancelledCount =
        st.result?.cancelledCount ?? st.snapshot.cancelledCount ?? 0;
      const presentation = getWorkflowCompletionPresentation(
        st.status,
        errorCount,
        cancelledCount,
      );
      const statusPrefix = presentation.icon ? `${presentation.icon} ` : "";
      const cancellationSummary =
        cancelledCount > 0
          ? `, ${cancelledCount} cancellation${cancelledCount === 1 ? "" : "s"}`
          : "";
      const usage = presentWorkflowUsage(st.snapshot.usage);
      const liveUsage = presentWorkflowUsage(st.snapshot.liveUsage);
      return {
        content: [
          {
            type: "text",
            text:
              `${statusPrefix}Workflow "${st.name}" [${presentation.label}] — ${st.snapshot.agentsSpawned} agent(s)` +
              (st.snapshot.runningCount && st.snapshot.runningCount > 0
                ? `, ${st.snapshot.runningCount} running`
                : "") +
              `, ${errorCount} error(s)${cancellationSummary}` +
              (usage
                ? `, ${formatWorkflowUsage(usage, { outputBudget: st.snapshot.budgetTotal })}`
                : "") +
              (liveUsage ? `, live ${formatWorkflowUsage(liveUsage)}` : "") +
              (st.snapshot.currentPhase
                ? `, phase: ${st.snapshot.currentPhase}`
                : "") +
              (st.error ? `\nerror: ${st.error}` : ""),
          },
        ],
        details: {
          status: st.status,
          presentationStatus: presentation.label,
          workflowId: st.id,
          name: st.name,
          elapsedMs: Date.now() - st.startedAt,
          ...st.snapshot,
          cancelledCount,
        },
        structuredContent: {
          status: st.status,
          workflowId: st.id,
          name: st.name,
          presentationStatus: presentation.label,
          elapsedMs: Date.now() - st.startedAt,
          agentsSpawned: st.snapshot.agentsSpawned,
          ...(st.snapshot.runningCount === undefined
            ? {}
            : { runningCount: st.snapshot.runningCount }),
          errorCount,
          cancelledCount,
          ...(usage === undefined ? {} : { usage }),
          ...(liveUsage === undefined ? {} : { liveUsage }),
          ...(st.snapshot.budgetTotal == null
            ? {}
            : { budgetTotal: st.snapshot.budgetTotal }),
          ...(st.snapshot.currentPhase === undefined
            ? {}
            : { currentPhase: st.snapshot.currentPhase }),
          ...(st.error === undefined ? {} : { error: st.error }),
        },
      };
    },
  });

  // ── get_workflow_result ──
  registerToolWithDefaultGuidance(pi, {
    name: "get_workflow_result",
    label: "Workflow Result",
    description:
      "Block until a background workflow finishes and return its final result. Successful terminal collection consumes the matching pending coordinated delivery so it is not sent again automatically.",
    parameters: Type.Object({
      workflowId: Type.String({
        description:
          "Live workflow ID or checkpoint:<checkpointId> for durable result.",
      }),
    }),
    outputSchema: WorkflowResultOutputSchema,
    async execute(
      _id,
      params,
      signal,
      _update,
      ctx,
    ): Promise<WorkflowResultResponse> {
      const durable = durableQuery(params.workflowId, ctx, "result");
      if (durable) return durable;
      const workflowOwner = owner();
      const st = getWorkflowJobForOwner(params.workflowId, workflowOwner);
      if (!st) {
        emitWorkflowResultReadTelemetry(
          undefined,
          workflowOwner,
          "unavailable",
        );
        return {
          content: [
            { type: "text", text: workflowNotFoundMessage(params.workflowId) },
          ],
          details: { status: "not_found", workflowId: params.workflowId },
          isError: true,
          structuredContent: {
            status: "not_found",
            workflowId: params.workflowId,
          },
        };
      }

      // If signal is already aborted, return immediately
      if (signal?.aborted) {
        emitWorkflowResultReadTelemetry(st, workflowOwner, "wait_cancelled");
        return {
          content: [
            {
              type: "text",
              text: `Wait for workflow ${st.id} cancelled.`,
            },
          ],
          details: { status: "wait_cancelled", workflowId: st.id },
          isError: true,
          structuredContent: {
            status: "wait_cancelled",
            workflowId: st.id,
          },
        };
      }

      // Race st.promise against the abort signal
      let run: WorkflowRunResult;
      try {
        const waitResult = await abortableWait(st.promise, signal);
        if (waitResult.aborted) {
          emitWorkflowResultReadTelemetry(st, workflowOwner, "wait_cancelled");
          return {
            content: [
              {
                type: "text",
                text: `Wait for workflow ${st.id} cancelled.`,
              },
            ],
            details: { status: "wait_cancelled", workflowId: st.id },
            isError: true,
            structuredContent: {
              status: "wait_cancelled",
              workflowId: st.id,
            },
          };
        }
        run = waitResult.value!;
      } catch (err) {
        // Non-abort errors preserve the original structured handling
        const msg = err instanceof Error ? err.message : String(err);
        const usage = presentWorkflowUsage(st.snapshot?.usage);
        const outputBudget = st.snapshot?.budgetTotal;
        const usageDetails = usage ? { usage } : {};
        const errorCount =
          st.result?.errorCount ?? st.snapshot?.errorCount ?? 0;
        const cancelledCount =
          st.result?.cancelledCount ?? st.snapshot?.cancelledCount ?? 0;
        const cancellationSummary =
          cancelledCount > 0
            ? ` (${cancelledCount} cancellation${cancelledCount === 1 ? "" : "s"})`
            : "";
        consumeCompletionSource(
          pi,
          { source: "workflow", sourceId: st.id },
          workflowOwner,
        );
        emitWorkflowResultReadTelemetry(
          st,
          workflowOwner,
          st.status === "cancelled" ? "cancelled" : "error",
        );
        st.resultRetrieved = true;
        return {
          content: [
            {
              type: "text",
              text: `Workflow ${st.id} ${st.status}: ${msg}${cancellationSummary}${
                usage
                  ? ` (${formatWorkflowUsage(usage, {
                      outputBudget,
                    })})`
                  : ""
              }`,
            },
          ],
          details: {
            status: st.status,
            workflowId: st.id,
            error: msg,
            errorCount,
            cancelledCount,
            ...(outputBudget == null ? {} : { budgetTotal: outputBudget }),
            ...usageDetails,
          },
          isError: true,
          structuredContent: {
            status: st.status,
            workflowId: st.id,
            error: msg,
            errorCount,
            cancelledCount,
            ...(outputBudget == null ? {} : { budgetTotal: outputBudget }),
            ...(usage === undefined ? {} : { usage }),
          },
        };
      }
      const serializedResult =
        typeof run.result === "string" ? run.result : stringify(run.result);
      const resultText =
        typeof serializedResult === "string" ? serializedResult : "";
      const errorCount = run.errorCount;
      const cancelledCount =
        run.cancelledCount ?? st.snapshot.cancelledCount ?? 0;
      const presentation = getWorkflowCompletionPresentation(
        st.status,
        errorCount,
        cancelledCount,
      );
      const usage = presentWorkflowUsage(run.usage);
      const cancellationSummary =
        cancelledCount > 0
          ? `, ${cancelledCount} cancellation${cancelledCount === 1 ? "" : "s"}`
          : "";
      consumeCompletionSource(
        pi,
        { source: "workflow", sourceId: st.id },
        workflowOwner,
      );
      const firstResultRead = !st.resultRetrieved;
      st.resultRetrieved = true;
      const readOutcome: TelemetryResultReadOutcome =
        st.status === "cancelled"
          ? "cancelled"
          : firstResultRead
            ? resultText.length > 0
              ? "consumed"
              : "empty"
            : "already_consumed";
      emitWorkflowResultReadTelemetry(st, workflowOwner, readOutcome);
      return {
        content: [
          {
            type: "text",
            text: (() => {
              const prefix = presentation.icon ? `${presentation.icon} ` : "";
              const label = presentation.icon
                ? presentation.label
                : presentation.label === "done"
                  ? "complete"
                  : presentation.label;
              return (
                `${prefix}Workflow "${run.meta.name}" ${label} — ` +
                `${run.agentsSpawned} agent(s), ${errorCount} error(s)${cancellationSummary}${
                  usage
                    ? `, ${formatWorkflowUsage(usage, {
                        outputBudget: st.snapshot.budgetTotal,
                      })}`
                    : ""
                }.\n\n${resultText}`
              );
            })(),
          },
        ],
        details: {
          status: st.status,
          presentationStatus: presentation.label,
          workflowId: st.id,
          name: run.meta.name,
          agentsSpawned: run.agentsSpawned,
          errorCount,
          cancelledCount,
          tokensSpent: run.tokensSpent,
          usage: run.usage,
          budgetTotal: st.snapshot.budgetTotal,
          phases: run.phases,
        },
        structuredContent: {
          status: st.status,
          workflowId: st.id,
          name: run.meta.name,
          presentationStatus: presentation.label,
          result: resultText,
          agentsSpawned: run.agentsSpawned,
          errorCount,
          cancelledCount,
          ...(run.usage === undefined ? {} : { usage: run.usage }),
          ...(st.snapshot.budgetTotal == null
            ? {}
            : { budgetTotal: st.snapshot.budgetTotal }),
        },
      };
    },
  });

  // The model can request a change, never consume or decide an approval.
  registerToolWithDefaultGuidance(pi, {
    name: "request_workflow_approval",
    label: "Request Workflow Approval",
    description:
      "Propose a task change or higher total output token budget for an interrupted plan. Use checkpointId, runEpoch and planRevision from status. Only the parent user can decide. This does not resume the plan.",
    parameters: Type.Object(
      {
        checkpointId: Type.String(),
        runEpoch: Type.Integer({ minimum: 1 }),
        planRevision: Type.Integer({ minimum: 1 }),
        proposal: ApprovalProposal,
      },
      { additionalProperties: false },
    ),
    async execute(
      _id,
      params,
      _signal,
      _update,
      ctx,
    ): Promise<AgentToolResult<WorkflowApprovalDetails>> {
      try {
        const current = owner();
        if (
          !current ||
          !sessionScope ||
          sessionScope.lineageMode === "child" ||
          getOrchestrationContext() ||
          !Value.Check(ApprovalProposal, params.proposal)
        )
          throw new Error("Invalid approval request or parent session.");
        const sessionId = ctx.sessionManager.getSessionId();
        const cwd = realpathSync(ctx.cwd);
        const authorized = () =>
          isSessionOwnerLive(current) &&
          !sessionScope.workflowAdmissionClosed &&
          sessionId === sessionScope.sessionManager?.getSessionId?.() &&
          sessionId === ctx.sessionManager.getSessionId() &&
          sessionScope.cwd !== undefined &&
          realpathSync(sessionScope.cwd) === cwd &&
          realpathSync(ctx.cwd) === cwd;
        const request = approvalJournal(
          { sessionId, runId: params.checkpointId },
          cwd,
          current,
          authorized,
        ).request(
          params.runEpoch,
          params.planRevision,
          params.proposal,
          "tool",
        );
        const command = `/workflow-plan ${params.checkpointId} ${request.runEpoch} ${request.baseRevision} review ${request.requestId}`;
        return {
          content: [
            {
              type: "text" as const,
              text: "Pending human approval. Review in Pi: " + command,
            },
          ],
          details: {
            status: "pending",
            requestId: request.requestId,
            version: request.version,
          },
        };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Approval request failed.";
        return {
          content: [{ type: "text" as const, text: message }],
          details: { status: "error", error: message },
          isError: true,
        };
      }
    },
  });
  // ── cancel_workflow ──
  registerToolWithDefaultGuidance(pi, {
    name: "cancel_workflow",
    label: "Cancel Workflow",
    description:
      "Abort a running background workflow (stops scheduling new agents; in-flight agents are signalled).",
    parameters: Type.Object({
      runEpoch: Type.Optional(
        Type.Integer({
          minimum: 1,
          description:
            "Required for interrupted checkpoints. Read from get_workflow_status.",
        }),
      ),
      workflowId: Type.String({
        description:
          "Live workflow ID or checkpoint:<checkpointId> for durable cancel.",
      }),
    }),
    async execute(
      _id,
      params,
      _signal,
      _update,
      ctx,
    ): Promise<AgentToolResult<WorkflowCancelDetails>> {
      const durable = durableQuery(
        params.workflowId,
        ctx,
        "cancel",
        params.runEpoch,
      );
      if (durable) return durable;
      const st = getWorkflowJobForOwner(params.workflowId, owner());
      if (!st) {
        return {
          content: [
            { type: "text", text: workflowNotFoundMessage(params.workflowId) },
          ],
          details: { status: "not_found", workflowId: params.workflowId },
          isError: true,
        };
      }
      if (st.status === "cancelled") {
        if (cancellationSnapshotsEnabled()) {
          await waitForCancellationReceipts(st);
          normalizeCancelledWorkflowState(st);
        }
        return {
          content: [
            { type: "text", text: `Workflow ${st.id} is already cancelled.` },
          ],
          details: {
            status: "cancelled",
            workflowId: st.id,
            cancelled: true,
            snapshots: [...(st.cancellationSnapshots ?? [])],
          },
        };
      }
      if (st.status !== "running") {
        return {
          content: [
            {
              type: "text",
              text: `Workflow ${st.id} is already ${st.status}; nothing was cancelled.`,
            },
          ],
          details: {
            status: st.status,
            workflowId: st.id,
            cancelled: false,
          },
        };
      }
      cancelWorkflowJob(st, "explicit_cancel");
      if (cancellationSnapshotsEnabled()) {
        await waitForCancellationReceipts(st);
        normalizeCancelledWorkflowState(st);
      }
      return {
        content: [{ type: "text", text: `Workflow ${st.id} cancelled.` }],
        details: {
          status: "cancelled",
          workflowId: st.id,
          cancelled: true,
          snapshots: [...(st.cancellationSnapshots ?? [])],
        },
      };
    },
  });

  // ── save_workflow ──
  registerToolWithDefaultGuidance(pi, {
    name: "save_workflow",
    label: "Save Workflow",
    description:
      "Persist a workflow script under a name so it can be run later by `name` or composed via workflow(name).",
    parameters: Type.Object({
      name: Type.String({
        description: "Slug name (lowercase letters, digits, hyphens; max 64).",
      }),
      script: Type.String({
        description: "The workflow script to save (validated before writing).",
      }),
    }),
    async execute(_id, params): Promise<AgentToolResult<WorkflowSaveDetails>> {
      try {
        const file = saveWorkflowScript(params.name, params.script);
        return {
          content: [
            {
              type: "text",
              text: `Saved workflow "${params.name}" to ${file}.`,
            },
          ],
          details: { status: "saved", name: params.name, file },
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `Could not save workflow: ${msg}` }],
          details: { status: "error", error: msg },
          isError: true,
        };
      }
    },
  });

  // ── list_workflows ──
  registerToolWithDefaultGuidance(pi, {
    name: "list_workflows",
    label: "List Workflows",
    description: "List saved workflows (name + description).",
    parameters: Type.Object({}),
    outputSchema: WorkflowListOutputSchema,
    async execute(): Promise<WorkflowListResponse> {
      const items = listSavedWorkflows();
      const text = items.length
        ? items.map((w) => `- ${w.name}: ${w.description}`).join("\n")
        : "(no saved workflows)";
      return {
        content: [{ type: "text", text }],
        details: { status: "ok", workflows: items },
        structuredContent: {
          status: "ok",
          workflows: items.map(({ name, description }) => ({
            name,
            description,
          })),
        },
      };
    },
  });

  // ── delete_workflow ──
  registerToolWithDefaultGuidance(pi, {
    name: "delete_workflow",
    label: "Delete Workflow",
    description: "Delete a saved workflow by name.",
    parameters: Type.Object({
      name: Type.String({
        description: "Name of the saved workflow to delete.",
      }),
    }),
    async execute(
      _id,
      params,
    ): Promise<AgentToolResult<WorkflowDeleteDetails>> {
      try {
        const existed = deleteWorkflowScript(params.name);
        return {
          content: [
            {
              type: "text",
              text: existed
                ? `Deleted workflow "${params.name}".`
                : `No saved workflow named "${params.name}".`,
            },
          ],
          details: {
            status: existed ? "deleted" : "not_found",
            name: params.name,
          },
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: [
            { type: "text", text: `Could not delete workflow: ${msg}` },
          ],
          details: { status: "error", error: msg },
          isError: true,
        };
      }
    },
  });

  // ── Workflow user commands (guarded) ──
  if (typeof pi.registerCommand === "function") {
    const sendCommandMessage = (text: string) => {
      const sendMessage = pi.sendMessage;
      if (typeof sendMessage === "function") {
        sendMessage.call(
          pi,
          {
            customType: "workflow-command",
            content: text,
            display: true,
          },
          { deliverAs: "followUp" },
        );
        return;
      }
      pi.sendUserMessage(text, { deliverAs: "followUp" });
    };

    const sendWorkflowCreationPrompt = async (
      ctx: ExtensionCommandContext,
      task: string,
    ) => {
      const prompt = buildWorkflowCreationPrompt(task);
      const sendUserMessage = (
        ctx as ExtensionCommandContext &
          Partial<Pick<ExtensionAPI, "sendUserMessage">>
      ).sendUserMessage;
      if (typeof sendUserMessage === "function") {
        await sendUserMessage.call(ctx, prompt, { deliverAs: "followUp" });
        return;
      }
      pi.sendUserMessage(prompt, { deliverAs: "followUp" });
    };

    const startSavedWorkflowFromCommand = (
      name: string,
      argsValue: unknown,
      ctx: ExtensionCommandContext,
    ) => {
      const script = loadWorkflowScript(name);
      if (!script) throw new Error(`No saved workflow named "${name}".`);
      const meta = parseWorkflow(script).meta;
      const workflowOwner = owner();
      if (!workflowOwner || !isSessionOwnerLive(workflowOwner)) {
        throw new Error(
          "Workflow command registration is no longer attached to a live session.",
        );
      }
      // One completion decision drives both the coordination that is installed
      // and the dimension that is reported, so the two cannot drift apart.
      const commandCompletion: ResolvedCompletionPolicy = { policy: "each" };
      // A slash command runs at the prompt, so this is the root's own depth,
      // and the root's own session id is the only attribution available.
      const spawn = resolveWorkflowSpawn(ctx);
      const job = startWorkflowJob(
        meta.name,
        script,
        (workflowId) => ({
          args: argsValue,
          cwd: ctx.cwd,
          budgetTotal: DEFAULT_WORKFLOW_OUTPUT_BUDGET,
          runAgent: makeRunAgent(
            ctx,
            workflowId,
            workflowOwner,
            true,
            workflowTelemetryCompletionPolicy(true, commandCompletion),
            spawn,
          ),
          loadWorkflow: (n: string) => loadWorkflowScript(n),
        }),
        Date.now(),
        notifyWorkflowCompletion,
        workflowOwner,
        "async",
        {
          invocation: "saved_command",
          async: true,
          completionPolicy: workflowTelemetryCompletionPolicy(
            true,
            commandCompletion,
          ),
        },
      );
      configureWorkflowCompletion(job, commandCompletion, workflowOwner);
      return { job, meta };
    };

    const selectSavedWorkflow = async (
      ui: ExtensionCommandContext["ui"],
      choices: WorkflowPickerChoice[],
    ): Promise<WorkflowPickerAction | undefined> => {
      if (typeof ui.custom === "function") {
        return showWorkflowPicker(ui, choices);
      }
      const deleteLabel = "🗑  Delete a workflow…";
      const labels = choices.map(
        (choice) =>
          `${choice.name} — ${choice.description || "(no description)"}`,
      );
      const selected = await ui.select("Select workflow:", [
        ...labels,
        "──────────────",
        deleteLabel,
      ]);
      if (!selected) return undefined;
      if (selected === deleteLabel) {
        const toDelete = await ui.select("Select workflow to delete:", labels);
        if (!toDelete) return undefined;
        const choice = choices.find(
          (candidate) =>
            `${candidate.name} — ${candidate.description || "(no description)"}` ===
            toDelete,
        );
        return choice ? { kind: "delete", name: choice.name } : undefined;
      }
      const choice = choices.find(
        (candidate) =>
          `${candidate.name} — ${candidate.description || "(no description)"}` ===
          selected,
      );
      return choice ? { kind: "run", name: choice.name } : undefined;
    };

    const runSavedWorkflowCommand = async (
      rawArgs: string,
      ctx: ExtensionCommandContext,
    ) => {
      const items = listSavedWorkflows();
      const parsed = parseWorkflowCommandArgs(rawArgs);

      const choices = items.map((w) => ({
        name: w.name,
        description: w.description || "(no description)",
      }));

      if (items.length === 0) {
        const text =
          "No saved workflows. Use `/workflow <task>` to create one.";
        ctx.ui.notify(text);
        sendCommandMessage(text);
        return;
      }

      // If name was provided inline, try run it directly
      const inlineName = parsed.name;
      if (inlineName) {
        await runNamedWorkflow(inlineName, parsed, ctx);
        return;
      }

      const action = await selectSavedWorkflow(ctx.ui, choices);
      if (!action || action.kind === "cancel") return;
      if (action.kind === "delete") {
        deleteWorkflowScript(action.name);
        const text = `Deleted workflow "${action.name}".`;
        ctx.ui.notify(text);
        sendCommandMessage(text);
        return;
      }

      await runNamedWorkflow(action.name, parsed, ctx);
    };

    async function runNamedWorkflow(
      name: string,
      parsed: { name: string | null; argsJson: string | null },
      ctx: ExtensionCommandContext,
    ) {
      const items = listSavedWorkflows();
      const known = items.some((w) => w.name === name);
      if (!known) {
        const text = `No saved workflow named "${name}".`;
        ctx.ui.notify(text);
        sendCommandMessage(text);
        return;
      }
      try {
        const argsValue = parsed.argsJson
          ? parseArgsJson(parsed.argsJson)
          : await promptForWorkflowArgs(ctx);
        if (argsValue === CANCELLED_ARGS_PROMPT) return;
        const { job, meta } = startSavedWorkflowFromCommand(
          name,
          argsValue,
          ctx,
        );
        const text =
          `Workflow "${meta.name}" started in background as ${job.id}. ` +
          `${WORKFLOW_SESSION_SCOPE_MESSAGE} Use /workflow-status to inspect running jobs.`;
        ctx.ui.notify(`Started workflow ${meta.name}.`);
        sendCommandMessage(text);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const text = `Workflow not started: ${msg}`;
        ctx.ui.notify(text);
        sendCommandMessage(text);
      }
    }

    registerCommandWithTelemetry(pi, "workflow-plan", {
      description:
        "Start with create <task>, resume <checkpointId> <epoch> [JSON args], decide a waiting gate with <checkpointId> <epoch> gate <64hex>, summarize Flow metrics with metrics <checkpointId>..., or edit an interrupted plan: <checkpointId> <runEpoch> <revision> block|unblock|skip <taskId>, append <phase JSON>, budget <total> or review <requestId>.",
      handler: async (raw: string, ctx: ExtensionCommandContext) => {
        const current = owner();
        if (
          !current ||
          !isSessionOwnerLive(current) ||
          !sessionScope ||
          sessionScope.lineageMode === "child" ||
          !ctx.hasUI ||
          getOrchestrationContext()
        )
          return;
        try {
          const metrics = /^metrics(?:\s+([\s\S]+))?$/.exec(raw.trim());
          const gateMatch =
            /^([a-zA-Z0-9][a-zA-Z0-9._:-]{0,127})\s+([1-9]\d*)\s+gate\s+([a-f0-9]{64})$/.exec(
              raw.trim(),
            );
          const match =
            /^([a-zA-Z0-9][a-zA-Z0-9._:-]{0,127})\s+([1-9]\d*)\s+([1-9]\d*)\s+(block|unblock|skip|append|budget|review)\s+([\s\S]+)$/.exec(
              raw.trim(),
            );
          if (gateMatch || (metrics && !match)) {
            const parent = flowParent(ctx, current);
            if (!parent) return;
            const { sessionId, cwd, authorized, ui } = parent;
            try {
              if (metrics && !gateMatch) {
                const ids = (metrics[1] ?? "").split(/\s+/).filter(Boolean);
                if (
                  ids.length < 1 ||
                  ids.length > 32 ||
                  ids.some(
                    (id) => !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(id),
                  )
                )
                  throw new Error(
                    "Use /workflow-plan metrics <checkpointId> ... with 1 to 32 checkpoint IDs.",
                  );

                const rows: FlowMetricRow[] = [];
                for (const id of ids) {
                  const data = inspectCheckpoint({ sessionId, runId: id }, cwd);
                  if (!data)
                    throw new Error(
                      "Checkpoint " +
                        id +
                        " not found in this session and directory.",
                    );
                  if (!data.flow)
                    throw new Error("Checkpoint " + id + " has no Flow state.");
                  rows.push({ id, flow: data.flow });
                }
                if (authorized())
                  ui.notify(
                    JSON.stringify(
                      requireFlowProvider().summarizeFlows(rows),
                      null,
                      2,
                    ),
                  );
                return;
              }
              if (gateMatch) {
                const [, runId, epochText, gateId] = gateMatch;
                const epoch = Number(epochText);
                if (!Number.isSafeInteger(epoch) || epoch < 1)
                  throw new Error("Invalid checkpoint epoch.");

                const location = { sessionId, runId };
                const saved = inspectCheckpoint(location, cwd);
                if (
                  saved?.status !== "interrupted" ||
                  saved.runEpoch !== epoch ||
                  saved.flow?.state !== "waiting" ||
                  saved.flow.gate?.id !== gateId
                )
                  throw new Error(
                    "Read current status before deciding a waiting Flow gate.",
                  );
                const journal = approvalJournal(
                  location,
                  cwd,
                  current,
                  authorized,
                );
                const gate = journal.reviewGate(epoch, gateId);
                const stillWaiting = () => {
                  if (!authorized()) return false;
                  if (Date.now() >= gate.deadline)
                    throw new Error("Gate expired.");
                  return true;
                };
                if (!stillWaiting()) return;
                const reviewed = await reviewFlowProposal(
                  ui,
                  gate.proposal,
                  authorized,
                );
                if (reviewed !== true || !stillWaiting()) return;
                const answers: number[] = [];
                for (const question of gate.policy.questions) {
                  const labels = question.options.map(
                    (option, index) =>
                      `${index + 1}. ${terminalSafeGateText(option)}`,
                  );
                  const selected = await ui.select(
                    `Checkpoint ${runId}, ${gate.owner}, revision ${gate.revision}. Question: ${terminalSafeGateText(question.question)}`,
                    labels,
                  );
                  if (!stillWaiting()) return;
                  if (selected == null) return;
                  const answer = labels.indexOf(selected);
                  if (answer < 0) return;
                  answers.push(answer);
                }
                const actionLabels: GateDecision["action"][] = [
                  "approve",
                  "reject",
                  "changes",
                ];
                if (gate.policy.transfer) actionLabels.push("transfer");
                const selectedAction = await ui.select(
                  "Select gate action for " +
                    runId +
                    " (" +
                    gate.revision +
                    "):",
                  actionLabels,
                );
                if (!stillWaiting()) return;
                if (selectedAction == null) return;
                const action = actionLabels.find(
                  (candidate) => candidate === selectedAction,
                );
                if (!action) return;
                const decision: GateDecision = { action, answers };
                const summary = [
                  "Checkpoint: " + runId + " (epoch " + epoch + ")",
                  "Deadline: " + new Date(gate.deadline).toISOString(),
                  "Action: " + action,
                  "Owner: " + terminalSafeGateText(gate.owner),
                  "Revision: " + terminalSafeGateText(gate.revision),
                  ...gate.policy.questions.map(
                    (question, index) =>
                      `${terminalSafeGateText(question.question)}: ${terminalSafeGateText(question.options[answers[index]!]!)}`,
                  ),
                ];
                if (action === "transfer" && gate.policy.transfer) {
                  summary.push(
                    "Transfer recipient: " +
                      terminalSafeGateText(gate.policy.transfer.role) +
                      "/" +
                      terminalSafeGateText(gate.policy.transfer.profile),
                  );
                  summary.push(
                    "Transfer reason: " +
                      terminalSafeGateText(gate.policy.transfer.reason),
                  );
                }
                summary.push(
                  "This does not resume the workflow. Resume separately with the existing /workflow-plan resume command.",
                );
                const confirmed = await ui.confirm(
                  "Decide Flow gate " + gateId + "?",
                  summary.join("\n"),
                );
                if (confirmed !== true || !stillWaiting()) return;
                journal.decideGate(epoch, gateId, decision);
                if (!authorized()) return;
                ui.notify(
                  "Gate decision recorded. Resume separately with /workflow-plan resume " +
                    runId +
                    " " +
                    epoch +
                    " [JSON args].",
                );
                return;
              }
            } catch (error) {
              if (authorized())
                ui.notify(
                  gateMatch && error instanceof Error
                    ? error.message
                    : "Use /workflow-plan metrics with 1 to 32 valid Flow checkpoint IDs in this session and directory.",
                  "error",
                );
            }
            return;
          }
          const create = /^create(?:\s+([\s\S]*))?$/.exec(raw.trim());
          if (create && eager) {
            await eager.start(create[1] ?? "", ctx);
            return;
          }
          const resume =
            /^resume\s+([a-zA-Z0-9][a-zA-Z0-9._:-]{0,127})\s+([1-9]\d*)(?:\s+([\s\S]+))?$/.exec(
              raw.trim(),
            );
          if (resume) {
            const [, runId, epochText, json] = resume;
            const epoch = Number(epochText);
            const sessionId = ctx.sessionManager.getSessionId();
            const cwd = realpathSync(ctx.cwd);
            const model = ctx.model
              ? JSON.stringify([ctx.model.provider, ctx.model.id])
              : "";
            const authorized = () =>
              isSessionOwnerLive(current) &&
              !sessionScope.workflowAdmissionClosed &&
              sessionScope.lineageMode !== "child" &&
              !getOrchestrationContext() &&
              !!model &&
              !!ctx.model &&
              JSON.stringify([ctx.model.provider, ctx.model.id]) === model &&
              sessionId === ctx.sessionManager.getSessionId() &&
              sessionId === sessionScope.sessionManager?.getSessionId?.() &&
              cwd === realpathSync(ctx.cwd) &&
              !!sessionScope.cwd &&
              cwd === realpathSync(sessionScope.cwd) &&
              pi.getActiveTools?.().includes("workflow");
            if (!authorized())
              throw new Error(
                "An active parent session, model and workflow tool are required.",
              );
            const args = json === undefined ? undefined : parseJsonValue(json);
            const snapshot = readRootSnapshot(
              { runId, sessionId, model },
              cwd,
              epoch,
              args,
            );
            const ok = await ctx.ui.confirm(
              "Resume checkpoint " + runId + "?",
              "Run the stored " +
                (snapshot.name
                  ? "workflow " + snapshot.name
                  : "inline script") +
                " from epoch " +
                epoch +
                " in " +
                cwd +
                "?\nBudget: " +
                snapshot.budget +
                " output tokens. Interrupted calls may repeat external actions. Only continue if you trust the local checkpoint.",
            );
            if (!ok || !authorized()) return;
            const result = await workflowTool.execute(
              "workflow-root-resume",
              {
                checkpointId: runId,
                resumeEpoch: epoch,
                script: snapshot.script,
                ...(snapshot.interactive ? { interactive: true } : {}),
                args,
                budget: snapshot.budget,
                async: true,
              },
              undefined,
              undefined,
              ctx,
            );
            if (authorized())
              ctx.ui.notify(
                result.content
                  .filter((item) => item.type === "text")
                  .map((item) => item.text)
                  .join("\n"),
                result.isError ? "error" : "info",
              );
            return;
          }
          if (!match)
            throw new Error(
              "Use /workflow-plan <checkpointId> <runEpoch> <revision> block|unblock|skip <taskId>, append <phase JSON>, budget <total>, review <requestId>, <checkpointId> <epoch> gate <64hex> or metrics <checkpointId>....",
            );
          const [, runId, epochText, revisionText, action, target] = match;
          const epoch = Number(epochText),
            revision = Number(revisionText);
          const sessionId = ctx.sessionManager.getSessionId();
          const cwd = realpathSync(ctx.cwd);
          const authorized = () =>
            isSessionOwnerLive(current) &&
            !sessionScope.workflowAdmissionClosed &&
            sessionId === ctx.sessionManager.getSessionId() &&
            sessionId === sessionScope.sessionManager?.getSessionId?.() &&
            cwd === realpathSync(ctx.cwd) &&
            sessionScope.cwd !== undefined &&
            cwd === realpathSync(sessionScope.cwd);
          if (!authorized()) throw new Error("The plan owner changed.");
          const location = { sessionId, runId };
          const saved = inspectCheckpoint(location, cwd);
          if (
            saved?.status !== "interrupted" ||
            saved.runEpoch !== epoch ||
            saved.plan?.revision !== revision
          )
            throw new Error(
              "Read current status before editing an interrupted plan.",
            );
          const journal = approvalJournal(location, cwd, current, authorized);
          const change =
            action === "append"
              ? { action, phase: parseJsonValue(target) }
              : action === "budget"
                ? { action, budget: Number(target) }
                : { action, taskId: target };
          const request =
            action === "review"
              ? journal.review(epoch, revision, target)
              : Value.Check(PlanChangeSchema, change) ||
                  Value.Check(ApprovalProposal, change)
                ? journal.request(epoch, revision, change)
                : undefined;
          if (!request) throw new Error("Invalid plan change.");
          if (action === "review" && request.change.action === "append")
            throw new Error(
              "Submit the complete phase again to review an append.",
            );
          const display = action === "review" ? request.change : change;
          const approved = await ctx.ui.confirm(
            "Change workflow plan " + runId + "?",
            "Epoch " +
              epoch +
              ", revision " +
              revision +
              ", request " +
              request.requestId +
              "\nCurrent output budget: " +
              (saved.budgetTotal ?? "unknown") +
              "\n" +
              JSON.stringify(display),
          );
          if (!authorized()) return;
          const updated = journal.decide(request, approved === true);
          ctx.ui.notify(
            approved
              ? "Plan " + runId + " updated to revision " + updated + "."
              : "Request denied. The plan did not change.",
            "info",
          );
        } catch (error) {
          if (isSessionOwnerLive(current))
            ctx.ui.notify(
              error instanceof Error ? error.message : "Plan edit failed.",
              "error",
            );
        }
      },
    });
    registerCommandWithTelemetry(pi, "workflow", {
      description:
        "Create a reusable workflow from a task, save it, and run it immediately.",
      handler: async (args: string, ctx: ExtensionCommandContext) => {
        const inlineTask = args.trim();
        const editor = (
          ctx.ui as typeof ctx.ui & {
            editor?: typeof ctx.ui.input;
          }
        ).editor;
        const input = ctx.ui.input;
        const promptedTask =
          !inlineTask && typeof editor === "function"
            ? await editor.call(ctx.ui, "Workflow task:", "")
            : !inlineTask && typeof input === "function"
              ? await input.call(ctx.ui, "Workflow task:", "")
              : "";
        const task =
          inlineTask || (promptedTask == null ? "" : String(promptedTask));
        if (!task.trim()) {
          ctx.ui.notify("Workflow task is required.");
          return;
        }
        ctx.ui.notify("Creating workflow from task.");
        await sendWorkflowCreationPrompt(ctx, task.trim());
      },
    });

    registerCommandWithTelemetry(pi, "workflows", {
      description: "List saved workflows, select one, and run it.",
      handler: runSavedWorkflowCommand,
    });

    registerCommandWithTelemetry(pi, "list-workflows", {
      description: "Alias for /workflows.",
      handler: runSavedWorkflowCommand,
    });

    registerCommandWithTelemetry(pi, "workflow-status", {
      description:
        "List running and completed workflow jobs with status, agent counts, canonical usage, output budget, and elapsed time.",
      handler: async (_args: string, ctx: ExtensionCommandContext) => {
        const text = renderWorkflowJobs(owner());
        ctx.ui.notify("📋 Workflow status listed.");
        sendCommandMessage(text);
      },
    });

    registerCommandWithTelemetry(pi, "workflow-tree", {
      description:
        "Open an interactive workflow tree with expand/collapse and cancel controls.",
      handler: async (_args: string, ctx: ExtensionCommandContext) => {
        const action = await showWorkflowTree(ctx.ui, owner());
        if (action.kind === "cancel") {
          sendCommandMessage(`Workflow ${action.workflowId} cancelled.`);
        }
      },
    });

    registerCommandWithTelemetry(pi, "delete-workflow", {
      description:
        "Delete a saved workflow by name (interactive picker if no name given).",
      handler: async (args: string, ctx: ExtensionCommandContext) => {
        const items = listSavedWorkflows();
        if (items.length === 0) {
          const text = "No saved workflows to delete.";
          ctx.ui.notify(text);
          sendCommandMessage(text);
          return;
        }
        const choices = items.map((w) => ({
          name: w.name,
          label: `${w.name} — ${w.description || "(no description)"}`,
        }));
        let name = args.trim();
        if (!name) {
          const selected = await ctx.ui.select(
            "Select workflow to delete:",
            choices.map((c) => c.label),
          );
          const choice = choices.find((c) => c.label === selected);
          if (!choice) return;
          name = choice.name;
        }
        const known = items.some((w) => w.name === name);
        if (!known) {
          const text = `No saved workflow named "${name}".`;
          ctx.ui.notify(text);
          sendCommandMessage(text);
          return;
        }
        deleteWorkflowScript(name);
        const text = `Deleted workflow "${name}".`;
        ctx.ui.notify(text);
        sendCommandMessage(text);
      },
    });
  }
  const CANCELLED_ARGS_PROMPT = Symbol("cancelled-workflow-args");

  function parseWorkflowCommandArgs(raw: string): {
    name: string | null;
    argsJson: string | null;
  } {
    const trimmed = raw.trim();
    const firstSpace = trimmed.search(/\s/);
    if (!trimmed) return { name: null, argsJson: null };
    if (firstSpace === -1) return { name: trimmed, argsJson: null };
    return {
      name: trimmed.slice(0, firstSpace),
      argsJson: trimmed.slice(firstSpace).trim() || null,
    };
  }

  function parseArgsJson(raw: string): unknown {
    try {
      return parseJsonValue(raw);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Workflow args must be valid JSON: ${msg}`);
    }
  }

  async function promptForWorkflowArgs(
    ctx: ExtensionCommandContext,
  ): Promise<unknown | typeof CANCELLED_ARGS_PROMPT> {
    const editor = (
      ctx.ui as typeof ctx.ui & {
        editor?: typeof ctx.ui.input;
      }
    ).editor;
    const input = ctx.ui.input;
    const raw =
      typeof editor === "function"
        ? await editor.call(ctx.ui, "Workflow args JSON (optional):", "{}")
        : typeof input === "function"
          ? await input.call(ctx.ui, "Workflow args JSON (optional):", "{}")
          : "{}";
    if (raw == null) return CANCELLED_ARGS_PROMPT;
    const trimmed = String(raw).trim();
    return trimmed ? parseArgsJson(trimmed) : undefined;
  }

  function buildWorkflowCreationPrompt(task: string): string {
    return [
      "You are handling the `/workflow <task>` command.",
      "",
      "Create a reusable JavaScript workflow for the user's task, save it, and run it immediately.",
      "",
      "Requirements:",
      "1. Design a bounded workflow script with `export const meta = { name, description, phases }`.",
      "2. The workflow should accept its task/config through `args` so it can be reused later.",
      "3. Save the script with `save_workflow` using a lowercase slug name.",
      "4. Immediately start it with the `workflow` tool by saved `name` and suitable `args`.",
      "5. Do not use Node APIs inside the workflow script; file I/O must happen inside sub-agents via tools.",
      "6. Do not set `isolation` unless the workflow explicitly needs to opt out; workflow agents default to tmux/Zellij/Herdr process isolation, or Rex when the current Rex context is verified. A recognized but unsupported host is never replaced by another mux; existing in-process fallback remains for ordinary no-mux contexts.",
      "7. Report the saved workflow name and returned workflowId.",
      "",
      "User task:",
      task,
    ].join("\n");
  }

  function renderWorkflowJobs(owner: SessionOwnerToken | undefined): string {
    const lines: string[] = [];
    const now = Date.now();
    let count = 0;
    for (const st of workflowJobsForOwner(owner)) {
      count++;
      const elapsed = formatElapsed(now - st.startedAt);
      const s = st.snapshot;
      const errorCount = st.result?.errorCount ?? s.errorCount;
      const cancelledCount = st.result?.cancelledCount ?? s.cancelledCount ?? 0;
      const presentation = getWorkflowCompletionPresentation(
        st.status,
        errorCount,
        cancelledCount,
      );
      const statusPrefix = presentation.icon ? `${presentation.icon} ` : "";
      const parts: string[] = [
        `**${st.name}** (${st.id}) [${statusPrefix}${presentation.label}]`,
        `${s.agentsSpawned} agent(s)`,
      ];
      if (s.runningCount && s.runningCount > 0) {
        parts.push(`⚡ ${s.runningCount} running`);
      }
      if (errorCount > 0) parts.push(`⚠ ${errorCount} error(s)`);
      if (cancelledCount > 0) {
        parts.push(
          `${cancelledCount} cancellation${cancelledCount === 1 ? "" : "s"}`,
        );
      }
      const usage = presentWorkflowUsage(s.usage);
      if (usage) {
        parts.push(formatWorkflowUsage(usage, { outputBudget: s.budgetTotal }));
      }
      parts.push(elapsed);
      if (s.currentPhase) parts.push(`phase: ${s.currentPhase}`);
      if (st.error) parts.push(`error: ${st.error}`);
      lines.push(`- ${parts.join(" · ")}`);
      if (s.lastMessage && count <= 20) lines.push(`  last: ${s.lastMessage}`);
    }
    return count === 0
      ? "No workflow jobs."
      : `**Workflow jobs (${count})**\n` + lines.join("\n");
  }

  function formatElapsed(ms: number): string {
    if (ms < 0) return "0s";
    const s = Math.floor(ms / 1000);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ${s % 60}s`;
    const h = Math.floor(m / 60);
    return `${h}h ${m % 60}m`;
  }
}
