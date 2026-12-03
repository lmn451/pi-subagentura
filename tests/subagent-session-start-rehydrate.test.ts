/**
 * Tests for session_start integration with the rehydrate logic.
 * The session_start handler repopulates the in-memory registry
 * from the on-disk state file on specific reasons (startup, reload,
 * resume) and filters by parentSessionId.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type * as InteractiveTmuxModule from "../src/interactive-tmux";
import {
  clearSessionScopes,
  getSessionScopes,
  type SessionScope,
} from "../src/session-scope";
import { appendInteractiveState, loadInteractiveStates } from "../src/artifact";
import { sessionLedgerPath } from "../src/completion-ledger";
import {
  ORCHESTRATOR_V2_WAKE_ENTRY_TYPE,
  ORCHESTRATOR_V2_WAKE_DETAIL_KEY,
} from "../src/completion-turn";
import {
  ORCHESTRATOR_ROUTING_AUTHORITY_ENTRY_TYPE,
  createOrchestratorRoutingAuthorityEntry,
  upsertOrchestratorRoutingEntry,
  type OrchestratorRoutingEntry,
} from "../src/orchestrator-routing";
import { importFresh } from "./test-utils";
import { makeTmp } from "./subagent-rehydrate-helpers";

const { mockDebugLog } = vi.hoisted(() => ({ mockDebugLog: vi.fn() }));

vi.mock("../src/helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/helpers")>();
  return { ...actual, debugLog: mockDebugLog };
});

const ROUTED_CHILD = "0123456789abcdef";
function parentContext(
  cwd: string,
  records: readonly OrchestratorRoutingEntry[],
) {
  const branch = records.map((record) => ({
    type: "custom",
    customType: ORCHESTRATOR_ROUTING_AUTHORITY_ENTRY_TYPE,
    data: createOrchestratorRoutingAuthorityEntry(cwd, record),
  }));
  return {
    cwd,
    sessionManager: {
      getBranch: () => branch,
      getEntries: () => [],
      getSessionId: () => "rehydrate-parent",
    },
  };
}
const LEGACY_ROUTED_CHILD = "abc12345";

describe("session_start rehydrate integration", () => {
  let cwd: string;
  let scope: SessionScope;

  beforeEach(() => {
    cwd = makeTmp();
    clearSessionScopes();
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
    mockDebugLog.mockClear();
    vi.restoreAllMocks();
    vi.doUnmock("node:child_process");
    vi.doUnmock("../src/artifact");
    vi.doUnmock("../src/interactive-tmux");
  });

  async function setupExtension() {
    const api = {
      registerTool: vi.fn(),
      registerMessageRenderer: vi.fn(),
      registerFlag: vi.fn(),
      getFlag: vi.fn().mockReturnValue(false),
      sendMessage: vi.fn(),
      sendUserMessage: vi.fn(),
      on: vi.fn(),
    };
    const mod = (
      await importFresh<typeof import("../src/subagent")>("../src/subagent")
    ).default;
    mod(api as any);
    scope = getSessionScopes().find(
      (candidate) => candidate.pi === (api as unknown),
    )!;
    const startHandlers = api.on.mock.calls
      .filter(([event]) => event === "session_start")
      .map(([, handler]) => handler);
    expect(startHandlers.length).toBeGreaterThan(0);
    const startHost = async (event: unknown, ctx: unknown) => {
      for (const handler of startHandlers) await handler(event, ctx);
    };
    const registrationScope = scope;
    const startHandler = async (event: unknown, ctx: unknown) => {
      await startHost(event, ctx);
      await registrationScope.recoveryTask;
    };
    return { api, startHost, startHandler };
  }

  function registeredTool(api: any, name: string): any {
    return api.registerTool.mock.calls.find(([definition]: any[]) => {
      return definition.name === name;
    })?.[0];
  }

  function pendingLaunch(
    api: any,
    ctx: unknown,
    signal?: AbortSignal,
  ): Promise<string> {
    return registeredTool(api, "subagent_interactive")
      .execute(
        "during-recovery",
        { task: "must not launch" },
        signal,
        undefined,
        ctx,
      )
      .then(
        () => "tool ran",
        (error: unknown) => String(error),
      );
  }

  it.each([
    { reason: "new", stage: "state read" },
    { reason: "fork", stage: "state read" },
    { reason: "new", stage: "pane probe" },
    { reason: "fork", stage: "pane probe" },
  ])(
    "waits for recovery during /$reason while gated at $stage",
    async ({ reason, stage }) => {
      const id = "fresh-race-child";
      appendInteractiveState(cwd, {
        id,
        paneId: "%42",
        mux: "tmux",
        artifactDir: join(cwd, id),
        sessionFile: join(cwd, "child.jsonl"),
        parentSessionId: "rehydrate-parent",
      });
      const gate = Promise.withResolvers<void>();
      const actualArtifact = await import("../src/artifact");
      const actualMux = await import("../src/interactive-tmux");
      if (stage === "state read") {
        vi.doMock("../src/artifact", async () => ({
          ...actualArtifact,
          loadInteractiveRecoverySnapshot: vi.fn(async (path: string) => {
            await gate.promise;
            return actualArtifact.loadInteractiveRecoverySnapshot(path);
          }),
        }));
      }
      vi.doMock("../src/interactive-tmux", async () => ({
        ...actualMux,
        cancelInteractiveSubagentByState: vi.fn(() => true),
        ...(stage === "pane probe"
          ? {
              getInteractivePaneLivenessAsync: vi.fn(async () => {
                await gate.promise;
                return "dead" as const;
              }),
              buildAttachCommandsForStateAsync: vi.fn(async () => ({
                attachCommand: "unavailable",
                focusCommand: "unavailable",
              })),
            }
          : {}),
      }));
      const { api, startHost } = await setupExtension();
      const ctx = parentContext(cwd, []);
      await startHost({ type: "session_start", reason: "reload" }, ctx);
      await vi.waitFor(() => expect(scope.recoveryTask).toBeDefined());
      let shutdownFinished = false;
      const shutdownHandler = api.on.mock.calls.find(
        ([event]) => event === "session_shutdown",
      )?.[1] as (event: unknown, context: unknown) => unknown;
      const teardown = Promise.resolve(
        shutdownHandler({ type: "session_shutdown", reason }, ctx),
      ).then(() => {
        shutdownFinished = true;
      });
      await Promise.resolve();
      expect(shutdownFinished).toBe(false);
      gate.resolve();
      await teardown;
      await scope.recoveryTask;
      expect(scope.interactiveStates.has(id)).toBe(false);
    },
  );

  it("retains tracking when fresh cleanup cannot verify that a child stopped", async () => {
    const id = "unverified-stop-child";
    appendInteractiveState(cwd, {
      id,
      paneId: "%42",
      mux: "tmux",
      artifactDir: join(cwd, id),
      sessionFile: join(cwd, "child.jsonl"),
      parentSessionId: "rehydrate-parent",
    });
    const actualMux = await import("../src/interactive-tmux");
    vi.doMock("../src/interactive-tmux", async () => ({
      ...actualMux,
      cancelInteractiveSubagentByState: vi.fn(() => false),
      getInteractivePaneLivenessAsync: vi.fn(async () => "unknown" as const),
      buildAttachCommandsForStateAsync: vi.fn(async () => ({
        attachCommand: "unavailable",
        focusCommand: "unavailable",
      })),
    }));
    const { api, startHost } = await setupExtension();
    const ctx = parentContext(cwd, []);
    await startHost({ type: "session_start", reason: "reload" }, ctx);
    await scope.recoveryTask;
    const shutdown = api.on.mock.calls.find(
      ([event]) => event === "session_shutdown",
    )?.[1] as (event: unknown, context: unknown) => Promise<void>;
    await shutdown({ type: "session_shutdown", reason: "new" }, ctx);
    expect(scope.interactiveStates.has(id)).toBe(true);
    expect(loadInteractiveStates(cwd)?.states[id]).toBeDefined();
    expect(loadInteractiveStates(cwd)?.states[id]?.stopUnverified).toBe(true);
  });

  it("preserves the state file when recovery failed before owner rows were verified", async () => {
    const id = "failed-read-owner";
    appendInteractiveState(cwd, {
      id,
      paneId: "%42",
      mux: "tmux",
      artifactDir: join(cwd, id),
      sessionFile: join(cwd, "child.jsonl"),
      parentSessionId: "rehydrate-parent",
    });
    const actualArtifact = await import("../src/artifact");
    vi.doMock("../src/artifact", async () => ({
      ...actualArtifact,
      loadInteractiveRecoverySnapshot: vi.fn(async () => {
        throw new Error("state read failed");
      }),
    }));
    const { api, startHost } = await setupExtension();
    const ctx = parentContext(cwd, []);
    await startHost({ type: "session_start", reason: "reload" }, ctx);
    await scope.recoveryTask;
    expect(scope.recoveryPending).toBe(true);
    const shutdown = api.on.mock.calls.find(
      ([event]) => event === "session_shutdown",
    )?.[1] as (event: unknown, context: unknown) => unknown;
    await shutdown({ type: "session_shutdown", reason: "new" }, ctx);
    expect(loadInteractiveStates(cwd)?.states[id]).toBeDefined();
  });

  it("keeps the registered parent responsive and gates delivery and admission during a slow recovery probe", async () => {
    const id = "abc12345";
    appendInteractiveState(cwd, {
      id,
      paneId: "%42",
      mux: "tmux",
      artifactDir: join(cwd, id),
      sessionFile: join(cwd, "child.jsonl"),
      parentSessionId: "rehydrate-parent",
    });
    const slowProbe = Promise.withResolvers<"alive">();
    const probe = vi.fn(() => slowProbe.promise);
    const syncProbe = vi.fn(() => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
      return true;
    });
    vi.doMock("../src/interactive-tmux", async (importOriginal) => {
      const actual = await importOriginal<typeof InteractiveTmuxModule>();
      return {
        ...actual,
        isPaneAlive: syncProbe,
        getInteractivePaneLivenessAsync: probe,
      };
    });
    const { api, startHost } = await setupExtension();
    api.getFlag.mockImplementation((name: string) => name === "orchestratorv2");
    const wakeId = "550e8400-e29b-41d4-a716-446655440000";
    const ctx = {
      ...parentContext(cwd, []),
      ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() },
    };
    const context = {
      ...ctx,
      sessionManager: {
        ...ctx.sessionManager,
        getBranch: () => [
          {
            type: "custom",
            customType: ORCHESTRATOR_V2_WAKE_ENTRY_TYPE,
            data: { schemaVersion: 1, state: "requested", wakeId },
          },
          {
            type: "custom_message",
            details: { [ORCHESTRATOR_V2_WAKE_DETAIL_KEY]: wakeId },
          },
        ],
      },
    };
    let heartbeats = 0;
    const heartbeat = setInterval(() => heartbeats++, 5);
    await startHost({ type: "session_start", reason: "reload" }, context);
    const start = scope.recoveryTask;
    expect(scope.recoveryPending).toBe(true);
    let listing: Promise<any> | undefined;
    try {
      expect(syncProbe).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
      let listed = false;
      listing = registeredTool(api, "list_subagent_artifacts")
        .execute("list-while-recovering", {}, undefined, undefined, ctx)
        .then((value: unknown) => {
          listed = true;
          return value;
        });
      const controller = new AbortController();
      const aborted = pendingLaunch(api, ctx, controller.signal);
      const before = heartbeats;
      await vi.waitFor(() => expect(heartbeats).toBeGreaterThan(before + 2));
      expect(listed).toBe(false);
      expect(scope.workflowAdmissionClosed).toBe(true);
      expect(scope.interactiveStates.size).toBe(0);
      const input = api.on.mock.calls.find(([name]) => name === "input")?.[1];
      const beforeStart = api.on.mock.calls
        .filter(([name]) => name === "before_agent_start")
        .map(([, hook]) => hook);
      expect(input({ source: "interactive" }, ctx)).toEqual({
        action: "continue",
      });
      for (const hook of beforeStart) {
        expect(hook({ message: "human input" }, ctx)?.message).toBeUndefined();
      }
      const agentStart = api.on.mock.calls.find(
        ([name]) => name === "agent_start",
      )?.[1];
      agentStart({}, ctx);
      expect(api.sendMessage).not.toHaveBeenCalled();
      controller.abort();
      expect(await aborted).toMatch(/cancelled while waiting/);
      expect(scope.interactiveStates.size).toBe(0);
    } finally {
      clearInterval(heartbeat);
      slowProbe.resolve("alive");
      await start;
    }
    expect(scope.workflowAdmissionClosed).toBe(false);
    expect(scope.interactiveStates.get(id)?.status).toBe("running");
    expect(scope.parentStreaming).toBe(true);
    expect((await listing)?.structuredContent?.artifacts).toEqual([
      expect.objectContaining({ id }),
    ]);
    expect(api.sendMessage).not.toHaveBeenCalled();
    const settled = api.on.mock.calls.find(
      ([name]) => name === "agent_settled",
    )?.[1];
    settled({}, context);
    expect(api.sendMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        customType: "orchestratorv2-completion-wakeup",
        details: { [ORCHESTRATOR_V2_WAKE_DETAIL_KEY]: wakeId },
      }),
      expect.objectContaining({ triggerTurn: true }),
    );
  });

  it.each(["fresh replacement", "continuity replacement", "shutdown"] as const)(
    "does not publish the outgoing snapshot after a %s during a slow state read",
    async (transition) => {
      const id = "abc12345";
      appendInteractiveState(cwd, {
        id,
        paneId: "%42",
        mux: "tmux",
        artifactDir: join(cwd, id),
        sessionFile: join(cwd, "child.jsonl"),
        parentSessionId: "rehydrate-parent",
      });
      const held = Promise.withResolvers<void>();
      const heldReplacement = Promise.withResolvers<void>();
      const openState = vi
        .fn()
        .mockReturnValueOnce(held.promise)
        .mockReturnValueOnce(heldReplacement.promise);
      vi.doMock("node:fs/promises", async (importOriginal) => {
        const actual =
          await importOriginal<typeof import("node:fs/promises")>();
        return {
          ...actual,
          async open(path: string, flags: number) {
            if (path === join(cwd, ".pi", "subagentura-state.json"))
              await openState();
            return actual.open(path, flags);
          },
        };
      });
      try {
        const peerExtension = await setupExtension();
        const peer = scope;
        await peerExtension.startHandler({ reason: "new" }, { cwd });
        const ownerExtension = await setupExtension();
        const owner = scope;
        const context = parentContext(cwd, []);
        await ownerExtension.startHost({ reason: "reload" }, context);
        const start = owner.recoveryTask;
        let replacement: Promise<void> | undefined;
        try {
          await vi.waitFor(() => expect(openState).toHaveBeenCalledOnce());
          expect(owner.workflowAdmissionClosed).toBe(true);
          expect(peer.workflowAdmissionClosed).toBe(false);
          const blocked = pendingLaunch(ownerExtension.api, context);
          if (transition === "fresh replacement") {
            await ownerExtension.startHandler({ reason: "new" }, context);
          } else if (transition === "continuity replacement") {
            await ownerExtension.startHost(
              { reason: "reload" },
              {
                ...context,
                sessionManager: {
                  ...context.sessionManager,
                  getSessionId: () => "next-parent",
                },
              },
            );
            replacement = owner.recoveryTask;
            await vi.waitFor(() => expect(openState).toHaveBeenCalledTimes(2));
            expect(await blocked).toMatch(
              /parent session changed|recovery did not finish/,
            );
            held.resolve();
            await start;
            expect(owner.recoveryPending).toBe(true);
            expect(owner.workflowAdmissionClosed).toBe(true);
            expect(owner.interactiveStates.has(id)).toBe(false);
          } else {
            const stop = ownerExtension.api.on.mock.calls.find(
              ([name]) => name === "session_shutdown",
            )?.[1];
            stop({ reason: "reload" }, context);
          }
          expect(await blocked).toMatch(
            /parent session changed|recovery did not finish/,
          );
        } finally {
          held.resolve();
          heldReplacement.resolve();
          await Promise.all([start, replacement]);
        }
        expect(openState).toHaveBeenCalledTimes(
          transition === "continuity replacement" ? 2 : 1,
        );
        if (transition !== "shutdown")
          expect(owner.workflowAdmissionClosed).toBe(false);
        expect(owner.interactiveStates.has(id)).toBe(false);
        expect(peer.lifecycle).toBe("started");
        expect(ownerExtension.api.sendMessage).not.toHaveBeenCalled();
        expect(peerExtension.api.sendMessage).not.toHaveBeenCalled();
      } finally {
        vi.doUnmock("node:fs/promises");
      }
    },
  );

  it("bounds recovery retries and fails closed if receipt storage cannot be read", async () => {
    mkdirSync(join(cwd, ".pi"));
    writeFileSync(
      sessionLedgerPath(
        cwd,
        "rehydrate-parent",
        "subagentura-completion-consumed",
      ),
      "",
    );
    const readReceipts = vi.fn(() => {
      throw Object.assign(new Error("storage unavailable"), { code: "EACCES" });
    });
    vi.doMock("node:fs/promises", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs/promises")>();
      return {
        ...actual,
        async open(path: string, flags: number) {
          if (path.includes("subagentura-completion-consumed-")) readReceipts();
          return actual.open(path, flags);
        },
      };
    });
    try {
      const { api, startHost } = await setupExtension();
      const ctx = parentContext(cwd, []);
      const notify = vi.fn();
      const context = {
        ...ctx,
        ui: { notify },
        sessionManager: { ...ctx.sessionManager, getSessionDir: () => cwd },
      };
      await startHost({ type: "session_start", reason: "reload" }, context);
      const blocked = pendingLaunch(api, context);
      await scope.recoveryTask;
      expect(await blocked).toMatch(/recovery did not finish/);
      expect(scope.interactiveStates.size).toBe(0);
      expect(readReceipts).toHaveBeenCalledTimes(3);
      expect(scope.workflowAdmissionClosed).toBe(true);
      expect(scope.recoveryPending).toBe(true);
      expect(notify).toHaveBeenCalledWith(
        expect.stringMatching(/verify result receipts/),
        "warning",
      );
      expect(api.sendMessage).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("node:fs/promises");
    }
  });

  it("keeps registered tools fenced after an unexpected rehydrate exception", async () => {
    const rehydrate = vi.fn(async () => {
      throw new Error("private state read failure");
    });
    vi.doMock("../src/rehydrate", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../src/rehydrate")>()),
      rehydrateInteractiveSubagents: rehydrate,
    }));
    try {
      const { api, startHost } = await setupExtension();
      const notify = vi.fn();
      const context = {
        ...parentContext(cwd, []),
        ui: { notify, setStatus: vi.fn() },
      };
      await startHost({ reason: "reload" }, context);
      await expect(
        registeredTool(api, "list_subagent_artifacts").execute(
          "during-failed-rehydrate",
          {},
          undefined,
          undefined,
          context,
        ),
      ).rejects.toThrow(/recovery did not finish/);
      expect(rehydrate).toHaveBeenCalledOnce();
      expect(scope.recoveryPending).toBe(true);
      expect(scope.workflowAdmissionClosed).toBe(true);
      expect(scope.interactiveStates.size).toBe(0);
      expect(api.sendMessage).not.toHaveBeenCalled();
      expect(notify).toHaveBeenCalledWith(
        expect.stringMatching(/recovery failed/),
        "warning",
      );
      expect(JSON.stringify(notify.mock.calls)).not.toContain(
        "private state read failure",
      );
    } finally {
      vi.doUnmock("../src/rehydrate");
    }
  });

  it("session_start handler repopulates the registry from the on-disk state file", async () => {
    await importFresh<typeof import("../src/subagent")>("../src/subagent");
    appendInteractiveState(cwd, {
      id: "abc12345",
      paneId: "%42",
      windowName: "demo",
      mux: "tmux",
      artifactDir: join(cwd, "abc12345"),
      sessionFile: "/tmp/sess.jsonl",
    });

    const { startHandler } = await setupExtension();
    await startHandler({ type: "session_start", reason: "reload" }, { cwd });

    expect(scope.interactiveStates.has("abc12345")).toBe(true);
  });

  it("session_start handler survives a missing state file (empty registry)", async () => {
    await importFresh<typeof import("../src/subagent")>("../src/subagent");
    const { startHandler } = await setupExtension();
    await startHandler(
      { type: "session_start", reason: "startup" },
      { cwd: "/nonexistent" },
    );
    expect(scope.interactiveStates.size).toBe(0);
  });

  it.each(["startup", "reload", "resume"])(
    "keeps routing metadata visible as stale/unknown after a fresh %s lifecycle",
    async (reason) => {
      const saved = upsertOrchestratorRoutingEntry(cwd, {
        childId: ROUTED_CHILD,
        description: "Own the restart-sensitive API work",
        aliases: ["restart-api"],
        provenance: "user",
      }).records[0]!;
      const ctx = parentContext(cwd, [saved]);

      const { api, startHandler } = await setupExtension();
      await startHandler({ type: "session_start", reason }, ctx);
      const result = await registeredTool(
        api,
        "list_orchestrator_agents",
      ).execute("list-after-lifecycle", {}, undefined, undefined, ctx);

      expect(scope.interactiveStates.size).toBe(0);
      expect(result.details).toMatchObject({
        status: "ok",
        routingMetadataStatus: "loaded",
        agents: [
          {
            childId: ROUTED_CHILD,
            description: "Own the restart-sensitive API work",
            aliases: ["restart-api"],
            status: "unknown",
            liveness: "unknown",
            stale: true,
            actionable: false,
            reason: "runtime_missing",
          },
        ],
      });
    },
  );

  it("rehydrates an 8-hex child for routing list and follow-up send", async () => {
    const saved = upsertOrchestratorRoutingEntry(cwd, {
      childId: LEGACY_ROUTED_CHILD,
      description: "Own legacy interactive follow-ups",
      provenance: "user",
    }).records[0]!;
    const ctx = parentContext(cwd, [saved]);
    appendInteractiveState(cwd, {
      id: LEGACY_ROUTED_CHILD,
      paneId: "%42",
      mux: "tmux",
      artifactDir: join(cwd, LEGACY_ROUTED_CHILD),
      sessionFile: "/tmp/sess.jsonl",
      parentSessionId: "rehydrate-parent",
    });

    const mockSendCommandToPane = vi.fn();
    vi.doMock("../src/interactive-tmux", async (importOriginal) => {
      const actual = await importOriginal<typeof InteractiveTmuxModule>();
      return {
        ...actual,
        isPaneAlive: vi.fn().mockReturnValue(true),
        getInteractivePaneLivenessAsync: vi.fn().mockResolvedValue("alive"),
        sendCommandToPane: mockSendCommandToPane,
      };
    });
    const { api, startHandler } = await setupExtension();
    await startHandler({ type: "session_start", reason: "reload" }, ctx);

    const listed = await registeredTool(
      api,
      "list_orchestrator_agents",
    ).execute("list-legacy-child", {}, undefined, undefined, ctx);
    expect(listed.details).toMatchObject({
      routingMetadataStatus: "loaded",
      agents: [
        {
          childId: LEGACY_ROUTED_CHILD,
          description: "Own legacy interactive follow-ups",
          provenance: "user",
          status: "running",
          liveness: "alive",
          actionable: true,
        },
      ],
    });

    const sent = await registeredTool(
      api,
      "send_interactive_subagent_message",
    ).execute(
      "send-legacy-child",
      { id: LEGACY_ROUTED_CHILD, message: "Continue the legacy task" },
      undefined,
      undefined,
      ctx,
    );
    expect(sent.details).toMatchObject({
      id: LEGACY_ROUTED_CHILD,
      status: "sent",
    });
    expect(mockSendCommandToPane).toHaveBeenCalledOnce();
  });

  it("fails routing metadata closed without blocking runtime rehydration", async () => {
    appendInteractiveState(cwd, {
      id: "runtime-survives",
      paneId: "%42",
      mux: "tmux",
      artifactDir: join(cwd, "runtime-survives"),
      sessionFile: "/tmp/sess.jsonl",
    });
    writeFileSync(join(cwd, ".pi", "subagentura-routing.json"), "{");

    const { startHandler } = await setupExtension();
    await startHandler({ type: "session_start", reason: "reload" }, { cwd });

    expect(scope.interactiveStates.has("runtime-survives")).toBe(true);
    expect(mockDebugLog).toHaveBeenCalledWith(
      "error",
      "orchestrator_routing_recovery_failed",
      expect.objectContaining({ error: expect.any(String) }),
    );
  });

  it("session_start does NOT rehydrate on startup when session ID doesn't match", async () => {
    await importFresh<typeof import("../src/subagent")>("../src/subagent");
    // Entry from a different (old) session
    appendInteractiveState(cwd, {
      id: "from-old-session",
      paneId: "%42",
      mux: "tmux",
      artifactDir: join(cwd, "from-old-session"),
      sessionFile: "/tmp/sess.jsonl",
      parentSessionId: "session-old",
    });

    const { startHandler } = await setupExtension();
    await startHandler(
      { type: "session_start", reason: "startup" },
      {
        cwd,
        sessionManager: { getSessionId: () => "session-new" },
      },
    );

    // Registry should be empty - different session, no match
    expect(scope.interactiveStates.size).toBe(0);
  });

  it("session_start DOES rehydrate on startup when session ID matches (--session / -r)", async () => {
    await importFresh<typeof import("../src/subagent")>("../src/subagent");
    appendInteractiveState(cwd, {
      id: "from-same-session",
      paneId: "%42",
      mux: "tmux",
      artifactDir: join(cwd, "from-same-session"),
      sessionFile: "/tmp/sess.jsonl",
      parentSessionId: "session-mine",
    });

    const { startHandler } = await setupExtension();
    await startHandler(
      { type: "session_start", reason: "startup" },
      {
        cwd,
        sessionManager: { getSessionId: () => "session-mine" },
      },
    );

    // Registry should have the entry - matching session after restart with --session
    expect(scope.interactiveStates.size).toBe(1);
    expect(scope.interactiveStates.has("from-same-session")).toBe(true);
  });

  it("session_start filters by parentSessionId on reload", async () => {
    await importFresh<typeof import("../src/subagent")>("../src/subagent");
    // Entry from a DIFFERENT session
    appendInteractiveState(cwd, {
      id: "other-session-agent",
      paneId: "%99",
      mux: "tmux",
      artifactDir: join(cwd, "other-session-agent"),
      sessionFile: "/tmp/sess.jsonl",
      parentSessionId: "session-other",
    });
    // Entry from THIS session
    appendInteractiveState(cwd, {
      id: "this-session-agent",
      paneId: "%42",
      mux: "tmux",
      artifactDir: join(cwd, "this-session-agent"),
      sessionFile: "/tmp/sess.jsonl",
      parentSessionId: "session-current",
    });

    const { startHandler } = await setupExtension();
    await startHandler(
      { type: "session_start", reason: "reload" },
      {
        cwd,
        sessionManager: { getSessionId: () => "session-current" },
      },
    );

    // Only the matching entry should be rehydrated
    expect(scope.interactiveStates.size).toBe(1);
    expect(scope.interactiveStates.has("other-session-agent")).toBe(false);
    expect(scope.interactiveStates.has("this-session-agent")).toBe(true);
  });

  it("session_start does NOT rehydrate on new (explicit new session)", async () => {
    await importFresh<typeof import("../src/subagent")>("../src/subagent");
    appendInteractiveState(cwd, {
      id: "from-previous-session",
      paneId: "%42",
      mux: "tmux",
      artifactDir: join(cwd, "from-previous-session"),
      sessionFile: "/tmp/sess.jsonl",
    });

    const { startHandler } = await setupExtension();
    await startHandler({ type: "session_start", reason: "new" }, { cwd });

    // Registry should be empty - new sessions don't rehydrate old subagents
    expect(scope.interactiveStates.size).toBe(0);
  });

  it("session_start does NOT rehydrate on fork (forked session)", async () => {
    await importFresh<typeof import("../src/subagent")>("../src/subagent");
    appendInteractiveState(cwd, {
      id: "from-previous-session",
      paneId: "%42",
      mux: "tmux",
      artifactDir: join(cwd, "from-previous-session"),
      sessionFile: "/tmp/sess.jsonl",
    });

    const { startHandler } = await setupExtension();
    await startHandler({ type: "session_start", reason: "fork" }, { cwd });

    // Registry should be empty - forked sessions don't rehydrate old subagents
    expect(scope.interactiveStates.size).toBe(0);
  });

  it("session_start DOES rehydrate on resume (resumed session)", async () => {
    await importFresh<typeof import("../src/subagent")>("../src/subagent");
    appendInteractiveState(cwd, {
      id: "from-previous-session",
      paneId: "%42",
      mux: "tmux",
      artifactDir: join(cwd, "from-previous-session"),
      sessionFile: "/tmp/sess.jsonl",
    });

    const { startHandler } = await setupExtension();
    await startHandler({ type: "session_start", reason: "resume" }, { cwd });

    // Registry should have the rehydrated entry - resume preserves subagents
    expect(scope.interactiveStates.size).toBe(1);
    expect(scope.interactiveStates.has("from-previous-session")).toBe(true);
  });

  it("session_start DOES rehydrate on reload (reloaded session)", async () => {
    await importFresh<typeof import("../src/subagent")>("../src/subagent");
    appendInteractiveState(cwd, {
      id: "from-previous-session",
      paneId: "%42",
      mux: "tmux",
      artifactDir: join(cwd, "from-previous-session"),
      sessionFile: "/tmp/sess.jsonl",
    });

    const { startHandler } = await setupExtension();
    await startHandler({ type: "session_start", reason: "reload" }, { cwd });

    // Registry should have the rehydrated entry - reload preserves subagents
    expect(scope.interactiveStates.size).toBe(1);
    expect(scope.interactiveStates.has("from-previous-session")).toBe(true);
  });
});
