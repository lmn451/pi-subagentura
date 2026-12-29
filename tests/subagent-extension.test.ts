import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import registerExtension from "../src/subagent";
import { nativeClassifierRegistry } from "./helpers/native-classifier";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LINEAGE_BOOTSTRAP_ENV,
  createDescendantSpawnTreeContext,
  createRootSpawnTreeContext,
  resetRuntimeSpawnTreeContextForTests,
  writeLineageBootstrap,
} from "../src/spawn-tree-context";
import {
  acquireRuntimeChildArtifactOwnership,
  CHILD_ARTIFACT_BOOTSTRAP_ENV,
  resetRuntimeChildArtifactOwnershipForTests,
  writeChildArtifactBootstrap,
} from "../src/child-artifact-ownership";
import {
  clearCompletionTurnWake,
  ORCHESTRATOR_V2_WAKE_ENTRY_TYPE,
  sendCompletionTurn,
} from "../src/completion-turn";

const BASE_INTERACTIVE_TOOL_NAMES = [
  "cancel_interactive_subagent",
  "get_interactive_subagent_status",
  "get_current_pane_activity",
  "read_subagent_artifact",
  "send_interactive_subagent_message",
  "subagent_interactive",
  "list_subagent_artifacts",
  "cleanup_subagent_artifacts",
].sort();

const INTERACTIVE_TOOL_NAMES = [
  ...BASE_INTERACTIVE_TOOL_NAMES,
  "list_available_models",
].sort();

const IN_PROCESS_TOOL_NAMES = [
  "cancel_subagent",
  "get_subagent_result",
  "get_subagent_status",
  "prune_subagent_jobs",
  "subagent_isolated",
  "subagent_with_context",
].sort();

const ORCHESTRATOR_TOOL_NAMES = [
  "list_orchestrator_agents",
  "update_orchestrator_agent_description",
].sort();

const WORKFLOW_TOOL_NAMES = [
  "request_workflow_approval",
  "cancel_workflow",
  "delete_workflow",
  "get_workflow_result",
  "get_workflow_status",
  "list_workflows",
  "save_workflow",
  "workflow",
].sort();

function getRegisteredToolNames(api: {
  registerTool: ReturnType<typeof vi.fn>;
}) {
  return api.registerTool.mock.calls.map(([tool]: any[]) => tool.name).sort();
}

function mockApi(overrides: Record<string, any> = {}) {
  return {
    registerTool: vi.fn(),
    registerMessageRenderer: vi.fn(),
    registerFlag: vi.fn(),
    registerCommand: vi.fn(),
    registerShortcut: vi.fn(),
    getFlag: vi.fn().mockReturnValue(false),
    on: vi.fn(),
    ...overrides,
  };
}

