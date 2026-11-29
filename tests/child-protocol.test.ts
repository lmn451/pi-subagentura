import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { artifactPath, readEvents } from "../src/artifact";
import {
  readActiveTurn,
  readChildModelEvidence,
  registerChildProtocol,
} from "../src/child-protocol";
import {
  acquireRuntimeChildArtifactOwnership,
  CHILD_ARTIFACT_BOOTSTRAP_ENV,
  resetRuntimeChildArtifactOwnershipForTests,
  writeChildArtifactBootstrap,
} from "../src/child-artifact-ownership";

function registerHandlers(pinModel = false) {
  const artifactDir = process.env.ARTIFACT_DIR;
  if (!artifactDir) {
    throw new Error("PI_SUBAGENTURA_CHILD requires ARTIFACT_DIR");
  }
  process.env[CHILD_ARTIFACT_BOOTSTRAP_ENV] =
    writeChildArtifactBootstrap(artifactDir);
  const ownership = acquireRuntimeChildArtifactOwnership();
  if (!ownership) throw new Error("Child artifact ownership was not acquired");
  const handlers = new Map<string, Function>();
  const pi = {
    on: vi.fn((name: string, handler: Function) => handlers.set(name, handler)),
    registerFlag: vi.fn(),
    getFlag: vi.fn(() => pinModel),
  };
  registerChildProtocol(pi as any, ownership);
  return handlers;
}

