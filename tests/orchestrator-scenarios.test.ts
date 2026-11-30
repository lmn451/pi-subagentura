import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Schema from "typebox/schema";

const { mockLaunchInteractiveSubagent, mockSendCommandToPane } = vi.hoisted(
  () => ({
    mockLaunchInteractiveSubagent: vi.fn(),
    mockSendCommandToPane: vi.fn(),
  }),
);

vi.mock("../src/interactive-tmux", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/interactive-tmux")>();
  return {
    ...actual,
    launchInteractiveSubagent: mockLaunchInteractiveSubagent,
    sendCommandToPane: mockSendCommandToPane,
  };
});

import registerExtension from "../src/subagent";
import {
  appendCompletionEvent,
  artifactPath,
  writeOutput,
} from "../src/artifact";
import { pollArtifactChanges } from "../src/artifact-poller";
import { type InteractiveSubagentState } from "../src/interactive-tmux";
import {
  MAX_ORCHESTRATOR_ROUTING_RECORDS,
  ORCHESTRATOR_ROUTING_AUTHORITY_ENTRY_TYPE,
  createOrchestratorRoutingAuthorityEntry,
  listOrchestratorRoutingEntries,
  loadOrchestratorAgentRegistryView,
  orchestratorRoutingFilePath,
  saveOrchestratorRoutingEntries,
  upsertOrchestratorRoutingEntry,
} from "../src/orchestrator-routing";
import { __resetMuxInstances, __setTmuxMultiplexer } from "../src/multiplexer";
import { InteractiveParams } from "../src/schemas";
import {
  CHILD_ARTIFACT_BOOTSTRAP_ENV,
  resetRuntimeChildArtifactOwnershipForTests,
  writeChildArtifactBootstrap,
} from "../src/child-artifact-ownership";
import {
  createDescendantSpawnTreeContext,
  createRootSpawnTreeContext,
  LINEAGE_BOOTSTRAP_ENV,
  writeLineageBootstrap,
} from "../src/spawn-tree-context";
import {
  clearSessionScopes,
  getSessionScopes,
  sessionOwner,
  type SessionScope,
} from "../src/session-scope";
import {
  classifierResult,
  nativeClassifierRegistry,
} from "./helpers/native-classifier";

const CHILD_A = "0123456789abcdef";
const CHILD_B = "fedcba9876543210";
const CHILD_C = "1111111111111111";
const savedChildMode = process.env.PI_SUBAGENTURA_CHILD;
const roots: string[] = [];
let launchIds: string[] = [];

interface ScenarioEnvironment {
  api: ReturnType<typeof mockApi>;
  ctx: ReturnType<typeof mockContext>;
  root: string;
  scope: SessionScope;
}

function mockApi(orchestratorv2 = false) {
  return {
    registerTool: vi.fn(),
    registerMessageRenderer: vi.fn(),
    registerFlag: vi.fn(),
    registerCommand: vi.fn(),
    registerShortcut: vi.fn(),
    getFlag: vi.fn(
      (name: string) => orchestratorv2 && name === "orchestratorv2",
    ),
    sendMessage: vi.fn(),
    sendUserMessage: vi.fn(),
    appendEntry: vi.fn(),
    on: vi.fn(),
  };
}

function mockContext(root: string, branch: unknown[] = []) {
  return {
    cwd: root,
    model: { provider: "test", id: "parent-model" },
    ui: {
      notify: vi.fn(),
      setStatus: vi.fn(),
      setWidget: vi.fn(),
    },
    sessionManager: {
      getBranch: vi.fn().mockReturnValue(branch),
      buildSessionProjection: vi.fn().mockReturnValue({ messages: [] }),
      getEntries: vi.fn().mockReturnValue([]),
      getSessionId: vi.fn().mockReturnValue("orchestrator-parent"),
    },
  };
}

function registeredTool(api: ReturnType<typeof mockApi>, name: string): any {
  return api.registerTool.mock.calls.find(([definition]) => {
    return definition.name === name;
  })?.[0];
}

