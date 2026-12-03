import { afterEach, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as asyncFs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import type {
  ExtensionAPI,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  appendEvent,
  appendInteractiveState,
  artifactPath,
  loadInteractiveStates,
  MAX_EVENT_BATCH_BYTES,
  MAX_EVENT_RECORD_BYTES,
  MAX_OUTPUT_SNAPSHOT_BYTES,
  snapshotOutputForEvent,
  writeOutput,
} from "../src/artifact";
import { readArtifactEventBatch } from "../src/artifact-event-reader";
import { pollArtifactChanges } from "../src/artifact-poller";
import {
  clearCompletionCoordinator,
  prepareCompletionManifest,
} from "../src/completion-coordinator";
import { flushDeliveries, MAX_DELIVERY_RECORDS } from "../src/delivery";
import type { InteractiveSubagentState } from "../src/interactive-tmux";
import { __setTmuxMultiplexer } from "../src/multiplexer";
import {
  type SessionScope,
  clearSessionScopes,
  registerSessionScope,
  sessionOwner,
} from "../src/session-scope";
import { registerInteractiveSubagentTools } from "../src/tools/interactive";
import { awaitInteractiveResult } from "../src/workflow-worker";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof asyncFs>();
  return { ...actual, open: vi.fn(actual.open) };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, openSync: vi.fn(actual.openSync) };
});

const realAsyncFs = await vi.importActual<typeof asyncFs>("node:fs/promises");
const realFs = await vi.importActual<typeof fs>("node:fs");
const roots: string[] = [];

const owners: ReturnType<typeof sessionOwner>[] = [];

afterEach(() => {
  __setTmuxMultiplexer(undefined);
  for (const owner of owners.splice(0)) clearCompletionCoordinator(owner);
  clearSessionScopes();
  vi.resetAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true });
});

function setup() {
  const cwd = fs.mkdtempSync(join(tmpdir(), "async-artifact-path-"));
  roots.push(cwd);
  const art = artifactPath(cwd, "deadbeefcafebabe");
  const tools = new Map<string, { execute: Function }>();
  const entries: SessionEntry[] = [];
  const appendEntry = vi.fn((customType: string, data: unknown) => {
    entries.push({
      type: "custom",
      id: `entry-${entries.length}`,
      parentId: entries.at(-1)?.id ?? null,
      timestamp: "1970-01-01T00:00:00.000Z",
      customType,
      data,
    });
  });
  const pi = {
    appendEntry,
    sendMessage: vi.fn(),
    registerTool: (tool: { name: string; execute: Function }) =>
      tools.set(tool.name, tool),
  } as unknown as ExtensionAPI;
  const scope = registerSessionScope({
    id: 751,
    generation: 1,
    lifecycle: "started",
    parentStreaming: true,
    pi,
    sessionManager: {
      getSessionId: () => "disposable-read-parent",
      getSessionDir: () => cwd,
      getEntries: () => entries,
    },
  });
  const owner = sessionOwner(scope);
  owners.push(owner);
  __setTmuxMultiplexer({
    getPaneLiveness: () => "alive",
    getPaneLivenessAsync: async () => "alive",
  } as never);
  const state = {
    id: art.id,
    name: "Bounded read",
    task: "test",
    paneId: "%99",
    sessionFile: join(cwd, "child.jsonl"),
    cwd,
    startedAt: 1,
    status: "running",
    mux: "tmux",
    attachCommand: "unused",
    selectPaneCommand: "unused",
    launchScriptFile: join(cwd, "unused.sh"),
    artifactDir: art.dir,
    sessionOwner: owner,
  } as InteractiveSubagentState;
  scope.interactiveStates.set(art.id, state);
  registerInteractiveSubagentTools(pi, scope);
  const tool = tools.get("read_subagent_artifact")!;
  appendEvent(art, {
    version: 2,
    eventId: "start",
    turnId: "turn-1",
    ts: 90,
    type: "turn_started",
    status: "running",
  });
  writeOutput(art, "disposable staging value");
  return {
    art,
    appendEntry,
    owner,
    pi,
    scope,
    state,
    read: (params = {}) =>
      tool.execute(
        "bounded-read",
        { id: art.id, ...params },
        undefined,
        undefined,
        { cwd },
      ),
    list: () =>
      tools
        .get("list_subagent_artifacts")!
        .execute("artifacts", {}, undefined, undefined, {
          cwd,
          ui: { setStatus: vi.fn() },
        }),
  };
}