describe("child protocol lifecycle", () => {
  let root: string;
  let artifactDir: string;

  beforeEach(() => {
    vi.useFakeTimers();
    root = mkdtempSync(join(tmpdir(), "pi-subagentura-child-protocol-"));
    artifactDir = join(root, "child");
    process.env.ARTIFACT_DIR = artifactDir;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete process.env.ARTIFACT_DIR;
    delete process.env[CHILD_ARTIFACT_BOOTSTRAP_ENV];
    delete process.env.PI_SUBAGENTURA_EXPECTED_MODEL;
    resetRuntimeChildArtifactOwnershipForTests();
    rmSync(root, { recursive: true, force: true });
  });

  it("fails closed at startup when Pi selected a different model", () => {
    process.env.PI_SUBAGENTURA_EXPECTED_MODEL = "mock/requested-id";
    const handlers = registerHandlers(true);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exited");
    }) as never);
    expect(() =>
      handlers.get("session_start")!(
        { reason: "startup" },
        {
          model: { provider: "mock", id: "different-id" },
          modelRegistry: {
            find: () => ({ provider: "mock", id: "requested-id" }),
          },
        },
      ),
    ).toThrow(/exited/);
    expect(exit).toHaveBeenCalledWith(1);
    expect(readChildModelEvidence()).toEqual({
      requested: { provider: "mock", id: "requested-id" },
      status: "unverified",
    });
  });

  it.each(["registry", "artifacts"])(
    "fails closed when the %s check or reporting fails",
    (failure) => {
      process.env.PI_SUBAGENTURA_EXPECTED_MODEL = "mock/requested-id";
      const handlers = registerHandlers(true);
      const exit = vi.spyOn(process, "exit").mockImplementation(() => {
        throw new Error("exited");
      });
      if (failure === "artifacts") {
        rmSync(artifactDir, { recursive: true });
        writeFileSync(artifactDir, "unavailable");
      }
      expect(() =>
        handlers.get("session_start")!(
          { reason: "startup" },
          {
            model: { provider: "mock", id: "different-id" },
            modelRegistry: {
              find() {
                if (failure === "registry") throw new Error("lookup failed");
                return { provider: "mock", id: "requested-id" };
              },
            },
          },
        ),
      ).toThrow("exited");
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    },
  );

  it("ignores leftover model-pin environment without the pin flag and records the assistant model", () => {
    process.env.PI_SUBAGENTURA_EXPECTED_MODEL = "mock/requested-id";
    const handlers = registerHandlers();
    const ctx = {
      model: { provider: "mock", id: "configured-id" },
      modelRegistry: { find: vi.fn() },
    };
    handlers.get("turn_start")!({ timestamp: 100 }, ctx);
    handlers.get("agent_end")!(
      {
        messages: [
          {
            role: "assistant",
            provider: "mock",
            model: "configured-id",
            stopReason: "stop",
          },
        ],
      },
      ctx,
    );
    expect(ctx.modelRegistry.find).not.toHaveBeenCalled();
    expect(readChildModelEvidence(artifactDir)).toEqual({
      status: "verified",
      actual: { provider: "mock", id: "configured-id" },
    });
  });

  it("does not accept mismatch evidence without a requested model", () => {
    registerHandlers();
    writeFileSync(
      join(artifactDir, "model-evidence.json"),
      JSON.stringify({
        status: "mismatch",
        actual: { provider: "mock", id: "configured-id" },
      }),
    );
    expect(readChildModelEvidence(artifactDir)).toEqual({
      status: "unverified",
    });
  });

  it("fails closed if a pinned child has no requested model identity", () => {
    const handlers = registerHandlers(true);
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("exited");
    });
    expect(() => handlers.get("turn_start")!({ timestamp: 100 }, {})).toThrow(
      "exited",
    );
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(readChildModelEvidence(artifactDir)).toEqual({
      status: "unverified",
    });
  });

  it("binds persisted turns and records activity plus settled completion", () => {
    const handlers = registerHandlers();
    let entries: any[] = [];
    const ctx = {
      sessionManager: {
        getEntries: () => entries,
      },
    };

    handlers.get("before_agent_start")!({}, ctx);
    expect(readActiveTurn()?.started).toBe(false);

    handlers.get("turn_start")!({ timestamp: 100 }, ctx);
    entries = [{ id: "user-1", type: "message", message: { role: "user" } }];
    vi.runAllTimers();
    expect(readActiveTurn()).toMatchObject({ turnId: "user-1", started: true });

    entries.push({ id: "user-2", type: "message", message: { role: "user" } });
    handlers.get("before_provider_request")!({}, ctx);
    handlers.get("tool_execution_start")!(
      { toolName: "bash", toolCallId: "tool-1" },
      ctx,
    );
    handlers.get("tool_execution_end")!(
      { toolName: "bash", toolCallId: "tool-1", isError: true },
      ctx,
    );
    handlers.get("agent_end")!(
      { messages: [{ role: "assistant", stopReason: "stop" }] },
      ctx,
    );
    handlers.get("agent_settled")!({}, ctx);

    expect(readActiveTurn()).toMatchObject({
      turnId: "user-2",
      previousUserEntryId: "user-1",
      started: true,
    });
    const events = readEvents(artifactPath(root, "child"));
    expect(
      events.filter((event) => event.type === "turn_started"),
    ).toHaveLength(2);
    expect(
      events.filter(
        (event) =>
          event.type === "tool_activity" &&
          "turnId" in event &&
          event.turnId === "user-2",
      ),
    ).toMatchObject([
      { phase: "start", tool: "bash" },
      { phase: "end", summary: "bash failed" },
    ]);
    expect(events.at(-1)).toMatchObject({
      type: "completion",
      turnId: "user-2",
      outcome: "done",
      source: "agent_settled",
    });
    expect(events.at(-1)).not.toHaveProperty("agentStopReason");
  });

  it.each(["agent_settled", "session_shutdown", "before_agent_start"])(
    "retires pending turn binds on %s before Pi invalidates the context",
    (boundary) => {
      const handlers = registerHandlers();
      const entries: { id: string; type: string; message: { role: string } }[] =
        [];
      let live = true;
      const ctx = {
        get sessionManager() {
          if (!live) throw new Error("stale extension context");
          return { getEntries: () => entries };
        },
      };

      handlers.get("before_agent_start")!({}, ctx);
      handlers.get("turn_start")!({ timestamp: 100 }, ctx);
      handlers.get("turn_start")!({ timestamp: 101 }, ctx);
      entries.push({
        id: "persisted-user",
        type: "message",
        message: { role: "user" },
      });
      handlers.get(boundary)?.({}, ctx);
      live = false;
      expect(() => vi.runAllTimers()).not.toThrow();

      expect(readEvents(artifactPath(root, "child"))).toMatchObject(
        boundary === "agent_settled"
          ? [
              { type: "turn_started", turnId: "persisted-user" },
              { type: "completion", turnId: "persisted-user", outcome: "done" },
            ]
          : [],
      );
    },
  );

  it("keeps startup auth failure separate from a later successful turn", async () => {
    const handlers = registerHandlers();
    let configuredAuth = false;
    let entries: any[] = [];
    const ctx = {
      model: { provider: "subagentura-faux", id: "faux-model" },
      modelRegistry: {
        getApiKeyAndHeaders: async () =>
          configuredAuth
            ? { ok: true, apiKey: "test-key" }
            : { ok: false, error: "No API key found" },
      },
      sessionManager: { getEntries: () => entries },
    };

    await handlers.get("session_start")!({ reason: "startup" }, ctx);
    expect(readActiveTurn()).toBeNull();
    expect(readEvents(artifactPath(root, "child"))).toMatchObject([
      expect.objectContaining({
        type: "completion",
        turnId: "process",
        outcome: "error",
        source: "explicit",
      }),
    ]);

    configuredAuth = true;
    await handlers.get("session_start")!({ reason: "reload" }, ctx);
    handlers.get("before_agent_start")!({}, ctx);
    entries = [
      { id: "after-login", type: "message", message: { role: "user" } },
    ];
    handlers.get("turn_start")!({ timestamp: 100 }, ctx);
    vi.runAllTimers();
    handlers.get("agent_end")!(
      { messages: [{ role: "assistant", stopReason: "stop" }] },
      ctx,
    );
    handlers.get("agent_settled")!({}, ctx);

    const completions = readEvents(artifactPath(root, "child")).filter(
      (event) => event.type === "completion",
    );
    expect(completions).toMatchObject([
      expect.objectContaining({ turnId: "process", outcome: "error" }),
      expect.objectContaining({
        turnId: "after-login",
        outcome: "done",
        source: "agent_settled",
      }),
    ]);
    expect(completions).toHaveLength(2);
  });

  it("reports missing legacy auth when Pi returns an empty compatibility result", async () => {
    const handlers = registerHandlers();
    const ctx = {
      model: { provider: "subagentura-faux", id: "faux-model" },
      modelRegistry: {
        getApiKeyAndHeaders: async () => ({ ok: true, headers: {} }),
        getRegisteredNativeProvider: () => undefined,
        hasConfiguredAuth: () => false,
      },
      sessionManager: { getEntries: () => [] },
    };

    await handlers.get("session_start")!({ reason: "startup" }, ctx);

    const completions = readEvents(artifactPath(root, "child")).filter(
      (event) => event.type === "completion",
    );
    expect(completions).toMatchObject([
      expect.objectContaining({
        type: "completion",
        turnId: "process",
        outcome: "error",
        source: "explicit",
        exitCode: 1,
        message: "Selected model has no configured authentication.",
        errorMessage: "Selected model has no configured authentication.",
      }),
    ]);
    expect(completions).toHaveLength(1);
  });

  it("reports missing legacy auth when Pi 0.80.6 returns undefined auth fields", async () => {
    const handlers = registerHandlers();
    const ctx = {
      model: { provider: "subagentura-faux", id: "faux-model" },
      modelRegistry: {
        getApiKeyAndHeaders: async () => ({
          ok: true,
          apiKey: undefined,
          headers: undefined,
          env: undefined,
        }),
        getRegisteredNativeProvider: () => undefined,
        hasConfiguredAuth: () => false,
      },
      sessionManager: { getEntries: () => [] },
    };

    await handlers.get("session_start")!({ reason: "startup" }, ctx);

    const completions = readEvents(artifactPath(root, "child")).filter(
      (event) => event.type === "completion",
    );
    expect(completions).toMatchObject([
      expect.objectContaining({
        type: "completion",
        turnId: "process",
        outcome: "error",
        source: "explicit",
        exitCode: 1,
        message: "Selected model has no configured authentication.",
        errorMessage: "Selected model has no configured authentication.",
      }),
    ]);
    expect(completions).toHaveLength(1);
  });

  it("accepts successful auth resolved through endpoint and env fields", async () => {
    const handlers = registerHandlers();
    const ctx = {
      model: { provider: "subagentura-faux", id: "faux-model" },
      modelRegistry: {
        getApiKeyAndHeaders: async () => ({
          ok: true,
          baseUrl: "https://native-provider.invalid/v1",
          env: { REGION: "local-test" },
        }),
        getRegisteredNativeProvider: () => undefined,
        hasConfiguredAuth: () => false,
      },
      sessionManager: { getEntries: () => [] },
    };

    await handlers.get("session_start")!({ reason: "startup" }, ctx);
    await Promise.resolve();

    expect(
      readEvents(artifactPath(root, "child")).filter(
        (event) => event.type === "completion",
      ),
    ).toEqual([]);
  });

  it("accepts keyless auth headers when the configured-auth snapshot is stale", async () => {
    const handlers = registerHandlers();
    const ctx = {
      model: { provider: "subagentura-faux", id: "faux-model" },
      modelRegistry: {
        getApiKeyAndHeaders: async () => ({
          ok: true,
          apiKey: undefined,
          headers: { "x-test-auth": "local-test" },
        }),
        getRegisteredNativeProvider: () => undefined,
        hasConfiguredAuth: () => false,
      },
      sessionManager: { getEntries: () => [] },
    };

    await handlers.get("session_start")!({ reason: "startup" }, ctx);

    expect(
      readEvents(artifactPath(root, "child")).filter(
        (event) => event.type === "completion",
      ),
    ).toEqual([]);
  });

  it("does not append a late startup auth failure after an agent run starts", async () => {
    const handlers = registerHandlers();
    let resolveAuth!: (result: { ok: boolean; error?: string }) => void;
    const pendingAuth = new Promise<{ ok: boolean; error?: string }>(
      (resolve) => {
        resolveAuth = resolve;
      },
    );
    const ctx = {
      model: { provider: "subagentura-faux", id: "faux-model" },
      modelRegistry: { getApiKeyAndHeaders: () => pendingAuth },
      sessionManager: { getEntries: () => [] },
    };

    handlers.get("session_start")!({ reason: "startup" }, ctx);
    handlers.get("before_agent_start")!({}, ctx);
    resolveAuth({ ok: false, error: "No API key found" });
    await pendingAuth;

    expect(
      readEvents(artifactPath(root, "child")).filter(
        (event) => event.type === "completion",
      ),
    ).toEqual([]);
  });

  it("retains the newest active tool across concurrent starts", () => {
    const handlers = registerHandlers();
    const entries = [
      { id: "turn-tools", type: "message", message: { role: "user" } },
    ];
    const ctx = { sessionManager: { getEntries: () => entries } };

    handlers.get("before_agent_start")!({}, ctx);
    handlers.get("before_provider_request")!({}, ctx);
    handlers.get("tool_execution_start")!(
      { toolName: "bash", toolCallId: "tool-1" },
      ctx,
    );
    handlers.get("tool_execution_start")!(
      { toolName: "npm_test", toolCallId: "tool-2" },
      ctx,
    );

    expect(readActiveTurn()).toMatchObject({
      activeTools: [
        { name: "bash", callId: "tool-1" },
        { name: "npm_test", callId: "tool-2" },
      ],
      lastTool: "npm_test",
    });

    handlers.get("tool_execution_end")!(
      { toolName: "bash", toolCallId: "tool-1" },
      ctx,
    );
    expect(readActiveTurn()).toMatchObject({
      activeTools: [{ name: "npm_test", callId: "tool-2" }],
      lastTool: "npm_test",
    });

    handlers.get("tool_execution_end")!(
      { toolName: "npm_test", toolCallId: "tool-2" },
      ctx,
    );
    expect(readActiveTurn()).toMatchObject({
      activeTools: [],
      lastTool: "npm_test",
    });
  });

  it("records an error completion and supports getBranch fallback", () => {
    const handlers = registerHandlers();
    let branch: any[] = [];
    const ctx = {
      sessionManager: {
        getBranch: () => branch,
      },
    };

    handlers.get("before_agent_start")!({}, ctx);
    branch = [{ id: "user-error", type: "message", message: { role: "user" } }];
    handlers.get("before_provider_request")!({}, ctx);
    handlers.get("agent_end")!(
      {
        messages: [
          {
            role: "assistant",
            stopReason: "error",
            errorMessage: "provider failed",
          },
        ],
      },
      ctx,
    );
    handlers.get("agent_settled")!({}, ctx);

    expect(readEvents(artifactPath(root, "child")).at(-1)).toMatchObject({
      type: "completion",
      turnId: "user-error",
      outcome: "error",
      exitCode: 1,
      errorMessage: "provider failed",
      agentStopReason: "error",
    });
  });

  it("records an aborted assistant settlement as a quietable error", () => {
    const handlers = registerHandlers();
    const entries: any[] = [];
    const ctx = { sessionManager: { getEntries: () => entries } };

    handlers.get("before_agent_start")!({}, ctx);
    entries.push({
      id: "user-aborted",
      type: "message",
      message: { role: "user" },
    });
    handlers.get("turn_start")!({ timestamp: 100 }, ctx);
    vi.runAllTimers();
    handlers.get("before_provider_request")!({}, ctx);
    handlers.get("agent_end")!(
      {
        messages: [
          {
            role: "assistant",
            stopReason: "aborted",
            errorMessage: "Operation aborted",
          },
        ],
      },
      ctx,
    );
    handlers.get("agent_settled")!({}, ctx);

    expect(readEvents(artifactPath(root, "child")).at(-1)).toMatchObject({
      type: "completion",
      turnId: "user-aborted",
      outcome: "error",
      source: "agent_settled",
      agentStopReason: "aborted",
      errorMessage: "Operation aborted",
    });
  });

  it("requires ARTIFACT_DIR when registering", () => {
    delete process.env.ARTIFACT_DIR;
    expect(() => registerHandlers()).toThrow(/requires ARTIFACT_DIR/);
  });
});
