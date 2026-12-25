import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  appendCompletionEvent,
  appendEvent,
  appendInteractiveState,
  artifactPath,
  eventLogEndOffset,
  FAILED_TOMBSTONE_TTL_MS,
  loadInteractiveStates,
  stateFilePath,
  updateInteractiveState,
} from "../src/artifact";
import { pollArtifactChanges } from "../src/artifact-poller";
import { COMPLETION_ENTRY_TYPE } from "../src/completion-coordinator";
import { deliveryIdFor, MAX_DELIVERY_RECORDS } from "../src/delivery";
import {
  registerInteractiveSubagentState,
  type InteractiveSubagentState,
} from "../src/interactive-tmux";
import { __setTmuxMultiplexer, type Multiplexer } from "../src/multiplexer";
import { registerSessionHandlers } from "../src/session-handlers";
import {
  advanceSessionScopeGeneration,
  clearSessionScopes,
  removeSessionScope,
  sessionOwner,
} from "../src/session-scope";
import { createTelemetrySession } from "../src/telemetry";

const globalState = globalThis as typeof globalThis & {
  __piSubagenturaInteractivePollerHandle?: NodeJS.Timeout;
};
const roots: string[] = [];
let tick: (() => void) | undefined;

beforeEach(() => {
  tick = undefined;
  const startInterval = globalThis.setInterval;
  vi.spyOn(globalThis, "setInterval").mockImplementation(
    (callback, ms, ...args) => {
      if (ms === 5000) tick = () => callback(...args);
      return startInterval(callback, ms, ...args);
    },
  );
  __setTmuxMultiplexer({
    getPaneLiveness: () => "alive",
    getPaneLivenessAsync: async () => "alive",
  } as unknown as Multiplexer);
});