function delayEventOpen(statusFile: string) {
  const { promise: opened, resolve: markOpened } =
    Promise.withResolvers<void>();
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  vi.mocked(asyncFs.open).mockImplementation(async (...args) => {
    if (args[0] === statusFile) {
      markOpened();
      await held;
    }
    return realAsyncFs.open(...args);
  });
  return { opened, release };
}

it("lets a parent heartbeat run while the registered artifact read is pending", async () => {
  const { art, read } = setup();
  const { opened, release } = delayEventOpen(art.statusFile);
  vi.mocked(fs.openSync).mockImplementation((...args) => {
    if (args[0] === art.statusFile) {
      const deadline = performance.now() + 160;
      while (performance.now() < deadline) {
        // Model a delayed disk operation on the synchronous baseline.
      }
    }
    return realFs.openSync(...args);
  });
  let settled = false;
  const startedAt = performance.now();
  const heartbeat = new Promise<number>((resolve) =>
    setTimeout(() => resolve(performance.now() - startedAt), 0),
  );
  const result = read().finally(() => (settled = true));
  try {
    const reachedAsyncDisk = await Promise.race([
      opened.then(() => true),
      result.then(() => false),
    ]);
    const heartbeatMs = await heartbeat;
    console.log(`registered read heartbeat: ${heartbeatMs.toFixed(1)} ms`);
    expect({ reachedAsyncDisk, settled, onTime: heartbeatMs < 100 }).toEqual({
      reachedAsyncDisk: true,
      settled: false,
      onTime: true,
    });
  } finally {
    release();
    await result;
  }
  expect((await result).structuredContent).toMatchObject({
    outputState: "available",
    output: "disposable staging value",
  });
});

function complete(
  art: ReturnType<typeof artifactPath>,
  eventId: string,
  ts: number,
) {
  writeOutput(art, eventId);
  const snapshot = snapshotOutputForEvent(art, eventId);
  appendEvent(art, {
    version: 2,
    type: "completion",
    status: "done",
    outcome: "done",
    source: "agent_settled",
    eventId,
    turnId: "turn-1",
    ts,
    ...snapshot,
  });
  return snapshot.output!;
}

it("uses one log descriptor and reads the exact selected snapshot before recording consumption", async () => {
  const { art, appendEntry, read } = setup();
  const first = complete(art, "earlier-physical", 500);
  const last = complete(art, "later-physical", 5);
  vi.clearAllMocks();
  const metadata = await read({ includeOutput: false, since: 100 });
  expect(metadata.structuredContent).toMatchObject({
    status: "done",
    eventCount: 1,
    outputState: "not_requested",
  });
  expect(vi.mocked(asyncFs.open).mock.calls.map(([path]) => path)).toEqual([
    art.statusFile,
  ]);
  expect(appendEntry).not.toHaveBeenCalled();
  vi.clearAllMocks();
  const latest = await read({ since: 100 });
  expect(latest.structuredContent).toMatchObject({
    status: "done",
    eventCount: 1,
    output: "later-physical",
  });
  expect(
    latest.details.outputHistory.map(
      ({ eventId }: { eventId: string }) => eventId,
    ),
  ).toEqual(["earlier-physical", "later-physical"]);
  expect(vi.mocked(asyncFs.open).mock.calls.map(([path]) => path)).toEqual([
    art.statusFile,
    last.path,
  ]);
  expect(appendEntry).toHaveBeenCalledWith(
    "subagentura-completion-consumed",
    expect.objectContaining({ turnId: "turn-1" }),
  );
  expect((await read({ turnId: "turn-1" })).details.output).toBe(
    "earlier-physical",
  );
  fs.writeFileSync(last.path, "?".repeat(last.bytes));
  expect((await read()).structuredContent).toMatchObject({
    outputState: "missing",
    output: null,
  });
  fs.unlinkSync(last.path);
  fs.symlinkSync(first.path, last.path);
  expect((await read()).structuredContent).toMatchObject({
    outputState: "missing",
    output: null,
  });
  expect(appendEntry).toHaveBeenCalledTimes(1);
});

