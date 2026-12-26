import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionUIContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  appendEvent,
  artifactPath,
  readEventRecords,
  readEvents,
  type SubagentEvent,
} from "../src/artifact";
import type { InteractiveSubagentState } from "../src/interactive-tmux";
import { __setTmuxMultiplexer, type Multiplexer } from "../src/multiplexer";
import { pollArtifactChanges } from "../src/artifact-poller";
import {
  clearSessionScopes,
  registerSessionScope,
  sessionOwner,
} from "../src/session-scope";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true });
  clearSessionScopes();
  __setTmuxMultiplexer(undefined);
});

function setup(
  options: {
    sessionId?: string;
    appendUsage?: boolean;
    workflowOwned?: boolean;
    sessionFile?: string;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "subagentura-parent-usage-"));
  roots.push(root);
  const art = artifactPath(root, "child-usage");
  const entries: SessionEntry[] = [];
  const appendUsage = vi.fn((record: unknown) => {
    entries.push({
      type: "usage",
      id: `usage-${entries.length}`,
      parentId: null,
      timestamp: new Date(0).toISOString(),
      ...(record as object),
    } as SessionEntry);
  });
  const pi = {
    ...(options.appendUsage === false ? {} : { appendUsage }),
    appendEntry: vi.fn(),
    registerEntryRenderer: vi.fn(),
    sendMessage: vi.fn(),
  };
  const ui = {
    notify: vi.fn(),
    setStatus: vi.fn(),
    setWidget: vi.fn(),
  };
  const scope = registerSessionScope({
    id: 901,
    generation: 1,
    lifecycle: "started",
    pi: pi as unknown as ExtensionAPI,
    ui: ui as unknown as ExtensionUIContext,
    sessionManager: {
      getSessionId: () => options.sessionId ?? "parent-session",
      getEntries: () => entries,
    },
  });
  const state = {
    id: art.id,
    name: "child",
    task: "",
    paneId: "%1",
    mux: "tmux",
    sessionFile: options.sessionFile ?? "",
    cwd: root,
    startedAt: 0,
    status: "idle",
    attachCommand: "",
    selectPaneCommand: "",
    launchScriptFile: "",
    artifactDir: art.dir,
    ...(options.workflowOwned
      ? { completionOwner: "workflow", usageParentSessionId: "parent-session" }
      : { parentSessionId: "parent-session" }),
    pendingDeliveries: [],
    deliveryReceipts: [],
    eventByteCursor: 0,
    completionPolicy: "each",
  } as InteractiveSubagentState;
  scope.interactiveStates.set(state.id, state);
  const mux = {
    getPaneLiveness: () => "alive",
    getPaneLivenessAsync: async () => "alive",
  } satisfies Pick<Multiplexer, "getPaneLiveness" | "getPaneLivenessAsync">;
  __setTmuxMultiplexer(mux as unknown as Multiplexer);
  return { art, appendUsage, entries, pi, scope, state };
}

function appendTurnStarted(
  art: ReturnType<typeof artifactPath>,
  turnId = "pi-user-entry-1",
) {
  appendEvent(art, {
    version: 2,
    eventId: `start-${turnId}`,
    turnId,
    ts: 1,
    type: "turn_started",
    status: "running",
  });
}

function appendUsageSample(art: ReturnType<typeof artifactPath>) {
  const event: SubagentEvent = {
    version: 2,
    eventId: "usage-event-1",
    turnId: "pi-user-entry-1",
    ts: 10,
    type: "usage_settled",
    sample: {
      callId: "child-session:assistant-entry-1",
      provider: "openai",
      model: "test-model",
      usage: {
        input: 11,
        output: 7,
        cacheRead: 2,
        cacheWrite: 1,
        totalTokens: 21,
        cost: {
          input: 0.1,
          output: 0.2,
          cacheRead: 0,
          cacheWrite: 0,
          total: 0.3,
        },
      },
    },
  };
  appendEvent(art, event);
}

