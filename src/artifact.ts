/**
 * Sub-agent artifact storage.
 *
 * Each interactive sub-agent owns a directory under the parent's artifacts root.
 * The directory holds three kinds of files:
 *
 *   events.ndjson    — append-only log of lifecycle and tool_activity events
 *   output.md        — mutable staging file for the active child turn; reset at turn start
 *   outputs/<id>.md  — immutable protocol-v2 snapshots, atomically captured
 *                      before their completion event is appended
 *
 * Files survive parent-agent restarts, so a sub-agent can complete while the
 * parent is down and the parent can catch up by reading the artifact later.
 */

import {
  appendFileSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { open, rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { BigIntStats } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join } from "node:path";
import isPathInside from "is-path-inside";
import { debugLog } from "./helpers";
import type { MuxName } from "./multiplexer";
import {
  isCmuxId,
  isMuxSocketPath,
  isRexBlockId,
  isRexServerAddress,
  isRexSessionId,
  isHerdrCoreTerminalId,
  isKittyListenAddress,
  isKittyNonce,
  isKittyWindowId,
} from "./multiplexer-contracts";
import { asStringIdentifier, type EventId } from "./identifier-types";
import {
  sanitizeTelemetryModel,
  sanitizeTelemetryTrafficOrigin,
  type TelemetryMux,
  type TelemetryTrafficOrigin,
} from "./telemetry";
import { parseJsonRecord, parseJsonValue } from "./json-input";
import { assertNever } from "./assert-never";
export { assertNever } from "./assert-never";

/** Current schema version for the interactive state file. */
export const CURRENT_STATE_SCHEMA_VERSION = 2;
/** Maximum raw bytes read from one persisted interactive state file. */
export const MAX_PERSISTED_STATE_FILE_BYTES = 8 * 1024 * 1024;
/** Maximum number of top-level interactive states in one persisted file. */
export const MAX_PERSISTED_STATE_COUNT = 512;
/** Maximum UTF-8 bytes for a persisted child working directory. */
export const MAX_PERSISTED_WORKING_CWD_BYTES = 4096;

// ── Types ───────────────────────────────────────────────────────────

export type SubagentStatus = "running" | "done" | "error" | "cancelled";

export interface OutputSnapshot {
  path: string;
  bytes: number;
  sha256: string;
}

export type OutputSnapshotError =
  | {
      code: "output_too_large";
      bytes: number;
      maxBytes: number;
    }
  | {
      code: "output_unavailable";
      message: string;
    };

export interface OutputHistoryEntry {
  turnId: string;
  eventId: string;
  output?: OutputSnapshot;
  outputError?: OutputSnapshotError;
}

export type CompletionOutcome = "done" | "error" | "cancelled";
export type CompletionSource =
  | "agent_settled"
  | "agent_end"
  | "explicit"
  | "process_exit"
  | "parent";
export type ParentCancellationOrigin =
  | "signal"
  | "cancel_subagent"
  | "cancel_all"
  | "workflow"
  | "supervisor"
  | "cancel_interactive_subagent"
  | "session_start"
  | "session_shutdown"
  | "supervisor_descendant";
export type ParentCancellationLifecycleReason =
  | "startup"
  | "reload"
  | "resume"
  | "quit"
  | "new"
  | "fork"
  | "unknown";

export type ProcessTerminationReason =
  | "normal_exit"
  | "active_tool"
  | "active_turn"
  | "signal"
  | "nonzero_exit"
  | "cancelled"
  | "unknown";
export type ProcessSignal =
  | "SIGHUP"
  | "SIGINT"
  | "SIGQUIT"
  | "SIGILL"
  | "SIGTRAP"
  | "SIGABRT"
  | "SIGIOT"
  | "SIGBUS"
  | "SIGFPE"
  | "SIGKILL"
  | "SIGUSR1"
  | "SIGSEGV"
  | "SIGUSR2"
  | "SIGPIPE"
  | "SIGALRM"
  | "SIGTERM"
  | "SIGCHLD"
  | "SIGSTKFLT"
  | "SIGCONT"
  | "SIGSTOP"
  | "SIGTSTP"
  | "SIGBREAK"
  | "SIGTTIN"
  | "SIGTTOU"
  | "SIGURG"
  | "SIGXCPU"
  | "SIGXFSZ"
  | "SIGVTALRM"
  | "SIGPROF"
  | "SIGWINCH"
  | "SIGIO"
  | "SIGPOLL"
  | "SIGLOST"
  | "SIGPWR"
  | "SIGINFO"
  | "SIGSYS"
  | "SIGUNUSED";
export type SubagentEventV2 =
  | {
      version: 2;
      eventId: string;
      turnId: string;
      ts: number;
      type: "turn_started";
      status: "running";
      message?: string;
    }
  | {
      version: 2;
      eventId: string;
      turnId: string;
      ts: number;
      type: "tool_activity";
      status: "running";
      phase: "start" | "end";
      tool?: string;
      summary?: string;
      message?: string;
    }
  | {
      version: 2;
      eventId: string;
      turnId: string;
      ts: number;
      type: "completion";
      status: "done" | "error" | "cancelled";
      outcome: CompletionOutcome;
      source: CompletionSource;
      cancellationOrigin?: ParentCancellationOrigin;
      cancellationLifecycleReason?: ParentCancellationLifecycleReason;
      agentStopReason?: "error" | "aborted";
      output?: OutputSnapshot;
      outputError?: OutputSnapshotError;
      exitCode?: number;
      message?: string;
      errorMessage?: string;
      summary?: string;
    }
  | {
      version: 2;
      eventId: string;
      turnId: string;
      ts: number;
      type: "process_exited";
      status: "done" | "error" | "cancelled";
      exitCode: number;
      terminationReason?: ProcessTerminationReason;
      signal?: ProcessSignal;
      lastTool?: string;
      message?: string;
    };

export type CompletionEventV2 = Extract<
  SubagentEventV2,
  { type: "completion" }
>;
export type SubagentEvent = SubagentEventV2;
export type TurnTerminalEvent = Extract<SubagentEvent, { type: "completion" }>;
export type CompletionEvent = TurnTerminalEvent;

// ── Exhaustive event classification helpers ────────────────────────

/** Workflow waits for authoritative turn completions, not process exit. */
export function isTurnTerminal(
  event: SubagentEvent,
): event is TurnTerminalEvent {
  switch (event.type) {
    case "completion":
      return true;
    case "turn_started":
    case "tool_activity":
    case "process_exited":
      return false;
    default:
      return assertNever(event);
  }
}

/** These events establish that output is no longer pending. */
export function isArtifactOutputSettled(event: SubagentEvent): boolean {
  switch (event.type) {
    case "completion":
    case "process_exited":
      return true;
    case "turn_started":
    case "tool_activity":
      return false;
    default:
      return assertNever(event);
  }
}

/** Only a completion event should trigger a parent wakeup. */
export function isCompletionEvent(
  event: SubagentEvent,
): event is CompletionEvent {
  switch (event.type) {
    case "completion":
      return true;
    case "turn_started":
    case "tool_activity":
    case "process_exited":
      return false;
    default:
      return assertNever(event);
  }
}

export interface EventRecord {
  event: SubagentEvent;
  startOffset: number;
  endOffset: number;
  raw: string;
}

export type EventReadIssue =
  | {
      kind: "record_too_large";
      startOffset: number;
      endOffset: number;
      maxBytes: number;
    }
  | {
      kind: "artifact_malformed";
      startOffset: number;
      endOffset: number;
    }
  | {
      kind: "artifact_unreadable";
    };

export const MAX_EVENT_ISSUES = 64;

function isMissingArtifactError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) {
    return false;
  }
  return error.code === "ENOENT";
}

function appendEventReadIssue(
  issues: EventReadIssue[],
  issue: EventReadIssue,
): void {
  if (issues.length < MAX_EVENT_ISSUES) issues.push(issue);
}

export const MAX_EVENT_BATCH_BYTES = 256 * 1024;
export const MAX_EVENT_RECORD_BYTES = 4 * MAX_EVENT_BATCH_BYTES;
export const MAX_EVENT_ID_LENGTH = 128;
export const MAX_TURN_ID_LENGTH = 256;
export const MAX_EVENT_TEXT_LENGTH = 2_000;
export const MAX_TOOL_NAME_LENGTH = 128;
export const MAX_OUTPUT_SNAPSHOT_BYTES = 1024 * 1024;
export const MAX_MUX_TERMINAL_ID_BYTES = 256;
/** Maximum bytes accepted for child active-turn diagnostic metadata. */
export const MAX_ACTIVE_TURN_BYTES = 8 * 1024;
/** Maximum concurrently persisted tool records in active-turn metadata. */
export const MAX_ACTIVE_TOOL_RECORDS = 16;
/** Maximum bytes accepted for an opaque tool-call identifier. */
export const MAX_ACTIVE_TOOL_ID_LENGTH = 128;

export function boundedOptionalEventText(
  value: unknown,
  maxLength = MAX_EVENT_TEXT_LENGTH,
): string | undefined {
  return typeof value === "string" ? value.slice(0, maxLength) : undefined;
}

function normalizeParentCancellationOrigin(
  value: unknown,
): ParentCancellationOrigin | undefined {
  switch (value) {
    case "signal":
    case "cancel_subagent":
    case "cancel_all":
    case "workflow":
    case "supervisor":
    case "cancel_interactive_subagent":
    case "session_start":
    case "session_shutdown":
    case "supervisor_descendant":
      return value;
    default:
      return undefined;
  }
}

function normalizeParentCancellationLifecycleReason(
  value: unknown,
): ParentCancellationLifecycleReason | undefined {
  switch (value) {
    case "startup":
    case "reload":
    case "resume":
    case "quit":
    case "new":
    case "fork":
    case "unknown":
      return value;
    default:
      return undefined;
  }
}

function normalizeProcessTerminationReason(
  value: unknown,
): ProcessTerminationReason | undefined {
  switch (value) {
    case "normal_exit":
    case "active_tool":
    case "active_turn":
    case "signal":
    case "nonzero_exit":
    case "cancelled":
    case "unknown":
      return value;
    default:
      return undefined;
  }
}

function normalizeProcessSignal(value: unknown): ProcessSignal | undefined {
  switch (value) {
    case "SIGHUP":
    case "SIGINT":
    case "SIGQUIT":
    case "SIGILL":
    case "SIGTRAP":
    case "SIGABRT":
    case "SIGIOT":
    case "SIGBUS":
    case "SIGFPE":
    case "SIGKILL":
    case "SIGUSR1":
    case "SIGSEGV":
    case "SIGUSR2":
    case "SIGPIPE":
    case "SIGALRM":
    case "SIGTERM":
    case "SIGCHLD":
    case "SIGSTKFLT":
    case "SIGCONT":
    case "SIGSTOP":
    case "SIGTSTP":
    case "SIGBREAK":
    case "SIGTTIN":
    case "SIGTTOU":
    case "SIGURG":
    case "SIGXCPU":
    case "SIGXFSZ":
    case "SIGVTALRM":
    case "SIGPROF":
    case "SIGWINCH":
    case "SIGIO":
    case "SIGPOLL":
    case "SIGLOST":
    case "SIGPWR":
    case "SIGINFO":
    case "SIGSYS":
    case "SIGUNUSED":
      return value;
    default:
      return undefined;
  }
}

