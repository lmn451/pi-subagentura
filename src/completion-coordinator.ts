import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  appendLedgerLine,
  appendLedgerLineLosslessAsync,
  appendLedgerLineLossless,
  getProcessPrivateLedgerRoot,
  readLedgerLines,
  scanLedgerLinesAsync,
  sessionLedgerPath,
} from "./completion-ledger";
import { Text } from "@earendil-works/pi-tui";
import { formatCompletionMessage } from "./completion-presentation";
import { MAX_TURN_ID_LENGTH } from "./artifact";
import {
  resolveLiveSessionScope,
  resolveStreamingFlag,
  resolveActualStreamingFlag,
  type SessionOwnerToken,
  type SessionScope,
} from "./session-scope";
import { debugLog } from "./helpers";
import { sendCompletionTurn } from "./completion-turn";
import {
  captureTelemetry,
  manifestDeliveryDedupeKey,
  type TelemetryCompletionFailureStage,
} from "./telemetry";

import {
  COMPLETION_ENTRY_TYPE,
  COMPLETION_CONSUMED_ENTRY_TYPE,
  COMPLETION_MANIFEST_TYPE,
  COMPLETION_RECORD_SCHEMA_VERSION,
  MAX_COMPLETION_RECORDS,
  MAX_COMPLETION_LABEL_LENGTH,
  MAX_MANIFEST_RECORDS,
  type CompletionPolicy,
  type CompletionSource,
  type CompletionRecord,
  type CompletionPolicyParams,
  type ResolvedCompletionPolicy,
  type CompletionConsumption,
  type CompletionConsumptionSelector,
  type CompletionExpectation,
} from "./completion-contracts";
import {
  compactRecord,
  manifestMessage,
  selectManifestRecords,
  type CompletionManifestMessage,
} from "./completion-manifest";
import { parseJsonRecord, parseJsonValue } from "./json-input";

export {
  COMPLETION_ENTRY_TYPE,
  COMPLETION_CONSUMED_ENTRY_TYPE,
  COMPLETION_MANIFEST_TYPE,
  COMPLETION_RECORD_SCHEMA_VERSION,
  MAX_COMPLETION_RECORDS,
  MAX_COMPLETION_LABEL_LENGTH,
  type CompletionPolicy,
  type CompletionSource,
  type CompletionStatus,
  type CompletionReference,
  type CompletionRecord,
  type CompletionPolicyParams,
  type ResolvedCompletionPolicy,
  type InteractiveTurnConsumption,
  type InteractiveSourceConsumption,
  type NonInteractiveCompletionConsumption,
  type CompletionIdsConsumption,
  type CompletionConsumption,
  type CompletionConsumptionSelector,
  type CompletionExpectation,
} from "./completion-contracts";

const MAX_COMPLETION_GROUPS = 512;
const MAX_LEDGER_RECORDS = 512;
const MAX_LEDGER_BYTES = 256 * 1024;
const MAX_FALLBACK_RECEIPT_LINE_BYTES = 1024 * 1024;
const MAX_FALLBACK_RECEIPT_RECORDS = MAX_LEDGER_RECORDS;
const MAX_MANIFEST_RETRY_ATTEMPTS = 8;
const MAX_COMPLETION_SEQUENCE = Number.MAX_SAFE_INTEGER - 1;
const MAX_FAILED_OVERFLOW_RECORDS = 8;
const MAX_PENDING_OVERFLOW_RECORDS = MAX_COMPLETION_RECORDS;
const MAX_GROUP_MEMBERS = 32;
const MAX_COMPLETION_ID_LENGTH = 128;
const MAX_SOURCE_ID_LENGTH = 128;
const MAX_GROUP_ID_LENGTH = 128;
const MAX_REFERENCE_LENGTH = 4096;
const MAX_REFERENCES = 8;
const COMPLETION_GROUP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

export function resolveCompletionPolicy(
  params: CompletionPolicyParams,
): ResolvedCompletionPolicy {
  const policy = params.completionPolicy ?? "each";
  if (policy === "each") {
    if (params.completionGroupId !== undefined) {
      throw new Error('completionGroupId requires completionPolicy="group"');
    }
    return { policy };
  }
  const groupId = normalizeGroupId(params.completionGroupId);
  return { policy, groupId };
}

interface CompletionGroupState {
  groupId: string;
  members: Set<string>;
  terminalMembers: Set<string>;
  sealed: boolean;
}

export interface CompletionGroupReservation {
  state: CompletionCoordinatorState;
  groupId: string;
  active: boolean;
  newGroup: boolean;
}

interface CompletionOverflowState {
  path: string;
  ids: Set<string>;
  count: number;
  rotated: boolean;
  retiredThrough?: number;
  retirementBlocked: boolean;
  retirementBlockedAt?: number;
  pendingRecords: Map<string, CompletionRecord>;
  retirementMetadataDirty: boolean;
  appendFailures: number;
  noticeGeneration: number;
  noticeDeliveredGeneration: number;
  noticeAttemptedGeneration?: number;
  failedIds: string[];
  failedRecords: CompletionRecord[];
  failedRecordsOmitted: number;
}

interface CompletionCoordinatorState {
  owner: SessionOwnerToken;
  pi: ExtensionAPI;
  records: Map<string, CompletionRecord>;
  pendingNotices: Map<string, CompletionRecord>;
  consumed: Set<string>;
  dispatchAttempted: Set<string>;
  sourceConsumptions: CompletionConsumption[];
  flushScheduled: boolean;
  humanInputPending: boolean;
  turnStarting: boolean;
  groups: Map<string, CompletionGroupState>;
  sessionEntryCount: number;
  nextCompletionSequence: number;
  consumptionLedgerPath: string;
  fallbackReceiptOffset: number;
  fallbackReceiptDropping: boolean;
  fallbackReceiptScanPending: boolean;
  fallbackReceiptScanLimitedNotified: boolean;
  fallbackExpectations: Map<string, CompletionExpectation>;
  deferredConsumedIds: Set<string>;
  groupReservations: Map<string, number>;
  reservedGroups: Set<string>;
  groupsSealed: boolean;
  overflow: CompletionOverflowState;
  manifestRetryAttempt: number;
  manifestRetryExhausted: boolean;
  reportedDeliveryFailures?: Set<TelemetryCompletionFailureStage>;
  manifestRetryTimer?: ReturnType<typeof setTimeout>;
  consumptionRecoveryPrepared: boolean;
  consumptionRecoveryPromise?: Promise<void>;
  consumptionRecoveryRetryAttempt: number;
  consumptionRecoveryRetryTimer?: ReturnType<typeof setTimeout>;
  consumptionRecoveryRevision: number;
  consumptionAppendTail: Promise<void>;
  pendingConsumptionWrites: number;
}

interface CoordinatorGlobalState {
  __piSubagenturaCompletionCoordinators?: Map<
    string,
    CompletionCoordinatorState
  >;
}

interface ConsumptionLedgerQueueState {
  tails: Map<string, Promise<void>>;
  pending: Map<string, number>;
  unverified: Map<string, number>;
  revisions: Map<string, number>;
  nextToken: number;
}

interface ConsumptionLedgerQueueGlobal {
  __piSubagenturaConsumptionLedgerQueues?: ConsumptionLedgerQueueState;
}

function consumptionLedgerQueues(): ConsumptionLedgerQueueState {
  const globalState = globalThis as typeof globalThis &
    ConsumptionLedgerQueueGlobal;
  return (globalState.__piSubagenturaConsumptionLedgerQueues ??= {
    tails: new Map(),
    pending: new Map(),
    unverified: new Map(),
    revisions: new Map(),
    nextToken: 0,
  });
}

function coordinatorRegistry(): Map<string, CompletionCoordinatorState> {
  const state = globalThis as typeof globalThis & CoordinatorGlobalState;
  return (state.__piSubagenturaCompletionCoordinators ??= new Map());
}

function ownerKey(owner: SessionOwnerToken): string {
  return `${owner.id}:${owner.generation}`;
}

function isCoordinatorOwnerCurrent(state: CompletionCoordinatorState): boolean {
  return (
    coordinatorRegistry().get(ownerKey(state.owner)) === state &&
    resolveLiveSessionScope(state.owner)?.pi === state.pi
  );
}

function hasStaleConsumptionRevision(
  state: CompletionCoordinatorState,
): boolean {
  if (!state.consumptionRecoveryPrepared) return false;
  const current =
    consumptionLedgerQueues().revisions.get(state.consumptionLedgerPath) ?? 0;
  return current !== state.consumptionRecoveryRevision;
}

function effectiveOwner(
  owner?: SessionOwnerToken,
): SessionOwnerToken | undefined {
  return owner;
}

function sessionId(scope: SessionScope | undefined): string | undefined {
  try {
    return scope?.sessionManager?.getSessionId?.();
  } catch {
    return undefined;
  }
}

