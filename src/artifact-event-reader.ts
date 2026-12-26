import { constants, lstatSync, type Stats } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import {
  MAX_EVENT_BATCH_BYTES,
  MAX_EVENT_ISSUES,
  MAX_EVENT_RECORD_BYTES,
  parseArtifactEventLine,
  type EventReadIssue,
  type EventRecord,
  type SubagentArtifact,
} from "./artifact";

export const ARTIFACT_READ_FLAGS =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

type PhysicalRecord = Omit<EventRecord, "raw">;
type LogIdentity = Pick<Stats, "dev" | "ino">;

interface PendingLine {
  readonly scannedTo: number;
  // Polling keeps only offsets; a full scan buffers one valid partial line.
  readonly parts: readonly Buffer[] | undefined;
}

export interface ArtifactEventCursor {
  readonly offset: number;
  readonly file?: LogIdentity;
  readonly pending?: PendingLine;
}

interface DecodedChunk {
  readonly cursor: ArtifactEventCursor;
  readonly records: readonly PhysicalRecord[];
  readonly issues: readonly EventReadIssue[];
  readonly readBytes: number;
}

interface EventBatch extends DecodedChunk {
  readonly moreAvailable: boolean;
  readonly reset: boolean;
}

function position(cursor: ArtifactEventCursor): number {
  return cursor.pending?.scannedTo ?? cursor.offset;
}

/** Check physical EOF at retirement, while the recovery row is locked. */
export function artifactLogIsAtCommittedEnd(
  artifact: SubagentArtifact,
  cursor: ArtifactEventCursor,
): boolean {
  if (!cursor.file || cursor.pending) return false;
  try {
    const stat = lstatSync(artifact.statusFile);
    return (
      stat.isFile() &&
      stat.dev === cursor.file.dev &&
      stat.ino === cursor.file.ino &&
      stat.size === cursor.offset
    );
  } catch {
    // An unreadable or missing log does not prove retirement is safe.
    return false;
  }
}

export async function artifactLogPrefixIsCurrent(
  artifact: SubagentArtifact,
  scanned: ArtifactEventCursor,
): Promise<boolean> {
  const file = scanned.file;
  if (!file) return false;
  try {
    const stat = await lstat(artifact.statusFile);
    return (
      stat.isFile() &&
      stat.dev === file.dev &&
      stat.ino === file.ino &&
      stat.size === position(scanned)
    );
  } catch {
    return false;
  }
}

function oversized(startOffset: number, endOffset: number): EventReadIssue {
  return {
    kind: "record_too_large",
    startOffset,
    endOffset,
    maxBytes: MAX_EVENT_RECORD_BYTES,
  };
}

function appendDecodedRecord(
  parts: readonly Buffer[],
  suffix: Buffer,
  startOffset: number,
  endOffset: number,
  records: PhysicalRecord[],
  issues: EventReadIssue[],
): void {
  const bytes = parts.length === 0 ? suffix : Buffer.concat([...parts, suffix]);
  const event = parseArtifactEventLine(bytes.toString("utf8"));
  if (event) {
    records.push({ event, startOffset, endOffset });
  } else if (issues.length < MAX_EVENT_ISSUES) {
    issues.push({ kind: "artifact_malformed", startOffset, endOffset });
  }
}

function appendFragment(parts: readonly Buffer[], suffix: Buffer): Buffer[] {
  const last = parts.at(-1);
  // Bound fragment count even if the writer appends one byte per tick.
  if (last && last.length + suffix.length <= 16 * 1024) {
    return [...parts.slice(0, -1), Buffer.concat([last, suffix])];
  }
  return [...parts, Buffer.from(suffix)];
}

