import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_PERSISTED_STATE_COUNT,
  MAX_PERSISTED_STATE_FILE_BYTES,
  appendCompletionEvent,
  appendEvent,
  appendInteractiveState,
  artifactPath,
  cleanupOldArtifacts,
  ensureArtifactDir,
  eventLogEndOffset,
  getPersistedTelemetrySession,
  hasPersistedTelemetryField,
  isArtifactOutputSettled,
  isCompletionEvent,
  isTurnTerminal,
  lastEvent,
  listArtifacts,
  MAX_EVENT_ISSUES,
  MAX_EVENT_RECORD_BYTES,
  loadInteractiveStates,
  MAX_EVENT_TEXT_LENGTH,
  MAX_EVENT_BATCH_BYTES,
  MAX_OUTPUT_SNAPSHOT_BYTES,
  MAX_MUX_TERMINAL_ID_BYTES,
  MAX_TOOL_NAME_LENGTH,
  MAX_TURN_ID_LENGTH,
  readEvents,
  readEventBatch,
  readEventRecords,
  readOutput,
  removeInteractiveStatesForParent,
  removeInteractiveState,
  saveInteractiveStates,
  stateFilePath,
  writeOutput,
  withInteractiveStateLock,
  updateInteractiveStates,
  updateInteractiveState,
  updatePersistedTelemetrySession,
  type InteractiveSubagentPersistedStateV2,
  type SubagentEvent,
} from "../src/artifact";

function makeTmp(): string {
  return mkdtempSync(join(tmpdir(), "pi-subagentura-artifact-"));
}