it("does not present an unreadable event log as complete metadata", async () => {
  const { art, read } = setup();
  const external = join(art.dir, "other-log");
  fs.renameSync(art.statusFile, external);
  fs.symlinkSync(external, art.statusFile);
  await expect(read({ includeOutput: false })).rejects.toThrow(
    /event log could not be read safely/,
  );
});

it.each(["turn rotation", "staging reset", "frontier change"] as const)(
  "does not attribute mutable output to the wrong turn after %s",
  async (transition) => {
    const { art, read, appendEntry } = setup();
    const { opened, release } = delayEventOpen(art.outputFile);
    const result = read();
    try {
      await opened;
      if (transition === "staging reset") writeOutput(art, "");
      else {
        appendEvent(art, {
          version: 2,
          eventId: "next-start",
          turnId: "turn-2",
          ts: 2,
          type: "turn_started",
          status: "running",
        });
        if (transition === "turn rotation")
          writeOutput(art, "a different turn's output");
      }
    } finally {
      release();
    }
    expect((await result).structuredContent).toMatchObject({
      turnId: "turn-1",
      outputState: "pending",
      output: null,
    });
    expect(appendEntry).not.toHaveBeenCalled();
    if (transition === "staging reset") {
      expect((await read()).structuredContent).toMatchObject({
        outputState: "empty",
        output: "",
      });
    } else if (transition === "turn rotation") {
      expect((await read()).structuredContent).toMatchObject({
        turnId: "turn-2",
        output: "a different turn's output",
      });
    }
  },
);

it("does not return a detached staging descriptor after an early atomic reset", async () => {
  const { art, read } = setup();
  const { promise: entered, resolve: markEntered } =
    Promise.withResolvers<void>();
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  vi.mocked(asyncFs.open).mockImplementation(async (...args) => {
    const handle = await realAsyncFs.open(...args);
    if (args[0] === art.outputFile) {
      const descriptorRead = handle.read;
      vi.spyOn(handle, "read").mockImplementationOnce(async (...readArgs) => {
        markEntered();
        await held;
        return Reflect.apply(descriptorRead, handle, readArgs);
      });
    }
    return handle;
  });
  const result = read();
  try {
    await entered;
    writeOutput(art, "");
  } finally {
    release();
  }
  expect((await result).structuredContent).toMatchObject({
    turnId: "turn-1",
    outputState: "pending",
    output: null,
  });
});

it("does not attribute the next turn's oversized staging diagnostic to the prior turn", async () => {
  const { art, read } = setup();
  const { promise: entered, resolve: markEntered } =
    Promise.withResolvers<void>();
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  vi.mocked(asyncFs.open).mockImplementation(async (...args) => {
    const handle = await realAsyncFs.open(...args);
    if (args[0] === art.statusFile) {
      const close = handle.close.bind(handle);
      vi.spyOn(handle, "close").mockImplementationOnce(async () => {
        markEntered();
        await held;
        await close();
      });
    }
    return handle;
  });
  const result = read();
  try {
    await entered;
    appendEvent(art, {
      version: 2,
      eventId: "next-start",
      turnId: "turn-2",
      ts: 2,
      type: "turn_started",
      status: "running",
    });
    writeOutput(art, "");
    fs.truncateSync(art.outputFile, MAX_OUTPUT_SNAPSHOT_BYTES + 1);
  } finally {
    release();
  }
  expect((await result).structuredContent).toMatchObject({
    turnId: "turn-1",
    outputState: "pending",
    output: null,
  });
});

it("charges failed positional rereads to the bounded poll read budget", async () => {
  const { art } = setup();
  fs.writeFileSync(art.statusFile, `${" ".repeat(MAX_EVENT_BATCH_BYTES)}\n`);
  const partial = await readArtifactEventBatch(art, { offset: 0 });
  const { cursor } = partial;
  vi.mocked(asyncFs.open).mockImplementationOnce(async (...args) => {
    const handle = await realAsyncFs.open(...args);
    const read = handle.read;
    vi.spyOn(handle, "read").mockImplementation(
      async (...readArgs: unknown[]) => {
        if (readArgs[3] === 0) throw new Error("injected reread failure");
        return Reflect.apply(read, handle, readArgs);
      },
    );
    return handle;
  });
  const failed = await readArtifactEventBatch(art, cursor);
  expect(failed.cursor.offset).toBe(0);
  expect(failed.issues).toContainEqual({ kind: "artifact_unreadable" });
  expect(failed.readBytes).toBeGreaterThanOrEqual(MAX_EVENT_BATCH_BYTES + 1);
});