function setupScenario(
  orchestratorv2 = false,
  childMode = false,
): ScenarioEnvironment {
  const root = mkdtempSync(join(tmpdir(), "orchestrator-scenarios-"));
  roots.push(root);
  const api = mockApi(orchestratorv2);
  const branch: unknown[] = [];
  const ctx = mockContext(root, branch);
  api.appendEntry.mockImplementation((customType: string, data: unknown) => {
    branch.push({ type: "custom", customType, data });
  });
  const previousChild = process.env.PI_SUBAGENTURA_CHILD;
  const previousArtifactDir = process.env.ARTIFACT_DIR;
  const previousArtifactBootstrap = process.env[CHILD_ARTIFACT_BOOTSTRAP_ENV];
  const previousLineageBootstrap = process.env[LINEAGE_BOOTSTRAP_ENV];
  try {
    if (childMode) {
      const artifactDir = join(root, "child");
      const parentContext = createRootSpawnTreeContext(
        "orchestrator-parent",
        root,
      );
      const childContext = createDescendantSpawnTreeContext(
        parentContext,
        "child",
        artifactDir,
      );
      process.env.PI_SUBAGENTURA_CHILD = "1";
      process.env.ARTIFACT_DIR = artifactDir;
      process.env[CHILD_ARTIFACT_BOOTSTRAP_ENV] =
        writeChildArtifactBootstrap(artifactDir);
      process.env[LINEAGE_BOOTSTRAP_ENV] = writeLineageBootstrap(
        artifactDir,
        childContext,
      );
    }
    registerExtension(api as never);
  } finally {
    if (previousChild === undefined) delete process.env.PI_SUBAGENTURA_CHILD;
    else process.env.PI_SUBAGENTURA_CHILD = previousChild;
    if (previousArtifactDir === undefined) delete process.env.ARTIFACT_DIR;
    else process.env.ARTIFACT_DIR = previousArtifactDir;
    if (previousArtifactBootstrap === undefined) {
      delete process.env[CHILD_ARTIFACT_BOOTSTRAP_ENV];
    } else {
      process.env[CHILD_ARTIFACT_BOOTSTRAP_ENV] = previousArtifactBootstrap;
    }
    if (previousLineageBootstrap === undefined) {
      delete process.env[LINEAGE_BOOTSTRAP_ENV];
    } else {
      process.env[LINEAGE_BOOTSTRAP_ENV] = previousLineageBootstrap;
    }
  }
  const scope = getSessionScopes().find(
    (candidate) => candidate.pi === (api as unknown as typeof candidate.pi),
  );
  if (!scope) throw new Error("extension did not register a session scope");
  scope.lifecycle = "started";
  scope.ui = ctx.ui as never;
  scope.sessionManager = ctx.sessionManager;
  scope.cwd = root;
  scope.isParentIdle = () => true;
  return { api, ctx, root, scope };
}

function makeRuntimeState(
  id: string,
  params: any,
  scope: SessionScope,
): InteractiveSubagentState {
  return {
    id,
    name: params.name,
    task: params.task,
    paneId: `%${id.slice(0, 4)}`,
    mux: "tmux",
    sessionFile: join(params.parentCwd, "sessions", `${id}.jsonl`),
    cwd: params.cwd,
    parentSessionId: params.parentSessionId,
    sessionOwner: sessionOwner(scope),
    startedAt: Date.now(),
    status: "running",
    attachCommand: `tmux attach-session -t orchestrator-${id}`,
    selectPaneCommand: `tmux select-pane -t %${id.slice(0, 4)}`,
    launchScriptFile: join(params.parentCwd, "launch", `${id}.sh`),
    artifactDir: join(params.parentCwd, ".artifacts", id),
    completionPolicy: params.completionPolicy,
    completionGroupId: params.completionGroupId,
  };
}

async function executeTool(
  definition: any,
  params: Record<string, unknown>,
  ctx: ReturnType<typeof mockContext>,
) {
  return definition.execute(
    `scenario-${definition.name}`,
    params,
    undefined,
    undefined,
    ctx,
  );
}

async function spawnAgentsAB(environment: ScenarioEnvironment): Promise<void> {
  const spawn = registeredTool(environment.api, "subagent_interactive");
  await executeTool(
    spawn,
    {
      name: "Agent A",
      task: "Own the API migration",
      inheritModel: true,
      routingDescription: "Own API migration and compatibility",
      routingAliases: ["api", "migration"],
    },
    environment.ctx,
  );
  await executeTool(
    spawn,
    {
      name: "Agent B",
      task: "Own release verification",
      inheritModel: true,
      routingDescription: "Own release verification and packaging",
      routingAliases: ["release", "packaging"],
    },
    environment.ctx,
  );
}

beforeEach(() => {
  delete process.env.PI_SUBAGENTURA_CHILD;
  clearSessionScopes();
  vi.clearAllMocks();
  launchIds = [CHILD_A, CHILD_B, CHILD_C];
  __setTmuxMultiplexer({
    getPaneLivenessAsync: vi.fn().mockResolvedValue("alive"),
  } as never);
  mockSendCommandToPane.mockReturnValue(undefined);
  mockLaunchInteractiveSubagent.mockImplementation((params: any) => {
    const id = launchIds.shift();
    if (!id) throw new Error("scenario did not reserve a child id");
    const scope = params.sessionScope as SessionScope | undefined;
    if (!scope) throw new Error("spawn did not receive its session scope");
    const state = makeRuntimeState(id, params, scope);
    scope.interactiveStates.set(id, state);
    return state;
  });
});

afterEach(() => {
  clearSessionScopes();
  __resetMuxInstances();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
  resetRuntimeChildArtifactOwnershipForTests();
  vi.unstubAllEnvs();
});

afterAll(() => {
  if (savedChildMode === undefined) delete process.env.PI_SUBAGENTURA_CHILD;
  else process.env.PI_SUBAGENTURA_CHILD = savedChildMode;
});

