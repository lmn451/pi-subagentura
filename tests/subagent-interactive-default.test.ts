/**
 * Focused tool-lifecycle coverage for coordinated completion defaults and
 * prompt running-footer refreshes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const {
  mockCancelInteractiveSubagent,
  mockLaunchInteractiveSubagent,
  mockPaneLivenessSnapshot,
  mockUpsertOrchestratorRoutingEntry,
} = vi.hoisted(() => ({
  mockCancelInteractiveSubagent: vi.fn(),
  mockLaunchInteractiveSubagent: vi.fn(),
  mockPaneLivenessSnapshot: vi.fn(),
  mockUpsertOrchestratorRoutingEntry: vi.fn(),
}));

vi.mock("../src/interactive-tmux", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/interactive-tmux")>();
  return {
    ...actual,
    launchInteractiveSubagent: mockLaunchInteractiveSubagent,
    cancelInteractiveSubagent: mockCancelInteractiveSubagent,
  };
});

vi.mock("../src/orchestrator-routing", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/orchestrator-routing")>();
  return {
    ...actual,
    upsertOrchestratorRoutingEntry: mockUpsertOrchestratorRoutingEntry,
  };
});

import registerExtension from "../src/subagent";
import {
  formatInteractiveState,
  type InteractiveSubagentState,
} from "../src/interactive-tmux";
import { registerCompletionMember } from "../src/completion-coordinator";
import { __setTmuxMultiplexer } from "../src/multiplexer";
import { TmuxMultiplexer } from "../src/multiplexer-tmux";
import {
  clearSessionScopes,
  sessionOwner,
  getSessionScopes,
  registerSessionScope,
} from "../src/session-scope";
import { createTestSessionScope } from "./session-scope-fixture";
import { InteractiveParams } from "../src/schemas";
import { registerInteractiveSubagentTools } from "../src/tools/interactive";
import { createTelemetrySession } from "../src/telemetry";

const savedTmux = process.env.TMUX;

/** Minimal ctx for the tool's execute signature. */
function mockCtx() {
  return {
    cwd: "/tmp",
    ui: { notify: vi.fn(), setStatus: vi.fn() },
    sessionManager: {
      getBranch: vi.fn().mockReturnValue([]),
      buildSessionProjection: vi.fn().mockReturnValue({ messages: [] }),
      getSessionId: vi.fn().mockReturnValue("test-session-id"),
    },
  };
}

/** Find the subagent_interactive tool def from the registered API. */
function getInteractiveToolDef(api: {
  registerTool: ReturnType<typeof vi.fn>;
}) {
  return api.registerTool.mock.calls.find(
    ([t]: any[]) => t.name === "subagent_interactive",
  )?.[0];
}

function getCancelToolDef(api: { registerTool: ReturnType<typeof vi.fn> }) {
  return api.registerTool.mock.calls.find(
    ([tool]: any[]) => tool.name === "cancel_interactive_subagent",
  )?.[0];
}

function getStatusToolDef(api: { registerTool: ReturnType<typeof vi.fn> }) {
  return api.registerTool.mock.calls.find(
    ([tool]: any[]) => tool.name === "get_interactive_subagent_status",
  )?.[0];
}

function mockInteractiveState(status = "running") {
  return {
    id: "abc12345",
    name: "Test",
    task: "t",
    paneId: "%99",
    sessionFile: "/tmp/sess.jsonl",
    cwd: "/tmp",
    startedAt: Date.now(),
    status,
    mux: "tmux",
    attachCommand: "tmux attach -t s",
    selectPaneCommand: "tmux select-pane -t '%99'",
    launchScriptFile: "/tmp/launch.sh",
    artifactDir: "/tmp/artifacts/abc12345",
  };
}
function getRenderedText(value: unknown): string {
  if (value && typeof value === "object" && "text" in value) {
    return typeof value.text === "string" ? value.text : "";
  }
  return "";
}

type TelemetryPayloadForTest = {
  event?: string;
  properties?: unknown;
};

