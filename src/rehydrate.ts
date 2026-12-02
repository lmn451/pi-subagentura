/**
 * Rehydrate orphan interactive sub-agents from the on-disk state file.
 *
 * Reads <cwd>/.pi/subagentura-state.json, reconstructs each
 * InteractiveSubagentState, sets its status via the existing
 * persisted lifecycle fold plus pane liveness, restores
 * persisted cursors and delivery receipts, and registers it.
 *
 * Idempotent — skips ids already in the registry. Designed to be called from
 * the session_start handler. The first poll tick after this returns sees
 * the rehydrated states and replays any backlog.
 */

import { opendir } from "node:fs/promises";
import { join } from "node:path";
import {
  INTERACTIVE_ARTIFACT_OWNER_FILE,
  loadInteractiveRecoverySnapshot,
  type InteractiveSubagentStateFile,
  MAX_DELIVERY_RECEIPTS,
  updateInteractiveStates,
  type InteractiveStateUpdate,
  type InteractiveSubagentPersistedStateV2,
} from "./artifact";
import { reconcileDeliveryReceipts } from "./delivery";
import {
  registerCompletionExpectations,
  registerCompletionMember,
  type CompletionExpectation,
} from "./completion-coordinator";
import { debugLog } from "./helpers";
import {
  buildAttachCommandsForStateAsync,
  getInteractivePaneLivenessAsync,
  deriveInteractiveSubagentStatusFromLifecycle,
  registerInteractiveSubagentState,
  type InteractiveSubagentState,
} from "./interactive-tmux";
import {
  isPendingInteractiveLaunch,
  resolveLiveSessionScope,
  sessionOwner,
  type SessionOwnerToken,
  type SessionScope,
} from "./session-scope";
import { readRecoveryFile } from "./recovery-files";
import type { PaneLiveness } from "./multiplexer";

export const FAILED_TOMBSTONE_TTL_MS = 5 * 60 * 1000;
const RECOVERY_CONCURRENCY = 8;
const RECOVERY_PROBE_BUDGET_MS = 5_000;
const MAX_OWNER_MARKER_BYTES = 4096;
const MAX_ARTIFACT_NAMES = 256;

/**
 * Placeholder for a state whose attach/focus commands cannot be rebuilt —
 * the backend is gone, the pane is gone, or the persisted identity no longer
 * resolves. Rehydration must never throw, so it substitutes this.
 *
 * It is rendered where the UI promises a copy-pasteable command
 * (`Attach: <cmd>`), so it must be unmistakably NOT a command: the previous
 * bare `"unavailable"` read as one, for every backend. Keep the parenthesized
 * shape — `interactive-supervisor-registration.ts` builds its own detailed
 * variants of this and matches the convention.
 */
export const ATTACH_UNAVAILABLE =
  "(attach command unavailable - pane could not be resolved)";

interface RecoverableCompletionState {
  completionPolicy?: "each" | "group";
  completionGroupId?: string;
  pendingDeliveries?: Array<{
    completionPolicy?: "each" | "group";
    completionGroupId?: string;
  }>;
}

function recoveredGroupIds(state: RecoverableCompletionState): string[] {
  const groupIds = new Set<string>();
  if (state.completionPolicy === "group" && state.completionGroupId) {
    groupIds.add(state.completionGroupId);
  }
  for (const intent of state.pendingDeliveries ?? []) {
    if (intent.completionPolicy === "group" && intent.completionGroupId) {
      groupIds.add(intent.completionGroupId);
    }
  }
  return [...groupIds];
}

function downgradeRecoveredGroupPolicies(
  state: RecoverableCompletionState,
  groupIds: ReadonlySet<string>,
): boolean {
  let changed = false;
  if (
    state.completionPolicy === "group" &&
    state.completionGroupId &&
    groupIds.has(state.completionGroupId)
  ) {
    state.completionPolicy = "each";
    delete state.completionGroupId;
    changed = true;
  }
  for (const intent of state.pendingDeliveries ?? []) {
    if (
      intent.completionPolicy !== "group" ||
      !intent.completionGroupId ||
      !groupIds.has(intent.completionGroupId)
    ) {
      continue;
    }
    intent.completionPolicy = "each";
    delete intent.completionGroupId;
    changed = true;
  }
  return changed;
}

