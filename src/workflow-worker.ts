import { createHash } from "node:crypto";
import { abortableWait } from "./abortable-wait";
import {
  validateWorkflowPlan,
  planMeta,
  schedulePlan,
  type WorkflowPlan,
} from "./workflow-plan";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { defaultSpawnTreeSessionRoot } from "./spawn-tree-context";
import { constants, lstatSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { openCheckpoint, type ProcessEvidence } from "./workflow-checkpoint";
import { Worker } from "node:worker_threads";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { join, dirname, basename } from "node:path";
import {
  assertNever,
  isTurnTerminal,
  type SubagentArtifact,
  type SubagentEvent,
  type TurnTerminalEvent,
} from "./artifact";
import {
  scanArtifactEventLog,
  type ArtifactEventCursor,
} from "./artifact-event-reader";
import { readArtifactCompletionSnapshot } from "./artifact-output-reader";
import { resolveLiveSessionScope } from "./session-scope";
import {
  asNumericIdentifier,
  type WorkflowAttemptId,
} from "./identifier-types";
import { debugLog } from "./helpers";
import type { SubagentResult } from "./helpers";
import {
  addUsageSamples,
  usageFromAssistantMessage,
  zeroUsage,
  type Usage,
} from "./usage";
import {
  WORKFLOWS_DIR,
  WorkflowAgentRejection,
  sanitizeWorkflowName,
  DEFAULT_WORKFLOW_OUTPUT_BUDGET,
  INTERACTIVE_DEAD_GRACE_TICKS,
  INTERACTIVE_POLL_MS,
  MAX_ITEMS_PER_CALL,
  MAX_TOTAL_AGENTS,
  MAX_WORKFLOW_DEPTH,
  SCHEMA_RETRIES,
  WORKFLOW_SYNC_TIMEOUT_MS,
  WORKFLOW_WALL_TIMEOUT_MS,
  assertWorkflowBudget,
  createSemaphore,
  defaultConcurrency,
  defaultProcessConcurrency,
  parseWorkflowOutput,
  validateSchemaDefinition,
  validateSchema,
  type RunWorkflowOptions,
  type Semaphore,
  type WorkflowAgentOpts,
  type WorkflowAgentRunner,
  type WorkflowFailureClassification,
  type WorkflowMeta,
  type WorkflowProgress,
  type WorkflowProgressUpdate,
  type WorkflowRunResultWithUsage,
  FlowSuspended,
  WorkflowExecutionError,
  WorkflowFailureError,
  WorkflowWallTimeoutError,
  type WorkflowUsage,
  addWorkflowUsage,
  attachWorkflowFailure,
  workflowFailureClassification,
  workflowUsageFromUsage,
  zeroWorkflowUsage,
} from "./workflow-core";
import { workflowStringify } from "./workflow-script";
import {
  isWorkerParentMessage,
  nestedRequestIdentity,
  type WorkerRpcRequest,
  type WorkerRpcResponse,
  type ParentWorkerMessage,
} from "./workflow-rpc";
import {
  cancelInteractiveSubagent,
  getInteractivePaneLivenessAsync,
  type InteractiveSubagentState,
} from "./interactive-tmux";
import type { PaneLiveness } from "./multiplexer-contracts";
import type { CancellationSnapshotReceipt } from "./cancellation-snapshots";
import {
  beginRuntimeFailureEpisode,
  clearRuntimeFailureEpisode,
  runtimeFailureDedupeKey,
} from "./telemetry-runtime";
import { captureTelemetry, type TelemetrySession } from "./telemetry";
import { parseJsonValue } from "./json-input";

// ── Engine (shared across nested workflows) ──────────────────────────

// A failed mux probe is not proof that the child finished.
const terminalFailures = new WeakMap<SubagentResult, "error" | "cancelled">();
interface AgentResponse {
  agentOutcome?: "error" | "cancelled";
  rejection?: string;
  value: unknown;
  tokensDelta: number;
  checkpointUsage?: WorkflowUsage;
  schemaOutcome?: "valid" | "exhausted";
  partial?: boolean;
}

interface ActiveAgentRun {
  promise: Promise<SubagentResult>;
  liveUsage?: WorkflowUsage;
  usageAccounted: boolean;
}

interface Engine {
  checkpoint?: ReturnType<typeof openCheckpoint>;
  reportedOutput: number;
  runAgent: WorkflowAgentRunner;
  abort: AbortController;
  signal: AbortSignal;
  closed: boolean;
  onProgress?: (p: WorkflowProgress) => void;
  onCancellationSnapshot?: RunWorkflowOptions["onCancellationSnapshot"];
  sem: Semaphore;
  processSem: Semaphore;
  loadWorkflow?: (name: string) => string | null;
  cwd: string;
  budgetTotal: number | null;
  workflowTimeoutMs: number;
  counters: {
    agentsSpawned: number;
    errorCount: number;
    cancelledCount: number;
    /** @deprecated Output-token count; use usage.output. */
    tokensSpent: number;
    runningCount: number;
  };
  nextAgentAttemptId: number;
  failure?: WorkflowFailureClassification;

  usage: WorkflowUsage;
  activeAgentRuns: Set<ActiveAgentRun>;
  phases: string[];
}

function withProgressCounters(
  progress: WorkflowProgressUpdate,
  counters: Engine["counters"],
  usage: WorkflowUsage,
  budgetTotal: number | null,
): WorkflowProgress {
  switch (progress.kind) {
    case "phase":
    case "log":
    case "agent_start":
    case "agent_done":
      return {
        ...progress,
        ...counters,
        budgetTotal,
        usage: { ...usage },
      };
    default:
      return assertNever(progress);
  }
}

function usageIfPresent(usage: WorkflowUsage): WorkflowUsage | undefined {
  if (
    usage.totalTokens === 0 &&
    usage.costUsd === 0 &&
    usage.turns === 0 &&
    usage.costSource === undefined
  ) {
    return undefined;
  }
  return { ...usage };
}

function usageAsProjectUsage(usage: WorkflowUsage): Usage {
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    cost: usage.costUsd,
    ...(usage.costSource ? { costSource: usage.costSource } : {}),
    turns: usage.turns,
  };
}

function accountAgentUsage(
  engine: Engine,
  run: ActiveAgentRun,
  usage: Usage | undefined,
): void {
  if (run.usageAccounted || !usage) return;
  const previousOutput = engine.usage.output;
  const aggregate = addWorkflowUsage(engine.usage, usage);
  engine.counters.tokensSpent += aggregate.output - previousOutput;
  engine.usage = aggregate;
  run.usageAccounted = true;
}

function captureActiveAgentUsage(engine: Engine): void {
  for (const run of engine.activeAgentRuns) {
    accountAgentUsage(
      engine,
      run,
      run.liveUsage ? usageAsProjectUsage(run.liveUsage) : undefined,
    );
  }
}

async function drainActiveAgentRuns(engine: Engine): Promise<void> {
  const pending = [...engine.activeAgentRuns].map((run) => run.promise);
  if (pending.length === 0) return;
  await Promise.race([
    Promise.allSettled(pending),
    new Promise<void>((resolve) => setTimeout(resolve, 250)),
  ]);
  captureActiveAgentUsage(engine);
}

function workflowFailureCause(
  error: unknown,
  signal: AbortSignal | undefined,
): unknown {
  if (signal?.aborted && signal.reason !== undefined) return signal.reason;
  if (error instanceof WorkerTerminalFailure) return error.originalCause;
  return error;
}

export async function runWorkflow(
  script: string,
  opts: RunWorkflowOptions,
): Promise<WorkflowRunResultWithUsage> {
  return startWorkflowExecution(script, opts);
}

