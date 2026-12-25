import { createHash } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { MAX_DELIVERY_RECEIPTS, updateInteractiveStates } from "./artifact";
import type {
  PersistedDeliveryIntent,
  InteractiveSubagentPersistedStateV2,
} from "./artifact";
import { completionDisplayLabel } from "./completion-presentation";
import { asStringIdentifier, type DeliveryId } from "./identifier-types";
import type { InteractiveSubagentState } from "./interactive-tmux";
import {
  COMPLETION_CONSUMED_ENTRY_TYPE,
  COMPLETION_ENTRY_TYPE,
  COMPLETION_MANIFEST_TYPE,
  COMPLETION_RECORD_SCHEMA_VERSION,
  publishCompletion,
} from "./completion-coordinator";
import {
  interactiveStateBelongsToOwner,
  resolveLiveSessionScope,
  type SessionOwnerToken,
} from "./session-scope";

export const MAX_DELIVERY_RECORDS = 32;
export const MAX_DELIVERY_QUEUE_BYTES = 256 * 1024;

const EMPTY_INTERACTIVE_STATES: readonly InteractiveSubagentState[] = [];

function interactiveStatesForOwner(
  owner?: SessionOwnerToken,
): Iterable<InteractiveSubagentState> {
  if (owner) {
    return (
      resolveLiveSessionScope(owner)?.interactiveStates.values() ??
      EMPTY_INTERACTIVE_STATES
    );
  }
  return EMPTY_INTERACTIVE_STATES;
}

function compactDeliveryReceipts(state: InteractiveSubagentState): void {
  const receipts = state.deliveryReceipts ?? [];
  const seen = new Set<string>();
  const compacted: string[] = [];
  for (let index = receipts.length - 1; index >= 0; index--) {
    const receipt = receipts[index];
    if (seen.has(receipt)) continue;
    seen.add(receipt);
    compacted.unshift(receipt);
    if (compacted.length >= MAX_DELIVERY_RECEIPTS) break;
  }
  state.deliveryReceipts = compacted;
}

export function deliveryIdFor(params: {
  parentSessionId: string;
  subagentId: string;
  turnId: string;
}): DeliveryId {
  return asStringIdentifier<"delivery">(
    createHash("sha256")
      .update(
        `${params.parentSessionId}\0${params.subagentId}\0${params.turnId}`,
      )
      .digest("hex")
      .slice(0, 32),
  );
}

export function matchesDeliveryCheckpoint(
  state: InteractiveSubagentState,
  entry: InteractiveSubagentPersistedStateV2,
): boolean {
  const comparable = (intent: PersistedDeliveryIntent) => ({
    ...intent,
    output: intent.output,
    message: intent.message?.slice(0, 500),
    completedAt: intent.completedAt,
    completionGroupId: intent.completionGroupId,
  });
  return (
    (state.eventByteCursor ?? 0) === (entry.eventByteCursor ?? 0) &&
    isDeepStrictEqual(
      state.pendingDeliveries?.map(comparable) ?? [],
      entry.pendingDeliveries?.map(comparable) ?? [],
    ) &&
    isDeepStrictEqual(
      state.deliveryReceipts ?? [],
      entry.deliveryReceipts ?? [],
    )
  );
}

export function ownsRecoveryEntry(
  state: InteractiveSubagentState,
  entry: InteractiveSubagentPersistedStateV2,
): boolean {
  return (
    entry.artifactDir === state.artifactDir &&
    entry.sessionFile === state.sessionFile &&
    (entry.parentSessionId === undefined ||
      entry.parentSessionId === state.parentSessionId)
  );
}

type StagedReceipts = {
  live: InteractiveSubagentState;
  next: InteractiveSubagentState;
};

function copyReceipts({ live, next }: StagedReceipts): void {
  live.pendingDeliveries = next.pendingDeliveries;
  live.deliveryReceipts = next.deliveryReceipts;
}

function persistStagedReceipts(changes: readonly StagedReceipts[]): void {
  const byCwd = new Map<string, StagedReceipts[]>();
  for (const change of changes) {
    const { live } = change;
    if (!live.parentSessionId || live.recoveryStatePersisted === false) {
      copyReceipts(change);
      continue;
    }
    const group = byCwd.get(live.cwd) ?? [];
    group.push(change);
    byCwd.set(live.cwd, group);
  }
  for (const [cwd, group] of byCwd) {
    const seen = new Set<StagedReceipts>();
    const committed = new Set<StagedReceipts>();
    updateInteractiveStates(
      cwd,
      group.map((change) => ({
        id: change.live.id,
        update: (entry) => {
          const { live, next } = change;
          seen.add(change);
          if (
            !ownsRecoveryEntry(live, entry) ||
            !matchesDeliveryCheckpoint(live, entry)
          )
            return false;
          entry.pendingDeliveries = next.pendingDeliveries;
          entry.deliveryReceipts = next.deliveryReceipts;
          committed.add(change);
          return true;
        },
      })),
    );
    for (const change of group) {
      if (
        committed.has(change) ||
        (!seen.has(change) && !change.live.recoveryStatePersisted)
      ) {
        copyReceipts(change);
      }
    }
  }
}

