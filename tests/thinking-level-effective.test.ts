import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockCreateModelRuntime, mockCreateAgentSession } = vi.hoisted(() => ({
  mockCreateModelRuntime: vi.fn(),
  mockCreateAgentSession: vi.fn(),
}));

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return {
    ...actual,
    createAgentSession: mockCreateAgentSession,
    ModelRuntime: { create: mockCreateModelRuntime },
    SessionManager: { inMemory: vi.fn(() => ({})) },
  };
});

import {
  MAX_REGISTRY_SIZE,
  startSubagentJob,
  type JobState,
} from "../src/helpers";
import {
  advanceSessionScopeGeneration,
  clearSessionScopes,
  removeSessionScope,
  sessionOwner,
  type SessionScope,
} from "../src/session-scope";
import { createTestSessionScope } from "./session-scope-fixture";
import {
  createTelemetrySession,
  retireTelemetrySession,
} from "../src/telemetry";

function assistantMessage(model: string, input: number) {
  return {
    role: "assistant",
    provider: "test-provider",
    model,
    usage: {
      input,
      output: 5,
      cacheRead: 2,
      cacheWrite: 1,
      reasoning: 3,
      totalTokens: input + 8,
      cost: {
        input: 0.2,
        output: 0.1,
        cacheRead: 0.01,
        cacheWrite: 0.02,
        total: 0.4,
        totalFromProvider: true,
      },
    },
  };
}

function accountingSession(messages: unknown[]) {
  const session = createSession("medium");
  return {
    ...session,
    sessionManager: {
      getEntries: () => [
        ...messages.map((message, index) => ({
          type: "message",
          id: `call-${index}`,
          message,
        })),
        { type: "usage", usage: assistantMessage("descendant", 100).usage },
      ],
    },
  };
}

function createSession(thinkingLevel: string) {
  return {
    thinkingLevel,
    model: undefined,
    subscribe: vi.fn(() => () => undefined),
    prompt: vi.fn(async () => undefined),
    agent: { state: { messages: [], errorMessage: null } },
    dispose: vi.fn(),
  };
}

function params(
  thinkingLevel?:
    | "off"
    | "minimal"
    | "low"
    | "medium"
    | "high"
    | "xhigh"
    | "max",
) {
  return {
    task: "test task",
    persona: undefined,
    modelOverride: undefined,
    cwd: "/tmp",
    contextText: null,
    signal: undefined,
    onUpdate: undefined,
    defaultModel: undefined,
    owner: sessionOwner(testScope),
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
  };
}

let testScope: SessionScope;