// The job registry must not acknowledge a checkpoint launch before the
// writer has atomically claimed its epoch. Direct callers use the async API.
export function startWorkflowExecution(
  script: string,
  opts: RunWorkflowOptions,
): Promise<WorkflowRunResultWithUsage> {
  const plan =
    opts.plan === undefined ? undefined : validateWorkflowPlan(opts.plan);
  if (
    plan &&
    (!opts.checkpoint ||
      opts.args !== undefined ||
      script !== "workflow-plan:v1")
  )
    throw new Error(
      "A declarative plan requires a checkpoint and no script or args.",
    );
  const budgetTotal = opts.budgetTotal ?? DEFAULT_WORKFLOW_OUTPUT_BUDGET;
  assertWorkflowBudget(budgetTotal);
  const abort = new AbortController();
  let cancelError: unknown;
  const forwardAbort = () => {
    const reason = opts.signal?.reason;
    if (
      reason?.source === "cancel_subagent" &&
      reason.reason === "explicit_cancel"
    ) {
      try {
        engine.checkpoint?.cancel();
      } catch (error) {
        cancelError = error;
      }
    }
    abort.abort(reason);
  };
  if (opts.signal?.aborted) {
    abort.abort(opts.signal.reason);
  }
  const engine: Engine = {
    runAgent: opts.runAgent,
    abort,
    signal: abort.signal,
    closed: false,
    onProgress: opts.onProgress,
    onCancellationSnapshot: opts.onCancellationSnapshot,
    sem: createSemaphore(opts.concurrency ?? defaultConcurrency()),
    processSem: createSemaphore(
      opts.processConcurrency ?? defaultProcessConcurrency(),
    ),
    loadWorkflow: opts.loadWorkflow,
    cwd: opts.cwd ?? process.cwd(),
    budgetTotal,
    counters: {
      agentsSpawned: 0,
      errorCount: 0,
      cancelledCount: 0,
      tokensSpent: 0,
      runningCount: 0,
    },
    nextAgentAttemptId: 0,
    reportedOutput: 0,

    usage: zeroWorkflowUsage(),
    activeAgentRuns: new Set(),
    workflowTimeoutMs: opts.workflowTimeoutMs ?? WORKFLOW_WALL_TIMEOUT_MS,
    phases: [],
  };
  if (opts.checkpoint && abort.signal.aborted)
    throw new Error("Workflow aborted.");
  if (opts.checkpoint)
    engine.checkpoint = openCheckpoint(
      opts.checkpoint,
      engine.cwd,
      script,
      plan ?? opts.args,
      budgetTotal,
      plan,
    );
  opts.signal?.addEventListener("abort", forwardAbort, { once: true });
  return executeClaimed();
  async function executeClaimed() {
    try {
      if (engine.checkpoint) {
        const prior = engine.checkpoint.usage(false);
        engine.usage = addWorkflowUsage(
          zeroWorkflowUsage(),
          usageAsProjectUsage(prior),
        );
        engine.counters.tokensSpent = prior.output;
        engine.nextAgentAttemptId = prior.attempts ?? 0;
      }
      const { meta, result } = await executeScript(
        script,
        engine,
        opts.args,
        0,
        plan,
      );
      engine.checkpoint?.finish(result);
      return {
        meta,
        result,
        agentsSpawned: engine.counters.agentsSpawned,
        errorCount: engine.counters.errorCount,
        ...(engine.counters.cancelledCount > 0
          ? { cancelledCount: engine.counters.cancelledCount }
          : {}),
        ...(engine.failure ? { failure: engine.failure } : {}),
        tokensSpent: engine.counters.tokensSpent,
        usage: engine.checkpoint?.usage() ?? { ...engine.usage },
        phases: [...engine.phases],
      };
    } catch (error) {
      if (
        error instanceof FlowSuspended &&
        !abort.signal.aborted &&
        !cancelError
      )
        throw error;
      const cause = workflowFailureCause(error, opts.signal);
      if (!abort.signal.aborted) abort.abort(error);
      await drainActiveAgentRuns(engine);
      if (cancelError) throw cancelError;
      if (error instanceof WorkflowExecutionError && error.usage) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new WorkflowExecutionError(
        message,
        engine.checkpoint?.usage() ?? usageIfPresent(engine.usage),
        cause,
      );
    } finally {
      opts.signal?.removeEventListener("abort", forwardAbort);
      const checkpoint = engine.checkpoint;
      if (checkpoint) {
        // Cancellation is bounded, but an in-process runner can ignore abort.
        // Retain the writer claim until it is safe to retry its effects.
        const active = [...engine.activeAgentRuns].map((run) => run.promise);
        if (!active.length) checkpoint.close();
        else
          void Promise.allSettled(active)
            .then(() => checkpoint.close())
            .catch(() => {
              // The closed writer records its claim ID for a later local retry.
            });
      }
    }
  }
}
class WorkerRpcFailure extends Error {
  readonly tokensDelta: number;
  readonly runnerFailure: { cause: unknown } | undefined;

  constructor(
    error: unknown,
    tokensDelta: number,
    runnerFailure?: { cause: unknown },
  ) {
    super(error instanceof Error ? error.message : String(error), {
      cause: error,
    });
    this.name = "WorkerRpcFailure";
    this.tokensDelta = tokensDelta;
    this.runnerFailure = runnerFailure;
  }
}

class WorkerTerminalFailure extends Error {
  readonly originalCause: unknown;

  constructor(message: string, originalCause: unknown) {
    super(message);
    this.name = "WorkerTerminalFailure";
    this.originalCause = originalCause;
  }
}

