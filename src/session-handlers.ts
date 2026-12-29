import { recoverWorkflowNotices } from "./workflow-delivery";
import {
  recentCheckpointIds,
  workflowRecoveryNote,
} from "./workflow-checkpoint";
import { resumeWorkflows } from "./workflow-reload";
/** Session lifecycle handlers and interactive poller setup.

 * Extracted from src/subagent.ts so the extension entrypoint can stay focused
 * on registration and public exports.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  hasPersistedTelemetryField,
  loadInteractiveStates,
  removeInteractiveState,
  updateInteractiveStates,
  updatePersistedTelemetrySession,
  removeEmptyInteractiveStatesFile,
  readPendingCancellationWriteId,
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
import { loadOrchestratorRoutingMetadata } from "./orchestrator-routing";
import {
  cancelInteractiveSubagentByState,
  removeInteractiveSubagentState,
  type InteractiveSubagentState,
  getInteractivePaneLiveness,
} from "./interactive-tmux";
import { cleanupWorkflowJobsForOwner } from "./workflow-jobs";
import {
  advanceSessionScopeGeneration,
  createSessionScope,
  getStartedSessionScopes,
  registerSessionScope,
  removeSessionScope,
  resolveLiveSessionScope,
  parentBranchEntries,
  sessionOwner,
  type SessionOwnerToken,
  type SessionScope,
} from "./session-scope";
import { startSplitTurn } from "./split-request";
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
import { hasPendingStopFence } from "./pending-stop-fence";
import { getMux } from "./multiplexer";
import * as ssh from "./ssh";
import {
  resetOwnedChild,
  settleLaunches,
  unresolvedLaunches,
} from "./owned-reset";

type PollerState = typeof globalThis & {
  __piSubagenturaInteractivePollerHandle?: ReturnType<typeof setInterval>;
  __piSubagenturaSshWarnings?: Map<string, string[]>;
  __piSubagenturaResetWarnings?: Map<string, string[]>;
};

function getGlobalState(): PollerState {
  return typeof global !== "undefined" ? global : globalThis;
}

// Pi clears the outgoing TUI before binding the replacement extension.
// Share warnings only across that exact persisted transition, never by cwd.
function sshTransition(reason?: string, from?: string, to?: string) {
  return (reason === "new" || reason === "fork") && from && to
    ? JSON.stringify([reason, from, to])
    : undefined;
}

function warnSshCleanup(ctx: ExtensionContext | undefined, ids: string[]) {
  try {
    ctx?.ui?.notify?.(
      `SSH cleanup not confirmed for ${ids.join(", ")}. Resume the original session to check and retry.`,
      "warning",
    );
  } catch {
    /* A retired UI must not interrupt session replacement. */
  }
}