function normalizeDiagnosticTool(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_TOOL_NAME_LENGTH &&
    /^[A-Za-z0-9._:-]+$/.test(value)
    ? value
    : undefined;
}

export interface SubagentArtifact {
  id: string;
  dir: string;
  statusFile: string;
  outputFile: string;
}

// ── Paths ───────────────────────────────────────────────────────────

export function artifactPath(rootDir: string, id: string): SubagentArtifact {
  const dir = join(rootDir, id);
  return {
    id,
    dir,
    statusFile: join(dir, "events.ndjson"),
    outputFile: join(dir, "output.md"),
  };
}

/** Create the artifact directory with owner-only perms. Idempotent. */
export function ensureArtifactDir(art: SubagentArtifact): void {
  mkdirSync(art.dir, { recursive: true, mode: 0o700 });
}

// ── Writes ──────────────────────────────────────────────────────────

/** Append one event to the NDJSON log. Creates the dir if needed. */
export function appendEvent(art: SubagentArtifact, event: SubagentEvent): void {
  ensureArtifactDir(art);
  appendFileSync(art.statusFile, JSON.stringify(event) + "\n", { mode: 0o600 });
}

export function newEventId(): EventId {
  return asStringIdentifier<"event">(randomUUID());
}

const COMPLETION_LOCK_TIMEOUT_MS = 2_000;
const COMPLETION_LOCK_STALE_MS = 30_000;
const completionLockWaiter = new Int32Array(new SharedArrayBuffer(4));

function completionLockPath(art: SubagentArtifact, turnId: string): string {
  const key = createHash("sha256").update(turnId).digest("hex").slice(0, 24);
  return join(art.dir, `.completion-${key}.lock`);
}

function withCompletionLock<T>(
  art: SubagentArtifact,
  turnId: string,
  operation: () => T,
): T {
  ensureArtifactDir(art);
  const lockPath = completionLockPath(art, turnId);
  const deadline = Date.now() + COMPLETION_LOCK_TIMEOUT_MS;
  while (true) {
    try {
      mkdirSync(lockPath, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        if (
          Date.now() - statSync(lockPath).mtimeMs >
          COMPLETION_LOCK_STALE_MS
        ) {
          rmSync(lockPath, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`timed out acquiring completion lock for ${turnId}`);
      }
      Atomics.wait(completionLockWaiter, 0, 0, 10);
    }
  }
  try {
    return operation();
  } finally {
    rmSync(lockPath, { recursive: true, force: true });
  }
}

/**
 * Atomically replace output.md with `content`. The actual write goes to a
 * sibling .tmp file first; renameSync is atomic within a filesystem, so a
 * concurrent reader sees either the old content or the new — never partial.
 */
export function writeOutput(art: SubagentArtifact, content: string): void {
  ensureArtifactDir(art);
  const tmp = art.outputFile + ".tmp";
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, art.outputFile);
}

export function snapshotOutputForEvent(
  art: SubagentArtifact,
  eventId: string,
): { output?: OutputSnapshot; outputError?: OutputSnapshotError } {
  let fd: number | undefined;
  let content: Buffer;
  try {
    fd = openSync(
      art.outputFile,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      return {
        outputError: {
          code: "output_unavailable",
          message: "output.md is not a regular file",
        },
      };
    }
    if (stat.size > MAX_OUTPUT_SNAPSHOT_BYTES) {
      return {
        outputError: {
          code: "output_too_large",
          bytes: stat.size,
          maxBytes: MAX_OUTPUT_SNAPSHOT_BYTES,
        },
      };
    }
    content = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < content.length) {
      const bytesRead = readSync(
        fd,
        content,
        offset,
        content.length - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    content = content.subarray(0, offset);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      content = Buffer.alloc(0);
    } else {
      return {
        outputError: {
          code: "output_unavailable",
          message: "output.md could not be read safely",
        },
      };
    }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* snapshot content is already bounded in memory */
      }
    }
  }
  const outputsDir = join(art.dir, "outputs");
  mkdirSync(outputsDir, { recursive: true, mode: 0o700 });
  const target = join(outputsDir, `${eventId}.md`);
  if (!existsSync(target)) {
    const tmp = target + ".tmp";
    writeFileSync(tmp, content, { mode: 0o600 });
    renameSync(tmp, target);
  }
  return {
    output: {
      path: target,
      bytes: content.byteLength,
      sha256: createHash("sha256").update(content).digest("hex"),
    },
  };
}

export function appendCompletionEvent(
  art: SubagentArtifact,
  params: {
    turnId: string;
    outcome: CompletionOutcome;
    source: CompletionSource;
    capturedOutput?: string;
    cancellationOrigin?: ParentCancellationOrigin;
    cancellationLifecycleReason?: ParentCancellationLifecycleReason;
    exitCode?: number;
    message?: string;
    errorMessage?: string;
    agentStopReason?: "error" | "aborted";
    eventId?: string;
    ts?: number;
  },
): CompletionEventV2 | null {
  return withCompletionLock(art, params.turnId, () => {
    const existing = readEvents(art).find(
      (event) =>
        "version" in event &&
        event.version === 2 &&
        event.type === "completion" &&
        event.turnId === params.turnId,
    );
    if (existing) return null;
    const eventId = params.eventId ?? newEventId();
    let captureFailed = false;
    if (params.capturedOutput !== undefined) {
      try {
        writeOutput(art, params.capturedOutput);
      } catch {
        captureFailed = true;
        const message = "Could not save the final assistant response.";
        params = {
          ...params,
          outcome: "error",
          exitCode: 1,
          message,
          errorMessage: message,
        };
      }
    }
    const snapshot = captureFailed ? {} : snapshotOutputForEvent(art, eventId);
    const message = boundedOptionalEventText(params.message);
    const errorMessage = boundedOptionalEventText(params.errorMessage);
    const isParentCancellation =
      params.outcome === "cancelled" && params.source === "parent";
    const cancellationOrigin = isParentCancellation
      ? normalizeParentCancellationOrigin(params.cancellationOrigin)
      : undefined;
    const cancellationLifecycleReason =
      cancellationOrigin === "session_start" ||
      cancellationOrigin === "session_shutdown"
        ? normalizeParentCancellationLifecycleReason(
            params.cancellationLifecycleReason,
          )
        : undefined;
    const agentStopReason =
      params.source === "agent_settled" &&
      params.outcome === "error" &&
      (params.agentStopReason === "error" ||
        params.agentStopReason === "aborted")
        ? params.agentStopReason
        : undefined;
    const event: CompletionEventV2 = {
      version: 2,
      eventId,
      turnId: params.turnId,
      ts: params.ts ?? Date.now(),
      type: "completion",
      status: params.outcome,
      outcome: params.outcome,
      source: params.source,
      ...snapshot,
      ...(params.exitCode === undefined ? {} : { exitCode: params.exitCode }),
      ...(message ? { message } : {}),
      ...(errorMessage ? { errorMessage } : {}),
      ...(cancellationOrigin ? { cancellationOrigin } : {}),
      ...(cancellationLifecycleReason ? { cancellationLifecycleReason } : {}),
      ...(agentStopReason ? { agentStopReason } : {}),
    };
    appendEvent(art, event);
    return event;
  });
}

/** Protocol-v2 completion-to-snapshot mappings in physical event-log order. */
export function listOutputHistory(art: SubagentArtifact): OutputHistoryEntry[] {
  return readEvents(art).flatMap((event) => {
    if (
      !("version" in event) ||
      event.version !== 2 ||
      event.type !== "completion"
    ) {
      return [];
    }
    return [
      {
        turnId: event.turnId,
        eventId: event.eventId,
        ...(event.output ? { output: event.output } : {}),
        ...(event.outputError ? { outputError: event.outputError } : {}),
      },
    ];
  });
}

/** Read a protocol-v2 immutable snapshot through its Pi-derived turn id. */
export function readOutputForTurnId(
  art: SubagentArtifact,
  turnId: string,
): string | null {
  const history = listOutputHistory(art).find(
    (entry) => entry.turnId === turnId,
  );
  if (!history?.output) return null;
  const target = join(art.dir, "outputs", `${history.eventId}.md`);
  if (
    history.output.path !== target ||
    history.output.bytes > MAX_OUTPUT_SNAPSHOT_BYTES ||
    !existsSync(target)
  ) {
    return null;
  }
  try {
    const realArtifactDir = realpathSync(art.dir);
    const realTarget = realpathSync(target);
    if (!isPathInside(realTarget, realArtifactDir)) return null;
    const result = readBoundedOutputFile(target);
    const content = result.content;
    if (!content) return null;
    if (
      content.byteLength !== history.output.bytes ||
      createHash("sha256").update(content).digest("hex") !==
        history.output.sha256.toLowerCase()
    ) {
      return null;
    }
    return content.toString("utf8");
  } catch {
    // Missing, replaced, or unsafe snapshots are unavailable to the caller.
    return null;
  }
}

// ── Reads ───────────────────────────────────────────────────────────

function normalizeId(candidate: unknown, maxLength: number): string | null {
  return typeof candidate === "string" &&
    candidate.length > 0 &&
    candidate.length <= maxLength &&
    /^[A-Za-z0-9._:-]+$/.test(candidate)
    ? candidate
    : null;
}

export function normalizeTurnId(candidate: unknown): string | null {
  return normalizeId(candidate, MAX_TURN_ID_LENGTH);
}