async function executeScript(
  script: string,
  engine: Engine,
  args: unknown,
  _depth: number,
  plan?: WorkflowPlan,
): Promise<{ meta: WorkflowMeta; result: unknown }> {
  const emit = (p: WorkflowProgressUpdate) => {
    if (engine.closed) return;
    if (p.kind === "phase" && p.phase) {
      engine.phases.push(p.phase);
    }
    engine.onProgress?.(
      withProgressCounters(
        p,
        engine.counters,
        engine.usage,
        engine.budgetTotal,
      ),
    );
  };
  // Close both lanes before releasing a failed task's permit. Tasks already
  // running can still commit successful results for the next attempt.
  let planFailure: Error | undefined;
  const runAgentCall = async (payload: {
    prompt: unknown;
    opts?: WorkflowAgentOpts & {
      flowProfile?: string;
      flowInstance?: import("./flow-host").InstanceRequest;
    };
  }): Promise<AgentResponse> => {
    if (typeof payload.prompt !== "string" || payload.prompt.trim() === "") {
      throw new Error("agent(prompt): prompt must be a non-empty string.");
    }

    const prompt = payload.prompt;
    const agentOpts = payload.opts ?? {};
    const hasSchema = agentOpts.schema != null;
    if (hasSchema) {
      const schemaValidation = validateSchemaDefinition(agentOpts.schema);
      if (schemaValidation.length > 0) {
        throw new WorkflowFailureError(
          `Invalid workflow schema: ${schemaValidation.join("; ")}`,
          {
            errorCategory: "schema",
            errorStage: "schema_validation",
          },
        );
      }
    }
    const isolation = agentOpts.isolation ?? "process";
    const isProcess = isolation !== "in-process";
    const sem = isProcess ? engine.processSem : engine.sem;
    const resolvedPhase =
      agentOpts.phase != null ? String(agentOpts.phase) : undefined;
    await sem.acquire();
    let tokensDelta = 0;
    let runnerFailure: { cause: unknown } | undefined;
    try {
      if (planFailure) throw planFailure;
      const retry =
        hasSchema && agentOpts.id
          ? engine.checkpoint?.retryState(agentOpts.id)
          : undefined;
      let lastErr = retry?.feedback ?? "";
      if (retry?.count) {
        engine.counters.agentsSpawned += retry.count;
        engine.failure ??= {
          errorCategory: "schema",
          errorStage: "schema_validation",
        };
      }
      const attempts = hasSchema ? SCHEMA_RETRIES : 1;
      for (let attempt = retry?.count ?? 0; attempt < attempts; attempt++) {
        if (engine.signal?.aborted) throw new Error("Workflow aborted.");
        // Count interrupted dispatches too. Attaching to an existing child does not launch an agent.
        const recovering =
          agentOpts.id && engine.checkpoint?.recovering(agentOpts.id);
        if (
          !recovering &&
          (engine.checkpoint?.dispatchCount() ??
            engine.counters.agentsSpawned) >= MAX_TOTAL_AGENTS
        ) {
          throw new WorkflowFailureError(
            `Workflow exceeded the ${MAX_TOTAL_AGENTS}-agent lifetime cap.`,
            {
              errorCategory: "capacity",
              errorStage: "workflow",
            },
          );
        }
        if (
          engine.checkpoint &&
          engine.budgetTotal != null &&
          !recovering &&
          engine.checkpoint.usage().output >= engine.budgetTotal
        )
          throw new Error("Workflow token budget exhausted.");
        engine.counters.agentsSpawned++;
        let status: "done" | "error" | "cancelled" = "done";
        let agentUsage: WorkflowUsage | undefined;
        const agentId: WorkflowAttemptId =
          asNumericIdentifier<"workflow-attempt">(++engine.nextAgentAttemptId);
        engine.counters.runningCount++;
        let finalModel = agentOpts.model;
        try {
          emit({
            kind: "agent_start",
            label: agentOpts.label,
            phase: resolvedPhase,
            model: agentOpts.model,
            agentId,
          });
          const finalPrompt = hasSchema
            ? isProcess
              ? buildProcessSchemaPrompt(
                  prompt,
                  agentOpts.schema,
                  attempt,
                  lastErr,
                )
              : buildInProcessSchemaPrompt(prompt, attempt, lastErr)
            : prompt;
          let res: SubagentResult;
          const activeRun: ActiveAgentRun = {
            promise: undefined as unknown as Promise<SubagentResult>,
            usageAccounted: false,
          };
          const dispatch = agentOpts.id
            ? engine.checkpoint?.dispatch(agentOpts.id, isProcess)
            : undefined;
          const agentRun = Promise.resolve().then(() => {
            if (dispatch?.recovery)
              return awaitRecordedChild(
                dispatch.recovery,
                engine.signal,
                dispatch.started,
              );
            engine.signal.throwIfAborted();
            if (engine.closed) throw new Error("Workflow stopped.");
            const flowOperationId =
              agentOpts.flowProfile && agentOpts.id ? agentOpts.id : undefined;
            let flowMarked = false;
            const markFlowStarted = () => {
              if (!flowOperationId || flowMarked) return;
              flowMarked = true;
              engine.checkpoint?.markFlowStarted(flowOperationId);
            };
            if (flowOperationId && !agentOpts.flowInstance) markFlowStarted();
            return engine.runAgent({
              ...(dispatch?.launch ? { processJournal: dispatch.launch } : {}),
              ...(agentOpts.flowProfile
                ? {
                    flowProfile: agentOpts.flowProfile,
                    ...(flowOperationId && agentOpts.flowInstance
                      ? { onFlowStart: markFlowStarted }
                      : {}),
                    ...(agentOpts.flowInstance
                      ? { flowInstance: agentOpts.flowInstance }
                      : {}),
                  }
                : {}),
              prompt: finalPrompt,
              ...(agentOpts.agent === undefined
                ? {}
                : { agent: agentOpts.agent }),
              persona: agentOpts.persona,
              model: agentOpts.model,
              signal: engine.signal,
              isolation,
              label: agentOpts.label,
              ...(hasSchema && !isProcess ? { schema: agentOpts.schema } : {}),
              onCancellationSnapshot: engine.onCancellationSnapshot,
              thinkingLevel: agentOpts.thinkingLevel,
              onProgress: (ev) => {
                if (ev.liveUsage) {
                  activeRun.liveUsage = { ...ev.liveUsage };
                  dispatch?.observe(activeRun.liveUsage);
                }
                if (ev.kind === "phase") {
                  if (ev.phase) {
                    emit({
                      ...ev,
                      phase: resolvedPhase ?? ev.phase,
                      agentId,
                    });
                  }
                  return;
                }
                emit({
                  ...ev,
                  phase: resolvedPhase ?? ev.phase,
                  agentId,
                });
              },
            });
          });
          activeRun.promise = agentRun;
          engine.activeAgentRuns.add(activeRun);
          try {
            try {
              res = await agentRun;
              finalModel = res.model ?? agentOpts.model;
              const resultFailure = workflowFailureClassification(res);
              if (resultFailure && engine.failure === undefined) {
                engine.failure = resultFailure;
              }
            } catch (error) {
              const errorUsage = (error as { usage?: Usage } | null)?.usage;
              const terminalAgentUsage = workflowUsageFromUsage(errorUsage);
              const partialUsage =
                terminalAgentUsage !== undefined
                  ? errorUsage
                  : activeRun.liveUsage
                    ? usageAsProjectUsage(activeRun.liveUsage)
                    : undefined;
              agentUsage =
                terminalAgentUsage ?? workflowUsageFromUsage(partialUsage);
              tokensDelta += agentUsage?.output ?? 0;
              accountAgentUsage(engine, activeRun, partialUsage);
              if (agentUsage) dispatch?.observe(agentUsage);
              if (
                error instanceof WorkflowAgentRejection &&
                engine.checkpoint &&
                !plan &&
                !engine.closed &&
                !engine.signal.aborted &&
                agentOpts.id &&
                !engine.checkpoint.recovering(agentOpts.id)
              ) {
                status = "error";
                engine.counters.errorCount++;
                return {
                  value: null,
                  rejection: error.message,
                  tokensDelta,
                  partial: !terminalAgentUsage,
                  checkpointUsage: { ...engine.usage },
                };
              }
              dispatch?.fail();
              const failure = workflowFailureClassification(error);
              if (failure && engine.failure === undefined)
                engine.failure = failure;
              if (engine.signal.aborted) {
                status = "cancelled";
                engine.counters.cancelledCount++;
              } else {
                status = "error";
                engine.counters.errorCount++;
              }
              runnerFailure = { cause: error };
              throw error;
            }
          } finally {
            engine.activeAgentRuns.delete(activeRun);
          }
          const terminalUsage = workflowUsageFromUsage(res.usage);
          agentUsage =
            terminalUsage ?? (dispatch ? activeRun.liveUsage : undefined);
          agentUsage ??= dispatch?.priorUsage;
          if (agentUsage)
            agentUsage = dispatch?.observe(agentUsage) ?? agentUsage;
          const terminal = terminalFailures.get(res);
          const failed = res.cancelled || res.isError;
          const recordFailure =
            failed &&
            !plan &&
            !engine.closed &&
            !engine.signal.aborted &&
            engine.checkpoint &&
            agentOpts.id &&
            (!engine.checkpoint.recovering(agentOpts.id) || terminal);
          if (
            engine.closed ||
            engine.signal.aborted ||
            (failed && !recordFailure)
          )
            dispatch?.fail(
              plan && !engine.closed && !engine.signal.aborted
                ? terminal
                : undefined,
            );
          const outTokens = agentUsage?.output ?? 0;
          tokensDelta += outTokens;
          accountAgentUsage(
            engine,
            activeRun,
            dispatch && agentUsage
              ? usageAsProjectUsage(agentUsage)
              : res.usage,
          );
          if (recordFailure && engine.checkpoint) {
            status = terminal ?? (res.cancelled ? "cancelled" : "error");
            if (status === "cancelled") engine.counters.cancelledCount++;
            else engine.counters.errorCount++;
            return {
              value: null,
              tokensDelta,
              agentOutcome: status,
              checkpointUsage: { ...engine.usage },
              partial:
                !terminalUsage || !!dispatch?.recovery || !!res.usagePartial,
            };
          }
          if (res.cancelled) {
            if (plan)
              planFailure ??= new Error(
                "Workflow task cancelled: " + agentOpts.id,
              );
            status = "cancelled";
            engine.counters.cancelledCount++;
            return { value: null, tokensDelta };
          }
          if (res.isError) {
            if (plan)
              planFailure ??= new Error(
                "Workflow task failed: " +
                  agentOpts.id +
                  ": " +
                  (res.errorMessage ?? "agent error"),
              );
            status = "error";
            engine.counters.errorCount++;
            return { value: null, tokensDelta };
          }
          if (plan && agentOpts.id && engine.checkpoint) {
            engine.signal.throwIfAborted();
            engine.checkpoint.commit(
              agentOpts.id,
              res.output,
              engine.usage,
              !terminalUsage || !!dispatch?.recovery || !!res.usagePartial,
            );
          }
          if (!hasSchema)
            return {
              value: res.output,
              tokensDelta,
              partial:
                !terminalUsage || !!dispatch?.recovery || !!res.usagePartial,
              checkpointUsage: engine.checkpoint
                ? { ...engine.usage }
                : undefined,
            };
          const validation = validateAgentOutput(
            res,
            agentOpts.schema,
            isProcess,
          );
          const partial =
            !terminalUsage || !!dispatch?.recovery || !!res.usagePartial;
          if (validation.ok)
            return {
              value: validation.value,
              tokensDelta,
              partial,
              schemaOutcome: "valid",
              checkpointUsage: engine.checkpoint
                ? { ...engine.usage }
                : undefined,
            };
          status = "error";
          engine.failure ??= {
            errorCategory: "schema",
            errorStage: "schema_validation",
          };
          lastErr = validation.error;
          if (engine.checkpoint && agentOpts.id) {
            engine.signal.throwIfAborted();
            lastErr = lastErr.slice(0, 4096);
            if (attempt + 1 < attempts)
              engine.checkpoint.schemaRetry(agentOpts.id, lastErr, partial);
            else {
              engine.counters.errorCount++;
              emit({
                kind: "log",
                message: `agent(schema) failed after ${attempts} attempts: ${lastErr}`,
              });
              return {
                value: null,
                tokensDelta,
                partial,
                schemaOutcome: "exhausted",
                checkpointUsage: { ...engine.usage },
              };
            }
          }
        } finally {
          engine.counters.runningCount--;
          emit({
            kind: "agent_done",
            label: agentOpts.label,
            phase: resolvedPhase,
            model: finalModel,
            status,
            agentId,
            agentUsage,
          });
        }
      }
      engine.counters.errorCount++;
      emit({
        kind: "log",
        message: `agent(schema) failed after ${attempts} attempts: ${lastErr}`,
      });
      return { value: null, tokensDelta };
    } catch (error) {
      if (plan) {
        planFailure ??=
          error instanceof Error ? error : new Error(String(error));
        throw planFailure;
      }
      // Abort before releasing the process slot. Otherwise a queued Flow role
      // can start while the failed wave waits for its active siblings.
      if (agentOpts.flowProfile && isProcess && !engine.signal.aborted) {
        const message = error instanceof Error ? error.message : String(error);
        engine.abort.abort(new WorkerTerminalFailure(message, error));
      }
      throw new WorkerRpcFailure(error, tokensDelta, runnerFailure);
    } finally {
      sem.release();
    }
  };

  if (plan && engine.checkpoint) {
    const checkpoint = engine.checkpoint;
    const timer = setTimeout(
      () =>
        engine.abort.abort(
          new WorkflowWallTimeoutError(engine.workflowTimeoutMs),
        ),
      engine.workflowTimeoutMs,
    );
    try {
      engine.signal.throwIfAborted();
      const scheduled = schedulePlan(
        {
          ...plan,
          phases: plan.phases
            .map((phase) => ({
              ...phase,
              tasks: phase.tasks.filter(
                (task) => !checkpoint.isSkipped(task.id),
              ),
            }))
            .filter((phase) => phase.tasks.length),
        },
        (title) => {
          engine.signal.throwIfAborted();
          emit({ kind: "phase", phase: title });
        },
        async ({ prompt, ...task }, phase) => {
          const opts = { ...task, label: task.label ?? task.id, phase };
          try {
            const saved = await checkpoint.begin(prompt, opts);
            engine.signal.throwIfAborted();
            if (saved) {
              engine.counters.agentsSpawned++;
              return saved.result.value;
            }
            const response = await runAgentCall({ prompt, opts });
            if (typeof response.value !== "string")
              throw planFailure ?? new Error("No text for task " + task.id);
            return response.value;
          } catch (error) {
            planFailure ??=
              error instanceof Error ? error : new Error(String(error));
            throw planFailure;
          }
        },
      );
      const result = await abortableWait(scheduled, engine.signal);
      if (result.aborted)
        throw engine.signal.reason ?? new Error("Workflow aborted.");
      return { meta: planMeta(plan), result: result.value };
    } finally {
      clearTimeout(timer);
      engine.closed = true;
    }
  }
  return runWorkflowWorker(script, args, engine, emit, runAgentCall);
}

