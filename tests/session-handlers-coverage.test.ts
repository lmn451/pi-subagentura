import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  registerInProcessJob,
  type JobState,
  type SubagentResult,
} from "../src/helpers";
import {
  registerInteractiveSubagentState,
  type InteractiveSubagentState,
} from "../src/interactive-tmux";
import { registerSessionHandlers } from "../src/session-handlers";
import {
  ORCHESTRATOR_V2_WAKE_DETAIL_KEY,
  ORCHESTRATOR_V2_WAKE_ENTRY_TYPE,
  sendCompletionTurn,
} from "../src/completion-turn";
import {
  LINEAGE_BOOTSTRAP_ENV,
  acquireRuntimeSpawnTreeContext,
  createDescendantSpawnTreeContext,
  createRootSpawnTreeContext,
  resetRuntimeSpawnTreeContextForTests,
  writeLineageBootstrap,
  type ParsedSpawnTreeContext,
} from "../src/spawn-tree-context";
import {
  cancelWorkflowJob,
  startWorkflowJob,
  workflowJobRegistry,
  type WorkflowJobState,
} from "../src/workflow-jobs";
import {
  appendInteractiveState,
  appendEvent,
  artifactPath,
  eventLogEndOffset,
  getPersistedTelemetrySession,
  loadInteractiveStates,
  updatePersistedTelemetrySession,
} from "../src/artifact";
import { __setTmuxMultiplexer } from "../src/multiplexer";
import {
  pollArtifactChanges,
  updateRunningSubagentFooter,
} from "../src/artifact-poller";
import {
  advanceSessionScopeGeneration,
  clearSessionScopes,
  getSessionScopes,
  isSessionOwnerLive,
  sessionOwner,
  type SessionScope,
} from "../src/session-scope";
import { publishCompletion } from "../src/completion-coordinator";
import {
  createTelemetrySession,
  TELEMETRY_ORIGIN_ENV,
  type TelemetryPayload,
} from "../src/telemetry";
const originalTelemetryOrigin = process.env[TELEMETRY_ORIGIN_ENV];

function successfulWorkflowAgentResult(output: string): SubagentResult {
  return {
    isError: false,
    output,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
      turns: 0,
    },
  };
}

async function drainWorkflowJob(
  job: WorkflowJobState | undefined,
): Promise<void> {
  if (!job) return;
  if (job.status === "running") cancelWorkflowJob(job, "explicit_cancel");
  try {
    await job.promise;
  } catch {
    /* Expected when draining a canceled job. */
  }
  workflowJobRegistry.delete(job.id);
}

interface HandlerRegistration {
  handlers: Map<string, Function[]>;
  pi: any;
  sessionScope: SessionScope;
}

type TelemetryResolver = Parameters<typeof registerSessionHandlers>[3];

function registerHandlers(
  initialSpawnTreeContext?: ParsedSpawnTreeContext,
  allowRootLineage = true,
  orchestratorFlag: "orchestrator" | "orchestratorv2" = "orchestratorv2",
  /**
   * `isTelemetryEnabled` is unconditionally false under vitest, so the enabled
   * branches of session_start are unreachable without this injection seam.
   */
  telemetryEnabled?: boolean,
  telemetryResolver?: TelemetryResolver,
): HandlerRegistration {
  const handlers = new Map<string, Function[]>();
  const pi = {
    on: vi.fn((name: string, handler: Function) => {
      const registered = handlers.get(name) ?? [];
      registered.push(handler);
      handlers.set(name, registered);
    }),
    appendEntry: vi.fn(),
    getFlag: vi.fn((name: string) =>
      name === orchestratorFlag ? true : undefined,
    ),
    sendMessage: vi.fn(),
    sendUserMessage: vi.fn(),
  };
  const sessionScope = registerSessionHandlers(
    pi as any,
    initialSpawnTreeContext,
    allowRootLineage,
    telemetryResolver ??
      (telemetryEnabled === undefined ? undefined : () => telemetryEnabled),
  );
  return { handlers, pi, sessionScope };
}

function startSession(
  registration: HandlerRegistration,
  root: string,
  sessionId: string,
  ui = { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() },
  reason = "startup",
) {
  const sessionManager = {
    getSessionId: () => sessionId,
    getEntries: () => [],
    getBranch: () => [],
  };
  const ctx = { cwd: root, ui, sessionManager };
  registration.handlers.get("session_start")![0]({ reason }, ctx);
  return ctx;
}

function ownedJob(scope: SessionScope, id: string) {
  const abort = vi.fn().mockResolvedValue(undefined);
  // The lifecycle path only calls abort; constructing a real AgentSession would
  // replace this unit boundary with the entire Pi runtime.
  const session = { abort } as unknown as JobState["session"];
  const job = {
    id,
    status: "running",
    session,
    startedAt: Date.now(),
    promise: new Promise<never>(() => {}),
    liveStatus: {
      turn: 0,
      output: "",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
        turns: 0,
      },
    },
    deliveryOwner: {
      pi: scope.pi,
      sessionScopeId: scope.id,
      sessionScopeGeneration: scope.generation,
    },
  } satisfies JobState;
  registerInProcessJob(job, sessionOwner(scope));
  return { job, abort };
}

function ownedWorkflow(scope: SessionScope, id: string) {
  const abort = new AbortController();
  const workflow = {
    id,
    status: "running",
    abort,
    parentSessionOwner: sessionOwner(scope),
  } as any;
  workflowJobRegistry.set(id, workflow);
  return { workflow, abort };
}

function ownedInteractive(
  scope: SessionScope,
  root: string,
  id: string,
  sessionId: string,
): InteractiveSubagentState {
  const state = {
    id,
    name: id,
    task: `${id} task`,
    paneId: `%${id}`,
    cwd: root,
    artifactDir: join(root, id),
    sessionFile: join(root, `${id}.jsonl`),
    startedAt: Date.now(),
    mux: "tmux",
    status: "exited",
    parentSessionId: sessionId,
    sessionOwner: sessionOwner(scope),
    attachCommand: "",
    selectPaneCommand: "",
    launchScriptFile: "",
  } as InteractiveSubagentState;
  registerInteractiveSubagentState(state, scope);
  return state;
}