function normalizeEvent(value: unknown): SubagentEvent | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (
    obj.version !== 2 ||
    typeof obj.ts !== "number" ||
    !Number.isFinite(obj.ts) ||
    obj.ts < 0
  ) {
    return null;
  }
  const message = boundedOptionalEventText(obj.message);
  const summary = boundedOptionalEventText(obj.summary);
  const tool = boundedOptionalEventText(obj.tool, MAX_TOOL_NAME_LENGTH);
  const exitCode =
    typeof obj.exitCode === "number" && Number.isSafeInteger(obj.exitCode)
      ? obj.exitCode
      : undefined;
  const eventId = normalizeId(obj.eventId, MAX_EVENT_ID_LENGTH);
  const turnId = normalizeTurnId(obj.turnId);
  if (!eventId || !turnId) return null;
  const base = { version: 2 as const, eventId, turnId, ts: obj.ts };
  if (obj.type === "turn_started") {
    return { ...base, type: "turn_started", status: "running", message };
  }
  if (
    obj.type === "tool_activity" &&
    (obj.phase === "start" || obj.phase === "end")
  ) {
    return {
      ...base,
      type: "tool_activity",
      status: "running",
      phase: obj.phase,
      tool,
      summary,
      message,
    };
  }
  if (
    obj.type === "completion" &&
    (obj.outcome === "done" ||
      obj.outcome === "error" ||
      obj.outcome === "cancelled") &&
    (obj.source === "agent_settled" ||
      obj.source === "agent_end" ||
      obj.source === "explicit" ||
      obj.source === "process_exit" ||
      obj.source === "parent")
  ) {
    const rawOutput = obj.output as Record<string, unknown> | undefined;
    const output =
      rawOutput &&
      typeof rawOutput === "object" &&
      typeof rawOutput.path === "string" &&
      rawOutput.path.length <= 4096 &&
      typeof rawOutput.bytes === "number" &&
      Number.isSafeInteger(rawOutput.bytes) &&
      rawOutput.bytes >= 0 &&
      typeof rawOutput.sha256 === "string" &&
      /^[a-f0-9]{64}$/i.test(rawOutput.sha256)
        ? {
            path: rawOutput.path,
            bytes: rawOutput.bytes,
            sha256: rawOutput.sha256,
          }
        : undefined;
    const rawOutputError = obj.outputError as
      | Record<string, unknown>
      | undefined;
    const outputError: OutputSnapshotError | undefined =
      rawOutputError?.code === "output_too_large" &&
      typeof rawOutputError.bytes === "number" &&
      Number.isSafeInteger(rawOutputError.bytes) &&
      rawOutputError.bytes >= 0 &&
      typeof rawOutputError.maxBytes === "number" &&
      Number.isSafeInteger(rawOutputError.maxBytes) &&
      rawOutputError.maxBytes === MAX_OUTPUT_SNAPSHOT_BYTES &&
      rawOutputError.bytes > rawOutputError.maxBytes
        ? {
            code: "output_too_large",
            bytes: rawOutputError.bytes,
            maxBytes: rawOutputError.maxBytes,
          }
        : rawOutputError?.code === "output_unavailable" &&
            typeof rawOutputError.message === "string"
          ? {
              code: "output_unavailable",
              message: rawOutputError.message.slice(0, MAX_EVENT_TEXT_LENGTH),
            }
          : undefined;
    const isParentCancellation =
      obj.outcome === "cancelled" && obj.source === "parent";
    const cancellationOrigin = isParentCancellation
      ? normalizeParentCancellationOrigin(obj.cancellationOrigin)
      : undefined;
    const cancellationLifecycleReason =
      cancellationOrigin === "session_start" ||
      cancellationOrigin === "session_shutdown"
        ? normalizeParentCancellationLifecycleReason(
            obj.cancellationLifecycleReason,
          )
        : undefined;
    const agentStopReason =
      obj.source === "agent_settled" &&
      obj.outcome === "error" &&
      (obj.agentStopReason === "error" || obj.agentStopReason === "aborted")
        ? obj.agentStopReason
        : undefined;
    return {
      ...base,
      type: "completion",
      status: obj.outcome,
      outcome: obj.outcome,
      source: obj.source,
      output,
      outputError,
      exitCode,
      message,
      errorMessage: boundedOptionalEventText(obj.errorMessage),
      summary,
      cancellationOrigin,
      cancellationLifecycleReason,
      ...(agentStopReason ? { agentStopReason } : {}),
    };
  }
  if (
    obj.type === "process_exited" &&
    (obj.status === "done" ||
      obj.status === "error" ||
      obj.status === "cancelled") &&
    exitCode !== undefined
  ) {
    const terminationReason = normalizeProcessTerminationReason(
      obj.terminationReason,
    );
    const signal = normalizeProcessSignal(obj.signal);
    const lastTool = normalizeDiagnosticTool(obj.lastTool);
    return {
      ...base,
      type: "process_exited",
      status: obj.status,
      exitCode,
      ...(terminationReason === undefined ? {} : { terminationReason }),
      ...(signal === undefined ? {} : { signal }),
      ...(lastTool === undefined ? {} : { lastTool }),
      message,
    };
  }
  return null;
}

/**
 * Read all events for a sub-agent. If `since` is provided, only events with
 * ts >= since are returned. Malformed complete lines are skipped from the
 * returned records and surfaced as bounded issues by `readEventBatch`.
 * A partial final line remains uncommitted until its newline is observed.
 *
 * Reads through the same bounded validator as the incremental poller.
 */
export function readEvents(
  art: SubagentArtifact,
  since?: number,
): SubagentEvent[] {
  const events: SubagentEvent[] = [];
  const snapshotEndOffset = eventLogEndOffset(art);
  let cursor = 0;
  while (cursor < snapshotEndOffset) {
    const batch = readEventBatch(art, cursor);
    for (const record of batch.records) {
      if (record.endOffset > snapshotEndOffset) break;
      if (since === undefined || record.event.ts >= since) {
        events.push(record.event);
      }
    }
    const nextOffset = batch.records.at(-1)?.endOffset ?? batch.endOffset;
    if (nextOffset <= cursor) break;
    cursor = Math.min(nextOffset, snapshotEndOffset);
  }
  return events;
}

export function readEventRecords(
  art: SubagentArtifact,
  fromOffset = 0,
): EventRecord[] {
  return readEventBatch(art, fromOffset).records;
}

/**
 * Read a bounded physical batch. Complete malformed records are skipped and
 * reported without exposing their contents; unreadable files keep the cursor
 * unchanged. Missing files are normal during launch and report no issue.
 */
export function readEventBatch(
  art: SubagentArtifact,
  fromOffset = 0,
): { records: EventRecord[]; issues: EventReadIssue[]; endOffset: number } {
  let fd: number | undefined;
  let size = 0;
  try {
    fd = openSync(art.statusFile, "r");
    size = statSync(art.statusFile).size;
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* best effort */
      }
    }
    if (isMissingArtifactError(error)) {
      return { records: [], issues: [], endOffset: fromOffset };
    }
    return {
      records: [],
      issues: [{ kind: "artifact_unreadable" }],
      endOffset: fromOffset,
    };
  }

  const offset = Math.max(0, Math.min(fromOffset, size));
  let content = Buffer.alloc(Math.min(MAX_EVENT_BATCH_BYTES, size - offset));
  let oversizedEndOffset: number | undefined;
  let oversizedRecordComplete = false;
  let readFailed = false;
  try {
    if (content.byteLength > 0) {
      const bytesRead = readSync(fd, content, 0, content.length, offset);
      if (bytesRead < content.byteLength) {
        content = content.subarray(0, Math.max(0, bytesRead));
      }
      while (
        content.indexOf(0x0a) < 0 &&
        offset + content.byteLength < size &&
        content.byteLength < MAX_EVENT_RECORD_BYTES
      ) {
        const remaining = Math.min(
          MAX_EVENT_BATCH_BYTES,
          size - offset - content.byteLength,
          MAX_EVENT_RECORD_BYTES - content.byteLength,
        );
        if (remaining <= 0) break;
        const next = Buffer.alloc(remaining);
        const nextBytesRead = readSync(
          fd,
          next,
          0,
          next.length,
          offset + content.byteLength,
        );
        if (nextBytesRead > 0) {
          content = Buffer.concat([content, next.subarray(0, nextBytesRead)]);
        }
        if (nextBytesRead < next.length) break;
      }
      if (
        content.indexOf(0x0a) < 0 &&
        content.byteLength >= MAX_EVENT_RECORD_BYTES
      ) {
        if (offset + content.byteLength < size) {
          let scanOffset = offset + content.byteLength;
          const scan = Buffer.alloc(MAX_EVENT_BATCH_BYTES);
          while (scanOffset < size) {
            const bytesRead = readSync(
              fd,
              scan,
              0,
              Math.min(scan.length, size - scanOffset),
              scanOffset,
            );
            if (bytesRead === 0) break;
            const newline = scan.subarray(0, bytesRead).indexOf(0x0a);
            if (newline >= 0) {
              const lineBytes = scanOffset + newline - offset;
              if (lineBytes > MAX_EVENT_RECORD_BYTES) {
                oversizedEndOffset = scanOffset + newline + 1;
                oversizedRecordComplete = true;
              } else {
                content = Buffer.concat([content, Buffer.from("\n")]);
              }
              break;
            }
            scanOffset += bytesRead;
          }
          if (oversizedEndOffset === undefined && scanOffset >= size) {
            // Keep the cursor at the record start until a physical newline commits
            // the discard boundary. The observed extent is still reported.
            oversizedEndOffset = size;
          }
        } else if (size - offset > MAX_EVENT_RECORD_BYTES) {
          // An unterminated oversized record is not consumed yet. Reporting its
          // observed extent must not make a later suffix look like a new event.
          oversizedEndOffset = size;
        }
      }
    }
  } catch {
    readFailed = true;
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* fd is already closed or unreadable */
    }
  }
  if (readFailed) {
    return {
      records: [],
      issues: [{ kind: "artifact_unreadable" }],
      endOffset: fromOffset,
    };
  }

  const records: EventRecord[] = [];
  const issues: EventReadIssue[] = [];
  if (oversizedEndOffset !== undefined) {
    appendEventReadIssue(issues, {
      kind: "record_too_large",
      startOffset: offset,
      endOffset: oversizedEndOffset,
      maxBytes: MAX_EVENT_RECORD_BYTES,
    });
    return {
      records,
      issues,
      endOffset: oversizedRecordComplete ? oversizedEndOffset : offset,
    };
  }

  let start = 0;
  let endOffset = offset;
  while (start < content.byteLength) {
    const newline = content.indexOf(0x0a, start);
    if (newline < 0) break;
    const lineEnd = newline + 1;
    const recordStart = offset + start;
    const recordEnd = offset + lineEnd;
    const raw = content.subarray(start, newline).toString("utf8");
    let normalized: SubagentEvent | null = null;
    try {
      normalized = normalizeEvent(parseJsonValue(raw));
    } catch {
      normalized = null;
    }
    if (normalized) {
      records.push({
        event: normalized,
        startOffset: recordStart,
        endOffset: recordEnd,
        raw,
      });
    } else {
      appendEventReadIssue(issues, {
        kind: "artifact_malformed",
        startOffset: recordStart,
        endOffset: recordEnd,
      });
    }
    start = lineEnd;
    endOffset = recordEnd;
  }
  return { records, issues, endOffset };
}

export function eventLogEndOffset(art: SubagentArtifact): number {
  try {
    return statSync(art.statusFile).size;
  } catch {
    return 0;
  }
}

type BoundedOutputRead = {
  content: Buffer | null;
  outputError?: OutputSnapshotError;
};

function readBoundedOutputFile(path: string): BoundedOutputRead {
  let fd: number | undefined;
  const unavailable: BoundedOutputRead = {
    content: null,
    outputError: {
      code: "output_unavailable",
      message: "Output could not be read safely",
    },
  };
  try {
    // NONBLOCK prevents a child-controlled FIFO from blocking before fstat.
    fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = fstatSync(fd);
    if (!stat.isFile() || !Number.isSafeInteger(stat.size) || stat.size < 0) {
      return unavailable;
    }
    const tooLarge = (bytes: number): BoundedOutputRead => ({
      content: null,
      outputError: {
        code: "output_too_large",
        bytes,
        maxBytes: MAX_OUTPUT_SNAPSHOT_BYTES,
      },
    });
    if (stat.size > MAX_OUTPUT_SNAPSHOT_BYTES) return tooLarge(stat.size);
    // One probe byte detects growth without ever reading an unbounded fd.
    const content = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < content.length) {
      const count = readSync(
        fd,
        content,
        offset,
        content.length - offset,
        offset,
      );
      if (count === 0) break;
      offset += count;
    }
    if (offset > MAX_OUTPUT_SNAPSHOT_BYTES) return tooLarge(offset);
    if (offset > stat.size) return unavailable;
    return { content: content.subarray(0, offset) };
  } catch (error) {
    // Missing staging output remains the normal not-yet-written outcome.
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { content: null }
      : unavailable;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* Closing failure must not turn the nullable read API into a throw. */
      }
    }
  }
}