function validateAgentOutput(
  res: SubagentResult,
  schema: unknown,
  isProcess: boolean,
): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    const capture = !isProcess ? res.workflowStructuredOutput : undefined;
    if (capture != null && !capture.called)
      return { ok: false, error: "No structured_output call found." };
    const decoded = capture ?? parseWorkflowOutput(res.output);
    if (decoded === null)
      return { ok: false, error: "no JSON object/array found in output" };
    const errors = validateSchema(decoded.value, schema);
    return errors.length
      ? { ok: false, error: errors.slice(0, 5).join("; ") }
      : { ok: true, value: decoded.value };
  } catch (error) {
    return {
      ok: false,
      error:
        "JSON parse error: " +
        (error instanceof Error ? error.message : String(error)),
    };
  }
}

function loadWorkflowRef(nameOrRef: unknown, engine: Engine): string | null {
  if (typeof nameOrRef === "string") {
    return engine.loadWorkflow ? engine.loadWorkflow(nameOrRef) : null;
  }
  throw new Error(
    "workflow(nameOrRef): expected a saved-workflow name string.",
  );
}

function runWorkflowWorker(
  script: string,
  args: unknown,
  engine: Engine,
  emit: (p: WorkflowProgressUpdate) => void,
  runAgentCall: (payload: {
    prompt: unknown;
    opts?: WorkflowAgentOpts & {
      flowProfile?: string;
      flowInstance?: import("./flow-host").InstanceRequest;
    };
  }) => Promise<AgentResponse>,
): Promise<{ meta: WorkflowMeta; result: unknown }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const runnerFailures = new Map<number, unknown>();
    const worker = new Worker(
      new URL("./workflow-worker-thread.mjs", import.meta.url),
    );
    const terminateWorker = () => {
      try {
        worker.postMessage({ type: "abort" });
      } catch {
        /* worker may already be dead */
      }
      worker.terminate().catch(() => {});
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      engine.closed = true;
      cleanup();
      terminateWorker();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const done = (value: { meta: WorkflowMeta; result: unknown }) => {
      if (settled) return;
      settled = true;
      engine.closed = true;
      cleanup();
      terminateWorker();
      resolve(value);
    };
    const onAbort = () =>
      fail(
        engine.signal.reason instanceof WorkerTerminalFailure
          ? engine.signal.reason
          : new Error("Workflow aborted."),
      );
    const timeout = setTimeout(() => {
      const err = new WorkflowWallTimeoutError(engine.workflowTimeoutMs);
      fail(err);
      engine.abort.abort(err);
    }, engine.workflowTimeoutMs);
    const cleanup = () => {
      clearTimeout(timeout);
      engine.signal.removeEventListener("abort", onAbort);
      runnerFailures.clear();
      worker.removeAllListeners();
    };

    engine.signal?.addEventListener("abort", onAbort, { once: true });
    if (engine.signal?.aborted) {
      onAbort();
      return;
    }

    worker.on("message", (msg: unknown) => {
      if (settled || !isWorkerParentMessage(msg)) return;
      if ("type" in msg) {
        switch (msg.type) {
          case "result":
            done(msg.value);
            return;
          case "error": {
            const message = String(msg.error ?? "Workflow worker failed.");
            if (
              typeof msg.rpcId === "number" &&
              runnerFailures.has(msg.rpcId)
            ) {
              fail(
                new WorkerTerminalFailure(
                  message,
                  runnerFailures.get(msg.rpcId),
                ),
              );
            } else {
              fail(new Error(message));
            }
            return;
          }
          case "progress":
            emit(msg.payload);
            return;
          default:
            return assertNever(msg);
        }
      }
      handleWorkerRpc(msg, worker, engine, runAgentCall).catch((err) => {
        if (engine.checkpoint) {
          fail(err);
          return;
        }
        if (err instanceof WorkerRpcFailure && err.runnerFailure) {
          runnerFailures.set(msg.id, err.runnerFailure.cause);
        } else if (workflowFailureClassification(err)) {
          runnerFailures.set(msg.id, err);
        }
        const error = err instanceof Error ? err.message : String(err);
        const tokensDelta =
          err instanceof WorkerRpcFailure ? err.tokensDelta : 0;
        postWorkerResponse(worker, {
          id: msg.id,
          ok: false,
          error,
          tokensDelta,
        });
      });
    });
    worker.on("error", fail);
    worker.on("exit", (code) => {
      if (!settled && code !== 0)
        fail(new Error(`Workflow worker exited with code ${code}.`));
    });
    worker.postMessage({
      type: "init",
      durable: !!engine.checkpoint,
      script,
      args,
      cwd: engine.cwd,
      budgetTotal: engine.budgetTotal,
      syncTimeoutMs: WORKFLOW_SYNC_TIMEOUT_MS,
      maxItemsPerCall: MAX_ITEMS_PER_CALL,
      maxWorkflowDepth: MAX_WORKFLOW_DEPTH,
    } satisfies ParentWorkerMessage);
  });
}