function warnReset(ctx: ExtensionContext | undefined, ids: string[]) {
  try {
    ctx?.ui?.notify?.(
      `Interactive cleanup not confirmed for ${ids.join(", ")}. Resume the original session to check and retry.`,
      "warning",
    );
  } catch {
    debugLog("warn", "owned_reset_warning_failed");
  }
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

function ensureInteractivePoller(globalState: PollerState): void {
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
  event: { reason?: string; targetSessionFile?: string } | undefined,
  lifecycleOrigin: "session_start" | "session_shutdown",
  ctx?: ExtensionContext,
): Promise<void> | undefined {
  const remoteStops: Promise<void>[] = [];
  const sessionId = sessionIdForScope(scope, ctx?.sessionManager);
  const localWarnings: string[] = [];
  const reset = event?.reason === "new";
  if (reset) scope.drainingChildren = true;
  if (
    reset &&
    (scope.launching?.size || unresolvedLaunches(scope.cwd, sessionId))
  ) {
    remoteStops.push(
      settleLaunches(scope).catch(() => {
        localWarnings.push("pending launch");
      }),
    );
  }
  const reason = `${lifecycleOrigin} (${event?.reason ?? "unknown"})`;
  snapshotOwnedJobs(scope, sessionId, ctx?.cwd, reason);
  cleanupWorkflowJobsForOwner(
    owner,
    event?.reason === "new" || event?.reason === "fork"
      ? "fresh_session"
      : "session_shutdown",
    event?.reason,
  );

  const destroysStandalonePanes =
    event?.reason === "new" || event?.reason === "fork";
  for (const state of [...scope.interactiveStates.values()]) {
    if (
      reset &&
      state.mux === "herdr-core" &&
      !ssh.remote(state) &&
      !isInMemoryWorkflowPane(state)
    ) {
      removeInteractiveSubagentState(state);
      remoteStops.push(
        resetOwnedChild(state, sessionId).then(
          () => {
            captureInteractiveLifecycleCancellation(
              scope,
              state,
              lifecycleOrigin,
              event.reason,
            );
          },
          (error) => {
            logSessionError("owned_reset_incomplete", error);
            localWarnings.push(state.id);
          },
        ),
      );
      continue;
    }
    const destroysPane =
      destroysStandalonePanes || isInMemoryWorkflowPane(state);
    const cancelsActivePane =
      destroysPane &&
      (state.status === "running" ||
        state.status === "idle" ||
        state.status === "unknown" ||
        exitedPaneStillNeedsStop(state));
    if (destroysPane) {
      captureInteractiveLifecycleCancellation(
        scope,
        state,
        lifecycleOrigin,
        event?.reason,
      );
    }
    if (cancelsActivePane && ssh.remote(state)) {
      // Dispatch before detaching the owner. Do not leave a retiring scope
      // available to tools or the poller while waiting for the reply.
      const stopped = ssh.stop(
        state,
        lifecycleOrigin,
        cancellationLifecycleReason(event?.reason),
      );
      removeInteractiveSubagentState(state);
      retireLineageBootstraps(state.artifactDir);
      const transition = sshTransition(
        event?.reason,
        ctx?.sessionManager?.getSessionFile?.(),
        event?.targetSessionFile,
      );
      remoteStops.push(
        stopped.then(
          () => undefined,
          (error) => {
            logSessionError("interactive_lifecycle_cancellation_failed", error);
            if (!transition) return warnSshCleanup(ctx, [state.id]);
            const warnings = (getGlobalState().__piSubagenturaSshWarnings ??=
              new Map());
            warnings.set(transition, [
              ...(warnings.get(transition) ?? []),
              state.id,
            ]);
            if (warnings.size > 32)
              warnings.delete(warnings.keys().next().value!);
          },
        ),
      );
      continue;
    }
    removeInteractiveSubagentState(state);
    if (destroysStandalonePanes) retireLineageBootstraps(state.artifactDir);
    let cancellationFailed = false;
    if (cancelsActivePane) {
      try {
        cancelInteractiveSubagentByState(state, {
          origin: lifecycleOrigin,
          lifecycleReason: cancellationLifecycleReason(event?.reason),
        });
      } catch (error) {
        cancellationFailed = true;

        debugLog("warn", "interactive_lifecycle_cancellation_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const pendingClaim = readPendingCancellationWriteId(state.artifactDir);
    const unresolvedStop =
      (ssh.remote(state) && !ssh.mirrorDrained(state)) ||
      hasPendingStopFence(state.artifactDir) ||
      (pendingClaim !== undefined &&
        // Even after folding the SSH event, only the poller knows when its
        // delivery checkpoint and exact claim can safely retire together.
        (ssh.remote(state) ||
          pendingClaim !== state.lifecycle?.parentCancellationEventId));
    if (
      !cancellationFailed &&
      !unresolvedStop &&
      (event?.reason === "new" || event?.reason === "fork")
    ) {
      try {
        removeInteractiveState(state.cwd, state.id);
      } catch {
        /* preserve peer entries even when one stale row cannot be removed */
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
  if (remoteStops.length)
    return Promise.all(remoteStops).then(() => {
      if (!localWarnings.length) return;
      const transition = sshTransition(
        event?.reason,
        ctx?.sessionManager?.getSessionFile?.(),
        event?.targetSessionFile,
      );
      if (!transition) return warnReset(ctx, localWarnings);
      const warnings = (getGlobalState().__piSubagenturaResetWarnings ??=
        new Map());
      warnings.set(transition, localWarnings);
      if (warnings.size > 32) warnings.delete(warnings.keys().next().value!);
    });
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
  const globalState = getGlobalState();
  let startupMux: StartupMuxObservation | undefined;
  let recoveryHint:
    | {
        ids: string[];
        sessionId: string;
        owner: SessionOwnerToken;
        cwd: string;
        armed: boolean;
      }
    | undefined;
  registerSessionScope(scope);
  registerCompletionCoordinator(pi, scope);
  const flushAfterUiPrompt = (): void => {
    queueMicrotask(() => {
      if (scope.lifecycle !== "started" || scope.uiPromptActive) return;
      const owner = sessionOwner(scope);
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
    if (recoveryHint) recoveryHint.armed = event.source === "interactive";
    if (scope.lifecycle === "started" && event.source !== "extension") {
      markCompletionHumanInput(sessionOwner(scope));
    }
    return { action: "continue" as const };
  });
  pi.on("before_agent_start", (event) => {
    if (scope.lifecycle !== "started") return;
    const owner = sessionOwner(scope);
    let completionIds: readonly string[] | undefined;
    if (event.messageType === "custom") {
      if (recoveryHint) recoveryHint.armed = false;
      markCompletionTurnWakeStarted(pi, event.message, (ids) => {
        completionIds = ids;
      });
    }
    markCompletionTurnStarting(owner);
    const message = prepareCompletionManifest(owner);
    if (allowRootLineage && isOrchestratorSplitEnabled(pi)) {
      if (event.messageType === "custom") {
        const ids = message?.details.completionIds;
        startSplitTurn(
          scope,
          parentBranchEntries(scope),
          completionIds?.length && (!ids || ids.length)
            ? [...completionIds, ...(ids ?? [])]
            : undefined,
        );
      } else startSplitTurn(scope);
    }
    if (message) recordPreparedManifest(scope, message);
    return message ? { message } : undefined;
  });
  pi.on("context_with_system", (event) => {
    const note = startupMux?.text;
    if (scope.lifecycle !== "started") return;
    let restored: string | undefined;
    if (recoveryHint?.armed) {
      const hint = recoveryHint;
      recoveryHint = undefined;
      try {
        if (
          event.messages.at(-1)?.role === "user" &&
          resolveLiveSessionScope(hint.owner) === scope &&
          hint.cwd === scope.cwd &&
          hint.sessionId === scope.sessionManager?.getSessionId?.()
        )
          restored = workflowRecoveryNote(hint.cwd, hint.sessionId, hint.ids);
      } catch {
        /* A retired manager must not interrupt a new user turn. */
      }
    }
    if (!note && !restored) return;
    const conversation = event.messages.findIndex(
      ({ role }) => role !== "system",
    );
    if (conversation < 0) return;
    // Keep the prompt patches intact, even with a forced prompt. A custom
    // message becomes user content, so it must not replace the latest input.
    return {
      messages: [
        ...event.messages.slice(0, conversation),
        ...(note
          ? [
              {
                role: "custom" as const,
                customType: "subagentura-startup-mux",
                content: note,
                display: false,
                timestamp: Date.now(),
              },
            ]
          : []),
        ...(restored
          ? [
              {
                role: "custom" as const,
                customType: "subagentura-workflow-recovery",
                content: restored,
                display: false,
                timestamp: Date.now(),
              },
            ]
          : []),
        ...event.messages.slice(conversation),
      ],
    };
  });
  pi.on("agent_start", () => {
    if (scope.lifecycle !== "started") return;
    scope.parentStreaming = true;
  });
  pi.on("agent_settled", (_event, ctx) => {
    if (recoveryHint?.armed) recoveryHint = undefined;
    if (scope.lifecycle !== "started") return;
    settleCompletionTurnWake(pi);
    scope.parentStreaming = false;
    const owner = sessionOwner(scope);
    flushDeliveries(pi, scope.ui, owner);
    settleCompletionParentTurn(owner, ctx?.hasPendingMessages?.() ?? false);
  });

  pi.on("session_start", (event, ctx) => {
    let remoteCleanup: Promise<void> | undefined;
    const resetWarnings = globalState.__piSubagenturaResetWarnings;
    if (resetWarnings?.size) {
      const transition = sshTransition(
        event.reason,
        event.previousSessionFile,
        ctx.sessionManager?.getSessionFile?.(),
      );
      const ids = transition && resetWarnings.get(transition);
      if (transition && ids) {
        resetWarnings.delete(transition);
        warnReset(ctx, ids);
      }
    }
    const warnings = globalState.__piSubagenturaSshWarnings;
    if (warnings?.size) {
      const transition = sshTransition(
        event.reason,
        event.previousSessionFile,
        ctx.sessionManager?.getSessionFile?.(),
      );
      const ids = transition && warnings.get(transition);
      if (transition && ids) {
        warnings.delete(transition);
        warnSshCleanup(ctx, ids);
      }
    }
    recoveryHint = undefined;
    startupMux?.retire();
    startupMux = undefined;
    scope.workflowAdmissionClosed = true;
    if (allowRootLineage) isOrchestratorSplitEnabled(pi);
    if (allowRootLineage) emitExtensionSettingsRegistration(pi);
    // A replacement session must never inherit an old wake request or its
    // watchdog while branch recovery reconstructs durable state.
    clearCompletionTurnWake(pi);
    const continuityReason =
      event.reason === "startup" ||
      event.reason === "reload" ||
      event.reason === "resume";
    const previousTelemetry = scope.telemetry;
    if (scope.lifecycle === "started") {
      const previousOwner = sessionOwner(scope);
      retireTelemetrySession(scope.telemetry);
      closeActiveInteractiveSupervisor(previousOwner);
      remoteCleanup = cleanupScopeGeneration(
        scope,
        previousOwner,
        event,
        "session_start",
        ctx,
      );
      retireSessionScopedCompletions(
        previousOwner,
        event.reason === "new" || event.reason === "fork",
      );
      clearCompletionCoordinator(previousOwner);
      scope.lifecycle = "shutdown";
    }

    advanceSessionScopeGeneration(scope.id);
    scope.lifecycle = "started";
    scope.drainingChildren = false;
    scope.launching = undefined;
    scope.uiPromptActive = false;
    scope.ui = ctx.ui;
    scope.cwd = ctx.cwd;
    scope.sessionManager = ctx.sessionManager;
    clearFreshChildLineage(scope, event.reason);
    const sessionId = ctx.sessionManager?.getSessionId?.();
    const orchestratorMode = isOrchestratorMode(pi);
    const orchestratorV2Mode = isOrchestratorV2Enabled(pi);
    const isChild = !allowRootLineage;
    const persisted =
      allowRootLineage && continuityReason
        ? loadInteractiveStates(ctx.cwd)
        : undefined;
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
    const recoveredTelemetry = continuityReason
      ? previousTelemetry?.correlationId
        ? {
            correlationId: previousTelemetry.correlationId,
            mode: previousTelemetry.mode,
            trafficOrigin: previousTelemetry.trafficOrigin,
          }
        : ((persistedTelemetry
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
    if (
      allowRootLineage &&
      sessionId &&
      (scope.telemetry.enabled || hasPersistedTelemetryField(ctx.cwd))
    ) {
      try {
        updatePersistedTelemetrySession(
          ctx.cwd,
          sessionId,
          scope.telemetry.enabled
            ? {
                correlationId: scope.telemetry.correlationId,
                mode: scope.telemetry.mode,
                trafficOrigin: scope.telemetry.trafficOrigin,
              }
            : undefined,
        );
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
    scope.isParentIdle =
      typeof ctx.isIdle === "function" ? ctx.isIdle.bind(ctx) : undefined;
    scope.parentStreaming = false;
    registerSessionScope(scope);
    const hasFooterIdentity =
      orchestratorMode || scope.spawnTreeContext?.orchestratorMode === true;
    if (scope.ui && hasFooterIdentity) {
      updateRunningSubagentFooter(scope.ui, sessionOwner(scope));
    }
    const recoveryReason =
      event.reason === "startup"
        ? "startup"
        : event.reason === "reload"
          ? "reload"
          : event.reason === "resume"
            ? "resume"
            : undefined;
    if (recoveryReason) {
      let recovery = {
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
          loadOrchestratorRoutingMetadata(ctx.cwd);
        } catch (error) {
          captureTelemetry(scope.telemetry, {
            event: "session_setup_failed",
            failure_stage: "routing_recovery",
          });
          logSessionError("orchestrator_routing_recovery_failed", error);
        }
      }
      try {
        recovery = rehydrateInteractiveSubagents(
          ctx.cwd,
          ctx.sessionManager?.getSessionId?.(),
          ctx.sessionManager?.getEntries?.() ?? [],
          scope,
        );
      } catch {
        captureTelemetry(scope.telemetry, {
          event: "session_setup_failed",
          failure_stage: "state_recovery",
        });
        /* best effort — rehydrate is a recovery path */
      }
      captureTelemetry(scope.telemetry, {
        event: "session_recovered",
        reason: recoveryReason,
        total_count: recovery.recovered,
        alive_count: recovery.alive,
        terminal_count: recovery.terminal,
        unknown_count: recovery.unknown,
      });
      sealCompletionGroups(sessionOwner(scope));
      try {
        const branch = ctx.sessionManager?.getBranch?.() ?? [];
        recoverCompletionTurnWakes(pi, branch);
        if (allowRootLineage && sessionId) {
          const ids = recentCheckpointIds(branch);
          if (ids.length)
            recoveryHint = {
              ids,
              sessionId,
              owner: sessionOwner(scope),
              cwd: ctx.cwd,
              armed: false,
            };
        }
      } catch (error) {
        captureTelemetry(scope.telemetry, {
          event: "session_setup_failed",
          failure_stage: "wake_recovery",
        });
        logSessionError("orchestratorv2_wake_recovery_failed", error);
      }
    }
    ensureInteractivePoller(globalState);
    scope.workflowAdmissionClosed = false;
    if (allowRootLineage && recoveryReason) {
      void recoverWorkflowNotices(sessionOwner(scope)).catch((error) =>
        logSessionError("workflow_notification_recovery_failed", error),
      );
    }
    if (allowRootLineage) resumeWorkflows(scope, ctx, event.reason);
    if (ctx.mode === "tui" && ctx.hasUI) startupMux = observeStartupMux();
    return remoteCleanup;
  });

  pi.on("session_shutdown", async (event, ctx) => {
    recoveryHint = undefined;
    if (scope.lifecycle !== "started") return;
    startupMux?.retire();
    startupMux = undefined;
    scope.workflowAdmissionClosed = true;

    const owner = sessionOwner(scope);
    retireTelemetrySession(scope.telemetry);
    closeActiveInteractiveSupervisor(owner);
    const remoteCleanup = cleanupScopeGeneration(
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
    if (remainingScopes.length > 0) return remoteCleanup;

    const handle = globalState.__piSubagenturaInteractivePollerHandle;
    if (handle) {
      try {
        clearInterval(handle);
      } catch {
        /* defensive */
      }
      globalState.__piSubagenturaInteractivePollerHandle = undefined;
    }

    if (remoteCleanup) await remoteCleanup;
    if (event?.reason === "new" && ctx?.cwd) {
      // A later generation has no authority over retained or peer recovery rows.
      try {
        removeEmptyInteractiveStatesFile(ctx.cwd);
      } catch {
        /* retain recovery data when cleanup cannot be confirmed */
      }
    }
  });

  return scope;
}
function exitedPaneStillNeedsStop(state: InteractiveSubagentState): boolean {
  if (state.status !== "exited") return false;
  if (ssh.remote(state))
    return (
      !ssh.recoveredExit(state) && getInteractivePaneLiveness(state) !== "dead"
    );
  try {
    return (
      getMux({ preference: state.mux }).confirmsPaneStop === true &&
      getInteractivePaneLiveness(state) !== "dead"
    );
  } catch {
    return true;
  }
}