/** Safely read staging output and expose bounded, content-free diagnostics. */
export function readOutputWithDiagnostics(art: SubagentArtifact): {
  content: string | null;
  outputError?: OutputSnapshotError;
} {
  const result = readBoundedOutputFile(art.outputFile);
  return {
    content: result.content?.toString("utf8") ?? null,
    ...(result.outputError ? { outputError: result.outputError } : {}),
  };
}

/** Returns bounded output.md content, or null when absent or unsafe. */
export function readOutput(art: SubagentArtifact): string | null {
  return readOutputWithDiagnostics(art).content;
}

/** List all sub-agent artifacts under `rootDir`. Ignores loose files. */
export function listArtifacts(rootDir: string): SubagentArtifact[] {
  if (!existsSync(rootDir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(rootDir);
  } catch {
    return [];
  }
  const out: SubagentArtifact[] = [];
  for (const name of entries) {
    const full = join(rootDir, name);
    try {
      if (statSync(full).isDirectory()) {
        out.push(artifactPath(rootDir, name));
      }
    } catch {
      // skip unreadable
    }
  }
  return out;
}

/** Most recent event, or null if no events yet. */
export function lastEvent(art: SubagentArtifact): SubagentEvent | null {
  const events = readEvents(art);
  return events.length > 0 ? events[events.length - 1] : null;
}

// ── Cleanup / TTL ───────────────────────────────────────────────────

export interface CleanupResult {
  removed: number;
  /** Number of directories that matched the TTL but were skipped (active or recent). */
  skipped: number;
  /** Non-fatal error messages encountered during cleanup. */
  errors: string[];
  dryRun: boolean;
}

/** Runtime-created ownership marker used to isolate historical artifact access. */
export const INTERACTIVE_ARTIFACT_OWNER_FILE = ".parent-session-id";

export interface CleanupOptions {
  /**
   * Set of sub-agent IDs that are currently tracked/active in the registry.
   * Directories matching these IDs are always preserved regardless of age.
   */
  activeIds?: Set<string>;
  /** When supplied, only artifacts carrying this exact parent-session marker are eligible. */
  ownerSessionId?: string;
  /** If true, report what would be deleted without actually deleting. */
  dryRun?: boolean;
  /** Override "now" for testing (unix-ms timestamp). Defaults to Date.now(). */
  now?: number;
}

/**
 * Delete artifact directories under `rootDir`. Supports both a flat
 * `<root>/<id>` layout and the production nested layout
 * `<root>/<cwdLabel>/artifacts/<id>`. Skips directories whose id is in
 * `activeIds`. Returns a summary with counts and any errors.
 *
 * ## Path safety
 *
 * - If `rootDir` does not exist, returns a zero-summary (not an error).
 * - The root itself is validated: it must not be `/`, empty, or a path that resolves
 *   to `/`.
 * - Every child directory is resolved via `realpathSync` and checked with
 *   `is-path-inside` before any deletion, preventing symlink-escape attacks.
 * - Entries that fail the containment check are reported as errors but the loop
 *   continues (best-effort).
 *
 * ## TTL semantics
 *
 * An artifact dir is considered "recent" (skipped) if ANY of these holds:
 *   1. Its id is in `activeIds`.
 *   2. The directory's mtime (`statSync(dir).mtimeMs`) is >= `now - ttlMs`.
 *   3. The artifact's events.ndjson has at least one event whose `ts` is >= `now - ttlMs`.
 */
function hasDirectArtifactFiles(dir: string): boolean {
  return (
    existsSync(join(dir, "events.ndjson")) || existsSync(join(dir, "output.md"))
  );
}

function discoverArtifactRoots(realRoot: string): string[] {
  const roots = new Set<string>();
  const nestedRoot = join(realRoot, "artifacts");
  try {
    const nestedStat = statSync(nestedRoot);
    if (nestedStat.isDirectory() && !hasDirectArtifactFiles(nestedRoot)) {
      roots.add(realpathSync(nestedRoot));
    }
  } catch {
    /* no direct artifacts child */
  }

  let entries: string[];
  try {
    entries = readdirSync(realRoot);
  } catch {
    roots.add(realRoot);
    return [...roots];
  }

  for (const name of entries) {
    if (name === "artifacts") continue;
    const candidate = join(realRoot, name);
    try {
      const st = statSync(candidate);
      if (!st.isDirectory()) continue;
      const childArtifactsRoot = join(candidate, "artifacts");
      if (!statSync(childArtifactsRoot).isDirectory()) continue;
      roots.add(realpathSync(childArtifactsRoot));
    } catch {
      /* ignore unreadable / missing entries */
    }
  }

  roots.add(realRoot);
  return [...roots];
}

function cleanupArtifactRoot(
  artifactRoot: string,
  realRoot: string,
  cutoff: number,
  activeIds: Set<string> | undefined,
  result: CleanupResult,
  options?: CleanupOptions,
): void {
  let entries: string[];
  try {
    entries = readdirSync(artifactRoot);
  } catch (err) {
    result.errors.push(`cannot read artifactRoot ${artifactRoot}: ${err}`);
    return;
  }

  for (const name of entries) {
    const candidate = join(artifactRoot, name);
    try {
      const st = statSync(candidate);
      if (!st.isDirectory()) continue;

      // Path-traversal check: resolve realpath and verify it is inside rootDir.
      let realCandidate: string;
      try {
        realCandidate = realpathSync(candidate);
      } catch {
        result.errors.push(`cannot resolve ${name} — skipping`);
        continue;
      }
      if (!isPathInside(realCandidate, realRoot)) {
        result.errors.push(
          `path traversal blocked: ${name} resolves outside rootDir`,
        );
        continue;
      }

      // Only directories that actually look like artifact dirs are eligible.
      if (!hasDirectArtifactFiles(candidate)) continue;
      if (options?.ownerSessionId !== undefined) {
        let artifactOwner: string | undefined;
        try {
          artifactOwner = readFileSync(
            join(candidate, INTERACTIVE_ARTIFACT_OWNER_FILE),
            "utf8",
          );
        } catch {
          /* Legacy artifacts without ownership evidence fail closed. */
        }
        if (artifactOwner !== options.ownerSessionId) {
          result.skipped++;
          continue;
        }
      }
      // Active-ids check.
      if (activeIds?.has(name)) {
        result.skipped++;
        continue;
      }

      // TTL check: dir mtime.
      if (st.mtimeMs >= cutoff) {
        result.skipped++;
        continue;
      }

      // TTL check: latest event ts in events.ndjson.
      const art = artifactPath(artifactRoot, name);
      const last = lastEvent(art);
      if (last && last.ts >= cutoff) {
        result.skipped++;
        continue;
      }

      // Past all checks — delete (or dry-run report).
      if (!options?.dryRun) {
        rmSync(candidate, { recursive: true, force: true });
      }
      result.removed++;
    } catch (err) {
      result.errors.push(`error processing ${name}: ${err}`);
    }
  }
}

export function cleanupOldArtifacts(
  rootDir: string,
  ttlMs: number,
  options?: CleanupOptions,
): CleanupResult {
  const result: CleanupResult = {
    removed: 0,
    skipped: 0,
    errors: [],
    dryRun: !!options?.dryRun,
  };
  const now = options?.now ?? Date.now();
  const cutoff = now - ttlMs;
  const activeIds = options?.activeIds;

  // Validate rootDir: must exist, must not be empty, must not resolve to /.
  if (!rootDir || rootDir.length === 0) {
    result.errors.push("rootDir is empty");
    return result;
  }
  let realRoot: string;
  try {
    realRoot = realpathSync(rootDir);
    if (realRoot === "/") {
      result.errors.push("rootDir resolves to filesystem root (/)");
      return result;
    }
    // If the path doesn't exist, return a zero-summary (no error — it's empty, nothing to clean).
  } catch (err) {
    const nodeErr = err as NodeJS.ErrnoException;
    if (nodeErr.code === "ENOENT") return result;
    result.errors.push(`cannot resolve rootDir: ${err}`);
    return result;
  }

  const artifactRoots = discoverArtifactRoots(realRoot);
  for (const artifactRoot of artifactRoots) {
    cleanupArtifactRoot(
      artifactRoot,
      realRoot,
      cutoff,
      activeIds,
      result,
      options,
    );
  }

  return result;
}

/**
 
 * Per-entry shape. The minimum to drive sendCommandToPane (src/interactive-tmux.ts:533),
 
 * isPaneAlive (:525), cancelInteractiveSubagent (:557), and the poller's tailReadSessionLog
 
 * (:714). Fields like task/model/startedAt are intentionally not persisted — they're
 
 * recoverable from the launch script + prompt file on demand, or not needed for live ops.
 
 */

export interface InteractiveSubagentPersistedStateV2 {
  id: string;
  paneId: string;
  /** Stable mux terminal identity (Herdr); absent for tmux/Zellij. */
  muxTerminalId?: string;
  windowName?: string;
  mux: MuxName;
  muxSession?: string;
  /** Stable endpoint for the Rex server that owns this block. */
  muxServer?: string;
  artifactDir: string;
  sessionFile: string;
  /** Resolved child process working directory. */
  workingCwd?: string;
  completionPolicy?: "each" | "group";
  completionTombstone?: "failed";
  completionTombstoneAt?: number;
  completionGroupId?: string;
  /** Parent pi session id; only rehydrated when the current session matches. */
  parentSessionId?: string;
  /** Closed analytics dimensions only; never task, prompt, output, or identity. */
  telemetry?: PersistedInteractiveTelemetry;
  eventByteCursor?: number;
  activeTurnId?: string;
  pendingDeliveries?: PersistedDeliveryIntent[];
  deliveryReceipts?: string[];
  lifecycle?: PersistedLifecycleFold;
}

export const FAILED_TOMBSTONE_TTL_MS = 5 * 60 * 1000;

export function hasActiveFailedRecoveryTombstone(
  entry: InteractiveSubagentPersistedStateV2,
  now = Date.now(),
): boolean {
  if (entry.completionTombstone !== "failed") return false;
  const tombstoneAt = entry.completionTombstoneAt;
  // Missing timestamps are legacy tombstones, not a durable block.
  return (
    tombstoneAt !== undefined &&
    (tombstoneAt > now || now - tombstoneAt < FAILED_TOMBSTONE_TTL_MS)
  );
}

export interface PersistedInteractiveTelemetry {
  correlationId: string;
  invocationSource: "with_context" | "isolated" | "interactive" | "workflow";
  async: boolean;
  mux: TelemetryMux;
  depth?: number;
  depthBucket: "1" | "2" | "3" | "4-7" | "8+" | "unknown";
  completionPolicy: "inline" | "each" | "group";
  model: string;
  activeTurnId?: string;
  turnStartedAt?: number;
  messageTurnId?: string;
  messageCounts?: Record<string, number>;
}

export interface PersistedTelemetrySession {
  correlationId: string;
  mode: "straight" | "orchestrator" | "orchestrator_v2";
  trafficOrigin?: TelemetryTrafficOrigin;
}

export interface PersistedDeliveryIntent {
  deliveryId: string;
  subagentId: string;
  turnId: string;
  eventId: string;
  status: CompletionOutcome;
  artifactDir: string;
  output?: OutputSnapshot;
  message?: string;
  /** Terminal artifact timestamp used for delivery-latency telemetry. */
  completedAt?: number;
  state: "queued";
  completionPolicy: "each" | "group";
  completionGroupId?: string;
}

export const MAX_DELIVERY_RECEIPTS = 256;
const MAX_PERSISTED_DELIVERY_INTENTS = 32;

export interface PersistedLifecycleFold {
  startedAt?: number;
  currentTurnId?: string;
  completionTurnId?: string;
  completionOutcome?: CompletionOutcome;
  completionSource?: CompletionSource;
  completionExitCode?: number;
  processStatus?: "done" | "error" | "cancelled";
  processExitCode?: number;
  parentCancelled?: boolean;
}

export interface InteractiveSubagentStateFile {
  schemaVersion: 2;

  /** Parent pi session id; redundant with the filename but kept for verification/debugging. */

  parent: string;

  /** Random logical-session correlation, never a stable install identity. */
  telemetry?: PersistedTelemetrySession;

  states: { [id: string]: InteractiveSubagentPersistedStateV2 };
}

type InteractiveSubagentStateFileInput = InteractiveSubagentStateFile;

/** File path for the project-local state file under .pi/. */

export function stateFilePath(cwd: string): string {
  return join(cwd, ".pi", "subagentura-state.json");
}

type StateLoadResult =
  | { kind: "missing" }
  | { kind: "valid"; payload: InteractiveSubagentStateFile }
  | {
      kind: "invalid";
      reason: "unreadable" | "oversized" | "malformed" | "unsupported";
    };

type StateReadResult =
  | { kind: "ok"; content: string }
  | { kind: "missing" }
  | { kind: "invalid"; reason: "unreadable" | "oversized" };

/**
 * Read one fixed descriptor snapshot. The descriptor is opened before its
 * size is measured, so a path replacement cannot make the bounded read switch
 * to a different file.
 */
function readStateFileSnapshot(file: string): StateReadResult {
  let fd: number | undefined;
  try {
    fd = openSync(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "missing" }
      : { kind: "invalid", reason: "unreadable" };
  }

  try {
    const metadata = fstatSync(fd);
    if (!metadata.isFile()) {
      return { kind: "invalid", reason: "unreadable" };
    }
    if (
      !Number.isSafeInteger(metadata.size) ||
      metadata.size < 0 ||
      metadata.size > MAX_PERSISTED_STATE_FILE_BYTES
    ) {
      return {
        kind: "invalid",
        reason:
          metadata.size > MAX_PERSISTED_STATE_FILE_BYTES
            ? "oversized"
            : "unreadable",
      };
    }
    const buffer = Buffer.alloc(metadata.size);
    let offset = 0;
    while (offset < metadata.size) {
      const bytesRead = readSync(
        fd,
        buffer,
        offset,
        metadata.size - offset,
        null,
      );
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    if (offset !== metadata.size) {
      return { kind: "invalid", reason: "unreadable" };
    }
    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    } catch {
      return { kind: "invalid", reason: "unreadable" };
    }
    return { kind: "ok", content };
  } catch {
    return { kind: "invalid", reason: "unreadable" };
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* The descriptor is already bounded and no longer usable. */
    }
  }
}