async function handleWorkerRpc(
  msg: WorkerRpcRequest,
  worker: Worker,
  engine: Engine,
  runAgentCall: (payload: {
    prompt: unknown;
    opts?: WorkflowAgentOpts & {
      flowProfile?: string;
      flowInstance?: import("./flow-host").InstanceRequest;
    };
  }) => Promise<AgentResponse>,
): Promise<void> {
  if (msg.method === "flow") {
    const journal = engine.checkpoint;
    if (!journal) throw new Error("Flow requires a checkpoint.");
    const run = journal.startFlow(parseJsonValue(msg.payload));
    const isolation: "process" | "in-process" = journal.interactive
      ? "process"
      : "in-process";
    // Rebuild the script-visible sequence by consuming each original start in
    // order. The journal supplies committed responses without a model call.
    while (run.gate || run.next()) {
      engine.signal.throwIfAborted();
      const gate = run.gate ? journal.reconcileGate(run) : undefined;
      if (gate)
        throw new FlowSuspended(gate.id, gate.deadline, journal.runEpoch);
      const pending = run.pendingSteps();
      if (!pending.length) continue;
      const wave = pending.map((step) => {
        const prompt = run.prompt(step);
        const opts = {
          id: step.operation,
          flowProfile: step.profile,
          ...(run.instance ? { flowInstance: run.instance } : {}),
          label: step.role,
          isolation,
        };
        return { step, prompt, opts };
      });
      // Journal every sibling start in declaration order before dispatch.
      const replies = await Promise.all(
        wave.map(({ prompt, opts }) => journal.begin(prompt, opts)),
      );
      const fresh: typeof wave = [];
      for (let i = 0; i < wave.length; i++) {
        const item = wave[i]!;
        const saved = replies[i];
        if (saved) {
          engine.counters.agentsSpawned++;
          if (saved.result.agentOutcome) engine.counters.errorCount++;
          run.accept(
            item.step.operation,
            saved.result.agentOutcome ? null : saved.result.value,
            saved.result.agentOutcome === "rejected"
              ? saved.result.value
              : undefined,
          );
          continue;
        }
        fresh.push(item);
      }
      if (!fresh.length) continue;
      engine.signal.throwIfAborted();
      const settled = await Promise.allSettled(
        fresh.map(async ({ step, prompt, opts }) => {
          engine.signal.throwIfAborted();
          if (engine.closed) throw new Error("Workflow stopped.");
          const response = await runAgentCall({ prompt, opts });
          engine.signal.throwIfAborted();
          if (engine.closed || !response.checkpointUsage)
            throw new Error("Flow stopped before recording result.");
          const outcome =
            response.rejection !== undefined
              ? "rejected"
              : response.agentOutcome;
          const text =
            response.rejection ?? (outcome ? "null" : response.value);
          if (typeof text !== "string")
            throw new Error("Expected Flow text response.");
          journal.commit(
            step.operation,
            text,
            response.checkpointUsage,
            response.partial,
            undefined,
            outcome,
          );
          run.accept(step.operation, outcome ? null : text, response.rejection);
        }),
      );
      const failed = settled.find(
        (result): result is PromiseRejectedResult =>
          result.status === "rejected",
      );
      if (failed) throw failed.reason;
    }
    const output = journal.usage().output;
    postWorkerResponse(worker, {
      id: msg.id,
      ok: true,
      value: run.result(),
      tokensDelta: output - engine.reportedOutput,
    });
    engine.reportedOutput = output;
    return;
  }
  if (msg.method === "agent") {
    if (
      msg.payload.opts &&
      ("flowInstance" in msg.payload.opts || "flowProfile" in msg.payload.opts)
    )
      throw new Error("Reserved Flow options.");
    const checkpoint = engine.checkpoint;
    if (checkpoint && msg.payload.scope) {
      const local = msg.payload.opts?.id;
      if (
        typeof local !== "string" ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(local)
      )
        throw new Error("Checkpoint child requires a valid agent id.");
      msg.payload.opts = {
        ...msg.payload.opts,
        id: "~" + nestedDigest([msg.payload.scope, local]),
      };
    }
    const schema = msg.payload.opts?.schema;
    if (checkpoint && schema != null) {
      const errors = validateSchemaDefinition(schema);
      if (errors.length)
        throw new WorkflowFailureError(
          "Invalid workflow schema: " + errors.join("; "),
          { errorCategory: "schema", errorStage: "schema_validation" },
        );
    }
    const pending = checkpoint?.begin(
      msg.payload.prompt,
      msg.payload.opts ?? {},
      (value, rejection) =>
        postWorkerResponse(
          worker,
          rejection !== undefined
            ? { id: msg.id, ok: false, error: rejection, tokensDelta: 0 }
            : {
                id: msg.id,
                ok: true,
                value:
                  schema != null && value !== null
                    ? parseJsonValue(value)
                    : value,
                tokensDelta: 0,
              },
        ),
      !!msg.payload.scope,
    );
    if (pending === null) return;
    const saved = pending ? await pending : undefined;
    if (checkpoint && (engine.closed || engine.signal.aborted)) return;
    let response: AgentResponse;
    if (saved) {
      const { value, usage } = saved.result;
      const decoded = saved.result.agentOutcome
        ? null
        : saved.result.schemaOutcome
          ? parseJsonValue(value)
          : value;
      if (
        saved.result.schemaOutcome === "valid" &&
        validateSchema(decoded, schema).length
      )
        throw new Error("replay_diverged: invalid saved schema result.");
      if (!saved.duplicate) {
        const retries = checkpoint!.retryState(saved.result.id!).count;
        engine.counters.agentsSpawned += 1 + retries;
        if (retries || saved.result.schemaOutcome === "exhausted")
          engine.failure ??= {
            errorCategory: "schema",
            errorStage: "schema_validation",
          };
        if (saved.result.agentOutcome === "cancelled")
          engine.counters.cancelledCount++;
        if (
          saved.result.agentOutcome === "rejected" ||
          saved.result.agentOutcome === "error" ||
          saved.result.schemaOutcome === "exhausted"
        )
          engine.counters.errorCount++;
      }
      response = {
        value: decoded,
        rejection: saved.result.agentOutcome === "rejected" ? value : undefined,
        tokensDelta: 0,
        ...(!saved.duplicate ? { checkpointUsage: usage } : {}),
      };
    } else {
      response = await runAgentCall(msg.payload);
      if (checkpoint) {
        if (engine.closed || engine.signal.aborted) return;
        if (
          (response.rejection === undefined &&
            !response.agentOutcome &&
            !response.schemaOutcome &&
            typeof response.value !== "string") ||
          !response.checkpointUsage ||
          !msg.payload.opts?.id
        )
          throw new Error(
            "Checkpoint agent did not return a successful text result.",
          );
        const stored =
          response.rejection ??
          (response.agentOutcome || response.schemaOutcome
            ? JSON.stringify(response.value)
            : response.value);
        if (typeof stored !== "string")
          throw new Error("Checkpoint requires a JSON-compatible value.");
        if (response.schemaOutcome) {
          const decoded = parseJsonValue(stored);
          if (
            response.schemaOutcome === "valid" &&
            validateSchema(decoded, schema).length
          )
            throw new Error("Invalid serialized schema result.");
          response.value = decoded;
        }
        checkpoint.commit(
          msg.payload.opts.id,
          stored,
          response.checkpointUsage,
          response.partial,
          response.schemaOutcome,
          response.rejection !== undefined ? "rejected" : response.agentOutcome,
        );
      }
    }
    if (response.checkpointUsage) {
      response.tokensDelta =
        response.checkpointUsage.output - engine.reportedOutput;
      engine.reportedOutput = response.checkpointUsage.output;
    }
    postWorkerResponse(
      worker,
      response.rejection !== undefined
        ? {
            id: msg.id,
            ok: false,
            error: response.rejection,
            tokensDelta: response.tokensDelta,
          }
        : {
            id: msg.id,
            ok: true,
            value: response.value,
            tokensDelta: response.tokensDelta,
          },
    );
    if (checkpoint && msg.payload.opts?.id)
      checkpoint.flushJoined(msg.payload.opts.id);
    return;
  }
  if (msg.method === "loadWorkflow") {
    let script: string | null;
    if (engine.checkpoint) {
      if (!msg.invocation)
        throw new Error(
          "Checkpoint workflow requires an explicit invocation id.",
        );
      const path = join(
        WORKFLOWS_DIR,
        sanitizeWorkflowName(msg.payload) + ".js",
      );
      engine.checkpoint.boundary(
        "enter:" + msg.invocation,
        createHash("sha256")
          .update(nestedRequestIdentity(path, msg.childArgs))
          .digest("hex"),
        // Earlier journals hashed the original object insertion order.
        nestedDigest([path, msg.childArgs === undefined, msg.childArgs]),
      );
      script = engine.checkpoint.definition(path, () =>
        loadWorkflowRef(msg.payload, engine),
      );
    } else script = loadWorkflowRef(msg.payload, engine);
    if (script == null && typeof msg.payload === "string") {
      throw new Error(`workflow(): no saved workflow named "${msg.payload}".`);
    }
    postWorkerResponse(worker, {
      id: msg.id,
      ok: true,
      value: script,
      tokensDelta: 0,
    });
    return;
  }
  if (msg.method === "nestedReturn") {
    if (!engine.checkpoint)
      throw new Error("Unexpected nested checkpoint response.");
    engine.checkpoint.boundary(
      "return:" + msg.payload,
      nestedDigest([msg.value === undefined, msg.value]),
    );
    postWorkerResponse(worker, {
      id: msg.id,
      ok: true,
      value: msg.value,
      tokensDelta: 0,
    });
    return;
  }
  assertNever(msg);
}
function nestedDigest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function postWorkerResponse(worker: Worker, msg: WorkerRpcResponse): void {
  try {
    worker.postMessage(msg);
  } catch {
    /* worker may already be terminated after cancellation */
  }
}