function captureTelemetryPayloads(): TelemetryPayloadForTest[] {
  const payloads: TelemetryPayloadForTest[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input, init) => {
      const payload: unknown = JSON.parse(String(init?.body));
      if (payload && typeof payload === "object" && "event" in payload) {
        payloads.push({
          event: typeof payload.event === "string" ? payload.event : undefined,
          properties: "properties" in payload ? payload.properties : undefined,
        });
      }
      return new Response(null, { status: 200 });
    }),
  );
  return payloads;
}
describe("subagent_interactive tool lifecycle", () => {
  let api: ReturnType<typeof setupExtension>;

  function setupExtension() {
    const _api = {
      events: { on: vi.fn() },
      registerTool: vi.fn(),
      registerMessageRenderer: vi.fn(),
      registerFlag: vi.fn(),
      getFlag: vi.fn().mockReturnValue(false),
      sendMessage: vi.fn(),
      sendUserMessage: vi.fn(),
      on: vi.fn(),
    };
    registerExtension(_api as any);
    const scope = getSessionScopes().find(
      (candidate) => candidate.pi === (_api as unknown),
    )!;
    return Object.assign(_api, { scope });
  }
  function setupScopeLessExtension() {
    const _api = {
      registerTool: vi.fn(),
      registerMessageRenderer: vi.fn(),
      registerEntryRenderer: vi.fn(),
      appendEntry: vi.fn(),
      registerFlag: vi.fn(),
      getFlag: vi.fn().mockReturnValue(false),
      sendMessage: vi.fn(),
      sendUserMessage: vi.fn(),
      on: vi.fn(),
    };
    registerInteractiveSubagentTools(
      _api as unknown as Parameters<typeof registerInteractiveSubagentTools>[0],
    );
    return _api;
  }

  /** Bind ui + sessionManager onto the registered session context. */
  function startSession(ctx: ReturnType<typeof mockCtx>): void {
    const handler = (api.on as any).mock.calls.find(
      ([event]: [string]) => event === "session_start",
    )?.[1] as Function;
    handler({ reason: "new" }, ctx);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    clearSessionScopes();
    const g = globalThis as any;
    g.__piSubagenturaInteractivePollerHandle = undefined;
    api = setupExtension() as any;
    startSession(mockCtx());
    api.scope.telemetry = createTelemetrySession(false);
    mockLaunchInteractiveSubagent.mockReset();
    mockCancelInteractiveSubagent.mockReset();
    mockPaneLivenessSnapshot.mockReset().mockResolvedValue(() => "alive");
    const mux = new TmuxMultiplexer();
    vi.spyOn(mux, "getPaneLivenessSnapshotAsync").mockImplementation(
      mockPaneLivenessSnapshot,
    );
    __setTmuxMultiplexer(mux);
    mockUpsertOrchestratorRoutingEntry.mockReset();
    mockCancelInteractiveSubagent.mockReturnValue(
      mockInteractiveState("cancelled"),
    );
    mockLaunchInteractiveSubagent.mockReturnValue(mockInteractiveState());
  });

  it.each([undefined, "Custom label"])(
    "applies the profile separately from label %s",
    async (name) => {
      const register = api.events.on.mock.calls.find(
        ([event]) => event === "pi-subagentura:runtime-agent-register:v1",
      )![1];
      register({
        version: 1,
        name: "reviewer",
        definition: {
          description: "Review",
          systemPrompt: "Review changes.",
          model: "default",
          thinkingLevel: "low",
          tools: [],
        },
      });
      const overrides = name
        ? { model: "vendor/org/override-v2.1:free", thinkingLevel: "high" }
        : {};
      await getInteractiveToolDef(api).execute(
        "id",
        {
          agent: "reviewer",
          name,
          task: "test",
          persona: "Be concise.",
          ...overrides,
        },
        undefined,
        undefined,
        {
          ...mockCtx(),
          model: { provider: "parent" },
          modelRegistry: {
            getAll: () => [
              {
                provider: "vendor",
                id: name ? "org/override-v2.1:free" : "default",
              },
            ],
          },
        },
      );
      expect(mockLaunchInteractiveSubagent).toHaveBeenCalledWith(
        expect.objectContaining({
          name: name ?? "reviewer",
          model: "vendor/default",
          modelProvider: "vendor",
          thinkingLevel: "low",
          ...overrides,
          persona: "Review changes.\n\nBe concise.",
          tools: [],
        }),
      );
    },
  );

  it.each([undefined, "", "missing", "vendor/default:high", "foo*", "vendor/"])(
    "rejects invalid named models before pane creation: %s",
    async (model) => {
      const register = api.events.on.mock.calls.find(
        ([event]) => event === "pi-subagentura:runtime-agent-register:v1",
      )![1];
      register({
        version: 1,
        name: "reader",
        definition: {
          description: "Read",
          systemPrompt: "Read.",
          model: "default",
        },
      });
      const ctx = {
        ...mockCtx(),
        model: { provider: "vendor" },
        modelRegistry: {
          getAll: () => [
            { provider: "vendor", id: "default" },
            { provider: "other", id: "default" },
            { provider: "unrelated", id: "private" },
          ],
        },
      };
      const result = await getInteractiveToolDef(api).execute(
        "id",
        { agent: "reader", task: "read", model },
        undefined,
        undefined,
        ctx,
      );
      expect(result.isError).toBe(true);
      const text = result.content[0].text;
      expect(text).not.toContain("unrelated");
      if (model === undefined) {
        expect(text).toMatch(/ambiguous/i);
        expect(text).toContain("vendor/default");
        expect(text).toContain("other/default");
      } else {
        expect(text).toMatch(/unknown model|cannot be empty/i);
        expect(text).not.toContain("other/default");
      }
      expect(mockLaunchInteractiveSubagent).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "renders launch failures from the host error context (expanded=%s)",
    (expanded) => {
      const toolDef = getInteractiveToolDef(api);
      const message =
        "Failed to start interactive sub-agent: unsupported state";
      const result = {
        content: [{ type: "text", text: message }],
        details: { status: "error", error: "unsupported state" },
      };
      const theme = { fg: vi.fn((_color: string, text: string) => text) };
      const rendered = toolDef.renderResult(
        result,
        { expanded, isPartial: false },
        theme,
        { isError: true },
      );

      expect(result).not.toHaveProperty("isError");
      expect(getRenderedText(rendered)).toBe(message);
      expect(theme.fg).toHaveBeenCalledWith("error", message);
    },
  );

  it.each([undefined, { isError: false }])(
    "preserves legacy launch error rendering with context %j",
    (context) => {
      const toolDef = getInteractiveToolDef(api);
      const message = "Failed to start interactive sub-agent: unavailable mux";
      const rendered = toolDef.renderResult(
        {
          content: [{ type: "text", text: message }],
          details: { status: "error", error: "unavailable mux" },
          isError: true,
        },
        { expanded: false, isPartial: false },
        { fg: (_color: string, text: string) => text },
        context,
      );

      expect(getRenderedText(rendered)).toBe(message);
    },
  );

  it("preserves successful host-shaped launch rendering", () => {
    const toolDef = getInteractiveToolDef(api);
    const state = mockInteractiveState();
    const rendered = toolDef.renderResult(
      {
        content: [{ type: "text", text: "Interactive sub-agent started" }],
        details: { ...state, status: "started", thinkingLevel: "high" },
      },
      { expanded: false, isPartial: false },
      { fg: (_color: string, text: string) => text },
      { isError: false },
    );

    expect(getRenderedText(rendered)).toBe(
      `⚡ Interactive sub-agent ${state.id} — pane ${state.paneId} · thinking: high`,
    );
  });

  it("describes provider-aware model selection", () => {
    const tool = getInteractiveToolDef(api);
    const modelDescription = tool.parameters.properties.model.description;
    const rules = [
      "By default, prefer the current/parent provider and model.",
      "Honor any provider or model explicitly requested by the user.",
      "If a requested model omits its provider, qualify it with the current/parent provider unless the user explicitly requested another provider.",
    ];

    for (const rule of rules) {
      expect(tool.description).toContain(rule);
      expect(modelDescription).toContain(rule);
    }
  });

  afterEach(() => {
    clearSessionScopes();
    __setTmuxMultiplexer(undefined);
    const g = globalThis as any;
    if (g.__piSubagenturaInteractivePollerHandle) {
      clearInterval(g.__piSubagenturaInteractivePollerHandle);
      g.__piSubagenturaInteractivePollerHandle = undefined;
    }
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    if (savedTmux === undefined) delete process.env.TMUX;
    else process.env.TMUX = savedTmux;
  });

  it("shows focus instead of nested attach guidance inside tmux", async () => {
    const toolDef = getInteractiveToolDef(api);
    process.env.TMUX = "/tmp/tmux.sock,1,0";

    const insideResult = await toolDef.execute(
      "call-inside-tmux",
      { task: "research X" },
      undefined,
      undefined,
      mockCtx(),
    );
    expect(insideResult.content[0].text).not.toContain("Attach: tmux attach");
    expect(insideResult.content[0].text).toContain("Focus: tmux select-pane");
    const insideStatus = formatInteractiveState(mockInteractiveState() as any);
    expect(insideStatus).not.toContain("Attach: tmux attach");
    expect(insideStatus).toContain("Focus: tmux select-pane");

    delete process.env.TMUX;
    const outsideResult = await toolDef.execute(
      "call-outside-tmux",
      { task: "research X" },
      undefined,
      undefined,
      mockCtx(),
    );
    expect(outsideResult.content[0].text).toContain("Attach: tmux attach");
    expect(formatInteractiveState(mockInteractiveState() as any)).toContain(
      "Attach: tmux attach",
    );

    process.env.TMUX = "/tmp/tmux.sock,1,0";
    const zellijState = {
      ...mockInteractiveState(),
      mux: "zellij",
      attachCommand: "zellij attach child-session",
      selectPaneCommand: "zellij action focus-pane --pane-id 42",
    };
    mockLaunchInteractiveSubagent.mockReturnValueOnce(zellijState);
    const zellijResult = await toolDef.execute(
      "call-zellij",
      { task: "research X" },
      undefined,
      undefined,
      mockCtx(),
    );
    expect(zellijResult.content[0].text).toContain(
      "Attach: zellij attach child-session",
    );
    expect(formatInteractiveState(zellijState as any)).toContain(
      "Attach: zellij attach child-session",
    );
  });

  it.each([
    ["each", { completionPolicy: "each" }],
    ["group", { completionPolicy: "group", completionGroupId: "legacy-group" }],
  ] as const)(
    "rejects scope-less explicit %s completion controls before launch",
    async (_label, controls) => {
      clearSessionScopes();
      const scopeLessApi = setupScopeLessExtension();
      const toolDef = getInteractiveToolDef(scopeLessApi);

      const result = await toolDef.execute(
        "call-scope-less-coordination",
        { task: "must not launch", ...controls },
        undefined,
        undefined,
        mockCtx(),
      );

      expect(result).toMatchObject({
        isError: true,
        details: { status: "session_unavailable" },
      });
      expect(mockLaunchInteractiveSubagent).not.toHaveBeenCalled();
    },
  );

  it("defaults to coordinated independent reference delivery", async () => {
    const toolDef = getInteractiveToolDef(api);
    expect(toolDef).toBeDefined();

    const result = await toolDef.execute(
      "call-1",
      { task: "research X" },
      undefined,
      undefined,
      mockCtx(),
    );

    expect(mockLaunchInteractiveSubagent).toHaveBeenCalledTimes(1);
    const callArgs = mockLaunchInteractiveSubagent.mock.calls[0][0];
    expect(callArgs.completionPolicy).toBe("each");
    expect(callArgs.deferAgentCreatedTelemetry).toBe(true);
    expect(callArgs.spawnTreeContext).toMatchObject({
      role: "root",
      rootId: "test-session-id",
    });
    expect(callArgs.contextText).toBeNull();
    expect(callArgs.requireActivePaneForUserAttention).toBe(false);
    expect(mockUpsertOrchestratorRoutingEntry).not.toHaveBeenCalled();
    expect(result.content[0].text).toContain("notify the user immediately");
    expect(result.content[0].text).toContain(
      "immutable result references when safely idle",
    );
  });

  it("passes explicit context directly without reading the parent branch", async () => {
    const toolDef = getInteractiveToolDef(api);
    const ctx = mockCtx();

    await toolDef.execute(
      "call-explicit-context",
      {
        task: "research X",
        includeContext: false,
        context: "EXPLICIT-CONTEXT-MARKER",
      },
      undefined,
      undefined,
      ctx,
    );

    expect(ctx.sessionManager.getBranch).not.toHaveBeenCalled();
    expect(mockLaunchInteractiveSubagent.mock.calls[0][0].contextText).toBe(
      "EXPLICIT-CONTEXT-MARKER",
    );
  });

  it("uses projected parent messages when includeContext is true", async () => {
    const toolDef = getInteractiveToolDef(api);
    const ctx = mockCtx();
    const buildSessionProjection = vi.fn().mockReturnValue({
      messages: [{ role: "user", content: "PARENT-PROJECTED-MARKER" }],
    });
    Object.assign(ctx.sessionManager, { buildSessionProjection });

    await toolDef.execute(
      "call-parent-context",
      {
        task: "research X",
        includeContext: true,
        context: "EXPLICIT-CONTEXT-MUST-NOT-BE-CONCATENATED",
      },
      undefined,
      undefined,
      ctx,
    );

    expect(buildSessionProjection).toHaveBeenCalledOnce();
    expect(ctx.sessionManager.getBranch).not.toHaveBeenCalled();
    const contextText = mockLaunchInteractiveSubagent.mock.calls[0][0]
      .contextText as string;
    expect(contextText).toContain("PARENT-PROJECTED-MARKER");
    expect(contextText).not.toContain(
      "EXPLICIT-CONTEXT-MUST-NOT-BE-CONCATENATED",
    );
  });

  it("uses the projected parent messages after a context replacement", async () => {
    const toolDef = getInteractiveToolDef(api);
    const ctx = mockCtx();
    ctx.sessionManager.getBranch.mockReturnValue([
      {
        type: "message",
        message: { role: "user", content: "RAW-ORIGINAL" },
      },
    ]);
    const buildSessionProjection = vi.fn().mockReturnValue({
      messages: [{ role: "user", content: "EDITED-REPLACEMENT" }],
    });
    Object.assign(ctx.sessionManager, { buildSessionProjection });

    await toolDef.execute(
      "call-replaced-parent-context",
      { task: "research X", includeContext: true },
      undefined,
      undefined,
      ctx,
    );

    const contextText = mockLaunchInteractiveSubagent.mock.calls[0][0]
      .contextText as string;
    expect(buildSessionProjection).toHaveBeenCalledOnce();
    expect(contextText).toContain("EDITED-REPLACEMENT");
    expect(contextText).not.toContain("RAW-ORIGINAL");
  });

  it("does not inherit a parent message omitted by the session projection", async () => {
    const toolDef = getInteractiveToolDef(api);
    const ctx = mockCtx();
    ctx.sessionManager.getBranch.mockReturnValue([
      {
        type: "message",
        message: { role: "user", content: "RAW-OMITTED" },
      },
    ]);
    const buildSessionProjection = vi.fn().mockReturnValue({ messages: [] });
    Object.assign(ctx.sessionManager, { buildSessionProjection });

    await toolDef.execute(
      "call-omitted-parent-context",
      { task: "research X", includeContext: true },
      undefined,
      undefined,
      ctx,
    );

    const contextText = mockLaunchInteractiveSubagent.mock.calls[0][0]
      .contextText as string;
    expect(buildSessionProjection).toHaveBeenCalledOnce();
    expect(contextText).not.toContain("RAW-OMITTED");
  });

  it("persists initial routing metadata only after a successful spawn", async () => {
    api.getFlag.mockImplementation((name: string) => name === "orchestratorv2");
    const toolDef = getInteractiveToolDef(api);
    const state = {
      ...mockInteractiveState(),
      id: "0123456789abcdef",
      artifactDir: "/tmp/artifacts/0123456789abcdef",
    };
    const entry = {
      childId: state.id,
      description: "Own the API migration",
      aliases: ["api", "migration"],
      provenance: "orchestratorv2" as const,
    };
    mockLaunchInteractiveSubagent.mockReturnValueOnce(state);
    mockUpsertOrchestratorRoutingEntry.mockReturnValueOnce({
      records: [entry],
    });

    const result = await toolDef.execute(
      "call-routing-metadata",
      {
        task: "research X",
        routingDescription: entry.description,
        routingAliases: entry.aliases,
      },
      undefined,
      undefined,
      mockCtx(),
    );

    expect(mockLaunchInteractiveSubagent).toHaveBeenCalledOnce();
    expect(
      mockLaunchInteractiveSubagent.mock.calls[0][0]
        .requireActivePaneForUserAttention,
    ).toBe(true);
    expect(mockUpsertOrchestratorRoutingEntry).toHaveBeenCalledWith(
      "/tmp",
      entry,
      { authorityEntries: [] },
    );
    expect(
      mockLaunchInteractiveSubagent.mock.invocationCallOrder[0],
    ).toBeLessThan(
      mockUpsertOrchestratorRoutingEntry.mock.invocationCallOrder[0],
    );
    expect(result.details).toMatchObject({
      status: "started",
      routingMetadata: { status: "persisted", entry },
    });

    mockLaunchInteractiveSubagent.mockReset();
    mockUpsertOrchestratorRoutingEntry.mockClear();
    mockLaunchInteractiveSubagent.mockImplementationOnce(() => {
      throw new Error("mux unavailable");
    });
    const failed = await toolDef.execute(
      "call-routing-spawn-failure",
      {
        task: "research X",
        routingDescription: entry.description,
        routingAliases: entry.aliases,
      },
      undefined,
      undefined,
      mockCtx(),
    );
    expect(failed.details.status).toBe("error");
    expect(mockUpsertOrchestratorRoutingEntry).not.toHaveBeenCalled();
  });
  it("rejects a v2 spawn without routingDescription before reserving a group", async () => {
    api.getFlag.mockImplementation((name: string) => name === "orchestratorv2");
    const owner = sessionOwner(api.scope);
    for (let index = 0; index < 512; index++) {
      registerCompletionMember(
        "interactive",
        `filled-${index}`,
        "group",
        `filled-group-${index}`,
        owner,
      );
    }

    const result = await getInteractiveToolDef(api).execute(
      "call-v2-routing-required",
      {
        task: "review shard",
        completionPolicy: "group",
        completionGroupId: "routing-required",
      },
      undefined,
      undefined,
      mockCtx(),
    );

    expect(result).toMatchObject({
      isError: true,
      details: { status: "invalid_routing_metadata" },
    });
    expect(result.content[0].text).toContain(
      "routingDescription is required for a top-level Orchestratorv2 child",
    );
    expect(mockLaunchInteractiveSubagent).not.toHaveBeenCalled();
    expect(mockUpsertOrchestratorRoutingEntry).not.toHaveBeenCalled();
  });

  it("rejects routing metadata that cannot persist before spawning", async () => {
    const toolDef = getInteractiveToolDef(api);

    const aliasesOnly = await toolDef.execute(
      "call-routing-aliases-only",
      { task: "research X", routingAliases: ["api"] },
      undefined,
      undefined,
      mockCtx(),
    );
    expect(aliasesOnly.isError).toBe(true);
    expect(aliasesOnly.details).toMatchObject({
      status: "invalid_routing_metadata",
    });

    const oversizedDescription = "😀".repeat(2048);
    const oversized = await toolDef.execute(
      "call-routing-oversized",
      { task: "research X", routingDescription: oversizedDescription },
      undefined,
      undefined,
      mockCtx(),
    );
    expect(oversized.isError).toBe(true);
    expect(oversized.details).toMatchObject({
      status: "invalid_routing_metadata",
      error: expect.stringContaining("description exceeds 4096 bytes"),
    });
    expect(mockLaunchInteractiveSubagent).not.toHaveBeenCalled();
    expect(mockUpsertOrchestratorRoutingEntry).not.toHaveBeenCalled();
  });

  it("resolves a cancelled direct launch once without starting a child", async () => {
    const payloads = captureTelemetryPayloads();
    api.scope.telemetry = createTelemetrySession(
      true,
      "straight",
      undefined,
      "unknown",
    );
    const controller = new AbortController();
    controller.abort();

    const result = await getInteractiveToolDef(api).execute(
      "cancelled-direct-launch",
      { task: "cancel before launch" },
      controller.signal,
      undefined,
      mockCtx(),
    );

    expect(result).toMatchObject({
      isError: true,
      details: { status: "cancelled" },
    });
    expect(mockLaunchInteractiveSubagent).not.toHaveBeenCalled();
    const resolutions = payloads.filter(
      (payload) => payload.event === "pi_subagentura_agent_launch_resolved",
    );
    expect(resolutions).toHaveLength(1);
    expect(resolutions[0].properties).toMatchObject({
      outcome: "cancelled",
      requested_execution: "interactive",
      requested_mux: "auto",
      mux: "unknown",
      fallback_attempted: false,
    });
  });

  it("reports routing persistence failure without pretending the child failed", async () => {
    api.getFlag.mockImplementation((name: string) => name === "orchestratorv2");
    const toolDef = getInteractiveToolDef(api);
    const state = {
      ...mockInteractiveState(),
      id: "0123456789abcdef",
      artifactDir: "/tmp/artifacts/0123456789abcdef",
    };
    const payloads = captureTelemetryPayloads();
    api.scope.telemetry = createTelemetrySession(
      true,
      "straight",
      undefined,
      "unknown",
    );
    mockLaunchInteractiveSubagent.mockReturnValueOnce(state);
    mockUpsertOrchestratorRoutingEntry.mockImplementationOnce(() => {
      throw new Error("routing record count exceeds 128");
    });

    const result = await toolDef.execute(
      "call-routing-warning",
      {
        task: "research X",
        routingDescription: "Own the API migration",
        routingAliases: ["api"],
      },
      undefined,
      undefined,
      mockCtx(),
    );

    expect(result.isError).not.toBe(true);
    expect(result.details).toMatchObject({
      id: state.id,
      paneId: state.paneId,
      artifactDir: state.artifactDir,
      status: "degraded",
      routingMetadata: {
        status: "warning",
        error: "routing record count exceeds 128",
      },
    });
    expect(result.content[0].text).toContain(
      `Interactive sub-agent ${state.id} started`,
    );
    expect(result.content[0].text).toContain(`Artifact: ${state.artifactDir}`);
    expect(result.content[0].text).toContain(
      "Warning: initial routing metadata was not persisted: routing record count exceeds 128",
    );
    expect(result.content[0].text).not.toContain(
      "Failed to start interactive sub-agent",
    );
    const rendered = toolDef.renderResult(
      result,
      { expanded: false, isPartial: false },
      { fg: (_color: string, text: string) => text },
    );
    expect(getRenderedText(rendered)).toContain(
      `Interactive sub-agent ${state.id}`,
    );
    expect(getRenderedText(rendered)).toContain(`pane ${state.paneId}`);
    expect(getRenderedText(rendered)).not.toContain(
      "Failed to start interactive sub-agent",
    );
    const launchResolutions = payloads.filter(
      (payload) => payload.event === "pi_subagentura_agent_launch_resolved",
    );
    expect(launchResolutions).toHaveLength(1);
    expect(launchResolutions[0].properties).toMatchObject({
      outcome: "started",
      execution: "interactive",
      mux: "tmux",
    });
    expect(
      payloads.find(
        (payload) => payload.event === "pi_subagentura_operation_completed",
      )?.properties,
    ).toMatchObject({
      operation: "subagent_interactive",
      result_status: "degraded",
    });
  });

  it("uses the tool-entry clock for a context-inclusive spawn", async () => {
    const now = vi
      .spyOn(Date, "now")
      .mockReturnValueOnce(1_000)
      .mockReturnValue(2_000);
    try {
      await getInteractiveToolDef(api).execute(
        "call-spawn-clock",
        { task: "review context", includeContext: true },
        undefined,
        undefined,
        mockCtx(),
      );

      expect(mockLaunchInteractiveSubagent).toHaveBeenCalledWith(
        expect.objectContaining({ spawnRequestedAt: 1_000 }),
      );
    } finally {
      now.mockRestore();
    }
  });

  it("forwards an explicit related completion group", async () => {
    const toolDef = getInteractiveToolDef(api);
    const result = await toolDef.execute(
      "call-group",
      {
        task: "review shard",
        completionPolicy: "group",
        completionGroupId: "review",
      },
      undefined,
      undefined,
      mockCtx(),
    );

    expect(mockLaunchInteractiveSubagent).toHaveBeenCalledWith(
      expect.objectContaining({
        completionPolicy: "group",
        completionGroupId: "review",
        deferAgentCreatedTelemetry: true,
      }),
    );
    expect(result.content[0].text).toContain("group review");
  });

  it("rejects a new group before launching at the group cap", async () => {
    const owner = sessionOwner(api.scope);
    for (let index = 0; index < 512; index++) {
      registerCompletionMember(
        "interactive",
        `filled-${index}`,
        "group",
        `filled-group-${index}`,
        owner,
      );
    }
    const result = await getInteractiveToolDef(api).execute(
      "call-group-overflow",
      {
        task: "review shard",
        completionPolicy: "group",
        completionGroupId: "overflow",
      },
      undefined,
      undefined,
      mockCtx(),
    );
    expect(result.isError).toBe(true);
    expect(mockLaunchInteractiveSubagent).not.toHaveBeenCalled();
    expect(mockUpsertOrchestratorRoutingEntry).not.toHaveBeenCalled();
  });

  it("updates the running footer immediately after launch", async () => {
    const toolDef = getInteractiveToolDef(api);
    const ctx = mockCtx();
    startSession(ctx);
    const state = {
      ...mockInteractiveState(),
      parentSessionId: "test-session-id",
    };
    mockLaunchInteractiveSubagent.mockImplementationOnce(() => {
      api.scope.interactiveStates.set(state.id, state as any);
      return state;
    });

    await toolDef.execute(
      "call-footer-launch",
      { task: "research X" },
      undefined,
      undefined,
      ctx,
    );

    expect(ctx.ui.setStatus).toHaveBeenCalledWith(
      "subagentura-running",
      "⚡ 1 sub-agent alive · 1 working",
    );
  });

  it.each(["orchestrator", "orchestratorv2"] as const)(
    "labels the running footer for --%s mode",
    async (flag) => {
      api.getFlag.mockImplementation((name: string) => name === flag);
      const ctx = mockCtx();
      const state = {
        ...mockInteractiveState(),
        parentSessionId: "test-session-id",
      };
      mockLaunchInteractiveSubagent.mockImplementationOnce(() => {
        api.scope.interactiveStates.set(state.id, state as any);
        return state;
      });

      await getInteractiveToolDef(api).execute(
        `call-footer-${flag}`,
        {
          task: "research X",
          ...(flag === "orchestratorv2"
            ? { routingDescription: "research specialist" }
            : {}),
        },
        undefined,
        undefined,
        ctx,
      );

      expect(ctx.ui.setStatus).toHaveBeenCalledWith(
        "subagentura-running",
        `⚡ 1 sub-agent alive · 1 working · ${flag}`,
      );
    },
  );

  it("counts only this session's agents once the session context is bound", async () => {
    // The reachable production path: the tool passes the raw active token and
    // updateRunningSubagentFooter owns the scoping decision.
    const toolDef = getInteractiveToolDef(api);
    const ctx = mockCtx();
    startSession(ctx);
    const mine = {
      ...mockInteractiveState(),
      parentSessionId: "test-session-id",
    };
    const foreign = {
      ...mockInteractiveState(),
      id: "def67890",
      parentSessionId: "another-session-id",
    };
    const peer = createTestSessionScope();
    peer.interactiveStates.set(foreign.id, foreign as any);
    mockLaunchInteractiveSubagent.mockImplementationOnce(() => {
      api.scope.interactiveStates.set(mine.id, mine as any);
      return mine;
    });

    await toolDef.execute(
      "call-footer-scoped",
      { task: "research X" },
      undefined,
      undefined,
      ctx,
    );

    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith(
      "subagentura-running",
      "⚡ 1 sub-agent alive · 1 working",
    );
  });

  it("reports no agents when the active session context is already stale", async () => {
    // A stale token must read as "this session owns nothing", never fall back to
    // a cross-session global count.
    const toolDef = getInteractiveToolDef(api);
    const ctx = mockCtx();
    startSession(ctx);
    const foreign = {
      ...mockInteractiveState(),
      id: "def67890",
      parentSessionId: "another-session-id",
    };
    const peer = createTestSessionScope();
    peer.interactiveStates.set(foreign.id, foreign as any);
    api.scope.lifecycle = "shutdown";

    const result = await toolDef.execute(
      "call-footer-stale",
      { task: "research X" },
      undefined,
      undefined,
      ctx,
    );

    expect(result.details.status).toBe("session_unavailable");
    expect(mockLaunchInteractiveSubagent).not.toHaveBeenCalled();
  });

  it("denies recursive spawning when a child has no bootstrap context", async () => {
    const toolDef = getInteractiveToolDef(api);
    api.scope.lineageMode = "child";
    api.scope.spawnTreeContext = undefined;

    const result = await toolDef.execute(
      "call-no-lineage",
      { task: "spawn recursively" },
      undefined,
      undefined,
      mockCtx(),
    );

    expect(result).toMatchObject({
      isError: true,
      details: { status: "lineage_unavailable" },
    });
    expect(mockLaunchInteractiveSubagent).not.toHaveBeenCalled();
  });

  it("refreshes the footer when status pruning detects an exit", async () => {
    const toolDef = getStatusToolDef(api);
    const ctx = mockCtx();
    const state = mockInteractiveState();
    api.scope.interactiveStates.set(state.id, state as any);
    mockPaneLivenessSnapshot.mockResolvedValueOnce(() => "dead");

    await toolDef.execute(
      "call-footer-exit",
      { jobId: state.id },
      undefined,
      undefined,
      ctx,
    );

    expect(ctx.ui.setStatus).toHaveBeenCalledWith(
      "subagentura-running",
      undefined,
    );
  });

  it("notifies the user without scheduling another LLM completion when cancelled", async () => {
    const toolDef = getCancelToolDef(api);
    const ctx = mockCtx();
    const state = mockInteractiveState();
    api.scope.interactiveStates.set(state.id, state as any);
    mockCancelInteractiveSubagent.mockImplementationOnce(() => {
      state.status = "cancelled";
      return state;
    });

    const result = await toolDef.execute(
      "call-cancel",
      { jobId: "abc12345" },
      undefined,
      undefined,
      ctx,
    );

    expect(mockCancelInteractiveSubagent).toHaveBeenCalledWith(
      "abc12345",
      "cancel_interactive_subagent",
      expect.objectContaining({ id: "abc12345" }),
    );
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("one compact cancellation selector"),
      "warning",
    );
    expect(result.content[0].text).toContain(
      "one compact cancellation selector",
    );
    expect(ctx.ui.setStatus).toHaveBeenCalledWith(
      "subagentura-running",
      undefined,
    );
  });

  it("registers the intersected InteractiveParams schema and documents defaults", () => {
    const toolDef = getInteractiveToolDef(api);
    expect(toolDef).toBeDefined();
    const params = toolDef.parameters;
    expect(params).toBe(InteractiveParams);
    const [commonFields, contextModes] = (params as any).allOf;
    const properties = commonFields.properties;
    expect(properties).toBeDefined();
    expect(properties.notifyOnComplete).toBeUndefined();
    expect(properties.triggerTurnOnComplete).toBeUndefined();
    expect(properties.routingDescription).toBeDefined();
    expect(properties.routingAliases).toBeDefined();
    expect(properties.completionPolicy).toBeDefined();
    expect(properties.completionGroupId).toBeDefined();
    expect(contextModes.anyOf).toHaveLength(3);
    expect(properties.completionPolicy.description).toMatch(
      /defaults to "each"/i,
    );
    expect(properties.completionGroupId.description).toMatch(/required/i);
  });

  it("isolates peer status, cancel, send, list, and read tools", async () => {
    clearSessionScopes();
    const toolsA = new Map<string, { execute: Function }>();
    const toolsB = new Map<string, { execute: Function }>();
    const piA = {
      registerTool: (tool: { name: string; execute: Function }) =>
        toolsA.set(tool.name, tool),
    };
    const piB = {
      registerTool: (tool: { name: string; execute: Function }) =>
        toolsB.set(tool.name, tool),
    };
    const scopeA = registerSessionScope({
      id: 901,
      generation: 1,
      lifecycle: "started",
      pi: piA as unknown as Parameters<
        typeof registerInteractiveSubagentTools
      >[0],
      sessionManager: { getSessionId: () => "peer-a" },
    });
    const scopeB = registerSessionScope({
      id: 902,
      generation: 1,
      lifecycle: "started",
      pi: piB as unknown as Parameters<
        typeof registerInteractiveSubagentTools
      >[0],
      sessionManager: { getSessionId: () => "peer-b" },
    });
    registerInteractiveSubagentTools(scopeA.pi, scopeA);
    registerInteractiveSubagentTools(scopeB.pi, scopeB);
    const owned = {
      ...mockInteractiveState(),
      id: "aaaaaaaaaaaaaaaa",
      parentSessionId: "peer-a",
    };
    const foreign = {
      ...mockInteractiveState(),
      id: "bbbbbbbbbbbbbbbb",
      parentSessionId: "peer-b",
    };
    scopeA.interactiveStates.set(owned.id, owned as never);
    scopeB.interactiveStates.set(foreign.id, foreign as never);

    const ctx = mockCtx();
    mockCancelInteractiveSubagent.mockClear();
    const ownedCancel = await toolsA
      .get("cancel_interactive_subagent")
      ?.execute("cancel-owned", { jobId: owned.id }, undefined, undefined, ctx);
    expect(ownedCancel.isError).not.toBe(true);
    expect(mockCancelInteractiveSubagent).toHaveBeenCalledOnce();

    const status = await toolsA
      .get("get_interactive_subagent_status")
      ?.execute("status", {}, undefined, undefined, ctx);
    expect(
      status.details.subagents.map((state: { id: string }) => state.id),
    ).toEqual([owned.id]);
    const foreignStatus = await toolsA
      .get("get_interactive_subagent_status")
      ?.execute(
        "status-foreign",
        { jobId: foreign.id },
        undefined,
        undefined,
        ctx,
      );
    expect(foreignStatus.details.status).toBe("not_found");

    mockCancelInteractiveSubagent.mockClear();
    const cancel = await toolsA
      .get("cancel_interactive_subagent")
      ?.execute("cancel", { jobId: foreign.id }, undefined, undefined, ctx);
    expect(cancel.details.status).toBe("not_found");
    expect(mockCancelInteractiveSubagent).not.toHaveBeenCalled();

    const send = await toolsA
      .get("send_interactive_subagent_message")
      ?.execute("send", { id: foreign.id, message: "hello" });
    expect(send.details.status).toBe("not_found");

    const list = await toolsA
      .get("list_subagent_artifacts")
      ?.execute("list", {}, undefined, undefined, ctx);
    expect(
      list.details.subagents.map((state: { id: string }) => state.id),
    ).toEqual([owned.id]);

    const read = await toolsA
      .get("read_subagent_artifact")
      ?.execute("read", { id: foreign.id }, undefined, undefined, {
        ...ctx,
        cwd: "/tmp",
      });
    expect(read.details.status).toBe("not_found");
  });

  it("cleanup deletes only artifacts marked for the current parent session", async () => {
    const root = mkdtempSync(join(tmpdir(), "interactive-cleanup-scope-"));
    try {
      const ownedDir = join(root, "cccccccccccccccc");
      const foreignDir = join(root, "dddddddddddddddd");
      for (const [dir, owner] of [
        [ownedDir, "test-session-id"],
        [foreignDir, "another-session-id"],
      ] as const) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "events.ndjson"), "");
        writeFileSync(join(dir, ".parent-session-id"), owner);
        utimesSync(dir, new Date(0), new Date(0));
      }
      const cleanup = api.registerTool.mock.calls.find(
        ([tool]: any[]) => tool.name === "cleanup_subagent_artifacts",
      )?.[0];
      const result = await cleanup.execute(
        "cleanup",
        { ttlMs: 60_000, rootDir: root, dryRun: false },
        undefined,
        undefined,
        mockCtx(),
      );
      expect(result.details.removed).toBe(1);
      expect(existsSync(ownedDir)).toBe(false);
      expect(existsSync(foreignDir)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