const REMOVED_INTERACTIVE_STATE_FIELDS = [
  "notifyOnComplete",
  "triggerTurnOnComplete",
  "lastInjectedEventTs",
  "lastSnapshotEventTs",
  "lastDeliveredEventTs",
  "lastDeliveredSessionByte",
  "sessionByteCursor",
  "sessionPartialLineStart",
  "sessionObservedByteCursor",
  "autoDoneForTurnAt",
  "lastStopReason",
  "lastStopReasonAt",
  "lastStopText",
  "legacyCutoverOffset",
  "legacyTerminal",
  "injected",
] as const;

function hasRemovedInteractiveStateFields(
  payload: Record<string, unknown>,
): boolean {
  if ("legacyCutoverOffset" in payload) return true;
  const rawStates = payload.states;
  if (!rawStates || typeof rawStates !== "object" || Array.isArray(rawStates)) {
    return false;
  }
  for (const value of Object.values(rawStates)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const state = value as Record<string, unknown>;
    const lifecycle = state.lifecycle;
    if (
      REMOVED_INTERACTIVE_STATE_FIELDS.some((key) => key in state) ||
      (lifecycle &&
        typeof lifecycle === "object" &&
        !Array.isArray(lifecycle) &&
        "legacyTerminal" in lifecycle)
    ) {
      return true;
    }
    if (!Array.isArray(state.pendingDeliveries)) continue;
    for (const intent of state.pendingDeliveries) {
      if (!intent || typeof intent !== "object" || Array.isArray(intent)) {
        continue;
      }
      const delivery = intent as Record<string, unknown>;
      if (
        delivery.state === "dispatchAttempted" ||
        (delivery.completionPolicy !== "each" &&
          delivery.completionPolicy !== "group")
      ) {
        return true;
      }
    }
  }
  return false;
}

function loadInteractiveStatesResult(cwd: string): StateLoadResult {
  return parseInteractiveStateReadResult(
    readStateFileSnapshot(stateFilePath(cwd)),
  );
}

function parseInteractiveStateReadResult(
  read: StateReadResult,
): StateLoadResult {
  if (read.kind !== "ok") {
    return read.kind === "missing"
      ? { kind: "missing" }
      : { kind: "invalid", reason: read.reason };
  }

  let parsed: unknown;
  try {
    parsed = parseJsonValue(read.content);
  } catch {
    return { kind: "invalid", reason: "malformed" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "invalid", reason: "malformed" };
  }

  const obj = parsed as Record<string, unknown>;
  const rawStates = obj.states;
  if (
    rawStates &&
    typeof rawStates === "object" &&
    Object.keys(rawStates).length > MAX_PERSISTED_STATE_COUNT
  ) {
    return { kind: "invalid", reason: "oversized" };
  }
  const version = obj.schemaVersion;
  if (version !== CURRENT_STATE_SCHEMA_VERSION) {
    return { kind: "invalid", reason: "unsupported" };
  }
  if (hasRemovedInteractiveStateFields(obj)) {
    return { kind: "invalid", reason: "unsupported" };
  }
  try {
    const payload = normalizeV2StatePayload(obj);
    return payload
      ? { kind: "valid", payload }
      : { kind: "invalid", reason: "unsupported" };
  } catch {
    return { kind: "invalid", reason: "malformed" };
  }
}

/**
 * Read the state file. Returns null on missing file, malformed
 * JSON, or unsupported schemaVersion. Never throws — defensive readers for untrusted input
 * (the file could be hand-edited or partial from a crash mid-rename).
 */
export function loadInteractiveStates(
  cwd: string,
): InteractiveSubagentStateFile | null {
  const result = loadInteractiveStatesResult(cwd);
  return result.kind === "valid" ? result.payload : null;
}
function validatedWorkingCwd(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    isAbsolute(value) &&
    !value.includes("\0") &&
    Buffer.byteLength(value, "utf8") <= MAX_PERSISTED_WORKING_CWD_BYTES
    ? value
    : undefined;
}

type PersistedMuxIdentity = Pick<
  InteractiveSubagentPersistedStateV2,
  "paneId" | "muxTerminalId"
> &
  (
    | { mux: "rex" | "kitty"; muxSession: string; muxServer: string }
    | {
        mux: Exclude<MuxName, "rex" | "kitty">;
        muxSession?: string;
        muxServer?: string;
      }
  );

function validatedMuxTerminalId(value: unknown): string | undefined {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.trim() !== value ||
    value.includes("\0") ||
    Buffer.byteLength(value, "utf8") > MAX_MUX_TERMINAL_ID_BYTES
  ) {
    return undefined;
  }
  return value;
}

function normalizePersistedMuxIdentity(
  raw: Record<string, unknown>,
): PersistedMuxIdentity | null {
  if (typeof raw.paneId !== "string") return null;
  const paneId = raw.paneId;
  const optional: { muxSession?: string; muxTerminalId?: string } = {};
  if (typeof raw.muxSession === "string") optional.muxSession = raw.muxSession;
  const terminalId = validatedMuxTerminalId(raw.muxTerminalId);
  if (terminalId !== undefined) optional.muxTerminalId = terminalId;
  switch (raw.mux) {
    case "tmux": {
      const server = raw.muxServer;
      if (server !== undefined && !isMuxSocketPath(server)) return null;
      const identity: PersistedMuxIdentity = {
        ...optional,
        mux: "tmux",
        paneId,
      };
      if (server !== undefined) identity.muxServer = server;
      return identity;
    }
    case "herdr-core":
      if (!isHerdrCoreTerminalId(paneId) || !isMuxSocketPath(raw.muxServer))
        return null;
      return {
        ...optional,
        mux: "herdr-core",
        paneId,
        muxServer: raw.muxServer,
      };
    case "cmux": {
      const session = raw.muxSession;
      if (
        !isCmuxId(paneId) ||
        !isCmuxId(session) ||
        !isMuxSocketPath(raw.muxServer)
      ) {
        return null;
      }
      return {
        ...optional,
        mux: "cmux",
        paneId,
        muxSession: session,
        muxServer: raw.muxServer,
      };
    }
    case "kitty": {
      const session = raw.muxSession;
      if (
        !isKittyWindowId(paneId) ||
        !isKittyNonce(session) ||
        !isKittyListenAddress(raw.muxServer)
      )
        return null;
      return {
        ...optional,
        mux: "kitty",
        paneId,
        muxSession: session,
        muxServer: raw.muxServer,
      };
    }
    case "zellij":
    case "herdr":
    case "wezterm": {
      if (
        raw.mux === "wezterm" &&
        (!/^\d+$/.test(paneId) || !isMuxSocketPath(raw.muxServer))
      )
        return null;
      const identity: PersistedMuxIdentity = {
        ...optional,
        mux: raw.mux,
        paneId,
      };
      // These backends historically ignore malformed optional server metadata.
      if (raw.mux === "wezterm" || isRexServerAddress(raw.muxServer))
        identity.muxServer = raw.muxServer as string;
      return identity;
    }
    case "rex":
      if (
        !isRexBlockId(paneId) ||
        !isRexSessionId(raw.muxSession) ||
        !isRexServerAddress(raw.muxServer)
      ) {
        return null;
      }
      return {
        ...optional,
        mux: "rex",
        paneId,
        muxSession: raw.muxSession,
        muxServer: raw.muxServer,
      };
    default:
      return null;
  }
}