describe("artifact", () => {
  let root: string;

  beforeEach(() => {
    root = makeTmp();
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  describe("artifactPath", () => {
    it("builds expected paths under the root", () => {
      const art = artifactPath(root, "abc123");
      expect(art.id).toBe("abc123");
      expect(art.dir).toBe(join(root, "abc123"));
      expect(art.statusFile).toBe(join(root, "abc123", "events.ndjson"));
      expect(art.outputFile).toBe(join(root, "abc123", "output.md"));
    });
  });

  describe("ensureArtifactDir", () => {
    it("creates the directory with 0o700 perms", () => {
      const art = artifactPath(root, "x");
      ensureArtifactDir(art);
      expect(existsSync(art.dir)).toBe(true);
      expect(statSync(art.dir).mode & 0o777).toBe(0o700);
    });

    it("is idempotent", () => {
      const art = artifactPath(root, "x");
      ensureArtifactDir(art);
      expect(() => ensureArtifactDir(art)).not.toThrow();
    });
  });

  describe("appendEvent", () => {
    it("creates dir and writes one NDJSON line", () => {
      const art = artifactPath(root, "a");
      const ev: SubagentEvent = {
        version: 2,
        eventId: "event-a",
        turnId: "turn-a",
        ts: 1000,
        type: "turn_started",
        status: "running",
      };
      appendEvent(art, ev);
      expect(existsSync(art.statusFile)).toBe(true);
      const content = readFileSync(art.statusFile, "utf8");
      expect(content).toBe(JSON.stringify(ev) + "\n");
    });

    it("appends multiple events in order", () => {
      const art = artifactPath(root, "a");
      appendEvent(art, {
        version: 2,
        eventId: "e1",
        turnId: "t1",
        ts: 1,
        type: "turn_started",
        status: "running",
      });
      appendEvent(art, {
        version: 2,
        eventId: "e2",
        turnId: "t1",
        ts: 3,
        type: "completion",
        status: "done",
        outcome: "done",
        source: "explicit",
      });
      const content = readFileSync(art.statusFile, "utf8");
      const lines = content.trim().split("\n");
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0]).type).toBe("turn_started");
      expect(JSON.parse(lines[1]).outcome).toBe("done");
    });

    it("creates the status file with 0o600 perms", () => {
      const art = artifactPath(root, "a");
      appendEvent(art, {
        version: 2,
        eventId: "e1",
        turnId: "t1",
        ts: 1,
        type: "turn_started",
        status: "running",
      });
      expect(statSync(art.statusFile).mode & 0o777).toBe(0o600);
    });
  });

  describe("writeOutput", () => {
    it("writes content atomically (no .tmp left behind)", () => {
      const art = artifactPath(root, "a");
      writeOutput(art, "hello world");
      expect(existsSync(art.outputFile)).toBe(true);
      expect(existsSync(art.outputFile + ".tmp")).toBe(false);
      expect(readFileSync(art.outputFile, "utf8")).toBe("hello world");
    });

    it("overwrites previous content", () => {
      const art = artifactPath(root, "a");
      writeOutput(art, "first");
      writeOutput(art, "second");
      expect(readFileSync(art.outputFile, "utf8")).toBe("second");
    });

    it("creates the output file with 0o600 perms", () => {
      const art = artifactPath(root, "a");
      writeOutput(art, "secret");
      expect(statSync(art.outputFile).mode & 0o777).toBe(0o600);
    });
  });

  describe("readEvents", () => {
    it("returns empty array when no status file", () => {
      const art = artifactPath(root, "missing");
      expect(readEvents(art)).toEqual([]);
    });

    it("parses all events in order", () => {
      const art = artifactPath(root, "a");
      appendEvent(art, {
        version: 2,
        eventId: "e1",
        turnId: "t1",
        ts: 100,
        type: "turn_started",
        status: "running",
      });
      appendEvent(art, {
        version: 2,
        eventId: "e2",
        turnId: "t1",
        ts: 200,
        type: "completion",
        status: "error",
        outcome: "error",
        source: "explicit",
        message: "m",
      });
      const events = readEvents(art);
      expect(events).toHaveLength(2);
      expect(events[0].ts).toBe(100);
      expect(events[1].message).toBe("m");
    });

    it("filters by `since` (inclusive)", () => {
      const art = artifactPath(root, "a");
      appendEvent(art, {
        version: 2,
        eventId: "e1",
        turnId: "t1",
        ts: 100,
        type: "turn_started",
        status: "running",
      });
      appendEvent(art, {
        version: 2,
        eventId: "e2",
        turnId: "t1",
        ts: 300,
        type: "completion",
        status: "done",
        outcome: "done",
        source: "explicit",
      });
      const events = readEvents(art, 200);
      expect(events.map((e) => e.ts)).toEqual([300]);
    });

    it("silently skips malformed lines", () => {
      const art = artifactPath(root, "a");
      ensureArtifactDir(art);
      appendFileSync(
        art.statusFile,
        '{"version":2,"eventId":"e1","turnId":"t1","ts":1,"type":"turn_started","status":"running"}\n',
      );
      appendFileSync(art.statusFile, "this is not json\n");
      appendFileSync(
        art.statusFile,
        '{"version":2,"eventId":"e2","turnId":"t1","ts":2,"type":"completion","status":"done","outcome":"done","source":"explicit"}\n',
      );
      const events = readEvents(art);
      expect(events).toHaveLength(2);
    });
    it("returns a bounded structured issue for malformed records while advancing the byte cursor", () => {
      const art = artifactPath(root, "malformed-diagnostic");
      ensureArtifactDir(art);
      const secret = "malformed secret bearer token";
      const valid =
        JSON.stringify({
          version: 2,
          eventId: "e1",
          turnId: "t1",
          ts: 1,
          type: "turn_started",
          status: "running",
        }) + "\n";
      const malformed = `${secret}\n`;
      const done =
        JSON.stringify({
          version: 2,
          eventId: "e2",
          turnId: "t1",
          ts: 2,
          type: "completion",
          status: "done",
          outcome: "done",
          source: "explicit",
        }) + "\n";
      writeFileSync(art.statusFile, valid + malformed + done);

      const batch = readEventBatch(art, 0);

      expect(batch.records).toHaveLength(2);
      expect(batch.endOffset).toBe(statSync(art.statusFile).size);
      expect(batch.issues).toHaveLength(1);
      expect(batch.issues[0]).toMatchObject({
        startOffset: Buffer.byteLength(valid),
        endOffset: Buffer.byteLength(valid + malformed),
      });
      expect(batch.issues[0].kind).toMatch(/malformed/);
      expect(JSON.stringify(batch.issues)).not.toContain(secret);
      expect(readEventBatch(art, batch.endOffset).issues).toEqual([]);
    });

    it("keeps a missing status file as a normal empty read", () => {
      const art = artifactPath(root, "missing-status-diagnostic");

      expect(readEventBatch(art, 0)).toEqual({
        records: [],
        issues: [],
        endOffset: 0,
      });
    });
    it("reports an unreadable status file without fabricating offsets", () => {
      const art = artifactPath(root, "unreadable-status-diagnostic");
      ensureArtifactDir(art);
      mkdirSync(art.statusFile);

      const batch = readEventBatch(art, 0);

      expect(batch.records).toEqual([]);
      expect(batch.issues).toEqual([{ kind: "artifact_unreadable" }]);
      expect(batch.endOffset).toBe(0);
    });
    it("caps malformed issue accumulation without pinning the cursor", () => {
      const art = artifactPath(root, "malformed-issue-cap");
      ensureArtifactDir(art);
      const malformedLines = Array.from(
        { length: MAX_EVENT_ISSUES + 10 },
        () => "not-json\n",
      ).join("");
      writeFileSync(art.statusFile, malformedLines);

      const batch = readEventBatch(art, 0);

      expect(batch.records).toEqual([]);
      expect(batch.issues).toHaveLength(MAX_EVENT_ISSUES);
      expect(batch.endOffset).toBe(statSync(art.statusFile).size);
    });

    it("normalizes malformed object fields and bounds adversarial text", () => {
      const art = artifactPath(root, "bounded");
      ensureArtifactDir(art);
      appendFileSync(
        art.statusFile,
        [
          JSON.stringify({
            version: 2,
            eventId: "valid-event",
            turnId: "valid-turn",
            ts: 1,
            type: "completion",
            status: { bad: true },
            outcome: "error",
            source: "agent_settled",
            message: { bad: true },
            errorMessage: ["bad"],
            summary: "s".repeat(10_000),
          }),
          JSON.stringify({
            version: 2,
            eventId: "tool-event",
            turnId: "turn",
            ts: 2,
            type: "tool_activity",
            phase: "start",
            tool: "t".repeat(10_000),
            summary: "s".repeat(10_000),
          }),
          JSON.stringify({
            version: 2,
            eventId: "bad",
            turnId: "turn",
            ts: 3,
            type: "completion",
            outcome: { bad: true },
            source: "explicit",
          }),
        ].join("\n") + "\n",
      );

      const records = readEventRecords(art);
      expect(records).toHaveLength(2);
      const completion = records[0].event as any;
      expect(completion.eventId).toBe("valid-event");
      expect(completion.turnId).toBe("valid-turn");
      expect(completion.message).toBeUndefined();
      expect(completion.errorMessage).toBeUndefined();
      expect(completion.summary).toHaveLength(MAX_EVENT_TEXT_LENGTH);
      const activity = records[1].event as any;
      expect(activity.tool).toHaveLength(MAX_TOOL_NAME_LENGTH);
      expect(activity.summary).toHaveLength(MAX_EVENT_TEXT_LENGTH);
    });
  });

  it("skips pre-v2 events while preserving valid protocol-v2 events", () => {
    const art = artifactPath(root, "process-exit-diagnostics");
    ensureArtifactDir(art);
    appendFileSync(
      art.statusFile,
      [
        JSON.stringify({ ts: 1, type: "done", status: "done", exitCode: 0 }),
        JSON.stringify({
          version: 2,
          eventId: "valid-process-exit",
          turnId: "valid-turn",
          ts: 2,
          type: "process_exited",
          status: "done",
          exitCode: 0,
        }),
        JSON.stringify({
          version: 2,
          eventId: "invalid-process-exit",
          turnId: "invalid-turn",
          ts: 3,
          type: "process_exited",
          status: "error",
          exitCode: 17,
          terminationReason: "not-closed",
          signal: "SIGMADEUP",
          lastTool: "npm test --secret",
        }),
      ].join("\n") + "\n",
    );

    const events = readEvents(art);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      type: "process_exited",
      eventId: "valid-process-exit",
      exitCode: 0,
    });
    expect(events[1]).toMatchObject({
      type: "process_exited",
      exitCode: 17,
    });
    expect(events[1]).not.toHaveProperty("terminationReason");
    expect(events[1]).not.toHaveProperty("signal");
    expect(events[1]).not.toHaveProperty("lastTool");
  });

  it("reads long logs in bounded physical batches", () => {
    const art = artifactPath(root, "long-log");
    ensureArtifactDir(art);
    const line =
      JSON.stringify({
        version: 2,
        eventId: "tool-event",
        turnId: "tool-turn",
        ts: 1,
        type: "tool_activity",
        status: "running",
        phase: "start",
      }) + "\n";
    const count = Math.ceil((MAX_EVENT_BATCH_BYTES * 3) / line.length);
    appendFileSync(art.statusFile, line.repeat(count));
    const eof = eventLogEndOffset(art);
    let cursor = 0;
    let records = 0;
    let batches = 0;
    while (cursor < eof) {
      const batch = readEventBatch(art, cursor);
      expect(batch.endOffset - cursor).toBeLessThanOrEqual(
        MAX_EVENT_BATCH_BYTES,
      );
      expect(batch.endOffset).toBeGreaterThan(cursor);
      cursor = batch.endOffset;
      records += batch.records.length;
      batches++;
    }
    expect(batches).toBeGreaterThan(1);
    expect(records).toBe(count);
  });

  it("does not skip a valid event larger than the physical batch size", () => {
    const art = artifactPath(root, "oversized-event");
    ensureArtifactDir(art);
    const event = {
      version: 2,
      eventId: "oversized-completion",
      turnId: "oversized-turn",
      ts: 1,
      type: "completion",
      outcome: "error",
      source: "agent_settled",
      errorMessage: "x".repeat(MAX_EVENT_BATCH_BYTES + 1024),
    };
    writeFileSync(art.statusFile, JSON.stringify(event) + "\n");

    const events = readEvents(art);

    expect(events).toHaveLength(1);
    expect((events[0] as any).eventId).toBe("oversized-completion");
  });

  it("bounds first-party completion text so the record remains readable", () => {
    const art = artifactPath(root, "bounded-completion");
    const event = appendCompletionEvent(art, {
      turnId: "bounded-turn",
      outcome: "error",
      source: "agent_settled",
      message: "m".repeat(MAX_EVENT_TEXT_LENGTH + 10),
      errorMessage: "e".repeat(MAX_EVENT_TEXT_LENGTH + 10),
    });

    expect(event?.message).toBe("m".repeat(MAX_EVENT_TEXT_LENGTH));
    expect(event?.errorMessage).toBe("e".repeat(MAX_EVENT_TEXT_LENGTH));
    expect(readEvents(art)).toContainEqual(event);
  });

  it("round-trips only valid parent cancellation metadata", () => {
    const art = artifactPath(root, "parent-cancellation-origin");
    const event = appendCompletionEvent(art, {
      turnId: "cancel-turn",
      outcome: "cancelled",
      source: "parent",
      cancellationOrigin: "session_start",
      cancellationLifecycleReason: "startup",
    });

    expect(event).toMatchObject({
      cancellationOrigin: "session_start",
      cancellationLifecycleReason: "startup",
    });
    expect(readEvents(art)).toContainEqual(event);

    appendFileSync(
      art.statusFile,
      JSON.stringify({
        version: 2,
        eventId: "invalid-cancel-origin",
        turnId: "invalid-cancel-turn",
        ts: 2,
        type: "completion",
        outcome: "cancelled",
        source: "parent",
        cancellationOrigin: "unbounded-user-value",
        cancellationLifecycleReason: "startup",
      }) + "\n",
    );
    expect(readEvents(art).at(-1)).toMatchObject({
      eventId: "invalid-cancel-origin",
      cancellationOrigin: undefined,
      cancellationLifecycleReason: undefined,
    });
  });

  it("omits cancellation metadata from non-parent completions", () => {
    const art = artifactPath(root, "non-parent-cancellation-origin");
    const event = appendCompletionEvent(art, {
      turnId: "done-turn",
      outcome: "done",
      source: "explicit",
      cancellationOrigin: "session_start",
      cancellationLifecycleReason: "startup",
    });

    expect(event).not.toHaveProperty("cancellationOrigin");
    expect(event).not.toHaveProperty("cancellationLifecycleReason");

    const supervisorEvent = appendCompletionEvent(art, {
      turnId: "supervisor-cancel-turn",
      outcome: "cancelled",
      source: "parent",
      cancellationOrigin: "supervisor",
      cancellationLifecycleReason: "startup",
    });
    expect(supervisorEvent).toMatchObject({
      cancellationOrigin: "supervisor",
    });
    expect(supervisorEvent).not.toHaveProperty("cancellationLifecycleReason");
  });

  it("preserves valid agent stop reasons only for child settlement errors", () => {
    const art = artifactPath(root, "agent-stop-reason");
    const aborted = appendCompletionEvent(art, {
      turnId: "aborted-turn",
      outcome: "error",
      source: "agent_settled",
      agentStopReason: "aborted",
    });
    const providerError = appendCompletionEvent(art, {
      turnId: "provider-error-turn",
      outcome: "error",
      source: "agent_settled",
      agentStopReason: "error",
    });
    const successful = appendCompletionEvent(art, {
      turnId: "successful-turn",
      outcome: "done",
      source: "agent_settled",
      agentStopReason: "aborted",
    });
    const parent = appendCompletionEvent(art, {
      turnId: "parent-turn",
      outcome: "cancelled",
      source: "parent",
      agentStopReason: "aborted",
    });

    expect(aborted).toMatchObject({ agentStopReason: "aborted" });
    expect(providerError).toMatchObject({ agentStopReason: "error" });
    expect(successful).not.toHaveProperty("agentStopReason");
    expect(parent).not.toHaveProperty("agentStopReason");

    appendFileSync(
      art.statusFile,
      JSON.stringify({
        version: 2,
        eventId: "malformed-stop-reason",
        turnId: "malformed-stop-turn",
        ts: 3,
        type: "completion",
        outcome: "error",
        source: "agent_settled",
        agentStopReason: "aborted-by-user",
      }) + "\n",
    );
    expect(readEvents(art).at(-1)).not.toHaveProperty("agentStopReason");
  });

  it("reports one deterministic issue for an oversized physical record", () => {
    const art = artifactPath(root, "ultra-oversized-event");
    ensureArtifactDir(art);
    const event = {
      version: 2,
      eventId: "ultra-oversized-completion",
      turnId: "ultra-oversized-turn",
      ts: 1,
      type: "completion",
      outcome: "done",
      source: "agent_settled",
      errorMessage: "x".repeat(MAX_EVENT_RECORD_BYTES + 1024),
    };
    writeFileSync(art.statusFile, JSON.stringify(event) + "\n");

    const first = readEventBatch(art, 0);

    const expectedEnd = statSync(art.statusFile).size;
    expect(first.records).toEqual([]);
    expect(first.issues).toEqual([
      {
        kind: "record_too_large",
        startOffset: 0,
        endOffset: expectedEnd,
        maxBytes: MAX_EVENT_RECORD_BYTES,
      },
    ]);
    expect(first.endOffset).toBe(expectedEnd);
    expect(readEventBatch(art, first.endOffset)).toEqual({
      records: [],
      issues: [],
      endOffset: expectedEnd,
    });
  });
  it("holds an oversized unterminated record until its physical newline", () => {
    const art = artifactPath(root, "oversized-partial");
    ensureArtifactDir(art);
    writeFileSync(
      art.statusFile,
      Buffer.alloc(MAX_EVENT_RECORD_BYTES + 1, 120),
    );

    const partial = readEventBatch(art, 0);
    const partialEnd = statSync(art.statusFile).size;
    expect(partial.records).toEqual([]);
    expect(partial.issues).toEqual([
      {
        kind: "record_too_large",
        startOffset: 0,
        endOffset: partialEnd,
        maxBytes: MAX_EVENT_RECORD_BYTES,
      },
    ]);
    expect(partial.endOffset).toBe(0);

    const forgedSuffix =
      JSON.stringify({ ts: 1, type: "done", status: "done" }) + "\n";
    appendFileSync(art.statusFile, forgedSuffix);
    const committed = readEventBatch(art, partial.endOffset);
    const committedEnd = statSync(art.statusFile).size;
    expect(committed.records).toEqual([]);
    expect(committed.issues).toEqual([
      {
        kind: "record_too_large",
        startOffset: 0,
        endOffset: committedEnd,
        maxBytes: MAX_EVENT_RECORD_BYTES,
      },
    ]);
    expect(committed.endOffset).toBe(committedEnd);

    appendEvent(art, {
      version: 2,
      eventId: "e-recovery",
      turnId: "t-recovery",
      ts: 2,
      type: "turn_started",
      status: "running",
    });
    const recovered = readEventBatch(art, committed.endOffset);
    expect(recovered.records.map(({ event }) => event.type)).toEqual([
      "turn_started",
    ]);
  });

  describe("readOutput", () => {
    it("returns null when output.md doesn't exist", () => {
      const art = artifactPath(root, "a");
      expect(readOutput(art)).toBeNull();
    });

    it("returns content when present", () => {
      const art = artifactPath(root, "a");
      writeOutput(art, "the result");
      expect(readOutput(art)).toBe("the result");
    });
  });

  describe("listArtifacts", () => {
    it("returns empty when root is missing", () => {
      expect(listArtifacts(join(root, "nope"))).toEqual([]);
    });

    it("returns empty when root is empty", () => {
      expect(listArtifacts(root)).toEqual([]);
    });

    it("lists subdirs as artifacts, ignores loose files", () => {
      mkdirSync(join(root, "id1"));
      mkdirSync(join(root, "id2"));
      writeFileSync(join(root, "stray.txt"), "ignore me");
      const arts = listArtifacts(root);
      expect(arts.map((a) => a.id).sort()).toEqual(["id1", "id2"]);
    });

    it("each entry has the expected paths", () => {
      mkdirSync(join(root, "id1"));
      const arts = listArtifacts(root);
      expect(arts[0].statusFile).toBe(join(root, "id1", "events.ndjson"));
      expect(arts[0].outputFile).toBe(join(root, "id1", "output.md"));
    });
  });

  describe("lastEvent", () => {
    it("returns null when no events", () => {
      expect(lastEvent(artifactPath(root, "a"))).toBeNull();
    });

    it("returns the most recent event", () => {
      const art = artifactPath(root, "a");
      appendEvent(art, {
        version: 2,
        eventId: "e-start",
        turnId: "t",
        ts: 1,
        type: "turn_started",
        status: "running",
      });
      appendEvent(art, {
        version: 2,
        eventId: "e-done",
        turnId: "t",
        ts: 9,
        type: "completion",
        status: "done",
        outcome: "done",
        source: "explicit",
      });
      expect(lastEvent(art)?.ts).toBe(9);
      expect(lastEvent(art)?.type).toBe("completion");
    });
  });

  describe("cleanupOldArtifacts", () => {
    let root: string;

    beforeEach(() => {
      root = makeTmp();
    });

    afterEach(() => {
      rmSync(root, { recursive: true, force: true });
    });

    function makeArtifact(id: string, mtimeAgoMs: number): string {
      const dir = artifactPath(root, id);
      ensureArtifactDir(dir);
      // Set mtime to a specific time
      const mtime = new Date(Date.now() - mtimeAgoMs);
      statSync(dir.dir); // ensure it exists
      // Write events.ndjson to set up the artifact
      writeOutput(dir, "result");
      return dir.dir;
    }

    function setDirMtime(dir: string, mtimeAgoMs: number): void {
      const time = new Date(Date.now() - mtimeAgoMs);
      utimesSync(dir, time, time);
    }

    it("returns zero when rootDir is empty", () => {
      const result = cleanupOldArtifacts(root, 60_000, { now: Date.now() });
      expect(result.removed).toBe(0);
      expect(result.skipped).toBe(0);
      expect(result.errors).toEqual([]);
    });

    it("returns zero when rootDir does not exist", () => {
      const result = cleanupOldArtifacts(join(root, "missing"), 60_000, {
        now: Date.now(),
      });
      expect(result.removed).toBe(0);
      expect(result.errors).toEqual([]);
    });

    it("rejects empty rootDir with an error", () => {
      const result = cleanupOldArtifacts("", 60_000);
      expect(result.removed).toBe(0);
      expect(result.errors.length).toBeGreaterThan(0);
      expect(result.errors[0]).toMatch(/empty/);
    });

    it("rejects filesystem root (/) as rootDir", () => {
      const result = cleanupOldArtifacts("/", 60_000);
      expect(result.removed).toBe(0);
      expect(result.errors.length).toBeGreaterThan(0);
      // fs root is blocked
      expect(result.errors[0]).toMatch(/filesystem root/);
    });

    it("deletes old artifact dirs past TTL", () => {
      const old1dir = makeArtifact("old1", 200_000);
      const old2dir = makeArtifact("old2", 200_000);

      // Use a far-future `now` so that freshly-created dirs appear old (mtime < cutoff).
      const futureNow = Date.now() + 1_000_000;
      const result = cleanupOldArtifacts(root, 100_000, { now: futureNow });

      expect(result.removed).toBe(2);
      expect(result.skipped).toBe(0);
      expect(result.errors).toEqual([]);
      // old dirs are deleted
      expect(existsSync(old1dir)).toBe(false);
      expect(existsSync(old2dir)).toBe(false);
    });

    it("preserves artifact dirs with activeIds", () => {
      makeArtifact("active1", 200_000);
      makeArtifact("inactive1", 200_000);

      // Far-future now so both appear old; activeIds protects 'active1'.
      const futureNow = Date.now() + 1_000_000;
      const result = cleanupOldArtifacts(root, 60_000, {
        activeIds: new Set(["active1"]),
        now: futureNow,
      });

      expect(result.removed).toBe(1);
      expect(result.skipped).toBe(1); // active1 skipped
      expect(existsSync(artifactPath(root, "active1").dir)).toBe(true);
      expect(existsSync(artifactPath(root, "inactive1").dir)).toBe(false);
    });

    it("dry run does not delete any directories", () => {
      makeArtifact("old1", 200_000);
      makeArtifact("old2", 200_000);

      const futureNow = Date.now() + 1_000_000;
      const result = cleanupOldArtifacts(root, 60_000, {
        dryRun: true,
        now: futureNow,
      });

      expect(result.removed).toBe(2);
      expect(result.dryRun).toBe(true);
      // Directories still exist
      expect(existsSync(artifactPath(root, "old1").dir)).toBe(true);
      expect(existsSync(artifactPath(root, "old2").dir)).toBe(true);
    });

    it("preserves artifacts with recent event timestamps even when dir mtime is old", () => {
      const old = makeArtifact("old-but-recent-event", 200_000);
      const art = artifactPath(root, "old-but-recent-event");
      // Append a recent event (within TTL)
      appendEvent(art, {
        version: 2,
        eventId: "recent",
        turnId: "recent",
        ts: Date.now(),
        type: "turn_started",
        status: "running",
      });

      const result = cleanupOldArtifacts(root, 100_000, {
        now: Date.now() + 50_000, // make mtime and dir old
      });

      // The recent event (ts = Date.now()) is < now+50k, so cutoff = now+50k-100k
      // Wait — this is confusing. Let me be explicit:
      // If now = Date.now() + 50000 and ttl = 100000, cutoff = now - 100000 = Date.now() - 50000
      // The event ts = Date.now() which is >= cutoff, so it's recent
      expect(result.skipped).toBe(1);
      expect(result.removed).toBe(0);
    });

    it("prevents path traversal via realpath check", () => {
      // Create a dir inside root with a symlink pointing outside
      const outsideDir = join(root, "../outside");
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(join(outsideDir, "secret.txt"), "leaked");

      const symlinkDir = join(root, "evil-link");
      symlinkSync(outsideDir, symlinkDir);

      const result = cleanupOldArtifacts(root, 60_000, {
        now: Date.now(),
      });

      // Symlink should be detected as path traversal
      expect(result.errors.length).toBeGreaterThan(0);
      expect(result.errors[0]).toMatch(/path traversal/);
      expect(result.removed).toBe(0);
      // Outside dir must not be deleted
      expect(existsSync(outsideDir)).toBe(true);
      expect(existsSync(join(outsideDir, "secret.txt"))).toBe(true);
    });

    it("skips loose files in the artifact root", () => {
      writeFileSync(join(root, "stray.txt"), "not a dir");
      makeArtifact("old1", 200_000);

      const futureNow = Date.now() + 1_000_000;
      const result = cleanupOldArtifacts(root, 100_000, {
        now: futureNow,
      });

      expect(result.removed).toBe(1);
      expect(result.errors).toEqual([]);
      // Stray file should still exist
      expect(existsSync(join(root, "stray.txt"))).toBe(true);
    });

    it("dryRun flag is reflected in the result", () => {
      const live = cleanupOldArtifacts(root, 60_000, { dryRun: true });
      expect(live.dryRun).toBe(true);

      const real = cleanupOldArtifacts(root, 60_000, { dryRun: false });
      expect(real.dryRun).toBe(false);

      const defaultResult = cleanupOldArtifacts(root, 60_000);
      expect(defaultResult.dryRun).toBe(false);
    });

    it("preserves nested cwdLabel/artifacts layout and active IDs", () => {
      const sessionRoot = join(root, "sessions", "subagentura");
      const activeArt = artifactPath(
        join(sessionRoot, "project-a-123", "artifacts"),
        "active1",
      );
      const staleArt = artifactPath(
        join(sessionRoot, "project-b-456", "artifacts"),
        "old1",
      );

      for (const art of [activeArt, staleArt]) {
        ensureArtifactDir(art);
        appendEvent(art, {
          version: 2,
          eventId: `e-${art.id}`,
          turnId: art.id,
          ts: Date.now(),
          type: "turn_started",
          status: "running",
        });
        writeOutput(art, "result");
      }

      const futureNow = Date.now() + 1_000_000;
      const result = cleanupOldArtifacts(sessionRoot, 100_000, {
        activeIds: new Set(["active1"]),
        now: futureNow,
      });

      expect(result.removed).toBe(1);
      expect(result.skipped).toBe(1);
      expect(result.errors).toEqual([]);
      expect(existsSync(join(sessionRoot, "project-a-123"))).toBe(true);
      expect(existsSync(join(sessionRoot, "project-a-123", "artifacts"))).toBe(
        true,
      );
      expect(existsSync(activeArt.dir)).toBe(true);
      expect(existsSync(join(sessionRoot, "project-b-456"))).toBe(true);
      expect(existsSync(join(sessionRoot, "project-b-456", "artifacts"))).toBe(
        true,
      );
      expect(existsSync(staleArt.dir)).toBe(false);
    });

    it("cleans root-level flat artifact dirs alongside nested cwdLabel artifacts", () => {
      const sessionRoot = join(root, "sessions", "subagentura");
      const nestedActive = artifactPath(
        join(sessionRoot, "project-a-123", "artifacts"),
        "active1",
      );
      const nestedOld = artifactPath(
        join(sessionRoot, "project-b-456", "artifacts"),
        "old1",
      );
      const flatOld = artifactPath(sessionRoot, "flat-old");

      const oldTs = Date.now() - 200_000;
      for (const art of [nestedActive, nestedOld, flatOld]) {
        ensureArtifactDir(art);
        appendEvent(art, {
          version: 2,
          eventId: `e-${art.id}`,
          turnId: art.id,
          ts: oldTs,
          type: "turn_started",
          status: "running",
        });
        writeOutput(art, "result");
        setDirMtime(art.dir, 200_000);
      }

      const result = cleanupOldArtifacts(sessionRoot, 100_000, {
        activeIds: new Set(["active1"]),
        now: Date.now(),
      });

      expect(result.removed).toBe(2);
      expect(result.skipped).toBe(1);
      expect(result.errors).toEqual([]);
      expect(existsSync(nestedActive.dir)).toBe(true);
      expect(existsSync(nestedOld.dir)).toBe(false);
      expect(existsSync(flatOld.dir)).toBe(false);
    });

    it("does not delete bare cwdLabel dirs without an artifacts child", () => {
      const sessionRoot = join(root, "sessions", "subagentura");
      const bareCwdLabel = join(sessionRoot, "project-a-123");
      mkdirSync(bareCwdLabel, { recursive: true });
      setDirMtime(bareCwdLabel, 200_000);

      const result = cleanupOldArtifacts(sessionRoot, 100_000, {
        now: Date.now(),
      });

      expect(result.removed).toBe(0);
      expect(result.skipped).toBe(0);
      expect(result.errors).toEqual([]);
      expect(existsSync(bareCwdLabel)).toBe(true);
    });
  });
});

