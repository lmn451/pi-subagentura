/** Session lifecycle handlers and interactive poller setup.

 * Extracted from src/subagent.ts so the extension entrypoint can stay focused
 * on registration and public exports.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { setTimeout as delay } from "node:timers/promises";
import {
  deleteInteractiveStatesFile,
  hasPersistedTelemetryField,
  loadInteractiveRecoverySnapshot,
  removeInteractiveState,
  updateInteractiveStates,
  updatePersistedTelemetrySession,
} from "./artifact";
import {
  updateRunningSubagentFooter,
  clearSessionScopeUiContributions,
  pollArtifactChanges,
} from "./artifact-poller";
import { flushDeliveries } from "./delivery";
import { debugLog, removeInProcessJob } from "./helpers";
import { snapshotInProcessSession } from "./cancellation-snapshots";
import {
  clearCompletionCoordinator,
  completionLatencyForIds,
  flushCompletionManifests,
  markCompletionHumanInput,
  markCompletionTurnStarting,
  prepareCompletionManifest,
  prepareCompletionRecovery,
  registerCompletionCoordinator,
  retireSessionScopedCompletions,
  sealCompletionGroups,
  settleCompletionParentTurn,
} from "./completion-coordinator";
import {
  createRootSpawnTreeContext,
  parseSpawnTreeContext,
  releaseRuntimeSpawnTreeContext,
  retireLineageBootstraps,
  type ParsedSpawnTreeContext,
} from "./spawn-tree-context";
import { rehydrateInteractiveSubagents } from "./rehydrate";
import {
  deleteOrchestratorRoutingFile,
  validateOrchestratorRoutingRecovery,
} from "./orchestrator-routing";
import {
  cancelInteractiveSubagentByState,
  removeInteractiveSubagentState,
  type InteractiveSubagentState,
} from "./interactive-tmux";
import { cleanupWorkflowJobsForOwner } from "./workflow-jobs";
import {
  advanceSessionScopeGeneration,
  createSessionScope,
  getStartedSessionScopes,
  registerSessionScope,
  removeSessionScope,
  resolveLiveSessionScope,
  sessionOwner,
  type SessionOwnerToken,
  type SessionScope,
} from "./session-scope";
import { closeActiveInteractiveSupervisor } from "./interactive-supervisor-ui";
import {
  clearCompletionTurnWake,
  isOrchestratorMode,
  isOrchestratorV2Enabled,
  markCompletionTurnWakeStarted,
  recoverCompletionTurnWakes,
  settleCompletionTurnWake,
} from "./completion-turn";
import {
  emitExtensionSettingsRegistration,
  isOrchestratorSplitEnabled,
  isTelemetryEnabled,
  readExtensionSettings,
} from "./settings";
import { detectEnvironment, type EnvironmentSnapshot } from "./environment";
import { assertNever } from "./assert-never";
import {
  resolveCurrentMuxContextAsync,
  type CurrentMuxContext,
} from "./multiplexer-current-context";
import {
  captureTelemetry,
  createTelemetrySession,
  manifestDeliveryDedupeKey,
  retireTelemetrySession,
  resolveTelemetryMode,
  type TelemetryTerminalReason,
  type TelemetrySession,
  resolveTelemetryTrafficOrigin,
  TELEMETRY_ORIGIN_ENV,
} from "./telemetry";

function getGlobalState() {
  return typeof global !== "undefined" ? global : globalThis;
}

function logSessionError(event: string, error: unknown): void {
  const message =
    error instanceof Error ? (error.stack ?? error.message) : String(error);
  debugLog("error", event, { error: message });
}

function captureRootSessionStarted(
  telemetry: TelemetrySession,
  environment: EnvironmentSnapshot,
): void {
  if (!telemetry.enabled || telemetry.trafficOrigin === "test") return;
  captureTelemetry(telemetry, {
    event: "session_started",
    session_host: environment.telemetryHost,
    parent_mux: environment.parentMux,
    terminal_program: environment.terminalProgram,
  });
}

function recordPreparedManifest(
  scope: SessionScope,
  message: { details?: { completionIds?: string[] } },
): void {
  const completionIds = message.details?.completionIds ?? [];
  if (completionIds.length === 0) return;
  const deliveryLatencyMs = completionLatencyForIds(
    completionIds,
    sessionOwner(scope),
  );
  // The completion coordinator emits the same event for the same manifest.
  // Both sites must resolve the live scope the same way, or the shared dedupe
  // key lands in two different key sets and one delivery is counted twice.
  captureTelemetry(
    resolveLiveSessionScope(sessionOwner(scope))?.telemetry,
    {
      event: "completion_delivered",
      delivery: "manifest",
      count: completionIds.length,
      ...(deliveryLatencyMs === undefined
        ? {}
        : { delivery_latency_ms: deliveryLatencyMs }),
    },
    { dedupeKey: manifestDeliveryDedupeKey(completionIds) },
  );
}

function isInMemoryWorkflowPane(state: InteractiveSubagentState): boolean {
  return (
    state.completionOwner === "workflow" ||
    state.workflowResultConsumed === true
  );
}

function ensureInteractivePoller(globalState: any): void {
  if (globalState.__piSubagenturaInteractivePollerHandle) return;
  const handle = setInterval(() => {
    for (const scope of getStartedSessionScopes()) {
      const owner = sessionOwner(scope);
      void pollArtifactChanges(scope.pi, owner).catch((error) => {
        logSessionError("artifact_poll_failed", error);
      });
    }
  }, 5000);
  handle.unref?.();
  globalState.__piSubagenturaInteractivePollerHandle = handle;
}

function sessionIdForScope(
  scope: SessionScope,
  fallbackManager?: ExtensionContext["sessionManager"],
): string | undefined {
  try {
    return (scope.sessionManager ?? fallbackManager)?.getSessionId?.();
  } catch {
    return undefined;
  }
}

function snapshotOwnedJobs(
  scope: SessionScope,
  sessionId: string | undefined,
  cwd: string | undefined,
  reason: string,
): void {
  for (const job of scope.inProcessJobs.values()) {
    if (job.status !== "running") continue;
    const cancellation = {
      source: "session_shutdown" as const,
      initiator: sessionId,
      reason,
    };
    job.cancellation = { ...cancellation, at: Date.now() };
    job.cancellationSnapshot = snapshotInProcessSession({
      kind: "in-process",
      jobId: job.id,
      session: job.session,
      cwd: job.cwd ?? cwd ?? process.cwd(),
      parentSessionId: sessionId,
      model: job.modelLabel,
      activeTool: job.liveStatus?.activeTool,
      partialOutput: job.liveStatus?.output,
      startedAt: job.startedAt,
      source: "session_shutdown",
      initiator: cancellation.initiator,
      reason: cancellation.reason,
    });
  }
}

function cancellationLifecycleReason(reason: string | undefined) {
  switch (reason) {
    case "startup":
    case "reload":
    case "resume":
    case "quit":
    case "new":
    case "fork":
      return reason;
    default:
      return "unknown" as const;
  }
}

function lifecycleCancellationTerminalReason(
  state: InteractiveSubagentState,
  lifecycleOrigin: "session_start" | "session_shutdown",
  sessionReason: string | undefined,
): TelemetryTerminalReason {
  if (sessionReason === "new" || sessionReason === "fork") {
    return "fresh_session";
  }
  if (lifecycleOrigin === "session_shutdown") {
    return "session_shutdown";
  }
  switch (state.cancellationSnapshot?.source) {
    case "session_shutdown":
      return "session_shutdown";
    case "cancel_interactive_subagent":
    case "cancel_subagent":
    case "cancel_all":
      return "explicit_cancel";
    case "signal":
    case "workflow":
    case "supervisor":
      return "parent_cancelled";
    default:
      return state.lifecycle?.parentCancelled === true ||
        state.lifecycle?.completionSource === "parent"
        ? "parent_cancelled"
        : lifecycleOrigin === "session_start"
          ? "session_shutdown"
          : "unknown";
  }
}

function captureInteractiveLifecycleCancellation(
  scope: SessionScope,
  state: InteractiveSubagentState,
  lifecycleOrigin: "session_start" | "session_shutdown",
  sessionReason: string | undefined,
): void {
  const telemetry = scope.telemetry;
  const turnId = state.telemetryActiveTurnId;
  if (
    !turnId ||
    !telemetry ||
    state.telemetryCorrelationId !== telemetry.correlationId
  ) {
    return;
  }
  const terminalReason = lifecycleCancellationTerminalReason(
    state,
    lifecycleOrigin,
    sessionReason,
  );
  const turnStartedAt = state.telemetryTurnStartedAt;
  const messageTurnId = state.telemetryMessageTurnId;
  const messageCount =
    state.telemetryTurnMessageCounts?.get(turnId) ??
    (messageTurnId === undefined
      ? undefined
      : state.telemetryTurnMessageCounts?.get(messageTurnId));
  state.telemetryActiveTurnId = undefined;
  state.telemetryTurnStartedAt = undefined;
  state.telemetryTurnMessageCounts?.delete(turnId);
  if (messageTurnId !== undefined && messageTurnId !== turnId) {
    state.telemetryTurnMessageCounts?.delete(messageTurnId);
  }
  state.telemetryMessageTurnId = undefined;
  try {
    updateInteractiveStates(state.cwd, [
      {
        id: state.id,
        update: (entry) => {
          if (
            entry.telemetry?.correlationId !== telemetry.correlationId ||
            entry.telemetry.activeTurnId !== turnId
          ) {
            return;
          }
          delete entry.telemetry.activeTurnId;
          delete entry.telemetry.turnStartedAt;
          delete entry.telemetry.messageTurnId;
          if (entry.telemetry.messageCounts) {
            delete entry.telemetry.messageCounts[turnId];
            if (messageTurnId !== undefined && messageTurnId !== turnId) {
              delete entry.telemetry.messageCounts[messageTurnId];
            }
            if (Object.keys(entry.telemetry.messageCounts).length === 0) {
              delete entry.telemetry.messageCounts;
            }
          }
        },
      },
    ]);
  } catch {
    /* best effort; lifecycle cleanup must continue if state persistence fails */
  }
  captureTelemetry(
    telemetry,
    {
      event: "task_completed",
      execution: "interactive",
      mux: state.mux,
      unit: "turn",
      invocation_source: state.telemetryInvocationSource ?? "interactive",
      model: state.telemetryModel,
      async: state.telemetryAsync ?? true,
      depth: state.telemetryDepth,
      depth_bucket: state.telemetryDepthBucket ?? "unknown",
      completion_policy: state.telemetryCompletionPolicy ?? "each",
      status: "cancelled",
      terminal_reason: terminalReason,
      // `turnStartedAt` is an event-log `ts`, which the child writes from the
      // same epoch clock, so this subtraction stays in one clock domain. A
      // recovered timestamp from an old run can still be arbitrarily stale;
      // `telemetryDurationMs` drops the result instead of reporting it.
      duration_ms:
        turnStartedAt === undefined ? undefined : Date.now() - turnStartedAt,
      child_conversation_message_count: messageCount,
    },
    {
      allowInactive: true,
      dedupeKey: `task-completed:interactive:${state.id}:${turnId}`,
    },
  );
}