it("rejects an output read whose owning generation is replaced while I/O is pending", async () => {
  const { art, scope, read, appendEntry } = setup();
  const output = complete(art, "complete", 10);
  const { opened, release } = delayEventOpen(output.path);
  const result = read();
  const rejection = expect(result).rejects.toThrow(/interrupted/);
  try {
    await opened;
    scope.generation++;
  } finally {
    release();
    await rejection;
  }
  expect(appendEntry).not.toHaveBeenCalled();
});

it("rejects a workflow result when a pending snapshot read loses its owner", async () => {
  const { art, scope, state } = setup();
  const output = complete(art, "workflow-result", 10);
  const { opened, release } = delayEventOpen(output.path);
  const result = awaitInteractiveResult(state, undefined, 1);
  try {
    await opened;
    scope.interactiveStates.delete(state.id);
  } finally {
    release();
    expect(await result).toMatchObject({
      isError: true,
      output: "",
      errorMessage: "aborted",
    });
  }
});

it("does not advance past completion backpressure and replays exactly once", async () => {
  const { art, state, pi, owner, appendEntry } = setup();
  const count = MAX_DELIVERY_RECORDS + 2;
  const noticeSink = appendEntry.getMockImplementation()!;
  appendEntry.mockImplementation(() => {
    throw new Error("notice temporarily unavailable");
  });
  const turns = Array.from({ length: count }, (_, index) => `turn-${index}`);
  for (const turnId of turns) {
    appendEvent(art, {
      version: 2,
      eventId: turnId,
      turnId,
      ts: 1,
      type: "completion",
      status: "done",
      outcome: "done",
      source: "agent_settled",
    });
  }
  const logSize = fs.statSync(art.statusFile).size;
  await pollArtifactChanges(pi, owner);
  expect(state.pendingDeliveries).toHaveLength(MAX_DELIVERY_RECORDS);
  expect(state.eventByteCursor).toBeLessThan(logSize);
  appendEntry.mockClear().mockImplementation(noticeSink);
  // Model the next parent safe point, which retries durable notices.
  prepareCompletionManifest(owner);
  await pollArtifactChanges(pi, owner);
  await pollArtifactChanges(pi, owner);
  expect(state.eventByteCursor).toBe(logSize);
  const delivered = appendEntry.mock.calls.flatMap(([name, data]) =>
    name === "subagentura-completion"
      ? [(data as { turnId: string }).turnId]
      : [],
  );
  expect(delivered).toEqual(turns);
});

function addSibling(
  scope: SessionScope,
  state: InteractiveSubagentState,
  i: number,
) {
  const artifact = artifactPath(state.cwd, i.toString(16).padStart(16, "0"));
  scope.interactiveStates.set(artifact.id, {
    ...state,
    id: artifact.id,
    artifactDir: artifact.dir,
    parentSessionId: undefined,
  });
  fs.mkdirSync(artifact.dir, { recursive: true });
  return artifact;
}