describe("persisted interactive state helpers", () => {
  let root: string;

  beforeEach(() => {
    root = makeTmp();
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const SAMPLE: InteractiveSubagentPersistedStateV2 = {
    id: "abc12345",

    paneId: "%42",

    windowName: "demo",

    mux: "tmux",

    artifactDir: "/tmp/artifacts/abc12345",

    sessionFile: "/tmp/session.jsonl",

    eventByteCursor: 0,
    pendingDeliveries: [],
    deliveryReceipts: [],
  };

  it("does not steal a stale-looking lock owned by a live process", () => {
    const piDir = join(root, ".pi");
    const lock = join(piDir, "subagentura-state.lock");
    mkdirSync(piDir, { recursive: true, mode: 0o700 });
    const metadata = JSON.stringify({ pid: process.pid, token: "live-owner" });
    writeFileSync(lock, metadata, { mode: 0o600 });
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    expect(() => withInteractiveStateLock(root, () => undefined)).toThrow(
      /timed out acquiring interactive state lock/,
    );
    expect(readFileSync(lock, "utf8")).toBe(metadata);
  });

  it("does not unlink a replacement lock during owner cleanup", () => {
    const piDir = join(root, ".pi");
    const lock = join(piDir, "subagentura-state.lock");
    const replacement = JSON.stringify({
      pid: process.pid,
      token: "replacement",
    });
    withInteractiveStateLock(root, () => {
      rmSync(lock);
      writeFileSync(lock, replacement, { mode: 0o600 });
    });
    expect(readFileSync(lock, "utf8")).toBe(replacement);
  });

  it("recovers abandoned recovery claims", () => {
    const piDir = join(root, ".pi");
    const lock = join(piDir, "subagentura-state.lock");
    const recoveryLock = `${lock}.recovery`;
    mkdirSync(piDir, { recursive: true, mode: 0o700 });
    const deadOwner = JSON.stringify({ pid: 999_999_999, token: "dead" });
    const existingRecovery = JSON.stringify({
      pid: 999_999_999,
      token: "recovery-owner",
    });
    writeFileSync(lock, deadOwner, { mode: 0o600 });
    writeFileSync(recoveryLock, existingRecovery, { mode: 0o600 });
    expect(withInteractiveStateLock(root, () => "acquired")).toBe("acquired");
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(recoveryLock)).toBe(false);
  });

  it("stateFilePath returns <cwd>/.pi/subagentura-state.json", () => {
    expect(stateFilePath(root)).toBe(
      join(root, ".pi", "subagentura-state.json"),
    );
  });

  it("saveInteractiveStates + loadInteractiveStates round-trips a state file", () => {
    saveInteractiveStates(root, {
      schemaVersion: 2,
      parent: "pi",
      states: { abc12345: SAMPLE },
    });

    const loaded = loadInteractiveStates(root);

    expect(loaded).toEqual({
      schemaVersion: 2,
      parent: "pi",
      states: { abc12345: SAMPLE },
    });
  });
  it("round-trips only the closed traffic origin in persisted telemetry", () => {
    const correlationId = "11111111-1111-4111-8111-111111111111";
    updatePersistedTelemetrySession(root, "session-a", {
      correlationId,
      mode: "straight",
      trafficOrigin: "usage",
    });
    expect(loadInteractiveStates(root)?.telemetry).toEqual({
      correlationId,
      mode: "straight",
      trafficOrigin: "usage",
    });

    const persisted = JSON.parse(readFileSync(stateFilePath(root), "utf8")) as {
      telemetry: {
        correlationId: string;
        mode: string;
        trafficOrigin?: unknown;
      };
    };
    persisted.telemetry.trafficOrigin = "private / arbitrary";
    writeFileSync(stateFilePath(root), JSON.stringify(persisted), {
      mode: 0o600,
    });
    expect(loadInteractiveStates(root)?.telemetry).toEqual({
      correlationId,
      mode: "straight",
      trafficOrigin: "unknown",
    });

    delete persisted.telemetry.trafficOrigin;
    writeFileSync(stateFilePath(root), JSON.stringify(persisted), {
      mode: 0o600,
    });
    expect(loadInteractiveStates(root)?.telemetry).toEqual({
      correlationId,
      mode: "straight",
    });
  });

  it("round-trips the Herdr socket target used for rehydration", () => {
    const herdrState: InteractiveSubagentPersistedStateV2 = {
      ...SAMPLE,
      paneId: "w1:p2",
      mux: "herdr",
      muxSession: "/tmp/herdr-session.sock",
    };
    saveInteractiveStates(root, {
      schemaVersion: 2,
      parent: "pi",
      states: { abc12345: herdrState },
    });

    expect(loadInteractiveStates(root)?.states.abc12345).toEqual(herdrState);
  });

  it.each([
    "/tmp/tmux/default",
    "/tmp/tmux work/#socket",
    "/tmp/tmux work/socket ",
  ])("round-trips the exact pinned tmux socket %j", (muxServer) => {
    const state = { ...SAMPLE, muxServer };
    saveInteractiveStates(root, {
      schemaVersion: 2,
      parent: "pi",
      states: { abc12345: state },
    });
    expect(loadInteractiveStates(root)?.states.abc12345).toEqual(state);
  });

  it.each(["relative.sock", "/tmp/bad\npath", "/tmp/bad\0path"])(
    "rejects an unsafe persisted tmux socket %j without dropping routing authority",
    (muxServer) => {
      mkdirSync(join(root, ".pi"), { recursive: true, mode: 0o700 });
      writeFileSync(
        stateFilePath(root),
        JSON.stringify({
          schemaVersion: 2,
          parent: "pi",
          states: { abc12345: { ...SAMPLE, muxServer } },
        }),
        { mode: 0o600 },
      );
      expect(loadInteractiveStates(root)).toBeNull();
    },
  );

  it.each([
    [{ mux: "tmux" }, true, undefined],
    [
      { mux: "tmux", muxServer: "/tmp/pinned socket " },
      true,
      "/tmp/pinned socket ",
    ],
    [{ mux: "tmux", muxServer: 42 }, false, undefined],
    [{ mux: "tmux", muxServer: "" }, false, undefined],
    [
      { mux: "zellij", muxServer: "unix:///tmp/optional.sock" },
      true,
      "unix:///tmp/optional.sock",
    ],
    [{ mux: "herdr", muxServer: "bad\naddress" }, true, undefined],
    [{ mux: "zellij", muxServer: 42, muxSession: 42 }, true, undefined],
    [{ mux: "herdr", muxServer: "-unsafe" }, true, undefined],
    [{ mux: "unknown" }, false, undefined],
  ] as const)(
    "normalizes mux identity fields without changing stored bytes: %j",
    (patch, valid, server) => {
      const file = stateFilePath(root);
      mkdirSync(join(root, ".pi"), { recursive: true, mode: 0o700 });
      const contents = JSON.stringify({
        schemaVersion: 2,
        parent: "pi",
        states: { [SAMPLE.id]: { ...SAMPLE, ...patch } },
      });
      writeFileSync(file, contents, { mode: 0o600 });
      const loaded = loadInteractiveStates(root);
      expect(readFileSync(file, "utf8")).toBe(contents);
      if (!valid) {
        expect(loaded).toBeNull();
        return;
      }
      const state = loaded?.states[SAMPLE.id];
      expect(state?.mux).toBe(patch.mux);
      expect(state?.paneId).toBe(SAMPLE.paneId);
      if (server === undefined) expect(state).not.toHaveProperty("muxServer");
      else expect(state?.muxServer).toBe(server);
      if ("muxSession" in patch) expect(state).not.toHaveProperty("muxSession");
    },
  );

  it.each([
    { paneId: "%1" },
    { muxSession: "wrong-session" },
    { muxSession: 42 },
    { muxServer: undefined },
    { muxServer: "-unsafe" },
    { muxServer: "bad\naddress" },
  ])(
    "rejects incomplete Rex identities without rewriting state: %j",
    (patch) => {
      const file = stateFilePath(root);
      mkdirSync(join(root, ".pi"), { recursive: true, mode: 0o700 });
      const contents = JSON.stringify({
        schemaVersion: 2,
        parent: "pi",
        states: {
          [SAMPLE.id]: {
            ...SAMPLE,
            mux: "rex",
            paneId: "block:01234567-89ab-cdef-0123-456789abcdef",
            muxSession: "session:01234567-89ab-cdef-0123-456789abcdef",
            muxServer: "unix:///tmp/rex.sock",
            ...patch,
          },
        },
      });
      writeFileSync(file, contents, { mode: 0o600 });
      expect(loadInteractiveStates(root)).toBeNull();
      expect(readFileSync(file, "utf8")).toBe(contents);
    },
  );

  it("persists the Rex server identity and rejects incomplete Rex state", () => {
    const rexState: InteractiveSubagentPersistedStateV2 = {
      ...SAMPLE,
      paneId: "block:01234567-89ab-cdef-0123-456789abcdef",
      mux: "rex",
      muxSession: "session:01234567-89ab-cdef-0123-456789abcdef",
      muxServer: "unix:///tmp/rex.sock",
    };
    saveInteractiveStates(root, {
      schemaVersion: 2,
      parent: "pi",
      states: { [rexState.id]: rexState },
    });
    expect(loadInteractiveStates(root)?.states[rexState.id]).toEqual(rexState);

    const persisted = JSON.parse(readFileSync(stateFilePath(root), "utf8")) as {
      states: Record<string, Record<string, unknown>>;
    };
    delete persisted.states[rexState.id]!.muxServer;
    writeFileSync(stateFilePath(root), JSON.stringify(persisted), {
      mode: 0o600,
    });
    expect(loadInteractiveStates(root)).toBeNull();
  });
  it.each([
    ["wezterm", "7", undefined],
    ["herdr-core", "t7", undefined],
    [
      "cmux",
      "11111111-2222-4333-8444-555555555555",
      "01234567-89ab-cdef-0123-456789abcdef",
    ],
    ["kitty", "42", "0123456789abcdef"],
  ] as const)(
    "round-trips a %s pane only with its owning socket",
    (mux, paneId, muxSession) => {
      const state: InteractiveSubagentPersistedStateV2 = {
        ...SAMPLE,
        mux,
        paneId,
        ...(muxSession ? { muxSession } : {}),
        muxServer:
          mux === "kitty" ? "unix:/tmp/kitty.sock" : `/tmp/${mux}.sock`,
      };
      saveInteractiveStates(root, {
        schemaVersion: 2,
        parent: "pi",
        states: { [state.id]: state },
      });
      expect(loadInteractiveStates(root)?.states[state.id]).toEqual(state);
      const persisted = JSON.parse(
        readFileSync(stateFilePath(root), "utf8"),
      ) as {
        states: Record<string, Record<string, unknown>>;
      };
      delete persisted.states[state.id]!.muxServer;
      writeFileSync(stateFilePath(root), JSON.stringify(persisted), {
        mode: 0o600,
      });
      expect(loadInteractiveStates(root)).toBeNull();
    },
  );
  it.each([
    ["no nonce", { muxSession: undefined }],
    ["a malformed nonce", { muxSession: "0123456789ABCDEF" }],
    ["a TCP endpoint", { muxServer: "tcp:localhost:1" }],
    ["a zero window id", { paneId: "0" }],
  ])("rejects kitty state with %s", (_label, change) => {
    const state = {
      ...SAMPLE,
      mux: "kitty",
      paneId: "42",
      muxSession: "0123456789abcdef",
      muxServer: "unix:/tmp/kitty.sock",
      ...change,
    };
    mkdirSync(join(root, ".pi"), { recursive: true, mode: 0o700 });
    writeFileSync(
      stateFilePath(root),
      JSON.stringify({
        schemaVersion: 2,
        parent: "pi",
        states: { [SAMPLE.id]: state },
      }),
      { mode: 0o600 },
    );
    expect(loadInteractiveStates(root)).toBeNull();
  });
  it("round-trips only bounded absolute working cwd values", () => {
    const file = stateFilePath(root);
    mkdirSync(join(root, ".pi"), { recursive: true, mode: 0o700 });
    writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 2,
        parent: "pi",
        states: {
          [SAMPLE.id]: { ...SAMPLE, workingCwd: "/workspace/project" },
          relative: {
            ...SAMPLE,
            id: "relative",
            artifactDir: "/tmp/artifacts/relative",
            workingCwd: "workspace/project",
          },
          oversized: {
            ...SAMPLE,
            id: "oversized",
            artifactDir: "/tmp/artifacts/oversized",
            workingCwd: `/x${"y".repeat(4096)}`,
          },
        },
      }),
      { mode: 0o600 },
    );

    const states = loadInteractiveStates(root)?.states;
    expect(states?.[SAMPLE.id].workingCwd).toBe("/workspace/project");
    expect(states?.relative).not.toHaveProperty("workingCwd");
    expect(states?.oversized).not.toHaveProperty("workingCwd");
  });

  it("loadInteractiveStates returns null when the file is missing", () => {
    expect(loadInteractiveStates(root)).toBeNull();
  });

  it("loadInteractiveStates returns null when the JSON is malformed", () => {
    const file = stateFilePath(root);

    mkdirSync(join(root, ".pi"), { recursive: true, mode: 0o700 });

    writeFileSync(file, "not-json{", { mode: 0o600 });

    expect(loadInteractiveStates(root)).toBeNull();
  });

  it("loadInteractiveStates returns null when schemaVersion is not 1", () => {
    const file = stateFilePath(root);

    mkdirSync(join(root, ".pi"), { recursive: true, mode: 0o700 });

    writeFileSync(
      file,
      JSON.stringify({ schemaVersion: 99, parent: "pi", states: {} }),
      { mode: 0o600 },
    );

    expect(loadInteractiveStates(root)).toBeNull();
  });
  it("rejects an oversized raw state file without allowing append to replace it", () => {
    const file = stateFilePath(root);
    mkdirSync(join(root, ".pi"), { recursive: true, mode: 0o700 });
    const raw = JSON.stringify({
      schemaVersion: 2,
      parent: "pi",
      states: {},
      padding: "x".repeat(MAX_PERSISTED_STATE_FILE_BYTES),
    });
    expect(Buffer.byteLength(raw)).toBeGreaterThan(
      MAX_PERSISTED_STATE_FILE_BYTES,
    );
    writeFileSync(file, raw, { mode: 0o600 });
    const before = readFileSync(file);

    expect(loadInteractiveStates(root)).toBeNull();
    expect(() => appendInteractiveState(root, SAMPLE)).toThrow(/state file/i);
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it("rejects a state file with more than the top-level state cap", () => {
    const file = stateFilePath(root);
    mkdirSync(join(root, ".pi"), { recursive: true, mode: 0o700 });
    const states = Object.fromEntries(
      Array.from({ length: MAX_PERSISTED_STATE_COUNT + 1 }, (_, index) => [
        `entry-${index}`,
        {},
      ]),
    );
    const raw = JSON.stringify({ schemaVersion: 2, parent: "pi", states });
    writeFileSync(file, raw, { mode: 0o600 });
    const before = readFileSync(file);

    expect(loadInteractiveStates(root)).toBeNull();
    expect(() => appendInteractiveState(root, SAMPLE)).toThrow(/state file/i);
    expect(readFileSync(file)).toEqual(before);
  });

  it.each([
    ["malformed", "not-json{"],
    ["unsupported", JSON.stringify({ schemaVersion: 99, states: {} })],
  ])(
    "preserves an existing %s state file when append and update are attempted",
    (_label, raw) => {
      const file = stateFilePath(root);
      mkdirSync(join(root, ".pi"), { recursive: true, mode: 0o700 });
      writeFileSync(file, raw, { mode: 0o600 });
      const before = readFileSync(file);

      expect(() => appendInteractiveState(root, SAMPLE)).toThrow(/state file/i);
      expect(readFileSync(file)).toEqual(before);
      expect(() =>
        updateInteractiveStates(root, [
          { id: SAMPLE.id, update: () => undefined },
        ]),
      ).toThrow(/state file/i);
      expect(readFileSync(file)).toEqual(before);
    },
  );

  it("enforces persisted file bounds before writing", () => {
    expect(() =>
      saveInteractiveStates(root, {
        schemaVersion: 2,
        parent: "pi",
        states: Object.fromEntries(
          Array.from({ length: MAX_PERSISTED_STATE_COUNT + 1 }, (_, index) => [
            `entry-${index}`,
            SAMPLE,
          ]),
        ),
      } as never),
    ).toThrow(/state file|states/i);
    expect(existsSync(stateFilePath(root))).toBe(false);
  });

  it("migrates safe telemetry dimensions and message-turn IDs", () => {
    const file = stateFilePath(root);
    mkdirSync(join(root, ".pi"), { recursive: true, mode: 0o700 });
    const telemetry = {
      correlationId: "11111111-1111-4111-8111-111111111111",
      invocationSource: "interactive",
      mux: "tmux",
      async: true,
      depth: 1,
      depthBucket: "1",
      completionPolicy: "each",
      model: "default",
      activeTurnId: "2",
      turnStartedAt: 1_000,
      messageTurnId: "2",
      messageCounts: { "10": 1, "2": 2 },
    };
    writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 2,
        parent: "pi",
        states: { abc12345: { ...SAMPLE, telemetry } },
      }),
      { mode: 0o600 },
    );
    expect(
      loadInteractiveStates(root)?.states.abc12345.telemetry,
    ).toMatchObject({
      mux: "tmux",
      messageTurnId: "2",
      messageCounts: { "10": 1, "2": 2 },
    });

    const { mux: legacyMux, ...legacyTelemetry } = telemetry;
    void legacyMux;
    writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 2,
        parent: "pi",
        states: { abc12345: { ...SAMPLE, telemetry: legacyTelemetry } },
      }),
      { mode: 0o600 },
    );
    expect(
      loadInteractiveStates(root)?.states.abc12345.telemetry,
    ).toMatchObject({
      mux: "tmux",
    });

    writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 2,
        parent: "pi",
        states: {
          abc12345: {
            ...SAMPLE,
            telemetry: { ...telemetry, messageTurnId: "unsafe/turn" },
          },
        },
      }),
      { mode: 0o600 },
    );
    expect(
      loadInteractiveStates(root)?.states.abc12345.telemetry,
    ).not.toHaveProperty("messageTurnId");
  });

  describe("entry telemetry migration against a tampered state file", () => {
    const VALID = {
      correlationId: "11111111-1111-4111-8111-111111111111",
      invocationSource: "interactive",
      mux: "tmux",
      async: true,
      depth: 2,
      depthBucket: "2",
      completionPolicy: "each",
      model: "default",
    };

    function migrate(telemetry: unknown) {
      const file = stateFilePath(root);
      mkdirSync(join(root, ".pi"), { recursive: true, mode: 0o700 });
      writeFileSync(
        file,
        JSON.stringify({
          schemaVersion: 2,
          parent: "pi",
          states: { abc12345: { ...SAMPLE, telemetry } },
        }),
        { mode: 0o600 },
      );
      return loadInteractiveStates(root)?.states.abc12345.telemetry;
    }

    it.each([
      ["a non-UUID correlation id", { correlationId: "not-a-uuid" }],
      [
        "a v1 UUID correlation id",
        { correlationId: "11111111-1111-1111-8111-111111111111" },
      ],
      ["a missing correlation id", { correlationId: undefined }],
      ["an unknown invocation source", { invocationSource: "sneaky" }],
      ["a non-boolean async flag", { async: "yes" }],
      ["an unknown depth bucket", { depthBucket: "0" }],
      ["an unknown completion policy", { completionPolicy: "immediate" }],
      ["a non-string model", { model: 7 }],
      ["an over-long model", { model: "m".repeat(129) }],
    ])("drops the whole record for %s", (_label, override) => {
      expect(migrate({ ...VALID, ...override })).toBeUndefined();
    });

    it.each([
      ["an array", []],
      ["a string", "telemetry"],
      ["a number", 3],
      ["null", null],
    ])("drops telemetry stored as %s", (_label, telemetry) => {
      expect(migrate(telemetry)).toBeUndefined();
    });

    it("lowercases an upper-case correlation id it accepts", () => {
      expect(
        migrate({
          ...VALID,
          correlationId: "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE",
        }),
      ).toMatchObject({
        correlationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      });
    });

    it.each([0, -1, 65, 1.5, Number.NaN, "2"])(
      "keeps the record but omits an out-of-range depth of %s",
      (depth) => {
        const migrated = migrate({ ...VALID, depth });
        expect(migrated).toBeDefined();
        expect(migrated).not.toHaveProperty("depth");
        expect(migrated?.depthBucket).toBe("2");
      },
    );

    it.each([
      ["a known mux", "zellij", "zellij"],
      ["the reserved herdr mux", "herdr", "herdr"],
      ["an unknown mux", "screen", "tmux"],
      ["a missing mux", undefined, "tmux"],
    ])("resolves %s to %s", (_label, mux, expected) => {
      expect(migrate({ ...VALID, mux })?.mux).toBe(expected);
    });

    it("truncates and clamps a hostile messageCounts map", () => {
      const messageCounts: Record<string, unknown> = {};
      for (let index = 0; index < 40; index++) {
        messageCounts[`t-${index}`] = 5_000;
      }
      messageCounts["unsafe/turn"] = 1;
      messageCounts["negative"] = -1;
      messageCounts["fractional"] = 1.5;

      const migrated = migrate({ ...VALID, messageCounts });
      const counts = migrated?.messageCounts ?? {};

      expect(Object.keys(counts)).toHaveLength(32);
      expect(counts).not.toHaveProperty("unsafe/turn");
      expect(counts).not.toHaveProperty("negative");
      expect(counts).not.toHaveProperty("fractional");
      expect(counts["t-0"]).toBeUndefined();
      expect(counts["t-39"]).toBe(1_000);
    });

    it.each(["", "unsafe/turn", "x".repeat(MAX_TURN_ID_LENGTH + 1)])(
      "omits an unsafe active turn id of %s",
      (activeTurnId) => {
        const migrated = migrate({ ...VALID, activeTurnId });
        expect(migrated).toBeDefined();
        expect(migrated).not.toHaveProperty("activeTurnId");
      },
    );

    it.each([-1, "1000", Number.NaN])(
      "omits an implausible turnStartedAt of %s",
      (turnStartedAt) => {
        const migrated = migrate({ ...VALID, turnStartedAt });
        expect(migrated).toBeDefined();
        expect(migrated).not.toHaveProperty("turnStartedAt");
      },
    );
  });

  it.each([
    ["missing schemaVersion", JSON.stringify({ parent: "pi", states: {} })],
    [
      "schemaVersion 1",
      JSON.stringify({ schemaVersion: 1, parent: "pi", states: {} }),
    ],
    [
      "schemaVersion 0",
      JSON.stringify({ schemaVersion: 0, parent: "pi", states: {} }),
    ],
  ])("rejects and preserves old state files (%s)", (_label, raw) => {
    const file = stateFilePath(root);
    mkdirSync(join(root, ".pi"), { recursive: true, mode: 0o700 });
    writeFileSync(file, raw, { mode: 0o600 });
    const before = readFileSync(file);

    expect(loadInteractiveStates(root)).toBeNull();
    expect(() => appendInteractiveState(root, SAMPLE)).toThrow(/state file/i);
    expect(readFileSync(file)).toEqual(before);
    expect(existsSync(file)).toBe(true);
  });

  it("preserves schema-v2 state containing removed delivery fields", () => {
    const file = stateFilePath(root);
    mkdirSync(join(root, ".pi"), { recursive: true, mode: 0o700 });
    const raw = JSON.stringify({
      schemaVersion: 2,
      parent: "pi",
      states: {
        [SAMPLE.id]: {
          ...SAMPLE,
          notifyOnComplete: "inject",
        },
      },
    });
    writeFileSync(file, raw, { mode: 0o600 });
    const before = readFileSync(file);

    expect(loadInteractiveStates(root)).toBeNull();
    expect(() => appendInteractiveState(root, SAMPLE)).toThrow(/state file/i);
    expect(readFileSync(file)).toEqual(before);
  });

  it.each([
    "nested lifecycle.legacyTerminal",
    "root legacyCutoverOffset",
    "state legacyCutoverOffset",
  ])("rejects and preserves schema-v2 state with %s", (removedField) => {
    const file = stateFilePath(root);
    mkdirSync(join(root, ".pi"), { recursive: true, mode: 0o700 });
    const state = {
      ...SAMPLE,
      ...(removedField === "nested lifecycle.legacyTerminal"
        ? { lifecycle: { legacyTerminal: { status: "done" } } }
        : {}),
      ...(removedField === "state legacyCutoverOffset"
        ? { legacyCutoverOffset: 123 }
        : {}),
    };
    const raw = JSON.stringify({
      schemaVersion: 2,
      parent: "pi",
      ...(removedField === "root legacyCutoverOffset"
        ? { legacyCutoverOffset: 123 }
        : {}),
      states: { [SAMPLE.id]: state },
    });
    writeFileSync(file, raw, { mode: 0o600 });
    const before = readFileSync(file);

    expect(loadInteractiveStates(root)).toBeNull();
    expect(() =>
      updateInteractiveState(root, SAMPLE.id, (entry) => {
        entry.eventByteCursor = 1;
      }),
    ).toThrow(/state file/i);
    expect(readFileSync(file)).toEqual(before);
  });

  it("preserves queued deliveries and drops stale group metadata for each policy", () => {
    const file = stateFilePath(root);
    mkdirSync(join(root, ".pi"), { recursive: true, mode: 0o700 });
    writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 2,
        parent: "pi",
        states: {
          [SAMPLE.id]: {
            ...SAMPLE,
            eventByteCursor: 8,
            deliveryReceipts: ["receipt-before-migration"],
            pendingDeliveries: [
              {
                deliveryId: "delivery-a",
                subagentId: SAMPLE.id,
                turnId: "turn-a",
                eventId: "event-a",
                mode: "notify",
                triggerTurn: false,
                status: "done",
                artifactDir: SAMPLE.artifactDir,
                completionPolicy: "each",
                completionGroupId: "stale-each-group",
                state: "queued",
              },
            ],
          },
        },
      }),
      { mode: 0o600 },
    );

    const loaded = loadInteractiveStates(root)?.states[SAMPLE.id];
    expect(loaded?.pendingDeliveries).toMatchObject([
      { deliveryId: "delivery-a", completionPolicy: "each" },
    ]);
    expect(loaded?.pendingDeliveries?.[0]).not.toHaveProperty(
      "completionGroupId",
    );
    expect(loaded).toMatchObject({
      eventByteCursor: 8,
      deliveryReceipts: ["receipt-before-migration"],
    });
    updateInteractiveState(root, SAMPLE.id, (state) => {
      state.eventByteCursor = 17;
    });
    const updated = loadInteractiveStates(root)?.states[SAMPLE.id];
    expect(updated).toMatchObject({
      eventByteCursor: 17,
      deliveryReceipts: ["receipt-before-migration"],
      pendingDeliveries: [
        { deliveryId: "delivery-a", completionPolicy: "each", state: "queued" },
      ],
    });
    expect(updated?.pendingDeliveries?.[0]).not.toHaveProperty(
      "completionGroupId",
    );
  });

  describe("hasPersistedTelemetryField", () => {
    function writeRaw(body: string): void {
      mkdirSync(join(root, ".pi"), { recursive: true, mode: 0o700 });
      writeFileSync(stateFilePath(root), body, { mode: 0o600 });
    }

    it("reports nothing to clear when no state file exists", () => {
      expect(hasPersistedTelemetryField(root)).toBe(false);
      // The probe must stay read-only, or the opt-out it guards is not inert.
      expect(existsSync(join(root, ".pi"))).toBe(false);
    });

    it.each([
      ["corrupt JSON", "{not json"],
      ["an empty file", ""],
      ["a JSON array", "[]"],
      ["a JSON scalar", '"telemetry"'],
      ["JSON null", "null"],
      ["a file with no telemetry key", '{"schemaVersion":2,"states":{}}'],
    ])("reports nothing to clear for %s", (_label, body) => {
      writeRaw(body);
      expect(hasPersistedTelemetryField(root)).toBe(false);
    });
    it("does not inspect an oversized file for persisted telemetry", () => {
      writeRaw(
        `{"schemaVersion":2,"states":{},"telemetry":"junk","padding":"${"x".repeat(
          MAX_PERSISTED_STATE_FILE_BYTES,
        )}"}`,
      );
      expect(hasPersistedTelemetryField(root)).toBe(false);
    });

    it.each([
      ["null", '{"schemaVersion":2,"states":{},"telemetry":null}'],
      [
        "a garbage string",
        '{"schemaVersion":2,"states":{},"telemetry":"junk"}',
      ],
      ["an array", '{"schemaVersion":2,"states":{},"telemetry":[1,2]}'],
      [
        "an object the migration rejects",
        '{"schemaVersion":2,"states":{},"telemetry":{"correlationId":"nope"}}',
      ],
      [
        "a valid record",
        '{"schemaVersion":2,"states":{},"telemetry":{"correlationId":"11111111-1111-4111-8111-111111111111","mode":"straight"}}',
      ],
    ])("reports a field to clear when telemetry is %s", (_label, body) => {
      writeRaw(body);
      // A value the migration drops still has to be erased from disk, so the
      // probe looks at the raw key rather than the migrated result.
      expect(hasPersistedTelemetryField(root)).toBe(true);
    });

    it("goes quiet after exactly one clearing write", () => {
      writeRaw('{"schemaVersion":2,"states":{},"telemetry":"junk"}');
      expect(hasPersistedTelemetryField(root)).toBe(true);

      updatePersistedTelemetrySession(root, "session-a", undefined);

      expect(hasPersistedTelemetryField(root)).toBe(false);
    });
  });

  it("keeps exact-parent telemetry across old-state writes and scoped retirement", () => {
    const old = {
      correlationId: "11111111-1111-4111-8111-111111111111",
      mode: "straight" as const,
    };
    const peer = {
      correlationId: "22222222-2222-4222-8222-222222222222",
      mode: "orchestrator" as const,
      trafficOrigin: "development" as const,
    };
    saveInteractiveStates(root, {
      schemaVersion: 2,
      parent: "legacy",
      telemetry: old,
      states: {},
    });
    updatePersistedTelemetrySession(root, "__proto__", peer);
    appendInteractiveState(root, { ...SAMPLE, parentSessionId: "unrelated" });
    expect(
      getPersistedTelemetrySession(loadInteractiveStates(root), "legacy"),
    ).toEqual(old);
    expect(
      getPersistedTelemetrySession(loadInteractiveStates(root), "__proto__"),
    ).toEqual(peer);
    expect(
      getPersistedTelemetrySession(loadInteractiveStates(root), "constructor"),
    ).toBeUndefined();

    removeInteractiveStatesForParent(root, "legacy");
    expect(
      getPersistedTelemetrySession(loadInteractiveStates(root), "legacy"),
    ).toBeUndefined();
    expect(
      getPersistedTelemetrySession(loadInteractiveStates(root), "__proto__"),
    ).toEqual(peer);
    removeInteractiveState(root, SAMPLE.id);
    removeInteractiveStatesForParent(root, "__proto__");
    expect(existsSync(stateFilePath(root))).toBe(false);
  });

  it("fails closed on malformed additional parent telemetry", () => {
    const file = stateFilePath(root);
    mkdirSync(join(root, ".pi"), { recursive: true });
    const bytes = JSON.stringify({
      schemaVersion: 2,
      states: { [SAMPLE.id]: { ...SAMPLE, parentSessionId: "parent-owner" } },
      telemetryByParent: { peer: { correlationId: "not a correlation" } },
    });
    writeFileSync(file, bytes);
    expect(loadInteractiveStates(root)).toBeNull();
    expect(() =>
      removeInteractiveStatesForParent(root, "parent-owner"),
    ).toThrow(/unsupported/);
    expect(() =>
      updatePersistedTelemetrySession(root, "peer", undefined),
    ).toThrow(/unsupported/);
    expect(readFileSync(file, "utf8")).toBe(bytes);
  });

  it("rejects dispatch-attempted deliveries without rewriting persisted state", () => {
    const file = stateFilePath(root);
    mkdirSync(join(root, ".pi"), { recursive: true, mode: 0o700 });
    const groupedIntent = {
      deliveryId: "delivery",
      subagentId: SAMPLE.id,
      turnId: "turn",
      eventId: "event",
      mode: "notify",
      triggerTurn: false,
      status: "done",
      artifactDir: SAMPLE.artifactDir,
      completionPolicy: "group",
      completionGroupId: "valid-group",
      state: "dispatchAttempted",
    };
    const contents = JSON.stringify({
      schemaVersion: 2,
      parent: "pi",
      states: {
        [SAMPLE.id]: {
          ...SAMPLE,
          completionPolicy: "group",
          completionGroupId: "valid-group",
          pendingDeliveries: [groupedIntent],
        },
      },
    });
    writeFileSync(file, contents, { mode: 0o600 });

    expect(loadInteractiveStates(root)).toBeNull();
    expect(readFileSync(file, "utf8")).toBe(contents);
  });

  it("bounds and drops malformed persisted mux terminal identities", () => {
    const file = stateFilePath(root);
    mkdirSync(join(root, ".pi"), { recursive: true, mode: 0o700 });
    const oversized = {
      ...SAMPLE,
      id: "oversized",
      artifactDir: "/tmp/artifacts/oversized",
      mux: "herdr" as const,
      muxTerminalId: "x".repeat(MAX_MUX_TERMINAL_ID_BYTES + 1),
    };
    const valid = {
      ...SAMPLE,
      id: "valid123",
      artifactDir: "/tmp/artifacts/valid123",
      mux: "herdr" as const,
      muxTerminalId: "terminal-42",
    };
    writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 2,
        parent: "pi",
        states: {
          [SAMPLE.id]: { ...SAMPLE, mux: "herdr", muxTerminalId: "" },
          oversized,
          [valid.id]: valid,
        },
      }),
      { mode: 0o600 },
    );

    const states = loadInteractiveStates(root)?.states;
    expect(states?.[SAMPLE.id]).not.toHaveProperty("muxTerminalId");
    expect(states?.oversized).not.toHaveProperty("muxTerminalId");
    expect(states?.valid123?.muxTerminalId).toBe("terminal-42");
  });

  it.each([
    ["invalid states map", { states: "corrupt" }],
    [
      "invalid state entry",
      { states: { ...{ [SAMPLE.id]: SAMPLE }, broken: "bad" } },
    ],
    [
      "invalid pending delivery",
      {
        states: {
          [SAMPLE.id]: {
            ...SAMPLE,
            pendingDeliveries: [
              {
                deliveryId: "invalid",
                completionPolicy: "each",
                state: "queued",
              },
            ],
          },
        },
      },
    ],
    [
      "invalid pending delivery queue shape",
      { states: { [SAMPLE.id]: { ...SAMPLE, pendingDeliveries: "corrupt" } } },
    ],
    [
      "over-limit pending queue",
      {
        states: {
          [SAMPLE.id]: {
            ...SAMPLE,
            pendingDeliveries: Array.from({ length: 33 }, (_, index) => ({
              deliveryId: `delivery-${index}`,
              subagentId: SAMPLE.id,
              turnId: `turn-${index}`,
              eventId: `event-${index}`,
              status: "done",
              artifactDir: SAMPLE.artifactDir,
              completionPolicy: "each",
              state: "queued",
            })),
          },
        },
      },
    ],
  ])("preserves v2 state with %s across writers", (_label, fields) => {
    const file = stateFilePath(root);
    mkdirSync(join(root, ".pi"), { recursive: true, mode: 0o700 });
    const raw = JSON.stringify({ schemaVersion: 2, parent: "pi", ...fields });
    writeFileSync(file, raw, { mode: 0o600 });
    const before = readFileSync(file);

    expect(loadInteractiveStates(root)).toBeNull();
    expect(() => appendInteractiveState(root, SAMPLE)).toThrow(/state file/i);
    expect(readFileSync(file)).toEqual(before);
    expect(() =>
      updateInteractiveState(root, SAMPLE.id, () => undefined),
    ).toThrow(/state file/i);
    expect(readFileSync(file)).toEqual(before);
    expect(() =>
      updatePersistedTelemetrySession(root, "session-new", undefined),
    ).toThrow(/state file/i);
    expect(readFileSync(file)).toEqual(before);
    expect(() => removeInteractiveStatesForParent(root, "parent-a")).toThrow(
      /state file/i,
    );
    expect(readFileSync(file)).toEqual(before);
  });

  it("saveInteractiveStates creates the .pi/ directory if missing (mode 0o700)", () => {
    expect(existsSync(join(root, ".pi"))).toBe(false);

    saveInteractiveStates(root, {
      schemaVersion: 2,
      parent: "pi",
      states: {},
    });

    expect(existsSync(join(root, ".pi"))).toBe(true);

    if (process.platform !== "win32") {
      expect(statSync(join(root, ".pi")).mode & 0o777).toBe(0o700);
    }
  });

  it("saveInteractiveStates writes atomically (no torn writes)", () => {
    saveInteractiveStates(root, {
      schemaVersion: 2,
      parent: "pi",
      states: { abc12345: SAMPLE },
    });

    expect(existsSync(stateFilePath(root) + ".tmp")).toBe(false);

    expect(existsSync(stateFilePath(root))).toBe(true);
  });

  it("saveInteractiveStates rejects an unknown future schema", () => {
    expect(() =>
      saveInteractiveStates(root, {
        schemaVersion: 3 as any,
        parent: "pi",
        states: {},
      }),
    ).toThrow(/unsupported schemaVersion/);
  });

  it("appendInteractiveState adds a new entry to an existing file", () => {
    saveInteractiveStates(root, {
      schemaVersion: 2,
      parent: "pi",
      states: {},
    });

    appendInteractiveState(root, SAMPLE);

    expect(loadInteractiveStates(root)?.states["abc12345"]).toEqual(SAMPLE);
  });

  it("appendInteractiveState creates a fresh file if none exists", () => {
    expect(existsSync(stateFilePath(root))).toBe(false);

    appendInteractiveState(root, SAMPLE);

    const loaded = loadInteractiveStates(root);

    expect(loaded?.parent).toBe("pi");

    expect(loaded?.states["abc12345"]).toEqual(SAMPLE);
  });

  it("appendInteractiveState overwrites an entry with the same id", () => {
    appendInteractiveState(root, SAMPLE);

    const updated = { ...SAMPLE, paneId: "%99" };

    appendInteractiveState(root, updated);

    expect(loadInteractiveStates(root)?.states["abc12345"]?.paneId).toBe("%99");
  });

  it("updates multiple interactive states in one batch", () => {
    appendInteractiveState(root, SAMPLE);
    appendInteractiveState(root, {
      ...SAMPLE,
      id: "def67890",
      artifactDir: "/tmp/artifacts/def67890",
    });

    updateInteractiveStates(root, [
      {
        id: SAMPLE.id,
        update: (entry) => {
          entry.eventByteCursor = 10;
        },
      },
      {
        id: "def67890",
        update: (entry) => {
          entry.eventByteCursor = 20;
        },
      },
      { id: "missing", update: () => expect.unreachable() },
    ]);

    const states = loadInteractiveStates(root)?.states;
    expect(states?.[SAMPLE.id].eventByteCursor).toBe(10);
    expect(states?.def67890.eventByteCursor).toBe(20);
  });

  it("preserves updates from concurrent parents using the same cwd", () => {
    saveInteractiveStates(root, {
      schemaVersion: 2,
      parent: "pi",
      states: {},
    });
    const firstParent = loadInteractiveStates(root)!;
    const secondParent = loadInteractiveStates(root)!;
    firstParent.states.aaaaaaaa = {
      ...SAMPLE,
      id: "aaaaaaaa",
      artifactDir: "/tmp/artifacts/aaaaaaaa",
      parentSessionId: "parent-a",
    };
    secondParent.states.bbbbbbbb = {
      ...SAMPLE,
      id: "bbbbbbbb",
      artifactDir: "/tmp/artifacts/bbbbbbbb",
      parentSessionId: "parent-b",
    };

    saveInteractiveStates(root, firstParent);
    saveInteractiveStates(root, secondParent);

    expect(Object.keys(loadInteractiveStates(root)!.states).sort()).toEqual([
      "aaaaaaaa",
      "bbbbbbbb",
    ]);
  });

  it("removeInteractiveState drops the entry by id", () => {
    appendInteractiveState(root, SAMPLE);

    appendInteractiveState(root, {
      ...SAMPLE,
      id: "def67890",
      artifactDir: "/tmp/artifacts/def67890",
    });

    removeInteractiveState(root, "abc12345");

    const loaded = loadInteractiveStates(root);

    expect(loaded?.states["abc12345"]).toBeUndefined();

    expect(loaded?.states["def67890"]).toBeDefined();
  });

  it("removeInteractiveState is a no-op when the entry is absent", () => {
    appendInteractiveState(root, SAMPLE);

    removeInteractiveState(root, "nonexistent");

    expect(loadInteractiveStates(root)?.states["abc12345"]).toEqual(SAMPLE);
  });

  it("removeInteractiveState on a missing file does not throw", () => {
    expect(() => removeInteractiveState(root, "abc12345")).not.toThrow();
  });

  it("the saved file mode is 0o600 (best-effort on POSIX)", () => {
    appendInteractiveState(root, SAMPLE);

    if (process.platform !== "win32") {
      expect(statSync(stateFilePath(root)).mode & 0o777).toBe(0o600);
    }
  });

  it("retires only exact parent rows, preserving peer and unattributed state", () => {
    const peerDelivery = {
      deliveryId: "peer-delivery",
      subagentId: "peer12345",
      turnId: "peer-turn",
      eventId: "peer-event",
      status: "done" as const,
      artifactDir: "/tmp/artifacts/peer12345",
      state: "queued" as const,
      completionPolicy: "each" as const,
    };
    saveInteractiveStates(root, {
      schemaVersion: 2,
      parent: "parent-peer",
      telemetry: {
        correlationId: "11111111-1111-4111-8111-111111111111",
        mode: "straight",
      },
      states: {
        owner1234: {
          ...SAMPLE,
          id: "owner1234",
          parentSessionId: "parent-owner",
          artifactDir: "/tmp/artifacts/owner1234",
        },
        peer12345: {
          ...SAMPLE,
          id: "peer12345",
          artifactDir: "/tmp/artifacts/peer12345",
          eventByteCursor: 456,
          pendingDeliveries: [peerDelivery],
          parentSessionId: "parent-peer",
        },
        free12345: {
          ...SAMPLE,
          id: "free12345",
          artifactDir: "/tmp/artifacts/free12345",
          eventByteCursor: 789,
        },
      },
    });

    removeInteractiveStatesForParent(root, "parent-owner");

    const loaded = loadInteractiveStates(root);
    expect(loaded?.states.owner1234).toBeUndefined();
    expect(loaded?.states.peer12345).toMatchObject({
      eventByteCursor: 456,
      pendingDeliveries: [peerDelivery],
      parentSessionId: "parent-peer",
    });
    expect(loaded?.states.free12345).toMatchObject({
      eventByteCursor: 789,
    });
    expect(loaded?.parent).toBe("parent-peer");
    expect(loaded?.telemetry).toEqual({
      correlationId: "11111111-1111-4111-8111-111111111111",
      mode: "straight",
    });
  });

  it("keeps peer telemetry when retiring the final owned row", () => {
    saveInteractiveStates(root, {
      schemaVersion: 2,
      parent: "parent-peer",
      telemetry: {
        correlationId: "11111111-1111-4111-8111-111111111111",
        mode: "straight",
      },
      states: {
        abc12345: {
          ...SAMPLE,
          parentSessionId: "parent-owner",
        },
      },
    });

    removeInteractiveStatesForParent(root, "parent-owner");

    expect(existsSync(stateFilePath(root))).toBe(true);
    expect(loadInteractiveStates(root)).toMatchObject({
      parent: "parent-peer",
      telemetry: {
        correlationId: "11111111-1111-4111-8111-111111111111",
        mode: "straight",
      },
      states: {},
    });
  });

  it("unlinks the valid state file after retiring its final row and telemetry", () => {
    saveInteractiveStates(root, {
      schemaVersion: 2,
      parent: "parent-owner",
      telemetry: {
        correlationId: "11111111-1111-4111-8111-111111111111",
        mode: "straight",
      },
      states: {
        abc12345: {
          ...SAMPLE,
          parentSessionId: "parent-owner",
        },
      },
    });

    removeInteractiveStatesForParent(root, "parent-owner");

    expect(existsSync(stateFilePath(root))).toBe(false);
  });

  it("retires rows published by a competing first writer before lock release", async () => {
    const peer = {
      ...SAMPLE,
      id: "peer12345",
      artifactDir: join(root, "peer12345"),
      parentSessionId: "parent-peer",
      eventByteCursor: 123,
      activeTurnId: "live-peer-turn",
      deliveryReceipts: ["peer-receipt"],
    };
    const file = stateFilePath(root);
    const release = join(root, "first-write-release");
    const writer = spawn(
      process.execPath,
      [
        fileURLToPath(
          new URL("./helpers/first-state-writer.mjs", import.meta.url),
        ),
        file,
        release,
        JSON.stringify({
          schemaVersion: 2,
          parent: "parent-peer",
          states: {
            [SAMPLE.id]: { ...SAMPLE, parentSessionId: "parent-owner" },
            [peer.id]: peer,
          },
        }),
      ],
      { env: {}, stdio: ["ignore", "pipe", "inherit"] },
    );
    const exited = once(writer, "exit");
    const wait = Atomics.wait;
    try {
      const ready = await Promise.race([once(writer.stdout, "data"), exited]);
      expect(String(ready[0])).toBe("locked\n");
      expect(existsSync(file)).toBe(false);
      const waitForWriter = vi
        .spyOn(Atomics, "wait")
        .mockImplementation((...args) => {
          if (!existsSync(release)) writeFileSync(release, "");
          return wait(...args);
        });
      try {
        removeInteractiveStatesForParent(root, "parent-owner");
        expect.soft(waitForWriter).toHaveBeenCalled();
      } finally {
        waitForWriter.mockRestore();
      }
    } finally {
      if (!existsSync(release)) writeFileSync(release, "");
      expect(await exited).toEqual([0, null]);
    }
    expect(loadInteractiveStates(root)?.states).toEqual({ [peer.id]: peer });
  });

  it("does not mutate state without a parent session ID", () => {
    saveInteractiveStates(root, {
      schemaVersion: 2,
      parent: "parent-owner",
      states: {
        abc12345: {
          ...SAMPLE,
          parentSessionId: "parent-owner",
        },
      },
    });
    const before = readFileSync(stateFilePath(root));

    removeInteractiveStatesForParent(root, undefined);

    expect(readFileSync(stateFilePath(root))).toEqual(before);
  });
  it.each(["", ".recovery"])(
    "does not steal a live owner at recovery level %s",
    (suffix) => {
      const lock = join(root, ".pi", "subagentura-state.lock");
      mkdirSync(join(root, ".pi"), { recursive: true });
      const dead = JSON.stringify({ pid: 999_999_999, token: "dead" });
      const live = JSON.stringify({ pid: process.pid, token: "live-recovery" });
      writeFileSync(lock, dead);
      writeFileSync(lock + ".recovery", suffix ? dead : live);
      if (suffix) writeFileSync(lock + ".recovery.recovery", live);
      const old = new Date(Date.now() - 60_000);
      utimesSync(lock + ".recovery" + suffix, old, old);
      expect(() => withInteractiveStateLock(root, () => undefined)).toThrow(
        /timed out acquiring interactive state lock/,
      );
      expect(readFileSync(lock, "utf8")).toBe(dead);
      expect(readFileSync(lock + ".recovery" + suffix, "utf8")).toBe(live);
    },
  );
  it.each(["dead", "partial"])("recovers %s nested recovery claims", (kind) => {
    const lock = join(root, ".pi", "subagentura-state.lock");
    mkdirSync(join(root, ".pi"), { recursive: true });
    for (const suffix of ["", ".recovery", ".recovery.recovery"]) {
      writeFileSync(
        lock + suffix,
        kind === "dead"
          ? JSON.stringify({ pid: 999_999_999, token: "dead" })
          : "{",
      );
      const old = new Date(Date.now() - 60_000);
      utimesSync(lock + suffix, old, old);
    }
    expect(withInteractiveStateLock(root, () => "acquired")).toBe("acquired");
    for (const suffix of [
      "",
      ".recovery",
      ".recovery.recovery",
      ".recovery.recovery.recovery",
    ])
      expect(existsSync(lock + suffix)).toBe(false);
  });
  it("rechecks the main owner after recovering an abandoned claim", () => {
    const lock = join(root, ".pi", "subagentura-state.lock");
    mkdirSync(join(root, ".pi"), { recursive: true });
    const live = JSON.stringify({ pid: process.pid, token: "replacement" });
    writeFileSync(lock, JSON.stringify({ pid: 999_999_999, token: "dead" }));
    writeFileSync(
      lock + ".recovery",
      JSON.stringify({ pid: 999_999_998, token: "dead-reclaimer" }),
    );
    const originalKill = process.kill;
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid === 999_999_998) writeFileSync(lock, live);
      return originalKill(pid, signal);
    });
    try {
      expect(() => withInteractiveStateLock(root, () => undefined)).toThrow(
        /timed out acquiring interactive state lock/,
      );
      expect(readFileSync(lock, "utf8")).toBe(live);
      expect(existsSync(lock + ".recovery")).toBe(false);
    } finally {
      kill.mockRestore();
    }
  });
  it("does not reclaim a fresh partial recovery claim", () => {
    const lock = join(root, ".pi", "subagentura-state.lock");
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(lock, JSON.stringify({ pid: 999_999_999, token: "dead" }));
    writeFileSync(lock + ".recovery", "{");
    expect(() => withInteractiveStateLock(root, () => undefined)).toThrow(
      /timed out acquiring interactive state lock/,
    );
    expect(readFileSync(lock + ".recovery", "utf8")).toBe("{");
  });
});