function stageReceipts(live: InteractiveSubagentState): StagedReceipts {
  return {
    live,
    next: { ...live, deliveryReceipts: live.deliveryReceipts?.slice() },
  };
}

function queueBytes(queue: PersistedDeliveryIntent[]): number {
  return Buffer.byteLength(JSON.stringify(queue), "utf8");
}

function maxKnownCompletionAge(
  completedAt: readonly (number | undefined)[],
  now = Date.now(),
): number | undefined {
  let maximum: number | undefined;
  for (const timestamp of completedAt) {
    if (
      typeof timestamp !== "number" ||
      !Number.isFinite(timestamp) ||
      timestamp < 0
    ) {
      continue;
    }
    const age = now - timestamp;
    if (!Number.isFinite(age) || age < 0) continue;
    maximum = Math.max(maximum ?? 0, age);
  }
  return maximum;
}

export function enqueueDelivery(
  state: InteractiveSubagentState,
  intent: PersistedDeliveryIntent,
): void {
  if (typeof intent.message !== "string") {
    intent.message = undefined;
  } else if (intent.message.length > 500) {
    intent.message = `${intent.message.slice(0, 500)}…`;
  }
  if (
    intent.completedAt !== undefined &&
    (typeof intent.completedAt !== "number" ||
      !Number.isFinite(intent.completedAt) ||
      intent.completedAt < 0)
  ) {
    intent.completedAt = undefined;
  }
  const queue = (state.pendingDeliveries ??= []);
  if (
    queue.some((item) => item.deliveryId === intent.deliveryId) ||
    state.deliveryReceipts?.includes(intent.deliveryId)
  ) {
    return;
  }
  queue.push(intent);
  while (queueBytes(queue) > MAX_DELIVERY_QUEUE_BYTES) {
    const candidate = queue.find((item) => item.output);
    if (!candidate) break;
    candidate.output = undefined;
    candidate.message =
      `${candidate.message ?? ""}\nPayload omitted because the durable delivery queue reached its bound.`.trim();
  }
  if (
    queue.length > MAX_DELIVERY_RECORDS ||
    queueBytes(queue) > MAX_DELIVERY_QUEUE_BYTES
  ) {
    if (queue.at(-1) === intent) queue.pop();
    throw new Error(
      `Coordinated delivery queue exceeded its ${MAX_DELIVERY_RECORDS}-record bound before it could be drained; delivery ${intent.deliveryId} remains in the artifact log for retry`,
    );
  }
}

/** Mark a completion as handled by the parent tool without sending it to LLM context. */
export function acknowledgeDeliveryWithoutDispatch(
  state: InteractiveSubagentState,
  deliveryId: string,
): void {
  const change = stageReceipts(state);
  const { next } = change;
  next.pendingDeliveries = (next.pendingDeliveries ?? []).filter(
    (intent) => intent.deliveryId !== deliveryId,
  );
  if (!next.deliveryReceipts?.includes(deliveryId)) {
    (next.deliveryReceipts ??= []).push(deliveryId);
  }
  compactDeliveryReceipts(next);
  persistStagedReceipts([change]);
}

function publishCoordinatedInteractiveCompletion(
  state: InteractiveSubagentState,
  intent: PersistedDeliveryIntent,
  owner?: SessionOwnerToken,
): void {
  const outputReference = intent.output
    ? {
        label: "output",
        value: join(intent.artifactDir, "outputs", `${intent.eventId}.md`),
      }
    : undefined;
  const references = [
    ...(outputReference ? [outputReference] : []),
    {
      label: "activity",
      value: join(intent.artifactDir, "events.ndjson"),
    },
  ];
  publishCompletion(
    {
      schemaVersion: 1,
      completionId: intent.deliveryId,
      source: "interactive",
      sourceId: intent.subagentId,
      turnId: intent.turnId,
      label: completionDisplayLabel(state.name, "interactive sub-agent"),
      status: intent.status,
      policy: intent.completionPolicy,
      ...(intent.completionGroupId
        ? { groupId: intent.completionGroupId }
        : {}),
      references,
      completedAt: intent.completedAt ?? Date.now(),
      ...(intent.completedAt === undefined
        ? {}
        : { telemetryCompletedAt: intent.completedAt }),
    },
    owner,
  );
}