it("credits matching standalone usage once and deduplicates a cursor replay", async () => {
  const { art, appendUsage, entries, pi, scope, state } = setup();
  appendTurnStarted(art);
  appendUsageSample(art);

  await pollArtifactChanges(pi as unknown as ExtensionAPI, sessionOwner(scope));
  expect(appendUsage).toHaveBeenCalledOnce();
  expect(appendUsage).toHaveBeenCalledWith({
    kind: "subagent",
    note: "pi-subagentura:child-usage:child-session:assistant-entry-1",
    provider: "openai",
    model: "test-model",
    usage: expect.objectContaining({ input: 11, output: 7, totalTokens: 21 }),
  });
  expect(entries).toHaveLength(1);
  expect(readEvents(art)).toHaveLength(2);
  expect(readEventRecords(art)).toHaveLength(2);

  state.eventByteCursor = 0;
  await pollArtifactChanges(pi as unknown as ExtensionAPI, sessionOwner(scope));
  state.eventByteCursor = 0;
  await pollArtifactChanges(pi as unknown as ExtensionAPI, sessionOwner(scope));
  expect(appendUsage).toHaveBeenCalledOnce();
});

it("retries an uncredited usage checkpoint after the parent write fails", async () => {
  const { art, appendUsage, entries, pi, scope } = setup();
  appendTurnStarted(art);
  appendUsageSample(art);
  appendUsage.mockImplementationOnce(() => {
    throw new Error("temporary write failure");
  });

  await pollArtifactChanges(pi as unknown as ExtensionAPI, sessionOwner(scope));
  expect(entries).toHaveLength(0);
  await pollArtifactChanges(pi as unknown as ExtensionAPI, sessionOwner(scope));
  await pollArtifactChanges(pi as unknown as ExtensionAPI, sessionOwner(scope));
  expect(entries).toHaveLength(1);
  expect(appendUsage).toHaveBeenCalledTimes(2);
});

it("delivers completion and exit once while usage writes keep failing", async () => {
  const { art, appendUsage, entries, pi, scope, state } = setup();
  const poll = () =>
    pollArtifactChanges(pi as unknown as ExtensionAPI, sessionOwner(scope));
  pi.appendEntry.mockImplementation((customType, data) => {
    entries.push({
      type: "custom",
      customType,
      data,
      id: "receipt",
      parentId: null,
      timestamp: new Date(0).toISOString(),
    });
  });
  const usageEntries = () => entries.filter((entry) => entry.type === "usage");
  const fail = () => {
    throw new Error("usage unavailable");
  };
  appendUsage.mockImplementationOnce(fail).mockImplementationOnce(fail);
  appendTurnStarted(art);
  appendUsageSample(art);
  const base = {
    version: 2,
    turnId: "pi-user-entry-1",
    status: "done",
    exitCode: 0,
  } as const;
  appendEvent(art, {
    ...base,
    type: "completion",
    eventId: "complete",
    ts: 11,
    outcome: "done",
    source: "agent_settled",
  });
  appendEvent(art, {
    ...base,
    type: "process_exited",
    eventId: "exit",
    ts: 12,
  });
  await poll();
  expect(state.status).toBe("exited");
  expect(state.lifecycle?.completionOutcome).toBe("done");
  expect(state.eventByteCursor).toBe(readEventRecords(art).at(-1)?.endOffset);
  await poll();
  expect(usageEntries()).toHaveLength(0);
  expect(state.deliveryReceipts).toHaveLength(1);
  await poll();
  await poll();
  expect(usageEntries()).toHaveLength(1);
  expect(appendUsage).toHaveBeenCalledTimes(3);
  expect(pi.appendEntry).toHaveBeenCalledOnce();
  expect(state.deliveryReceipts).toHaveLength(1);
});

it("does not credit usage to a different live parent session", async () => {
  const { art, appendUsage, pi, scope, state } = setup({
    sessionId: "replacement-session",
  });
  appendTurnStarted(art);
  appendUsageSample(art);

  await pollArtifactChanges(pi as unknown as ExtensionAPI, sessionOwner(scope));

  expect(appendUsage).not.toHaveBeenCalled();
  expect(state.eventByteCursor).toBeGreaterThan(0);
  expect(pi.appendEntry).not.toHaveBeenCalled();
});

it("ignores usage detached from the lifecycle's current turn", async () => {
  const { art, appendUsage, pi, scope, state } = setup();
  appendTurnStarted(art, "another-turn");
  appendUsageSample(art);

  await pollArtifactChanges(pi as unknown as ExtensionAPI, sessionOwner(scope));

  expect(appendUsage).not.toHaveBeenCalled();
  expect(state.eventByteCursor).toBeGreaterThan(0);
});