it("does not expose uncommitted deliveries while a later read wave is held", async () => {
  const { art, state, scope, pi, owner, appendEntry } = setup();
  state.parentSessionId = "disposable-read-parent";
  appendInteractiveState(state.cwd, {
    id: state.id,
    paneId: state.paneId,
    mux: state.mux,
    artifactDir: state.artifactDir,
    sessionFile: state.sessionFile,
    parentSessionId: state.parentSessionId,
  });
  const readPersisted = () =>
    loadInteractiveStates(state.cwd)?.states[state.id];
  complete(art, "early-wave-completion", 5);
  const logSize = fs.statSync(art.statusFile).size;
  for (let i = 1; i < 8; i++) addSibling(scope, state, i);
  const later = addSibling(scope, state, 8);
  const { opened, release } = delayEventOpen(later.statusFile);
  const publishedCursors: number[] = [];
  const sink = appendEntry.getMockImplementation()!;
  appendEntry.mockImplementation((name, data) => {
    if (name === "subagentura-completion")
      publishedCursors.push(readPersisted()?.eventByteCursor ?? 0);
    sink(name, data);
  });
  const pending = pollArtifactChanges(pi, owner);
  try {
    await opened;
    // The same flush is called from Pi lifecycle hooks.
    flushDeliveries(pi, undefined, owner);
    expect(state.eventByteCursor ?? 0).toBe(0);
    expect(state.pendingDeliveries ?? []).toEqual([]);
    expect(readPersisted()?.eventByteCursor ?? 0).toBe(0);
    expect(appendEntry).not.toHaveBeenCalled();
  } finally {
    release();
    await pending;
  }
  expect(readPersisted()?.eventByteCursor).toBe(logSize);
  expect(publishedCursors).toEqual([logSize]);
});

it("caps dense fan-out prefetch and resumes the deferred child on the next tick", async () => {
  const { art, state, scope, pi, owner, appendEntry } = setup();
  fs.rmSync(art.statusFile);
  for (let i = 1; i <= 70; i++) {
    const dense = addSibling(scope, state, i);
    fs.writeFileSync(dense.statusFile, "");
    fs.truncateSync(dense.statusFile, MAX_EVENT_RECORD_BYTES);
  }
  const tail = addSibling(scope, state, 71);
  complete(tail, "deferred-child", 3);
  vi.clearAllMocks();
  await pollArtifactChanges(pi, owner);
  const denseReads = vi.mocked(asyncFs.open).mock.calls.length - 1;
  expect(denseReads).toBeGreaterThan(8);
  expect(denseReads * MAX_EVENT_BATCH_BYTES).toBeLessThanOrEqual(
    16 * 1024 * 1024,
  );
  expect(appendEntry).not.toHaveBeenCalled();
  await pollArtifactChanges(pi, owner);
  expect(appendEntry).toHaveBeenCalledExactlyOnceWith(
    "subagentura-completion",
    expect.objectContaining({ sourceId: tail.id, turnId: "turn-1" }),
  );
});

it("discards a stale poll batch and delivers the replacement state once", async () => {
  const { art, scope, state, pi, owner, appendEntry } = setup();
  complete(art, "done", 5);
  const { opened, release } = delayEventOpen(art.statusFile);
  const poll = pollArtifactChanges(pi, owner);
  const replacement = { ...state };
  try {
    await opened;
    await new Promise((resolve) => setTimeout(resolve, 0));
    scope.interactiveStates.set(state.id, replacement);
  } finally {
    release();
    await poll;
  }
  expect(state.eventByteCursor).toBeUndefined();
  expect(appendEntry).not.toHaveBeenCalled();
  await pollArtifactChanges(pi, owner);
  await pollArtifactChanges(pi, owner);
  expect(replacement.eventByteCursor).toBe(fs.statSync(art.statusFile).size);
  expect(appendEntry).toHaveBeenCalledExactlyOnceWith(
    "subagentura-completion",
    expect.objectContaining({ turnId: "turn-1", status: "done" }),
  );
});

it("lists the physical last event without synchronous event-log reads", async () => {
  const { art, list } = setup();
  complete(art, "done", 5);
  vi.clearAllMocks();
  const result = await list();
  expect(result.details.subagents).toEqual([
    expect.objectContaining({ lastUpdate: 5 }),
  ]);
  expect(vi.mocked(asyncFs.open).mock.calls.map(([path]) => path)).toEqual([
    art.statusFile,
  ]);
  expect(vi.mocked(fs.openSync).mock.calls.map(([path]) => path)).not.toContain(
    art.statusFile,
  );
});