afterEach(() => {
  clearInterval(globalState.__piSubagenturaInteractivePollerHandle);
  delete globalState.__piSubagenturaInteractivePollerHandle;
  clearSessionScopes();
  __setTmuxMultiplexer(undefined);
  vi.restoreAllMocks();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function registerParent(cwd: string, id: string, reason = "startup") {
  const callbacks = new Map<
    string,
    ((event: unknown, ctx: unknown) => void)[]
  >();
  const pi = {
    on(name: string, callback: (event: unknown, ctx: unknown) => void) {
      const handlers = callbacks.get(name) ?? [];
      handlers.push(callback);
      callbacks.set(name, handlers);
    },
    appendEntry: vi.fn(),
    getFlag: () => undefined,
  };
  const scope = registerSessionHandlers(pi as never, undefined, false);
  const entries: unknown[] = [];
  const ctx = {
    cwd,
    sessionManager: {
      getSessionId: () => id,
      getEntries: () => entries,
      getBranch: () => [],
    },
  };
  for (const start of callbacks.get("session_start") ?? [])
    start({ reason }, ctx);
  const shutdown = (shutdownReason: string) => {
    for (const handler of callbacks.get("session_shutdown") ?? []) {
      handler({ reason: shutdownReason }, ctx);
    }
  };
  return {
    pi,
    scope,
    entries,
    shutdown,
    settle() {
      for (const handler of callbacks.get("agent_settled") ?? [])
        handler({}, ctx);
    },
  };
}

function fixture(id: string) {
  const cwd = mkdtempSync(join(tmpdir(), "subagentura-poll-transaction-"));
  roots.push(cwd);
  const parent = registerParent(cwd, id);
  return { ...parent, ...registerChild(parent, cwd, id, id) };
}

function registerChild(
  parent: ReturnType<typeof registerParent>,
  cwd: string,
  id: string,
  parentSessionId: string,
) {
  const art = artifactPath(cwd, id);
  const entry = {
    id,
    paneId: "%99",
    artifactDir: art.dir,
    sessionFile: join(cwd, `${id}.jsonl`),
    mux: "tmux" as const,
    parentSessionId,
  };
  appendInteractiveState(cwd, entry);
  const state: InteractiveSubagentState = {
    ...entry,
    cwd,
    recoveryStatePersisted: true,
    status: "running" as const,
    name: id,
    task: "test",
    startedAt: 0,
    attachCommand: "",
    selectPaneCommand: "",
    launchScriptFile: "",
  };
  registerInteractiveSubagentState(state, parent.scope);
  return {
    cwd,
    art,
    state,
    file: stateFilePath(cwd),
    entry: () => loadInteractiveStates(cwd)?.states[id],
  };
}

function startTurn(art: ReturnType<typeof artifactPath>) {
  appendEvent(art, {
    version: 2,
    type: "turn_started",
    ts: 1,
    eventId: "start-1",
    turnId: "turn-1",
    status: "running",
  });
  return eventLogEndOffset(art);
}

async function holdLock(cwd: string, timeout = 1_200) {
  const lock = join(cwd, ".pi", "subagentura-state.lock");
  const replacement = `${lock}.replacement`;
  const processHolder = spawn(
    process.execPath,
    [
      "-e",
      `
    const { existsSync, renameSync, writeFileSync, unlinkSync } = require('node:fs');
    const [lock, timeout, replacement, stateFile] = process.argv.slice(1);
    writeFileSync(lock, JSON.stringify({pid: process.pid, token: 'fixture-owner'}), {flag:'wx', mode:0o600});
    const timer = setTimeout(release, Number(timeout));
    process.once('SIGTERM', release);
    function release() {
      clearTimeout(timer);
      if (existsSync(replacement)) renameSync(replacement, stateFile);
      unlinkSync(lock);
    }
    process.stdout.write('ready');
  `,
      lock,
      String(timeout),
      replacement,
      stateFilePath(cwd),
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const exited = once(processHolder, "exit");
  await Promise.race([
    once(processHolder.stdout, "data"),
    exited.then(() => {
      throw new Error("lock fixture exited before acquiring the lock");
    }),
  ]);
  return {
    lock,
    replacement,
    async release(signal: NodeJS.Signals = "SIGTERM") {
      processHolder.kill(signal);
      await exited;
    },
  };
}

function registeredTick(parent: ReturnType<typeof registerParent>) {
  expect(tick).toBeDefined();
  tick?.();
  return pollArtifactChanges(parent.scope.pi, sessionOwner(parent.scope));
}

function stagedFiles(cwd: string): string[] {
  return readdirSync(join(cwd, ".pi")).filter((file) => file.endsWith(".tmp"));
}

it.each(["session-peer", "session-owner"])(
  "delivers peer completion after /new with peer saved ID %s",
  async (peerSessionId) => {
    const cwd = mkdtempSync(join(tmpdir(), "subagentura-peer-cleanup-"));
    roots.push(cwd);
    const outgoing = registerParent(cwd, "session-owner");
    const peer = registerParent(cwd, peerSessionId);
    expect(peer.scope.id).not.toBe(outgoing.scope.id);
    const ownerChild = registerChild(
      outgoing,
      cwd,
      "owner-child",
      "session-owner",
    );
    const child = registerChild(peer, cwd, "peer-child", peerSessionId);
    expect(ownerChild.entry()).toBeDefined();
    expect(child.entry()).toBeDefined();

    outgoing.shutdown("new");

    expect(ownerChild.entry()).toBeUndefined();
    expect(child.entry()).toBeDefined();
    appendCompletionEvent(child.art, {
      turnId: "turn-1",
      outcome: "done",
      source: "agent_settled",
    });
    await registeredTick(peer);

    expect(child.entry()?.eventByteCursor).toBe(eventLogEndOffset(child.art));
    const delivery = peer.pi.appendEntry.mock.calls.find(
      ([type]) => type === COMPLETION_ENTRY_TYPE,
    );
    expect(delivery?.[1]).toMatchObject({
      completionId: deliveryIdFor({
        parentSessionId: peerSessionId,
        subagentId: child.state.id,
        turnId: "turn-1",
      }),
    });
  },
);

it("does not replace recovery state when the registered poller has no new bytes", async () => {
  const child = fixture("stable-child");
  const expectedCursor = startTurn(child.art);
  await registeredTick(child);
  expect(child.entry()?.eventByteCursor).toBe(expectedCursor);
  const before = statSync(child.file, { bigint: true });
  await registeredTick(child);
  const after = statSync(child.file, { bigint: true });
  expect({ inode: after.ino, modified: after.mtimeNs }).toEqual({
    inode: before.ino,
    modified: before.mtimeNs,
  });
});

it("keeps the registered poller heartbeat and another cwd progressing while a process holds the lock", async () => {
  const blocked = fixture("blocked-child");
  const unrelated = fixture("unrelated-child");
  const blockedCursor = startTurn(blocked.art);
  const unrelatedCursor = startTurn(unrelated.art);
  const holder = await holdLock(blocked.cwd);
  try {
    const started = performance.now();
    const heartbeat = delay(25).then(() => ({
      elapsed: Math.round(performance.now() - started),
      lockHeld: existsSync(holder.lock),
    }));
    tick?.();
    expect(await heartbeat).toMatchObject({ lockHeld: true });
    await vi.waitFor(
      () => expect(unrelated.entry()?.eventByteCursor).toBe(unrelatedCursor),
      { timeout: 500 },
    );
    expect(existsSync(holder.lock)).toBe(true);
    expect(blocked.entry()?.eventByteCursor).toBe(0);
  } finally {
    await holder.release();
    await vi.waitFor(() =>
      expect(blocked.entry()?.eventByteCursor).toBe(blockedCursor),
    );
  }
});

it("rebases a staged poll write on another process's committed state", async () => {
  const child = fixture("local-child");
  const cursor = startTurn(child.art);
  const holder = await holdLock(child.cwd, 5_000);
  const inFlight = registeredTick(child);
  try {
    await vi.waitFor(() => expect(stagedFiles(child.cwd)).toHaveLength(1));
    const payload = loadInteractiveStates(child.cwd)!;
    payload.states["other-child"] = {
      ...child.entry()!,
      id: "other-child",
      parentSessionId: "other-parent",
      artifactDir: join(child.cwd, "other-child"),
    };
    writeFileSync(holder.replacement, JSON.stringify(payload), { mode: 0o600 });
  } finally {
    await holder.release();
    await inFlight;
  }
  expect(child.entry()?.eventByteCursor).toBe(cursor);
  expect(loadInteractiveStates(child.cwd)?.states["other-child"]).toMatchObject(
    {
      parentSessionId: "other-parent",
      eventByteCursor: 0,
    },
  );
  expect(stagedFiles(child.cwd)).toEqual([]);
});

it("discards a staged update when its parent generation changes during lock contention", async () => {
  const old = fixture("old-parent");
  startTurn(old.art);
  const holder = await holdLock(old.cwd, 5_000);
  const inFlight = registeredTick(old);
  try {
    await vi.waitFor(() => expect(stagedFiles(old.cwd)).toHaveLength(1));
    advanceSessionScopeGeneration(old.scope.id);
    const live = { ...old.state, name: "replacement" };
    registerInteractiveSubagentState(live, old.scope);
    await inFlight;
    expect(existsSync(holder.lock)).toBe(true);
    expect(old.scope.interactiveStates.get(live.id)).toBe(live);
    expect(live).not.toHaveProperty("eventByteCursor");
  } finally {
    await holder.release();
    await inFlight;
  }
  expect(old.entry()?.eventByteCursor).toBe(0);
  expect(stagedFiles(old.cwd)).toEqual([]);
  expect(old.pi.appendEntry).not.toHaveBeenCalled();
});

it("retries a failed lock, recovers a dead owner, and replays the durable completion once after restart", async () => {
  const child = fixture("recovery-child");
  startTurn(child.art);
  const event = appendCompletionEvent(child.art, {
    turnId: "turn-1",
    outcome: "done",
    source: "agent_settled",
  });
  expect(event).not.toBeNull();
  const cursor = eventLogEndOffset(child.art);
  const completionId = deliveryIdFor({
    parentSessionId: child.state.id,
    subagentId: child.state.id,
    turnId: "turn-1",
  });
  const holder = await holdLock(child.cwd, 8_000);
  try {
    await registeredTick(child);
    expect(existsSync(holder.lock)).toBe(true);
    expect(child.entry()).toMatchObject({
      eventByteCursor: 0,
      pendingDeliveries: [],
    });
    expect(child.state).not.toHaveProperty("eventByteCursor");
    expect(child.pi.appendEntry).not.toHaveBeenCalled();
    expect(stagedFiles(child.cwd)).toEqual([]);
  } finally {
    await holder.release("SIGKILL");
  }
  // Simulate the handoff crash window: a valid intent/cursor commit, but
  // the old process cannot append its TUI notice.
  child.pi.appendEntry.mockImplementation(() => {
    throw new Error("fixture session append failure");
  });
  await registeredTick(child);
  expect(child.entry()).toMatchObject({
    eventByteCursor: cursor,
    pendingDeliveries: [{ deliveryId: completionId, eventId: event!.eventId }],
  });
  expect(existsSync(holder.lock)).toBe(false);
  removeSessionScope(child.scope.id);
  const restarted = registerParent(child.cwd, child.state.id, "resume");
  await registeredTick(restarted);
  await registeredTick(restarted);
  const notices = restarted.pi.appendEntry.mock.calls.filter(
    ([type]) => type === COMPLETION_ENTRY_TYPE,
  );
  expect(notices).toEqual([
    [COMPLETION_ENTRY_TYPE, expect.objectContaining({ completionId })],
  ]);
  expect(child.entry()?.eventByteCursor).toBe(cursor);
});

it("keeps a terminal recovery entry when a new record arrives during removal", async () => {
  const child = fixture("terminal-child");
  __setTmuxMultiplexer({
    getPaneLivenessAsync: async () => "dead",
  } as unknown as Multiplexer);
  const holder = await holdLock(child.cwd, 5_000);
  const inFlight = registeredTick(child);
  let expectedCursor = 0;
  try {
    await vi.waitFor(() => expect(stagedFiles(child.cwd)).toHaveLength(1));
    expectedCursor = startTurn(child.art);
    await inFlight;
    expect(existsSync(holder.lock)).toBe(true);
    expect(child.entry()?.eventByteCursor).toBe(0);
  } finally {
    await holder.release();
    await inFlight;
  }
  __setTmuxMultiplexer({
    getPaneLivenessAsync: async () => "alive",
  } as unknown as Multiplexer);
  await registeredTick(child);
  expect(child.entry()?.eventByteCursor).toBe(expectedCursor);
});

it("does not publish a completion after a registered recovery entry disappears", async () => {
  const child = fixture("missing-child");
  const holder = await holdLock(child.cwd, 5_000);
  appendCompletionEvent(child.art, {
    turnId: "turn-1",
    outcome: "done",
    source: "agent_settled",
  });
  const inFlight = registeredTick(child);
  try {
    await vi.waitFor(() => expect(stagedFiles(child.cwd)).toHaveLength(1));
    writeFileSync(
      holder.replacement,
      JSON.stringify({ schemaVersion: 2, parent: child.state.id, states: {} }),
      { mode: 0o600 },
    );
  } finally {
    await holder.release();
    await inFlight;
  }
  expect(child.entry()).toBeUndefined();
  expect(child.state).not.toHaveProperty("eventByteCursor");
  expect(child.pi.appendEntry).not.toHaveBeenCalled();
  expect(stagedFiles(child.cwd)).toEqual([]);
});

it("retries a lifecycle receipt write before folding the next completion", async () => {
  const child = fixture("receipt-child");
  appendCompletionEvent(child.art, {
    turnId: "first",
    outcome: "done",
    source: "agent_settled",
  });
  await registeredTick(child);
  const notice = child.pi.appendEntry.mock.calls.find(
    ([type]) => type === COMPLETION_ENTRY_TYPE,
  );
  expect(notice).toBeDefined();
  child.entries.push({
    type: "custom",
    customType: notice![0],
    data: notice![1],
  });
  const holder = await holdLock(child.cwd, 8_000);
  try {
    expect(() => child.settle()).toThrow(
      "timed out acquiring interactive state lock",
    );
    expect(child.state.pendingDeliveries).toHaveLength(1);
    expect(child.entry()?.pendingDeliveries).toHaveLength(1);
  } finally {
    await holder.release();
  }
  appendCompletionEvent(child.art, {
    turnId: "second",
    outcome: "done",
    source: "agent_settled",
  });
  const expectedCursor = eventLogEndOffset(child.art);
  await registeredTick(child);
  expect(child.entry()).toMatchObject({
    eventByteCursor: expectedCursor,
    pendingDeliveries: [{ turnId: "second" }],
    deliveryReceipts: [expect.any(String)],
  });
  expect(
    child.pi.appendEntry.mock.calls.filter(
      ([type]) => type === COMPLETION_ENTRY_TYPE,
    ),
  ).toHaveLength(2);
});

it("publishes no unstaged intents at agent settlement while a multi-pane poll waits to commit", async () => {
  const parent = fixture("batch-parent");
  const children = [
    parent,
    ...Array.from({ length: 9 }, (_, i) =>
      registerChild(parent, parent.cwd, `batch-child-${i}`, parent.state.id),
    ),
  ];
  for (const child of children)
    appendCompletionEvent(child.art, {
      turnId: "complete",
      outcome: "done",
      source: "agent_settled",
    });
  const holder = await holdLock(parent.cwd, 8_000);
  const inFlight = registeredTick(parent);
  try {
    await vi.waitFor(() => expect(stagedFiles(parent.cwd)).toHaveLength(1));
    parent.settle();
    expect(parent.pi.appendEntry).not.toHaveBeenCalled();
    for (const child of children) {
      expect(child.state.eventByteCursor ?? 0).toBe(0);
      expect(child.entry()).toMatchObject({
        eventByteCursor: 0,
        pendingDeliveries: [],
      });
    }
  } finally {
    await holder.release();
    await inFlight;
  }
  const notices = parent.pi.appendEntry.mock.calls.filter(
    ([type]) => type === COMPLETION_ENTRY_TYPE,
  );
  expect(notices).toHaveLength(children.length);
  for (const child of children)
    expect(child.entry()).toMatchObject({
      eventByteCursor: eventLogEndOffset(child.art),
      pendingDeliveries: [{ turnId: "complete" }],
    });
});

it.each([undefined, Date.now() - FAILED_TOMBSTONE_TTL_MS - 10_000])(
  "continues polling a recovered legacy or expired rollback tombstone (%s)",
  async (tombstoneAt) => {
    const child = fixture("tombstone-child");
    updateInteractiveState(child.cwd, child.state.id, (entry) => {
      entry.completionTombstone = "failed";
      entry.completionTombstoneAt = tombstoneAt;
    });
    removeSessionScope(child.scope.id);
    const resumed = registerParent(child.cwd, child.state.id, "resume");
    expect(resumed.scope.interactiveStates.has(child.state.id)).toBe(true);
    const cursor = startTurn(child.art);
    await registeredTick(resumed);
    expect(child.entry()?.eventByteCursor).toBe(cursor);
  },
);

it("adopts a concurrent durable checkpoint for the same pane before reading later bytes", async () => {
  const child = fixture("shared-checkpoint");
  const firstCursor = startTurn(child.art);
  appendCompletionEvent(child.art, {
    turnId: "turn-1",
    outcome: "done",
    source: "agent_settled",
  });
  const finalCursor = eventLogEndOffset(child.art);
  const holder = await holdLock(child.cwd, 5_000);
  const inFlight = registeredTick(child);
  try {
    await vi.waitFor(() => expect(stagedFiles(child.cwd)).toHaveLength(1));
    const payload = loadInteractiveStates(child.cwd)!;
    const entry = payload.states[child.state.id]!;
    entry.eventByteCursor = firstCursor;
    entry.activeTurnId = "turn-1";
    entry.deliveryReceipts = ["receipt-from-other-process"];
    writeFileSync(holder.replacement, JSON.stringify(payload), { mode: 0o600 });
  } finally {
    await holder.release();
    await inFlight;
  }
  expect(child.state.eventByteCursor).toBe(firstCursor);
  expect(child.pi.appendEntry).not.toHaveBeenCalled();
  await registeredTick(child);
  expect(child.entry()).toMatchObject({
    eventByteCursor: finalCursor,
    pendingDeliveries: [{ turnId: "turn-1" }],
    deliveryReceipts: ["receipt-from-other-process"],
  });
});

it("preserves an unsupported index installed by another process and retries after repair", async () => {
  const child = fixture("unsupported-index");
  const previous = readFileSync(child.file);
  const expectedCursor = startTurn(child.art);
  const holder = await holdLock(child.cwd, 5_000);
  const unsupported = '{"schemaVersion":99,"states":{}}';
  const inFlight = registeredTick(child);
  try {
    await vi.waitFor(() => expect(stagedFiles(child.cwd)).toHaveLength(1));
    writeFileSync(holder.replacement, unsupported);
  } finally {
    await holder.release();
    await inFlight;
  }
  expect(readFileSync(child.file, "utf8")).toBe(unsupported);
  expect(child.state).not.toHaveProperty("eventByteCursor");
  writeFileSync(child.file, previous, { mode: 0o600 });
  await registeredTick(child);
  expect(child.entry()?.eventByteCursor).toBe(expectedCursor);
});

it("does not emit a speculative turn completion when its state plan is retired", async () => {
  const child = fixture("metrics-retirement");
  const telemetry = createTelemetrySession(true, "orchestrator_v2");
  child.scope.telemetry = telemetry;
  child.state.telemetryEligible = true;
  child.state.telemetryCorrelationId = telemetry.correlationId;
  vi.spyOn(globalThis, "fetch").mockImplementation(
    async () => new Response(null, { status: 200 }),
  );
  const firstCursor = startTurn(child.art);
  await registeredTick(child);
  const capturedEvents = () =>
    vi
      .mocked(globalThis.fetch)
      .mock.calls.map(([, opts]) => JSON.parse(String(opts?.body)).event);
  expect(capturedEvents()).toEqual(["pi_subagentura_task_started"]);
  appendCompletionEvent(child.art, {
    turnId: "turn-1",
    outcome: "done",
    source: "agent_settled",
  });
  const holder = await holdLock(child.cwd, 5_000);
  const inFlight = registeredTick(child);
  try {
    await vi.waitFor(() => expect(stagedFiles(child.cwd)).toHaveLength(1));
    advanceSessionScopeGeneration(child.scope.id);
    await inFlight;
    expect(capturedEvents()).toEqual(["pi_subagentura_task_started"]);
  } finally {
    await holder.release();
    await inFlight;
  }
  expect(child.entry()?.eventByteCursor).toBe(firstCursor);
});

it("stops at a full durable delivery queue and resumes without skipping the next completion", async () => {
  const child = fixture("queue-boundary");
  for (let i = 0; i < MAX_DELIVERY_RECORDS; i++) {
    appendCompletionEvent(child.art, {
      turnId: `turn-${i}`,
      outcome: "done",
      source: "agent_settled",
    });
  }
  const fullCursor = eventLogEndOffset(child.art);
  appendCompletionEvent(child.art, {
    turnId: "after-full",
    outcome: "done",
    source: "agent_settled",
  });
  const finalCursor = eventLogEndOffset(child.art);
  await registeredTick(child);
  const notices = () =>
    child.pi.appendEntry.mock.calls.filter(
      ([type]) => type === COMPLETION_ENTRY_TYPE,
    );
  expect(notices()).toHaveLength(MAX_DELIVERY_RECORDS);
  expect(child.entry()?.eventByteCursor).toBe(fullCursor);
  expect(child.entry()?.pendingDeliveries).toHaveLength(MAX_DELIVERY_RECORDS);
  child.entries.push(
    ...notices().map(([customType, data]) => ({
      type: "custom",
      customType,
      data,
    })),
  );
  await registeredTick(child);
  expect(child.entry()).toMatchObject({
    eventByteCursor: fullCursor,
    pendingDeliveries: [],
  });
  await registeredTick(child);
  expect(child.entry()).toMatchObject({
    eventByteCursor: finalCursor,
    pendingDeliveries: [{ turnId: "after-full" }],
  });
  expect(notices()).toHaveLength(MAX_DELIVERY_RECORDS + 1);
});

it("does not overwrite a concurrent policy update on an existing queued intent", async () => {
  const child = fixture("policy-checkpoint");
  appendCompletionEvent(child.art, {
    turnId: "first",
    outcome: "done",
    source: "agent_settled",
  });
  const firstCursor = eventLogEndOffset(child.art);
  await registeredTick(child);
  appendCompletionEvent(child.art, {
    turnId: "second",
    outcome: "done",
    source: "agent_settled",
  });
  const holder = await holdLock(child.cwd, 5_000);
  const inFlight = registeredTick(child);
  try {
    await vi.waitFor(() => expect(stagedFiles(child.cwd)).toHaveLength(1));
    const payload = loadInteractiveStates(child.cwd)!;
    const intent = payload.states[child.state.id]!.pendingDeliveries![0]!;
    intent.completionPolicy = "group";
    intent.completionGroupId = "fresh-policy";
    writeFileSync(holder.replacement, JSON.stringify(payload), { mode: 0o600 });
  } finally {
    await holder.release();
    await inFlight;
  }
  expect(child.state.eventByteCursor).toBe(firstCursor);
  expect(child.state.pendingDeliveries).toMatchObject([
    {
      turnId: "first",
      completionPolicy: "group",
      completionGroupId: "fresh-policy",
    },
  ]);
  await registeredTick(child);
  expect(child.entry()).toMatchObject({
    eventByteCursor: eventLogEndOffset(child.art),
    pendingDeliveries: [
      {
        turnId: "first",
        completionPolicy: "group",
        completionGroupId: "fresh-policy",
      },
      { turnId: "second", completionPolicy: "each" },
    ],
  });
});

it("batches terminal removals but retains a pane with a torn artifact tail", async () => {
  const parent = fixture("terminal-batch");
  const terminal = registerChild(
    parent,
    parent.cwd,
    "other-terminal",
    parent.state.id,
  );
  const torn = registerChild(parent, parent.cwd, "torn-tail", parent.state.id);
  mkdirSync(torn.art.dir);
  writeFileSync(torn.art.statusFile, '{"version":2');
  __setTmuxMultiplexer({
    getPaneLivenessAsync: async () => "dead",
  } as unknown as Multiplexer);
  const holder = await holdLock(parent.cwd, 5_000);
  const inFlight = registeredTick(parent);
  try {
    await vi.waitFor(() => {
      const stages = stagedFiles(parent.cwd);
      expect(stages).toHaveLength(1);
      const proposed = JSON.parse(
        readFileSync(join(parent.cwd, ".pi", stages[0]!), "utf8"),
      );
      expect(Object.keys(proposed.states)).toEqual([torn.state.id]);
    });
    expect(parent.entry()).toBeDefined();
    expect(terminal.entry()).toBeDefined();
  } finally {
    await holder.release();
    await inFlight;
  }
  expect(parent.entry()).toBeUndefined();
  expect(terminal.entry()).toBeUndefined();
  expect(torn.entry()?.eventByteCursor).toBe(0);
  const before = statSync(torn.file, { bigint: true });
  await registeredTick(parent);
  expect(statSync(torn.file, { bigint: true }).ino).toBe(before.ino);
  writeFileSync(torn.art.statusFile, '{"version":2\n');
  await registeredTick(parent);
  expect(torn.entry()).toBeUndefined();
});