function boundedString(
  value: unknown,
  name: string,
  maxLength: number,
): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Invalid completion ${name}`);
  }
  if (value.length > maxLength)
    throw new Error(`Completion ${name} is too long`);
  return value;
}

function normalizeGroupId(value: unknown): string {
  const groupId = boundedString(value, "groupId", MAX_GROUP_ID_LENGTH);
  if (!COMPLETION_GROUP_ID_RE.test(groupId)) {
    throw new Error("Invalid completion groupId");
  }
  return groupId;
}

function normalizeRecord(value: unknown): CompletionRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid completion record");
  }
  const raw = value as Record<string, unknown>;
  if (raw.schemaVersion !== COMPLETION_RECORD_SCHEMA_VERSION) {
    throw new Error("Unsupported completion record schema");
  }
  if (
    raw.source !== "interactive" &&
    raw.source !== "in-process" &&
    raw.source !== "workflow"
  ) {
    throw new Error("Invalid completion source");
  }
  if (
    raw.status !== "done" &&
    raw.status !== "error" &&
    raw.status !== "cancelled"
  ) {
    throw new Error("Invalid completion status");
  }
  const presentation =
    raw.presentation === "completed-with-errors"
      ? "completed-with-errors"
      : undefined;
  if (
    raw.presentation !== undefined &&
    (presentation === undefined ||
      raw.source !== "workflow" ||
      raw.status !== "error")
  ) {
    throw new Error("Invalid completion presentation");
  }
  if (raw.policy !== "each" && raw.policy !== "group") {
    throw new Error("Invalid completion policy");
  }
  const groupId =
    raw.groupId === undefined ? undefined : normalizeGroupId(raw.groupId);
  if (raw.policy === "group" && !groupId) {
    throw new Error("Grouped completion requires groupId");
  }
  const groupRemaining =
    typeof raw.groupRemaining === "number" &&
    Number.isSafeInteger(raw.groupRemaining) &&
    raw.groupRemaining >= 0 &&
    raw.groupRemaining <= MAX_GROUP_MEMBERS
      ? raw.groupRemaining
      : undefined;
  if (raw.groupRemaining !== undefined && groupRemaining === undefined) {
    throw new Error("Invalid grouped completion progress");
  }
  const groupComplete = raw.groupComplete === true ? true : undefined;
  if (raw.groupComplete !== undefined && groupComplete === undefined) {
    throw new Error("Invalid grouped completion state");
  }
  if (
    raw.policy === "each" &&
    (groupId || groupRemaining !== undefined || groupComplete !== undefined)
  ) {
    throw new Error("Independent completion cannot have group metadata");
  }
  const references = Array.isArray(raw.references)
    ? raw.references.slice(0, MAX_REFERENCES).map((reference) => {
        if (!reference || typeof reference !== "object") {
          throw new Error("Invalid completion reference");
        }
        const item = reference as Record<string, unknown>;
        return {
          label: boundedString(item.label, "reference label", 64),
          value: boundedString(
            item.value,
            "reference value",
            MAX_REFERENCE_LENGTH,
          ),
        };
      })
    : [];
  if (references.length === 0) {
    throw new Error("Completion record requires a reference");
  }
  const completedAt =
    typeof raw.completedAt === "number" &&
    Number.isFinite(raw.completedAt) &&
    raw.completedAt >= 0
      ? raw.completedAt
      : Date.now();
  const telemetryCompletedAt =
    typeof raw.telemetryCompletedAt === "number" &&
    Number.isFinite(raw.telemetryCompletedAt) &&
    raw.telemetryCompletedAt >= 0
      ? raw.telemetryCompletedAt
      : undefined;
  const sequence =
    typeof raw.sequence === "number" &&
    Number.isSafeInteger(raw.sequence) &&
    raw.sequence >= 0 &&
    raw.sequence <= MAX_COMPLETION_SEQUENCE
      ? raw.sequence
      : undefined;
  return {
    schemaVersion: COMPLETION_RECORD_SCHEMA_VERSION,
    completionId: boundedString(
      raw.completionId,
      "completionId",
      MAX_COMPLETION_ID_LENGTH,
    ),
    source: raw.source,
    sourceId: boundedString(raw.sourceId, "sourceId", MAX_SOURCE_ID_LENGTH),
    ...(typeof raw.turnId === "string" && raw.turnId.length > 0
      ? {
          turnId: boundedString(raw.turnId, "turnId", MAX_TURN_ID_LENGTH),
        }
      : {}),
    label: boundedString(raw.label, "label", MAX_COMPLETION_LABEL_LENGTH),
    status: raw.status,
    ...(presentation ? { presentation } : {}),
    policy: raw.policy,
    ...(groupId ? { groupId } : {}),
    ...(groupRemaining !== undefined ? { groupRemaining } : {}),
    ...(groupComplete === true ? { groupComplete } : {}),
    references,
    completedAt,
    ...(telemetryCompletedAt !== undefined ? { telemetryCompletedAt } : {}),
    ...(sequence !== undefined ? { sequence } : {}),
    ...(typeof raw.ownerSessionId === "string" && raw.ownerSessionId.length > 0
      ? { ownerSessionId: raw.ownerSessionId.slice(0, MAX_SOURCE_ID_LENGTH) }
      : {}),
  };
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

function entryCustomType(entry: unknown): string | undefined {
  const record = objectRecord(entry);
  return typeof record?.customType === "string" ? record.customType : undefined;
}

function entryData(entry: unknown): unknown {
  const record = objectRecord(entry);
  return (
    record?.data ?? record?.details ?? objectRecord(record?.message)?.details
  );
}

function completionIdsFromManifest(entry: unknown): string[] {
  if (entryCustomType(entry) !== COMPLETION_MANIFEST_TYPE) return [];
  const data = objectRecord(entryData(entry));
  return Array.isArray(data?.completionIds)
    ? data.completionIds.filter((id): id is string => typeof id === "string")
    : [];
}

function normalizeConsumption(
  value: unknown,
): CompletionConsumption | undefined {
  const data = objectRecord(value);
  if (!data || data.schemaVersion !== COMPLETION_RECORD_SCHEMA_VERSION) {
    return undefined;
  }

  const hasCompletionIds = Object.hasOwn(data, "completionIds");
  let completionIds: string[] | undefined;
  if (hasCompletionIds) {
    if (
      !Array.isArray(data.completionIds) ||
      data.completionIds.length > MAX_MANIFEST_RECORDS
    ) {
      return undefined;
    }
    completionIds = [];
    for (const completionId of data.completionIds) {
      if (
        typeof completionId !== "string" ||
        completionId.length === 0 ||
        Buffer.byteLength(completionId, "utf8") > MAX_COMPLETION_ID_LENGTH
      ) {
        return undefined;
      }
      completionIds.push(completionId);
    }
  }

  const hasSource = Object.hasOwn(data, "source");
  let source: CompletionSource | undefined;
  if (hasSource) {
    if (
      data.source !== "interactive" &&
      data.source !== "in-process" &&
      data.source !== "workflow"
    ) {
      return undefined;
    }
    source = data.source;
  }

  const hasSourceId = Object.hasOwn(data, "sourceId");
  let sourceId: string | undefined;
  if (hasSourceId) {
    if (
      typeof data.sourceId !== "string" ||
      data.sourceId.length === 0 ||
      Buffer.byteLength(data.sourceId, "utf8") > MAX_SOURCE_ID_LENGTH
    ) {
      return undefined;
    }
    sourceId = data.sourceId;
  }

  const hasTurnId = Object.hasOwn(data, "turnId");
  let turnId: string | undefined;
  if (hasTurnId) {
    if (
      typeof data.turnId !== "string" ||
      data.turnId.length === 0 ||
      Buffer.byteLength(data.turnId, "utf8") > MAX_TURN_ID_LENGTH
    ) {
      return undefined;
    }
    turnId = data.turnId;
  }

  const hasScope = Object.hasOwn(data, "scope");
  let scope: "source" | undefined;
  if (hasScope) {
    if (data.scope !== "source") return undefined;
    scope = "source";
  }

  const hasIdSelector = (completionIds?.length ?? 0) > 0;
  const hasSourceSelector =
    source !== undefined ||
    sourceId !== undefined ||
    turnId !== undefined ||
    scope !== undefined;
  if (
    (hasIdSelector && hasSourceSelector) ||
    (hasSourceSelector && (source === undefined || sourceId === undefined)) ||
    (!hasIdSelector && !hasSourceSelector)
  ) {
    return undefined;
  }
  if (source === "interactive") {
    // Older source-only receipts omitted scope; migrate them to the explicit
    // source selector while never treating them as a turn wildcard.
    if (turnId === undefined && scope === undefined) scope = "source";
    if (turnId !== undefined && scope !== undefined) return undefined;
  } else if (turnId !== undefined || scope !== undefined) {
    return undefined;
  }

  if (
    typeof data.consumedAt !== "number" ||
    !Number.isFinite(data.consumedAt) ||
    data.consumedAt < 0
  ) {
    return undefined;
  }
  if (
    data.reason !== "manual" &&
    data.reason !== "manifest" &&
    data.reason !== "lifecycle"
  ) {
    return undefined;
  }
  const base = {
    schemaVersion:
      COMPLETION_RECORD_SCHEMA_VERSION as typeof COMPLETION_RECORD_SCHEMA_VERSION,
    consumedAt: data.consumedAt,
    reason: data.reason,
  } as const;
  if (completionIds !== undefined) return { ...base, completionIds };
  if (source === "interactive") {
    return turnId !== undefined
      ? { ...base, source, sourceId: sourceId!, turnId }
      : { ...base, source, sourceId: sourceId!, scope: "source" as const };
  }
  return { ...base, source: source!, sourceId: sourceId! };
}

function consumptionFromEntry(
  entry: unknown,
): CompletionConsumption | undefined {
  if (entryCustomType(entry) !== COMPLETION_CONSUMED_ENTRY_TYPE) {
    return undefined;
  }
  const consumption = normalizeConsumption(entryData(entry));
  return consumption?.reason === "manual" ? undefined : consumption;
}

function matchesConsumption(
  record: CompletionRecord,
  consumption: CompletionConsumption,
): boolean {
  if ("completionIds" in consumption) {
    return consumption.completionIds.includes(record.completionId);
  }
  if (
    record.source !== consumption.source ||
    record.sourceId !== consumption.sourceId
  ) {
    return false;
  }
  if (consumption.source === "interactive") {
    return "scope" in consumption
      ? record.turnId === undefined
      : record.turnId === consumption.turnId;
  }
  return record.turnId === undefined;
}

function entriesFor(state: CompletionCoordinatorState): unknown[] {
  const scope = resolveLiveSessionScope(state.owner);
  try {
    const entries = scope?.sessionManager?.getEntries?.();
    return Array.isArray(entries) ? entries : [];
  } catch {
    return [];
  }
}

function sessionLedgerFile(owner: SessionOwnerToken, name: string): string {
  const scope = resolveLiveSessionScope(owner);
  const identity = sessionId(scope) ?? `owner-${owner.id}-${owner.generation}`;
  let root: string | undefined;
  try {
    root = scope?.sessionManager?.getSessionDir?.();
  } catch {
    /* A partial or stale manager cannot provide durable parent-private storage. */
  }
  return sessionLedgerPath(
    root && root.length > 0 ? root : getProcessPrivateLedgerRoot(),
    identity,
    name,
  );
}

function completionOverflowPath(owner: SessionOwnerToken): string {
  return sessionLedgerFile(owner, "subagentura-completion-overflow");
}

function completionConsumptionPath(owner: SessionOwnerToken): string {
  return sessionLedgerFile(owner, "subagentura-completion-consumed");
}

function parseLedgerCompletion(line: string): CompletionRecord | undefined {
  try {
    return normalizeRecord(parseJsonValue(line));
  } catch {
    return undefined;
  }
}

function overflowLedgerMeta(line: string):
  | {
      rotated: boolean;
      retiredThrough?: number;
      retirementBlocked: boolean;
      retirementBlockedAt?: number;
    }
  | undefined {
  try {
    const value = parseJsonRecord(line);
    if (value?.kind !== "overflow-meta") return undefined;
    return {
      rotated: value.rotated === true,
      retirementBlocked: value.retirementBlocked === true,
      ...(typeof value.retirementBlockedAt === "number" &&
      Number.isSafeInteger(value.retirementBlockedAt) &&
      value.retirementBlockedAt >= 0 &&
      value.retirementBlockedAt <= MAX_COMPLETION_SEQUENCE
        ? { retirementBlockedAt: value.retirementBlockedAt }
        : {}),
      ...(typeof value.retiredThrough === "number" &&
      Number.isSafeInteger(value.retiredThrough) &&
      value.retiredThrough >= 0 &&
      value.retiredThrough <= MAX_COMPLETION_SEQUENCE
        ? { retiredThrough: value.retiredThrough }
        : {}),
    };
  } catch {
    return undefined;
  }
}

function overflowNoticeFingerprint(
  overflow: Pick<
    CompletionOverflowState,
    | "count"
    | "rotated"
    | "appendFailures"
    | "retirementBlocked"
    | "retirementBlockedAt"
    | "failedIds"
    | "failedRecordsOmitted"
  >,
): string {
  return JSON.stringify({
    hasRetainedRecords: overflow.count > 0,
    rotated: overflow.rotated,
    appendFailed: overflow.appendFailures > 0,
    failedIds: overflow.failedIds,
    failedRecordsOmitted: overflow.failedRecordsOmitted,
    retirementBlocked: overflow.retirementBlocked,
    retirementBlockedAt: overflow.retirementBlockedAt,
  });
}

function markOverflowNoticeDirty(
  state: CompletionCoordinatorState,
  previousFingerprint: string,
): void {
  if (overflowNoticeFingerprint(state.overflow) !== previousFingerprint) {
    state.overflow.noticeGeneration++;
  }
}

function overflowIndexFromLedger(
  owner: SessionOwnerToken,
  path: string,
): {
  ids: Set<string>;
  count: number;
  rotated: boolean;
  retiredThrough?: number;
  retirementBlocked: boolean;
  retirementBlockedAt?: number;
  failed: boolean;
} {
  const ids = new Set<string>();
  let count = 0;
  let rotated = false;
  let retiredThrough: number | undefined;
  let retirementBlocked = false;
  let retirementBlockedAt: number | undefined;
  let failed = false;
  try {
    const loaded = readLedgerLines(path, MAX_LEDGER_BYTES);
    rotated = loaded.truncated;
    for (const line of loaded.lines) {
      const meta = overflowLedgerMeta(line);
      if (meta) {
        rotated ||= meta.rotated;
        if (meta.retiredThrough !== undefined) {
          retiredThrough = Math.max(retiredThrough ?? 0, meta.retiredThrough);
        }
        retirementBlocked = meta.retirementBlocked;
        retirementBlockedAt = meta.retirementBlockedAt;
        continue;
      }
      const record = parseLedgerCompletion(line);
      if (
        !record ||
        record.ownerSessionId !== sessionId(resolveLiveSessionScope(owner))
      ) {
        continue;
      }
      if (ids.has(record.completionId)) continue;
      ids.add(record.completionId);
      count++;
      if (ids.size > MAX_LEDGER_RECORDS) {
        const oldest = ids.values().next().value as string | undefined;
        if (oldest) ids.delete(oldest);
        rotated = true;
      }
    }
  } catch (error) {
    failed = true;
    debugLog("warn", "completion_ledger_read_failed", {
      path,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return {
    ids,
    count: Math.min(count, MAX_LEDGER_RECORDS),
    rotated,
    ...(retiredThrough !== undefined ? { retiredThrough } : {}),
    retirementBlocked,
    ...(retirementBlockedAt !== undefined ? { retirementBlockedAt } : {}),
    failed,
  };
}

function loadOverflowState(owner: SessionOwnerToken): CompletionOverflowState {
  const path = completionOverflowPath(owner);
  const index = overflowIndexFromLedger(owner, path);
  const state: CompletionOverflowState = {
    path,
    ids: index.ids,
    count: index.count,
    rotated: index.rotated,
    retiredThrough: index.retiredThrough,
    retirementBlocked: index.retirementBlocked,
    retirementBlockedAt: index.retirementBlockedAt,
    pendingRecords: new Map(),
    retirementMetadataDirty: false,
    appendFailures: index.failed ? 1 : 0,
    noticeGeneration: 0,
    noticeDeliveredGeneration: 0,
    failedIds: [],
    failedRecords: [],
    failedRecordsOmitted: 0,
  };
  if (
    state.count > 0 ||
    state.rotated ||
    state.appendFailures > 0 ||
    state.retirementBlocked
  ) {
    state.noticeGeneration = 1;
  }
  return state;
}

function parsedFallbackConsumption(
  line: string,
): CompletionConsumption | undefined {
  try {
    return normalizeConsumption(parseJsonValue(line));
  } catch {
    return undefined;
  }
}

function expectationMatchesConsumption(
  expectation: CompletionExpectation,
  consumption: CompletionConsumption,
): boolean {
  if ("completionIds" in consumption) {
    return consumption.completionIds.includes(expectation.completionId);
  }
  if (
    consumption.source !== expectation.source ||
    consumption.sourceId !== expectation.sourceId
  ) {
    return false;
  }
  if (consumption.source === "interactive") {
    return "scope" in consumption
      ? expectation.turnId === undefined
      : consumption.turnId === expectation.turnId;
  }
  return expectation.turnId === undefined;
}

function reconcileFallbackConsumptions(
  state: CompletionCoordinatorState,
): void {
  const records = [...state.records.values()];
  for (const completionId of state.deferredConsumedIds) {
    if (!state.records.has(completionId)) continue;
    state.consumed.add(completionId);
    state.dispatchAttempted.delete(completionId);
    state.deferredConsumedIds.delete(completionId);
    state.fallbackExpectations.delete(completionId);
  }
  if (!state.consumptionRecoveryPrepared) return;
  const matchedExpectationIds = new Set<string>();
  for (const consumption of state.sourceConsumptions) {
    for (const record of records) {
      if (
        !state.fallbackExpectations.has(record.completionId) &&
        matchesConsumption(record, consumption)
      ) {
        state.consumed.add(record.completionId);
        state.dispatchAttempted.delete(record.completionId);
      }
    }
    for (const expectation of state.fallbackExpectations.values()) {
      if (expectationMatchesConsumption(expectation, consumption)) {
        state.deferredConsumedIds.add(expectation.completionId);
        matchedExpectationIds.add(expectation.completionId);
      }
    }
  }
  for (const record of records) {
    if (state.deferredConsumedIds.delete(record.completionId)) {
      state.consumed.add(record.completionId);
      state.dispatchAttempted.delete(record.completionId);
      state.fallbackExpectations.delete(record.completionId);
    }
  }
  for (const completionId of matchedExpectationIds) {
    if (!state.deferredConsumedIds.has(completionId)) {
      state.fallbackExpectations.delete(completionId);
    }
  }
  state.fallbackReceiptScanPending = state.fallbackExpectations.size > 0;
}

function fallbackConsumptionMatches(
  state: CompletionCoordinatorState,
  selector: CompletionConsumptionSelector,
): boolean {
  return state.sourceConsumptions.some((consumption) => {
    if (!("source" in consumption)) return false;
    if (
      consumption.source !== selector.source ||
      consumption.sourceId !== selector.sourceId
    ) {
      return false;
    }
    if (selector.source === "interactive") {
      return "scope" in selector
        ? "scope" in consumption
          ? consumption.scope === "source"
          : false
        : "turnId" in consumption && consumption.turnId === selector.turnId;
    }
    return true;
  });
}

function refreshOverflowIndex(state: CompletionCoordinatorState): void {
  const index = overflowIndexFromLedger(state.owner, state.overflow.path);
  state.overflow.ids = index.ids;
  state.overflow.count = index.count;
  state.overflow.rotated ||= index.rotated;
  if (!index.failed) {
    state.overflow.retirementBlocked = index.retirementBlocked;
    state.overflow.retirementBlockedAt = index.retirementBlockedAt;
  }
  if (index.retiredThrough !== undefined) {
    state.overflow.retiredThrough = Math.max(
      state.overflow.retiredThrough ?? 0,
      index.retiredThrough,
    );
  }
  if (index.failed) state.overflow.appendFailures++;
}

function appendOverflowRecord(
  state: CompletionCoordinatorState,
  record: CompletionRecord,
): boolean {
  const previousFingerprint = overflowNoticeFingerprint(state.overflow);
  const previousRetiredThrough = state.overflow.retiredThrough;
  const wasPending = state.overflow.pendingRecords.has(record.completionId);
  const resolvesBlocked =
    state.overflow.retirementBlocked &&
    (state.overflow.retirementBlockedAt === undefined
      ? wasPending || state.overflow.pendingRecords.size === 0
      : record.sequence === state.overflow.retirementBlockedAt);
  const nextRetirementBlocked =
    state.overflow.retirementBlocked && !resolvesBlocked;
  const nextRetirementBlockedAt = nextRetirementBlocked
    ? state.overflow.retirementBlockedAt
    : undefined;
  const nextRetiredThrough =
    !nextRetirementBlocked && record.sequence !== undefined
      ? Math.max(previousRetiredThrough ?? 0, record.sequence)
      : previousRetiredThrough;
  const retirementStateChanged =
    state.overflow.retirementBlocked !== nextRetirementBlocked ||
    state.overflow.retirementBlockedAt !== nextRetirementBlockedAt;
  try {
    const result = appendLedgerLine(
      state.overflow.path,
      JSON.stringify(record),
      { maxRecords: MAX_LEDGER_RECORDS, maxBytes: MAX_LEDGER_BYTES },
    );
    state.overflow.rotated ||= result.dropped > 0;
    if (
      result.dropped > 0 ||
      state.overflow.retirementMetadataDirty ||
      retirementStateChanged
    ) {
      const meta = appendLedgerLine(
        state.overflow.path,
        JSON.stringify({
          kind: "overflow-meta",
          rotated: state.overflow.rotated,
          ...(nextRetiredThrough !== undefined
            ? { retiredThrough: nextRetiredThrough }
            : {}),
          retirementBlocked: nextRetirementBlocked,
          ...(nextRetirementBlockedAt !== undefined
            ? { retirementBlockedAt: nextRetirementBlockedAt }
            : {}),
        }),
        { maxRecords: MAX_LEDGER_RECORDS, maxBytes: MAX_LEDGER_BYTES },
      );
      state.overflow.rotated ||= meta.dropped > 0;
      if (meta.dropped > 0 && state.overflow.rotated) {
        appendLedgerLine(
          state.overflow.path,
          JSON.stringify({
            kind: "overflow-meta",
            rotated: true,
            ...(nextRetiredThrough !== undefined
              ? { retiredThrough: nextRetiredThrough }
              : {}),
            retirementBlocked: nextRetirementBlocked,
            ...(nextRetirementBlockedAt !== undefined
              ? { retirementBlockedAt: nextRetirementBlockedAt }
              : {}),
          }),
          { maxRecords: MAX_LEDGER_RECORDS, maxBytes: MAX_LEDGER_BYTES },
        );
      }
      state.overflow.retirementMetadataDirty = false;
    }
    state.overflow.retiredThrough = nextRetiredThrough;
    state.overflow.retirementBlocked = nextRetirementBlocked;
    state.overflow.retirementBlockedAt = nextRetirementBlockedAt;
    state.overflow.pendingRecords.delete(record.completionId);
    state.overflow.failedRecords = state.overflow.failedRecords.filter(
      (failed) => failed.completionId !== record.completionId,
    );
    state.overflow.failedIds = state.overflow.failedIds.filter(
      (id) => id !== record.completionId,
    );
    state.records.delete(record.completionId);
    state.pendingNotices.delete(record.completionId);
    state.dispatchAttempted.delete(record.completionId);
    refreshOverflowIndex(state);
    markOverflowNoticeDirty(state, previousFingerprint);
    return true;
  } catch (error) {
    const failureKnown =
      wasPending ||
      state.overflow.failedRecords.some(
        (failed) => failed.completionId === record.completionId,
      );
    state.overflow.appendFailures++;
    state.overflow.retirementBlocked = true;
    state.overflow.retirementMetadataDirty = true;
    if (record.sequence !== undefined) {
      state.overflow.retirementBlockedAt = Math.min(
        state.overflow.retirementBlockedAt ?? record.sequence,
        record.sequence,
      );
    }
    if (
      !state.overflow.pendingRecords.has(record.completionId) &&
      state.overflow.pendingRecords.size < MAX_PENDING_OVERFLOW_RECORDS
    ) {
      state.overflow.pendingRecords.set(record.completionId, record);
    }
    if (!failureKnown) {
      if (state.overflow.failedRecords.length < MAX_FAILED_OVERFLOW_RECORDS) {
        state.overflow.failedRecords.push(record);
        state.overflow.failedIds.push(record.completionId);
      } else {
        state.overflow.failedRecordsOmitted++;
      }
    }
    markOverflowNoticeDirty(state, previousFingerprint);
    debugLog("warn", "completion_overflow_persist_failed", {
      completionId: record.completionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

function completionOverflowMessage(
  state: CompletionCoordinatorState,
): ReturnType<typeof manifestMessage> {
  const path = state.overflow.path;
  return {
    customType: COMPLETION_MANIFEST_TYPE,
    content: [
      "<completion-manifest>",
      "Completion metadata exceeded the in-memory bound; inspect the bounded ledger selector for retained identities.",
      JSON.stringify({
        completionId: "completion-overflow",
        status: "done",
        failure: {
          status:
            state.overflow.appendFailures > 0
              ? "ledger_append_failed"
              : state.overflow.rotated
                ? "ledger_rotated"
                : "none",
          completionIds: state.overflow.failedIds,
          retainedRecords: state.overflow.failedRecords.map((record) =>
            compactRecord(record, false),
          ),
          omittedRecords: state.overflow.failedRecordsOmitted,
          retirementBlocked: state.overflow.retirementBlocked,
        },
        retrieve: `read(path: ${JSON.stringify(path)})`,
        references: [
          { label: "ledger", value: path },
          { label: "records", value: String(state.overflow.count) },
          { label: "rotated", value: String(state.overflow.rotated) },
          {
            label: "append failures",
            value: String(state.overflow.appendFailures),
          },
          {
            label: "retirement blocked",
            value: String(state.overflow.retirementBlocked),
          },
        ],
      }),
      "</completion-manifest>",
    ].join("\n"),
    display: false,
    details: {
      schemaVersion: COMPLETION_RECORD_SCHEMA_VERSION,
      completionIds: [],
      groups: [],
      overflowPath: path,
      overflowCount: state.overflow.count,
      overflowRotated: state.overflow.rotated,
      overflowAppendFailures: state.overflow.appendFailures,
      overflowFailedIds: state.overflow.failedIds,
      overflowFailedRetained: state.overflow.failedRecords.length,
      overflowFailedOmitted: state.overflow.failedRecordsOmitted,
      overflowRetirementBlocked: state.overflow.retirementBlocked,
      overflowNoticeGeneration: state.overflow.noticeGeneration,
    },
  };
}

function reconcileState(state: CompletionCoordinatorState): void {
  const entries = entriesFor(state);
  const startIndex =
    entries.length >= state.sessionEntryCount ? state.sessionEntryCount : 0;
  const completionEntries = new Map<string, CompletionRecord>();
  const manifestIds = new Set<string>();
  const consumptions: CompletionConsumption[] = [];
  const currentSessionId = sessionId(resolveLiveSessionScope(state.owner));
  for (let index = startIndex; index < entries.length; index++) {
    const entry = entries[index];
    if (entryCustomType(entry) === COMPLETION_ENTRY_TYPE) {
      try {
        const parsed = normalizeRecord(entryData(entry));
        if (parsed.ownerSessionId === currentSessionId) {
          const sequence = parsed.sequence ?? index;
          const record =
            parsed.sequence === undefined ? { ...parsed, sequence } : parsed;
          state.nextCompletionSequence = Math.max(
            state.nextCompletionSequence,
            sequence + 1,
          );
          completionEntries.set(record.completionId, record);
          if (record.policy === "group") {
            const group = state.groups.get(record.groupId!) ?? {
              groupId: record.groupId!,
              members: new Set<string>(),
              terminalMembers: new Set<string>(),
              sealed: false,
            };
            group.members.add(`${record.source}:${record.sourceId}`);
            group.terminalMembers.add(`${record.source}:${record.sourceId}`);
            state.groups.set(group.groupId, group);
          }
        }
      } catch {
        /* malformed custom entries are ignored */
      }
    }
    if (entryCustomType(entry) === COMPLETION_MANIFEST_TYPE) {
      const data = objectRecord(entryData(entry));
      if (data?.overflowPath === state.overflow.path) {
        state.reportedDeliveryFailures?.clear();
        const generation =
          typeof data.overflowNoticeGeneration === "number" &&
          Number.isSafeInteger(data.overflowNoticeGeneration) &&
          data.overflowNoticeGeneration >= 0
            ? data.overflowNoticeGeneration
            : state.overflow.noticeGeneration;
        state.overflow.noticeDeliveredGeneration = Math.max(
          state.overflow.noticeDeliveredGeneration,
          Math.min(generation, state.overflow.noticeGeneration),
        );
        state.overflow.noticeAttemptedGeneration = undefined;
      }
    }
    for (const id of completionIdsFromManifest(entry)) manifestIds.add(id);
    const consumption = consumptionFromEntry(entry);
    if (consumption) consumptions.push(consumption);
  }
  state.sessionEntryCount = entries.length;
  for (const record of completionEntries.values()) {
    if (
      state.overflow.ids.has(record.completionId) ||
      (state.overflow.retiredThrough !== undefined &&
        record.sequence !== undefined &&
        record.sequence <= state.overflow.retiredThrough)
    ) {
      continue;
    }
    state.records.set(record.completionId, record);
    state.pendingNotices.delete(record.completionId);
  }
  const mergedConsumptions = new Map<string, CompletionConsumption>();
  for (const consumption of state.sourceConsumptions) {
    mergedConsumptions.set(JSON.stringify(consumption), consumption);
  }
  for (const consumption of consumptions) {
    mergedConsumptions.set(JSON.stringify(consumption), consumption);
  }
  state.sourceConsumptions = [...mergedConsumptions.values()].slice(
    -MAX_COMPLETION_RECORDS,
  );
  reconcileFallbackConsumptions(state);
  const markConsumed = (record: CompletionRecord): void => {
    state.consumed.add(record.completionId);
    state.dispatchAttempted.delete(record.completionId);
    state.fallbackExpectations.delete(record.completionId);
  };
  for (const record of completionEntries.values()) {
    if (
      !state.fallbackExpectations.has(record.completionId) &&
      state.sourceConsumptions.some((consumption) =>
        matchesConsumption(record, consumption),
      )
    ) {
      markConsumed(record);
    }
  }
  for (const completionId of manifestIds) {
    const record = state.records.get(completionId);
    if (record) {
      state.reportedDeliveryFailures?.clear();
      markConsumed(record);
    }
  }
  if (consumptions.length === 0) return;
  for (const record of state.records.values()) {
    if (state.fallbackExpectations.has(record.completionId)) continue;
    if (
      consumptions.some((consumption) =>
        matchesConsumption(record, consumption),
      )
    ) {
      markConsumed(record);
    }
  }
}
function getState(
  owner?: SessionOwnerToken,
  options: { reconcile?: boolean } = {},
): CompletionCoordinatorState | undefined {
  const resolvedOwner = effectiveOwner(owner);
  if (!resolvedOwner) return undefined;
  const scope = resolveLiveSessionScope(resolvedOwner);
  if (!scope) return undefined;
  const key = ownerKey(resolvedOwner);
  const existing = coordinatorRegistry().get(key);
  if (existing && existing.pi === scope.pi) return existing;
  const created: CompletionCoordinatorState = {
    owner: resolvedOwner,
    pi: scope.pi,
    records: new Map(),
    pendingNotices: new Map(),
    consumed: new Set(),
    dispatchAttempted: new Set(),
    sourceConsumptions: [],
    flushScheduled: false,
    humanInputPending: false,
    turnStarting: false,
    groups: new Map(),
    sessionEntryCount: 0,
    nextCompletionSequence: 0,
    consumptionLedgerPath: completionConsumptionPath(resolvedOwner),
    fallbackReceiptOffset: 0,
    fallbackReceiptDropping: false,
    fallbackReceiptScanPending: true,
    fallbackReceiptScanLimitedNotified: false,
    fallbackExpectations: new Map(),
    deferredConsumedIds: new Set(),
    groupReservations: new Map(),
    reservedGroups: new Set(),
    groupsSealed: false,
    overflow: undefined as unknown as CompletionOverflowState,
    manifestRetryAttempt: 0,
    manifestRetryExhausted: false,
    consumptionRecoveryPrepared: false,
    consumptionRecoveryRevision: 0,
    consumptionRecoveryRetryAttempt: 0,
    consumptionAppendTail: Promise.resolve(),
    pendingConsumptionWrites: 0,
  };
  created.overflow = loadOverflowState(resolvedOwner);
  coordinatorRegistry().set(key, created);
  if (options.reconcile !== false) {
    reconcileState(created);
    pruneCoordinatorState(created);
  }
  return created;
}

function completionMemberKey(
  source: CompletionSource,
  sourceId: string,
): string {
  return `${source}:${sourceId}`;
}

function groupIsReady(
  state: CompletionCoordinatorState,
  record: CompletionRecord,
): boolean {
  if (record.policy === "each") return true;
  const group = state.groups.get(record.groupId!);
  if (!group?.sealed || group.members.size === 0) return false;
  return [...group.members].every((member) =>
    group.terminalMembers.has(member),
  );
}

function retryPendingOverflowRecords(state: CompletionCoordinatorState): void {
  const pending = [...state.overflow.pendingRecords.values()].sort(
    (left, right) =>
      (left.sequence ?? Number.MAX_SAFE_INTEGER) -
      (right.sequence ?? Number.MAX_SAFE_INTEGER),
  );
  for (const record of pending) {
    if (!appendOverflowRecord(state, record)) break;
  }
}

function pruneCoordinatorState(state: CompletionCoordinatorState): void {
  retryPendingOverflowRecords(state);
  if (state.records.size <= MAX_COMPLETION_RECORDS) return;
  const records = [...state.records.values()].sort(
    (left, right) =>
      (left.sequence ?? Number.MAX_SAFE_INTEGER) -
      (right.sequence ?? Number.MAX_SAFE_INTEGER),
  );
  for (const record of records) {
    if (state.records.size <= MAX_COMPLETION_RECORDS) break;
    if (!state.consumed.has(record.completionId)) continue;
    state.records.delete(record.completionId);
    state.consumed.delete(record.completionId);
    state.dispatchAttempted.delete(record.completionId);
    state.fallbackExpectations.delete(record.completionId);
    state.deferredConsumedIds.delete(record.completionId);
  }
  for (const record of records) {
    if (state.records.size <= MAX_COMPLETION_RECORDS) break;
    if (state.consumed.has(record.completionId)) continue;
    if (state.overflow.pendingRecords.has(record.completionId)) continue;
    appendOverflowRecord(state, record);
    state.records.delete(record.completionId);
    state.pendingNotices.delete(record.completionId);
    state.dispatchAttempted.delete(record.completionId);
    state.fallbackExpectations.delete(record.completionId);
    state.deferredConsumedIds.delete(record.completionId);
  }
}

function readyRecords(state: CompletionCoordinatorState): CompletionRecord[] {
  reconcileState(state);
  pruneCoordinatorState(state);
  const records = [...state.records.values()];
  // Errors bypass the group barrier; parent-turn safety checks still apply.
  return records.filter(
    (record) =>
      !state.consumed.has(record.completionId) &&
      !state.sourceConsumptions.some((consumption) =>
        matchesConsumption(record, consumption),
      ) &&
      !state.dispatchAttempted.has(record.completionId) &&
      (record.status === "error" || groupIsReady(state, record)),
  );
}

function maxKnownCompletionAge(
  records: readonly CompletionRecord[],
  now = Date.now(),
): number | undefined {
  let maximum: number | undefined;
  for (const record of records) {
    const timestamp =
      record.source === "interactive"
        ? record.telemetryCompletedAt
        : record.completedAt;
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

/**
 * Return the oldest known completion age for a manifest batch. The caller
 * supplies only coordinator-owned completion ids; missing records/timestamps
 * are deliberately ignored so unavailable latency is not reported as zero.
 */
export function completionLatencyForIds(
  completionIds: readonly string[],
  owner?: SessionOwnerToken,
): number | undefined {
  const state = getState(owner);
  if (!state || completionIds.length === 0) return undefined;
  return maxKnownCompletionAge(
    completionIds.flatMap((completionId) => {
      const record = state.records.get(completionId);
      return record ? [record] : [];
    }),
  );
}

export async function prepareCompletionRecovery(
  owner?: SessionOwnerToken,
): Promise<void> {
  const state = getState(owner, { reconcile: false });
  const queues = consumptionLedgerQueues();
  if (!state) return;
  const currentRevision =
    queues.revisions.get(state.consumptionLedgerPath) ?? 0;
  if (
    state.consumptionRecoveryPrepared &&
    state.consumptionRecoveryRevision === currentRevision &&
    !queues.unverified.has(state.consumptionLedgerPath)
  )
    return;
  if (state.consumptionRecoveryPromise) return state.consumptionRecoveryPromise;
  const generation = state.owner.generation;
  const preparation = (async () => {
    const isOwnerCurrent = () =>
      coordinatorRegistry().get(ownerKey(state.owner)) === state &&
      state.owner.generation === generation &&
      resolveLiveSessionScope(state.owner) !== undefined;
    try {
      const consumptions: CompletionConsumption[] = [];
      const verificationToken = queues.unverified.get(
        state.consumptionLedgerPath,
      );
      const verificationRevision =
        queues.revisions.get(state.consumptionLedgerPath) ?? 0;
      const deferredConsumedIds = new Set(state.deferredConsumedIds);
      const isCurrent = () =>
        isOwnerCurrent() &&
        queues.unverified.get(state.consumptionLedgerPath) ===
          verificationToken &&
        (queues.revisions.get(state.consumptionLedgerPath) ?? 0) ===
          verificationRevision;
      if (!isOwnerCurrent()) return;
      reconcileState(state);
      const consumed = new Set(state.consumed);
      const result = await scanLedgerLinesAsync(
        state.consumptionLedgerPath,
        MAX_FALLBACK_RECEIPT_LINE_BYTES,
        (lines) => {
          for (const line of lines) {
            const consumption = parsedFallbackConsumption(line);
            if (!consumption) continue;
            consumptions.push(consumption);
            if (consumptions.length > MAX_FALLBACK_RECEIPT_RECORDS) {
              consumptions.shift();
            }
            for (const expectation of state.fallbackExpectations.values()) {
              if (expectationMatchesConsumption(expectation, consumption)) {
                deferredConsumedIds.add(expectation.completionId);
              }
            }
            for (const record of state.records.values()) {
              if (
                !state.fallbackExpectations.has(record.completionId) &&
                matchesConsumption(record, consumption)
              ) {
                consumed.add(record.completionId);
              }
            }
          }
        },
        {
          maxScanBytes: MAX_LEDGER_BYTES,
          maxRecords: MAX_FALLBACK_RECEIPT_RECORDS,
          isCurrent,
        },
      );
      if (!isOwnerCurrent()) return;
      if (
        queues.unverified.get(state.consumptionLedgerPath) !== verificationToken
      ) {
        throw new Error("Completion receipt ledger changed during recovery");
      }
      if (!result)
        throw new Error("Completion receipt recovery was interrupted");
      if (
        coordinatorRegistry().get(ownerKey(state.owner)) !== state ||
        state.owner.generation !== generation ||
        !resolveLiveSessionScope(state.owner)
      )
        return;
      if (
        queues.unverified.get(state.consumptionLedgerPath) !== verificationToken
      ) {
        throw new Error("Completion receipt ledger changed during recovery");
      }
      if (
        (queues.revisions.get(state.consumptionLedgerPath) ?? 0) !==
        verificationRevision
      ) {
        throw new Error("Completion receipt ledger changed during recovery");
      }
      state.fallbackReceiptOffset = result.nextOffset;
      state.fallbackReceiptScanPending = result.truncated;
      state.consumed.clear();
      for (const completionId of consumed) state.consumed.add(completionId);
      state.sourceConsumptions = consumptions.slice(
        -MAX_FALLBACK_RECEIPT_RECORDS,
      );
      state.deferredConsumedIds.clear();
      for (const completionId of deferredConsumedIds) {
        state.deferredConsumedIds.add(completionId);
      }
      if (verificationToken !== undefined) {
        queues.unverified.delete(state.consumptionLedgerPath);
      }
      if (state.consumptionRecoveryRetryTimer) {
        clearTimeout(state.consumptionRecoveryRetryTimer);
        state.consumptionRecoveryRetryTimer = undefined;
      }
      state.consumptionRecoveryRetryAttempt = 0;
      state.consumptionRecoveryPrepared = true;
      state.consumptionRecoveryRevision = verificationRevision;
      reconcileState(state);
      pruneCoordinatorState(state);
    } catch (error) {
      if (!isOwnerCurrent()) return;
      queues.nextToken++;
      queues.unverified.set(state.consumptionLedgerPath, queues.nextToken);
      debugLog("warn", "completion_consumption_ledger_read_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } finally {
      state.consumptionRecoveryPromise = undefined;
    }
  })();
  state.consumptionRecoveryPromise = preparation;
  return preparation;
}

function appendConsumption(
  state: CompletionCoordinatorState,
  consumption: CompletionConsumption,
): boolean {
  // Pi exposes new entries in memory before its disk write can fail. Persist
  // our receipt first so reconciliation never sees an uncommitted consumption.
  let durable = false;
  try {
    if (consumptionLedgerQueues().pending.get(state.consumptionLedgerPath)) {
      throw new Error("Manual receipt append is in progress");
    }
    appendLedgerLineLossless(
      state.consumptionLedgerPath,
      JSON.stringify(consumption),
    );
    durable = true;
  } catch (error) {
    debugLog("warn", "completion_consumption_ledger_write_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    reportCompletionDeliveryFailure(state, "consumption_persistence", 0);
    // Retirement must still suppress jobs that shutdown removes permanently.
    if (consumption.reason !== "lifecycle") return false;
  }
  if (typeof state.pi.appendEntry === "function") {
    try {
      state.pi.appendEntry(COMPLETION_CONSUMED_ENTRY_TYPE, consumption);
      durable = true;
    } catch (error) {
      debugLog("warn", "completion_consumption_persist_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      reportCompletionDeliveryFailure(state, "consumption_persistence");
    }
  } else if (!durable) {
    reportCompletionDeliveryFailure(state, "consumption_persistence");
  }
  if (!durable) return false;
  state.reportedDeliveryFailures?.delete("consumption_persistence");
  state.sourceConsumptions.push(consumption);
  if (state.sourceConsumptions.length > MAX_COMPLETION_RECORDS) {
    state.sourceConsumptions.shift();
  }
  for (const expectation of state.fallbackExpectations.values()) {
    if (expectationMatchesConsumption(expectation, consumption)) {
      state.deferredConsumedIds.add(expectation.completionId);
    }
  }
  for (const record of state.records.values()) {
    if (matchesConsumption(record, consumption)) {
      state.consumed.add(record.completionId);
      state.dispatchAttempted.delete(record.completionId);
      state.fallbackExpectations.delete(record.completionId);
    }
  }
  return true;
}

function reportCompletionDeliveryFailure(
  state: CompletionCoordinatorState,
  failureStage: TelemetryCompletionFailureStage,
  retryAttempt = state.manifestRetryAttempt,
): void {
  const telemetry = resolveLiveSessionScope(state.owner)?.telemetry;
  if (!telemetry?.enabled || !telemetry.active) return;
  // One event per failure episode and stage; successful persistence or
  // manifest delivery clears the episode. Polling and exhausted retries must
  // not flood capture.
  const reported = (state.reportedDeliveryFailures ??= new Set());
  if (reported.has(failureStage)) return;
  reported.add(failureStage);
  captureTelemetry(telemetry, {
    event: "completion_delivery_failed",
    failure_stage: failureStage,
    retry_attempt: retryAttempt,
  });
}

function persistPendingNotices(state: CompletionCoordinatorState): boolean {
  const appendEntry = state.pi.appendEntry;
  if (
    resolveLiveSessionScope(state.owner)?.recoveryPending ||
    consumptionLedgerQueues().pending.has(state.consumptionLedgerPath) ||
    consumptionLedgerQueues().unverified.has(state.consumptionLedgerPath) ||
    hasStaleConsumptionRevision(state)
  )
    return false;
  if (typeof appendEntry !== "function") {
    reportCompletionDeliveryFailure(state, "completion_publication", 0);
    return false;
  }
  for (const [completionId, record] of state.pendingNotices) {
    try {
      appendEntry.call(state.pi, COMPLETION_ENTRY_TYPE, record);
      state.pendingNotices.delete(completionId);
    } catch (error) {
      debugLog("warn", "completion_notice_persist_failed", {
        completionId,
        error: error instanceof Error ? error.message : String(error),
      });
      reportCompletionDeliveryFailure(state, "completion_publication", 0);
      return false;
    }
  }
  state.reportedDeliveryFailures?.delete("completion_publication");
  return true;
}

function scheduleFlush(state: CompletionCoordinatorState): void {
  const queues = consumptionLedgerQueues();
  if (
    state.pendingConsumptionWrites > 0 ||
    queues.pending.has(state.consumptionLedgerPath) ||
    resolveLiveSessionScope(state.owner)?.recoveryPending
  ) {
    return;
  }
  if (queues.unverified.has(state.consumptionLedgerPath)) {
    if (
      !state.consumptionRecoveryRetryTimer &&
      !state.consumptionRecoveryPromise &&
      state.consumptionRecoveryRetryAttempt >= MAX_CONSUMPTION_RECOVERY_RETRIES
    ) {
      // A new delivery or settlement can restart one bounded recovery cycle.
      state.consumptionRecoveryRetryAttempt = 0;
    }
    scheduleConsumptionRecoveryRetry(state);
    return;
  }
  if (
    hasStaleConsumptionRevision(state) ||
    state.flushScheduled ||
    state.humanInputPending ||
    state.turnStarting ||
    resolveStreamingFlag(state.owner)
  ) {
    return;
  }
  state.flushScheduled = true;
  queueMicrotask(() => {
    state.flushScheduled = false;
    if (coordinatorRegistry().get(ownerKey(state.owner)) !== state) return;
    flushCompletionManifests(state.owner);
  });
}

const MAX_CONSUMPTION_RECOVERY_RETRIES = 3;

function scheduleConsumptionRecoveryRetry(
  state: CompletionCoordinatorState,
): void {
  if (state.consumptionRecoveryRetryTimer || state.consumptionRecoveryPromise)
    return;
  if (
    state.consumptionRecoveryRetryAttempt >= MAX_CONSUMPTION_RECOVERY_RETRIES
  ) {
    return;
  }
  const delay = 50 * 2 ** state.consumptionRecoveryRetryAttempt++;
  state.consumptionRecoveryRetryTimer = setTimeout(() => {
    state.consumptionRecoveryRetryTimer = undefined;
    if (coordinatorRegistry().get(ownerKey(state.owner)) !== state) return;
    void prepareCompletionRecovery(state.owner)
      .then(() => {
        state.consumptionRecoveryRetryAttempt = 0;
        scheduleFlush(state);
      })
      .catch(() => scheduleConsumptionRecoveryRetry(state));
  }, delay);
}

function scheduleManifestRetry(state: CompletionCoordinatorState): void {
  if (state.manifestRetryTimer || state.manifestRetryExhausted) return;
  if (state.manifestRetryAttempt >= MAX_MANIFEST_RETRY_ATTEMPTS) {
    state.manifestRetryExhausted = true;
    debugLog("warn", "completion_manifest_retry_exhausted", {
      attempts: state.manifestRetryAttempt,
    });
    reportCompletionDeliveryFailure(state, "retry_exhausted");
    return;
  }
  const delay = Math.min(
    50 * 2 ** Math.min(state.manifestRetryAttempt++, 7),
    5_000,
  );
  state.manifestRetryTimer = setTimeout(() => {
    state.manifestRetryTimer = undefined;
    flushCompletionManifests(state.owner);
  }, delay);
  state.manifestRetryTimer.unref?.();
}

export function registerCompletionCoordinator(
  pi: ExtensionAPI,
  _scope: SessionScope,
): void {
  if (typeof pi.registerEntryRenderer === "function") {
    pi.registerEntryRenderer<CompletionRecord>(
      COMPLETION_ENTRY_TYPE,
      (entry, options, theme) => {
        try {
          const record = normalizeRecord(entry.data);
          const icon =
            record.presentation === "completed-with-errors"
              ? "⚠"
              : record.status === "done"
                ? "✓"
                : record.status === "cancelled"
                  ? "○"
                  : "✕";
          const statusLabel =
            record.presentation === "completed-with-errors"
              ? "completed with errors"
              : record.status;
          const identity = record.turnId
            ? `${JSON.stringify(record.sourceId)}, turn ${JSON.stringify(record.turnId)}`
            : JSON.stringify(record.sourceId);
          const progress = record.groupComplete
            ? "; group complete"
            : record.groupRemaining !== undefined
              ? `; waiting for ${record.groupRemaining} more`
              : "";
          const details = options.expanded
            ? ` (${identity})\n${record.references
                .map(
                  (reference) =>
                    `  ${JSON.stringify(reference.label)}: ${JSON.stringify(reference.value)}`,
                )
                .join("\n")}`
            : "";
          return new Text(
            theme.fg(
              record.presentation === "completed-with-errors"
                ? "warning"
                : record.status === "error"
                  ? "error"
                  : "dim",
              `${formatCompletionMessage(record.label, `${icon} ${statusLabel}${progress}`)}${details}`,
            ),
            0,
            0,
          );
        } catch {
          return undefined;
        }
      },
    );
    pi.registerEntryRenderer(COMPLETION_CONSUMED_ENTRY_TYPE, () => undefined);
  }
}

export function reserveCompletionGroup(
  policy: CompletionPolicy | undefined,
  groupId: string | undefined,
  owner?: SessionOwnerToken,
): CompletionGroupReservation | undefined {
  if (policy !== "group") return undefined;
  const state = getState(owner);
  if (!state) return undefined;
  const normalizedGroupId = normalizeGroupId(groupId);
  const group = state.groups.get(normalizedGroupId);
  const hasReservation = state.reservedGroups.has(normalizedGroupId);
  if (group?.sealed) {
    throw new Error(`Completion group ${normalizedGroupId} is already sealed`);
  }
  if (state.groupsSealed && !group) {
    throw new Error(`Completion group ${normalizedGroupId} is already sealed`);
  }
  const reserved = state.groupReservations.get(normalizedGroupId) ?? 0;
  if ((group?.members.size ?? 0) + reserved >= MAX_GROUP_MEMBERS) {
    throw new Error(`Completion group ${normalizedGroupId} is full`);
  }
  const newGroup = !group && !state.reservedGroups.has(normalizedGroupId);
  if (
    newGroup &&
    !state.reservedGroups.has(normalizedGroupId) &&
    state.groups.size + state.reservedGroups.size >= MAX_COMPLETION_GROUPS
  ) {
    throw new Error("Too many completion groups in this parent session");
  }
  state.groupReservations.set(normalizedGroupId, reserved + 1);
  if (newGroup) state.reservedGroups.add(normalizedGroupId);
  return { state, groupId: normalizedGroupId, active: true, newGroup };
}

export function releaseCompletionGroup(
  reservation: CompletionGroupReservation | undefined,
): void {
  if (!reservation?.active) return;
  reservation.active = false;
  const count =
    reservation.state.groupReservations.get(reservation.groupId) ?? 0;
  if (count <= 1) {
    reservation.state.groupReservations.delete(reservation.groupId);
    reservation.state.reservedGroups.delete(reservation.groupId);
  } else {
    reservation.state.groupReservations.set(reservation.groupId, count - 1);
  }
}

export function assertCompletionGroupOpen(
  policy: CompletionPolicy | undefined,
  groupId: string | undefined,
  owner?: SessionOwnerToken,
): void {
  if (policy !== "group") return;
  const state = getState(owner);
  if (!state) return;
  const normalizedGroupId = normalizeGroupId(groupId);
  const group = state.groups.get(normalizedGroupId);
  const reserved = state.groupReservations.get(normalizedGroupId) ?? 0;
  if (group?.sealed && !state.reservedGroups.has(normalizedGroupId)) {
    throw new Error(`Completion group ${normalizedGroupId} is already sealed`);
  }
  if ((group?.members.size ?? 0) + reserved >= MAX_GROUP_MEMBERS) {
    throw new Error(`Completion group ${normalizedGroupId} is full`);
  }
  if (
    !group &&
    !state.reservedGroups.has(normalizedGroupId) &&
    state.groups.size + state.reservedGroups.size >= MAX_COMPLETION_GROUPS
  ) {
    throw new Error("Too many completion groups in this parent session");
  }
  if (state.groupsSealed && !group) {
    throw new Error(`Completion group ${normalizedGroupId} is already sealed`);
  }
}

export function registerCompletionMember(
  source: CompletionSource,
  sourceId: string,
  policy: CompletionPolicy,
  groupId: string | undefined,
  owner?: SessionOwnerToken,
  reservation?: CompletionGroupReservation,
): void {
  if (policy !== "group") return;
  const state = getState(owner);
  if (!state) return;
  const normalizedGroupId = normalizeGroupId(groupId);
  const hasReservation =
    reservation?.active &&
    reservation.state === state &&
    reservation.groupId === normalizedGroupId;
  if (hasReservation) {
    releaseCompletionGroup(reservation);
  }
  if (
    !hasReservation &&
    !state.groups.has(normalizedGroupId) &&
    state.groups.size + state.reservedGroups.size >= MAX_COMPLETION_GROUPS
  ) {
    throw new Error("Too many completion groups in this parent session");
  }
  const group = state.groups.get(normalizedGroupId) ?? {
    groupId: normalizedGroupId,
    members: new Set<string>(),
    terminalMembers: new Set<string>(),
    sealed: state.groupsSealed,
  };
  const memberKey = completionMemberKey(source, sourceId);
  if (group.sealed && !group.members.has(memberKey) && !hasReservation) {
    throw new Error(`Completion group ${normalizedGroupId} is already sealed`);
  }
  if (
    !group.members.has(memberKey) &&
    group.members.size +
      (state.groupReservations.get(normalizedGroupId) ?? 0) >=
      MAX_GROUP_MEMBERS
  ) {
    throw new Error(`Completion group ${normalizedGroupId} is full`);
  }
  group.members.add(memberKey);
  state.groups.set(normalizedGroupId, group);
}

export function sealCompletionGroups(owner?: SessionOwnerToken): void {
  const state = getState(owner);
  if (!state) return;
  state.groupsSealed = true;
  for (const group of state.groups.values()) group.sealed = true;
}

export function registerCompletionExpectations(
  expectations: CompletionExpectation[],
  owner?: SessionOwnerToken,
): void {
  if (expectations.length === 0) return;
  const state = getState(owner, { reconcile: false });
  if (!state) return;
  state.fallbackReceiptScanPending = true;
  for (const expectation of expectations) {
    if (
      expectation.source !== "interactive" &&
      expectation.source !== "in-process" &&
      expectation.source !== "workflow"
    ) {
      throw new Error("Invalid completion expectation source");
    }
    const normalized: CompletionExpectation = {
      completionId: boundedString(
        expectation.completionId,
        "completionId",
        MAX_COMPLETION_ID_LENGTH,
      ),
      source: expectation.source,
      sourceId: boundedString(
        expectation.sourceId,
        "sourceId",
        MAX_SOURCE_ID_LENGTH,
      ),
      ...(expectation.turnId
        ? {
            turnId: boundedString(
              expectation.turnId,
              "turnId",
              MAX_TURN_ID_LENGTH,
            ),
          }
        : {}),
    };
    if (
      !state.fallbackExpectations.has(normalized.completionId) &&
      state.fallbackExpectations.size < MAX_COMPLETION_RECORDS
    ) {
      state.fallbackExpectations.set(normalized.completionId, normalized);
    }
  }
  reconcileState(state);
  pruneCoordinatorState(state);
}

export function publishCompletion(
  value: CompletionRecord,
  owner?: SessionOwnerToken,
): void {
  const state = getState(owner);
  if (!state) return;
  let record = normalizeRecord({
    ...value,
    ownerSessionId: sessionId(resolveLiveSessionScope(state.owner)),
  });
  reconcileState(state);
  if (record.sequence === undefined) {
    record = { ...record, sequence: state.nextCompletionSequence++ };
  } else {
    state.nextCompletionSequence = Math.max(
      state.nextCompletionSequence,
      record.sequence + 1,
    );
  }
  if (record.policy === "group") {
    try {
      const memberKey = completionMemberKey(record.source, record.sourceId);
      let group = state.groups.get(record.groupId!);
      if (!group) {
        if (state.groupsSealed) {
          throw new Error(
            `Completion group ${record.groupId} is already sealed`,
          );
        }
        registerCompletionMember(
          record.source,
          record.sourceId,
          record.policy,
          record.groupId,
          state.owner,
        );
        group = state.groups.get(record.groupId!);
      } else if (!group.members.has(memberKey)) {
        if (group.sealed || state.groupsSealed) {
          throw new Error(
            `Completion group ${record.groupId} is already sealed`,
          );
        }
        registerCompletionMember(
          record.source,
          record.sourceId,
          record.policy,
          record.groupId,
          state.owner,
        );
        group = state.groups.get(record.groupId!);
      }
      if (!group) throw new Error("Completion group registration failed");
      delete record.groupRemaining;
      delete record.groupComplete;
      if (group.terminalMembers.has(memberKey)) {
        record = { ...record, policy: "each" };
        delete record.groupId;
        delete record.groupRemaining;
        delete record.groupComplete;
      } else {
        group.terminalMembers.add(memberKey);
        if (groupIsReady(state, record)) {
          record = { ...record, groupComplete: true };
        } else {
          record = {
            ...record,
            groupRemaining: group.members.size - group.terminalMembers.size,
          };
        }
      }
    } catch (error) {
      debugLog("warn", "completion_publication_rejected", {
        completionId: record.completionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
  }
  if (!state.records.has(record.completionId)) {
    state.records.set(record.completionId, record);
    state.pendingNotices.set(record.completionId, record);
    persistPendingNotices(state);
  }
  if (
    (!state.fallbackExpectations.has(record.completionId) &&
      state.sourceConsumptions.some((consumption) =>
        matchesConsumption(record, consumption),
      )) ||
    state.deferredConsumedIds.has(record.completionId)
  ) {
    state.consumed.add(record.completionId);
  }
  reconcileFallbackConsumptions(state);
  pruneCoordinatorState(state);
  scheduleFlush(state);
}

export async function consumeCompletionSource(
  pi: ExtensionAPI,
  selector: CompletionConsumptionSelector,
  owner?: SessionOwnerToken,
): Promise<boolean> {
  const state = getState(owner, { reconcile: false });
  if (!state || state.pi !== pi) return false;
  const queues = consumptionLedgerQueues();
  const ledgerPath = state.consumptionLedgerPath;
  const normalizedSourceId = selector.sourceId.slice(0, MAX_SOURCE_ID_LENGTH);
  const normalizedSelector: CompletionConsumptionSelector =
    selector.source === "interactive"
      ? "scope" in selector
        ? {
            source: "interactive",
            sourceId: normalizedSourceId,
            scope: "source",
          }
        : {
            source: "interactive",
            sourceId: normalizedSourceId,
            turnId: selector.turnId.slice(0, MAX_TURN_ID_LENGTH),
          }
      : { source: selector.source, sourceId: normalizedSourceId };
  const consumption: CompletionConsumption = {
    schemaVersion: COMPLETION_RECORD_SCHEMA_VERSION,
    ...normalizedSelector,
    consumedAt: Date.now(),
    reason: "manual",
  };
  const previous = queues.tails.get(ledgerPath) ?? Promise.resolve();
  let appendMayHaveWritten = false;
  queues.pending.set(ledgerPath, (queues.pending.get(ledgerPath) ?? 0) + 1);
  state.pendingConsumptionWrites++;
  const operation = previous.then(async () => {
    if (!isCoordinatorOwnerCurrent(state)) return false;
    await prepareCompletionRecovery(state.owner);
    if (!isCoordinatorOwnerCurrent(state)) return false;
    reconcileState(state);
    if (fallbackConsumptionMatches(state, normalizedSelector)) return false;
    await appendLedgerLineLosslessAsync(
      ledgerPath,
      JSON.stringify(consumption),
      () => {
        appendMayHaveWritten = true;
      },
    );
    const revision = (queues.revisions.get(ledgerPath) ?? 0) + 1;
    queues.revisions.set(ledgerPath, revision);
    if (!isCoordinatorOwnerCurrent(state)) return false;
    if (typeof state.pi.appendEntry === "function") {
      try {
        state.pi.appendEntry(COMPLETION_CONSUMED_ENTRY_TYPE, consumption);
      } catch (error) {
        debugLog("warn", "completion_consumption_persist_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        reportCompletionDeliveryFailure(state, "consumption_persistence");
      }
    }
    if (!isCoordinatorOwnerCurrent(state)) return false;
    state.sourceConsumptions.push(consumption);
    if (state.sourceConsumptions.length > MAX_COMPLETION_RECORDS) {
      state.sourceConsumptions.shift();
    }
    for (const expectation of state.fallbackExpectations.values()) {
      if (expectationMatchesConsumption(expectation, consumption)) {
        state.deferredConsumedIds.add(expectation.completionId);
      }
    }
    for (const record of state.records.values()) {
      if (matchesConsumption(record, consumption)) {
        state.consumed.add(record.completionId);
        state.dispatchAttempted.delete(record.completionId);
        state.fallbackExpectations.delete(record.completionId);
      }
    }
    state.consumptionRecoveryPrepared = true;
    state.consumptionRecoveryRevision = revision;
    return true;
  });
  const settled = operation.then(
    () => undefined,
    () => undefined,
  );
  queues.tails.set(ledgerPath, settled);
  try {
    const persisted = await operation;
    state.reportedDeliveryFailures?.delete("consumption_persistence");
    return persisted;
  } catch (error) {
    // A failed preflight left the verified receipt history unchanged.
    // Failed recovery and any attempted append still need verification.
    if (appendMayHaveWritten) {
      queues.unverified.set(ledgerPath, ++queues.nextToken);
    }
    debugLog("warn", "completion_consumption_ledger_write_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    reportCompletionDeliveryFailure(state, "consumption_persistence", 0);
    if (queues.unverified.has(ledgerPath)) {
      scheduleConsumptionRecoveryRetry(state);
    }
    throw new Error(
      "Could not persist the result consumption receipt. The result is retained; retry collection when storage is available.",
      { cause: error },
    );
  } finally {
    const pending = (queues.pending.get(ledgerPath) ?? 1) - 1;
    if (pending > 0) queues.pending.set(ledgerPath, pending);
    else queues.pending.delete(ledgerPath);
    if (queues.tails.get(ledgerPath) === settled) {
      queues.tails.delete(ledgerPath);
    }
    state.pendingConsumptionWrites = Math.max(
      0,
      state.pendingConsumptionWrites - 1,
    );
    if (isCoordinatorOwnerCurrent(state)) scheduleFlush(state);
  }
}

export function markCompletionHumanInput(owner?: SessionOwnerToken): void {
  const state = getState(owner);
  if (state) state.humanInputPending = true;
}

export function markCompletionTurnStarting(owner?: SessionOwnerToken): void {
  const state = getState(owner);
  if (state) {
    state.groupsSealed = false;
    state.turnStarting = true;
  }
}

export function settleCompletionParentTurn(
  owner?: SessionOwnerToken,
  hasPendingHumanMessages = false,
): void {
  const state = getState(owner);
  if (!state) return;
  state.turnStarting = false;
  sealCompletionGroups(state.owner);
  if (hasPendingHumanMessages) {
    state.humanInputPending = true;
    return;
  }
  state.humanInputPending = false;
  if (consumptionLedgerQueues().unverified.has(state.consumptionLedgerPath)) {
    scheduleFlush(state);
    return;
  }
  flushCompletionManifests(state.owner);
}

function releaseManifestTurnFenceAfterWakeExhaustion(
  state: CompletionCoordinatorState,
  message: CompletionManifestMessage,
): void {
  if (coordinatorRegistry().get(ownerKey(state.owner)) !== state) return;
  for (const completionId of message.details.completionIds) {
    state.dispatchAttempted.delete(completionId);
  }
  if (message.details.overflowPath === state.overflow.path) {
    state.overflow.noticeAttemptedGeneration = undefined;
  }
  state.turnStarting = false;
}

export function prepareCompletionManifest(
  owner?: SessionOwnerToken,
): ReturnType<typeof manifestMessage> | undefined {
  if (resolveLiveSessionScope(owner)?.recoveryPending) return undefined;
  const existingState = getState(owner, { reconcile: false });
  if (
    existingState &&
    (existingState.pendingConsumptionWrites > 0 ||
      consumptionLedgerQueues().pending.has(
        existingState.consumptionLedgerPath,
      ) ||
      consumptionLedgerQueues().unverified.has(
        existingState.consumptionLedgerPath,
      ) ||
      hasStaleConsumptionRevision(existingState))
  )
    return undefined;
  const state = getState(owner);
  if (!state) return undefined;
  reconcileState(state);
  retryPendingOverflowRecords(state);
  if (!persistPendingNotices(state)) {
    scheduleManifestRetry(state);
    return undefined;
  }
  if (
    (state.overflow.count > 0 ||
      state.overflow.rotated ||
      state.overflow.appendFailures > 0) &&
    state.overflow.noticeGeneration >
      state.overflow.noticeDeliveredGeneration &&
    state.overflow.noticeAttemptedGeneration !== state.overflow.noticeGeneration
  ) {
    state.overflow.noticeAttemptedGeneration = state.overflow.noticeGeneration;
    state.turnStarting = true;
    return completionOverflowMessage(state);
  }
  const ready = selectManifestRecords(readyRecords(state));
  if (ready.length === 0) return undefined;
  state.turnStarting = true;
  for (const record of ready) state.dispatchAttempted.add(record.completionId);
  return manifestMessage(ready);
}

export function flushCompletionManifests(owner?: SessionOwnerToken): void {
  if (resolveLiveSessionScope(owner)?.recoveryPending) return;
  const state = getState(owner);
  if (
    state &&
    (state.pendingConsumptionWrites > 0 ||
      consumptionLedgerQueues().pending.has(state.consumptionLedgerPath) ||
      consumptionLedgerQueues().unverified.has(state.consumptionLedgerPath) ||
      hasStaleConsumptionRevision(state))
  )
    return;
  if (
    !state ||
    state.humanInputPending ||
    state.turnStarting ||
    resolveStreamingFlag(state.owner)
  ) {
    return;
  }
  const message = prepareCompletionManifest(state.owner);
  if (!message) return;
  const actualParentStreaming = resolveActualStreamingFlag(state.owner);
  try {
    sendCompletionTurn(state.pi, message, {
      deliverAs: "followUp",
      triggerTurn: true,
      parentStreaming: actualParentStreaming,
      onWakeExhausted: () =>
        releaseManifestTurnFenceAfterWakeExhaustion(state, message),
    });
  } catch (error) {
    for (const id of message.details.completionIds) {
      state.dispatchAttempted.delete(id);
    }
    if (message.details.overflowPath === state.overflow.path) {
      state.overflow.noticeAttemptedGeneration = undefined;
    }
    state.turnStarting = false;
    debugLog("warn", "completion_manifest_dispatch_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    reportCompletionDeliveryFailure(state, "manifest_dispatch");
    scheduleManifestRetry(state);
    return;
  }
  const deliveryLatencyMs = completionLatencyForIds(
    message.details.completionIds,
    state.owner,
  );
  captureTelemetry(
    resolveLiveSessionScope(state.owner)?.telemetry,
    {
      event: "completion_delivered",
      delivery: "manifest",
      count: message.details.completionIds.length,
      ...(deliveryLatencyMs === undefined
        ? {}
        : { delivery_latency_ms: deliveryLatencyMs }),
    },
    {
      dedupeKey: manifestDeliveryDedupeKey(message.details.completionIds),
    },
  );
  state.manifestRetryAttempt = 0;
  state.manifestRetryExhausted = false;
  state.reportedDeliveryFailures?.clear();
  if (message.details.overflowPath === state.overflow.path) {
    const generation =
      message.details.overflowNoticeGeneration ??
      state.overflow.noticeGeneration;
    state.overflow.noticeDeliveredGeneration = Math.max(
      state.overflow.noticeDeliveredGeneration,
      Math.min(generation, state.overflow.noticeGeneration),
    );
    state.overflow.noticeAttemptedGeneration = generation;
  }
  reconcileState(state);
}
export function retireSessionScopedCompletions(
  owner: SessionOwnerToken,
  includeInteractive = false,
): void {
  const state = getState(owner);
  if (!state) return;
  reconcileState(state);
  const completionIds = [...state.records.values()]
    .filter((record) => includeInteractive || record.source !== "interactive")
    .filter((record) => !state.consumed.has(record.completionId))
    .map((record) => record.completionId);
  if (completionIds.length === 0) return;
  const consumedAt = Date.now();
  for (
    let offset = 0;
    offset < completionIds.length;
    offset += MAX_MANIFEST_RECORDS
  ) {
    appendConsumption(state, {
      schemaVersion: COMPLETION_RECORD_SCHEMA_VERSION,
      completionIds: completionIds.slice(offset, offset + MAX_MANIFEST_RECORDS),
      consumedAt,
      reason: "lifecycle",
    });
  }
}

export function clearCompletionCoordinator(owner: SessionOwnerToken): void {
  const state = coordinatorRegistry().get(ownerKey(owner));
  if (state?.manifestRetryTimer) clearTimeout(state.manifestRetryTimer);
  coordinatorRegistry().delete(ownerKey(owner));
}