it("keeps bounded scan progress separate from the committed newline cursor", async () => {
  const { art } = setup();
  const start = fs.statSync(art.statusFile).size;
  const size = 3 * MAX_EVENT_RECORD_BYTES + 13;
  fs.appendFileSync(art.statusFile, "x".repeat(size));
  const calls: Array<{ offset: number; length: number }> = [];
  vi.mocked(asyncFs.open).mockImplementation(async (...args) => {
    const handle = await realAsyncFs.open(...args);
    const read = handle.read;
    vi.spyOn(handle, "read").mockImplementation((...args) => {
      const [, , length, offset] = args as unknown as [
        Buffer,
        number,
        number,
        number,
      ];
      calls.push({ offset, length });
      return Reflect.apply(read, handle, args);
    });
    return handle;
  });
  let cursor = { offset: start };
  let total = 0;
  for (let i = 0; i < Math.ceil(size / MAX_EVENT_BATCH_BYTES); i++) {
    const previousCalls = calls.length;
    const batch = await readArtifactEventBatch(art, cursor);
    expect(batch.cursor.offset).toBe(start);
    expect(batch.records).toEqual([]);
    expect(calls.length).toBe(previousCalls + 1);
    expect(calls.at(-1)?.offset).toBe(start + total);
    expect(calls.at(-1)?.length).toBeLessThanOrEqual(MAX_EVENT_BATCH_BYTES);
    total += calls.at(-1)!.length;
    cursor = batch.cursor;
  }
  expect(total).toBe(size);
  const previousCalls = calls.length;
  cursor = (await readArtifactEventBatch(art, cursor)).cursor;
  expect(calls.length).toBe(previousCalls);
  expect(cursor.offset).toBe(start);

  fs.appendFileSync(art.statusFile, "\n{invalid}\n");
  const recordStart = fs.statSync(art.statusFile).size;
  complete(art, "after-overflow", 1);
  const overflow = await readArtifactEventBatch(art, cursor);
  expect(overflow.cursor.offset).toBe(start + size + 1);
  expect(overflow.issues).toEqual([
    {
      kind: "record_too_large",
      startOffset: start,
      endOffset: start + size + 1,
      maxBytes: MAX_EVENT_RECORD_BYTES,
    },
  ]);
  const tail = await readArtifactEventBatch(art, overflow.cursor);
  expect(tail.issues).toEqual([
    {
      kind: "artifact_malformed",
      startOffset: overflow.cursor.offset,
      endOffset: recordStart,
    },
  ]);
  expect(tail.records).toEqual([
    expect.objectContaining({
      startOffset: recordStart,
      endOffset: fs.statSync(art.statusFile).size,
      event: expect.objectContaining({ eventId: "after-overflow", ts: 1 }),
    }),
  ]);
});

it("decodes a valid exact-cap record with UTF-8 split across polling batches", async () => {
  const { art } = setup();
  const start = fs.statSync(art.statusFile).size;
  const prefix =
    '{"version":2,"type":"turn_started","eventId":"split","turnId":"split","ts":1,"unused":"';
  const beforeEmoji =
    prefix + " ".repeat(MAX_EVENT_BATCH_BYTES - Buffer.byteLength(prefix) - 1);
  const beforeSuffix = beforeEmoji + "é";
  const suffix = `","message":"aé"}`;
  const line =
    beforeSuffix +
    " ".repeat(
      MAX_EVENT_RECORD_BYTES - Buffer.byteLength(beforeSuffix + suffix),
    ) +
    suffix;
  const bytes = Buffer.from(line);
  fs.appendFileSync(art.statusFile, bytes.subarray(0, MAX_EVENT_BATCH_BYTES));
  const partial = await readArtifactEventBatch(art, { offset: start });
  expect(partial.cursor.offset).toBe(start);
  expect(partial.records).toEqual([]);
  fs.appendFileSync(art.statusFile, bytes.subarray(MAX_EVENT_BATCH_BYTES));
  let cursor = partial.cursor;
  for (let batch = 0; batch < 3; batch++) {
    const result = await readArtifactEventBatch(art, cursor);
    expect(result.cursor.offset).toBe(start);
    expect(result.records).toEqual([]);
    cursor = result.cursor;
  }
  fs.appendFileSync(art.statusFile, "\n");
  const result = await readArtifactEventBatch(art, cursor);
  expect(result.issues).toEqual([]);
  expect(result.records).toEqual([
    expect.objectContaining({
      startOffset: start,
      endOffset: start + MAX_EVENT_RECORD_BYTES + 1,
      event: expect.objectContaining({ eventId: "split", message: "aé" }),
    }),
  ]);
});