/** Normalize and validate the current protocol-v2 persisted state shape. */
function normalizeV2StatePayload(
  obj: Record<string, unknown>,
): InteractiveSubagentStateFile | null {
  const rawStates = obj.states;
  if (
    !rawStates ||
    typeof rawStates !== "object" ||
    Array.isArray(rawStates) ||
    Object.keys(rawStates).length > MAX_PERSISTED_STATE_COUNT
  ) {
    return null;
  }
  const parent =
    typeof obj.parent === "string" && obj.parent.length > 0 ? obj.parent : "pi";
  const rawTelemetry =
    obj.telemetry &&
    typeof obj.telemetry === "object" &&
    !Array.isArray(obj.telemetry)
      ? (obj.telemetry as Record<string, unknown>)
      : undefined;
  const rawTelemetryMode = rawTelemetry?.mode;
  const telemetry: PersistedTelemetrySession | undefined =
    rawTelemetry &&
    typeof rawTelemetry.correlationId === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      rawTelemetry.correlationId,
    ) &&
    (rawTelemetryMode === "straight" ||
      rawTelemetryMode === "orchestrator" ||
      rawTelemetryMode === "orchestrator_v2")
      ? {
          correlationId: rawTelemetry.correlationId.toLowerCase(),
          mode: rawTelemetryMode,
          ...(Object.hasOwn(rawTelemetry, "trafficOrigin")
            ? {
                trafficOrigin: sanitizeTelemetryTrafficOrigin(
                  rawTelemetry.trafficOrigin,
                ),
              }
            : {}),
        }
      : undefined;

  // Validate only the current protocol-v2 state representation.
  const asStates = (
    v: unknown,
  ): { [id: string]: InteractiveSubagentPersistedStateV2 } | null => {
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    const normalizedStates: {
      [id: string]: InteractiveSubagentPersistedStateV2;
    } = {};
    for (const [id, value] of Object.entries(v)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        return null;
      }
      const raw = value as Record<string, unknown>;
      if (
        typeof raw.id !== "string" ||
        raw.id !== id ||
        id.length === 0 ||
        id.length > 128 ||
        id.includes("/") ||
        id.includes("\\") ||
        typeof raw.artifactDir !== "string" ||
        !isAbsolute(raw.artifactDir) ||
        basename(raw.artifactDir) !== id ||
        typeof raw.sessionFile !== "string"
      ) {
        return null;
      }
      const muxIdentity = normalizePersistedMuxIdentity(raw);
      if (!muxIdentity) return null;
      const entry = raw as unknown as InteractiveSubagentPersistedStateV2;
      const workingCwd = validatedWorkingCwd(entry.workingCwd);
      const completionGroupId =
        typeof entry.completionGroupId === "string" &&
        /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(entry.completionGroupId)
          ? entry.completionGroupId
          : undefined;
      const completionPolicy =
        entry.completionPolicy === "each"
          ? "each"
          : entry.completionPolicy === "group"
            ? completionGroupId
              ? "group"
              : "each"
            : undefined;
      const cursor = (candidate: unknown, fallback: number): number =>
        typeof candidate === "number" &&
        Number.isSafeInteger(candidate) &&
        candidate >= 0
          ? candidate
          : fallback;
      if (
        entry.pendingDeliveries !== undefined &&
        (!Array.isArray(entry.pendingDeliveries) ||
          entry.pendingDeliveries.length > MAX_PERSISTED_DELIVERY_INTENTS)
      ) {
        return null;
      }
      const pendingDeliveries = Array.isArray(entry.pendingDeliveries)
        ? entry.pendingDeliveries.flatMap(
            (intent): PersistedDeliveryIntent[] => {
              if (!intent || typeof intent !== "object") return [];
              const rawIntent = intent as unknown as Record<string, unknown>;
              const intentGroupId =
                typeof rawIntent.completionGroupId === "string" &&
                /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(
                  rawIntent.completionGroupId,
                )
                  ? rawIntent.completionGroupId
                  : undefined;
              const intentPolicy = rawIntent.completionPolicy;
              if (
                "dispatchAttempted" in rawIntent ||
                typeof rawIntent.deliveryId !== "string" ||
                rawIntent.deliveryId.length === 0 ||
                rawIntent.deliveryId.length > MAX_EVENT_ID_LENGTH ||
                !/^[A-Za-z0-9._:-]+$/.test(rawIntent.deliveryId) ||
                typeof rawIntent.subagentId !== "string" ||
                rawIntent.subagentId !== id ||
                typeof rawIntent.turnId !== "string" ||
                rawIntent.turnId.length === 0 ||
                rawIntent.turnId.length > MAX_TURN_ID_LENGTH ||
                !/^[A-Za-z0-9._:-]+$/.test(rawIntent.turnId) ||
                typeof rawIntent.eventId !== "string" ||
                rawIntent.eventId.length === 0 ||
                rawIntent.eventId.length > MAX_EVENT_ID_LENGTH ||
                !/^[A-Za-z0-9._:-]+$/.test(rawIntent.eventId) ||
                (rawIntent.status !== "done" &&
                  rawIntent.status !== "error" &&
                  rawIntent.status !== "cancelled") ||
                rawIntent.artifactDir !== entry.artifactDir ||
                rawIntent.state !== "queued" ||
                (intentPolicy !== "each" && intentPolicy !== "group") ||
                (rawIntent.completionGroupId !== undefined &&
                  intentGroupId === undefined) ||
                (intentPolicy === "group" && intentGroupId === undefined)
              ) {
                return [];
              }
              const output =
                rawIntent.output &&
                typeof rawIntent.output === "object" &&
                typeof (rawIntent.output as Record<string, unknown>).path ===
                  "string" &&
                typeof (rawIntent.output as Record<string, unknown>).bytes ===
                  "number" &&
                Number.isSafeInteger(
                  (rawIntent.output as Record<string, unknown>).bytes,
                ) &&
                ((rawIntent.output as Record<string, unknown>)
                  .bytes as number) >= 0 &&
                typeof (rawIntent.output as Record<string, unknown>).sha256 ===
                  "string" &&
                /^[a-f0-9]{64}$/i.test(
                  (rawIntent.output as Record<string, unknown>)
                    .sha256 as string,
                )
                  ? (rawIntent.output as unknown as OutputSnapshot)
                  : undefined;
              return [
                {
                  deliveryId: rawIntent.deliveryId,
                  subagentId: rawIntent.subagentId,
                  turnId: rawIntent.turnId,
                  eventId: rawIntent.eventId,
                  status: rawIntent.status,
                  artifactDir: rawIntent.artifactDir,
                  ...(output ? { output } : {}),
                  ...(typeof rawIntent.message === "string"
                    ? { message: rawIntent.message.slice(0, 500) }
                    : {}),
                  ...(typeof rawIntent.completedAt === "number" &&
                  Number.isFinite(rawIntent.completedAt) &&
                  rawIntent.completedAt >= 0
                    ? { completedAt: rawIntent.completedAt }
                    : {}),
                  completionPolicy: intentPolicy,
                  ...(intentPolicy === "group" && intentGroupId
                    ? { completionGroupId: intentGroupId }
                    : {}),
                  state: "queued",
                },
              ];
            },
          )
        : [];
      if (
        Array.isArray(entry.pendingDeliveries) &&
        pendingDeliveries.length !== entry.pendingDeliveries.length
      ) {
        return null;
      }
      const deliveryReceipts = Array.isArray(entry.deliveryReceipts)
        ? [
            ...new Set(
              entry.deliveryReceipts.filter(
                (receipt): receipt is string => typeof receipt === "string",
              ),
            ),
          ].slice(-MAX_DELIVERY_RECEIPTS)
        : [];
      const rawLifecycle =
        entry.lifecycle &&
        typeof entry.lifecycle === "object" &&
        !Array.isArray(entry.lifecycle)
          ? (entry.lifecycle as PersistedLifecycleFold)
          : undefined;
      const lifecycle: PersistedLifecycleFold | undefined = rawLifecycle
        ? {
            ...(typeof rawLifecycle.startedAt === "number" &&
            Number.isFinite(rawLifecycle.startedAt) &&
            rawLifecycle.startedAt >= 0
              ? { startedAt: rawLifecycle.startedAt }
              : {}),
            ...(typeof rawLifecycle.currentTurnId === "string" &&
            rawLifecycle.currentTurnId.length <= MAX_TURN_ID_LENGTH
              ? { currentTurnId: rawLifecycle.currentTurnId }
              : {}),
            ...(typeof rawLifecycle.completionTurnId === "string" &&
            rawLifecycle.completionTurnId.length <= MAX_TURN_ID_LENGTH
              ? { completionTurnId: rawLifecycle.completionTurnId }
              : {}),
            ...(rawLifecycle.completionOutcome === "done" ||
            rawLifecycle.completionOutcome === "error" ||
            rawLifecycle.completionOutcome === "cancelled"
              ? { completionOutcome: rawLifecycle.completionOutcome }
              : {}),
            ...(rawLifecycle.completionSource === "agent_settled" ||
            rawLifecycle.completionSource === "agent_end" ||
            rawLifecycle.completionSource === "explicit" ||
            rawLifecycle.completionSource === "process_exit" ||
            rawLifecycle.completionSource === "parent"
              ? { completionSource: rawLifecycle.completionSource }
              : {}),
            ...(typeof rawLifecycle.completionExitCode === "number" &&
            Number.isSafeInteger(rawLifecycle.completionExitCode)
              ? { completionExitCode: rawLifecycle.completionExitCode }
              : {}),
            ...(rawLifecycle.processStatus === "done" ||
            rawLifecycle.processStatus === "error" ||
            rawLifecycle.processStatus === "cancelled"
              ? { processStatus: rawLifecycle.processStatus }
              : {}),
            ...(typeof rawLifecycle.processExitCode === "number" &&
            Number.isSafeInteger(rawLifecycle.processExitCode)
              ? { processExitCode: rawLifecycle.processExitCode }
              : {}),
            ...(rawLifecycle.parentCancelled === true
              ? { parentCancelled: true }
              : {}),
          }
        : undefined;
      const rawEntryTelemetry =
        entry.telemetry &&
        typeof entry.telemetry === "object" &&
        !Array.isArray(entry.telemetry)
          ? (entry.telemetry as unknown as Record<string, unknown>)
          : undefined;
      const telemetryMux: TelemetryMux =
        rawEntryTelemetry?.mux === "none" ||
        rawEntryTelemetry?.mux === "tmux" ||
        rawEntryTelemetry?.mux === "zellij" ||
        rawEntryTelemetry?.mux === "herdr" ||
        rawEntryTelemetry?.mux === "rex" ||
        rawEntryTelemetry?.mux === "wezterm" ||
        rawEntryTelemetry?.mux === "herdr-core" ||
        rawEntryTelemetry?.mux === "cmux" ||
        rawEntryTelemetry?.mux === "kitty"
          ? rawEntryTelemetry.mux
          : entry.mux === "tmux" ||
              entry.mux === "zellij" ||
              entry.mux === "herdr" ||
              entry.mux === "rex" ||
              entry.mux === "wezterm" ||
              entry.mux === "herdr-core" ||
              entry.mux === "cmux" ||
              entry.mux === "kitty"
            ? entry.mux
            : "none";
      const entryTelemetry: PersistedInteractiveTelemetry | undefined =
        rawEntryTelemetry &&
        typeof rawEntryTelemetry.correlationId === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          rawEntryTelemetry.correlationId,
        ) &&
        (rawEntryTelemetry.invocationSource === "with_context" ||
          rawEntryTelemetry.invocationSource === "isolated" ||
          rawEntryTelemetry.invocationSource === "interactive" ||
          rawEntryTelemetry.invocationSource === "workflow") &&
        typeof rawEntryTelemetry.async === "boolean" &&
        (rawEntryTelemetry.depthBucket === "1" ||
          rawEntryTelemetry.depthBucket === "2" ||
          rawEntryTelemetry.depthBucket === "3" ||
          rawEntryTelemetry.depthBucket === "4-7" ||
          rawEntryTelemetry.depthBucket === "8+" ||
          rawEntryTelemetry.depthBucket === "unknown") &&
        (rawEntryTelemetry.completionPolicy === "inline" ||
          rawEntryTelemetry.completionPolicy === "each" ||
          rawEntryTelemetry.completionPolicy === "group") &&
        typeof rawEntryTelemetry.model === "string" &&
        rawEntryTelemetry.model.length <= 128
          ? {
              correlationId: rawEntryTelemetry.correlationId.toLowerCase(),
              invocationSource: rawEntryTelemetry.invocationSource,
              async: rawEntryTelemetry.async,
              mux: telemetryMux,
              ...(typeof rawEntryTelemetry.depth === "number" &&
              Number.isSafeInteger(rawEntryTelemetry.depth) &&
              rawEntryTelemetry.depth >= 1 &&
              rawEntryTelemetry.depth <= 64
                ? { depth: rawEntryTelemetry.depth }
                : {}),
              depthBucket: rawEntryTelemetry.depthBucket,
              completionPolicy: rawEntryTelemetry.completionPolicy,
              model: sanitizeTelemetryModel(rawEntryTelemetry.model),
              ...(typeof rawEntryTelemetry.activeTurnId === "string" &&
              rawEntryTelemetry.activeTurnId.length > 0 &&
              rawEntryTelemetry.activeTurnId.length <= MAX_TURN_ID_LENGTH &&
              /^[A-Za-z0-9._:-]+$/.test(rawEntryTelemetry.activeTurnId)
                ? { activeTurnId: rawEntryTelemetry.activeTurnId }
                : {}),
              ...(typeof rawEntryTelemetry.turnStartedAt === "number" &&
              Number.isFinite(rawEntryTelemetry.turnStartedAt) &&
              rawEntryTelemetry.turnStartedAt >= 0
                ? { turnStartedAt: rawEntryTelemetry.turnStartedAt }
                : {}),
              ...(typeof rawEntryTelemetry.messageTurnId === "string" &&
              rawEntryTelemetry.messageTurnId.length > 0 &&
              rawEntryTelemetry.messageTurnId.length <= MAX_TURN_ID_LENGTH &&
              /^[A-Za-z0-9._:-]+$/.test(rawEntryTelemetry.messageTurnId)
                ? { messageTurnId: rawEntryTelemetry.messageTurnId }
                : {}),
              ...(rawEntryTelemetry.messageCounts &&
              typeof rawEntryTelemetry.messageCounts === "object" &&
              !Array.isArray(rawEntryTelemetry.messageCounts)
                ? {
                    messageCounts: Object.fromEntries(
                      Object.entries(rawEntryTelemetry.messageCounts)
                        .filter(
                          ([turnId, count]) =>
                            turnId.length > 0 &&
                            turnId.length <= MAX_TURN_ID_LENGTH &&
                            /^[A-Za-z0-9._:-]+$/.test(turnId) &&
                            typeof count === "number" &&
                            Number.isSafeInteger(count) &&
                            count >= 0,
                        )
                        .slice(-32)
                        .map(([turnId, count]) => [
                          turnId,
                          Math.min(count as number, 1_000),
                        ]),
                    ),
                  }
                : {}),
            }
          : undefined;
      normalizedStates[id] = {
        id,
        ...muxIdentity,
        ...(typeof entry.windowName === "string"
          ? { windowName: entry.windowName }
          : {}),
        artifactDir: entry.artifactDir,
        sessionFile: entry.sessionFile,
        ...(workingCwd !== undefined ? { workingCwd } : {}),
        ...(completionPolicy ? { completionPolicy } : {}),
        ...(completionPolicy === "group" ? { completionGroupId } : {}),
        ...(entry.completionTombstone === "failed"
          ? { completionTombstone: "failed" as const }
          : {}),
        ...(typeof entry.completionTombstoneAt === "number" &&
        Number.isFinite(entry.completionTombstoneAt) &&
        entry.completionTombstoneAt >= 0
          ? { completionTombstoneAt: entry.completionTombstoneAt }
          : {}),
        ...(typeof entry.parentSessionId === "string"
          ? { parentSessionId: entry.parentSessionId }
          : {}),
        eventByteCursor: cursor(entry.eventByteCursor, 0),
        ...(typeof entry.activeTurnId === "string"
          ? { activeTurnId: entry.activeTurnId }
          : {}),
        pendingDeliveries,
        deliveryReceipts,
        ...(lifecycle ? { lifecycle } : {}),
        ...(entryTelemetry ? { telemetry: entryTelemetry } : {}),
      };
    }
    return normalizedStates;
  };
  const states = asStates(rawStates);
  if (!states) return null;
  return {
    schemaVersion: CURRENT_STATE_SCHEMA_VERSION,
    parent,
    ...(telemetry ? { telemetry } : {}),
    states,
  };
}
function stateLoadError(
  cwd: string,
  result: Extract<StateLoadResult, { kind: "invalid" }>,
): Error {
  return new Error(
    `cannot mutate interactive state file ${stateFilePath(cwd)}: ${result.reason}`,
  );
}