it("credits workflow-owned interactive usage to its exact workflow parent", async () => {
  const { art, appendUsage, pi, scope } = setup({ workflowOwned: true });
  appendTurnStarted(art);
  appendUsageSample(art);

  await pollArtifactChanges(pi as unknown as ExtensionAPI, sessionOwner(scope));

  expect(appendUsage).toHaveBeenCalledOnce();
  expect(pi.appendEntry).not.toHaveBeenCalled();
  expect(pi.sendMessage).not.toHaveBeenCalled();
});

it.each(["matching", "stale"] as const)(
  "recovers closed-child usage for a %s turn only",
  async (turn) => {
    const root = mkdtempSync(join(tmpdir(), "subagentura-closed-child-"));
    roots.push(root);
    const sessionFile = join(root, "child-session.jsonl");
    const makeAssistant = (id: string, input: number) => ({
      id,
      type: "message",
      message: {
        role: "assistant",
        provider: "openai",
        model: "test-model",
        usage: {
          input,
          output: 3,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: input + 3,
          cost: {
            input: 0.1,
            output: 0.1,
            cacheRead: 0,
            cacheWrite: 0,
            total: 0.2,
          },
        },
      },
    });
    writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: "session", id: "child-session" }),
        JSON.stringify({
          id: "pi-user-entry-1",
          type: "message",
          message: { role: "user" },
        }),
        JSON.stringify(makeAssistant("assistant-checkpointed", 11)),
        JSON.stringify({
          type: "usage",
          kind: "subagent",
          note: "descendant-usage",
          usage: { input: 100 },
        }),
        JSON.stringify(makeAssistant("assistant-uncheckpointed", 17)),
        ...(turn === "stale"
          ? [
              JSON.stringify({
                id: "later-user",
                type: "message",
                message: { role: "user" },
              }),
            ]
          : []),
        "",
      ].join("\n"),
    );
    const { art, appendUsage, pi, scope, state } = setup({ sessionFile });
    appendTurnStarted(art);
    appendEvent(art, {
      version: 2,
      eventId: "usage-checkpoint",
      turnId: "pi-user-entry-1",
      ts: 10,
      type: "usage_settled",
      sample: {
        callId: "child-session:assistant-checkpointed",
        provider: "openai",
        model: "test-model",
        usage: {
          input: 11,
          output: 3,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 14,
          cost: {
            input: 0.1,
            output: 0.1,
            cacheRead: 0,
            cacheWrite: 0,
            total: 0.2,
          },
        },
      },
    });

    await pollArtifactChanges(
      pi as unknown as ExtensionAPI,
      sessionOwner(scope),
    );
    expect(appendUsage).toHaveBeenCalledOnce();
    appendEvent(art, {
      version: 2,
      eventId: "process-exit",
      turnId: "pi-user-entry-1",
      ts: 20,
      type: "process_exited",
      status: "error",
      exitCode: 137,
      terminationReason: "signal",
      signal: "SIGKILL",
    });
    if (turn === "stale") {
      await pollArtifactChanges(
        pi as unknown as ExtensionAPI,
        sessionOwner(scope),
      );
      expect(appendUsage).toHaveBeenCalledOnce();
      return;
    }
    appendUsage.mockImplementationOnce(() => {
      throw new Error("temporary recovery write failure");
    });
    await pollArtifactChanges(
      pi as unknown as ExtensionAPI,
      sessionOwner(scope),
    );
    await pollArtifactChanges(
      pi as unknown as ExtensionAPI,
      sessionOwner(scope),
    );
    await pollArtifactChanges(
      pi as unknown as ExtensionAPI,
      sessionOwner(scope),
    );
    expect(appendUsage).toHaveBeenCalledTimes(3);
    expect(appendUsage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: "subagent",
        note: "pi-subagentura:child-usage:child-session:assistant-uncheckpointed",
        provider: "openai",
        model: "test-model",
        usage: expect.objectContaining({ input: 17, totalTokens: 20 }),
      }),
    );
    expect(state.eventByteCursor).toBeGreaterThan(0);
  },
);

it("consumes usage events without writes on Pi versions without appendUsage", async () => {
  const { art, pi, scope, state } = setup({ appendUsage: false });
  appendTurnStarted(art);
  appendUsageSample(art);

  await pollArtifactChanges(pi as unknown as ExtensionAPI, sessionOwner(scope));

  expect(state.eventByteCursor).toBeGreaterThan(0);
  expect(state.activeTurnId).toBe("pi-user-entry-1");
  expect(state.pendingDeliveries).toEqual([]);
  expect(pi.appendEntry).not.toHaveBeenCalled();
  expect(pi.sendMessage).not.toHaveBeenCalled();
});