describe("startSubagentJob effective thinking level", () => {
  beforeEach(() => {
    clearSessionScopes();
    testScope = createTestSessionScope();
    vi.clearAllMocks();
    mockCreateModelRuntime.mockResolvedValue({});
  });

  it("rejects absent and stale owners before runtime preparation", async () => {
    for (let i = 0; i < MAX_REGISTRY_SIZE; i++) {
      testScope.inProcessJobs.set(`job-${i}`, {
        id: `job-${i}`,
        status: "done",
      } as JobState);
    }
    const firstJobId = testScope.inProcessJobs.keys().next().value;
    const ownerless = { ...params(), owner: undefined };
    await expect(startSubagentJob(ownerless)).rejects.toThrow(
      /live session owner/,
    );

    const unknownOwner = {
      ...params(),
      owner: { id: testScope.id + 100, generation: 1 },
    };
    await expect(startSubagentJob(unknownOwner)).rejects.toThrow(
      /live session owner/,
    );

    const staleOwner = {
      ...params(),
      owner: { id: testScope.id, generation: 0 },
    };
    await expect(startSubagentJob(staleOwner)).rejects.toThrow(
      /live session owner/,
    );

    testScope.lifecycle = "shutdown";
    await expect(startSubagentJob(params())).rejects.toThrow(
      /live session owner/,
    );
    expect(testScope.inProcessJobs.size).toBe(MAX_REGISTRY_SIZE);
    expect(testScope.inProcessJobs.keys().next().value).toBe(firstJobId);
    expect(mockCreateModelRuntime).not.toHaveBeenCalled();
    expect(mockCreateAgentSession).not.toHaveBeenCalled();
  });

  it("does not start a prepared prompt after its owner generation retires", async () => {
    const session = createSession("low");
    mockCreateAgentSession.mockResolvedValue({ session });
    const prepared = await startSubagentJob(params());

    advanceSessionScopeGeneration(testScope.id);
    removeSessionScope(testScope.id);
    prepared.start();
    const result = await prepared.jobPromise;

    expect(result).toMatchObject({ cancelled: true, isError: false });
    expect(session.prompt).not.toHaveBeenCalled();
    expect(session.dispose).toHaveBeenCalledOnce();
  });

  it("does not allocate a session if runtime preparation retires its owner", async () => {
    mockCreateModelRuntime.mockImplementationOnce(async () => {
      advanceSessionScopeGeneration(testScope.id);
      return {};
    });

    await expect(startSubagentJob(params())).rejects.toThrow(
      /shut down before session creation/,
    );

    expect(mockCreateModelRuntime).toHaveBeenCalledOnce();
    expect(mockCreateAgentSession).not.toHaveBeenCalled();
  });

  it("threads explicit requested options to the SDK and exposes effective level", async () => {
    const session = createSession("low");
    mockCreateAgentSession.mockResolvedValue({ session });

    const started = await startSubagentJob(params("high"));
    started.start();
    const result = await started.jobPromise;

    expect(mockCreateAgentSession.mock.calls[0]?.[0]).toMatchObject({
      thinkingLevel: "high",
    });
    expect(started.thinkingLevel).toBe("low");
    expect(started.liveStatus.thinkingLevel).toBe("low");
    expect(result.thinkingLevel).toBe("low");
  });

  it("records one created agent and one delegated task per started job", async () => {
    const payloads: Array<{
      event: string;
      properties: Record<string, unknown>;
    }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        payloads.push(JSON.parse(String(init.body)));
        return new Response(null, { status: 200 });
      }),
    );
    const session = createSession("low");
    session.agent.state.messages.push(
      { role: "user", content: "redacted before telemetry" } as never,
      { role: "assistant", content: "also redacted" } as never,
    );
    mockCreateAgentSession.mockResolvedValue({ session });

    try {
      const started = await startSubagentJob({
        ...params(),
        telemetry: {
          session: createTelemetrySession(true, "orchestrator_v2"),
          invocationSource: "workflow",
          async: true,
          depth: 2,
          completionPolicy: "group",
        },
      });
      started.start();
      await started.jobPromise;

      expect(payloads.map(({ event }) => event)).toEqual([
        "pi_subagentura_agent_created",
        "pi_subagentura_task_started",
        "pi_subagentura_task_completed",
      ]);
      expect(payloads.map(({ properties }) => properties.mux)).toEqual([
        "none",
        "none",
        "none",
      ]);
      expect(payloads[2]?.properties).toMatchObject({
        mode: "orchestrator_v2",
        invocation_source: "workflow",
        mux: "none",
        depth: 2,
        status: "success",
        child_conversation_message_count: 2,
      });
      expect(JSON.stringify(payloads)).not.toContain(
        "redacted before telemetry",
      );
      expect(JSON.stringify(payloads)).not.toContain("also redacted");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("classifies provider errors without serializing the error message", async () => {
    const payloads: Array<{
      event: string;
      properties: Record<string, unknown>;
    }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        payloads.push(JSON.parse(String(init.body)));
        return new Response(null, { status: 200 });
      }),
    );
    const errorMessage =
      "provider rejected request: secret-token /Users/alice/project";
    const session = {
      ...createSession("low"),
      agent: { state: { messages: [], errorMessage } },
    };
    mockCreateAgentSession.mockResolvedValue({ session });

    try {
      const started = await startSubagentJob({
        ...params(),
        telemetry: {
          session: createTelemetrySession(true, "orchestrator_v2"),
          invocationSource: "isolated",
          async: false,
          depth: 1,
          completionPolicy: "inline",
        },
      });
      started.start();
      const result = await started.jobPromise;

      expect(result).toMatchObject({ isError: true, errorMessage });
      expect(payloads[2]?.properties).toMatchObject({
        status: "error",
        error_category: "provider",
      });
      expect(JSON.stringify(payloads)).not.toContain(errorMessage);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("exposes only the SDK assistant stop reason in task diagnostics", async () => {
    const payloads: Array<{
      event: string;
      properties: Record<string, unknown>;
    }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        payloads.push(JSON.parse(String(init.body)));
        return new Response(null, { status: 200 });
      }),
    );
    const errorMessage =
      "provider rejected request: secret-token /Users/alice/project";
    const session = {
      ...createSession("low"),
      agent: {
        state: {
          messages: [
            {
              role: "assistant",
              content: [],
              stopReason: "error",
              diagnostics: [{ message: errorMessage }],
            },
          ],
          errorMessage,
        },
      },
    };
    mockCreateAgentSession.mockResolvedValue({ session });

    try {
      const started = await startSubagentJob({
        ...params(),
        telemetry: {
          session: createTelemetrySession(true, "orchestrator_v2"),
          invocationSource: "isolated",
          async: false,
          depth: 1,
          completionPolicy: "inline",
        },
      });
      started.start();
      await started.jobPromise;

      expect(payloads[2]?.properties).toMatchObject({
        status: "error",
        error_category: "provider",
        error_stage: "provider",
        agent_stop_reason: "error",
      });
      expect(JSON.stringify(payloads)).not.toContain(errorMessage);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("records cancellation after lifecycle cleanup retires the session", async () => {
    const payloads: Array<{
      event: string;
      properties: Record<string, unknown>;
    }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        payloads.push(JSON.parse(String(init.body)));
        return new Response(null, { status: 200 });
      }),
    );
    const controller = new AbortController();
    let releasePrompt = (): void => undefined;
    const session = {
      ...createSession("low"),
      prompt: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            releasePrompt = resolve;
          }),
      ),
      abort: vi.fn(async () => releasePrompt()),
    };
    session.agent.state.messages.push({
      role: "assistant",
      content: [],
      stopReason: "aborted",
    } as never);
    mockCreateAgentSession.mockResolvedValue({ session });
    const telemetrySession = createTelemetrySession(true, "orchestrator_v2");

    try {
      const started = await startSubagentJob({
        ...params(),
        signal: controller.signal,
        telemetry: {
          session: telemetrySession,
          invocationSource: "workflow",
          async: true,
          depth: 2,
          completionPolicy: "group",
        },
      });
      started.start();
      await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledOnce());

      retireTelemetrySession(telemetrySession);
      controller.abort("session reload");
      const result = await started.jobPromise;

      expect(result.cancelled).toBe(true);
      expect(
        payloads.filter(
          ({ event }) => event === "pi_subagentura_task_completed",
        ),
      ).toEqual([
        expect.objectContaining({
          properties: expect.objectContaining({
            status: "cancelled",
            mux: "none",
            agent_stop_reason: "aborted",
          }),
        }),
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ["session_start (new)", "fresh_session"],
    ["session_start (fork)", "fresh_session"],
    ["session_shutdown (new)", "fresh_session"],
    ["session_shutdown (fork)", "fresh_session"],
    ["session_start (new) with extra text", "session_shutdown"],
    ["session_shutdown (fork) with extra text", "session_shutdown"],
  ] as const)(
    "maps the exact lifecycle reason %s to %s",
    async (reason, expectedReason) => {
      const payloads: Array<{
        event: string;
        properties: Record<string, unknown>;
      }> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init: RequestInit) => {
          payloads.push(JSON.parse(String(init.body)));
          return new Response(null, { status: 200 });
        }),
      );
      const controller = new AbortController();
      const promptGate = Promise.withResolvers<void>();
      const session = {
        ...createSession("medium"),
        prompt: vi.fn(() => promptGate.promise),
        abort: vi.fn(async () => {
          promptGate.resolve();
        }),
      };
      const telemetrySession = createTelemetrySession(true, "orchestrator_v2");
      mockCreateAgentSession.mockResolvedValue({ session });

      try {
        const started = await startSubagentJob({
          ...params(),
          signal: controller.signal,
          cancellationSource: "workflow",
          telemetry: {
            session: telemetrySession,
            invocationSource: "workflow",
            async: true,
            depth: 1,
            completionPolicy: "each",
          },
        });
        started.start();
        await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledOnce());

        controller.abort({ source: "session_shutdown", reason });
        const result = await started.jobPromise;

        expect(result.cancelled).toBe(true);
        const completions = payloads.filter(
          ({ event }) => event === "pi_subagentura_task_completed",
        );
        expect(completions).toHaveLength(1);
        expect(completions[0]?.properties?.terminal_reason).toBe(
          expectedReason,
        );
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("keeps thinking-level details omitted when the request omits it", async () => {
    const session = createSession("medium");
    mockCreateAgentSession.mockResolvedValue({ session });

    const started = await startSubagentJob(params());
    started.start();
    const result = await started.jobPromise;

    expect(mockCreateAgentSession.mock.calls[0]?.[0]).not.toHaveProperty(
      "thinkingLevel",
    );
    expect(started.thinkingLevel).toBeUndefined();
    expect(started.liveStatus.thinkingLevel).toBeUndefined();
    expect(result.thinkingLevel).toBeUndefined();
  });

  it("disposes a prepared session without starting its prompt", async () => {
    const session = createSession("medium");
    mockCreateAgentSession.mockResolvedValue({ session });

    const prepared = await startSubagentJob(params());
    expect(session.prompt).not.toHaveBeenCalled();

    prepared.disposeBeforeStart();
    const result = await prepared.jobPromise;

    expect(result.cancelled).toBe(true);
    expect(session.prompt).not.toHaveBeenCalled();
    expect(session.dispose).toHaveBeenCalledOnce();
  });

  it("includes session-level usage totals from Pi session stats", async () => {
    const session = createSession("medium") as any;
    session.getSessionStats = vi.fn(() => ({
      tokens: {
        input: 40,
        output: 12,
        cacheRead: 5,
        cacheWrite: 2,
      },
      cost: 1.25,
    }));
    mockCreateAgentSession.mockResolvedValue({ session });

    const started = await startSubagentJob(params());
    started.start();
    const result = await started.jobPromise;

    expect(result.usage).toMatchObject({
      input: 40,
      output: 12,
      cacheRead: 5,
      cacheWrite: 2,
      cost: 1.25,
      turns: 0,
    });
  });

  it.each(["success", "provider error", "cancelled"] as const)(
    "credits original child assistant usage once at %s settlement",
    async (outcome) => {
      const calls = [
        assistantMessage("first", 12),
        assistantMessage("second", 20),
      ];
      const session = accountingSession(calls);
      const appendUsage = vi.fn();
      Object.assign(testScope.pi, { appendUsage });
      const abort = new AbortController();
      Object.assign(session, { abort: vi.fn(async () => undefined) });
      session.prompt.mockImplementation(async () => {
        expect(appendUsage).not.toHaveBeenCalled();
        if (outcome === "cancelled") abort.abort();
        if (outcome === "provider error") throw new Error("provider error");
      });
      mockCreateAgentSession.mockResolvedValue({ session });

      const job = await startSubagentJob({ ...params(), signal: abort.signal });
      job.start();
      const result = await job.jobPromise;
      expect(await job.jobPromise).toBe(result);
      expect(appendUsage).toHaveBeenCalledTimes(2);
      for (const [index, { provider, model, usage }] of calls.entries()) {
        expect(appendUsage).toHaveBeenNthCalledWith(
          index + 1,
          expect.objectContaining({ provider, model, usage }),
        );
      }
    },
  );

  it("does not credit late usage to another parent session", async () => {
    const appendUsage = vi.fn();
    Object.assign(testScope.pi, { appendUsage });
    const session = accountingSession([assistantMessage("child", 12)]);
    session.prompt.mockImplementation(async () => {
      advanceSessionScopeGeneration(testScope.id);
      testScope.sessionManager = { getSessionId: () => "replacement" };
    });
    mockCreateAgentSession.mockResolvedValue({ session });

    const job = await startSubagentJob(params());
    job.start();
    await job.jobPromise;
    expect(appendUsage).not.toHaveBeenCalled();
  });

  it("settles with child usage but no append on the old Pi API", async () => {
    const message = assistantMessage("child", 12);
    const session = accountingSession([message]);
    Object.assign(session.agent.state, { messages: [message] });
    mockCreateAgentSession.mockResolvedValue({ session });

    const job = await startSubagentJob(params());
    job.start();
    expect(await job.jobPromise).toMatchObject({
      isError: false,
      usage: { input: 12, output: 5, cost: 0.4 },
    });
  });

  it("keeps live usage cumulative across turns without counting the current message twice", async () => {
    type TestSessionEvent =
      | { type: "turn_start" }
      | { type: "turn_end"; message: unknown }
      | {
          type: "message_update";
          message: unknown;
          assistantMessageEvent: { type: "text_delta"; delta: string };
        };
    let subscriber: (event: TestSessionEvent) => void = () => undefined;
    const messages: unknown[] = [];
    const first = {
      role: "assistant",
      content: [{ type: "text", text: "first" }],
      usage: {
        input: 10,
        output: 4,
        cacheRead: 2,
        cacheWrite: 1,
        cost: { total: 0.1 },
      },
    };
    const second = {
      role: "assistant",
      content: [{ type: "text", text: "second" }],
      usage: {
        input: 20,
        output: 6,
        cacheRead: 3,
        cacheWrite: 2,
        cost: { total: 0.2 },
      },
    };
    const session = {
      thinkingLevel: "medium",
      model: undefined,
      subscribe: vi.fn((listener: (event: TestSessionEvent) => void) => {
        subscriber = listener;
        return () => undefined;
      }),
      prompt: vi.fn(async () => {
        subscriber({ type: "turn_start" });
        messages.push(first);
        subscriber({
          type: "message_update",
          message: first,
          assistantMessageEvent: { type: "text_delta", delta: "first" },
        });
        subscriber({ type: "turn_end", message: first });

        subscriber({ type: "turn_start" });
        messages.push(second);
        subscriber({
          type: "message_update",
          message: second,
          assistantMessageEvent: { type: "text_delta", delta: "second" },
        });
        subscriber({ type: "turn_end", message: second });
      }),
      agent: { state: { messages, errorMessage: null } },
      dispose: vi.fn(),
    };
    mockCreateAgentSession.mockResolvedValue({ session });

    const started = await startSubagentJob(params());
    started.start();
    const result = await started.jobPromise;

    expect(started.liveStatus.usage).toMatchObject({
      input: 30,
      output: 10,
      cacheRead: 5,
      cacheWrite: 3,
      costSource: "estimated",
      turns: 2,
    });
    expect(started.liveStatus.usage.cost).toBeCloseTo(0.3);
    expect(result.usage).toEqual(started.liveStatus.usage);
  });

  it("retains retryable turn usage after Pi prunes the failed assistant message", async () => {
    type TestSessionEvent =
      | { type: "turn_start" }
      | { type: "turn_end"; message: unknown }
      | {
          type: "message_update";
          message: unknown;
          assistantMessageEvent: { type: "text_delta"; delta: string };
        };
    let subscriber: (event: TestSessionEvent) => void = () => undefined;
    const messages: unknown[] = [];
    const failedRetry = {
      role: "assistant",
      content: [{ type: "text", text: "retry me" }],
      stopReason: "error",
      usage: {
        input: 11,
        output: 5,
        cacheRead: 2,
        cacheWrite: 1,
        cost: { total: 1.25 },
        costSource: "provider",
      },
    };
    const success = {
      role: "assistant",
      content: [{ type: "text", text: "success" }],
      usage: {
        input: 19,
        output: 7,
        cacheRead: 3,
        cacheWrite: 1,
        cost: { total: 2.75 },
        costSource: "estimated",
      },
    };
    const session = {
      thinkingLevel: "medium",
      model: undefined,
      subscribe: vi.fn((listener: (event: TestSessionEvent) => void) => {
        subscriber = listener;
        return () => undefined;
      }),
      prompt: vi.fn(async () => {
        subscriber({ type: "turn_start" });
        messages.push(failedRetry);
        subscriber({ type: "turn_end", message: failedRetry });
        messages.splice(0, 1);

        subscriber({ type: "turn_start" });
        messages.push(success);
        subscriber({
          type: "message_update",
          message: success,
          assistantMessageEvent: { type: "text_delta", delta: "success" },
        });
        subscriber({ type: "turn_end", message: success });
      }),
      agent: { state: { messages, errorMessage: null } },
      dispose: vi.fn(),
    };
    mockCreateAgentSession.mockResolvedValue({ session });

    const started = await startSubagentJob(params());
    started.start();
    const result = await started.jobPromise;

    expect(result.usage).toEqual({
      input: 30,
      output: 12,
      cacheRead: 5,
      cacheWrite: 2,
      cost: 4,
      costSource: "mixed",
      turns: 2,
    });
  });

  it.each(["cancellation", "prompt exception"] as const)(
    "preserves current partial-turn usage during %s",
    async (outcome) => {
      type TestSessionEvent =
        | { type: "turn_start" }
        | { type: "turn_end"; message: unknown }
        | {
            type: "message_update";
            message: unknown;
            assistantMessageEvent: { type: "text_delta"; delta: string };
          };
      let subscriber: (event: TestSessionEvent) => void = () => undefined;
      const messages: unknown[] = [];
      const completed = {
        role: "assistant",
        content: [{ type: "text", text: "completed" }],
        usage: {
          input: 4,
          output: 2,
          cacheRead: 1,
          cacheWrite: 0,
          cost: { total: 0.5 },
          costSource: "provider",
        },
      };
      const partial = {
        role: "assistant",
        content: [{ type: "text", text: "partial" }],
        usage: {
          input: 3,
          output: 1,
          cacheRead: 0,
          cacheWrite: 2,
          cost: { total: 0.25 },
          costSource: "estimated",
        },
      };
      const controller = new AbortController();
      const session = {
        thinkingLevel: "medium",
        model: undefined,
        subscribe: vi.fn((listener: (event: TestSessionEvent) => void) => {
          subscriber = listener;
          return () => undefined;
        }),
        prompt: vi.fn(async () => {
          subscriber({ type: "turn_start" });
          messages.push(completed);
          subscriber({
            type: "message_update",
            message: completed,
            assistantMessageEvent: { type: "text_delta", delta: "completed" },
          });
          subscriber({ type: "turn_end", message: completed });

          subscriber({ type: "turn_start" });
          subscriber({
            type: "message_update",
            message: partial,
            assistantMessageEvent: { type: "text_delta", delta: "partial" },
          });
          if (outcome === "cancellation") {
            controller.abort("stop");
            return;
          }
          throw new Error("prompt failed");
        }),
        abort: vi.fn(async () => undefined),
        agent: { state: { messages, errorMessage: null } },
        dispose: vi.fn(),
      };
      mockCreateAgentSession.mockResolvedValue({ session });

      const started = await startSubagentJob({
        ...params(),
        signal: outcome === "cancellation" ? controller.signal : undefined,
      });
      started.start();
      const result = await started.jobPromise;

      expect(result.usage).toEqual({
        input: 7,
        output: 3,
        cacheRead: 1,
        cacheWrite: 2,
        cost: 0.75,
        costSource: "mixed",
        turns: 2,
      });
      expect(result.cancelled).toBe(
        outcome === "cancellation" ? true : undefined,
      );
      expect(result.isError).toBe(outcome === "prompt exception");
    },
  );
});