export function stringify(x: unknown): string {
  return workflowStringify(x);
}

function buildProcessSchemaPrompt(
  prompt: string,
  schema: unknown,
  attempt: number,
  lastErr: string,
): string {
  const schemaText = JSON.stringify(schema, null, 2);
  const retry =
    attempt > 0
      ? `\n\nYour previous response did not satisfy the schema (${lastErr}). Return corrected JSON only.`
      : "";
  return (
    `${prompt}\n\n` +
    `Respond with ONLY a single JSON value that conforms to this JSON Schema. ` +
    `No prose, no markdown fences, no commentary.\n\nJSON Schema:\n${schemaText}${retry}`
  );
}
function buildInProcessSchemaPrompt(
  prompt: string,
  attempt: number,
  lastErr: string,
): string {
  const retry =
    attempt > 0
      ? `\n\nYour previous response did not include a valid structured_output call (${lastErr}). Retry using a single tool call.`
      : "";
  return (
    `${prompt}${retry}` +
    `\n\nUse the structured_output tool as your ONLY final action.`
  );
}

// ── multiplexer process-backed agents ────────────────────────────────

/** Build a SubagentArtifact view over an interactive sub-agent's on-disk artifact dir. */
function artifactFor(state: InteractiveSubagentState) {
  return {
    id: state.id,
    dir: state.artifactDir,
    statusFile: join(state.artifactDir, "events.ndjson"),
    outputFile: join(state.artifactDir, "output.md"),
  };
}

const SESSION_USAGE_READ_CHUNK_BYTES = 64 * 1024;
export const SESSION_USAGE_MAX_RECORD_BYTES = 2 * 1024 * 1024;

interface SessionUsageAccumulator {
  total: Usage;
  found: boolean;
}

function consumeSessionUsageLine(
  line: string,
  accumulator: SessionUsageAccumulator,
): void {
  if (!line.trim()) return;
  let entry: unknown;
  try {
    entry = parseJsonValue(line);
  } catch {
    /* skip malformed lines */
    return;
  }
  if (!entry || typeof entry !== "object") return;
  const candidate = entry as { type?: unknown; message?: unknown };
  if (candidate.type !== "message" || !candidate.message) return;
  const usage = usageFromAssistantMessage(candidate.message);
  if (!usage) return;
  accumulator.found = true;
  accumulator.total = addUsageSamples(accumulator.total, usage);
}

interface SessionUsageLineState {
  parts: string[];
  byteLength: number;
  discardUntilNewline: boolean;
}

/** Process decoded text while retaining only the current bounded line. */
function consumeSessionUsageText(
  text: string,
  lineState: SessionUsageLineState,
  accumulator: SessionUsageAccumulator,
): void {
  let start = 0;
  for (;;) {
    const lineEnd = text.indexOf("\n", start);
    const segmentEnd = lineEnd < 0 ? text.length : lineEnd;
    const segment = text.slice(start, segmentEnd);

    if (lineState.discardUntilNewline) {
      if (lineEnd < 0) return;
    } else {
      const segmentBytes = Buffer.byteLength(segment);
      if (
        lineState.byteLength + segmentBytes >
        SESSION_USAGE_MAX_RECORD_BYTES
      ) {
        lineState.parts.length = 0;
        lineState.byteLength = 0;
        lineState.discardUntilNewline = true;
      } else {
        if (segment.length > 0) lineState.parts.push(segment);
        lineState.byteLength += segmentBytes;
      }
    }

    if (lineEnd < 0) return;
    if (!lineState.discardUntilNewline) {
      consumeSessionUsageLine(lineState.parts.join(""), accumulator);
    }
    lineState.parts.length = 0;
    lineState.byteLength = 0;
    lineState.discardUntilNewline = false;
    start = lineEnd + 1;
  }
}

/**
 * Parse token usage from a child Pi's session JSONL file.
 * Reads assistant messages with `usage` data and aggregates them while
 * retaining only one bounded incomplete line and one bounded read chunk in memory.
 * Returns zeroUsage() if the file is missing, unparseable, or has no usage data.
 */
export async function parseUsageFromSessionFile(
  sessionFile: string | undefined,
): Promise<Usage> {
  if (!sessionFile) return zeroUsage();
  let handle: FileHandle | undefined;
  try {
    handle = await open(sessionFile, "r");
    const accumulator: SessionUsageAccumulator = {
      total: zeroUsage(),
      found: false,
    };
    const lineState: SessionUsageLineState = {
      parts: [],
      byteLength: 0,
      discardUntilNewline: false,
    };
    const decoder = new StringDecoder("utf8");
    const buffer = Buffer.allocUnsafe(SESSION_USAGE_READ_CHUNK_BYTES);
    const fileSize = (await handle.stat()).size;
    let position = 0;
    while (position < fileSize) {
      const length = Math.min(buffer.byteLength, fileSize - position);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      consumeSessionUsageText(
        decoder.write(buffer.subarray(0, bytesRead)),
        lineState,
        accumulator,
      );
    }
    consumeSessionUsageText(decoder.end(), lineState, accumulator);
    if (!lineState.discardUntilNewline && lineState.parts.length > 0) {
      consumeSessionUsageLine(lineState.parts.join(""), accumulator);
    }
    return accumulator.found ? accumulator.total : zeroUsage();
  } catch {
    /* Missing or unreadable session files do not invalidate the terminal result. */
    return zeroUsage();
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        /* The file may already be closed after an interrupted read. */
      }
    }
  }
}