function decodeChunk(
  buffer: Buffer,
  cursor: ArtifactEventCursor,
  bufferPartialLines: boolean,
  rereadParts: readonly Buffer[],
): DecodedChunk {
  const records: PhysicalRecord[] = [];
  const issues: EventReadIssue[] = [];
  const readBytes = buffer.length + (rereadParts[0]?.length ?? 0);
  const base = position(cursor);
  let offset = cursor.offset;
  let start = 0;
  let pending = cursor.pending;
  while (start < buffer.length) {
    const newline = buffer.indexOf(0x0a, start);
    if (newline === -1) break;
    const endOffset = base + newline + 1;
    if (endOffset - 1 - offset > MAX_EVENT_RECORD_BYTES) {
      // An oversized completion is delivered separately, before any later
      // record; backpressure must be able to stop at its start boundary.
      issues.push(oversized(offset, endOffset));
      return {
        cursor: { file: cursor.file, offset: endOffset },
        records,
        issues,
        readBytes,
      };
    }
    appendDecodedRecord(
      pending ? (pending.parts ?? rereadParts) : [],
      buffer.subarray(start, newline),
      offset,
      endOffset,
      records,
      issues,
    );
    offset = endOffset;
    start = newline + 1;
    pending = undefined;
  }
  const scannedTo = base + buffer.length;
  if (start < buffer.length) {
    const tooLarge = scannedTo - offset > MAX_EVENT_RECORD_BYTES;
    const parts =
      bufferPartialLines && !tooLarge
        ? appendFragment(pending?.parts ?? [], buffer.subarray(start))
        : undefined;
    if (tooLarge && base - offset <= MAX_EVENT_RECORD_BYTES) {
      issues.push(oversized(offset, scannedTo));
    }
    pending = { scannedTo, parts };
  }
  return {
    cursor: { file: cursor.file, offset, pending },
    records,
    issues,
    readBytes,
  };
}

function logStart(
  cursor: ArtifactEventCursor,
  stat: Stats,
  rewindOnReplacement: boolean,
): { start: ArtifactEventCursor; reset: boolean } | undefined {
  const file = { dev: stat.dev, ino: stat.ino };
  const replaced =
    cursor.file !== undefined &&
    (cursor.file.dev !== file.dev || cursor.file.ino !== file.ino);
  const prefixChanged = replaced || cursor.offset > stat.size;
  if (prefixChanged && !rewindOnReplacement && cursor.offset !== 0) {
    // The parent must not treat a persisted byte boundary as valid in another file.
    return undefined;
  }
  const reset = rewindOnReplacement && prefixChanged;
  const offset = reset ? 0 : cursor.offset;
  const pending =
    !replaced && position(cursor) <= stat.size ? cursor.pending : undefined;
  return { start: { file, offset, pending }, reset };
}

async function rereadDeferredPrefix(
  handle: FileHandle,
  cursor: ArtifactEventCursor,
  chunk: Buffer,
): Promise<readonly Buffer[]> {
  const pending = cursor.pending;
  if (!pending || pending.parts) return [];
  const prefixLength = pending.scannedTo - cursor.offset;
  const newline = chunk.indexOf(0x0a);
  if (newline < 0 || prefixLength + newline > MAX_EVENT_RECORD_BYTES) return [];
  // Decode a split record only once its newline arrives. Polls cache no raw
  // partial bytes, and an over-cap record never needs this positional reread.
  const prefix = Buffer.alloc(prefixLength);
  for (let offset = 0; offset < prefix.length;) {
    const { bytesRead } = await handle.read(
      prefix,
      offset,
      prefix.length - offset,
      cursor.offset + offset,
    );
    if (bytesRead === 0) throw new Error("Premature EOF in event record");
    offset += bytesRead;
  }
  return [prefix];
}

async function readChunk(
  handle: FileHandle,
  cursor: ArtifactEventCursor,
  end: number,
  bufferPartialLines: boolean,
): Promise<DecodedChunk> {
  const length = Math.min(MAX_EVENT_BATCH_BYTES, end - position(cursor));
  if (length <= 0) return { cursor, records: [], issues: [], readBytes: 0 };
  const buffer = Buffer.alloc(length);
  try {
    const { bytesRead } = await handle.read(
      buffer,
      0,
      length,
      position(cursor),
    );
    if (bytesRead > 0) {
      const chunk = buffer.subarray(0, bytesRead);
      const prefix = await rereadDeferredPrefix(handle, cursor, chunk);
      return decodeChunk(chunk, cursor, bufferPartialLines, prefix);
    }
  } catch {
    // The descriptor may have transferred bytes before a later read failed.
  }
  // Charge the whole reservation on failed I/O so failures cannot evade the
  // tick's aggregate budget.
  return unreadableChunk(cursor, length + MAX_EVENT_RECORD_BYTES);
}