function clearFreshChildLineage(
  scope: SessionScope,
  reason: string | undefined,
): void {
  if (reason !== "new" && reason !== "fork") return;
  if (scope.spawnTreeContext?.role !== "descendant") return;
  retireLineageBootstraps(scope.spawnTreeContext.artifactDir!);
  releaseRuntimeSpawnTreeContext(scope.spawnTreeContext);
  scope.spawnTreeContext = undefined;
}

function cleanupScopeGeneration(
  scope: SessionScope,
  owner: SessionOwnerToken,
  event: { reason?: string } | undefined,
  lifecycleOrigin: "session_start" | "session_shutdown",
  ctx?: ExtensionContext,
): boolean {
  const sessionId = sessionIdForScope(scope, ctx?.sessionManager);
  const reason = `${lifecycleOrigin} (${event?.reason ?? "unknown"})`;
  snapshotOwnedJobs(scope, sessionId, ctx?.cwd, reason);
  cleanupWorkflowJobsForOwner(
    owner,
    event?.reason === "new" || event?.reason === "fork"
      ? "fresh_session"
      : "session_shutdown",
  );

  const destroysStandalonePanes =
    event?.reason === "new" || event?.reason === "fork";
  let stateCleanupComplete = true;
  for (const state of [...scope.interactiveStates.values()]) {
    const destroysPane =
      destroysStandalonePanes || isInMemoryWorkflowPane(state);
    const cancelsActivePane =
      destroysPane &&
      (state.status === "running" ||
        state.status === "idle" ||
        state.status === "unknown" ||
        state.stopUnverified === true);
    if (destroysPane) {
      captureInteractiveLifecycleCancellation(
        scope,
        state,
        lifecycleOrigin,
        event?.reason,
      );
    }
    let stopped = !cancelsActivePane;
    if (cancelsActivePane) {
      try {
        stopped = cancelInteractiveSubagentByState(state, {
          origin: lifecycleOrigin,
          lifecycleReason: cancellationLifecycleReason(event?.reason),
        });
      } catch (error) {
        debugLog("warn", "interactive_lifecycle_cancellation_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (destroysStandalonePanes && !stopped) {
      state.stopUnverified = true;
      try {
        updateInteractiveStates(state.cwd, [
          {
            id: state.id,
            update: (entry) => {
              entry.stopUnverified = true;
            },
          },
        ]);
      } catch {
        stateCleanupComplete = false;
      }
      stateCleanupComplete = false;
      continue;
    }
    removeInteractiveSubagentState(state);
    if (destroysStandalonePanes) retireLineageBootstraps(state.artifactDir);
    if (event?.reason === "new" || event?.reason === "fork") {
      try {
        removeInteractiveState(state.cwd, state.id);
      } catch {
        stateCleanupComplete = false;
      }
    }
  }

  for (const [jobId, job] of [...scope.inProcessJobs]) {
    if (job.status === "running") {
      const cancellation = {
        source: "session_shutdown" as const,
        initiator: sessionId,
        reason,
      };
      try {
        if (job.abort) job.abort.abort(cancellation);
        else void job.session.abort().catch(() => {});
      } catch {
        /* session may already be disposed */
      }
    }
    removeInProcessJob(jobId, owner);
  }
  if (scope.ui) clearSessionScopeUiContributions(scope.ui, owner);
  return stateCleanupComplete;
}

const STARTUP_MUX_PREFIX =
  "Native mux at session start (advisory, not launch authority):";
const FRESH_MUX_CHECK = "Use get_current_pane_activity for a fresh check.";
// Covers ancestry and the longest existing probe (two sequential cmux requests).
const STARTUP_MUX_TIMEOUT_MS = 4_500;

function startupMuxGuidance(context: CurrentMuxContext): string | undefined {
  switch (context.kind) {
    case "absent":
      return undefined;
    case "unavailable":
      return `${STARTUP_MUX_PREFIX} Detected mux candidates: ${context.candidates.join(", ")}. Ownership not verified. ${FRESH_MUX_CHECK}`;
    case "ready": {
      const { mux, paneId } = context.target;
      // Share only a bounded pane token, not sockets, session names, or output.
      const pane =
        paneId.length > 0 &&
        paneId.length <= 128 &&
        !/[^A-Za-z0-9_.:%-]/.test(paneId)
          ? `Pane: ${paneId}.`
          : "Pane identifier omitted.";
      return `${STARTUP_MUX_PREFIX} Verified mux: ${mux}. ${pane} Focus: unknown. ${FRESH_MUX_CHECK}`;
    }
    default:
      return assertNever(context);
  }
}

interface StartupMuxObservation {
  text?: string;
  retire(): void;
}

function observeStartupMux(): StartupMuxObservation {
  const controller = new AbortController();
  const { signal } = controller;
  const deadline = performance.now() + STARTUP_MUX_TIMEOUT_MS;
  const observation: StartupMuxObservation = {
    text: `${STARTUP_MUX_PREFIX} Ownership check pending. ${FRESH_MUX_CHECK}`,
    retire() {
      clearTimeout(timer);
      controller.abort();
    },
  };
  const expire = () => {
    observation.text = `${STARTUP_MUX_PREFIX} Ownership check timed out. ${FRESH_MUX_CHECK}`;
    observation.retire();
  };
  const timer = setTimeout(expire, STARTUP_MUX_TIMEOUT_MS);
  timer.unref();
  void resolveCurrentMuxContextAsync(undefined, signal)
    .then((context) => {
      if (signal.aborted) return;
      if (performance.now() >= deadline) expire();
      else observation.text = startupMuxGuidance(context);
    })
    .catch(() => {
      if (!signal.aborted)
        observation.text = `${STARTUP_MUX_PREFIX} Ownership not verified. ${FRESH_MUX_CHECK}`;
    })
    .finally(() => clearTimeout(timer));
  return observation;
}

async function restoreCompletionReceipts(
  owner: SessionOwnerToken,
  signal: AbortSignal,
): Promise<boolean> {
  const delays = [50, 250];
  for (let attempt = 0; !signal.aborted; attempt++) {
    try {
      await prepareCompletionRecovery(owner);
      return !signal.aborted;
    } catch (error) {
      if (signal.aborted) return false;
      const retryDelay = delays[attempt];
      if (retryDelay === undefined) {
        logSessionError("completion_receipt_recovery_failed", error);
        return false;
      }
      try {
        await delay(retryDelay, undefined, { signal });
      } catch {
        // A replacement or shutdown cancels the pending retry.
        return false;
      }
    }
  }
  return false;
}

export function registerSessionHandlers(
  pi: ExtensionAPI,
  initialSpawnTreeContext?: ParsedSpawnTreeContext,
  allowRootLineage = true,
  /**
   * Injection seam for the opt-in decision. Production always resolves it from
   * settings; tests override it because `isTelemetryEnabled` is unconditionally
   * false under vitest, which would otherwise leave every enabled-telemetry
   * branch below unreachable.
   */
  resolveTelemetryEnabled: typeof isTelemetryEnabled = isTelemetryEnabled,
  environment: EnvironmentSnapshot = detectEnvironment(),
): SessionScope {
  const scope = createSessionScope(
    pi,
    initialSpawnTreeContext,
    allowRootLineage ? "root" : "child",
    environment,
  );
  const globalState = getGlobalState() as any;
  let startupMux: StartupMuxObservation | undefined;
  let recoveryActivity:
    | {
        controller: AbortController;
        humanInputPending: boolean;
        turnStarting: boolean;
      }
    | undefined;
  let restoreWakeAfterHuman: (() => void) | undefined;
  registerSessionScope(scope);
  registerCompletionCoordinator(pi, scope);
  const flushAfterUiPrompt = (): void => {
    const owner = sessionOwner(scope);
    queueMicrotask(() => {
      if (
        !resolveLiveSessionScope(owner) ||
        scope.uiPromptActive ||
        scope.recoveryPending
      )
        return;
      flushDeliveries(pi, scope.ui, owner);
      flushCompletionManifests(owner);
    });
  };
  pi.on("ui_prompt_start", () => {
    if (scope.lifecycle !== "started") return;
    scope.uiPromptActive = true;
  });
  pi.on("ui_prompt_end", () => {
    if (scope.lifecycle !== "started") return;
    scope.uiPromptActive = false;
    flushAfterUiPrompt();
  });
  pi.on("input", (event) => {
    if (scope.lifecycle === "started" && event.source !== "extension") {
      if (recoveryActivity) recoveryActivity.humanInputPending = true;
      else markCompletionHumanInput(sessionOwner(scope));
    }
    return { action: "continue" as const };
  });
  pi.on("before_agent_start", (event) => {
    if (scope.lifecycle !== "started") return;
    if (recoveryActivity) {
      recoveryActivity.turnStarting = true;
      return;
    }
    const owner = sessionOwner(scope);
    if (event.messageType === "custom") {
      markCompletionTurnWakeStarted(pi, event.message);
    }
    markCompletionTurnStarting(owner);
    const message = prepareCompletionManifest(owner);
    if (message) recordPreparedManifest(scope, message);
    return message ? { message } : undefined;
  });
  pi.on("context_with_system", (event) => {
    const note = startupMux?.text;
    if (scope.lifecycle !== "started" || !note) return;
    const conversation = event.messages.findIndex(
      ({ role }) => role !== "system",
    );
    if (conversation < 0) return;
    // Keep the prompt patches intact, even with a forced prompt. A custom
    // message becomes user content, so it must not replace the latest input.
    return {
      messages: [
        ...event.messages.slice(0, conversation),
        {
          role: "custom",
          customType: "subagentura-startup-mux",
          content: note,
          display: false,
          timestamp: Date.now(),
        },
        ...event.messages.slice(conversation),
      ],
    };
  });
  pi.on("agent_start", () => {
    if (scope.lifecycle !== "started") return;
    scope.parentStreaming = true;
  });
  pi.on("agent_settled", (_event, ctx) => {
    if (scope.lifecycle !== "started") return;
    settleCompletionTurnWake(pi);
    scope.parentStreaming = false;
    const hasPendingMessages = ctx?.hasPendingMessages?.() ?? false;
    if (recoveryActivity) {
      recoveryActivity.turnStarting = false;
      recoveryActivity.humanInputPending = hasPendingMessages;
      return;
    }
    const owner = sessionOwner(scope);
    if (!hasPendingMessages) {
      const restore = restoreWakeAfterHuman;
      restoreWakeAfterHuman = undefined;
      restore?.();
    }
    if (!resolveLiveSessionScope(owner)) return;
    flushDeliveries(pi, scope.ui, owner);
    settleCompletionParentTurn(owner, hasPendingMessages);
  });

  const startSession = async (
    event: SessionStartEvent,
    ctx: ExtensionContext,
  ) => {
    recoveryActivity?.controller.abort();
    scope.recoveryTask = undefined;
    recoveryActivity = undefined;
    restoreWakeAfterHuman = undefined;
    startupMux?.retire();
    startupMux = undefined;
    scope.workflowAdmissionClosed = true;
    if (allowRootLineage) isOrchestratorSplitEnabled(pi);
    if (allowRootLineage) emitExtensionSettingsRegistration(pi);
    // A replacement session must never inherit an old wake request or its
    // watchdog while branch recovery reconstructs durable state.
    clearCompletionTurnWake(pi);
    const recoveryReason =
      event.reason === "startup" ||
      event.reason === "reload" ||
      event.reason === "resume"
        ? event.reason
        : undefined;
    const previousTelemetry = scope.telemetry;
    if (scope.lifecycle === "started") {
      const previousOwner = sessionOwner(scope);
      retireTelemetrySession(scope.telemetry);
      closeActiveInteractiveSupervisor(previousOwner);
      cleanupScopeGeneration(scope, previousOwner, event, "session_start", ctx);
      retireSessionScopedCompletions(
        previousOwner,
        event.reason === "new" || event.reason === "fork",
      );
      clearCompletionCoordinator(previousOwner);
      scope.lifecycle = "shutdown";
    }

    advanceSessionScopeGeneration(scope.id);
    scope.lifecycle = "started";
    const recovery =
      recoveryReason === undefined
        ? undefined
        : {
            controller: new AbortController(),
            humanInputPending: false,
            turnStarting: false,
          };
    recoveryActivity = recovery;
    scope.recoveryPending = recovery !== undefined;
    scope.recoverySignal = recovery?.controller.signal;
    const owner = sessionOwner(scope);
    const isCurrent = () =>
      resolveLiveSessionScope(owner) === scope &&
      !recovery?.controller.signal.aborted;
    scope.uiPromptActive = false;
    scope.ui = ctx.ui;
    scope.cwd = ctx.cwd;
    scope.sessionManager = ctx.sessionManager;
    scope.parentStreaming = false;
    scope.isParentIdle =
      typeof ctx.isIdle === "function" ? ctx.isIdle.bind(ctx) : undefined;
    registerSessionScope(scope);
    if (ctx.mode === "tui" && ctx.hasUI) startupMux = observeStartupMux();
    clearFreshChildLineage(scope, event.reason);
    const sessionId = ctx.sessionManager?.getSessionId?.();
    const orchestratorMode = isOrchestratorMode(pi);
    const orchestratorV2Mode = isOrchestratorV2Enabled(pi);
    const isChild = !allowRootLineage;
    const snapshot = recovery
      ? await loadInteractiveRecoverySnapshot(ctx.cwd)
      : undefined;
    if (!isCurrent()) return;
    const persisted = snapshot?.payload;
    const persistedTelemetry =
      persisted && sessionId && persisted.parent === sessionId
        ? persisted.telemetry
        : undefined;
    const activeSpawnTelemetry =
      scope.spawnTreeContext?.role === "descendant"
        ? {
            correlationId: scope.spawnTreeContext.telemetrySessionId,
            mode: scope.spawnTreeContext.telemetryMode,
            trafficOrigin: scope.spawnTreeContext.telemetryOrigin,
          }
        : undefined;
    const recoveredTelemetry = recoveryReason
      ? previousTelemetry?.correlationId
        ? {
            correlationId: previousTelemetry.correlationId,
            mode: previousTelemetry.mode,
            trafficOrigin: previousTelemetry.trafficOrigin,
          }
        : ((allowRootLineage && persistedTelemetry
            ? {
                ...persistedTelemetry,
                trafficOrigin:
                  persistedTelemetry.trafficOrigin ??
                  resolveTelemetryTrafficOrigin(),
              }
            : undefined) ??
          (activeSpawnTelemetry?.correlationId && activeSpawnTelemetry.mode
            ? activeSpawnTelemetry
            : undefined))
      : undefined;
    const currentTrafficOrigin = resolveTelemetryTrafficOrigin();
    const trafficOrigin =
      process.env[TELEMETRY_ORIGIN_ENV] !== undefined
        ? currentTrafficOrigin
        : (recoveredTelemetry?.trafficOrigin ??
          activeSpawnTelemetry?.trafficOrigin ??
          currentTrafficOrigin);
    const mode =
      recoveredTelemetry?.mode ??
      (isChild
        ? (activeSpawnTelemetry?.mode ?? "straight")
        : resolveTelemetryMode(orchestratorMode, orchestratorV2Mode));
    scope.telemetry = createTelemetrySession(
      resolveTelemetryEnabled(pi, { cwd: ctx.cwd }, (message) =>
        ctx.ui?.notify?.(message, "warning"),
      ),
      mode,
      recoveredTelemetry?.correlationId,
      trafficOrigin,
    );
    if (
      scope.spawnTreeContext?.role === "descendant" &&
      scope.spawnTreeContext.telemetryOrigin !== scope.telemetry.trafficOrigin
    ) {
      scope.spawnTreeContext = parseSpawnTreeContext({
        ...scope.spawnTreeContext,
        telemetryOrigin: scope.telemetry.trafficOrigin,
      });
    }
    if (!isChild && recoveredTelemetry === undefined) {
      captureRootSessionStarted(scope.telemetry, scope.environment);
    }
    // With telemetry off there is nothing to persist, so touching `.pi/`, the
    // state lock, and the state file would make the opt-out observable. The one
    // exception is a correlation an earlier opted-in run left behind: that has
    // to be cleared.
    const nextTelemetry = scope.telemetry.enabled
      ? {
          correlationId: scope.telemetry.correlationId,
          mode: scope.telemetry.mode,
          trafficOrigin: scope.telemetry.trafficOrigin,
        }
      : undefined;
    const telemetryUnchanged =
      nextTelemetry &&
      persistedTelemetry?.correlationId === nextTelemetry.correlationId &&
      persistedTelemetry.mode === nextTelemetry.mode &&
      persistedTelemetry.trafficOrigin === nextTelemetry.trafficOrigin;
    if (
      allowRootLineage &&
      sessionId &&
      !telemetryUnchanged &&
      (nextTelemetry ||
        (snapshot?.hasTelemetryField ?? hasPersistedTelemetryField(ctx.cwd)))
    ) {
      try {
        updatePersistedTelemetrySession(ctx.cwd, sessionId, nextTelemetry);
        if (persisted) persisted.telemetry = nextTelemetry;
      } catch (error) {
        captureTelemetry(scope.telemetry, {
          event: "session_setup_failed",
          failure_stage: "telemetry_persistence",
        });
        logSessionError("telemetry_session_persist_failed", error);
      }
    }
    if (
      allowRootLineage &&
      sessionId &&
      scope.spawnTreeContext?.role !== "descendant"
    ) {
      const maxDepth = readExtensionSettings(pi, { cwd: ctx.cwd }, (message) =>
        ctx.ui?.notify?.(message, "warning"),
      ).maxDepth;
      scope.spawnTreeContext = createRootSpawnTreeContext(
        sessionId,
        undefined,
        orchestratorMode,
        orchestratorV2Mode,
        maxDepth,
        scope.telemetry.enabled ? scope.telemetry.correlationId : undefined,
        scope.telemetry.mode,
        scope.telemetry.trafficOrigin,
        isOrchestratorSplitEnabled(pi),
      );
    }
    const hasFooterIdentity =
      orchestratorMode || scope.spawnTreeContext?.orchestratorMode === true;
    if (scope.ui && hasFooterIdentity) {
      updateRunningSubagentFooter(scope.ui, sessionOwner(scope));
    }
    if (recoveryReason && recovery) {
      let recoveryCounts = {
        total: 0,
        recovered: 0,
        alive: 0,
        terminal: 0,
        unknown: 0,
      };
      if (allowRootLineage) {
        try {
          // Tools reload on demand; startup only validates persistence so the
          // routing overlay never becomes a second runtime registry or cache.
          await validateOrchestratorRoutingRecovery(ctx.cwd);
        } catch (error) {
          if (!isCurrent()) return;
          captureTelemetry(scope.telemetry, {
            event: "session_setup_failed",
            failure_stage: "routing_recovery",
          });
          logSessionError("orchestrator_routing_recovery_failed", error);
        }
      }
      if (!isCurrent()) return;
      try {
        recoveryCounts = await rehydrateInteractiveSubagents(
          ctx.cwd,
          sessionId,
          () => ctx.sessionManager?.getEntries?.() ?? [],
          scope,
          { payload: persisted ?? null, signal: recovery.controller.signal },
        );
      } catch (error) {
        if (!isCurrent()) return;
        captureTelemetry(scope.telemetry, {
          event: "session_setup_failed",
          failure_stage: "state_recovery",
        });
        throw error;
      }
      if (!isCurrent()) return;
      captureTelemetry(scope.telemetry, {
        event: "session_recovered",
        reason: recoveryReason,
        total_count: recoveryCounts.recovered,
        alive_count: recoveryCounts.alive,
        terminal_count: recoveryCounts.terminal,
        unknown_count: recoveryCounts.unknown,
      });
      sealCompletionGroups(owner);
      const ready = await restoreCompletionReceipts(
        owner,
        recovery.controller.signal,
      );
      if (!isCurrent()) return;
      if (!ready) {
        ctx.ui?.notify?.(
          "Sub-agent recovery could not verify result receipts. Fix storage and reload to retry.",
          "warning",
        );
        return;
      }
      if (recovery.humanInputPending) markCompletionHumanInput(owner);
      if (recovery.turnStarting) markCompletionTurnStarting(owner);
      restoreWakeAfterHuman = () => {
        if (!isCurrent()) return;
        try {
          recoverCompletionTurnWakes(
            pi,
            ctx.sessionManager?.getBranch?.() ?? [],
          );
        } catch (error) {
          captureTelemetry(scope.telemetry, {
            event: "session_setup_failed",
            failure_stage: "wake_recovery",
          });
          logSessionError("orchestratorv2_wake_recovery_failed", error);
        }
      };
    }
    ensureInteractivePoller(globalState);
    recoveryActivity = undefined;
    scope.recoveryPending = false;
    scope.recoverySignal = undefined;
    scope.workflowAdmissionClosed = false;
    if (
      recovery &&
      !recovery.humanInputPending &&
      !recovery.turnStarting &&
      !scope.parentStreaming
    ) {
      const restore = restoreWakeAfterHuman;
      restoreWakeAfterHuman = undefined;
      restore?.();
    }
  };

  pi.on("session_start", (event, ctx) => {
    const task = startSession(event, ctx);
    if (!scope.recoveryPending) return task;
    const owner = sessionOwner(scope);
    // Pi waits for session_start before enabling input, including on reload.
    scope.recoveryTask = task.catch((error: unknown) => {
      if (resolveLiveSessionScope(owner) !== scope) return;
      logSessionError("session_recovery_failed", error);
      try {
        ctx.ui?.notify?.(
          "Sub-agent recovery failed. Reload to retry.",
          "warning",
        );
      } catch (notificationError) {
        logSessionError(
          "session_recovery_notification_failed",
          notificationError,
        );
      }
    });
  });

  const finishSessionShutdown = (
    event: { reason?: string } | undefined,
    ctx: ExtensionContext | undefined,
  ): void => {
    if (scope.lifecycle !== "started") return;
    recoveryActivity?.controller.abort();
    recoveryActivity = undefined;
    scope.recoveryTask = undefined;
    scope.recoverySignal = undefined;
    restoreWakeAfterHuman = undefined;
    startupMux?.retire();
    startupMux = undefined;
    scope.workflowAdmissionClosed = true;

    const owner = sessionOwner(scope);
    retireTelemetrySession(scope.telemetry);
    closeActiveInteractiveSupervisor(owner);
    const stateCleanupComplete = cleanupScopeGeneration(
      scope,
      owner,
      event,
      "session_shutdown",
      ctx,
    );
    clearFreshChildLineage(scope, event?.reason);
    retireSessionScopedCompletions(
      owner,
      event?.reason === "new" || event?.reason === "fork",
    );
    clearCompletionCoordinator(owner);
    scope.parentStreaming = false;
    scope.uiPromptActive = false;
    scope.isParentIdle = undefined;
    clearCompletionTurnWake(pi);
    scope.lifecycle = "shutdown";
    advanceSessionScopeGeneration(scope.id);
    removeSessionScope(scope.id);

    const remainingScopes = getStartedSessionScopes();
    if (remainingScopes.length > 0) return;

    const handle = globalState.__piSubagenturaInteractivePollerHandle;
    if (handle) {
      try {
        clearInterval(handle);
      } catch {
        /* defensive */
      }
      globalState.__piSubagenturaInteractivePollerHandle = undefined;
    }

    if (event?.reason === "new" && ctx?.cwd) {
      try {
        // recoveryTask absorbs errors; pending stays true when rows were not verified.
        if (stateCleanupComplete && !scope.recoveryPending) {
          deleteInteractiveStatesFile(ctx.cwd);
        }
        deleteOrchestratorRoutingFile(ctx.cwd);
      } catch {
        /* best effort */
      }
    }
  };
  pi.on("session_shutdown", (event, ctx) => {
    if (scope.lifecycle !== "started") return;
    const fresh = event?.reason === "new" || event?.reason === "fork";
    const recoveryTask =
      fresh && scope.recoveryPending ? scope.recoveryTask : undefined;
    // Keep the outgoing generation live until rehydrate has built its cleanup inventory.
    if (recoveryTask) {
      return recoveryTask.then(() => finishSessionShutdown(event, ctx));
    }
    finishSessionShutdown(event, ctx);
  });

  return scope;
}