// Recovery is read-only. Pane IDs can be recycled: never send, focus or kill
// using a saved pane reference. The launch wrapper binds the child to a nonce.
async function awaitRecordedChild(
  child: ProcessEvidence,
  signal: AbortSignal,
  started: (turn: string, wrapperHash: string) => void,
): Promise<SubagentResult> {
  const root = join(defaultSpawnTreeSessionRoot(), "subagentura");
  const parent = dirname(child.sessionFile);
  const dir = child.artifactDir;
  const marker = join(dir, ".workflow-started");
  const mismatch = () =>
    new Error(
      "Workflow process identity unavailable or mismatched. Refusing relaunch.",
    );
  if (
    !child.submitted ||
    !child.pane ||
    dirname(parent) !== root ||
    dir !== join(parent, "artifacts", child.childId) ||
    !basename(child.sessionFile).endsWith("-" + child.childId + ".jsonl")
  )
    throw mismatch();
  const art = {
    id: child.childId,
    dir,
    statusFile: join(dir, "events.ndjson"),
    outputFile: join(dir, "output.md"),
  };
  async function readProof() {
    const file = await open(
      marker,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await file.stat({ bigint: true });
      if (!stat.isFile() || stat.size > 128n) throw mismatch();
      const buffer = Buffer.alloc(129);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      // Reject replacement, truncation or mutation during the descriptor read.
      const current = await lstat(marker, { bigint: true });
      if (
        current.dev !== stat.dev ||
        current.ino !== stat.ino ||
        current.ctimeNs !== stat.ctimeNs ||
        current.size !== stat.size ||
        bytesRead !== Number(stat.size) ||
        !bytesRead ||
        buffer[bytesRead - 1] !== 10
      )
        throw mismatch();
      const bytes = buffer.subarray(0, bytesRead);
      if (
        bytes.indexOf(10) !== bytesRead - 1 ||
        bytes.includes(0) ||
        bytes.includes(13)
      )
        throw mismatch();
      return {
        text: bytes.toString("utf8"),
        hash: createHash("sha256").update(bytes).digest("hex"),
      };
    } finally {
      await file.close();
    }
  }
  let cursor: ArtifactEventCursor = { offset: 0 };
  let turn: string | undefined,
    misses = 0,
    wrapperPid: number | undefined,
    wrapperStart: string | undefined;
  for (;;) {
    signal.throwIfAborted();
    for (const folder of [root, parent, dirname(dir), dir])
      if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory())
        throw mismatch();
    for (const path of [art.statusFile, child.sessionFile]) {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat && !stat.isFile()) throw mismatch();
    }
    const proof = lstatSync(marker, { throwIfNoEntry: false });
    if (!proof && (child.wrapperHash || wrapperPid)) throw mismatch();
    let alive = false;
    if (proof) {
      if (!proof.isFile() || proof.size > 128) throw mismatch();
      const { text, hash } = await readProof();
      if (child.wrapperHash && child.wrapperHash !== hash) throw mismatch();
      const [nonce, pid, ...fields] = text.trim().split(" ");
      if (
        nonce !== child.nonce ||
        (wrapperStart !== undefined && fields.join(" ") !== wrapperStart) ||
        !/^\d+$/.test(pid) ||
        Number(pid) < 1 ||
        Number(pid) > 2147483647 ||
        (wrapperPid && wrapperPid !== Number(pid))
      )
        throw mismatch();
      wrapperPid = Number(pid);
      wrapperStart = fields.join(" ");
      let completion:
        | Extract<SubagentEvent, { type: "completion" }>
        | undefined;
      if (
        cursor.offset &&
        !lstatSync(art.statusFile, { throwIfNoEntry: false })
      )
        throw mismatch();
      cursor = await scanArtifactEventLog(
        art,
        cursor,
        (batch) => {
          if (batch.issues.length) throw mismatch();
          for (const { event } of batch.records) {
            if (event.type === "turn_started") {
              if (turn !== undefined)
                throw new Error("Ambiguous process turn history.");
              turn = event.turnId;
              started(turn, hash);
            } else if (event.type === "completion") {
              if (!turn || event.turnId !== turn || completion)
                throw new Error("Mismatched process turn.");
              completion = event;
            }
          }
        },
        { continueReading: () => !signal.aborted },
      );
      signal.throwIfAborted();
      if (completion) {
        const usage = await parseUsageFromSessionFile(child.sessionFile);
        if ((await readProof()).hash !== hash) throw mismatch();
        // The parent can publish cancellation before best-effort pane teardown.
        // Its intent alone cannot certify that the original child stopped.
        if (completion.source === "parent")
          throw Object.assign(
            new Error(
              "Process stop unconfirmed after parent cancellation. Inspect the original child.",
            ),
            { usage },
          );
        if (
          completion.outcome === "error" ||
          completion.outcome === "cancelled"
        ) {
          const result: SubagentResult = {
            output: "",
            usage,
            isError: true,
            errorMessage: completion.outcome,
          };
          terminalFailures.set(result, completion.outcome);
          return result;
        }
        const output = completion.output
          ? await readArtifactCompletionSnapshot(art, completion)
          : null;
        if (completion.outputError || output === null)
          throw Object.assign(
            new Error("Recorded process has no verified successful output."),
            { usage },
          );
        return { output, usage, isError: false };
      }
      try {
        if (wrapperStart?.trim()) {
          const probe = await promisify(execFile)(
            "/bin/ps",
            ["-p", String(wrapperPid), "-o", "lstart="],
            {
              env: { TZ: "UTC0", LC_ALL: "C" },
              timeout: 1000,
              maxBuffer: 1024,
              signal,
            },
          );
          alive = probe.stdout.trim() === wrapperStart.trim();
        }
      } catch {
        /* bounded grace for late events */
      }
    }
    if (alive) misses = 0;
    else if (++misses >= INTERACTIVE_DEAD_GRACE_TICKS) {
      const usage = wrapperPid
        ? await parseUsageFromSessionFile(child.sessionFile)
        : undefined;
      throw Object.assign(
        new Error(
          "Process identity or completion unconfirmed. Refusing relaunch.",
        ),
        { usage },
      );
    }
    await sleep(INTERACTIVE_POLL_MS, undefined, { signal });
  }
}

interface InteractiveResultEventCursor {
  scan: ArtifactEventCursor;
  activeTurnId?: string;
  sawTurnStart: boolean;
  terminal: TurnTerminalEvent | null;
}

function foldInteractiveResultEvent(
  cursor: InteractiveResultEventCursor,
  event: SubagentEvent,
): void {
  if (event.type === "turn_started") {
    cursor.sawTurnStart = true;
    cursor.activeTurnId = event.turnId;
    cursor.terminal = null;
    return;
  }
  if (cursor.sawTurnStart) {
    if (event.type === "completion" && event.turnId === cursor.activeTurnId) {
      cursor.terminal = event;
    }
    return;
  }
  if (isTurnTerminal(event)) cursor.terminal = event;
}

async function readCurrentTurnTerminal(
  art: SubagentArtifact,
  cursor: InteractiveResultEventCursor,
  continueReading: () => boolean,
): Promise<TurnTerminalEvent | null> {
  let unreadable = false;
  cursor.scan = await scanArtifactEventLog(
    art,
    cursor.scan,
    ({ reset, records, issues }) => {
      if (reset) {
        cursor.activeTurnId = undefined;
        cursor.sawTurnStart = false;
        cursor.terminal = null;
      }
      if (issues.some(({ kind }) => kind === "artifact_unreadable")) {
        unreadable = true;
        return false;
      }
      for (const { event } of records)
        foldInteractiveResultEvent(cursor, event);
    },
    { rewindOnReplacement: true, continueReading },
  );
  return unreadable ? null : cursor.terminal;
}