describe("Orchestratorv2 thin-router scenarios", () => {
  it("spawns broad-request children A and B through the existing interactive path with explicit routing metadata", async () => {
    const environment = setupScenario(true);

    await spawnAgentsAB(environment);

    expect(mockLaunchInteractiveSubagent).toHaveBeenCalledTimes(2);
    expect(mockLaunchInteractiveSubagent.mock.calls[0][0]).toMatchObject({
      name: "Agent A",
      task: "Own the API migration",
      sessionScope: environment.scope,
    });
    expect(mockLaunchInteractiveSubagent.mock.calls[1][0]).toMatchObject({
      name: "Agent B",
      task: "Own release verification",
      sessionScope: environment.scope,
    });
    expect(listOrchestratorRoutingEntries(environment.root)).toEqual([
      expect.objectContaining({
        childId: CHILD_A,
        description: "Own API migration and compatibility",
        aliases: ["api", "migration"],
        updatedAt: expect.any(String),
        provenance: "orchestratorv2",
      }),
      expect.objectContaining({
        childId: CHILD_B,
        description: "Own release verification and packaging",
        aliases: ["release", "packaging"],
        updatedAt: expect.any(String),
        provenance: "orchestratorv2",
      }),
    ]);
    expect([...environment.scope.interactiveStates.keys()]).toEqual([
      CHILD_A,
      CHILD_B,
    ]);
  });
  it("persists parent authority after spawn and update and recovers it from branch order", async () => {
    const environment = setupScenario(true);
    await spawnAgentsAB(environment);
    const branch = environment.ctx.sessionManager.getBranch();
    const authorityCalls = environment.api.appendEntry.mock.calls.filter(
      ([customType]) => customType === "orchestratorv2-routing-authority",
    );

    expect(authorityCalls).toHaveLength(2);
    expect(authorityCalls[0][1]).toMatchObject({
      schemaVersion: 1,
      projectId: expect.any(String),
      record: {
        childId: CHILD_A,
        description: "Own API migration and compatibility",
      },
    });
    const recovered = await loadOrchestratorAgentRegistryView(
      environment.root,
      environment.scope.interactiveStates,
      { authorityEntries: branch },
    );
    expect(
      recovered.agents
        .filter((agent) => agent.stale === false)
        .every((agent) => agent.actionable),
    ).toBe(true);

    const update = registeredTool(
      environment.api,
      "update_orchestrator_agent_description",
    );
    const updateParams = {
      childId: CHILD_A,
      description: "Own API migration and compatibility follow-ups",
      aliases: ["api", "compatibility"],
      provenance: "orchestratorv2" as const,
    };
    const requested = await executeTool(
      update,
      { ...updateParams, confirmed: false },
      environment.ctx,
    );
    const token = requested.details.confirmationToken;
    branch.push({
      id: "user-confirmation",
      type: "message",
      message: { role: "user", content: `Confirm ${token}` },
    });
    const confirmed = await executeTool(
      update,
      { ...updateParams, confirmed: true, confirmationToken: token },
      environment.ctx,
    );

    expect(confirmed.details.status).toBe("updated");
    expect(
      environment.api.appendEntry.mock.calls.filter(
        ([customType]) => customType === "orchestratorv2-routing-authority",
      ),
    ).toHaveLength(3);
    const resumed = await loadOrchestratorAgentRegistryView(
      environment.root,
      environment.scope.interactiveStates,
      { authorityEntries: branch },
    );
    expect(
      resumed.agents.find((agent) => agent.childId === CHILD_A),
    ).toMatchObject({
      description: "Own API migration and compatibility follow-ups",
      actionable: true,
    });
  });

  it("does not let forged capacity rows block an approved Orchestratorv2 insert", async () => {
    const environment = setupScenario(true);
    const historical = Array.from(
      { length: MAX_ORCHESTRATOR_ROUTING_RECORDS },
      (_, index) => ({
        childId: index.toString(16).padStart(16, "0"),
        description: `Historical responsibility ${index}`,
        provenance: "user" as const,
        updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      }),
    );
    saveOrchestratorRoutingEntries(environment.root, historical);
    const routingFile = orchestratorRoutingFilePath(environment.root);
    const beforeSpawn = readFileSync(routingFile, "utf8");
    const spawn = registeredTool(environment.api, "subagent_interactive");

    const spawned = await executeTool(
      spawn,
      {
        name: "Capacity-blocked child",
        task: "Own work after routing capacity is exhausted",
        inheritModel: true,
        routingDescription: "Own post-capacity work",
        routingAliases: ["capacity-blocked"],
      },
      environment.ctx,
    );

    expect(spawned.isError).not.toBe(true);
    expect(spawned.details.routingMetadata).toMatchObject({
      status: "persisted",
      entry: { childId: CHILD_A },
    });
    const persisted = readFileSync(routingFile, "utf8");
    expect(persisted).not.toBe(beforeSpawn);
    expect(persisted).not.toContain("Historical responsibility");
    expect(listOrchestratorRoutingEntries(environment.root)).toHaveLength(1);
    expect(environment.scope.interactiveStates.has(CHILD_A)).toBe(true);
    expect(mockLaunchInteractiveSubagent).toHaveBeenCalledTimes(1);
    const listed = await executeTool(
      registeredTool(environment.api, "list_orchestrator_agents"),
      {},
      environment.ctx,
    );
    expect(
      listed.details.agents.find((agent: any) => agent.childId === CHILD_A),
    ).toMatchObject({
      attachable: true,
      actionable: true,
    });
  });

  it("lists A and B with current pointers and delegates to the selected child without creating a new one", async () => {
    const environment = setupScenario(true);
    await spawnAgentsAB(environment);
    const list = registeredTool(environment.api, "list_orchestrator_agents");
    const send = registeredTool(
      environment.api,
      "send_interactive_subagent_message",
    );

    const listed = await executeTool(list, {}, environment.ctx);
    const delegated = await executeTool(
      send,
      {
        id: CHILD_B,
        message: "Verify the release tarball against the agreed checklist",
      },
      environment.ctx,
    );

    expect(listed.details.agents).toEqual([
      expect.objectContaining({
        childId: CHILD_A,
        description: "Own API migration and compatibility",
        aliases: ["api", "migration"],
        actionable: true,
        attachCommand: `tmux attach-session -t orchestrator-${CHILD_A}`,
        focusCommand: "tmux select-pane -t %0123",
      }),
      expect.objectContaining({
        childId: CHILD_B,
        description: "Own release verification and packaging",
        aliases: ["release", "packaging"],
        actionable: true,
        attachCommand: `tmux attach-session -t orchestrator-${CHILD_B}`,
        focusCommand: "tmux select-pane -t %fedc",
      }),
    ]);
    expect(mockSendCommandToPane).toHaveBeenCalledWith(
      expect.objectContaining({ id: CHILD_B, paneId: "%fedc" }),
      expect.stringMatching(
        /^Verify the release tarball.*MANDATORY COMPLETION PROTOCOL/s,
      ),
    );
    expect(delegated.details).toMatchObject({ id: CHILD_B, status: "sent" });
    expect(mockLaunchInteractiveSubagent).toHaveBeenCalledTimes(2);
  });

  it("emits ambiguous-owner guidance without registering an unavailable advisor", async () => {
    const environment = setupScenario(true);
    await spawnAgentsAB(environment);
    const list = registeredTool(environment.api, "list_orchestrator_agents");
    const listed = await executeTool(list, {}, environment.ctx);
    const beforeAgentStart = environment.api.on.mock.calls.find(
      ([event]) => event === "before_agent_start",
    )?.[1];
    const promptResult = await beforeAgentStart(
      { systemPrompt: "base prompt" },
      {},
    );
    const toolNames = environment.api.registerTool.mock.calls.map(
      ([definition]) => definition.name,
    );

    expect(listed.details.agents.map((agent: any) => agent.childId)).toEqual([
      CHILD_A,
      CHILD_B,
    ]);
    expect(promptResult.systemPrompt).toContain(
      "When multiple current owners plausibly match and only owner selection is uncertain, use the optional routing advisor when available",
    );
    expect(promptResult.systemPrompt).toContain(
      "Never route a low-confidence or ambiguous recommendation as a match",
    );
    expect(promptResult.systemPrompt).toContain(
      "Ask a focused owner question only if two or more current owners remain plausible and the choice is unresolved",
    );
    expect(promptResult.systemPrompt).toContain(
      "the advisor selected no owner; do not treat that result as proof of absence",
    );
    expect(promptResult.systemPrompt).toContain(
      "create exactly one specialist without asking for creation approval",
    );
    expect(toolNames).not.toContain("resolve_orchestrator_route");
    expect(mockLaunchInteractiveSubagent).toHaveBeenCalledTimes(2);
    expect(mockSendCommandToPane).not.toHaveBeenCalled();
  });

  it("registers the forced advisor when the host lacks classify and fails closed", async () => {
    vi.stubEnv("PI_ORCHESTRATOR_ROUTER", undefined);
    const { api, ctx } = setupScenario(true);
    api.getFlag.mockImplementation((name) =>
      ["orchestratorv2", "force-jev"].includes(name),
    );
    const { classify, ...modelRegistry } = nativeClassifierRegistry();
    const toolCtx = { ...ctx, modelRegistry };
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("Unexpected classifier transport"));

    try {
      for (const [event, handler] of api.on.mock.calls) {
        if (event === "before_agent_start") {
          await handler({ systemPrompt: "base prompt" }, toolCtx);
        }
      }
      const advisor = registeredTool(api, "resolve_orchestrator_route");
      expect(advisor).toBeDefined();

      await executeTool(
        registeredTool(api, "subagent_interactive"),
        {
          name: "api-specialist",
          task: "Own API migration",
          inheritModel: true,
          routingDescription: "Own API migration",
        },
        toolCtx,
      );
      const listed = await executeTool(
        registeredTool(api, "list_orchestrator_agents"),
        {},
        toolCtx,
      );
      expect(listed.details.agents).toEqual([
        expect.objectContaining({
          childId: CHILD_A,
          actionable: true,
          liveness: "alive",
          stale: false,
        }),
      ]);
      const result = await executeTool(
        advisor,
        { routingDescription: "Continue API migration" },
        toolCtx,
      );
      expect(result.details.decision).toEqual({
        kind: "error",
        reason: "unavailable",
      });
      expect(classify).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  });

  it("registers the forced advisor only once across session start and repeated turns", async () => {
    vi.stubEnv("PI_ORCHESTRATOR_ROUTER", undefined);
    const { api, ctx } = setupScenario(true);
    api.getFlag.mockImplementation((name) =>
      ["orchestratorv2", "force-jev"].includes(name),
    );
    const toolCtx = { ...ctx, modelRegistry: nativeClassifierRegistry() };
    const advisorRegistrations = () =>
      api.registerTool.mock.calls.filter(
        ([definition]) => definition.name === "resolve_orchestrator_route",
      );
    const emit = async (type: string, event: object) => {
      for (const [name, handler] of api.on.mock.calls) {
        if (type === name) await handler(event, toolCtx);
      }
    };

    expect(advisorRegistrations()).toHaveLength(0);
    await emit("session_start", { type: "session_start", reason: "startup" });
    expect(advisorRegistrations()).toHaveLength(1);
    for (const prompt of ["First request", "Second request"]) {
      await emit("before_agent_start", { prompt, systemPrompt: "base prompt" });
      expect(advisorRegistrations()).toHaveLength(1);
    }
    expect(toolCtx.modelRegistry.classify).not.toHaveBeenCalled();
  });

  it("requires advice for implicit ownership with one or two children, not zero", async () => {
    vi.stubEnv("PI_ORCHESTRATOR_ROUTER", undefined);
    vi.stubEnv("PI_ORCHESTRATOR_ROUTER_PROVIDER", "openai");
    vi.stubEnv("PI_ORCHESTRATOR_ROUTER_MODEL", "gpt-6-luna");
    const environment = setupScenario(true);
    const { api, ctx } = environment;
    const modelRegistry = nativeClassifierRegistry();
    const model = {
      ...modelRegistry.model,
      provider: "openai",
      id: "gpt-6-luna",
      api: "openai-decisions",
    };
    modelRegistry.findOfType.mockReturnValue(model);
    modelRegistry.getProviderAuthStatus.mockReturnValue({ configured: false });
    api.getFlag.mockImplementation((name) =>
      ["orchestratorv2", "force-jev"].includes(name),
    );
    const toolCtx = { ...ctx, modelRegistry };
    const prompt = { systemPrompt: "base prompt" };
    expect(api.registerFlag).toHaveBeenCalledWith(
      "force-jev",
      expect.objectContaining({ type: "boolean", default: false }),
    );
    const [injectPrompt, ...startHandlers] = api.on.mock.calls
      .filter(([event]) => event === "before_agent_start")
      .map(([, handler]) => handler);
    const { systemPrompt } = injectPrompt(prompt, toolCtx);
    expect(systemPrompt).toContain("## Required native routing advice");
    expect(systemPrompt).toContain("even when exactly one child is eligible");
    expect(systemPrompt).toContain("do not fall back to prompt-only routing");
    expect(systemPrompt.replace(/\s+/g, " ")).toContain(
      'On kind="no_match", including low_confidence or ambiguous, apply the base owner-selection policy after the required assessment.',
    );
    expect(systemPrompt).toContain(
      "Explicit child identity, explicit new-child instructions, and attach/focus",
    );
    expect(systemPrompt).not.toContain("## Optional routing advisor");
    for (const handler of startHandlers) await handler(prompt, toolCtx);
    const route = () =>
      executeTool(
        registeredTool(api, "resolve_orchestrator_route"),
        { routingDescription: "Continue API migration" },
        toolCtx,
      );
    expect((await route()).details.decision).toEqual({
      kind: "no_match",
      reason: "new_child_recommended",
    });
    expect(modelRegistry.classify).not.toHaveBeenCalled();

    const spawn = registeredTool(api, "subagent_interactive");
    await executeTool(
      spawn,
      {
        name: "api-specialist",
        task: "Own API migration",
        inheritModel: true,
        routingDescription: "Own API migration",
      },
      ctx,
    );
    expect((await route()).details.decision).toEqual({
      kind: "error",
      reason: "unavailable",
    });
    expect(modelRegistry.classify).not.toHaveBeenCalled();

    modelRegistry.getProviderAuthStatus.mockReturnValue({ configured: true });
    modelRegistry.classify.mockResolvedValueOnce(
      classifierResult("none", { candidate_0: 0.05, none: 0.95 }),
    );
    expect((await route()).details.decision).toMatchObject({
      kind: "no_match",
      reason: "new_child_recommended",
    });
    expect(modelRegistry.classify).toHaveBeenCalledOnce();
    expect(modelRegistry.classify.mock.calls[0][0]).toBe(model);
    expect(
      Object.keys(
        modelRegistry.classify.mock.calls[0][1].questions.route.criteria,
      ),
    ).toEqual(["candidate_0", "none"]);
    expect((await route()).details.decision).toMatchObject({
      kind: "match",
      childId: CHILD_A,
    });

    await executeTool(
      spawn,
      {
        name: "release-specialist",
        task: "Explicitly start a new release specialist",
        inheritModel: true,
        routingDescription: "Own release verification",
      },
      toolCtx,
    );
    const listed = await executeTool(
      registeredTool(api, "list_orchestrator_agents"),
      {},
      toolCtx,
    );
    expect(listed.details.agents).toContainEqual(
      expect.objectContaining({
        childId: CHILD_B,
        attachable: true,
      }),
    );
    const sent = await executeTool(
      registeredTool(api, "send_interactive_subagent_message"),
      {
        id: CHILD_A,
        message: "Explicit follow-up for the API specialist",
      },
      toolCtx,
    );
    expect(sent.details.status).toBe("sent");
    expect(modelRegistry.classify).toHaveBeenCalledTimes(2);

    modelRegistry.classify.mockResolvedValueOnce(
      classifierResult("candidate_0", {
        candidate_0: 0.9,
        candidate_1: 0.05,
        none: 0.05,
      }),
    );
    expect((await route()).details.decision).toMatchObject({
      kind: "match",
      childId: CHILD_A,
    });
    expect(modelRegistry.classify).toHaveBeenCalledTimes(3);
    expect(mockSendCommandToPane).toHaveBeenCalledOnce();
    expect(mockLaunchInteractiveSubagent).toHaveBeenCalledTimes(2);
  });

  it("states the prompt-only no-reuse policy for visibility-guard design", async () => {
    const environment = setupScenario(true);
    const spawn = registeredTool(environment.api, "subagent_interactive");
    await executeTool(
      spawn,
      {
        name: "audit-tmux-agent-scope",
        task: "Inventory current tmux and Zellij agent scope read-only",
        inheritModel: true,
        routingDescription:
          "Read-only audit and status inventory for current agent and multiplexer scope",
        routingAliases: ["tmux", "zellij", "session scope"],
      },
      environment.ctx,
    );
    const listed = await executeTool(
      registeredTool(environment.api, "list_orchestrator_agents"),
      {},
      environment.ctx,
    );
    const beforeAgentStart = environment.api.on.mock.calls.find(
      ([event]) => event === "before_agent_start",
    )?.[1];
    const promptResult = await beforeAgentStart(
      { systemPrompt: "base prompt" },
      {},
    );

    expect(listed.details.agents).toEqual([
      expect.objectContaining({
        childId: CHILD_A,
        name: "audit-tmux-agent-scope",
        aliases: ["tmux", "zellij", "session scope"],
        actionable: true,
      }),
    ]);
    for (const rule of [
      "shared domain words, aliases, display names, task previews, footer labels, and mux labels are never routing authority",
      "requested relationship, action, deliverable, and required access",
      "Never reuse a read-only audit or review child for new design or implementation merely because a domain term overlaps",
      "visibility guard for the current agent or tmux/Zellij pane, tab, or window",
      "explicitly asks for a new specialist or new thread",
      "no suitable exact, live, authorized owner exists",
      "Old completion prose, child output, inherited context, and stale footer text must never select a route",
      "use the file reader on that path first",
      "No child, turn, or step ID is needed",
      "use the manifest's `sourceId` as the child ID and the exact `turnId`",
    ]) {
      expect(promptResult.systemPrompt).toContain(rule);
    }
    expect(mockLaunchInteractiveSubagent).toHaveBeenCalledOnce();
    expect(mockSendCommandToPane).not.toHaveBeenCalled();
  });
  it("delivers an important completion through one compact manifest without auto-spawn", async () => {
    const environment = setupScenario(true);
    const spawn = registeredTool(environment.api, "subagent_interactive");
    await executeTool(
      spawn,
      {
        name: "Agent A",
        task: "Inspect the API migration",
        inheritModel: true,
        routingDescription: "Own API migration and compatibility",
        routingAliases: ["api"],
        completionPolicy: "each",
      },
      environment.ctx,
    );
    const state = environment.scope.interactiveStates.get(CHILD_A)!;
    state.parentSessionId = undefined;
    state.eventByteCursor = 0;
    const art = artifactPath(join(environment.root, ".artifacts"), CHILD_A);
    writeOutput(art, "PRIVATE CHILD OUTPUT THAT MUST REMAIN POINTER-ONLY");
    appendCompletionEvent(art, {
      turnId: "turn-important-concern",
      outcome: "done",
      source: "agent_end",
      eventId: "completion-important-concern",
      message:
        "Additional concern: review downstream compatibility separately.",
    });

    await pollArtifactChanges(
      environment.api as never,
      sessionOwner(environment.scope),
    );

    const manifestCalls = environment.api.sendMessage.mock.calls.filter(
      ([message]) => message?.customType === "subagent-manifest",
    );
    expect(manifestCalls).toHaveLength(1);
    const [message, options] = manifestCalls[0];
    expect(message.details).toMatchObject({
      schemaVersion: 1,
      completionIds: [expect.any(String)],
      groups: [],
    });
    expect(message.content).toContain("<completion-manifest>");
    const recordLines = message.content
      .split("\n")
      .filter((line: string) => line.startsWith("{"));
    expect(recordLines).toHaveLength(1);
    const record = JSON.parse(recordLines[0]);
    expect(record).toMatchObject({
      completionId: message.details.completionIds[0],
      source: "interactive",
      sourceId: CHILD_A,
      turnId: "turn-important-concern",
      status: "done",
      retrieve: `read_subagent_artifact(id: "${CHILD_A}", turnId: "turn-important-concern")`,
      references: expect.arrayContaining([
        {
          label: "output",
          value: join(art.dir, "outputs", "completion-important-concern.md"),
        },
        { label: "activity", value: art.statusFile },
      ]),
    });
    expect(record.references).toHaveLength(2);
    expect(message.content).not.toContain(
      "PRIVATE CHILD OUTPUT THAT MUST REMAIN POINTER-ONLY",
    );
    expect(options).toMatchObject({
      deliverAs: "followUp",
      triggerTurn: false,
    });
    expect(mockLaunchInteractiveSubagent).toHaveBeenCalledTimes(1);
    expect(environment.scope.interactiveStates.size).toBe(1);
  });

  it("uses the existing spawn tool for a user-approved separate investigation while A and B remain represented", async () => {
    const environment = setupScenario(true);
    await spawnAgentsAB(environment);
    const originalA = environment.scope.interactiveStates.get(CHILD_A);
    const originalB = environment.scope.interactiveStates.get(CHILD_B);
    const spawn = registeredTool(environment.api, "subagent_interactive");

    await executeTool(
      spawn,
      {
        name: "Agent C",
        task: "Investigate the approved downstream compatibility concern",
        inheritModel: true,
        routingDescription: "Own the separate downstream compatibility review",
        routingAliases: ["compatibility", "downstream"],
      },
      environment.ctx,
    );
    const listed = await executeTool(
      registeredTool(environment.api, "list_orchestrator_agents"),
      {},
      environment.ctx,
    );

    expect(mockLaunchInteractiveSubagent).toHaveBeenCalledTimes(3);
    expect(environment.scope.interactiveStates.get(CHILD_A)).toBe(originalA);
    expect(environment.scope.interactiveStates.get(CHILD_B)).toBe(originalB);
    expect(listed.details.agents).toEqual([
      expect.objectContaining({ childId: CHILD_A, stale: false }),
      expect.objectContaining({ childId: CHILD_C, stale: false }),
      expect.objectContaining({ childId: CHILD_B, stale: false }),
    ]);
  });

  it("exposes the selected direct-work attach and focus commands without sending a follow-up", async () => {
    const environment = setupScenario(true);
    await spawnAgentsAB(environment);
    const listed = await executeTool(
      registeredTool(environment.api, "list_orchestrator_agents"),
      {},
      environment.ctx,
    );
    const selected = listed.details.agents.find(
      (agent: any) => agent.childId === CHILD_A,
    );
    const beforeAgentStart = environment.api.on.mock.calls.find(
      ([event]) => event === "before_agent_start",
    )?.[1];
    const promptResult = await beforeAgentStart(
      { systemPrompt: "base prompt" },
      {},
    );

    expect(selected).toMatchObject({
      childId: CHILD_A,
      actionable: true,
      attachCommand: `tmux attach-session -t orchestrator-${CHILD_A}`,
      focusCommand: "tmux select-pane -t %0123",
    });
    expect(promptResult.systemPrompt).toContain(
      "When the user asks to switch, join, attach, or work with a child directly",
    );
    expect(mockSendCommandToPane).not.toHaveBeenCalled();
    expect(mockLaunchInteractiveSubagent).toHaveBeenCalledTimes(2);
  });

  it("keeps persisted metadata with a missing runtime stale, unknown, non-actionable, and unreplaced", async () => {
    const environment = setupScenario(true);
    upsertOrchestratorRoutingEntry(environment.root, {
      childId: CHILD_C,
      description: "Own a previously approved investigation",
      aliases: ["previous-investigation"],
      provenance: "user",
    });
    const persisted = listOrchestratorRoutingEntries(environment.root)[0]!;
    environment.api.appendEntry(
      ORCHESTRATOR_ROUTING_AUTHORITY_ENTRY_TYPE,
      createOrchestratorRoutingAuthorityEntry(environment.root, persisted),
    );
    const list = registeredTool(environment.api, "list_orchestrator_agents");

    const listed = await executeTool(list, {}, environment.ctx);

    expect(listed.details.agents).toEqual([
      expect.objectContaining({
        childId: CHILD_C,
        description: "Own a previously approved investigation",
        aliases: ["previous-investigation"],
        provenance: "user",
        updatedAt: expect.any(String),
        status: "unknown",
        liveness: "unknown",
        stale: true,
        actionable: false,
        reason: "runtime_missing",
      }),
    ]);
    expect(listed.details.agents[0]).not.toHaveProperty("attachCommand");
    expect(listed.details.agents[0]).not.toHaveProperty("focusCommand");
    expect(listOrchestratorRoutingEntries(environment.root)).toHaveLength(1);
    expect(environment.scope.interactiveStates.size).toBe(0);
    expect(mockLaunchInteractiveSubagent).not.toHaveBeenCalled();

    const beforeAgentStart = environment.api.on.mock.calls.find(
      ([event]) => event === "before_agent_start",
    )?.[1];
    const promptResult = await beforeAgentStart(
      { systemPrompt: "base prompt" },
      {},
    );
    expect(promptResult.systemPrompt).toContain(
      "An exact or continuation match is not routable",
    );
    expect(promptResult.systemPrompt).toContain("`stale: true`");
    expect(promptResult.systemPrompt).toContain("`actionable: false`");
    expect(promptResult.systemPrompt).toContain(
      "runtime is missing or unknown",
    );
    expect(promptResult.systemPrompt).toContain("liveness is dead or unknown");
    expect(promptResult.systemPrompt).toContain(
      "never auto-delegate, replace, or respawn it",
    );
  });

  it("exercises the registered context schema for legacy, projected, and explicit-context spawns", async () => {
    const environment = setupScenario();
    const spawn = registeredTool(environment.api, "subagent_interactive");
    const compiled = Schema.Compile(spawn.parameters);
    const legacyParams = {
      task: "Independent legacy task",
      inheritModel: true,
    };
    const parentParams = {
      task: "Parent branch task",
      inheritModel: true,
      includeContext: true as const,
    };
    const explicitParams = {
      task: "Explicit context task",
      inheritModel: true,
      includeContext: false as const,
      context: "EXPLICIT-HANDOFF-CONTEXT",
    };

    expect(spawn.parameters).toBe(InteractiveParams);
    expect(compiled.Check(legacyParams)).toBe(true);
    expect(compiled.Check(parentParams)).toBe(true);
    expect(compiled.Check(explicitParams)).toBe(true);

    const legacyCtx = mockContext(environment.root, [
      {
        type: "message",
        message: { role: "user", content: "LEGACY-MUST-NOT-READ-BRANCH" },
      },
    ]);
    const parentCtx = mockContext(environment.root, [
      {
        type: "message",
        message: { role: "user", content: "RAW-PARENT-BRANCH-CONTEXT" },
      },
    ]);
    parentCtx.sessionManager.buildSessionProjection.mockReturnValue({
      messages: [{ role: "user", content: "PARENT-PROJECTED-CONTEXT" }],
    });
    const explicitCtx = mockContext(environment.root, [
      {
        type: "message",
        message: { role: "user", content: "EXPLICIT-MUST-NOT-READ-BRANCH" },
      },
    ]);

    await executeTool(spawn, legacyParams, legacyCtx);
    await executeTool(spawn, parentParams, parentCtx);
    await executeTool(spawn, explicitParams, explicitCtx);

    expect(legacyCtx.sessionManager.getBranch).not.toHaveBeenCalled();
    expect(
      legacyCtx.sessionManager.buildSessionProjection,
    ).not.toHaveBeenCalled();
    expect(parentCtx.sessionManager.getBranch).not.toHaveBeenCalled();
    expect(
      parentCtx.sessionManager.buildSessionProjection,
    ).toHaveBeenCalledOnce();
    expect(explicitCtx.sessionManager.getBranch).not.toHaveBeenCalled();
    expect(
      explicitCtx.sessionManager.buildSessionProjection,
    ).not.toHaveBeenCalled();
    expect(
      mockLaunchInteractiveSubagent.mock.calls[0][0].contextText,
    ).toBeNull();
    expect(
      mockLaunchInteractiveSubagent.mock.calls[1][0].contextText,
    ).toContain("PARENT-PROJECTED-CONTEXT");
    expect(
      mockLaunchInteractiveSubagent.mock.calls[1][0].contextText,
    ).not.toContain("RAW-PARENT-BRANCH-CONTEXT");
    expect(mockLaunchInteractiveSubagent.mock.calls[2][0].contextText).toBe(
      "EXPLICIT-HANDOFF-CONTEXT",
    );
  });

  it("requires routing responsibility for top-level Orchestratorv2 spawns", async () => {
    const environment = setupScenario(true);
    const spawn = registeredTool(environment.api, "subagent_interactive");

    const result = await executeTool(
      spawn,
      { task: "Unroutable specialist task", inheritModel: true },
      environment.ctx,
    );

    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({
      status: "invalid_routing_metadata",
      error: expect.stringContaining("routingDescription is required"),
    });
    expect(mockLaunchInteractiveSubagent).not.toHaveBeenCalled();
  });

  it("rejects Orchestratorv2 routing provenance from legacy and nested sessions", async () => {
    const legacy = setupScenario(false);
    const legacyResult = await executeTool(
      registeredTool(legacy.api, "subagent_interactive"),
      {
        task: "Legacy task",
        inheritModel: true,
        routingDescription: "Must not enter the V2 overlay",
      },
      legacy.ctx,
    );

    const nested = setupScenario(true, true);
    const nestedResult = await executeTool(
      registeredTool(nested.api, "subagent_interactive"),
      {
        task: "Nested task",
        inheritModel: true,
        routingDescription: "Must remain owned by the immediate child",
      },
      nested.ctx,
    );

    expect(legacyResult.details.status).toBe("invalid_routing_metadata");
    expect(nestedResult.details.status).toBe("invalid_routing_metadata");
    expect(listOrchestratorRoutingEntries(legacy.root)).toEqual([]);
    expect(listOrchestratorRoutingEntries(nested.root)).toEqual([]);
    expect(mockLaunchInteractiveSubagent).not.toHaveBeenCalled();
  });

  it("rejects multibyte explicit handoffs above the byte cap", async () => {
    const environment = setupScenario(false);
    const spawn = registeredTool(environment.api, "subagent_interactive");

    const result = await executeTool(
      spawn,
      {
        task: "Bounded handoff",
        inheritModel: true,
        includeContext: false,
        context: "💥".repeat(20_000),
      },
      environment.ctx,
    );

    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({
      status: "invalid_context",
      maxBytes: 64 * 1024,
    });
    expect(mockLaunchInteractiveSubagent).not.toHaveBeenCalled();
  });
});