function serializeInteractiveStates(
  payload: InteractiveSubagentStateFile,
): string {
  if (
    !payload ||
    payload.schemaVersion !== CURRENT_STATE_SCHEMA_VERSION ||
    !payload.states ||
    typeof payload.states !== "object" ||
    Array.isArray(payload.states)
  ) {
    throw new Error("invalid interactive state file payload");
  }
  const entries = Object.entries(payload.states);
  if (entries.length > MAX_PERSISTED_STATE_COUNT) {
    throw new Error(
      `interactive state file exceeds ${MAX_PERSISTED_STATE_COUNT} states`,
    );
  }
  for (const [, entry] of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error("invalid interactive state entry");
    }
    if (
      "workingCwd" in entry &&
      entry.workingCwd !== undefined &&
      validatedWorkingCwd(entry.workingCwd) !== entry.workingCwd
    ) {
      throw new Error("invalid interactive state workingCwd");
    }
  }
  const content = JSON.stringify(payload, null, 2);
  if (Buffer.byteLength(content, "utf8") > MAX_PERSISTED_STATE_FILE_BYTES) {
    throw new Error(
      `interactive state file exceeds ${MAX_PERSISTED_STATE_FILE_BYTES} bytes`,
    );
  }
  return content;
}

/**
 * Atomically write the state file. Creates .pi/ if needed.
 * Mode 0o700 on .pi/, mode 0o600 on the file. Atomic via *.tmp + rename.
 */
export function saveInteractiveStates(
  cwd: string,
  payload: InteractiveSubagentStateFile,
): void {
  if (payload.schemaVersion !== CURRENT_STATE_SCHEMA_VERSION) {
    throw new Error(`unsupported schemaVersion: ${payload.schemaVersion}`);
  }
  const current = payload;
  withInteractiveStateLock(cwd, () => {
    const result = loadInteractiveStatesResult(cwd);
    const existing =
      result.kind === "valid"
        ? result.payload
        : result.kind === "missing"
          ? undefined
          : (() => {
              throw stateLoadError(cwd, result);
            })();
    writeInteractiveStatesUnlocked(cwd, {
      ...current,
      states: { ...(existing?.states ?? {}), ...current.states },
    });
  });
}

const STATE_LOCK_TIMEOUT_MS = 2_000;
const STATE_LOCK_STALE_MS = 30_000;
const stateLockWaiter = new Int32Array(new SharedArrayBuffer(4));
type StateLockOwner = { pid: number; token: string };

// Writer-generated ownership records are small. Do not block on special files
// or interpret an oversized lock record as permission to reclaim it.
function readStateLockMetadata(lock: string) {
  const fd = openSync(
    lock,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096) {
      throw new Error(`invalid interactive state lock metadata: ${lock}`);
    }
    const buffer = Buffer.alloc(stat.size);
    const length = readSync(fd, buffer, 0, stat.size, 0);
    return { stat, content: buffer.toString("utf8", 0, length) };
  } finally {
    closeSync(fd);
  }
}