function unreadableChunk(
  cursor: ArtifactEventCursor,
  readBytes = 0,
): DecodedChunk {
  return {
    cursor,
    records: [],
    issues: [{ kind: "artifact_unreadable" }],
    readBytes,
  };
}

async function openEventLog(
  artifact: SubagentArtifact,
): Promise<FileHandle | null> {
  try {
    return await open(artifact.statusFile, ARTIFACT_READ_FLAGS);
  } catch (error) {
    // A missing log is expected before a child starts.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function regularFileStat(handle: FileHandle): Promise<Stats | null> {
  try {
    const stat = await handle.stat();
    return stat.isFile() && Number.isSafeInteger(stat.size) && stat.size >= 0
      ? stat
      : null;
  } catch {
    return null;
  }
}

/**
 * Walk a single descriptor's visible prefix. A visitor can stop after one
 * bounded batch. Uncommitted fragments stay in memory, never in durable state.
 */
export async function scanArtifactEventLog(
  artifact: SubagentArtifact,
  initial: ArtifactEventCursor,
  visit: (batch: EventBatch) => boolean | void,
  options: {
    bufferPartialLines?: boolean;
    rewindOnReplacement?: boolean;
    continueReading?: () => boolean;
  } = {},
): Promise<ArtifactEventCursor> {
  let handle: FileHandle | null;
  try {
    handle = await openEventLog(artifact);
  } catch {
    visit({ ...unreadableChunk(initial), moreAvailable: false, reset: false });
    return initial;
  }
  if (!handle) return initial;
  try {
    const stat = await regularFileStat(handle);
    if (!stat) {
      visit({
        ...unreadableChunk(initial),
        moreAvailable: false,
        reset: false,
      });
      return initial;
    }
    const log = logStart(initial, stat, options.rewindOnReplacement === true);
    if (!log) {
      visit({
        ...unreadableChunk(initial),
        moreAvailable: false,
        reset: false,
      });
      return initial;
    }
    const { start, reset } = log;
    let cursor = start;
    let first = true;
    while (options.continueReading?.() !== false) {
      const batch = await readChunk(
        handle,
        cursor,
        stat.size,
        options.bufferPartialLines !== false,
      );
      const next = batch.cursor;
      const moreAvailable =
        position(next) > position(cursor) && position(next) < stat.size;
      const stopped =
        visit({ ...batch, moreAvailable, reset: first && reset }) === false;
      if (stopped || !moreAvailable) {
        return next;
      }
      cursor = next;
      first = false;
    }
    return cursor;
  } finally {
    try {
      await handle.close();
    } catch {
      // No authority or output depends on a successful close of a read fd.
    }
  }
}

/** Scan 256 KiB; materialize at most one bounded split record at its newline. */
export async function readArtifactEventBatch(
  artifact: SubagentArtifact,
  cursor: ArtifactEventCursor,
): Promise<EventBatch> {
  let result: EventBatch = {
    cursor,
    records: [],
    issues: [],
    readBytes: 0,
    moreAvailable: false,
    reset: false,
  };
  await scanArtifactEventLog(
    artifact,
    cursor,
    (batch) => {
      result = batch;
      return false;
    },
    { bufferPartialLines: false },
  );
  return result;
}

/** Read the last valid physical event without retaining the event history. */
export async function readLatestArtifactEvent(
  artifact: SubagentArtifact,
  continueReading?: () => boolean,
): Promise<EventRecord["event"] | null> {
  let last: EventRecord["event"] | null = null;
  await scanArtifactEventLog(
    artifact,
    { offset: 0 },
    (batch) => {
      if (batch.issues.some(({ kind }) => kind === "artifact_unreadable")) {
        last = null;
        return false;
      }
      last = batch.records.at(-1)?.event ?? last;
    },
    { continueReading },
  );
  return last;
}