describe("session handler lifecycle callbacks", () => {
  let root: string;

  beforeEach(() => {
    vi.useFakeTimers();
    root = mkdtempSync(join(tmpdir(), "pi-subagentura-session-handlers-"));
    workflowJobRegistry.clear();
    clearSessionScopes();
    const globalState = globalThis as any;
    globalState.__piSubagenturaInteractivePollerHandle = undefined;
    delete process.env[TELEMETRY_ORIGIN_ENV];
  });

  afterEach(() => {
    const handle = (globalThis as any).__piSubagenturaInteractivePollerHandle;
    clearInterval(handle);
    vi.unstubAllGlobals();
    vi.useRealTimers();
    workflowJobRegistry.clear();
    clearSessionScopes();
    __setTmuxMultiplexer(undefined);
    resetRuntimeSpawnTreeContextForTests();
    if (originalTelemetryOrigin === undefined) {
      delete process.env[TELEMETRY_ORIGIN_ENV];
    } else {
      process.env[TELEMETRY_ORIGIN_ENV] = originalTelemetryOrigin;
    }
    delete process.env[LINEAGE_BOOTSTRAP_ENV];
    rmSync(root, { recursive: true, force: true });
  });

  it("creates root lineage context from session_start without ambient lineage", () => {
    const registration = registerHandlers();

    startSession(registration, root, "session-a");

    expect(registration.sessionScope.spawnTreeContext).toMatchObject({
      role: "root",
      rootId: "session-a",
      depth: 0,
    });
  });

  it("passes session cwd and warning reporter to the telemetry resolver", () => {
    const resolver: TelemetryResolver = (_pi, _storageOptions, onInvalid) => {
      onInvalid?.("invalid telemetry");
      return false;
    };
    const resolverSpy = vi.fn(resolver);
    const registration = registerHandlers(
      undefined,
      true,
      "orchestratorv2",
      undefined,
      resolverSpy,
    );
    const ui = { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() };

    startSession(registration, root, "session-a", ui);

    expect(resolverSpy).toHaveBeenCalledWith(
      registration.pi,
      { cwd: root },
      expect.any(Function),
    );
    expect(ui.notify).toHaveBeenCalledWith("invalid telemetry", "warning");
  });

  it("uses Pi UI prompt events to defer completion delivery", async () => {
    const registration = registerHandlers();
    const ctx = startSession(registration, root, "session-a");
    const promptStart = registration.handlers.get("ui_prompt_start")?.[0];
    const promptEnd = registration.handlers.get("ui_prompt_end")?.[0];
    expect(promptStart).toBeTypeOf("function");
    expect(promptEnd).toBeTypeOf("function");

    promptStart!(
      {
        type: "ui_prompt_start",
        reason: "ui_prompt",
        kind: "input",
      },
      ctx,
    );
    expect(registration.sessionScope.uiPromptActive).toBe(true);

    publishCompletion(
      {
        schemaVersion: 1,
        completionId: "ui-prompt-event",
        source: "in-process",
        sourceId: "ui-prompt-event",
        label: "UI prompt event",
        status: "done",
        policy: "each",
        references: [{ label: "result", value: "job" }],
        completedAt: 1,
      },
      sessionOwner(registration.sessionScope),
    );
    await Promise.resolve();
    expect(registration.pi.sendMessage).not.toHaveBeenCalled();

    promptEnd!(
      {
        type: "ui_prompt_end",
        reason: "ui_prompt",
        kind: "input",
      },
      ctx,
    );
    await Promise.resolve();
    expect(registration.sessionScope.uiPromptActive).toBe(false);
    expect(registration.pi.sendMessage).toHaveBeenCalled();
  });

  it.each(["reload", "resume"] as const)(
    "preserves one telemetry session across %s without another root start",
    (reason) => {
      const registration = registerHandlers();
      const ctx = startSession(registration, root, "session-a");
      const initialId = registration.sessionScope.telemetry?.correlationId;

      registration.handlers.get("session_start")![0]({ reason }, ctx);

      expect(registration.sessionScope.telemetry?.correlationId).toBe(
        initialId,
      );
      expect(registration.sessionScope.telemetry?.mode).toBe("orchestrator_v2");
    },
  );

  it("emits session_started once across continuity lifecycle hooks", () => {
    const previous = {
      VITEST: process.env.VITEST,
      CI: process.env.CI,
      NODE_ENV: process.env.NODE_ENV,
    };
    delete process.env.VITEST;
    delete process.env.CI;
    delete process.env.NODE_ENV;
    const captures: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        captures.push(JSON.parse(String(init.body)).event);
        return new Response(null, { status: 200 });
      }),
    );
    try {
      const registration = registerHandlers(
        undefined,
        true,
        "orchestratorv2",
        true,
      );
      const ctx = startSession(registration, root, "session-a");
      registration.handlers.get("session_start")![0]({ reason: "reload" }, ctx);
      registration.handlers.get("session_start")![0]({ reason: "resume" }, ctx);

      expect(
        captures.filter((event) => event === "pi_subagentura_session_started"),
      ).toHaveLength(1);
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      vi.unstubAllGlobals();
    }
  });

  describe("with telemetry enabled", () => {
    let captured: Array<Record<string, any>>;

    beforeEach(() => {
      captured = [];
      // These tests deliberately take the enabled path, so the transport has to
      // be stubbed or the suite would post to the real endpoint.
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init: RequestInit) => {
          captured.push(JSON.parse(String(init.body)));
          return new Response(null, { status: 200 });
        }),
      );
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("reports the session start against the persisted correlation", () => {
      const registration = registerHandlers(
        undefined,
        true,
        "orchestratorv2",
        true,
      );

      startSession(registration, root, "session-a");

      expect(captured.map(({ event }) => event)).toEqual([
        "pi_subagentura_session_started",
        "pi_subagentura_session_recovered",
      ]);
      expect(captured[0]).toMatchObject({
        event: "pi_subagentura_session_started",
        distinct_id: loadInteractiveStates(root)?.telemetry?.correlationId,
        properties: { mode: "orchestrator_v2" },
      });
      expect(captured[1]).toMatchObject({
        event: "pi_subagentura_session_recovered",
        properties: {
          reason: "startup",
          total_count: 0,
          alive_count: 0,
          terminal_count: 0,
          unknown_count: 0,
        },
      });
    });

    it("resumes a later parent's root and active-turn attribution after both parents quit", async () => {
      const first = registerHandlers(undefined, true, "orchestratorv2", true);
      const second = registerHandlers(undefined, true, "orchestratorv2", true);
      const firstCtx = startSession(first, root, "parent-a");
      const secondCtx = startSession(second, root, "parent-b");
      const correlationId = second.sessionScope.telemetry!.correlationId;
      expect(correlationId).not.toBe(
        first.sessionScope.telemetry?.correlationId,
      );
      const art = artifactPath(root, "peer-child");
      appendEvent(art, {
        version: 2,
        eventId: "peer-start",
        turnId: "peer-turn",
        ts: 1_000,
        type: "turn_started",
        status: "running",
      });
      appendInteractiveState(root, {
        id: art.id,
        paneId: "%42",
        mux: "tmux",
        artifactDir: art.dir,
        sessionFile: join(root, "peer.jsonl"),
        parentSessionId: "parent-b",
        eventByteCursor: eventLogEndOffset(art),
        activeTurnId: "peer-turn",
        telemetry: {
          correlationId,
          invocationSource: "interactive",
          mux: "tmux",
          async: true,
          depthBucket: "1",
          completionPolicy: "each",
          model: "default",
          activeTurnId: "peer-turn",
          turnStartedAt: 1_000,
        },
      });
      const before = loadInteractiveStates(root);
      const optedOut = registerHandlers(
        undefined,
        true,
        "orchestratorv2",
        false,
      );
      startSession(optedOut, root, "parent-c");
      expect(loadInteractiveStates(root)).toEqual(before);
      expect(optedOut.sessionScope.spawnTreeContext).not.toHaveProperty(
        "telemetrySessionId",
      );
      first.handlers.get("session_shutdown")![0]({ reason: "quit" }, firstCtx);
      second.handlers.get("session_shutdown")![0](
        { reason: "quit" },
        secondCtx,
      );

      __setTmuxMultiplexer({
        getPaneLiveness: () => "alive",
        getPaneLivenessAsync: async () => "alive",
      } as any);
      const resumed = registerHandlers(undefined, true, "orchestratorv2", true);
      startSession(resumed, root, "parent-b", undefined, "resume");
      expect
        .soft(resumed.sessionScope.telemetry?.correlationId)
        .toBe(correlationId);
      expect
        .soft(resumed.sessionScope.interactiveStates.get(art.id))
        .toMatchObject({
          telemetryEligible: true,
          telemetryActiveTurnId: "peer-turn",
        });
      appendEvent(art, {
        version: 2,
        eventId: "peer-done",
        turnId: "peer-turn",
        ts: 2_000,
        type: "completion",
        source: "explicit",
        status: "done",
        outcome: "done",
      });
      await pollArtifactChanges(resumed.pi, sessionOwner(resumed.sessionScope));

      expect
        .soft(
          captured.filter(
            ({ event }) => event === "pi_subagentura_session_started",
          ),
        )
        .toHaveLength(2);
      expect(
        captured.filter(
          ({ event }) => event === "pi_subagentura_task_completed",
        ),
      ).toEqual([
        expect.objectContaining({
          distinct_id: correlationId,
          properties: expect.objectContaining({
            unit: "turn",
            status: "success",
          }),
        }),
      ]);
    });

    it("uses the incoming parent's correlation when resuming in the same process", () => {
      const first = registerHandlers(undefined, true, "orchestratorv2", true);
      const second = registerHandlers(undefined, true, "orchestratorv2", true);
      startSession(first, root, "parent-a");
      startSession(second, root, "parent-b");
      const secondId = second.sessionScope.telemetry?.correlationId;

      startSession(first, root, "parent-b", undefined, "resume");

      expect(first.sessionScope.telemetry?.correlationId).toBe(secondId);
    });

    it("persists the correlation id and its owning session", () => {
      const registration = registerHandlers(
        undefined,
        true,
        "orchestratorv2",
        true,
      );

      startSession(registration, root, "session-a");

      const correlationId = registration.sessionScope.telemetry?.correlationId;
      expect(correlationId).toMatch(/^[0-9a-f-]{36}$/);
      expect(loadInteractiveStates(root)).toMatchObject({
        parent: "session-a",
        telemetry: { correlationId, mode: "orchestrator_v2" },
      });
    });
    it("restores persisted traffic origin unless an explicit current marker overrides it", () => {
      process.env[TELEMETRY_ORIGIN_ENV] = " Usage ";
      const initial = registerHandlers(undefined, true, "orchestratorv2", true);
      startSession(initial, root, "session-a");
      const correlationId = initial.sessionScope.telemetry?.correlationId;
      expect(initial.sessionScope.telemetry?.trafficOrigin).toBe("usage");
      expect(loadInteractiveStates(root)?.telemetry?.trafficOrigin).toBe(
        "usage",
      );
      expect(initial.sessionScope.spawnTreeContext?.telemetryOrigin).toBe(
        "usage",
      );

      delete process.env[TELEMETRY_ORIGIN_ENV];
      const restored = registerHandlers(
        undefined,
        true,
        "orchestratorv2",
        true,
      );
      startSession(restored, root, "session-a");
      expect(restored.sessionScope.telemetry?.correlationId).toBe(
        correlationId,
      );
      expect(restored.sessionScope.telemetry?.trafficOrigin).toBe("usage");
      process.env[TELEMETRY_ORIGIN_ENV] = "";
      const empty = registerHandlers(undefined, true, "orchestratorv2", true);
      startSession(empty, root, "session-a");
      expect(empty.sessionScope.telemetry?.trafficOrigin).toBe("unknown");
      expect(loadInteractiveStates(root)?.telemetry?.trafficOrigin).toBe(
        "unknown",
      );

      process.env[TELEMETRY_ORIGIN_ENV] = "development";
      const overridden = registerHandlers(
        undefined,
        true,
        "orchestratorv2",
        true,
      );
      startSession(overridden, root, "session-a");
      expect(overridden.sessionScope.telemetry?.correlationId).toBe(
        correlationId,
      );
      expect(overridden.sessionScope.telemetry?.trafficOrigin).toBe(
        "development",
      );

      process.env[TELEMETRY_ORIGIN_ENV] = "private origin";
      const invalid = registerHandlers(undefined, true, "orchestratorv2", true);
      startSession(invalid, root, "session-a");
      expect(invalid.sessionScope.telemetry?.trafficOrigin).toBe("unknown");
      expect(loadInteractiveStates(root)?.telemetry?.trafficOrigin).toBe(
        "unknown",
      );
    });

    it("reports recovery failures without sending exception text or stopping startup", () => {
      const registration = registerHandlers(
        undefined,
        true,
        "orchestratorv2",
        true,
      );
      const ctx = startSession(registration, root, "session-a");
      ctx.sessionManager.getEntries = () => {
        throw new Error("private state /home/customer");
      };
      ctx.sessionManager.getBranch = () => {
        throw new Error("private branch /home/customer");
      };
      captured.length = 0;
      expect(() =>
        registration.handlers.get("session_start")![0](
          { reason: "reload" },
          ctx,
        ),
      ).not.toThrow();
      expect(
        captured
          .filter((p) => p.event === "pi_subagentura_session_setup_failed")
          .map((p) => p.properties.failure_stage),
      ).toEqual(["state_recovery", "wake_recovery"]);
      expect(registration.sessionScope.lifecycle).toBe("started");
      expect(JSON.stringify(captured)).not.toMatch(/private|customer/);
    });

    it("hands the same correlation to the root lineage bootstrap", () => {
      const registration = registerHandlers(
        undefined,
        true,
        "orchestratorv2",
        true,
      );

      startSession(registration, root, "session-a");

      // The root's children inherit correlation only through this context, so
      // a mismatch here silently splits one logical session into two.
      expect(registration.sessionScope.spawnTreeContext).toMatchObject({
        role: "root",
        rootId: "session-a",
        telemetrySessionId:
          registration.sessionScope.telemetry?.correlationId ?? "missing",
        telemetryMode: "orchestrator_v2",
      });
    });

    it.each(["reload", "resume"] as const)(
      "reuses the persisted correlation across %s",
      (reason) => {
        const registration = registerHandlers(
          undefined,
          true,
          "orchestratorv2",
          true,
        );
        const ctx = startSession(registration, root, "session-a");
        const initial = registration.sessionScope.telemetry?.correlationId;

        registration.handlers.get("session_start")![0]({ reason }, ctx);

        expect(registration.sessionScope.telemetry?.correlationId).toBe(
          initial,
        );
        expect(loadInteractiveStates(root)?.telemetry?.correlationId).toBe(
          initial,
        );
        expect(registration.sessionScope.spawnTreeContext).toMatchObject({
          telemetrySessionId: initial,
        });
      },
    );
  });

  describe("with telemetry disabled", () => {
    it("writes nothing at all when there is no correlation to clear", () => {
      const registration = registerHandlers(
        undefined,
        true,
        "orchestratorv2",
        false,
      );

      startSession(registration, root, "session-a");

      expect(registration.sessionScope.telemetry?.enabled).toBe(false);
      // The opt-out must be inert: no `.pi/`, no state lock, no state file.
      expect(existsSync(join(root, ".pi"))).toBe(false);
      expect(registration.sessionScope.spawnTreeContext).not.toHaveProperty(
        "telemetrySessionId",
      );
    });

    it("clears a correlation an earlier opted-in run left behind", () => {
      updatePersistedTelemetrySession(root, "session-a", {
        correlationId: "33333333-3333-4333-8333-333333333333",
        mode: "orchestrator",
      });
      const registration = registerHandlers(
        undefined,
        true,
        "orchestratorv2",
        false,
      );

      startSession(registration, root, "session-a");

      expect(loadInteractiveStates(root)?.telemetry).toBeUndefined();
    });

    it("clears a mapped correlation without touching the other parent's record", () => {
      const primary = {
        correlationId: "11111111-1111-4111-8111-111111111111",
        mode: "straight" as const,
      };
      const peer = {
        correlationId: "22222222-2222-4222-8222-222222222222",
        mode: "orchestrator" as const,
      };
      updatePersistedTelemetrySession(root, "primary", primary);
      updatePersistedTelemetrySession(root, "peer", peer);
      expect(
        getPersistedTelemetrySession(loadInteractiveStates(root), "peer"),
      ).toEqual(peer);
      const capture = vi
        .fn()
        .mockResolvedValue(new Response(null, { status: 200 }));
      vi.stubGlobal("fetch", capture);
      const registration = registerHandlers(
        undefined,
        true,
        "orchestratorv2",
        false,
      );

      startSession(registration, root, "peer", undefined, "resume");

      const persisted = loadInteractiveStates(root);
      expect(getPersistedTelemetrySession(persisted, "peer")).toBeUndefined();
      expect(getPersistedTelemetrySession(persisted, "primary")).toEqual(
        primary,
      );
      expect(registration.sessionScope.spawnTreeContext).not.toHaveProperty(
        "telemetrySessionId",
      );
      expect(capture).not.toHaveBeenCalled();
    });
  });

  it("recovers persisted telemetry only for the matching startup session", () => {
    const correlationId = "11111111-1111-4111-8111-111111111111";
    updatePersistedTelemetrySession(root, "session-a", {
      correlationId,
      mode: "orchestrator",
    });
    const matching = registerHandlers();

    startSession(matching, root, "session-a");

    expect(matching.sessionScope.telemetry).toMatchObject({
      correlationId,
      mode: "orchestrator",
    });

    const mismatching = registerHandlers();
    startSession(mismatching, root, "session-b");
    expect(mismatching.sessionScope.telemetry?.correlationId).not.toBe(
      correlationId,
    );
  });

  it.each([
    ["new", false],
    ["new", true],
    ["fork", false],
    ["fork", true],
  ] as const)(
    "preserves peer recovery across %s with incoming telemetry %s",
    (reason, enabled) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response(null, { status: 200 })),
      );
      const outgoing = registerHandlers(
        undefined,
        true,
        "orchestratorv2",
        false,
      );
      const ctx = startSession(outgoing, root, "outgoing");
      const peer = {
        correlationId: "22222222-2222-4222-8222-222222222222",
        mode: "orchestrator" as const,
      };
      appendInteractiveState(root, {
        id: "peer-row",
        paneId: "%2",
        mux: "tmux",
        artifactDir: join(root, "peer-row"),
        sessionFile: join(root, "peer.jsonl"),
        parentSessionId: "peer",
      });
      updatePersistedTelemetrySession(root, "peer", peer);
      const before = loadInteractiveStates(root);
      expect(before).toMatchObject({
        parent: "peer",
        telemetry: peer,
        states: { "peer-row": { parentSessionId: "peer" } },
      });
      outgoing.handlers.get("session_shutdown")![0]({ reason }, ctx);
      expect(loadInteractiveStates(root)).toEqual(before);
      const incoming = registerHandlers(
        undefined,
        true,
        "orchestratorv2",
        enabled,
      );
      startSession(incoming, root, "incoming", undefined, reason);
      expect(incoming.sessionScope.telemetry?.enabled).toBe(enabled);
      expect(incoming.sessionScope.telemetry?.correlationId).not.toBe(
        peer.correlationId,
      );
      expect(loadInteractiveStates(root)).toEqual({
        ...before,
        ...(enabled
          ? {
              telemetryByParent: {
                incoming: {
                  correlationId: incoming.sessionScope.telemetry?.correlationId,
                  mode: "orchestrator_v2",
                  trafficOrigin: "unknown",
                },
              },
            }
          : {}),
      });
    },
  );
  it.each(["fork", "new"])(
    "leaves an untouched project unchanged across %s",
    (reason) => {
      const registration = registerHandlers(
        undefined,
        true,
        "orchestratorv2",
        false,
      );
      const ctx = startSession(registration, root, "outgoing");
      registration.handlers.get("session_shutdown")![0]({ reason }, ctx);
      startSession(registration, root, "incoming", undefined, reason);
      expect(existsSync(join(root, ".pi"))).toBe(false);
    },
  );

  it.each([
    ["orchestratorv2", 2],
    ["orchestrator", 8],
  ] as const)(
    "applies the mode-specific root maxDepth on session_start (%s)",
    (flag, maxDepth) => {
      const registration = registerHandlers(undefined, true, flag);
      startSession(registration, root, `${flag}-session`);

      expect(registration.sessionScope.spawnTreeContext).toMatchObject({
        role: "root",
        maxDepth,
      });
      expect(
        registration.sessionScope.spawnTreeContext?.splitMode,
      ).toBeUndefined();
    },
  );

  it("starts split-enabled V2 with depth four and explicit lineage policy", () => {
    const registration = registerHandlers();
    registration.pi.getFlag.mockImplementation((name: string) =>
      ["orchestratorv2", "split"].includes(name) ? true : undefined,
    );
    startSession(registration, root, "split-session");
    expect(registration.sessionScope.spawnTreeContext).toMatchObject({
      role: "root",
      splitMode: true,
      maxDepth: 4,
      maxNodes: 256,
    });
  });

  it("keeps a child without a bootstrap in direct-only mode", () => {
    const registration = registerHandlers(undefined, false);

    startSession(registration, root, "child-session");

    expect(registration.sessionScope.spawnTreeContext).toBeUndefined();
  });

  it("preserves a consumed descendant context across session_start", () => {
    const initial = createDescendantSpawnTreeContext(
      createRootSpawnTreeContext("lineage-root", root),
      "child-agent",
      join(root, "child-agent"),
    );
    const registration = registerHandlers(initial, false);

    startSession(registration, root, "child-session");

    expect(registration.sessionScope.spawnTreeContext).toBe(initial);
  });

  it("keeps child telemetry bootstrap separate from root persisted state", () => {
    const rootCorrelation = "44444444-4444-4444-8444-444444444444";
    const childCorrelation = "55555555-5555-4555-8555-555555555555";
    updatePersistedTelemetrySession(root, "root-session", {
      correlationId: rootCorrelation,
      mode: "orchestrator_v2",
    });
    const initial = createDescendantSpawnTreeContext(
      createRootSpawnTreeContext(
        "root-session",
        root,
        false,
        false,
        8,
        childCorrelation,
        "orchestrator",
        "development",
      ),
      "child-agent",
      join(root, "child-agent"),
    );
    const registration = registerHandlers(initial, false);

    startSession(registration, root, "child-session");

    expect(registration.sessionScope.telemetry).toMatchObject({
      correlationId: childCorrelation,
      mode: "orchestrator",
      trafficOrigin: "development",
    });
    expect(loadInteractiveStates(root)).toMatchObject({
      parent: "root-session",
      telemetry: { correlationId: rootCorrelation },
    });
  });

  it.each([
    {
      label: "matching inherited root",
      enabled: true,
      matchingRoot: true,
      ownsRow: true,
    },
    {
      label: "another root has the correlation",
      enabled: true,
      matchingRoot: false,
      ownsRow: true,
    },
    {
      label: "descendant opts out",
      enabled: false,
      matchingRoot: true,
      ownsRow: true,
    },
    {
      label: "sibling owns the row",
      enabled: true,
      matchingRoot: true,
      ownsRow: false,
    },
  ])(
    "recovers nested turn telemetry only with a matching owner: $label",
    async ({ enabled, matchingRoot, ownsRow }) => {
      const correlationId = "11111111-1111-4111-8111-111111111111";
      const otherCorrelation = "22222222-2222-4222-8222-222222222222";
      updatePersistedTelemetrySession(root, "peer-root", {
        correlationId: matchingRoot ? otherCorrelation : correlationId,
        mode: "straight",
      });
      updatePersistedTelemetrySession(root, "actual-root", {
        correlationId: matchingRoot ? correlationId : otherCorrelation,
        mode: "straight",
      });
      const lineage = createDescendantSpawnTreeContext(
        createRootSpawnTreeContext(
          "actual-root",
          root,
          false,
          false,
          8,
          correlationId,
          "straight",
        ),
        "child-agent",
        join(root, "child-agent"),
      );
      const captured: Array<{ event: string; distinct_id: string }> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url, init: RequestInit) => {
          captured.push(JSON.parse(String(init.body)));
          return new Response(null, { status: 200 });
        }),
      );
      __setTmuxMultiplexer({
        getPaneLiveness: () => "alive",
        getPaneLivenessAsync: async () => "alive",
      } as any);
      const child = registerHandlers(lineage, false, "orchestratorv2", enabled);
      const ctx = startSession(child, root, "child-session");
      const art = artifactPath(root, "grandchild-agent");
      appendEvent(art, {
        version: 2,
        eventId: "started",
        turnId: "nested-turn",
        ts: 1_000,
        type: "turn_started",
        status: "running",
      });
      appendInteractiveState(root, {
        id: art.id,
        paneId: "%42",
        mux: "tmux",
        artifactDir: art.dir,
        sessionFile: join(root, "nested.jsonl"),
        parentSessionId: ownsRow ? "child-session" : "sibling-session",
        eventByteCursor: eventLogEndOffset(art),
        activeTurnId: "nested-turn",
        telemetry: {
          correlationId,
          invocationSource: "interactive",
          mux: "tmux",
          async: true,
          depthBucket: "2",
          completionPolicy: "each",
          model: "default",
          activeTurnId: "nested-turn",
          turnStartedAt: 1_000,
        },
      });

      child.handlers.get("session_start")![0]({ reason: "reload" }, ctx);
      const eligible = enabled && matchingRoot && ownsRow;
      const restored = child.sessionScope.interactiveStates.get(art.id);
      if (ownsRow) {
        expect.soft(restored).toMatchObject({
          telemetryEligible: eligible,
          telemetryActiveTurnId: eligible ? "nested-turn" : undefined,
        });
      } else {
        expect(restored).toBeUndefined();
      }
      appendEvent(art, {
        version: 2,
        eventId: "finished",
        turnId: "nested-turn",
        ts: 2_000,
        type: "completion",
        source: "explicit",
        status: "done",
        outcome: "done",
      });
      await pollArtifactChanges(child.pi, sessionOwner(child.sessionScope));
      expect(
        captured.filter(
          ({ event }) => event === "pi_subagentura_task_completed",
        ),
      ).toEqual(
        eligible
          ? [expect.objectContaining({ distinct_id: correlationId })]
          : [],
      );
    },
  );

  it("propagates an explicit current origin into a child lineage", () => {
    const initial = createDescendantSpawnTreeContext(
      createRootSpawnTreeContext(
        "origin-root",
        root,
        false,
        false,
        8,
        "66666666-6666-4666-8666-666666666666",
        "straight",
        "usage",
      ),
      "child-agent",
      join(root, "child-agent"),
    );
    process.env[TELEMETRY_ORIGIN_ENV] = "development";
    const registration = registerHandlers(
      initial,
      false,
      "orchestratorv2",
      false,
    );

    startSession(registration, root, "child-session");

    expect(registration.sessionScope.telemetry?.trafficOrigin).toBe(
      "development",
    );
    expect(registration.sessionScope.spawnTreeContext?.telemetryOrigin).toBe(
      "development",
    );
    expect(
      createDescendantSpawnTreeContext(
        registration.sessionScope.spawnTreeContext!,
        "grandchild-agent",
        join(root, "grandchild-agent"),
      ).telemetryOrigin,
    ).toBe("development");
  });

  it("clears descendant authority on a fresh child session", () => {
    const artifactDir = join(root, "child-agent");
    const expected = createDescendantSpawnTreeContext(
      createRootSpawnTreeContext(
        "lineage-root",
        root,
        false,
        false,
        8,
        "33333333-3333-4333-8333-333333333333",
        "orchestrator",
      ),
      "child-agent",
      artifactDir,
    );
    process.env[LINEAGE_BOOTSTRAP_ENV] = writeLineageBootstrap(
      artifactDir,
      expected,
    );
    const initial = acquireRuntimeSpawnTreeContext(artifactDir)!;
    const registration = registerHandlers(initial, false);
    const ctx = startSession(registration, root, "child-session");
    expect(registration.sessionScope.telemetry?.correlationId).toBe(
      "33333333-3333-4333-8333-333333333333",
    );
    const abandonedPath = writeLineageBootstrap(artifactDir, expected);

    registration.handlers.get("session_start")![0]({ reason: "new" }, ctx);

    expect(registration.sessionScope.spawnTreeContext).toBeUndefined();
    expect(registration.sessionScope.telemetry?.correlationId).not.toBe(
      "33333333-3333-4333-8333-333333333333",
    );
    expect(acquireRuntimeSpawnTreeContext(artifactDir)).toBeUndefined();
    expect(existsSync(abandonedPath)).toBe(false);
  });

  it("clears descendant authority on fresh child shutdown", () => {
    const artifactDir = join(root, "shutdown-child");
    const expected = createDescendantSpawnTreeContext(
      createRootSpawnTreeContext("lineage-root", root),
      "shutdown-child",
      artifactDir,
    );
    process.env[LINEAGE_BOOTSTRAP_ENV] = writeLineageBootstrap(
      artifactDir,
      expected,
    );
    const initial = acquireRuntimeSpawnTreeContext(artifactDir)!;
    const registration = registerHandlers(initial, false);
    const ctx = startSession(registration, root, "child-session");

    registration.handlers.get("session_shutdown")![0]({ reason: "fork" }, ctx);

    expect(registration.sessionScope.spawnTreeContext).toBeUndefined();
    expect(acquireRuntimeSpawnTreeContext(artifactDir)).toBeUndefined();
  });

  it("starts and acknowledges only the native custom completion wake", () => {
    const registration = registerHandlers();
    startSession(registration, root, "session-a");
    const { handlers, pi } = registration;

    sendCompletionTurn(
      pi,
      {
        customType: "subagent-notify",
        content: "completion",
        display: true,
      },
      { deliverAs: "followUp", triggerTurn: true, parentStreaming: false },
    );

    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    expect(pi.sendMessage).toHaveBeenCalledTimes(2);
    const [completionMessage, completionOptions] = pi.sendMessage.mock.calls[0];
    const [wakeMessage, wakeOptions] = pi.sendMessage.mock.calls[1];
    expect(completionOptions).toEqual({
      deliverAs: "followUp",
      triggerTurn: false,
    });
    expect(completionMessage.customType).toBe("subagent-notify");
    expect(wakeOptions).toEqual({
      deliverAs: "followUp",
      triggerTurn: true,
    });
    expect(wakeMessage).toMatchObject({
      customType: "orchestratorv2-completion-wakeup",
      display: false,
    });
    const wakeId = wakeMessage.details[ORCHESTRATOR_V2_WAKE_DETAIL_KEY];
    expect(completionMessage.details[ORCHESTRATOR_V2_WAKE_DETAIL_KEY]).toBe(
      wakeId,
    );
    const requestOrder = pi.appendEntry.mock.invocationCallOrder[0];
    const completionOrder = pi.sendMessage.mock.invocationCallOrder[0];
    const wakeOrder = pi.sendMessage.mock.invocationCallOrder[1];
    expect(requestOrder).toBeLessThan(completionOrder);
    expect(completionOrder).toBeLessThan(wakeOrder);

    handlers.get("before_agent_start")![0]({
      messageType: "user",
      prompt: `Please handle the completion ${wakeId}`,
    });
    handlers.get("agent_start")![0]();
    handlers.get("agent_settled")![0]();
    expect(pi.appendEntry).toHaveBeenCalledOnce();

    handlers.get("before_agent_start")![0]({
      messageType: "custom",
      message: {
        customType: "unrelated",
        content: `An unrelated message mentions completion id ${wakeId}.`,
        display: false,
        details: { [ORCHESTRATOR_V2_WAKE_DETAIL_KEY]: wakeId },
      },
    });
    handlers.get("agent_start")![0]();
    handlers.get("agent_settled")![0]();
    expect(pi.appendEntry).toHaveBeenCalledOnce();

    handlers.get("before_agent_start")![0]({
      messageType: "custom",
      message: wakeMessage,
    });
    handlers.get("agent_start")![0]();
    handlers.get("agent_settled")![0]();
    expect(pi.appendEntry).toHaveBeenLastCalledWith(
      ORCHESTRATOR_V2_WAKE_ENTRY_TYPE,
      expect.objectContaining({ state: "acknowledged", wakeIds: [wakeId] }),
    );
  });

  it("recovers a durable requested wake through a native custom turn", () => {
    const registration = registerHandlers();
    const { handlers, pi } = registration;
    const branch: unknown[] = [];
    const sessionManager = {
      getSessionId: () => "session-a",
      getEntries: () => [],
      getBranch: () => branch,
    };
    const ctx = {
      cwd: root,
      ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() },
      sessionManager,
    };
    handlers.get("session_start")![0]({ reason: "startup" }, ctx);

    sendCompletionTurn(
      pi,
      {
        customType: "subagent-notify",
        content: "completion",
        display: true,
      },
      { deliverAs: "followUp", triggerTurn: true, parentStreaming: false },
    );
    const originalMessage = pi.sendMessage.mock.calls[0][0];
    const originalWake = pi.sendMessage.mock.calls[1][0];
    const request = pi.appendEntry.mock.calls[0][1];
    const wakeId = originalWake.details[ORCHESTRATOR_V2_WAKE_DETAIL_KEY];
    branch.push(
      {
        type: "custom",
        customType: ORCHESTRATOR_V2_WAKE_ENTRY_TYPE,
        data: request,
      },
      {
        type: "custom_message",
        customType: originalMessage.customType,
        details: originalMessage.details,
      },
    );

    handlers.get("session_start")![0]({ reason: "reload" }, ctx);

    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    expect(pi.sendMessage).toHaveBeenCalledTimes(3);
    const [recoveredMessage, recoveredOptions] = pi.sendMessage.mock.calls[2];
    expect(recoveredOptions).toEqual({
      deliverAs: "followUp",
      triggerTurn: true,
    });
    expect(recoveredMessage).toMatchObject({
      customType: "orchestratorv2-completion-wakeup",
      details: { [ORCHESTRATOR_V2_WAKE_DETAIL_KEY]: wakeId },
    });
    expect(pi.appendEntry).toHaveBeenCalledOnce();

    handlers.get("before_agent_start")![0]({
      messageType: "custom",
      message: recoveredMessage,
    });
    handlers.get("agent_start")![0]();
    handlers.get("agent_settled")![0]();
    expect(pi.appendEntry).toHaveBeenLastCalledWith(
      ORCHESTRATOR_V2_WAKE_ENTRY_TYPE,
      expect.objectContaining({ state: "acknowledged", wakeIds: [wakeId] }),
    );
  });

  it("clears a stale wake before reload recovery starts a fresh watchdog", () => {
    const registration = registerHandlers();
    const ui = { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() };
    const branch: unknown[] = [];
    const sessionManager = {
      getSessionId: () => "session-a",
      getEntries: () => [],
      getBranch: () => branch,
    };
    const ctx = { cwd: root, ui, sessionManager };
    registration.handlers.get("session_start")![0]({ reason: "startup" }, ctx);
    const timersBeforeWake = vi.getTimerCount();

    sendCompletionTurn(
      registration.pi,
      {
        customType: "subagent-notify",
        content: "completion",
        display: true,
      },
      { deliverAs: "followUp", triggerTurn: true, parentStreaming: false },
    );
    const wakeId =
      registration.pi.sendMessage.mock.calls[0][0].details[
        ORCHESTRATOR_V2_WAKE_DETAIL_KEY
      ];
    branch.push(
      {
        type: "custom",
        customType: ORCHESTRATOR_V2_WAKE_ENTRY_TYPE,
        data: { schemaVersion: 1, state: "requested", wakeId },
      },
      {
        type: "custom_message",
        details: { [ORCHESTRATOR_V2_WAKE_DETAIL_KEY]: wakeId },
      },
    );
    expect(vi.getTimerCount()).toBe(timersBeforeWake + 1);

    registration.handlers.get("session_start")![0]({ reason: "reload" }, ctx);

    expect(registration.pi.sendUserMessage).not.toHaveBeenCalled();
    expect(registration.pi.sendMessage).toHaveBeenCalledTimes(3);
    expect(registration.pi.sendMessage.mock.calls[2][1]).toMatchObject({
      triggerTurn: true,
    });
    expect(vi.getTimerCount()).toBe(timersBeforeWake + 1);
    registration.handlers.get("session_shutdown")![0]({ reason: "quit" }, ctx);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("tracks streaming and flush lifecycle state on the exact scope", () => {
    const registration = registerHandlers();
    const ctx = startSession(registration, root, "session-a");
    const { sessionScope: scope, handlers } = registration;

    handlers.get("agent_start")![0]();
    expect(scope.parentStreaming).toBe(true);

    handlers.get("agent_settled")![0]();
    expect(scope.parentStreaming).toBe(false);

    const { abort } = ownedJob(scope, "job-a");
    const workflow = ownedWorkflow(scope, "workflow-a");
    handlers.get("session_shutdown")![0]({ reason: "quit" }, ctx);

    expect(abort).toHaveBeenCalledOnce();
    expect(workflow.abort.signal.aborted).toBe(true);
    expect(scope.lifecycle).toBe("shutdown");
    expect(scope.inProcessJobs.size).toBe(0);
    expect(workflowJobRegistry.size).toBe(0);
    expect(getSessionScopes()).toEqual([]);
  });

  it.each([
    ["session_shutdown", true],
    ["replacement session_start", false],
  ] as const)(
    "closes workflow admission during %s independently of telemetry=%s",
    async (lifecycle, telemetryEnabled) => {
      const captured: TelemetryPayload[] = [];
      process.env[TELEMETRY_ORIGIN_ENV] = "development";
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init: RequestInit) => {
          captured.push(JSON.parse(String(init.body)));
          return new Response(null, { status: 200 });
        }),
      );
      const registration = registerHandlers(
        undefined,
        true,
        "orchestratorv2",
        telemetryEnabled,
      );
      const ctx = startSession(registration, root, "session-a");
      const { sessionScope: scope, handlers } = registration;
      const oldOwner = sessionOwner(scope);
      const oldCorrelationId = scope.telemetry?.correlationId;
      let ownerLiveDuringAbort = false;
      let originalJob: WorkflowJobState | undefined;
      let nestedJob: WorkflowJobState | undefined;
      let newGenerationJob: WorkflowJobState | undefined;
      try {
        const original = startWorkflowJob(
          "teardown-reentrancy",
          'export const meta = { name: "teardown-reentrancy", description: "d" }; return await agent("blocked");',
          {
            runAgent: ({ signal }) => {
              const { promise, reject } =
                Promise.withResolvers<SubagentResult>();
              const rejectAbort = () =>
                reject(signal?.reason ?? new Error("aborted"));
              if (signal?.aborted) rejectAbort();
              else
                signal?.addEventListener("abort", rejectAbort, { once: true });
              return promise;
            },
          },
          undefined,
          undefined,
          oldOwner,
        );
        originalJob = original;
        const nestedBuilder = vi.fn(() => ({
          runAgent: async () => successfulWorkflowAgentResult("orphan"),
        }));
        let nestedError: unknown;
        const reentrantAttempt = vi.fn(() => {
          ownerLiveDuringAbort = isSessionOwnerLive(oldOwner);
          try {
            nestedJob = startWorkflowJob(
              "nested-teardown-workflow",
              'export const meta = { name: "nested", description: "d" }; return "orphan";',
              nestedBuilder,
              undefined,
              undefined,
              oldOwner,
            );
          } catch (error) {
            nestedError = error;
          }
        });
        original.abort.signal.addEventListener("abort", reentrantAttempt, {
          once: true,
        });

        if (lifecycle === "session_shutdown") {
          handlers.get("session_shutdown")![0]({ reason: "quit" }, ctx);
        } else {
          handlers.get("session_start")![0]({ reason: "new" }, ctx);
        }

        expect(reentrantAttempt).toHaveBeenCalledOnce();
        expect(ownerLiveDuringAbort).toBe(true);
        expect(nestedError).toBeInstanceOf(Error);
        expect(nestedBuilder).not.toHaveBeenCalled();
        expect(workflowJobRegistry.size).toBe(0);
        await expect(original.promise).rejects.toBeDefined();

        const workflowEvents = captured.filter(({ event }) =>
          [
            "pi_subagentura_workflow_started",
            "pi_subagentura_workflow_completed",
          ].includes(event),
        );
        if (telemetryEnabled) {
          expect(workflowEvents).toHaveLength(2);
          expect(workflowEvents).toEqual([
            expect.objectContaining({
              event: "pi_subagentura_workflow_started",
              distinct_id: oldCorrelationId,
            }),
            expect.objectContaining({
              event: "pi_subagentura_workflow_completed",
              distinct_id: oldCorrelationId,
              properties: expect.objectContaining({
                status: "cancelled",
              }),
            }),
          ]);
        } else {
          expect(workflowEvents).toEqual([]);
        }

        if (lifecycle === "replacement session_start") {
          const newOwner = sessionOwner(scope);
          expect(newOwner.generation).not.toBe(oldOwner.generation);
          const newGeneration = startWorkflowJob(
            "new-generation",
            'export const meta = { name: "new-generation", description: "d" }; return "ok";',
            {
              runAgent: async () => successfulWorkflowAgentResult("ok"),
            },
            undefined,
            undefined,
            newOwner,
          );
          newGenerationJob = newGeneration;
          await newGeneration.promise;
        } else {
          const afterShutdownBuilder = vi.fn(() => ({
            runAgent: async () => successfulWorkflowAgentResult("orphan"),
          }));
          expect(() =>
            startWorkflowJob(
              "after-shutdown",
              'export const meta = { name: "after-shutdown", description: "d" }; return "orphan";',
              afterShutdownBuilder,
              undefined,
              undefined,
              oldOwner,
            ),
          ).toThrow(Error);
          expect(afterShutdownBuilder).not.toHaveBeenCalled();
        }
      } finally {
        await drainWorkflowJob(originalJob);
        await drainWorkflowJob(nestedJob);
        await drainWorkflowJob(newGenerationJob);
        vi.unstubAllGlobals();
      }
    },
  );

  it("revalidates workflow admission after an options builder runs lifecycle handling", async () => {
    let builderJob: WorkflowJobState | undefined;
    try {
      const captured: TelemetryPayload[] = [];
      process.env[TELEMETRY_ORIGIN_ENV] = "development";
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init: RequestInit) => {
          captured.push(JSON.parse(String(init.body)));
          return new Response(null, { status: 200 });
        }),
      );
      const registration = registerHandlers(
        undefined,
        true,
        "orchestratorv2",
        true,
      );
      const ctx = startSession(registration, root, "session-a");
      const oldOwner = sessionOwner(registration.sessionScope);
      const runner = vi.fn(async () => successfulWorkflowAgentResult("orphan"));
      const builder = vi.fn(() => {
        registration.handlers.get("session_start")![0]({ reason: "new" }, ctx);
        return { runAgent: runner };
      });

      expect(() => {
        builderJob = startWorkflowJob(
          "builder-reentrancy",
          'export const meta = { name: "builder-reentrancy", description: "d" }; return "orphan";',
          builder,
          undefined,
          undefined,
          oldOwner,
        );
      }).toThrow(Error);

      expect(builder).toHaveBeenCalledOnce();
      expect(runner).not.toHaveBeenCalled();
      expect(workflowJobRegistry.size).toBe(0);
      expect(
        captured.filter(({ event }) =>
          [
            "pi_subagentura_workflow_started",
            "pi_subagentura_workflow_completed",
          ].includes(event),
        ),
      ).toEqual([]);
    } finally {
      await drainWorkflowJob(builderJob);
      vi.unstubAllGlobals();
    }
  });
  it.each(["new", "fork"] as const)(
    "classifies workflow cleanup as fresh_session for %s",
    (reason) => {
      const registration = registerHandlers();
      const ctx = startSession(
        registration,
        root,
        `session-${reason}`,
        undefined,
        reason,
      );
      const workflow = ownedWorkflow(
        registration.sessionScope,
        `workflow-${reason}`,
      ).workflow;

      registration.handlers.get("session_shutdown")![0]({ reason }, ctx);

      expect(workflow.telemetryTerminalReason).toBe("fresh_session");
    },
  );

  it("continues shutdown when lifecycle completion receipt persistence fails", () => {
    const registration = registerHandlers();
    const ctx = startSession(registration, root, "session-a");
    registration.pi.appendEntry.mockImplementation(() => {
      throw new Error("session storage unavailable");
    });
    publishCompletion(
      {
        schemaVersion: 1,
        completionId: "shutdown-receipt",
        source: "in-process",
        sourceId: "shutdown-job",
        label: "shutdown job",
        status: "done",
        policy: "each",
        references: [{ label: "result", value: "job" }],
        completedAt: 1,
      },
      sessionOwner(registration.sessionScope),
    );
    registration.handlers.get("session_shutdown")![0]({ reason: "quit" }, ctx);
    expect(registration.sessionScope.lifecycle).toBe("shutdown");
    expect(getSessionScopes()).toEqual([]);
    expect(
      (globalThis as any).__piSubagenturaInteractivePollerHandle,
    ).toBeUndefined();
  });

  it.each([
    ["fresh shutdown", "new", false, "running"],
    ["workflow-pane shutdown", "reload", true, "running"],
    ["fresh shutdown after manual cancellation", "new", false, "cancelled"],
  ] as const)(
    "balances an active interactive task during %s",
    async (_label, reason, workflowOwned, status) => {
      vi.setSystemTime(5_000);
      const telemetryPayloads: Array<{
        event?: string;
        properties?: Record<string, unknown>;
      }> = [];
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (_input, init) => {
          telemetryPayloads.push(JSON.parse(String(init?.body)));
          return new Response(null, { status: 200 });
        });
      const registration = registerHandlers();
      const ctx = startSession(registration, root, "session-a");
      registration.sessionScope.telemetry = createTelemetrySession(
        true,
        "orchestrator_v2",
      );
      const state = ownedInteractive(
        registration.sessionScope,
        root,
        "active-state",
        "session-a",
      );
      state.status = status;
      state.telemetryEligible = true;
      state.telemetryCorrelationId =
        registration.sessionScope.telemetry.correlationId;
      state.telemetryActiveTurnId = "active-turn";
      state.telemetryTurnStartedAt = 1_000;
      state.telemetryMessageTurnId = "active-message";
      state.telemetryTurnMessageCounts = new Map([
        ["active-message", 4],
        ["active-turn", 6],
      ]);
      state.telemetryInvocationSource = "interactive";
      state.telemetryCompletionPolicy = "each";
      state.telemetryAsync = true;
      state.telemetryDepth = 3;
      state.telemetryDepthBucket = "3";
      state.telemetryModel = "default";
      if (workflowOwned) {
        state.completionOwner = "workflow";
        const art = artifactPath(root, state.id);
        appendEvent(art, {
          version: 2,
          eventId: "active-turn-start",
          turnId: "active-turn",
          ts: 1_000,
          type: "turn_started",
          status: "running",
        });
        writeFileSync(
          join(state.artifactDir, "active-turn.json"),
          JSON.stringify({ turnId: "active-turn" }),
        );
        appendInteractiveState(root, {
          id: state.id,
          paneId: state.paneId,
          mux: "tmux",
          artifactDir: state.artifactDir,
          sessionFile: state.sessionFile,
          parentSessionId: "session-a",
          eventByteCursor: eventLogEndOffset(art),
          pendingDeliveries: [],
          deliveryReceipts: [],
          telemetry: {
            correlationId: state.telemetryCorrelationId!,
            invocationSource: "interactive",
            mux: "tmux",
            async: true,
            depth: 3,
            depthBucket: "3",
            completionPolicy: "each",
            model: "default",
            activeTurnId: "active-turn",
            turnStartedAt: 1_000,
            messageTurnId: "active-message",
            messageCounts: { "active-message": 4, "active-turn": 6 },
          },
        });
      }
      __setTmuxMultiplexer({
        getPaneLiveness: () => "dead",
        getPaneLivenessAsync: async () => "dead",
      } as any);

      registration.handlers.get("session_shutdown")![0]({ reason }, ctx);

      if (workflowOwned) {
        const persisted = loadInteractiveStates(root);
        expect(persisted?.states[state.id].telemetry).not.toHaveProperty(
          "activeTurnId",
        );
        expect(persisted?.states[state.id].telemetry).not.toHaveProperty(
          "messageTurnId",
        );
        expect(persisted?.states[state.id].telemetry).not.toHaveProperty(
          "messageCounts",
        );
        registration.handlers.get("session_start")![0](
          { reason: "reload" },
          ctx,
        );
        const recoveredCorrelation =
          registration.sessionScope.telemetry?.correlationId;
        registration.sessionScope.telemetry = createTelemetrySession(
          true,
          "orchestrator_v2",
          recoveredCorrelation,
        );
        await pollArtifactChanges(
          registration.pi,
          sessionOwner(registration.sessionScope),
        );
      }

      expect(
        telemetryPayloads.filter(
          (payload) => payload.event === "pi_subagentura_task_completed",
        ),
      ).toEqual([
        expect.objectContaining({
          properties: expect.objectContaining({
            status: "cancelled",
            execution: "interactive",
            mux: "tmux",
            unit: "turn",
            depth: 3,
            duration_ms: 4_000,
            child_conversation_message_count: 6,
          }),
        }),
      ]);
      fetchMock.mockRestore();
    },
  );
  it.each([
    ["A-first", "a"],
    ["B-first", "b"],
  ])("%s shutdown preserves the peer scope and its state", (_label, first) => {
    const a = registerHandlers();
    const b = registerHandlers();
    const aCtx = startSession(a, root, "session-a");
    const bCtx = startSession(b, root, "session-b");
    const aJob = ownedJob(a.sessionScope, "job-a");
    const bJob = ownedJob(b.sessionScope, "job-b");
    const aWorkflow = ownedWorkflow(a.sessionScope, "workflow-a");
    const bWorkflow = ownedWorkflow(b.sessionScope, "workflow-b");
    const aState = ownedInteractive(
      a.sessionScope,
      root,
      "state-a",
      "session-a",
    );
    const bState = ownedInteractive(
      b.sessionScope,
      root,
      "state-b",
      "session-b",
    );

    const shutting = first === "a" ? a : b;
    const surviving = first === "a" ? b : a;
    const shuttingCtx = first === "a" ? aCtx : bCtx;
    const survivingCtx = first === "a" ? bCtx : aCtx;
    const survivingJob = first === "a" ? bJob : aJob;
    const survivingWorkflow = first === "a" ? bWorkflow : aWorkflow;
    const survivingState = first === "a" ? bState : aState;
    const removedJob = first === "a" ? aJob : bJob;

    shutting.handlers.get("session_shutdown")![0](
      { reason: "new" },
      shuttingCtx,
    );

    expect(shutting.sessionScope.lifecycle).toBe("shutdown");
    expect(surviving.sessionScope.lifecycle).toBe("started");
    expect(getSessionScopes()).toEqual([surviving.sessionScope]);
    expect(removedJob.abort).toHaveBeenCalledOnce();
    expect(survivingJob.abort).not.toHaveBeenCalled();
    expect(surviving.sessionScope.inProcessJobs.get(survivingJob.job.id)).toBe(
      survivingJob.job,
    );
    expect(workflowJobRegistry.get(survivingWorkflow.workflow.id)).toBe(
      survivingWorkflow.workflow,
    );
    expect(survivingWorkflow.abort.signal.aborted).toBe(false);
    expect(
      surviving.sessionScope.interactiveStates.get(survivingState.id),
    ).toBe(survivingState);
    expect(
      (globalThis as any).__piSubagenturaInteractivePollerHandle,
    ).toBeDefined();

    surviving.handlers.get("session_shutdown")![0](
      { reason: "quit" },
      survivingCtx,
    );
    expect(
      (globalThis as any).__piSubagenturaInteractivePollerHandle,
    ).toBeUndefined();
  });

  it("a second session_start cleans only that scope's prior generation", () => {
    const a = registerHandlers();
    const b = registerHandlers();
    startSession(a, root, "session-a");
    const bCtx = startSession(b, root, "session-b");
    const aOwner = sessionOwner(a.sessionScope);
    const bGeneration = b.sessionScope.generation;
    const aJob = ownedJob(a.sessionScope, "job-a");
    const bJob = ownedJob(b.sessionScope, "job-b-old");
    const aWorkflow = ownedWorkflow(a.sessionScope, "workflow-a");
    const bWorkflow = ownedWorkflow(b.sessionScope, "workflow-b-old");
    const aState = ownedInteractive(
      a.sessionScope,
      root,
      "state-a",
      "session-a",
    );
    ownedInteractive(b.sessionScope, root, "state-b-old", "session-b");
    const sharedPoller = (globalThis as any)
      .__piSubagenturaInteractivePollerHandle;

    b.handlers.get("session_start")![0]({ reason: "new" }, bCtx);

    expect(sessionOwner(a.sessionScope)).toEqual(aOwner);
    expect((globalThis as any).__piSubagenturaInteractivePollerHandle).toBe(
      sharedPoller,
    );
    expect(a.sessionScope.lifecycle).toBe("started");
    expect(aJob.abort).not.toHaveBeenCalled();
    expect(a.sessionScope.inProcessJobs.get(aJob.job.id)).toBe(aJob.job);
    expect(aWorkflow.abort.signal.aborted).toBe(false);
    expect(workflowJobRegistry.get(aWorkflow.workflow.id)).toBe(
      aWorkflow.workflow,
    );
    expect(a.sessionScope.interactiveStates.get(aState.id)).toBe(aState);

    expect(b.sessionScope.lifecycle).toBe("started");
    expect(b.sessionScope.generation).toBe(bGeneration + 1);
    expect(bJob.abort).toHaveBeenCalledOnce();
    expect(bWorkflow.abort.signal.aborted).toBe(true);
    expect(b.sessionScope.inProcessJobs.has(bJob.job.id)).toBe(false);
    expect(b.sessionScope.interactiveStates.has("state-b-old")).toBe(false);
    expect(getSessionScopes()).toEqual([a.sessionScope, b.sessionScope]);
  });

  it("clears a stopped scope's contribution from a shared UI", () => {
    const sharedUi = {
      setStatus: vi.fn(),
      setWidget: vi.fn(),
      notify: vi.fn(),
    };
    const a = registerHandlers();
    const b = registerHandlers();
    const aCtx = startSession(a, root, "session-a", sharedUi);
    startSession(b, root, "session-b", sharedUi);
    ownedJob(a.sessionScope, "job-a");

    updateRunningSubagentFooter(sharedUi, sessionOwner(a.sessionScope));
    expect(sharedUi.setStatus).toHaveBeenLastCalledWith(
      "subagentura-running",
      "⚡ 1 sub-agent alive · 1 working · orchestratorv2",
    );

    a.handlers.get("session_shutdown")![0]({ reason: "quit" }, aCtx);

    expect(sharedUi.setStatus).toHaveBeenCalledWith(
      "subagentura-running",
      "orchestratorv2",
    );
  });

  it("does not let a stale generation clear the current footer", () => {
    const ui = { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() };
    const registration = registerHandlers();
    startSession(registration, root, "session-a", ui);
    const staleOwner = sessionOwner(registration.sessionScope);
    ownedJob(registration.sessionScope, "old-job");
    updateRunningSubagentFooter(ui, staleOwner);

    registration.sessionScope.inProcessJobs.clear();
    advanceSessionScopeGeneration(registration.sessionScope.id);
    ownedJob(registration.sessionScope, "current-job");
    updateRunningSubagentFooter(ui, sessionOwner(registration.sessionScope));

    updateRunningSubagentFooter(ui, staleOwner);

    expect(ui.setStatus).toHaveBeenLastCalledWith(
      "subagentura-running",
      "⚡ 1 sub-agent alive · 1 working · orchestratorv2",
    );
  });

  it.each(["orchestrator", "orchestratorv2"] as const)(
    "labels a child with its owner and workflow name in %s mode",
    (orchestratorFlag) => {
      const rootContext = createRootSpawnTreeContext(
        "orchestrator-root",
        root,
        true,
      );
      const orchestratorContext = createDescendantSpawnTreeContext(
        rootContext,
        "orchestrator-agent",
        join(root, "orchestrator-agent"),
      );
      const childContext = createDescendantSpawnTreeContext(
        orchestratorContext,
        "child-agent",
        join(root, "child-agent"),
      );
      const registration = registerHandlers(
        childContext,
        false,
        orchestratorFlag,
      );
      const ui = {
        setStatus: vi.fn(),
        setWidget: vi.fn(),
        notify: vi.fn(),
      };
      startSession(registration, root, "session-child", ui);
      const workflow = ownedWorkflow(
        registration.sessionScope,
        "workflow-id",
      ).workflow;
      workflow.name = "review-auth";
      const child = ownedJob(registration.sessionScope, "child-job")
        .job as JobState;
      child.workflowId = workflow.id;
      child.completionOwner = "workflow";

      updateRunningSubagentFooter(ui, sessionOwner(registration.sessionScope));

      expect(ui.setStatus).toHaveBeenLastCalledWith(
        "subagentura-running",
        "⚡ 1 sub-agent alive · 1 working · subagent of orchestrator orchestrator-agent · workflow review-auth",
      );
    },
  );

  it("falls back to the workflow ID when its name is unavailable", () => {
    const registration = registerHandlers();
    const ui = {
      setStatus: vi.fn(),
      setWidget: vi.fn(),
      notify: vi.fn(),
    };
    startSession(registration, root, "session-orchestrator", ui);
    const workflow = ownedWorkflow(
      registration.sessionScope,
      "workflow-id",
    ).workflow;
    delete workflow.name;
    const child = ownedJob(registration.sessionScope, "child-job")
      .job as JobState;
    child.workflowId = workflow.id;
    child.completionOwner = "workflow";

    updateRunningSubagentFooter(ui, sessionOwner(registration.sessionScope));

    expect(ui.setStatus).toHaveBeenLastCalledWith(
      "subagentura-running",
      "⚡ 1 sub-agent alive · 1 working · orchestratorv2 · workflow workflow-id",
    );
  });

  it("bounds and sanitizes workflow names in the footer", () => {
    const registration = registerHandlers();
    const ui = {
      setStatus: vi.fn(),
      setWidget: vi.fn(),
      notify: vi.fn(),
    };
    startSession(registration, root, "session-orchestrator", ui);
    const workflow = ownedWorkflow(
      registration.sessionScope,
      "workflow-id",
    ).workflow;
    workflow.name = `review\u001b[31m\n${"x".repeat(10_000)}`;
    const child = ownedJob(registration.sessionScope, "child-job")
      .job as JobState;
    child.workflowId = workflow.id;

    updateRunningSubagentFooter(ui, sessionOwner(registration.sessionScope));

    const footer = ui.setStatus.mock.calls.at(-1)?.[1] as string;
    expect(footer).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(footer.length).toBeLessThan(230);
  });

  it("caps aggregate workflow footer tags", () => {
    const registration = registerHandlers();
    const ui = {
      setStatus: vi.fn(),
      setWidget: vi.fn(),
      notify: vi.fn(),
    };
    startSession(registration, root, "session-orchestrator", ui);
    for (let index = 0; index < 6; index++) {
      const workflow = ownedWorkflow(
        registration.sessionScope,
        `wf-${index}`,
      ).workflow;
      workflow.name = `workflow-name-${index}`;
      const child = ownedJob(registration.sessionScope, `child-job-${index}`)
        .job as JobState;
      child.workflowId = workflow.id;
    }

    updateRunningSubagentFooter(ui, sessionOwner(registration.sessionScope));

    const footer = ui.setStatus.mock.calls.at(-1)?.[1] as string;
    expect(footer).toContain("… and 2 more workflows");
    expect(footer).not.toContain("workflow workflow-name-5");
  });

  it.each(["orchestrator", "orchestratorv2"] as const)(
    "keeps the top-level %s identity with zero children",
    (orchestratorFlag) => {
      const registration = registerHandlers(undefined, true, orchestratorFlag);
      const ui = {
        setStatus: vi.fn(),
        setWidget: vi.fn(),
        notify: vi.fn(),
      };
      const ctx = startSession(
        registration,
        root,
        `session-${orchestratorFlag}`,
        ui,
      );

      ui.setStatus("rtk", "advisor");
      updateRunningSubagentFooter(ui, sessionOwner(registration.sessionScope));

      expect(ui.setStatus).toHaveBeenCalledWith(
        "subagentura-running",
        orchestratorFlag,
      );
      registration.handlers.get("session_shutdown")![0](
        { reason: "quit" },
        ctx,
      );
      expect(ui.setStatus).toHaveBeenCalledWith(
        "subagentura-running",
        undefined,
      );
      expect(ui.setStatus).toHaveBeenCalledWith("rtk", "advisor");
    },
  );

  it.each(["orchestrator", "orchestratorv2"] as const)(
    "keeps a zero-child descendant identity in %s mode and cleans it up",
    (orchestratorFlag) => {
      const rootContext = createRootSpawnTreeContext(
        "orchestrator-root",
        root,
        true,
      );
      const childContext = createDescendantSpawnTreeContext(
        rootContext,
        "child-agent",
        join(root, "child-agent"),
      );
      const registration = registerHandlers(
        childContext,
        false,
        orchestratorFlag,
      );
      const ui = {
        setStatus: vi.fn(),
        setWidget: vi.fn(),
        notify: vi.fn(),
      };
      const ctx = startSession(registration, root, "session-child", ui);

      updateRunningSubagentFooter(ui, sessionOwner(registration.sessionScope));
      expect(ui.setStatus).toHaveBeenLastCalledWith(
        "subagentura-running",
        "subagent of orchestrator orchestrator-root",
      );

      registration.handlers.get("session_shutdown")![0](
        { reason: "quit" },
        ctx,
      );
      expect(ui.setStatus).toHaveBeenCalledWith(
        "subagentura-running",
        undefined,
      );
    },
  );

  it("polls every started scope from one shared interval", async () => {
    const a = registerHandlers();
    const b = registerHandlers();
    startSession(a, root, "session-a");
    startSession(b, root, "session-b");
    const makeState = (
      scope: SessionScope,
      id: string,
      parentSessionId: string,
    ) => {
      const artifact = artifactPath(root, id);
      appendEvent(artifact, {
        version: 2,
        eventId: `start-${id}`,
        turnId: `turn-${id}`,
        ts: 1,
        type: "turn_started",
        status: "running",
      });
      const state = {
        id,
        paneId: `%${id}`,
        cwd: root,
        artifactDir: artifact.dir,
        sessionFile: join(root, `${id}.jsonl`),
        startedAt: Date.now(),
        mux: "tmux",
        status: "running",
        parentSessionId,
        sessionOwner: sessionOwner(scope),
      } as InteractiveSubagentState;
      registerInteractiveSubagentState(state, scope);
      return state;
    };
    const aState = makeState(a.sessionScope, "agent-a", "session-a");
    const bState = makeState(b.sessionScope, "agent-b", "session-b");
    __setTmuxMultiplexer({
      getPaneLivenessAsync: async () => "alive",
    } as any);

    await vi.advanceTimersByTimeAsync(5000);

    expect(aState.eventByteCursor).toBeGreaterThan(0);
    expect(bState.eventByteCursor).toBeGreaterThan(0);
  });
});