export function flushDeliveries(
  _pi: unknown,
  _ui: unknown,
  owner?: SessionOwnerToken,
): void {
  reconcileAllDeliveryReceipts(owner);
  publishPendingDeliveries(interactiveStatesForOwner(owner), owner);
  reconcileAllDeliveryReceipts(owner);
}

function publishPendingDeliveries(
  states: Iterable<InteractiveSubagentState>,
  owner?: SessionOwnerToken,
): void {
  for (const state of states) {
    if (!interactiveStateBelongsToOwner(state, owner)) continue;
    if (state.completionOwner === "workflow") continue;
    for (const intent of state.pendingDeliveries ?? []) {
      publishCoordinatedInteractiveCompletion(state, intent, owner);
    }
  }
}

/** Reconcile staged poller copies; the caller commits them as a batch. */
export function flushPolledDeliveries(
  states: readonly InteractiveSubagentState[],
  owner: SessionOwnerToken | undefined,
): void {
  const reconcile = () => {
    const entries =
      resolveLiveSessionScope(owner)?.sessionManager?.getEntries?.();
    if (!Array.isArray(entries)) return;
    for (const state of states) {
      if (!interactiveStateBelongsToOwner(state, owner)) continue;
      reconcileDeliveryReceiptsInMemory(state, entries);
    }
  };
  reconcile();
  publishPendingDeliveries(states, owner);
  reconcile();
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function deliveryIdsFromEntry(
  entry: unknown,
  state: InteractiveSubagentState,
): unknown[] | undefined {
  const record = objectRecord(entry);
  if (record?.type !== "custom" && record?.type !== "custom_message") {
    return undefined;
  }
  const message = objectRecord(record.message);
  const customType = record.customType ?? message?.customType;
  const data = objectRecord(record.data);
  const details =
    objectRecord(record.details) ?? objectRecord(message?.details);
  if (customType === COMPLETION_ENTRY_TYPE) {
    return data?.schemaVersion === COMPLETION_RECORD_SCHEMA_VERSION &&
      data.source === "interactive" &&
      data.sourceId === state.id &&
      typeof data.completionId === "string"
      ? [data.completionId]
      : undefined;
  }
  if (customType === COMPLETION_MANIFEST_TYPE) {
    return details?.schemaVersion === COMPLETION_RECORD_SCHEMA_VERSION &&
      Array.isArray(details.completionIds)
      ? details.completionIds
      : undefined;
  }
  return undefined;
}

function consumedInteractiveDeliveryIds(
  entry: unknown,
  state: InteractiveSubagentState,
): string[] {
  const record = objectRecord(entry);
  if (
    record?.type !== "custom" ||
    record.customType !== COMPLETION_CONSUMED_ENTRY_TYPE
  ) {
    return [];
  }
  const data = objectRecord(record.data);
  if (data?.source !== "interactive" || data.sourceId !== state.id) return [];
  return (state.pendingDeliveries ?? [])
    .filter((intent) => intent.turnId === data.turnId)
    .map((intent) => intent.deliveryId);
}

function reconcileDeliveryReceiptsInMemory(
  state: InteractiveSubagentState,
  entries: unknown[],
): boolean {
  compactDeliveryReceipts(state);
  const seen = new Set<string>();
  for (const entry of entries) {
    const ids = [
      ...(deliveryIdsFromEntry(entry, state) ?? []),
      ...consumedInteractiveDeliveryIds(entry, state),
    ];
    for (const id of ids) if (typeof id === "string") seen.add(id);
  }
  let changed = false;
  for (const intent of state.pendingDeliveries ?? []) {
    if (seen.has(intent.deliveryId)) {
      (state.deliveryReceipts ??= []).push(intent.deliveryId);
      changed = true;
    }
  }
  state.pendingDeliveries = (state.pendingDeliveries ?? []).filter(
    (intent) => !seen.has(intent.deliveryId),
  );
  if (changed) compactDeliveryReceipts(state);
  return changed;
}

export function reconcileDeliveryReceipts(
  state: InteractiveSubagentState,
  entries: unknown[],
  _owner?: SessionOwnerToken,
): void {
  const change = stageReceipts(state);
  if (reconcileDeliveryReceiptsInMemory(change.next, entries)) {
    persistStagedReceipts([change]);
  }
}

export function reconcileAllDeliveryReceipts(owner?: SessionOwnerToken): void {
  if (!owner) return;
  const entries =
    resolveLiveSessionScope(owner)?.sessionManager?.getEntries?.();
  if (!Array.isArray(entries)) return;
  const changes: StagedReceipts[] = [];
  for (const state of interactiveStatesForOwner(owner)) {
    if (!interactiveStateBelongsToOwner(state, owner)) continue;
    const change = stageReceipts(state);
    if (reconcileDeliveryReceiptsInMemory(change.next, entries)) {
      changes.push(change);
    }
  }
  persistStagedReceipts(changes);
}