describe("extension registration", () => {
  let previousChild: string | undefined;
  beforeEach(() => {
    previousChild = process.env.PI_SUBAGENTURA_CHILD;
    delete process.env.PI_SUBAGENTURA_CHILD;
    vi.stubEnv("PI_ORCHESTRATOR_ROUTER", undefined);
    vi.stubEnv("TYPESAFE_API_KEY", undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    if (previousChild === undefined) {
      delete process.env.PI_SUBAGENTURA_CHILD;
    } else {
      process.env.PI_SUBAGENTURA_CHILD = previousChild;
    }
  });

  it("registers the expected tools without throwing", () => {
    const api = mockApi();
    expect(() => registerExtension(api as any)).not.toThrow();
    expect(api.registerMessageRenderer).toHaveBeenCalledOnce();
    expect(api.registerMessageRenderer).toHaveBeenCalledWith(
      "subagent-notify",
      expect.any(Function),
    );

    expect(getRegisteredToolNames(api)).toEqual(
      [
        ...INTERACTIVE_TOOL_NAMES,
        ...IN_PROCESS_TOOL_NAMES,
        ...ORCHESTRATOR_TOOL_NAMES,
        ...WORKFLOW_TOOL_NAMES,
      ].sort(),
    );
    expect(api.registerCommand).toHaveBeenCalledWith(
      "subagents",
      expect.any(Object),
    );
    expect(api.registerShortcut).toHaveBeenCalledWith(
      "ctrl+alt+a",
      expect.any(Object),
    );
  });

  it("adds default-preservation guidance to every tool", () => {
    const api = mockApi();

    registerExtension(api as any);

    for (const [tool] of api.registerTool.mock.calls) {
      expect(tool.description).toContain(
        "Treat documented defaults as reasonable defaults. Override them only when the user explicitly asks.",
      );
    }
  });

  it("marks the workflow tool as explicit opt-in", () => {
    const api = mockApi();

    registerExtension(api as any);

    const workflow = api.registerTool.mock.calls.find(
      ([tool]: any[]) => tool.name === "workflow",
    )?.[0];

    expect(workflow.description).toContain(
      "Only use this tool when the user explicitly requests a workflow",
    );
    expect(workflow.description).toContain(
      "Without either, do not choose it automatically based on task suitability.",
    );
  });

  it("registers the --orchestrator flag", () => {
    const api = mockApi();

    registerExtension(api as any);

    expect(api.registerFlag).toHaveBeenCalledWith("orchestrator", {
      description: "Append the bundled orchestration system prompt",
      type: "boolean",
      default: false,
    });
  });

  it("registers the separate --orchestratorv2 flag", () => {
    const api = mockApi();

    registerExtension(api as any);

    expect(api.registerFlag).toHaveBeenCalledWith("orchestratorv2", {
      description: "Append the bundled Orchestratorv2 thin-router prompt",
      type: "boolean",
      default: false,
    });
  });

  it("appends the bundled prompt when --orchestrator is enabled", async () => {
    const api = mockApi({
      getFlag: vi.fn((name: string) => name === "orchestrator"),
    });

    registerExtension(api as any);

    const beforeAgentStart = api.on.mock.calls.find(
      ([event]: any[]) => event === "before_agent_start",
    )?.[1];
    const result = await beforeAgentStart(
      {
        systemPrompt: "base prompt",
        systemPromptOptions: { sections: {}, forceSystemPrompt: "base prompt" },
      },
      {},
    );

    expect(result.systemPrompt).toContain("# Orchestrator System Prompt");
    expect(result.systemPrompt).not.toContain(
      "# Orchestratorv2 Thin Router System Prompt",
    );
    expect(result.systemPrompt).toContain("`workflow`");
    expect(result.systemPrompt).toContain(
      "yield the parent turn so the group seals",
    );
    expect(result.systemPrompt).toContain(
      "label findings as provisional and report pending jobIds",
    );
    expect(result.systemPrompt).toContain(
      "disclose any failed or cancelled reviewers as coverage gaps",
    );
    expect(result.systemPrompt).toContain(
      "Do not cancel unfinished reviewers merely to finalize an audit.",
    );
    expect(result.systemPrompt.startsWith("base prompt\n\n")).toBe(true);
    expect(result.systemPrompt).toContain(
      "Workflow is opt-in: use `workflow` only when the user explicitly requests a workflow",
    );
    expect(result.systemPrompt).toContain(
      "When neither applies (including when no mode is supplied), do not invoke it just because a task is bounded, reusable, parallelizable, or suitable for orchestration.",
    );
  });

  // This checks the emitted instruction, not a model's interpretation of it.
  it.each([
    { mode: "base", flags: [], router: undefined },
    { mode: "split with advice", flags: ["split"], router: "jev" },
    {
      mode: "recursive with required advice",
      flags: ["split", "recursive-split", "force-jev"],
      router: undefined,
    },
  ])(
    "puts intent before owner selection in $mode",
    async ({ flags, router }) => {
      vi.stubEnv("PI_ORCHESTRATOR_ROUTER", router);
      const api = mockApi({
        getFlag: (name: string) =>
          name === "orchestratorv2" || flags.includes(name),
      });
      registerExtension(api as any);
      const hook = api.on.mock.calls.find(
        ([event]) => event === "before_agent_start",
      )![1];
      const sections: Record<string, string> = {};
      await hook(
        { systemPrompt: "base", systemPromptOptions: { sections } },
        { modelRegistry: nativeClassifierRegistry() },
      );
      const prompt = sections.pi_subagentura.replace(/\s+/g, " ");
      for (const instruction of [
        "Distinguish a continuation from a broader request or a change of topic",
        "Set the full scope before choosing an owner",
        "Keep applicable standing instructions, explicit limits, permissions, requested methods, and recipient choices",
        "Do not treat examples as limits",
        "Do not turn a previous topic or an available specialist’s focus into a requirement or priority",
        "Preserve that scope in classifier-safe routing descriptions and handoffs",
        "preserve each part’s own scope",
        "covers the entire assignment, even after an advisor match",
        "Answer the current request with evidence for that scope",
      ]) {
        expect(prompt).toContain(instruction);
      }
    },
  );

  it("appends the V2 prompt when --orchestratorv2 is enabled", async () => {
    const api = mockApi({
      getFlag: vi.fn((name: string) => name === "orchestratorv2"),
    });

    registerExtension(api as any);

    const beforeAgentStart = api.on.mock.calls.find(
      ([event]) => event === "before_agent_start",
    )?.[1];
    if (!beforeAgentStart) {
      throw new Error("before_agent_start handler was not registered");
    }
    const result = await beforeAgentStart({ systemPrompt: "base prompt" }, {});

    expect(result.systemPrompt).toContain(
      "# Orchestratorv2 Thin Router System Prompt",
    );
    expect(result.systemPrompt).not.toContain("# Orchestrator System Prompt");
    expect(result.systemPrompt).toContain("send_interactive_subagent_message");
    expect(result.systemPrompt).toContain("includeContext");
    expect(result.systemPrompt).toContain("not a security boundary");
    expect(result.systemPrompt).toContain(
      "An exact or continuation match is not routable",
    );
    expect(result.systemPrompt).toContain(
      "create exactly one specialist without asking for creation approval",
    );
    expect(result.systemPrompt).not.toContain(
      "Without an applicable native routing advisor, decompose broad requests",
    );
    expect(result.systemPrompt).not.toContain(
      "exactly one interactive child for each part",
    );
    expect(result.systemPrompt).not.toContain(
      "Do not ask the user to design the agent tree",
    );
    expect(result.systemPrompt).not.toContain(
      "Synthesize the direct children's verified results into one user-facing answer",
    );
    expect(result.systemPrompt).toContain(
      "may autonomously create nested children",
    );
    expect(result.systemPrompt).toContain(
      "owned by their immediate parent session",
    );
    expect(result.systemPrompt).toContain(
      "successful spawn or confirmed update writes the bounded project-local routing",
    );
    expect(result.systemPrompt).toContain(
      'reason: "routing_metadata_untrusted"',
    );
    expect(result.systemPrompt).toContain(
      "Human prompts and steering take priority",
    );
    expect(result.systemPrompt).toContain(
      "never auto-delegate, replace, or respawn it",
    );
    expect(result.systemPrompt).toContain(
      "requested relationship, action, deliverable, and required access",
    );
    expect(result.systemPrompt).toContain(
      "explicitly asks for a new specialist or new thread",
    );
    expect(result.systemPrompt).toContain(
      "sourceId` as the child ID and the exact `turnId",
    );
    expect(result.systemPrompt).toContain(
      "Nested children are owned by their immediate parent session",
    );
    expect(result.systemPrompt).toContain(
      "prompt-only routing policy over free-text responsibility descriptions",
    );
    expect(result.systemPrompt).toContain(
      "Retrieve every completed scout/planner report from this request before",
    );
    expect(result.systemPrompt).toContain(
      "compare the handoff against every retrieved report",
    );
    expect(result.systemPrompt).toContain("acceptance");
    expect(result.systemPrompt).toContain("expected tests/commands");
    expect(result.systemPrompt).toContain("using `includeContext: false`");
    expect(result.systemPrompt).toContain(
      "Never rely on implicit sibling transcript visibility",
    );
    expect(result.systemPrompt).toContain(
      "not to repeat broad scouting or planning",
    );
    expect(result.systemPrompt).toContain("inspect the named target");
    expect(result.systemPrompt.startsWith("base prompt\n\n")).toBe(true);
  });

  it("appends automatic decomposition only with --orchestratorv2 --split", async () => {
    const api = mockApi({
      getFlag: vi.fn((name: string) =>
        ["orchestratorv2", "split"].includes(name),
      ),
    });
    registerExtension(api as any);
    expect(api.registerFlag).toHaveBeenCalledWith("split", {
      description: expect.stringContaining("requires --orchestratorv2"),
      type: "boolean",
      default: false,
    });
    const hook = api.on.mock.calls.find(
      ([event]) => event === "before_agent_start",
    )![1];
    const result = await hook({ systemPrompt: "base prompt" }, {});
    expect(result.systemPrompt).toContain("# Orchestratorv2 Split Policy");
    expect(result.systemPrompt).toContain("Never split a part again.");
    expect(result.systemPrompt).not.toContain(
      "# Orchestratorv2 Recursive Split Policy",
    );
    expect(result.systemPrompt).toContain(
      "Do not ask the user to design the agent tree",
    );
    expect(result.systemPrompt).toContain(
      "Synthesize the direct children's verified results into one user-facing answer",
    );
    expect(result.systemPrompt).toContain(
      "Without an applicable native routing advisor, decompose broad requests",
    );
    expect(result.systemPrompt).toContain(
      "exactly one interactive child for each",
    );
    expect(result.systemPrompt).toContain("execution-surface precedence");
  });

  it("selects only the recursive policy when both split flags are set without an advisor", async () => {
    const flags = new Set(["orchestratorv2", "split", "recursive-split"]);
    const api = mockApi({ getFlag: (name: string) => flags.has(name) });
    registerExtension(api as any);
    expect(api.registerFlag).toHaveBeenCalledWith("recursive-split", {
      description: expect.stringContaining("--orchestratorv2 --split"),
      type: "boolean",
      default: false,
    });
    const hook = api.on.mock.calls.find(
      ([event]) => event === "before_agent_start",
    )![1];
    const { systemPrompt } = await hook({ systemPrompt: "base" }, {});
    expect(systemPrompt).toContain("# Orchestratorv2 Recursive Split Policy");
    expect(systemPrompt).not.toContain("Never split a part again.");
    expect(systemPrompt).toContain("32 assessments");
    expect(systemPrompt).not.toContain("## Optional routing advisor");
  });

  it.each([
    { split: true, v2: false, legacy: false, flag: "--split" },
    { split: true, v2: true, legacy: true, flag: "--split" },
    { split: "true", v2: true, legacy: false, flag: "--split" },
    {
      recursive: true,
      split: false,
      v2: true,
      legacy: false,
      flag: "--recursive-split",
    },
    {
      recursive: "true",
      split: true,
      v2: true,
      legacy: false,
      flag: "--recursive-split",
    },
    { recursive: true, split: true, v2: false, legacy: false, flag: "--split" },
    { recursive: true, split: true, v2: true, legacy: true, flag: "--split" },
  ])(
    "rejects invalid split configuration: %j",
    async ({ recursive, split, v2, legacy, flag }) => {
      const flags: Record<string, unknown> = {
        "recursive-split": recursive,
        split,
        orchestratorv2: v2,
        orchestrator: legacy,
      };
      const api = mockApi({ getFlag: (name: string) => flags[name] });
      registerExtension(api as any);
      const hook = api.on.mock.calls.find(
        ([event]) => event === "before_agent_start",
      )![1];
      const abort = vi.fn();
      expect(() => hook({ systemPrompt: "base prompt" }, { abort })).toThrow(
        flag,
      );
      expect(abort).toHaveBeenCalledOnce();
      const inputHook = api.on.mock.calls.find(
        ([event]) => event === "input",
      )![1];
      const notify = vi.fn();
      expect(
        inputHook({ text: "Return a short answer." }, { ui: { notify } }),
      ).toEqual({ action: "handled" });
      expect(notify).toHaveBeenCalledWith(
        expect.stringContaining(flag),
        "error",
      );
    },
  );

  it("does not consume descendant bootstrap authority in parent mode", () => {
    const root = mkdtempSync(join(tmpdir(), "parent-bootstrap-gate-"));
    const artifactDir = join(root, "child-agent");
    const child = createDescendantSpawnTreeContext(
      createRootSpawnTreeContext("root-session", root),
      "child-agent",
      artifactDir,
    );
    const bootstrapPath = writeLineageBootstrap(artifactDir, child);
    process.env[LINEAGE_BOOTSTRAP_ENV] = bootstrapPath;
    process.env.ARTIFACT_DIR = artifactDir;

    try {
      registerExtension(mockApi() as any);

      expect(existsSync(bootstrapPath)).toBe(true);
      expect(process.env[LINEAGE_BOOTSTRAP_ENV]).toBeUndefined();
    } finally {
      delete process.env[LINEAGE_BOOTSTRAP_ENV];
      delete process.env.ARTIFACT_DIR;
      resetRuntimeSpawnTreeContextForTests();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    { flag: "orchestratorv2", router: undefined, key: undefined },
    { flag: "", router: "jev", key: "fake-key" },
    { flag: "orchestratorv2", router: undefined, key: "fake-key" },
    { flag: "orchestratorv2", router: "JEV", key: "fake-key" },
    { flag: "orchestratorv2", router: "deterministic", key: "fake-key" },
    { flag: "orchestrator", router: "jev", key: "fake-key" },
  ])(
    "keeps routing disabled for $flag / $router",
    async ({ flag, router, key }) => {
      vi.stubEnv("PI_ORCHESTRATOR_ROUTER", router);
      vi.stubEnv("TYPESAFE_API_KEY", key);
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      const api = mockApi({ getFlag: vi.fn((name: string) => name === flag) });

      registerExtension(api as any);
      const beforeAgentStart = api.on.mock.calls.find(
        ([event]: any[]) => event === "before_agent_start",
      )?.[1];
      const result = await beforeAgentStart(
        { systemPrompt: "base prompt" },
        {},
      );

      expect(getRegisteredToolNames(api)).not.toContain(
        "resolve_orchestrator_route",
      );
      expect(result?.systemPrompt ?? "").not.toContain(
        "## Optional routing advisor",
      );
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("delivers enabled advisor guidance and registers the tool without making a request", async () => {
    vi.stubEnv("PI_ORCHESTRATOR_ROUTER", "jev");
    const modelRegistry = nativeClassifierRegistry();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const api = mockApi({
      getFlag: vi.fn((name: string) => name === "orchestratorv2"),
    });

    registerExtension(api as any);
    const beforeAgentStart = api.on.mock.calls.find(
      ([event]: any[]) => event === "before_agent_start",
    )?.[1];
    // The emitted system prompt is the interface delivered to the parent.
    // These assertions do not claim to test an LLM's interpretation of it.
    const ctx = { modelRegistry };
    const result = await beforeAgentStart({ systemPrompt: "base prompt" }, ctx);
    for (const [event, handler] of api.on.mock.calls) {
      if (event === "before_agent_start" && handler !== beforeAgentStart) {
        await handler({ systemPrompt: "base prompt" }, ctx);
      }
    }

    const normalizedPrompt = result.systemPrompt.replace(/\s+/g, " ");
    expect(getRegisteredToolNames(api)).toContain("resolve_orchestrator_route");
    expect(normalizedPrompt).toContain("## Optional routing advisor");
    expect(
      normalizedPrompt.indexOf("When multiple current owners plausibly match"),
    ).toBeLessThan(normalizedPrompt.indexOf("## Optional routing advisor"));
    expect(normalizedPrompt).not.toContain(
      "this section overrides the earlier instruction",
    );
    for (const policy of [
      'On kind="match"',
      'On kind="no_match", including new_child_recommended, low_confidence, or ambiguous, apply the base owner-selection policy.',
      'On kind="error", or when the advisor is unavailable',
      "current authoritative registry metadata",
      "without a redundant approval prompt",
      'On kind="cancelled", stop routing that request',
      "ownerConstraint",
      "uncertainty only about which current owner fits is a routing question",
    ]) {
      expect(normalizedPrompt).toContain(policy);
    }
    expect(normalizedPrompt).toContain(
      "send_interactive_subagent_message and send only the authorized handoff",
    );
    expect(normalizedPrompt).toContain(
      "Attach and focus are not task dispatch",
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["api", "model", "auth"])(
    "omits advisor guidance and registration when native %s is unavailable",
    async (missing) => {
      vi.stubEnv("PI_ORCHESTRATOR_ROUTER", "jev");
      vi.stubEnv("TYPESAFE_API_KEY", "fake-key");
      const registry = nativeClassifierRegistry();
      if (missing === "model") registry.findOfType.mockReturnValue(undefined);
      if (missing === "auth")
        registry.getProviderAuthStatus.mockReturnValue({ configured: false });
      const api = mockApi({
        getFlag: vi.fn((name: string) => name === "orchestratorv2"),
      });
      registerExtension(api as any);
      for (const [event, handler] of api.on.mock.calls) {
        if (event !== "before_agent_start") continue;
        const result = await handler(
          { systemPrompt: "base" },
          { modelRegistry: missing === "api" ? {} : registry },
        );
        expect(result?.systemPrompt ?? "").not.toContain(
          "## Optional routing advisor",
        );
      }
      expect(getRegisteredToolNames(api)).not.toContain(
        "resolve_orchestrator_route",
      );
      expect(registry.classify).not.toHaveBeenCalled();
    },
  );

  it("does not acknowledge a completion wake during preflight", async () => {
    const api = mockApi({
      appendEntry: vi.fn(),
      getFlag: vi.fn((name: string) => name === "orchestratorv2"),
      sendMessage: vi.fn(),
      sendUserMessage: vi.fn(),
    });
    registerExtension(api as any);
    sendCompletionTurn(
      api as any,
      {
        customType: "subagent-notify",
        content: "completed",
        display: true,
      },
      {
        deliverAs: "followUp",
        triggerTurn: true,
        parentStreaming: false,
      },
    );

    const beforeAgentStart = api.on.mock.calls.find(
      ([event]: any[]) => event === "before_agent_start",
    )?.[1];
    await beforeAgentStart({ systemPrompt: "base prompt" }, {});

    expect((api as any).appendEntry).toHaveBeenCalledOnce();
    expect((api as any).appendEntry).toHaveBeenCalledWith(
      ORCHESTRATOR_V2_WAKE_ENTRY_TYPE,
      expect.objectContaining({ state: "requested" }),
    );
    clearCompletionTurnWake(api as any);
  });

  it("does not let a nested Pi register child hooks from inherited environment", () => {
    const root = mkdtempSync(join(tmpdir(), "nested-pi-artifact-identity-"));
    const artifactDir = join(root, "child");
    const previousChild = process.env.PI_SUBAGENTURA_CHILD;
    const previousArtifactDir = process.env.ARTIFACT_DIR;
    mkdirSync(artifactDir, { recursive: true });
    writeFileSync(join(artifactDir, "output.md"), "outer child output", {
      mode: 0o600,
    });
    writeFileSync(
      join(artifactDir, "active-turn.json"),
      JSON.stringify({
        turnId: "outer-turn",
        startedAt: 1,
        started: true,
      }),
      { mode: 0o600 },
    );
    const outputBefore = readFileSync(join(artifactDir, "output.md"), "utf8");
    const activeTurnBefore = readFileSync(
      join(artifactDir, "active-turn.json"),
      "utf8",
    );
    const handlers = new Map<string, Function[]>();
    const api = mockApi({
      on: vi.fn((name: string, handler: Function) => {
        const registered = handlers.get(name) ?? [];
        registered.push(handler);
        handlers.set(name, registered);
      }),
    });
    process.env.PI_SUBAGENTURA_CHILD = "1";
    process.env.ARTIFACT_DIR = artifactDir;
    let outputAfter = "";
    let activeTurnAfter = "";
    let eventsExistAfter = false;
    const run = (name: string, ...args: unknown[]) => {
      for (const handler of handlers.get(name) ?? []) handler(...args);
    };
    try {
      registerExtension(api as any);
      const entries: any[] = [];
      const ctx = { sessionManager: { getEntries: () => entries } };
      run("before_agent_start", {}, ctx);
      entries.push({
        id: "nested-turn",
        type: "message",
        message: { role: "user" },
      });
      run("turn_start", { timestamp: 2 }, ctx);
      run(
        "agent_end",
        { messages: [{ role: "assistant", stopReason: "stop" }] },
        ctx,
      );
      run("agent_settled", {}, ctx);
      outputAfter = readFileSync(join(artifactDir, "output.md"), "utf8");
      activeTurnAfter = readFileSync(
        join(artifactDir, "active-turn.json"),
        "utf8",
      );
      eventsExistAfter = existsSync(join(artifactDir, "events.ndjson"));
    } finally {
      if (previousChild === undefined) delete process.env.PI_SUBAGENTURA_CHILD;
      else process.env.PI_SUBAGENTURA_CHILD = previousChild;
      if (previousArtifactDir === undefined) delete process.env.ARTIFACT_DIR;
      else process.env.ARTIFACT_DIR = previousArtifactDir;
      rmSync(root, { recursive: true, force: true });
    }
    expect(outputAfter).toBe(outputBefore);
    expect(activeTurnAfter).toBe(activeTurnBefore);
    expect(eventsExistAfter).toBe(false);
  });

  it("fails activation instead of downgrading when a launch credential is invalid", () => {
    const root = mkdtempSync(join(tmpdir(), "invalid-child-bootstrap-"));
    const artifactDir = join(root, "child");
    const previousChild = process.env.PI_SUBAGENTURA_CHILD;
    const previousArtifactDir = process.env.ARTIFACT_DIR;
    const previousBootstrap = process.env[CHILD_ARTIFACT_BOOTSTRAP_ENV];
    mkdirSync(artifactDir, { recursive: true });
    process.env.PI_SUBAGENTURA_CHILD = "1";
    process.env.ARTIFACT_DIR = artifactDir;
    process.env[CHILD_ARTIFACT_BOOTSTRAP_ENV] = join(
      artifactDir,
      ".child-artifact-bootstrap-0000000000000000.json",
    );
    const api = mockApi();

    try {
      expect(() => registerExtension(api as any)).toThrow(
        /refusing to start without validated child artifact ownership/i,
      );
      expect(api.registerTool).not.toHaveBeenCalled();
    } finally {
      if (previousChild === undefined) delete process.env.PI_SUBAGENTURA_CHILD;
      else process.env.PI_SUBAGENTURA_CHILD = previousChild;
      if (previousArtifactDir === undefined) delete process.env.ARTIFACT_DIR;
      else process.env.ARTIFACT_DIR = previousArtifactDir;
      if (previousBootstrap === undefined) {
        delete process.env[CHILD_ARTIFACT_BOOTSTRAP_ENV];
      } else {
        process.env[CHILD_ARTIFACT_BOOTSTRAP_ENV] = previousBootstrap;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("registers a minimal interactive runtime for a credentialed child", () => {
    const previous = process.env.PI_SUBAGENTURA_CHILD;
    const previousArtifactDir = process.env.ARTIFACT_DIR;
    const previousBootstrap = process.env[CHILD_ARTIFACT_BOOTSTRAP_ENV];
    const root = mkdtempSync(join(tmpdir(), "pi-subagentura-extension-child-"));
    const artifactDir = join(root, "child");
    process.env.PI_SUBAGENTURA_CHILD = "1";
    process.env.ARTIFACT_DIR = artifactDir;
    process.env[CHILD_ARTIFACT_BOOTSTRAP_ENV] =
      writeChildArtifactBootstrap(artifactDir);
    const api = {
      registerTool: vi.fn(),
      registerMessageRenderer: vi.fn(),
      registerCommand: vi.fn(),
      registerShortcut: vi.fn(),
      on: vi.fn(),
      registerFlag: vi.fn(),
      getFlag: vi.fn(),
    };

    try {
      expect(acquireRuntimeChildArtifactOwnership()).toBeDefined();
      registerExtension(api as any);
    } finally {
      if (previous === undefined) delete process.env.PI_SUBAGENTURA_CHILD;
      else process.env.PI_SUBAGENTURA_CHILD = previous;
      if (previousArtifactDir === undefined) delete process.env.ARTIFACT_DIR;
      else process.env.ARTIFACT_DIR = previousArtifactDir;
      if (previousBootstrap === undefined) {
        delete process.env[CHILD_ARTIFACT_BOOTSTRAP_ENV];
      } else {
        process.env[CHILD_ARTIFACT_BOOTSTRAP_ENV] = previousBootstrap;
      }
      resetRuntimeChildArtifactOwnershipForTests();
      rmSync(root, { recursive: true, force: true });
    }

    const names = api.registerTool.mock.calls
      .map(([tool]: any[]) => tool.name)
      .sort();
    expect(names).toEqual(
      [
        "cancel_interactive_subagent",
        "cleanup_subagent_artifacts",
        "get_interactive_subagent_status",
        "get_current_pane_activity",
        "list_available_models",
        "list_subagent_artifacts",
        "read_subagent_artifact",
        "send_interactive_subagent_message",
        "subagent_interactive",
      ].sort(),
    );
    expect(names).not.toContain("workflow");
    expect(names).not.toContain("subagent_with_context");
    expect(names).not.toContain("list_orchestrator_agents");
    expect(names).not.toContain("update_orchestrator_agent_description");

    expect(api.registerFlag).not.toHaveBeenCalled();
    expect(api.registerMessageRenderer).toHaveBeenCalledWith(
      "subagent-notify",
      expect.any(Function),
    );
    expect(api.registerCommand).toHaveBeenCalledWith(
      "subagents",
      expect.any(Object),
    );
    expect(api.registerShortcut).toHaveBeenCalledWith(
      "ctrl+alt+a",
      expect.any(Object),
    );
    expect(api.on.mock.calls.map(([event]) => event)).toEqual(
      expect.arrayContaining([
        "before_agent_start",
        "turn_start",
        "before_provider_request",
        "tool_execution_start",
        "tool_execution_end",
        "agent_end",
        "agent_settled",
        "session_start",
        "session_shutdown",
      ]),
    );
  });
});