describe("SubagentEvent classification matrix", () => {
  const baseTs = 1000;
  const events = {
    turn_started: {
      version: 2,
      eventId: "e-start",
      turnId: "t-start",
      ts: baseTs,
      type: "turn_started",
      status: "running",
    },
    tool_activity: {
      version: 2,
      eventId: "e-tool",
      turnId: "t-tool",
      ts: baseTs,
      type: "tool_activity",
      status: "running",
      phase: "start",
    },
    completion: {
      version: 2,
      eventId: "e-completion",
      turnId: "t-completion",
      ts: baseTs,
      type: "completion",
      status: "done",
      outcome: "done",
      source: "explicit",
    },
    process_exited: {
      version: 2,
      eventId: "e-exit",
      turnId: "t-exit",
      ts: baseTs,
      type: "process_exited",
      status: "done",
      exitCode: 0,
    },
  } satisfies Record<SubagentEvent["type"], SubagentEvent>;

  const expected = {
    turn_started: { terminal: false, completion: false, settled: false },
    tool_activity: { terminal: false, completion: false, settled: false },
    completion: { terminal: true, completion: true, settled: true },
    process_exited: { terminal: false, completion: false, settled: true },
  } satisfies Record<
    SubagentEvent["type"],
    { terminal: boolean; completion: boolean; settled: boolean }
  >;

  it("classifies every event discriminant", () => {
    for (const type of Object.keys(events) as Array<SubagentEvent["type"]>) {
      const event = events[type];
      const result = expected[type];
      expect(isTurnTerminal(event)).toBe(result.terminal);
      expect(isCompletionEvent(event)).toBe(result.completion);
      expect(isArtifactOutputSettled(event)).toBe(result.settled);
    }
  });
});