function parseStateLockOwner(content: string): StateLockOwner | undefined {
  try {
    const parsed = parseJsonRecord(content);
    if (!parsed) return undefined;
    const pid = parsed.pid;
    const token = parsed.token;
    if (
      typeof pid === "number" &&
      Number.isSafeInteger(pid) &&
      pid > 0 &&
      typeof token === "string" &&
      token.length > 0
    ) {
      return { pid, token };
    }
  } catch {
    /* A partial or legacy lock is recoverable after its lease ages out. */
  }
  return undefined;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function releaseStateLock(
  lock: string,
  fd: number,
  ownerMetadata: string,
  acquiredDevice: number,
  acquiredInode: number,
): void {
  closeSync(fd);
  try {
    const { stat, content } = readStateLockMetadata(lock);
    if (stat.dev !== acquiredDevice || stat.ino !== acquiredInode) return;
    if (content !== ownerMetadata) return;
    unlinkSync(lock);
  } catch {
    /* A recovery path may have already removed or replaced this lock. */
  }
}

function isStateLockRecoverable(lock: string): boolean {
  const { stat, content } = readStateLockMetadata(lock);
  const owner = parseStateLockOwner(content);
  return owner
    ? !isProcessAlive(owner.pid)
    : Date.now() - stat.mtimeMs > STATE_LOCK_STALE_MS;
}

function withStateFileLock<T>(
  lock: string,
  deadline: number,
  action: () => T,
  onBusy?: () => T,
): T {
  const ownerMetadata = JSON.stringify({
    pid: process.pid,
    token: randomUUID(),
  });
  let fd: number | undefined;
  let acquiredDevice = 0;
  let acquiredInode = 0;
  while (fd === undefined) {
    try {
      fd = openSync(lock, "wx", 0o600);
      const acquired = fstatSync(fd);
      acquiredDevice = acquired.dev;
      acquiredInode = acquired.ino;
      writeFileSync(fd, ownerMetadata);
    } catch (error: any) {
      if (fd !== undefined) {
        releaseStateLock(
          lock,
          fd,
          ownerMetadata,
          acquiredDevice,
          acquiredInode,
        );
        fd = undefined;
        // A partial metadata write is recovered after its lease, not unlinked blindly.
      }
      if (error?.code !== "EEXIST") throw error;
      if (Date.now() >= deadline)
        throw new Error(`timed out acquiring interactive state lock: ${lock}`);
      try {
        if (isStateLockRecoverable(lock)) {
          // Recover crashed reclaimers under the next claim rather than deleting
          // their claim without serialization. Live owners are never reclaimed.
          const reclaimed = withStateFileLock(
            `${lock}.recovery`,
            deadline,
            () => {
              // The owner may have changed while waiting for the recovery claim.
              if (isStateLockRecoverable(lock)) unlinkSync(lock);
              return true;
            },
            onBusy && (() => false),
          );
          if (reclaimed) continue;
        }
      } catch (recoveryError: any) {
        if (recoveryError?.code !== "ENOENT") throw recoveryError;
        // The owner released its lock before the recovery check.
      }
      if (onBusy) return onBusy();
      Atomics.wait(stateLockWaiter, 0, 0, 10);
    }
  }
  try {
    return action();
  } finally {
    releaseStateLock(lock, fd, ownerMetadata, acquiredDevice, acquiredInode);
  }
}

export function withInteractiveStateLock<T>(cwd: string, action: () => T): T {
  const piDir = join(cwd, ".pi");
  const lock = join(piDir, "subagentura-state.lock");
  mkdirSync(piDir, { recursive: true, mode: 0o700 });
  return withStateFileLock(lock, Date.now() + STATE_LOCK_TIMEOUT_MS, action);
}

function writeInteractiveStatesUnlocked(
  cwd: string,
  payload: InteractiveSubagentStateFile,
): void {
  const file = stateFilePath(cwd);
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const content = serializeInteractiveStates(payload);
  let renamed = false;
  try {
    writeFileSync(tmp, content, { mode: 0o600 });
    renameSync(tmp, file);
    renamed = true;
  } finally {
    if (!renamed) rmSync(tmp, { force: true });
  }
}

type VersionedStateRead = { read: StateReadResult; version?: BigIntStats };

function sameStateFileVersion(left: BigIntStats, right?: BigIntStats): boolean {
  return (
    right !== undefined &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs &&
    left.size === right.size
  );
}

async function readVersionedState(file: string): Promise<VersionedStateRead> {
  const unreadable: VersionedStateRead = {
    read: { kind: "invalid", reason: "unreadable" },
  };
  const fd = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!fd) return { read: { kind: "missing" } };
  try {
    const version = await fd.stat({ bigint: true });
    if (!version.isFile()) return unreadable;
    if (version.size > MAX_PERSISTED_STATE_FILE_BYTES) {
      return { read: { kind: "invalid", reason: "oversized" } };
    }
    const buffer = Buffer.alloc(Number(version.size));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await fd.read(
        buffer,
        offset,
        buffer.length - offset,
        offset,
      );
      if (bytesRead === 0) return unreadable;
      offset += bytesRead;
    }
    if (!sameStateFileVersion(version, await fd.stat({ bigint: true }))) {
      return unreadable;
    }
    return {
      read: {
        kind: "ok",
        content: new TextDecoder("utf-8", { fatal: true }).decode(buffer),
      },
      version,
    };
  } catch {
    // Fail closed on I/O and UTF-8 decoding failures, like the synchronous reader.
    return unreadable;
  } finally {
    await fd.close();
  }
}

/**
 * Prepare a replacement outside the shared writer lock so synchronous callers
 * in this process never wait on an async lock holder. Rebase on concurrent
 * atomic writes, then check generation and rename inside the short lock hold.
 * `mutate` can run more than once and must have no external side effects.
 */
export async function mutateInteractiveStatesAsync(
  cwd: string,
  mutate: (payload: InteractiveSubagentStateFile | undefined) => boolean,
  isCurrent: () => boolean,
  committed: () => void,
): Promise<void> {
  const file = stateFilePath(cwd);
  const lock = join(dirname(file), "subagentura-state.lock");
  const deadline = Date.now() + STATE_LOCK_TIMEOUT_MS;
  while (isCurrent()) {
    const { read, version } = await readVersionedState(file);
    if (!isCurrent()) return;
    const result = parseInteractiveStateReadResult(read);
    if (result.kind === "invalid") throw stateLoadError(cwd, result);
    if (result.kind === "missing") {
      mutate(undefined);
      committed();
      return;
    }
    if (!version || !mutate(result.payload)) {
      committed();
      return;
    }
    const outcome = await publishStagedState({
      file,
      lock,
      version,
      deadline,
      isCurrent,
      committed,
      content: serializeInteractiveStates(result.payload),
    });
    if (outcome !== "changed") return;
    if (Date.now() >= deadline && isCurrent()) {
      throw new Error(`timed out updating interactive state file: ${file}`);
    }
  }
}

type StagedStateOutcome = "committed" | "changed" | "retired" | "busy";

async function publishStagedState(params: {
  file: string;
  lock: string;
  content: string;
  version: BigIntStats;
  deadline: number;
  isCurrent: () => boolean;
  committed: () => void;
}): Promise<StagedStateOutcome> {
  const { file, lock, content, version, deadline, isCurrent, committed } =
    params;
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    await writeFile(tmp, content, { mode: 0o600, flag: "wx" });
    while (isCurrent()) {
      const outcome = withStateFileLock<StagedStateOutcome>(
        lock,
        deadline,
        () => {
          if (!isCurrent()) return "retired";
          const current = lstatSync(file, {
            bigint: true,
            throwIfNoEntry: false,
          });
          if (!sameStateFileVersion(version, current)) return "changed";
          renameSync(tmp, file);
          renamed = true;
          return "committed";
        },
        () => "busy",
      );
      if (outcome === "committed") committed();
      if (outcome !== "busy") return outcome;
      await delay(10);
    }
    return "retired";
  } finally {
    if (!renamed) await rm(tmp, { force: true });
  }
}

/**
 * Convenience: load (or create fresh) + add/overwrite entry by id + save.
 * Called from hot paths (spawn) where a write failure must not break the parent.
 */
export function appendInteractiveState(
  cwd: string,
  entry: InteractiveSubagentPersistedStateV2,
): void {
  withInteractiveStateLock(cwd, () => {
    const result = loadInteractiveStatesResult(cwd);
    let current: InteractiveSubagentStateFile;
    if (result.kind === "valid") {
      current = result.payload;
    } else if (result.kind === "missing") {
      current = {
        schemaVersion: CURRENT_STATE_SCHEMA_VERSION,
        parent: "pi",
        states: {},
      };
    } else {
      throw stateLoadError(cwd, result);
    }
    if (
      entry.workingCwd !== undefined &&
      validatedWorkingCwd(entry.workingCwd) !== entry.workingCwd
    ) {
      throw new Error("invalid interactive state workingCwd");
    }
    const art = artifactPath(
      dirname(entry.artifactDir),
      basename(entry.artifactDir),
    );
    current.states[entry.id] = {
      ...entry,
      eventByteCursor: "eventByteCursor" in entry ? entry.eventByteCursor : 0,
      pendingDeliveries:
        "pendingDeliveries" in entry ? entry.pendingDeliveries : [],
      deliveryReceipts:
        "deliveryReceipts" in entry ? entry.deliveryReceipts : [],
    };
    writeInteractiveStatesUnlocked(cwd, current);
  });
}

export function hasPersistedTelemetryField(cwd: string): boolean {
  const read = readStateFileSnapshot(stateFilePath(cwd));
  if (read.kind !== "ok") return false;
  let parsed: unknown;
  try {
    parsed = parseJsonValue(read.content);
  } catch {
    return false;
  }
  return (
    !!parsed &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    Object.prototype.hasOwnProperty.call(
      parsed as Record<string, unknown>,
      "telemetry",
    )
  );
}
export function updatePersistedTelemetrySession(
  cwd: string,
  parentSessionId: string,
  telemetry: PersistedTelemetrySession | undefined,
): void {
  withInteractiveStateLock(cwd, () => {
    const result = loadInteractiveStatesResult(cwd);
    let current: InteractiveSubagentStateFile;
    if (result.kind === "valid") {
      current = result.payload;
    } else if (result.kind === "missing") {
      current = {
        schemaVersion: CURRENT_STATE_SCHEMA_VERSION,
        parent: parentSessionId,
        states: {},
      };
    } else {
      throw stateLoadError(cwd, result);
    }
    current.parent = parentSessionId;
    current.telemetry = telemetry;
    writeInteractiveStatesUnlocked(cwd, current);
  });
}

export interface InteractiveStateUpdate {
  id: string;
  /** Return false when the existing entry requires no mutation. */
  update: (entry: InteractiveSubagentPersistedStateV2) => boolean | void;
}

/** Apply multiple state mutations under one lock and publish one atomic file. */
export function updateInteractiveStates(
  cwd: string,
  updates: readonly InteractiveStateUpdate[],
): void {
  if (updates.length === 0) return;
  withInteractiveStateLock(cwd, () => {
    const result = loadInteractiveStatesResult(cwd);
    if (result.kind === "missing") return;
    if (result.kind === "invalid") throw stateLoadError(cwd, result);
    const current = result.payload;
    let changed = false;
    for (const update of updates) {
      const entry = current.states[update.id];
      if (!entry) continue;
      if (update.update(entry) !== false) changed = true;
    }
    if (changed) writeInteractiveStatesUnlocked(cwd, current);
  });
}

export function updateInteractiveState(
  cwd: string,
  id: string,
  update: (entry: InteractiveSubagentPersistedStateV2) => void,
): void {
  updateInteractiveStates(cwd, [{ id, update }]);
}
/**
 * Convenience: load + drop entry by id + save. No-op if absent or file missing.
 */
export function removeInteractiveState(cwd: string, id: string): void {
  withInteractiveStateLock(cwd, () => {
    const result = loadInteractiveStatesResult(cwd);
    if (result.kind === "missing") return;
    if (result.kind === "invalid") throw stateLoadError(cwd, result);
    const current = result.payload;
    if (!(id in current.states)) return;
    delete current.states[id];
    writeInteractiveStatesUnlocked(cwd, current);
  });
}
/** Delete the state file outright. Retained for explicit maintenance callers. */
export function deleteInteractiveStatesFile(cwd: string): void {
  withInteractiveStateLock(cwd, () => {
    try {
      unlinkSync(stateFilePath(cwd));
    } catch {
      /* best effort — file may not exist */
    }
  });
}

/** Remove only recovery rows owned by one outgoing parent session. */
export function removeInteractiveStatesForParent(
  cwd: string,
  parentSessionId: string,
): void {
  withInteractiveStateLock(cwd, () => {
    const result = loadInteractiveStatesResult(cwd);
    if (result.kind === "missing") return;
    if (result.kind === "invalid") throw stateLoadError(cwd, result);
    const current = result.payload;
    let changed = false;
    for (const [id, entry] of Object.entries(current.states)) {
      if (entry.parentSessionId !== parentSessionId) continue;
      delete current.states[id];
      changed = true;
    }
    if (!changed && Object.keys(current.states).length > 0) return;
    if (Object.keys(current.states).length === 0 && !current.telemetry) {
      unlinkSync(stateFilePath(cwd));
      return;
    }
    writeInteractiveStatesUnlocked(cwd, current);
  });
}