function recoveryRepair(
  entry: InteractiveSubagentPersistedStateV2,
  confirmed: ReadonlySet<string>,
  failedGroupIds: ReadonlySet<string>,
): InteractiveStateUpdate {
  return {
    id: entry.id,
    update(persisted) {
      if (
        persisted.artifactDir !== entry.artifactDir ||
        persisted.parentSessionId !== entry.parentSessionId
      )
        return;
      downgradeRecoveredGroupPolicies(persisted, failedGroupIds);
      if (confirmed.size === 0) return;
      const receipts = new Set(persisted.deliveryReceipts);
      persisted.pendingDeliveries = (persisted.pendingDeliveries ?? []).filter(
        (intent) => {
          if (!confirmed.has(intent.deliveryId)) return true;
          receipts.add(intent.deliveryId);
          return false;
        },
      );
      persisted.deliveryReceipts = [...receipts].slice(-MAX_DELIVERY_RECEIPTS);
    },
  };
}

function registerRecoveredGroups(
  state: InteractiveSubagentState,
  owner: SessionOwnerToken | undefined,
  attemptedMemberships: Set<string>,
  failedGroupIds: Set<string>,
): Set<string> {
  const affectedGroupIds = new Set<string>();
  for (const groupId of recoveredGroupIds(state)) {
    if (failedGroupIds.has(groupId)) {
      affectedGroupIds.add(groupId);
      continue;
    }
    const membershipKey = JSON.stringify(["interactive", state.id, groupId]);
    if (attemptedMemberships.has(membershipKey)) continue;
    attemptedMemberships.add(membershipKey);
    try {
      registerCompletionMember(
        "interactive",
        state.id,
        "group",
        groupId,
        owner,
      );
    } catch (error) {
      failedGroupIds.add(groupId);
      affectedGroupIds.add(groupId);
      debugLog("warn", "rehydrate_group_registration_failed", {
        stateId: state.id,
        groupId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return affectedGroupIds;
}

interface RecoveryCounts {
  total: number;
  recovered: number;
  alive: number;
  terminal: number;
  unknown: number;
}

interface RecoveredChild {
  entry: InteractiveSubagentPersistedStateV2;
  state: InteractiveSubagentState;
}

interface RecoveryOptions {
  /** Already validated for this lifecycle; null means missing or invalid. */
  payload: InteractiveSubagentStateFile | null;
  signal: AbortSignal;
}

function shouldRecover(
  entry: InteractiveSubagentPersistedStateV2,
  scope: SessionScope,
  currentSessionId?: string,
): boolean {
  const tombstoneAt = entry.completionTombstoneAt;
  const tombstoneExpired =
    tombstoneAt === undefined ||
    Date.now() - tombstoneAt >= FAILED_TOMBSTONE_TTL_MS;
  return (
    (entry.completionTombstone !== "failed" || tombstoneExpired) &&
    (!currentSessionId || entry.parentSessionId === currentSessionId) &&
    !scope.interactiveStates.has(entry.id) &&
    !isPendingInteractiveLaunch(entry.id)
  );
}

async function readArtifactName(
  entry: InteractiveSubagentPersistedStateV2,
): Promise<string> {
  try {
    const dir = await opendir(entry.artifactDir);
    let names = 0;
    for await (const file of dir) {
      if (file.name.endsWith("-prompt.md")) {
        return file.name.slice(0, -"-prompt.md".length);
      }
      // The loop's cap is independent of the number of artifact files.
      if (++names >= MAX_ARTIFACT_NAMES) break;
    }
  } catch {
    /* Absent or unreadable artifact directories use the persisted ID. */
  }
  return entry.id;
}

async function ownsArtifact(
  entry: InteractiveSubagentPersistedStateV2,
  sessionId?: string,
): Promise<boolean> {
  if (!sessionId) return true;
  const marker = await readRecoveryFile(
    join(entry.artifactDir, INTERACTIVE_ARTIFACT_OWNER_FILE),
    MAX_OWNER_MARKER_BYTES,
  );
  // Earlier protocol-v2 states may not have an owner marker.
  return (
    marker.kind === "missing" ||
    (marker.kind === "ok" && marker.content === sessionId)
  );
}

function recoveredState(
  entry: InteractiveSubagentPersistedStateV2,
  recoveredName: string,
  cwd: string,
  payload: InteractiveSubagentStateFile,
  scope: SessionScope,
): InteractiveSubagentState {
  const startedAt = entry.lifecycle?.startedAt ?? 0;
  const telemetryEligible =
    entry.telemetry !== undefined &&
    payload.telemetry?.correlationId === entry.telemetry.correlationId &&
    scope?.telemetry?.correlationId === entry.telemetry.correlationId;
  const telemetryActiveTurnId =
    telemetryEligible && entry.telemetry?.turnStartedAt !== undefined
      ? entry.telemetry.activeTurnId
      : undefined;
  const telemetryMessageTurnId =
    telemetryActiveTurnId === undefined
      ? undefined
      : (entry.telemetry?.messageTurnId ?? telemetryActiveTurnId);
  return {
    id: entry.id,
    name: recoveredName,
    task: "",
    paneId: entry.paneId,
    ...(entry.muxTerminalId ? { muxTerminalId: entry.muxTerminalId } : {}),
    windowName: entry.windowName,
    mux: entry.mux,
    muxSession: entry.muxSession,
    ...(entry.muxServer === undefined ? {} : { muxServer: entry.muxServer }),
    sessionFile: entry.sessionFile,
    ...(entry.workingCwd !== undefined ? { workingCwd: entry.workingCwd } : {}),
    cwd,
    startedAt,
    status: "unknown",
    attachCommand: ATTACH_UNAVAILABLE,
    selectPaneCommand: ATTACH_UNAVAILABLE,
    launchScriptFile: "",
    artifactDir: entry.artifactDir,
    completionPolicy: entry.completionPolicy,
    completionGroupId: entry.completionGroupId,
    parentSessionId: entry.parentSessionId ?? "pi",
    eventByteCursor: entry.eventByteCursor ?? 0,
    activeTurnId: entry.activeTurnId,
    pendingDeliveries: [...(entry.pendingDeliveries ?? [])],
    deliveryReceipts: [...(entry.deliveryReceipts ?? [])],
    stopUnverified: entry.stopUnverified === true,
    lifecycle: entry.lifecycle ? { ...entry.lifecycle } : {},
    telemetryCorrelationId: entry.telemetry?.correlationId,
    telemetryEligible,
    telemetryActiveTurnId,
    telemetryTurnStartedAt: telemetryActiveTurnId
      ? entry.telemetry?.turnStartedAt
      : undefined,
    telemetryTurnMessageCounts: telemetryEligible
      ? new Map(Object.entries(entry.telemetry?.messageCounts ?? {}))
      : undefined,
    telemetryMessageTurnId,
    telemetryInvocationSource: entry.telemetry?.invocationSource,
    telemetryCompletionPolicy: entry.telemetry?.completionPolicy,
    telemetryAsync: entry.telemetry?.async,
    telemetryDepth: entry.telemetry?.depth,
    telemetryDepthBucket: entry.telemetry?.depthBucket,
    telemetryModel: entry.telemetry?.model,
  };
}

async function raceProbe(
  work: Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  const cancelled = Promise.withResolvers<void>();
  const abort = () => cancelled.resolve();
  signal.addEventListener("abort", abort, { once: true });
  try {
    await Promise.race([work, cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function probeRecoveredState(
  state: InteractiveSubagentState,
  signal: AbortSignal,
): Promise<void> {
  let liveness: PaneLiveness = "unknown";
  if (!signal.aborted) {
    const observations: {
      liveness: PaneLiveness;
      attach?: Awaited<ReturnType<typeof buildAttachCommandsForStateAsync>>;
    } = { liveness };
    const work = Promise.allSettled([
      Promise.resolve()
        .then(() => getInteractivePaneLivenessAsync(state))
        .then((value) => {
          observations.liveness = value;
        }),
      buildAttachCommandsForStateAsync(state).then((value) => {
        observations.attach = value;
      }),
    ]).then(() => undefined);
    await raceProbe(work, signal);
    liveness = observations.liveness;
    if (observations.attach) {
      state.attachCommand = observations.attach.attachCommand;
      state.selectPaneCommand = observations.attach.focusCommand;
    }
  }
  // Preserve the old ambiguous status of a missing pane with no lifecycle.
  state.status = deriveInteractiveSubagentStatusFromLifecycle(
    state.lifecycle ?? {},
    liveness === "dead" ? false : liveness,
  );
}

async function mapRecovery<T, U>(
  values: readonly T[],
  operation: (value: T) => Promise<U>,
  signal?: AbortSignal,
): Promise<U[]> {
  const result: U[] = [];
  const run = async (index: number): Promise<void> => {
    for (
      ;
      index < values.length && !signal?.aborted;
      index += RECOVERY_CONCURRENCY
    ) {
      result[index] = await operation(values[index]!);
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(values.length, RECOVERY_CONCURRENCY) },
      (_, index) => run(index),
    ),
  );
  return result;
}

async function collectRecoveredChildren(
  cwd: string,
  currentSessionId: string | undefined,
  scope: SessionScope,
  payload: InteractiveSubagentStateFile,
  signal: AbortSignal,
): Promise<RecoveredChild[]> {
  const entries = Object.values(payload.states).filter((entry) =>
    shouldRecover(entry, scope, currentSessionId),
  );
  const candidates = await mapRecovery(
    entries,
    async (entry) => {
      if (!(await ownsArtifact(entry, currentSessionId)) || signal.aborted)
        return undefined;
      const name = await readArtifactName(entry);
      return { entry, state: recoveredState(entry, name, cwd, payload, scope) };
    },
    signal,
  );
  const recovered = candidates.filter((candidate) => candidate !== undefined);
  if (signal.aborted) return [];
  const probeSignal = AbortSignal.any([
    signal,
    AbortSignal.timeout(RECOVERY_PROBE_BUDGET_MS),
  ]);
  await mapRecovery(
    recovered,
    async ({ state }) => probeRecoveredState(state, probeSignal),
    signal,
  );
  return recovered;
}

function recoveryExpectations(
  recovered: RecoveredChild[],
): CompletionExpectation[] {
  const expectations: CompletionExpectation[] = [];
  for (const { state } of recovered) {
    for (const intent of state.pendingDeliveries ?? []) {
      if (
        !intent.completionPolicy ||
        intent.deliveryId.length === 0 ||
        intent.deliveryId.length > 128 ||
        intent.turnId.length === 0 ||
        intent.turnId.length > 256
      ) {
        continue;
      }
      expectations.push({
        completionId: intent.deliveryId,
        source: "interactive",
        sourceId: state.id,
        turnId: intent.turnId,
      });
    }
  }
  return expectations;
}

export async function rehydrateInteractiveSubagents(
  cwd: string,
  currentSessionId?: string,
  sessionEntries: unknown[] | (() => unknown[]) = [],
  scope?: SessionScope,
  options?: RecoveryOptions,
): Promise<RecoveryCounts> {
  const counts = { total: 0, recovered: 0, alive: 0, terminal: 0, unknown: 0 };
  if (!scope) return counts;
  const owner = sessionOwner(scope);
  const signal = options?.signal ?? new AbortController().signal;
  const isCurrent = () =>
    !signal.aborted && resolveLiveSessionScope(owner) === scope;
  const payload = options
    ? options.payload
    : (await loadInteractiveRecoverySnapshot(cwd)).payload;
  if (!payload || !isCurrent()) return counts;
  counts.total = Object.keys(payload.states).length;
  const recovered = await collectRecoveredChildren(
    cwd,
    currentSessionId,
    scope,
    payload,
    signal,
  );
  if (!isCurrent()) return counts;
  const eligible = recovered.filter(({ entry }) =>
    shouldRecover(entry, scope, currentSessionId),
  );
  const entries =
    typeof sessionEntries === "function" ? sessionEntries() : sessionEntries;
  if (!isCurrent()) return counts;
  return applyRecoveredChildren(eligible, counts, entries, cwd, scope, owner);
}

function applyRecoveredChildren(
  recoveredStates: RecoveredChild[],
  counts: RecoveryCounts,
  sessionEntries: unknown[],
  cwd: string,
  scope: SessionScope,
  owner: SessionOwnerToken,
): RecoveryCounts {
  const expectations = recoveryExpectations(recoveredStates);
  const attemptedMemberships = new Set<string>();
  const failedGroupIds = new Set<string>();
  const repairs: InteractiveStateUpdate[] = [];

  // Register intents before the coordinator scans durable consumption.
  // In particular, do not discard identities acknowledged by Pi notices yet.
  if (expectations.length > 0) {
    try {
      registerCompletionExpectations(expectations, owner);
    } catch (error) {
      debugLog("warn", "rehydrate_completion_expectation_registration_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  for (const { entry, state: rehydrated } of recoveredStates) {
    const pendingIds = new Set(
      rehydrated.pendingDeliveries?.map((intent) => intent.deliveryId),
    );
    reconcileDeliveryReceipts(rehydrated, sessionEntries, { persist: false });
    const confirmed = new Set(
      (rehydrated.deliveryReceipts ?? []).filter((id) => pendingIds.has(id)),
    );
    const affectedGroupIds = registerRecoveredGroups(
      rehydrated,
      owner,
      attemptedMemberships,
      failedGroupIds,
    );
    const groupChanged = downgradeRecoveredGroupPolicies(
      rehydrated,
      affectedGroupIds,
    );
    if (groupChanged || confirmed.size > 0) {
      repairs.push(recoveryRepair(entry, confirmed, affectedGroupIds));
    }
    registerInteractiveSubagentState(rehydrated, scope);
    counts.recovered++;
    const { status } = rehydrated;
    if (status === "exited" || status === "cancelled") counts.terminal++;
    else if (status === "running" || status === "idle") counts.alive++;
    else counts.unknown++;
  }
  try {
    updateInteractiveStates(cwd, repairs);
  } catch (error) {
    debugLog("warn", "rehydrate_state_repair_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return counts;
}