function requestInteractiveCancellation(
  state: InteractiveSubagentState,
  onCancellationSnapshot:
    | ((receipt: CancellationSnapshotReceipt) => void)
    | undefined,
): void {
  try {
    const cancelled = cancelInteractiveSubagent(state.id, "workflow", state);
    if (cancelled?.cancellationSnapshot) {
      onCancellationSnapshot?.(cancelled.cancellationSnapshot);
    }
  } catch {
    /* best effort */
  }
}

function abortedInteractiveResult(usage: Usage): SubagentResult {
  return {
    isError: true,
    output: "",
    usage,
    errorMessage: "aborted",
  };
}
function reportMuxProbeRuntimeFailure(
  state: InteractiveSubagentState,
  telemetry: TelemetrySession | undefined,
): void {
  if (
    !telemetry ||
    !telemetry.enabled ||
    !telemetry.active ||
    !state.telemetryEligible ||
    state.telemetryCorrelationId !== telemetry.correlationId
  ) {
    return;
  }
  const episodeId = beginRuntimeFailureEpisode(state.artifactDir, "mux_probe");
  if (episodeId === undefined) return;
  captureTelemetry(
    telemetry,
    {
      event: "runtime_failure",
      error_category: "mux",
      error_stage: "polling",
      failure_kind: "mux_probe",
      execution: "interactive",
      mux: state.mux,
      reporter: "workflow_waiter",
      impact: "blocked",
    },
    { dedupeKey: runtimeFailureDedupeKey("mux_probe", episodeId) },
  );
}

/**
 * Await a process-backed sub-agent's owned terminal artifact event, then read the
 * matching immutable `outputs/<eventId>.md` snapshot by turnId. Honors abort and
 * dead-pane detection.
 */
export async function awaitInteractiveResult(
  state: InteractiveSubagentState,
  signal: AbortSignal | undefined,
  pollMs = INTERACTIVE_POLL_MS,
  onCancellationSnapshot?: (receipt: CancellationSnapshotReceipt) => void,
  telemetry?: TelemetrySession,
): Promise<SubagentResult> {
  const art = artifactFor(state);
  let deadTicks = 0;
  let muxProbeFailureTicks = 0;
  const eventCursor: InteractiveResultEventCursor = {
    scan: { offset: 0 },
    sawTurnStart: false,
    terminal: null,
  };
  const owner = state.sessionOwner ?? state.supervisorOwner;
  const artifactDir = state.artifactDir;
  const ownerIsCurrent = () =>
    state.artifactDir === artifactDir &&
    (!owner ||
      resolveLiveSessionScope(owner)?.interactiveStates.get(state.id) ===
        state);
  const continueReading = () => !signal?.aborted && ownerIsCurrent();
  let cancellationRequested = false;
  const requestCancellationOnce = () => {
    if (cancellationRequested || !ownerIsCurrent()) return;
    cancellationRequested = true;
    requestInteractiveCancellation(state, onCancellationSnapshot);
  };
  const onAbort = () => requestCancellationOnce();
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  try {
    for (;;) {
      let terminal: TurnTerminalEvent | null;
      if (!continueReading()) {
        if (signal?.aborted) requestCancellationOnce();
        const cancellationUsage = await parseUsageFromSessionFile(
          state.sessionFile,
        );
        return abortedInteractiveResult(cancellationUsage);
      }
      terminal = await readCurrentTurnTerminal(
        art,
        eventCursor,
        continueReading,
      );
      if (!continueReading()) continue;
      if (terminal) {
        const usage = await parseUsageFromSessionFile(state.sessionFile);
        if (!continueReading()) {
          if (signal?.aborted) requestCancellationOnce();
          return abortedInteractiveResult(usage);
        }
        const output =
          terminal.outcome === "done" && terminal.outputError
            ? null
            : await readArtifactCompletionSnapshot(art, terminal);
        if (!continueReading()) {
          if (signal?.aborted) requestCancellationOnce();
          return abortedInteractiveResult(usage);
        }
        switch (terminal.outcome) {
          case "done": {
            if (terminal.outputError) {
              const errorMessage =
                terminal.outputError.code === "output_too_large"
                  ? `Output omitted: ${terminal.outputError.bytes} bytes exceeds the ${terminal.outputError.maxBytes}-byte snapshot limit.`
                  : terminal.outputError.message;
              return {
                isError: true,
                output: "(no output)",
                usage,
                errorMessage,
              };
            }
            if (terminal.output && output === null) {
              return {
                isError: true,
                output: "(no output)",
                usage,
                errorMessage:
                  "Could not read or verify the recorded output snapshot.",
              };
            }
            return {
              isError: false,
              output: output ?? "(no output)",
              usage,
              ...(state.model !== undefined ? { model: state.model } : {}),
            };
          }
          case "error":
          case "cancelled": {
            const result: SubagentResult = {
              isError: true,
              output: output ?? "(no output)",
              usage,
              errorMessage:
                terminal.errorMessage ??
                terminal.message ??
                `interactive sub-agent ${terminal.outcome}`,
            };
            if (terminal.source !== "parent")
              terminalFailures.set(result, terminal.outcome);
            return result;
          }
          default:
            return assertNever(terminal.outcome);
        }
      }
      // A dead pane is only confirmed by a successful probe. Probe failures are
      // unknown and must not be turned into a fabricated process exit.
      let liveness: PaneLiveness = "unknown";
      try {
        liveness = await getInteractivePaneLivenessAsync(state);
      } catch {
        liveness = "unknown";
      }
      if (!continueReading()) continue;
      if (liveness === "dead") {
        clearRuntimeFailureEpisode(state.artifactDir, "mux_probe");
        deadTicks++;
        muxProbeFailureTicks = 0;
        debugLog("warn", "interactive_dead_pane", {
          deadTicks,
          graceLimit: INTERACTIVE_DEAD_GRACE_TICKS,
        });
        if (deadTicks >= INTERACTIVE_DEAD_GRACE_TICKS) {
          const output = "(no output)";
          const usage = await parseUsageFromSessionFile(state.sessionFile);
          if (!continueReading()) {
            if (signal?.aborted) requestCancellationOnce();
            return abortedInteractiveResult(usage);
          }
          return {
            isError: true,
            output,
            usage,
            errorMessage: "interactive sub-agent pane exited before completing",
          };
        }
      } else if (liveness === "unknown") {
        deadTicks = 0;
        muxProbeFailureTicks++;
        debugLog("warn", "interactive_mux_probe_unknown", {
          probeFailureTicks: muxProbeFailureTicks,
          graceLimit: INTERACTIVE_DEAD_GRACE_TICKS,
        });
        if (muxProbeFailureTicks >= INTERACTIVE_DEAD_GRACE_TICKS) {
          const output = "(no output)";
          const usage = await parseUsageFromSessionFile(state.sessionFile);
          if (!continueReading()) {
            if (signal?.aborted) requestCancellationOnce();
            return abortedInteractiveResult(usage);
          }
          reportMuxProbeRuntimeFailure(state, telemetry);

          return attachWorkflowFailure(
            {
              isError: true,
              output,
              usage,
              errorMessage: "interactive sub-agent pane liveness unavailable",
            },
            {
              errorCategory: "mux",
              errorStage: "polling",
              runtimeFailureKind: "mux_probe",
            },
          );
        }
      } else {
        deadTicks = 0;
        muxProbeFailureTicks = 0;
        clearRuntimeFailureEpisode(state.artifactDir, "mux_probe");
      }
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", finish);
          resolve();
        };
        const timer = setTimeout(finish, pollMs);
        signal?.addEventListener("abort", finish, { once: true });
        if (signal?.aborted) finish();
      });
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}
