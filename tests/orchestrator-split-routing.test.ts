import { runAgentLoop, runToolCall } from "@earendil-works/pi-agent-core";
import {
  createFauxCore,
  fauxAssistantMessage,
  fauxToolCall,
  validateToolArguments,
} from "@earendil-works/pi-ai";
import { Editor } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import registerExtension from "../src/subagent";
import {
  appendCompletionEvent,
  appendInteractiveState,
  artifactPath,
  writeOutput,
} from "../src/artifact";
import { pollArtifactChanges } from "../src/artifact-poller";
import { registerChildProtocol } from "../src/child-protocol";
import {
  acquireRuntimeChildArtifactOwnership,
  CHILD_ARTIFACT_BOOTSTRAP_ENV,
  resetRuntimeChildArtifactOwnershipForTests,
  writeChildArtifactBootstrap,
} from "../src/child-artifact-ownership";
import {
  clearCompletionTurnWake,
  recoverCompletionTurnWakes,
} from "../src/completion-turn";
import { clearCompletionCoordinator } from "../src/completion-coordinator";
import { buildInteractivePrompt } from "../src/interactive-tmux";
import * as ssh from "../src/ssh";
import { importFresh } from "./test-utils";
import { __resetMuxInstances, __setTmuxMultiplexer } from "../src/multiplexer";
import {
  createOrchestratorRoutingAuthorityEntry,
  ORCHESTRATOR_ROUTING_AUTHORITY_ENTRY_TYPE,
} from "../src/orchestrator-routing";
import {
  clearSessionScopes,
  getSessionScopes,
  sessionOwner,
} from "../src/session-scope";
import {
  classifierResult,
  nativeClassifierRegistry,
} from "./helpers/native-classifier";

const { send, launch } = vi.hoisted(() => ({ send: vi.fn(), launch: vi.fn() }));
vi.mock("../src/interactive-tmux", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/interactive-tmux")>()),
  sendCommandToPane: send,
  launchInteractiveSubagent: launch,
}));

const advisor = "resolve_orchestrator_route";
const secret = "synthetic-metadata-marker";
const apiMaterial = "synthetic-inline-API-work-material";
const releaseMaterial = "synthetic-inline-release-work-material";
const apiWork = "Review API compatibility read-only and report findings";
const releaseWork = "Verify release packaging read-only and report findings";
const whole = `${apiWork}; independently, ${releaseWork}`;
const apiId = "0123456789abcdef";
const releaseId = "fedcba9876543210";
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "split-routing-"));
  vi.stubEnv("ROUTING_TEST_SECRET", secret);
  __setTmuxMultiplexer({
    getPaneLivenessAsync: vi.fn().mockResolvedValue("alive"),
  } as never);
});

afterEach(() => {
  for (const scope of getSessionScopes()) {
    clearCompletionTurnWake(scope.pi);
    clearCompletionCoordinator(sessionOwner(scope));
  }
  resetRuntimeChildArtifactOwnershipForTests();
  clearSessionScopes();
  __resetMuxInstances();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function setup(
  mode: "plain" | "optional" | "forced",
  split = true,
  recursive = false,
) {
  vi.stubEnv("PI_ORCHESTRATOR_ROUTER", mode === "optional" ? "jev" : undefined);
  const modelRegistry = nativeClassifierRegistry();
  const flags = [
    "orchestratorv2",
    ...(split ? ["split"] : []),
    ...(recursive ? ["recursive-split"] : []),
    ...(mode === "forced" ? ["force-jev"] : []),
  ];
  const pi = {
    appendEntry: vi.fn((customType: string, data: unknown) => {
      branch.push({ type: "custom", customType, data });
    }),
    sendMessage: vi.fn((message, options) => {
      if (!options.triggerTurn)
        branch.push({ type: "custom_message", ...message });
    }),
    registerTool: vi.fn(),
    registerFlag: vi.fn(),
    registerCommand: vi.fn(),
    registerShortcut: vi.fn(),
    registerMessageRenderer: vi.fn(),
    getFlag: (name: string) => flags.includes(name),
    on: vi.fn(),
  };
  const branch: unknown[] = [
    {
      type: "message",
      id: "request",
      message: {
        role: "user",
        content: `${whole}\n${apiMaterial}\n${releaseMaterial}`,
      },
    },
  ];
  const ctx = {
    cwd: root,
    modelRegistry,
    ui: { setStatus: vi.fn(), setWidget: vi.fn() },
    sessionManager: {
      getBranch: () => branch,
      getEntries: () => branch,
      getSessionDir: () => root,
      getSessionId: () => "split-parent",
    },
  };
  registerExtension(pi as never);
  const scope = getSessionScopes().find((entry) => entry.pi === (pi as never))!;
  Object.assign(scope, {
    cwd: root,
    lifecycle: "started",
    sessionManager: ctx.sessionManager,
  });
  let prompt = "base prompt";
  for (const [event, handler] of pi.on.mock.calls) {
    if (event !== "before_agent_start") continue;
    const result = await handler({ systemPrompt: prompt }, ctx);
    if (result?.systemPrompt) prompt = result.systemPrompt;
  }
  const tool = (name: string) =>
    pi.registerTool.mock.calls.find(([entry]) => entry.name === name)?.[0];
  const call = (
    name: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) => tool(name).execute(name, params, signal, undefined, ctx);
  return {
    prompt: prompt.replace(/\s+/g, " "),
    modelRegistry,
    scope,
    branch,
    pi,
    async emit(name: string, event: Record<string, unknown> = {}) {
      for (const [type, handler] of pi.on.mock.calls) {
        if (type !== name) continue;
        const result = await handler(
          { systemPrompt: "base prompt", ...event },
          ctx,
        );
        if (result?.message)
          branch.push({ type: "custom_message", ...result.message });
      }
    },
    tool,
    call,
  };
}

type Scenario = Awaited<ReturnType<typeof setup>>;

function addOwner(scenario: Scenario, id: string, responsibility: string) {
  const { scope, branch } = scenario;
  scope.interactiveStates.set(id, {
    id,
    task: `${apiMaterial}\n${releaseMaterial}`,
    name: responsibility,
    cwd: root,
    parentSessionId: "split-parent",
    sessionOwner: sessionOwner(scope),
    mux: "tmux",
    paneId: `%${id}`,
    status: "running",
    startedAt: Date.now(),
    sessionFile: join(root, id, "child.jsonl"),
    artifactDir: join(root, id),
    attachCommand: "tmux attach",
    selectPaneCommand: `tmux select-pane -t %${id}`,
    launchScriptFile: join(root, id, "launch.sh"),
  });
  branch.push({
    type: "custom",
    customType: ORCHESTRATOR_ROUTING_AUTHORITY_ENTRY_TYPE,
    data: createOrchestratorRoutingAuthorityEntry(root, {
      childId: id,
      description: responsibility,
      aliases: [secret, id],
      updatedAt: "2026-08-20T14:49:08.446Z",
      provenance: "user",
    }),
  });
}

function choices(registry: Scenario["modelRegistry"], index = 0) {
  return Object.keys(
    registry.classify.mock.calls[index][1].questions.route.criteria,
  );
}

function expectSafePayload(
  scenario: Scenario,
  index: number,
  description: string,
) {
  const payload = scenario.modelRegistry.classify.mock.calls[index][1];
  expect(payload.state.task).toBe(description);
  const serialized = JSON.stringify(payload);
  for (const excluded of [
    secret,
    apiMaterial,
    releaseMaterial,
    apiId,
    releaseId,
    root,
  ]) {
    expect(serialized).not.toContain(excluded);
  }
  return serialized;
}

describe("composed native split and privacy guidance", () => {
  it.each(["plain", "optional", "forced"] as const)(
    "keeps whole-first policy consistent for %s",
    async (mode) => {
      const { prompt, tool } = await setup(mode, true, true);
      expect(prompt).toContain(
        "Without an applicable native routing advisor, decompose broad requests",
      );
      expect(prompt).not.toContain(
        "Every broad user-originated request must be decomposed",
      );
      expect(prompt).toContain("On `split_uncertain`, decide in the parent");
      expect(prompt).toContain("Ask only if scope or permissions are unclear");
      expect(prompt).not.toMatch(/ask whether to split|explicitTarget/);
      expect(prompt).toContain("no new scope, permission, or recipient");
      expect(prompt).toContain("two eligible children named Sam");
      expect(prompt).toContain("Stop if a split makes no progress");
      expect(prompt).toContain("four times or exceed 32 assessments");
      expect(prompt).toContain("even with zero eligible children");
      expect(prompt).toContain("a single handoff, not a split");
      expect(prompt).toContain("Repeat this assessment at every level");
      expect(prompt).toContain(
        "Only a confident match or new-child recommendation confirms readiness for one owner.",
      );
      expect(prompt).toContain(
        "Do not guess a split or handoff from an error or unavailable result.",
      );
      if (mode === "plain") {
        expect(tool(advisor)).toBeUndefined();
        return;
      }
      expect(tool(advisor)).toBeDefined();
      expect(prompt).toContain(
        "Use `routingDescription` for a minimal classifier-safe description",
      );
      expect(prompt).toContain(
        "If no safe description is sufficient, do not call the advisor",
      );
      expect(prompt).toContain("ask for a safe rephrasing");
      expect(prompt).toContain(
        "Keep embedded work material out of classifier input",
      );
      expect(prompt).not.toMatch(
        /resolve_orchestrator_route with (?:the user's|the) original task/,
      );
      expect(prompt).not.toContain("send the original task");
    },
  );
});

describe("routing argument validation", () => {
  const description = { routingDescription: apiWork };
  const mixed = {
    ...description,
    scopeCheckChildId: "00000000",
    part: false,
    task: apiMaterial,
  };

  function routeTool(s: Scenario) {
    return {
      ...s.tool(advisor),
      execute: (_id: string, params: Record<string, unknown>) =>
        s.call(advisor, params),
    };
  }

  function route(s: Scenario, args: Parameters<typeof fauxToolCall>[1]) {
    const call = fauxToolCall(advisor, args);
    return runToolCall(call, {
      tools: [routeTool(s)],
      assistantMessage: fauxAssistantMessage(call),
      context: { messages: [] },
    });
  }

  it.each(["optional", "forced"] as const)(
    "publishes only valid %s argument combinations",
    async (mode) => {
      for (const split of [false, true]) {
        const s = await setup(mode, split);
        const validate = (args: Parameters<typeof fauxToolCall>[1]) =>
          validateToolArguments(s.tool(advisor), fauxToolCall(advisor, args));
        const scope = { ...description, scopeCheckChildId: apiId };
        for (const input of [
          description,
          scope,
          { ...description, ownerConstraint: apiId },
          { ...description, ownerConstraint: "new" },
        ])
          expect(validate(input)).toEqual(input);
        const invalid: Parameters<typeof fauxToolCall>[1][] = [
          {},
          mixed,
          { ...description, task: apiMaterial },
          { ...scope, part: false },
          { ...scope, ownerConstraint: apiId },
          { ...description, ownerConstraint: "Sam" },
          { ...description, ownerConstraint: "yes" },
          { task: apiWork, ownerConstraint: "new" },
          { scopeCheckChildId: apiId, task: apiWork },
        ];
        for (const input of invalid) expect(() => validate(input)).toThrow();
        const legacy = { task: apiWork };
        if (!split && mode === "optional")
          expect(validate(legacy)).toEqual(legacy);
        else expect(() => validate(legacy)).toThrow();
        const part = { ...description, part: true };
        if (split) expect(validate(part)).toEqual(part);
        else expect(() => validate(part)).toThrow();
      }
    },
  );

  it("returns a safe correction for mixed arguments and accepts a description-only retry", async () => {
    const s = await setup("forced", true, true);
    const invalid = await route(s, mixed);
    expect(invalid.isError).toBe(true);
    const text = JSON.stringify(invalid.result.content);
    expect(text).toContain("routingDescription");
    expect(text).toContain("scopeCheckChildId");
    expect(text).not.toContain(apiMaterial);
    expect(s.modelRegistry.classify).not.toHaveBeenCalled();
    s.modelRegistry.classify.mockResolvedValueOnce(
      classifierResult("none", { none: 1, split: 0 }),
    );
    const retry = await route(s, description);
    expect(retry.isError).toBe(false);
    expect(retry.result.details.decision.reason).toBe("new_child_recommended");
    expect(s.modelRegistry.classify).toHaveBeenCalledOnce();
    expectSafePayload(s, 0, apiWork);
  });

  const handoff = { ...description, id: apiId, message: apiMaterial };
  const follow = "send_interactive_subagent_message";

  it.each([
    ["optional", null],
    ["forced", null],
    ["optional", ""],
    ["forced", ""],
    ["optional", apiId],
    ["forced", apiId],
  ] as const)(
    "blocks a rejected %s replacement with task and child ID %j",
    async (mode, scopeCheckChildId) => {
      const s = await setup(mode);
      addOwner(s, apiId, apiWork);
      s.modelRegistry.classify.mockResolvedValueOnce(
        classifierResult("candidate_0", { candidate_0: 1, none: 0, split: 0 }),
      );
      expect((await route(s, description)).result.details.decision.kind).toBe(
        "match",
      );
      const retry = await route(s, {
        ...description,
        scopeCheckChildId,
        task: apiMaterial,
      });
      expect((await s.call(follow, handoff)).details.status).toBe(
        "split_plan_required",
      );
      expect(retry.isError).toBe(true);
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("blocks a rejected replacement in the same Pi batch", async () => {
    const s = await setup("forced");
    addOwner(s, apiId, apiWork);
    s.modelRegistry.classify.mockResolvedValueOnce(
      classifierResult("candidate_0", { candidate_0: 1, none: 0, split: 0 }),
    );
    const faux = createFauxCore({});
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall(advisor, description),
          fauxToolCall(advisor, { ...description, task: apiMaterial }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Done"),
    ]);
    const messages = await runAgentLoop(
      [{ role: "user", content: apiWork, timestamp: 1 }],
      { messages: [], tools: [routeTool(s)] },
      {
        model: faux.models[0],
        convertToLlm: () => [],
        toolExecution: "parallel",
      },
      () => {},
      undefined,
      faux.streamSimple,
    );
    expect(s.modelRegistry.classify).toHaveBeenCalledOnce();
    expect((await s.call(follow, handoff)).details.status).toBe(
      "split_plan_required",
    );
    expect(messages.filter((m) => m.role === "toolResult")).toMatchObject([
      { isError: false },
      { isError: true },
    ]);
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps whole advice after a separate child scope check", async () => {
    const s = await setup("forced");
    addOwner(s, apiId, apiWork);
    s.modelRegistry.classify.mockResolvedValue(
      classifierResult("candidate_0", { candidate_0: 1, none: 0, split: 0 }),
    );
    await route(s, description);
    const check = await route(s, { ...description, scopeCheckChildId: apiId });
    expect(check.result.details.status).toBe("scope_advice");
    expect((await s.call(follow, handoff)).details.status).toBe("sent");
    expect(send).toHaveBeenCalledOnce();
  });

  it.each<Record<string, string>>([
    { task: apiMaterial },
    { scopeCheckChildId: apiId },
  ])(
    "keeps sibling advice after correcting a part mixed with %j",
    async (extra) => {
      const s = await setup("forced");
      addOwner(s, apiId, apiWork);
      s.modelRegistry.classify
        .mockResolvedValueOnce(
          classifierResult("split", { candidate_0: 0, none: 0, split: 1 }),
        )
        .mockResolvedValue(
          classifierResult("candidate_0", { candidate_0: 1, none: 0 }),
        );
      await route(s, { routingDescription: whole });
      await route(s, { routingDescription: releaseWork, part: true });
      const part = { ...description, part: true };
      await route(s, part);
      expect((await route(s, { ...part, ...extra })).isError).toBe(true);
      expect((await s.call(follow, handoff)).details.status).toBe(
        "split_plan_required",
      );
      expect((await route(s, part)).result.details.decision.kind).toBe("match");
      expect((await s.call(follow, handoff)).details.status).toBe("sent");
      expect(send).toHaveBeenCalledOnce();
    },
  );

  it("marks invalid direct calls as errors without echoing work material", async () => {
    const s = await setup("forced");
    for (const args of [
      mixed,
      { task: apiMaterial },
      { routingDescription: " " },
    ]) {
      const result = await s.call(advisor, args);
      expect(result.isError).toBe(true);
      expect(result.details.decision.reason).toBe("invalid_input");
      expect(result.content[0].text).toContain("routingDescription");
      expect(result.content[0].text).not.toContain(apiMaterial);
    }
  });
});

describe("split planning on a completion wake", () => {
  const follow = "send_interactive_subagent_message";
  const handoff = {
    id: apiId,
    message: apiMaterial,
    routingDescription: apiWork,
  };
  const blocked = { isError: true, details: { status: "split_plan_required" } };
  const candidate = classifierResult("candidate_0", {
    candidate_0: 1,
    none: 0,
    split: 0,
  });
  const fresh = classifierResult("none", { none: 1, split: 0 });

  async function assigned(recursive = false) {
    const s = await setup("forced", true, recursive);
    addOwner(s, apiId, apiWork);
    addOwner(s, releaseId, releaseWork);
    s.modelRegistry.classify.mockResolvedValue(candidate);
    await s.call(advisor, {
      routingDescription: apiWork,
      ownerConstraint: apiId,
    });
    expect((await s.call(follow, handoff)).details.status).toBe("sent");
    return s;
  }

  async function laterRequest(s: Scenario, steering = false) {
    if (!steering) await s.emit("before_agent_start", { messageType: "user" });
    s.branch.push({
      type: "message",
      id: "later",
      message: { role: "user", content: "Use a fresh reviewer" },
    });
    s.modelRegistry.classify.mockResolvedValueOnce(fresh);
    await s.call(advisor, {
      routingDescription: releaseWork,
      ownerConstraint: "new",
    });
    expect(
      choices(s.modelRegistry, s.modelRegistry.classify.mock.calls.length - 1),
    ).toEqual(["split", "none"]);
  }

  // Exercise child user-entry binding, protocol events, polling, manifest and
  // wake hooks. Pi event transport, the classifier and the mux are simulated.
  async function complete(
    s: Scenario,
    id: string,
    text: string,
    batch: "batched" | "delayed" | "steering" | undefined = undefined,
    poll = pollArtifactChanges,
  ) {
    const state = s.scope.interactiveStates.get(id)!;
    const { paneId, mux, artifactDir, sessionFile, parentSessionId } = state;
    appendInteractiveState(root, {
      id,
      paneId,
      mux,
      artifactDir,
      sessionFile,
      parentSessionId,
    });
    resetRuntimeChildArtifactOwnershipForTests();
    vi.stubEnv("ARTIFACT_DIR", artifactDir);
    vi.stubEnv(
      CHILD_ARTIFACT_BOOTSTRAP_ENV,
      writeChildArtifactBootstrap(artifactDir),
    );
    const handlers = new Map<string, Function>();
    registerChildProtocol(
      {
        on: (name: string, handler: Function) => handlers.set(name, handler),
      } as never,
      acquireRuntimeChildArtifactOwnership()!,
    );
    const entries: unknown[] = [];
    const ctx = { sessionManager: { getEntries: () => entries } };
    handlers.get("before_agent_start")!({}, ctx);
    const turnId = "child-turn";
    if (batch) {
      entries.push({
        type: "message",
        id: "prior",
        message: { role: "user", content: "prior request" },
      });
      handlers.get("before_provider_request")!({}, ctx);
      handlers.get("turn_start")!({ timestamp: Date.now() }, ctx);
    }
    if (batch === "batched" || batch === "delayed")
      entries.push({
        type: "message",
        id: "other",
        message: { role: "user", content: "more work" },
      });
    if (batch === "delayed")
      await new Promise((resolve) => setTimeout(resolve, 0));
    entries.push({
      type: "message",
      id: turnId,
      message: { role: "user", content: [{ type: "text", text }] },
    });
    handlers.get("before_provider_request")!({}, ctx);
    writeOutput(artifactPath(root, id), "review report");
    appendCompletionEvent(artifactPath(root, id), {
      turnId,
      outcome: "done",
      source: "explicit",
    });
    await poll(s.scope.pi, sessionOwner(s.scope));
    expect(state.status).toBe("idle");
  }

  async function readReport(s: Scenario, id: string) {
    const result = await s.call("read_subagent_artifact", {
      id,
      turnId: "child-turn",
    });
    expect(result.structuredContent).toMatchObject({
      status: "done",
      turnId: "child-turn",
      output: "review report",
    });
  }

  async function wake(s: Scenario, count = 1) {
    await s.emit("agent_settled");
    const messages = s.pi.sendMessage.mock.calls;
    expect(messages.at(-2)?.[0]).toMatchObject({
      customType: "subagent-manifest",
    });
    expect(messages.at(-2)?.[0].details.completionIds).toHaveLength(count);
    const message = messages.at(-1)?.[0];
    expect(message.customType).toBe("orchestratorv2-completion-wakeup");
    await s.emit("before_agent_start", { messageType: "custom", message });
    s.branch.push({ type: "custom_message", ...message });
  }

  it("resumes the original recipient, not a later fresh request, and requires new advice", async () => {
    const s = await assigned();
    await laterRequest(s);
    await complete(s, apiId, send.mock.calls[0][1]);
    await wake(s);
    expect(await s.call(follow, handoff)).toMatchObject(blocked);
    const retry = { routingDescription: apiWork };
    const result = await s.call(advisor, retry);
    expect(choices(s.modelRegistry, 2)).toEqual([
      "candidate_0",
      "split",
      "none",
    ]);
    expect(result.details.decision).toMatchObject({
      kind: "match",
      childId: apiId,
    });
    expect(await s.call(follow, { ...handoff, id: releaseId })).toMatchObject(
      blocked,
    );
    expect(
      (await s.call(advisor, { ...retry, ownerConstraint: "new" })).details
        .decision.reason,
    ).toBe("invalid_input");
    expect(await s.call(follow, handoff)).toMatchObject(blocked);
    await s.call(advisor, retry);
    expect((await s.call(follow, handoff)).details.status).toBe("sent");
    s.branch.push({
      type: "message",
      id: "steering",
      message: { role: "user", content: "Stop reviewing" },
    });
    expect(await s.call(follow, handoff)).toMatchObject(blocked);
  });

  it.each(["recovered", "wrong wake", "missing request"])(
    "preserves retrieval and requires a new instruction on %s",
    async (kind) => {
      const s = await assigned();
      await laterRequest(s);
      await complete(s, apiId, send.mock.calls[0][1]);
      await s.emit("agent_settled");
      if (kind === "recovered") {
        clearCompletionTurnWake(s.scope.pi);
        expect(recoverCompletionTurnWakes(s.scope.pi, s.branch)).toBe(true);
      }
      if (kind === "missing request") s.branch.shift();
      const message = s.pi.sendMessage.mock.calls.at(-1)?.[0];
      expect(message.customType).toBe("orchestratorv2-completion-wakeup");
      await s.emit("before_agent_start", {
        messageType: "custom",
        message: kind === "wrong wake" ? { ...message, details: {} } : message,
      });
      await readReport(s, apiId);
      expect(
        (await s.call(advisor, { routingDescription: apiWork })).details
          .decision.kind,
      ).toBe("error");
      expect(await s.call(follow, handoff)).toMatchObject(blocked);
      await s.emit("agent_settled");
      await s.emit("before_agent_start", { messageType: "user" });
      s.branch.push({
        type: "message",
        id: "resume",
        message: {
          role: "user",
          content: "Continue the API review with the same reviewer",
        },
      });
      await s.call(advisor, {
        routingDescription: apiWork,
        ownerConstraint: apiId,
      });
      expect((await s.call(follow, handoff)).details.status).toBe("sent");
    },
  );

  it("does not infer ownership from a child id or from a mixed wake", async () => {
    const s = await assigned();
    await laterRequest(s);
    await complete(s, apiId, send.mock.calls[0][1]);
    await complete(s, releaseId, send.mock.calls[0][1]);
    await wake(s, 2);
    await readReport(s, apiId);
    await readReport(s, releaseId);
    const result = await s.call(advisor, { routingDescription: releaseWork });
    expect(result.details.decision.kind).toBe("error");
    expect(s.modelRegistry.classify).toHaveBeenCalledTimes(2);
    expect(await s.call(follow, handoff)).toMatchObject(blocked);
    expect(
      await s.call("subagent_interactive", {
        task: releaseMaterial,
        routingDescription: releaseWork,
      }),
    ).toMatchObject(blocked);
  });

  it("does not migrate a delayed turn to the latest assignment of the same child", async () => {
    const s = await assigned();
    s.branch.push({
      type: "message",
      id: "second",
      message: { role: "user", content: "Another review" },
    });
    const both = classifierResult("candidate_0", {
      candidate_0: 1,
      candidate_1: 0,
      split: 0,
      none: 0,
    });
    s.modelRegistry.classify.mockResolvedValueOnce(both);
    await s.call(advisor, { routingDescription: apiWork });
    expect((await s.call(follow, handoff)).details.status).toBe("sent");
    await complete(s, apiId, send.mock.calls[0][1]);
    await wake(s);
    await s.call(advisor, { routingDescription: apiWork });
    expect(choices(s.modelRegistry, 2)).toEqual([
      "candidate_0",
      "split",
      "none",
    ]);
  });

  it.each([false, true])(
    "coalesces only compatible verified requests (different requests: %s)",
    async (different) => {
      const s = await setup("forced");
      addOwner(s, apiId, apiWork);
      addOwner(s, releaseId, releaseWork);
      for (const [id, choice, routingDescription] of [
        [apiId, "candidate_0", apiWork],
        [releaseId, "candidate_1", releaseWork],
      ]) {
        if (id === releaseId && different)
          s.branch.push({
            type: "message",
            id: "second",
            message: { role: "user", content: releaseWork },
          });
        s.modelRegistry.classify.mockResolvedValueOnce(
          classifierResult(choice, {
            candidate_0: 0,
            candidate_1: 0,
            split: 0,
            none: 0,
            [choice]: 1,
          }),
        );
        await s.call(advisor, { routingDescription });
        expect(
          (await s.call(follow, { ...handoff, id, routingDescription })).details
            .status,
        ).toBe("sent");
      }
      await laterRequest(s);
      await complete(s, apiId, send.mock.calls[0][1]);
      await complete(s, releaseId, send.mock.calls[1][1]);
      await wake(s, 2);
      s.modelRegistry.classify.mockResolvedValueOnce(
        classifierResult("candidate_0", {
          candidate_0: 1,
          candidate_1: 0,
          split: 0,
          none: 0,
        }),
      );
      const result = await s.call(advisor, { routingDescription: apiWork });
      expect(result.details.decision.kind).toBe(different ? "error" : "match");
      expect(s.modelRegistry.classify).toHaveBeenCalledTimes(different ? 3 : 4);
      if (different) {
        await readReport(s, apiId);
        await readReport(s, releaseId);
      }
    },
  );

  it("preserves the original recursive budget across a later user request", async () => {
    const s = await assigned(true);
    for (let i = 1; i < 32; i++)
      await s.call(advisor, { routingDescription: apiWork });
    await laterRequest(s);
    await complete(s, apiId, send.mock.calls[0][1]);
    await wake(s);
    expect(
      (await s.call(advisor, { routingDescription: apiWork })).details.decision
        .reason,
    ).toBe("planning_limit");
    expect(s.modelRegistry.classify).toHaveBeenCalledTimes(33);
  });

  it("retains a fresh-only constraint from a wrapped launch prompt", async () => {
    const s = await setup("forced");
    s.modelRegistry.classify.mockResolvedValueOnce(fresh);
    await s.call(advisor, {
      routingDescription: apiWork,
      ownerConstraint: "new",
    });
    let prompt = "";
    launch.mockImplementationOnce(async (params) => {
      prompt = params.prepareSplitHandoff(buildInteractivePrompt(params));
      addOwner({ ...s, branch: [] }, apiId, apiWork);
      return s.scope.interactiveStates.get(apiId);
    });
    const result = await s.call("subagent_interactive", {
      task: apiMaterial,
      routingDescription: apiWork,
    });
    expect(result.details).toMatchObject({ status: "started" });
    s.branch.push({
      type: "message",
      id: "second",
      message: { role: "user", content: "A different review" },
    });
    s.modelRegistry.classify.mockResolvedValueOnce(candidate);
    await s.call(advisor, {
      routingDescription: apiWork,
      ownerConstraint: apiId,
    });
    await complete(
      s,
      apiId,
      '<file name="prompt.md">\n' + prompt + "\n</file>\n",
    );
    await wake(s);
    s.modelRegistry.classify.mockResolvedValueOnce(fresh);
    await s.call(advisor, { routingDescription: apiWork });
    expect(choices(s.modelRegistry, 2)).toEqual(["split", "none"]);
    expect(await s.call(follow, handoff)).toMatchObject(blocked);
  });

  it.each(["constrained", "sibling", "both"])(
    "preserves whole and separate part constraints after a %s wake",
    async (which) => {
      const s = await setup("forced");
      addOwner(s, apiId, apiWork);
      addOwner(s, releaseId, releaseWork);
      const split = classifierResult("split", {
        split: 1,
        none: 0,
        candidate_0: 0,
        candidate_1: 0,
      });
      const api = classifierResult("candidate_0", { candidate_0: 1, none: 0 });
      const release = classifierResult("candidate_1", {
        candidate_0: 0,
        candidate_1: 1,
        none: 0,
      });
      const part = { routingDescription: apiWork, part: true };
      const sibling = { routingDescription: releaseWork, part: true };
      s.modelRegistry.classify
        .mockResolvedValueOnce(split)
        .mockResolvedValueOnce(api)
        .mockResolvedValueOnce(release);
      await s.call(advisor, { routingDescription: whole });
      await s.call(advisor, { ...part, ownerConstraint: apiId });
      await s.call(advisor, sibling);
      expect((await s.call(follow, handoff)).details.status).toBe("sent");
      const second = {
        id: releaseId,
        routingDescription: releaseWork,
        message: releaseMaterial,
      };
      expect((await s.call(follow, second)).details.status).toBe("sent");
      if (which !== "sibling") await complete(s, apiId, send.mock.calls[0][1]);
      if (which !== "constrained")
        await complete(s, releaseId, send.mock.calls[1][1]);
      await wake(s, which === "both" ? 2 : 1);
      s.modelRegistry.classify
        .mockResolvedValueOnce(split)
        .mockResolvedValueOnce(api)
        .mockResolvedValueOnce(release);
      expect(
        (await s.call(advisor, { routingDescription: whole })).details.decision
          .kind,
      ).toBe("split_needed");
      expect(
        (await s.call(advisor, { ...part, ownerConstraint: releaseId })).details
          .decision.reason,
      ).toBe("invalid_input");
      await s.call(advisor, part);
      expect(await s.call(follow, handoff)).toMatchObject(blocked);
      await s.call(advisor, sibling);
      expect((await s.call(follow, second)).details.status).toBe("sent");
      expect((await s.call(follow, handoff)).details.status).toBe("sent");
    },
  );

  it("matches a single steering entry after the Pi editor normalizes paste whitespace", async () => {
    const s = await assigned();
    await s.call(follow, { ...handoff, message: "  review\tAPI\r\ncontract" });
    expect(send.mock.calls[1][1]).toContain("  review\tAPI\r\ncontract");
    const editor = new Editor({ requestRender: vi.fn() } as never, {} as never);
    const submit = vi.fn();
    editor.onSubmit = submit;
    editor.handleInput("\x1b[200~" + send.mock.calls[1][1] + "\x1b[201~");
    editor.handleInput("\r");
    const text = submit.mock.calls[0][0];
    expect(text).toMatch(/^review    API\ncontract/);
    await complete(s, apiId, text, "steering");
    await wake(s);
    expect(
      (await s.call(advisor, { routingDescription: apiWork })).details.decision
        .kind,
    ).toBe("match");
  });

  it.each(["edited", "joined", "batched", "delayed"] as const)(
    "rejects %s child input even with a pending handoff suffix",
    async (mode) => {
      const s = await assigned();
      const text = send.mock.calls[0][1];
      await complete(
        s,
        apiId,
        mode === "batched" || mode === "delayed"
          ? text
          : mode === "joined"
            ? text + "\n\n" + text
            : "changed " + text,
        mode === "batched" || mode === "delayed" ? mode : undefined,
      );
      await wake(s);
      const retry = await s.call(advisor, { routingDescription: apiWork });
      expect(retry.details.decision.kind).toBe("error");
      expect(s.modelRegistry.classify).toHaveBeenCalledOnce();
    },
  );

  it.each([true, false])(
    "binds early SSH turn evidence only after a successful acknowledgement (%s)",
    async (success) => {
      const s = await setup("forced");
      addOwner(s, apiId, apiWork);
      const remote = vi.spyOn(ssh, "remote").mockReturnValue(true);
      vi.spyOn(ssh, "schedule").mockImplementation(() => {});
      vi.spyOn(ssh, "paneStatus").mockReturnValue({
        getPaneLiveness: () => "alive",
        getPaneLivenessAsync: async () => "alive",
      });
      vi.spyOn(ssh, "send").mockImplementation(async (_state, message) => {
        remote.mockRestore();
        await complete(s, apiId, message);
        if (!success) throw new Error("no acknowledgement");
      });
      s.modelRegistry.classify.mockResolvedValue(candidate);
      await s.call(advisor, {
        routingDescription: apiWork,
        ownerConstraint: apiId,
      });
      const result = await s.call(follow, handoff);
      expect(result.details.status, result.content[0].text).toBe(
        success ? "sent" : "send_failed",
      );
      await laterRequest(s, true);
      await wake(s);
      expect(
        (await s.call(advisor, { routingDescription: apiWork })).details
          .decision.kind,
      ).toBe(success ? "match" : "error");
      expect(s.modelRegistry.classify).toHaveBeenCalledTimes(success ? 3 : 2);
    },
  );

  it("shares live request identity between the poller and tool module graphs", async () => {
    const s = await assigned();
    await laterRequest(s);
    const fresh = await importFresh<typeof import("../src/artifact-poller")>(
      "../src/artifact-poller",
    );
    await complete(
      s,
      apiId,
      send.mock.calls[0][1],
      undefined,
      fresh.pollArtifactChanges,
    );
    await wake(s);
    expect(
      (await s.call(advisor, { routingDescription: apiWork })).details.decision
        .kind,
    ).toBe("match");
  });

  it("leaves a manifest attached to human input on the human request", async () => {
    const s = await assigned();
    await s.emit("input", { source: "interactive" });
    await complete(s, apiId, send.mock.calls[0][1]);
    await laterRequest(s);
    expect(s.pi.sendMessage).not.toHaveBeenCalled();
    expect(s.branch).toContainEqual(
      expect.objectContaining({ customType: "subagent-manifest" }),
    );
    s.modelRegistry.classify.mockResolvedValueOnce(fresh);
    await s.call(advisor, { routingDescription: apiWork });
    expect(choices(s.modelRegistry, 2)).toEqual(["split", "none"]);
    expect(await s.call(follow, handoff)).toMatchObject(blocked);
  });
});

describe("parent split planning before native dispatch", () => {
  const spawn = "subagent_interactive";
  const follow = "send_interactive_subagent_message";
  const assignment = { task: apiMaterial, routingDescription: apiWork };
  const blocked = { isError: true, details: { status: "split_plan_required" } };
  const split = () => classifierResult("split", { split: 0.99, none: 0.01 });

  it.each(["optional", "forced"] as const)(
    "blocks the first unassessed %s spawn even with an empty registry",
    async (mode) => {
      const s = await setup(mode, true, true);
      const list = await s.call("list_orchestrator_agents", {});
      expect(list.details.total).toBe(0);
      const result = await s.call(spawn, {
        ...assignment,
        routingDescription: whole,
      });
      expect(result).toMatchObject(blocked);
      expect(result.content[0].text).toContain(advisor);
      expect(launch).not.toHaveBeenCalled();
      expect(s.modelRegistry.classify).not.toHaveBeenCalled();
    },
  );

  it("requires two distinct assessed leaves and rejects the whole handoff", async () => {
    const s = await setup("forced");
    const assess = (routingDescription: string) =>
      s.call(advisor, { routingDescription, part: true });
    await assess(apiWork);
    expect(await s.call(spawn, assignment)).toMatchObject(blocked);
    s.modelRegistry.classify.mockResolvedValueOnce(split());
    await s.call(advisor, { routingDescription: whole });
    await assess(apiWork);
    await assess(apiWork);
    await assess(whole);
    expect(await s.call(spawn, assignment)).toMatchObject(blocked);
    await assess(releaseWork);
    expect(
      await s.call(spawn, { ...assignment, routingDescription: whole }),
    ).toMatchObject(blocked);
    expect(launch).not.toHaveBeenCalled();
    launch.mockRejectedValueOnce(new Error("stub allocation stopped"));
    await s.call(spawn, assignment);
    expect(launch).toHaveBeenCalledOnce();
    expect(launch.mock.calls[0][0].task).toBe(apiMaterial);
    const recheck = launch.mock.calls[0][0].assertSplitPlanCurrent;
    expect(recheck).not.toThrow();
    s.branch.push({
      type: "message",
      id: "steer",
      message: { role: "user", content: "Stop" },
    });
    expect(recheck).toThrow(/Split plan changed/);
    expect(s.modelRegistry.classify).toHaveBeenCalledOnce();
  });

  it.each(["valid", "oversized", "whole as part"])(
    "retires all ready parts on %s cancellation until the parent replans",
    async (kind) => {
      const s = await setup("forced");
      addOwner(s, apiId, apiWork);
      s.modelRegistry.classify
        .mockResolvedValueOnce(
          classifierResult("split", { split: 1, none: 0, candidate_0: 0 }),
        )
        .mockResolvedValue(
          classifierResult("candidate_0", { candidate_0: 1, none: 0 }),
        );
      await s.call(advisor, { routingDescription: whole });
      for (const routingDescription of [apiWork, releaseWork])
        await s.call(advisor, { routingDescription, part: true });
      const cancelled = await s.call(
        advisor,
        {
          routingDescription:
            kind === "oversized"
              ? "x".repeat(4097)
              : kind === "whole as part"
                ? whole
                : "Third responsibility",
          part: true,
        },
        AbortSignal.abort(),
      );
      expect(cancelled.details.decision.kind).toBe("cancelled");
      const handoff = {
        id: apiId,
        routingDescription: apiWork,
        message: apiMaterial,
      };
      expect(await s.call(follow, handoff)).toMatchObject(blocked);
      const rejected = await s.call(advisor, {
        routingDescription: "x".repeat(4097),
      });
      expect(rejected.details.decision.reason).toBe("invalid_input");
      expect(
        await s.call(follow, { ...handoff, explicitTarget: apiWork }),
      ).toMatchObject(blocked);
      expect(send).not.toHaveBeenCalled();
      s.modelRegistry.classify.mockResolvedValueOnce(
        classifierResult("candidate_0", { candidate_0: 1, split: 0, none: 0 }),
      );
      await s.call(advisor, { routingDescription: apiWork });
      expect((await s.call(follow, handoff)).details.status).toBe("sent");
    },
  );

  it("retains ordinary part 33 and reports the capacity limit instead of dropping advice", async () => {
    const s = await setup("forced");
    s.modelRegistry.classify.mockResolvedValueOnce(split());
    await s.call(advisor, { routingDescription: whole });
    const assess = (n: number) =>
      s.call(advisor, { part: true, routingDescription: `Review part ${n}` });
    for (let i = 1; i <= 128; i++)
      expect((await assess(i)).details.decision.reason).toBe(
        "new_child_recommended",
      );
    launch.mockRejectedValueOnce(new Error("stub allocation stopped"));
    await s.call(spawn, {
      ...assignment,
      routingDescription: "Review part 33",
    });
    expect(launch).toHaveBeenCalledOnce();
    expect((await assess(129)).details.decision).toEqual({
      kind: "error",
      reason: "planning_limit",
    });
    expect((await assess(33)).details.decision.reason).toBe(
      "new_child_recommended",
    );
  });

  it("checks the spawn byte limit before classifying a split handoff", async () => {
    const s = await setup("forced");
    s.modelRegistry.classify.mockResolvedValue(
      classifierResult("none", { none: 1, split: 0 }),
    );
    const routingDescription = "é".repeat(2048);
    const invalid = await s.call(advisor, {
      routingDescription: routingDescription + "é",
    });
    expect(invalid.details.decision).toEqual({
      kind: "error",
      reason: "invalid_input",
    });
    expect(s.modelRegistry.classify).not.toHaveBeenCalled();
    await s.call(advisor, { routingDescription });
    launch.mockRejectedValueOnce(new Error("stub allocation stopped"));
    await s.call(spawn, { ...assignment, routingDescription });
    expect(launch).toHaveBeenCalledOnce();
  });

  it("rejects skipped planning, wrong recipients and stale sends", async () => {
    const s = await setup("optional");
    addOwner(s, apiId, apiWork);
    addOwner(s, releaseId, releaseWork);
    const followUp = {
      id: apiId,
      message: apiMaterial,
      routingDescription: apiWork,
    };
    expect(await s.call(follow, followUp)).toMatchObject(blocked);
    s.modelRegistry.classify.mockResolvedValue(
      classifierResult("candidate_0", {
        candidate_0: 1,
        candidate_1: 0,
        split: 0,
        none: 0,
      }),
    );
    await s.call(advisor, { routingDescription: apiWork });
    expect(await s.call(follow, { ...followUp, id: releaseId })).toMatchObject(
      blocked,
    );
    expect((await s.call(follow, followUp)).details.status).toBe("sent");
    s.branch.push({
      type: "message",
      id: "next",
      message: { role: "user", content: whole },
    });
    expect(await s.call(follow, followUp)).toMatchObject(blocked);
    expect(send).toHaveBeenCalledOnce();
  });

  it("does not let a failed reassessment reuse earlier advice or let a scope check substitute for it", async () => {
    const s = await setup("forced");
    addOwner(s, apiId, apiWork);
    const handoff = {
      id: apiId,
      message: apiMaterial,
      routingDescription: apiWork,
    };
    s.modelRegistry.classify.mockResolvedValueOnce(
      classifierResult("candidate_0", { candidate_0: 1, none: 0 }),
    );
    await s.call(advisor, {
      routingDescription: apiWork,
      scopeCheckChildId: apiId,
    });
    expect(await s.call(follow, handoff)).toMatchObject(blocked);
    s.modelRegistry.classify.mockResolvedValueOnce(
      classifierResult("candidate_0", { candidate_0: 1, split: 0, none: 0 }),
    );
    expect(
      (await s.call(advisor, { routingDescription: apiWork })).details.decision
        .kind,
    ).toBe("match");
    s.modelRegistry.classify.mockRejectedValueOnce(new Error("unavailable"));
    await s.call(advisor, { routingDescription: apiWork });
    expect(await s.call(follow, handoff)).toMatchObject(blocked);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ["optional", false],
    ["forced", false],
    ["optional", true],
    ["forced", true],
  ] as const)(
    "resolves an uncertain split with fresh leaves before %s launch and send (recursive=%s)",
    async (mode, recursive) => {
      const s = await setup(mode, true, recursive);
      addOwner(s, apiId, apiWork);
      const assess = (routingDescription: string) =>
        s.call(advisor, { routingDescription, part: true });
      const handoff = {
        id: apiId,
        routingDescription: apiWork,
        message: apiMaterial,
      };
      const release = {
        task: releaseMaterial,
        routingDescription: releaseWork,
      };
      const owner = classifierResult("candidate_0", {
        candidate_0: 1,
        ...(recursive ? { split: 0 } : {}),
        none: 0,
      });
      const none = classifierResult("none", {
        candidate_0: 0,
        ...(recursive ? { split: 0 } : {}),
        none: 1,
      });
      s.modelRegistry.classify
        .mockResolvedValueOnce(none)
        .mockResolvedValueOnce(
          classifierResult("split", {
            candidate_0: 0,
            split: 0.51,
            none: 0.49,
          }),
        )
        .mockResolvedValueOnce(owner)
        .mockResolvedValueOnce(owner)
        .mockResolvedValueOnce(none);
      await assess(releaseWork);
      const result = await s.call(advisor, { routingDescription: whole });
      expect(result.details.decision.kind).toBe("split_uncertain");
      expect(await s.call(spawn, release)).toMatchObject(blocked);
      expect(await s.call(follow, handoff)).toMatchObject(blocked);
      expect(result.details).not.toHaveProperty("readyForOneOwner");
      await assess(apiWork);
      await assess(apiWork);
      expect(await s.call(follow, handoff)).toMatchObject(blocked);
      await assess(releaseWork);
      expect(
        await s.call(spawn, { ...release, routingDescription: whole }),
      ).toMatchObject(blocked);
      expect(await s.call(spawn, assignment)).toMatchObject(blocked);
      expect(launch).not.toHaveBeenCalled();
      launch.mockRejectedValueOnce(new Error("stub allocation stopped"));
      await s.call(spawn, release);
      expect(launch).toHaveBeenCalledOnce();
      expect((await s.call(follow, handoff)).details.status).toBe("sent");
      expect(send).toHaveBeenCalledOnce();
      expect(result.content[0].text).toContain("part=true");
      expect(result.content[0].text).not.toContain(
        "Ask the user whether to split",
      );
      s.branch.push({
        type: "message",
        id: "next",
        message: { role: "user", content: "Stop" },
      });
      expect(await s.call(follow, handoff)).toMatchObject(blocked);
      expect(launch.mock.calls[0][0].assertSplitPlanCurrent).toThrow(
        /Split plan changed/,
      );
    },
  );

  it("requires fresh advice for indivisible work after recursive uncertainty", async () => {
    const s = await setup("forced", true, true);
    s.modelRegistry.classify
      .mockResolvedValueOnce(
        classifierResult("split", { split: 0.51, none: 0.49 }),
      )
      .mockResolvedValueOnce(classifierResult("none", { split: 0, none: 1 }));
    await s.call(advisor, { routingDescription: apiWork });
    expect(await s.call(spawn, assignment)).toMatchObject(blocked);
    const routingDescription =
      "Read-only review of the API compatibility contract; report findings";
    await s.call(advisor, { routingDescription });
    expect(await s.call(spawn, assignment)).toMatchObject(blocked);
    launch.mockRejectedValueOnce(new Error("stub allocation stopped"));
    await s.call(spawn, { ...assignment, routingDescription });
    expect(launch).toHaveBeenCalledOnce();
  });

  it("keeps uncertain recursive parts intermediate and retires failed or cancelled advice", async () => {
    const s = await setup("forced", true, true);
    const assess = (routingDescription: string, signal?: AbortSignal) =>
      s.call(advisor, { routingDescription, part: true }, signal);
    const uncertain = classifierResult("split", { split: 0.51, none: 0.49 });
    const none = classifierResult("none", { split: 0, none: 1 });
    s.modelRegistry.classify
      .mockResolvedValueOnce(uncertain)
      .mockResolvedValueOnce(uncertain)
      .mockResolvedValue(none);
    await s.call(advisor, { routingDescription: whole });
    const part = await assess(apiWork);
    expect(part.details.decision.kind).toBe("split_uncertain");
    expect(part.content[0].text).toContain("part=true");
    await assess(releaseWork);
    const release = { task: releaseMaterial, routingDescription: releaseWork };
    expect(await s.call(spawn, release)).toMatchObject(blocked);
    const signature = "Review API signatures";
    await assess(signature);
    await assess("Review API exceptions");
    expect(await s.call(spawn, assignment)).toMatchObject(blocked);
    const leaf = { ...assignment, routingDescription: signature };
    launch.mockRejectedValueOnce(new Error("stub allocation stopped"));
    await s.call(spawn, leaf);
    expect(launch).toHaveBeenCalledOnce();
    s.modelRegistry.classify.mockRejectedValueOnce(new Error("unavailable"));
    expect((await assess(signature)).details.decision.kind).toBe("error");
    expect(await s.call(spawn, leaf)).toMatchObject(blocked);
    await assess(signature, AbortSignal.abort());
    expect(await s.call(spawn, release)).toMatchObject(blocked);
  });

  it("does not accept a local plan instead of an uncertain advisor result", async () => {
    const s = await setup("forced");
    s.modelRegistry.classify.mockResolvedValueOnce(
      classifierResult("split", { split: 0.51, none: 0.49 }),
    );
    expect(
      (await s.call(advisor, { routingDescription: whole })).details.decision
        .kind,
    ).toBe("split_uncertain");
    await s.call(advisor, { routingDescription: apiWork, part: true });
    expect(
      await s.call(spawn, { ...assignment, splitPlan: [apiWork, releaseWork] }),
    ).toMatchObject(blocked);
    expect(launch).not.toHaveBeenCalled();
  });

  it("does not reuse an assessment across a new session generation", async () => {
    const s = await setup("forced");
    s.modelRegistry.classify.mockResolvedValueOnce(
      classifierResult("none", { split: 0, none: 1 }),
    );
    expect(
      (await s.call(advisor, { routingDescription: apiWork })).details.decision
        .kind,
    ).toBe("no_match");
    s.scope.generation++;
    expect(await s.call(spawn, assignment)).toMatchObject(blocked);
    expect(launch).not.toHaveBeenCalled();
  });

  it("requires a parent plan without a classifier and accepts a focused task", async () => {
    const s = await setup("plain");
    addOwner(s, apiId, apiWork);
    const params = {
      id: apiId,
      message: apiMaterial,
      routingDescription: apiWork,
    };
    expect(await s.call(follow, params)).toMatchObject(blocked);
    expect(
      await s.call(follow, { ...params, splitPlan: [apiWork, apiWork] }),
    ).toMatchObject(blocked);
    expect(
      (await s.call(follow, { ...params, splitPlan: [apiWork] })).details
        .status,
    ).toBe("sent");
    expect(send).toHaveBeenCalledOnce();
  });

  it.each(["plain", "optional", "forced"] as const)(
    "does not let a quoted reply bypass %s planning on spawn or send",
    async (mode) => {
      const s = await setup(mode);
      addOwner(s, apiId, apiWork);
      const handoff = {
        id: apiId,
        message: apiMaterial,
        routingDescription: apiWork,
      };
      if (mode !== "plain") {
        s.modelRegistry.classify.mockResolvedValue(
          classifierResult("candidate_0", {
            candidate_0: 1,
            split: 0,
            none: 0,
          }),
        );
        await s.call(advisor, { routingDescription: apiWork });
      }
      s.branch.push({
        type: "message",
        id: "reply",
        message: { role: "user", content: [{ type: "text", text: "yes" }] },
      });
      const sent = await s.call(follow, { ...handoff, explicitTarget: "yes" });
      const started = await s.call(spawn, {
        ...assignment,
        explicitTarget: "yes",
      });
      expect.soft(sent).toMatchObject(blocked);
      expect.soft(started).toMatchObject(blocked);
      expect(s.tool(follow).parameters.properties).not.toHaveProperty(
        "explicitTarget",
      );
      expect(send).not.toHaveBeenCalled();
      expect(launch).not.toHaveBeenCalled();
      if (mode !== "plain")
        await s.call(advisor, { routingDescription: apiWork });
      const local = mode === "plain" ? { splitPlan: [apiWork] } : {};
      expect(
        (await s.call(follow, { ...handoff, ...local })).details.status,
      ).toBe("sent");
    },
  );

  it.each([true, false])(
    "narrows candidates before classification without disclosing the selection (split=%s)",
    async (split) => {
      const s = await setup("forced", split);
      addOwner(s, apiId, apiWork);
      addOwner(s, releaseId, releaseWork);
      s.modelRegistry.classify.mockResolvedValueOnce(
        classifierResult("candidate_0", {
          candidate_0: 1,
          none: 0,
          ...(split ? { split: 0 } : {}),
        }),
      );
      const result = await s.call(advisor, {
        routingDescription: releaseWork,
        ownerConstraint: releaseId,
      });
      expect(result.details.decision).toMatchObject({
        kind: "match",
        childId: releaseId,
      });
      expect(expectSafePayload(s, 0, releaseWork)).not.toContain(apiWork);
      if (!split) return;
      const message = {
        message: releaseMaterial,
        routingDescription: releaseWork,
      };
      expect(await s.call(follow, { ...message, id: apiId })).toMatchObject(
        blocked,
      );
      expect(
        await s.call(spawn, {
          task: releaseMaterial,
          routingDescription: releaseWork,
        }),
      ).toMatchObject(blocked);
      expect(
        (await s.call(follow, { ...message, id: releaseId })).details.status,
      ).toBe("sent");
      s.scope.interactiveStates.get(releaseId)!.parentSessionId = "elsewhere";
      expect(await s.call(follow, { ...message, id: releaseId })).toMatchObject(
        blocked,
      );
      expect(send).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])(
    "keeps the recipient across omitted, invalid and conflicting retries (part=%s)",
    async (part) => {
      const s = await setup("forced");
      addOwner(s, apiId, apiWork);
      addOwner(s, releaseId, releaseWork);
      const candidate = classifierResult("candidate_0", {
        candidate_0: 1,
        none: 0,
        ...(part ? {} : { split: 0 }),
      });
      if (part) {
        s.modelRegistry.classify.mockResolvedValueOnce(
          classifierResult("split", {
            candidate_0: 0,
            candidate_1: 0,
            split: 1,
            none: 0,
          }),
        );
        await s.call(advisor, { routingDescription: whole });
        await s.call(advisor, {
          routingDescription: releaseWork,
          part,
          ownerConstraint: "new",
        });
      } else {
        s.modelRegistry.classify.mockResolvedValueOnce(
          classifierResult("split", {
            candidate_0: 0,
            split: 0.51,
            none: 0.49,
          }),
        );
      }
      s.modelRegistry.classify.mockResolvedValue(candidate);
      const first = await s.call(advisor, {
        routingDescription: apiWork,
        part,
        ownerConstraint: apiId,
      });
      expect(first.details.decision.kind).toBe(
        part ? "match" : "split_uncertain",
      );
      const routingDescription = part
        ? apiWork
        : "Review API compatibility read-only; report breaking changes";
      const retry = { routingDescription, part };
      const handoff = { routingDescription, message: apiMaterial, id: apiId };
      for (const replacement of [
        undefined,
        { task: apiMaterial },
        { ownerConstraint: releaseId },
      ]) {
        if (replacement) {
          const rejected = await s.call(advisor, { ...retry, ...replacement });
          expect(rejected.details.decision.reason).toBe("invalid_input");
          expect(await s.call(follow, handoff)).toMatchObject(blocked);
        }
        const advice = await s.call(advisor, retry);
        expect(advice.details.decision).toMatchObject({
          kind: "match",
          childId: apiId,
        });
        expect(
          await s.call(follow, { ...handoff, id: releaseId }),
        ).toMatchObject(blocked);
      }
      expect((await s.call(follow, handoff)).details.status).toBe("sent");
      s.branch.push({
        type: "message",
        id: "new-request",
        message: { role: "user", content: "Use a fresh reviewer" },
      });
      s.modelRegistry.classify.mockResolvedValueOnce(
        classifierResult("none", { split: 0, none: 1 }),
      );
      const next = await s.call(advisor, {
        routingDescription: apiWork,
        ownerConstraint: "new",
      });
      expect(next.details.decision.kind).toBe("no_match");
    },
  );

  it("keeps fresh work out of owner selection through split and dispatch", async () => {
    const s = await setup("forced");
    addOwner(s, apiId, apiWork);
    s.modelRegistry.classify.mockResolvedValueOnce(split());
    const advice = await s.call(advisor, {
      routingDescription: whole + " " + apiId,
      ownerConstraint: "new",
    });
    expect(advice.details.decision.kind).toBe("split_needed");
    expect(choices(s.modelRegistry)).toEqual(["split", "none"]);
    expectSafePayload(s, 0, whole + " [sibling]");
    for (const routingDescription of [apiWork, releaseWork]) {
      const part = await s.call(advisor, { routingDescription, part: true });
      expect(part.details.decision.kind).toBe("no_match");
    }
    expect(s.modelRegistry.classify).toHaveBeenCalledOnce();
    expect(
      await s.call(follow, {
        id: apiId,
        message: apiMaterial,
        routingDescription: apiWork,
      }),
    ).toMatchObject(blocked);
    launch.mockRejectedValueOnce(new Error("stub allocation stopped"));
    await s.call(spawn, assignment);
    expect(launch).toHaveBeenCalledOnce();
    const conflict = await s.call(advisor, {
      part: true,
      routingDescription: apiWork,
      ownerConstraint: apiId,
    });
    expect(conflict.details.decision.reason).toBe("invalid_input");
    expect(await s.call(spawn, assignment)).toMatchObject(blocked);
    expect(send).not.toHaveBeenCalled();
  });

  it("retains a part's recipient constraint on abstention without permitting a substitute", async () => {
    const s = await setup("forced");
    addOwner(s, apiId, apiWork);
    addOwner(s, releaseId, releaseWork);
    s.modelRegistry.classify
      .mockResolvedValueOnce(
        classifierResult("split", {
          split: 1,
          candidate_0: 0,
          candidate_1: 0,
          none: 0,
        }),
      )
      .mockResolvedValueOnce(
        classifierResult("none", { candidate_0: 0.49, none: 0.51 }),
      );
    await s.call(advisor, { routingDescription: whole });
    await s.call(advisor, {
      routingDescription: releaseWork,
      ownerConstraint: "new",
      part: true,
    });
    const result = await s.call(advisor, {
      routingDescription: apiWork,
      ownerConstraint: apiId,
      part: true,
    });
    expect(result.details.decision.kind).toBe("no_match");
    expect(await s.call(spawn, assignment)).toMatchObject(blocked);
    const handoff = { message: apiMaterial, routingDescription: apiWork };
    expect(await s.call(follow, { ...handoff, id: releaseId })).toMatchObject(
      blocked,
    );
    expect(
      (await s.call(follow, { ...handoff, id: apiId })).details.status,
    ).toBe("sent");
    expect(launch).not.toHaveBeenCalled();
  });

  it.each(["missing", "stale", "foreign"])(
    "blocks a %s required owner rather than choosing a substitute",
    async (kind) => {
      const s = await setup("forced");
      addOwner(s, releaseId, releaseWork);
      if (kind !== "missing") {
        addOwner(s, apiId, apiWork);
        if (kind === "foreign")
          s.scope.interactiveStates.get(apiId)!.parentSessionId = "unrelated";
        else s.scope.interactiveStates.delete(apiId);
      }
      const result = await s.call(advisor, {
        routingDescription: apiWork,
        ownerConstraint: apiId,
      });
      expect(result.details.decision.kind).toBe("error");
      expect(result.details.decision.reason).not.toBe("invalid_input");
      expect(s.modelRegistry.classify).not.toHaveBeenCalled();
      expect(await s.call(spawn, assignment)).toMatchObject(blocked);
      expect(
        await s.call(follow, {
          id: releaseId,
          message: apiMaterial,
          routingDescription: apiWork,
        }),
      ).toMatchObject(blocked);
      expect(send).not.toHaveBeenCalled();
      expect(launch).not.toHaveBeenCalled();
    },
  );

  it.each(["authority", "runtime", "steering", "liveness", "cancellation"])(
    "rechecks the assessed recipient on %s change before send",
    async (change) => {
      const s = await setup("forced");
      addOwner(s, apiId, apiWork);
      s.modelRegistry.classify.mockResolvedValueOnce(
        classifierResult("candidate_0", { candidate_0: 1, none: 0, split: 0 }),
      );
      await s.call(advisor, {
        routingDescription: apiWork,
        ownerConstraint: apiId,
      });
      const controller = new AbortController();
      if (change === "authority") {
        s.branch.push({
          type: "custom",
          customType: ORCHESTRATOR_ROUTING_AUTHORITY_ENTRY_TYPE,
          data: createOrchestratorRoutingAuthorityEntry(root, {
            childId: apiId,
            description: releaseWork,
            updatedAt: "2026-08-20T14:50:08.446Z",
            provenance: "user",
          }),
        });
      } else if (change === "runtime") {
        s.scope.interactiveStates.get(apiId)!.paneId = "%replacement";
      } else {
        __setTmuxMultiplexer({
          getPaneLivenessAsync: async () => {
            if (change === "steering")
              s.branch.push({
                type: "message",
                id: "next",
                message: { role: "user", content: "Stop" },
              });
            if (change === "cancellation") controller.abort();
            return change === "liveness" ? "unknown" : "alive";
          },
        } as never);
      }
      expect(
        await s.call(
          follow,
          { id: apiId, message: apiMaterial, routingDescription: apiWork },
          controller.signal,
        ),
      ).toMatchObject(blocked);
      expect(send).not.toHaveBeenCalled();
    },
  );
});

describe("registered split advisor with a stub classifier", () => {
  it.each(["optional", "forced"] as const)(
    "assesses a complete empty registry in %s mode",
    async (mode) => {
      const scenario = await setup(mode, true, true);
      const { modelRegistry, call } = scenario;
      modelRegistry.classify
        .mockResolvedValueOnce(
          classifierResult("split", { split: 0.95, none: 0.05 }),
        )
        .mockResolvedValueOnce(
          classifierResult("none", { split: 0.05, none: 0.95 }),
        );
      expect(
        (await call(advisor, { routingDescription: whole })).details.decision
          .kind,
      ).toBe("split_needed");
      expect(choices(modelRegistry)).toEqual(["split", "none"]);
      expectSafePayload(scenario, 0, whole);
      expect(
        (await call(advisor, { routingDescription: apiWork, part: true }))
          .details,
      ).toMatchObject({
        readyForOneOwner: true,
        decision: { kind: "no_match", reason: "new_child_recommended" },
      });
      expect(modelRegistry.classify).toHaveBeenCalledTimes(2);
      modelRegistry.classify.mockResolvedValueOnce(
        classifierResult("none", { split: 0.05, none: 0.95 }),
      );
      expect(
        (await call(advisor, { routingDescription: whole })).details.decision,
      ).toMatchObject({
        kind: "no_match",
        reason: "new_child_recommended",
      });
      expect(choices(modelRegistry, 1)).toEqual(["split", "none"]);
      expect(send).not.toHaveBeenCalled();
      expect(launch).not.toHaveBeenCalled();
    },
  );

  it.each(["optional", "forced"] as const)(
    "keeps single-level split behavior in %s mode",
    async (mode) => {
      const s = await setup(mode);
      expect(s.prompt).toContain("Never split a part again");
      const part = { routingDescription: apiWork, part: true };
      expect((await s.call(advisor, part)).details).toEqual({
        status: "advice",
        decision: { kind: "no_match", reason: "new_child_recommended" },
      });
      expect(s.modelRegistry.classify).not.toHaveBeenCalled();
      addOwner(s, apiId, "Own API compatibility");
      s.modelRegistry.classify.mockResolvedValue(
        classifierResult("candidate_0", { candidate_0: 0.99, none: 0.01 }),
      );
      expect((await s.call(advisor, part)).details.decision.kind).toBe("match");
      expect(choices(s.modelRegistry)).toEqual(["candidate_0", "none"]);
      s.modelRegistry.classify.mockResolvedValue(
        classifierResult("candidate_0", {
          candidate_0: 0.99,
          split: 0,
          none: 0.01,
        }),
      );
      for (let i = 0; i < 33; i++) {
        const result = await s.call(advisor, { routingDescription: whole });
        expect(result.details.decision.kind).toBe("match");
        expect(result.details).not.toHaveProperty("readyForOneOwner");
      }
      expect(s.modelRegistry.classify).toHaveBeenCalledTimes(34);
    },
  );

  it("does not ask to split when only the owner is uncertain", async () => {
    const s = await setup("forced", true, true);
    addOwner(s, apiId, "Review API contracts");
    addOwner(s, releaseId, "Review compatibility of this API");
    s.modelRegistry.classify.mockResolvedValueOnce(
      classifierResult("candidate_0", {
        candidate_0: 0.5,
        candidate_1: 0.49,
        split: 0.005,
        none: 0.005,
      }),
    );
    const result = await s.call(advisor, {
      routingDescription: apiWork,
      part: true,
    });
    expect(result.details.decision.kind).toBe("no_match");
    expect(result.details).not.toHaveProperty("readyForOneOwner");
    expect(result.content[0].text).not.toContain("whether to split");
    expect(send).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it("abstains on weak split evidence with one eligible child", async () => {
    const scenario = await setup("forced");
    addOwner(scenario, apiId, "Own API compatibility review");
    scenario.modelRegistry.classify.mockResolvedValueOnce(
      classifierResult(
        "split",
        { candidate_0: 0.02, split: 0.95, none: 0.03 },
        0.4,
      ),
    );
    const result = await scenario.call(advisor, { routingDescription: whole });
    expect(result.details.decision).toMatchObject({
      kind: "split_uncertain",
      reason: "low_confidence",
    });
    expect(choices(scenario.modelRegistry)).toEqual([
      "candidate_0",
      "split",
      "none",
    ]);
    expectSafePayload(scenario, 0, whole);
    expect(send).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it.each(["optional", "forced"] as const)(
    "advises on parts and separately sends two authorized handoffs in %s mode",
    async (mode) => {
      const scenario = await setup(mode, true, true);
      const { modelRegistry, call } = scenario;
      addOwner(scenario, apiId, "Own API compatibility review");
      addOwner(scenario, releaseId, "Own release packaging verification");
      modelRegistry.classify.mockImplementation(async (_model, context) => {
        const offered = Object.keys(context.questions.route.criteria);
        const choice =
          context.state.task === whole
            ? "split"
            : context.state.task === apiWork
              ? "candidate_0"
              : "candidate_1";
        return classifierResult(
          choice,
          Object.fromEntries(
            offered.map((option) => [option, option === choice ? 1 : 0]),
          ),
        );
      });
      expect(
        (await call(advisor, { routingDescription: whole })).details.decision
          .kind,
      ).toBe("split_needed");
      expect(choices(modelRegistry)).toEqual([
        "candidate_0",
        "candidate_1",
        "split",
        "none",
      ]);
      expectSafePayload(scenario, 0, whole);

      const parts = [
        [1, apiWork, apiId, apiMaterial, releaseWork, releaseMaterial],
        [2, releaseWork, releaseId, releaseMaterial, apiWork, apiMaterial],
      ] as const;
      for (const [index, description, owner, , other] of parts) {
        const {
          details: { decision },
        } = await call(advisor, {
          routingDescription: description,
          part: true,
        });
        expect(decision).toMatchObject({ kind: "match", childId: owner });
        expect(choices(modelRegistry, index)).toEqual([
          "candidate_0",
          "candidate_1",
          "split",
          "none",
        ]);
        expect(expectSafePayload(scenario, index, description)).not.toContain(
          other,
        );
      }
      expect(send).not.toHaveBeenCalled();
      for (const [
        index,
        description,
        owner,
        material,
        other,
        otherMaterial,
      ] of parts) {
        const handoff = await call("send_interactive_subagent_message", {
          id: owner,
          routingDescription: description,
          message: `${description}\n${material}`,
        });
        expect(handoff.details.status).toBe("sent");
        const [state, message] = send.mock.calls[index - 1];
        expect(state.id).toBe(owner);
        expect(message).toContain(material);
        expect(message).not.toContain(otherMaterial);
        expect(message).not.toContain(other);
      }
      expect(modelRegistry.classify).toHaveBeenCalledTimes(3);
      expect(send).toHaveBeenCalledTimes(2);
      expect(launch).not.toHaveBeenCalled();
    },
  );

  it("stops recursive assessments at the request budget", async () => {
    const s = await setup("forced", true, true);
    s.modelRegistry.classify
      .mockResolvedValueOnce(
        classifierResult("split", { split: 0.95, none: 0.05 }),
      )
      .mockResolvedValue(
        classifierResult("split", { split: 0.51, none: 0.49 }),
      );
    for (let i = 0; i < 32; i++)
      expect(
        (
          await s.call(advisor, {
            routingDescription: `Review area ${i}`,
            part: i > 0,
          })
        ).details.decision.kind,
      ).toBe(i === 0 ? "split_needed" : "split_uncertain");
    expect(
      (await s.call(advisor, { routingDescription: apiWork, part: true }))
        .details.decision,
    ).toEqual({ kind: "error", reason: "planning_limit" });
    expect(s.modelRegistry.classify).toHaveBeenCalledTimes(32);
    expect(
      await s.call("subagent_interactive", {
        task: apiMaterial,
        routingDescription: apiWork,
      }),
    ).toMatchObject({ details: { status: "split_plan_required" } });
    expect(launch).not.toHaveBeenCalled();
    // A named-child scope check is not a split-planning assessment.
    addOwner(s, apiId, "Review the API, read-only");
    s.modelRegistry.classify.mockResolvedValueOnce(
      classifierResult("candidate_0", { candidate_0: 0.99, none: 0.01 }),
    );
    const explicit = await s.call(advisor, {
      scopeCheckChildId: apiId,
      routingDescription: apiWork,
    });
    expect(explicit.details).toMatchObject({
      status: "scope_advice",
      decision: { kind: "fit" },
    });
    expect(choices(s.modelRegistry, 32)).toEqual(["candidate_0", "none"]);
    s.modelRegistry.classify.mockResolvedValue(
      classifierResult("split", { candidate_0: 0.01, split: 0.98, none: 0.01 }),
    );
    s.branch.push({
      type: "message",
      id: "next-request",
      message: { role: "user", content: "New review" },
    });
    expect(
      (await s.call(advisor, { routingDescription: whole })).details.decision
        .kind,
    ).toBe("split_needed");
    expect(s.modelRegistry.classify).toHaveBeenCalledTimes(34);
  });

  it("recursively assesses a part before recommending a leaf handoff", async () => {
    const scenario = await setup("forced", true, true);
    addOwner(scenario, apiId, "Own API compatibility review");
    scenario.modelRegistry.classify.mockResolvedValueOnce(
      classifierResult("split", { candidate_0: 0.02, split: 0.95, none: 0.03 }),
    );
    scenario.modelRegistry.classify.mockResolvedValueOnce(
      classifierResult("split", { candidate_0: 0.02, split: 0.95, none: 0.03 }),
    );
    expect(
      (await scenario.call(advisor, { routingDescription: whole })).details
        .decision.kind,
    ).toBe("split_needed");
    expect(
      (
        await scenario.call(advisor, {
          routingDescription: apiWork,
          part: true,
        })
      ).details.decision,
    ).toMatchObject({ kind: "split_needed" });
    scenario.modelRegistry.classify.mockResolvedValueOnce(
      classifierResult("candidate_0", {
        candidate_0: 0.98,
        split: 0.01,
        none: 0.01,
      }),
    );
    expect(
      (
        await scenario.call(advisor, {
          part: true,
          routingDescription: "Inspect one API signature",
        })
      ).details,
    ).toMatchObject({
      readyForOneOwner: true,
      decision: { kind: "match", childId: apiId },
    });
    expect(send).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it.each(["optional", "forced"] as const)(
    "makes no classifier call for missing, blank or raw-only inputs at either split stage in %s mode",
    async (mode) => {
      const scenario = await setup(mode);
      for (const withOwner of [false, true]) {
        if (withOwner)
          addOwner(scenario, apiId, "Own API compatibility review");
        for (const part of [{}, { part: true }]) {
          for (const unsafe of [
            {},
            { routingDescription: "  " },
            { task: apiMaterial },
            { routingDescription: apiWork, task: apiMaterial },
          ]) {
            expect(
              (await scenario.call(advisor, { ...part, ...unsafe })).details
                .decision,
            ).toEqual({ kind: "error", reason: "invalid_input" });
          }
        }
      }
      expect(scenario.modelRegistry.classify).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(launch).not.toHaveBeenCalled();
    },
  );

  it("retains legacy task only for optional non-split calls, and rejects dual input", async () => {
    const scenario = await setup("optional", false);
    addOwner(scenario, apiId, "Own API compatibility review");
    const { call, modelRegistry } = scenario;
    expect(
      (await call(advisor, { task: apiWork, routingDescription: releaseWork }))
        .details.decision,
    ).toMatchObject({ reason: "invalid_input" });
    expect(modelRegistry.classify).not.toHaveBeenCalled();
    expect(
      (await call(advisor, { task: apiWork })).details.decision,
    ).toMatchObject({ kind: "match", childId: apiId });
    expectSafePayload(scenario, 0, apiWork);
    expect(
      (await call(advisor, { routingDescription: apiWork })).details.decision,
    ).toMatchObject({ kind: "match", childId: apiId });
  });

  it("rejects raw-only input in forced non-split mode", async () => {
    const scenario = await setup("forced", false);
    addOwner(scenario, apiId, "Own API compatibility review");
    expect(
      (await scenario.call(advisor, { task: apiMaterial })).details.decision,
    ).toEqual({ kind: "error", reason: "invalid_input" });
    expect(scenario.modelRegistry.classify).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "reserves a llama.cpp part label only with recursive split (%s)",
    async (recursive) => {
      const scenario = await setup("forced", true, recursive);
      scenario.modelRegistry.model.api = "llama-cpp-classify";
      const { modelRegistry, call } = scenario;
      modelRegistry.classify.mockImplementation(async (_model, context) => {
        const offered = Object.keys(context.questions.route.criteria);
        return classifierResult(
          "none",
          Object.fromEntries(
            offered.map((option) => [option, option === "none" ? 1 : 0]),
          ),
        );
      });
      for (let index = 0; index < 60; index++) {
        addOwner(
          scenario,
          (index + 1).toString(16).padStart(16, "0"),
          `Own area ${index}`,
        );
      }
      expect(
        (await call(advisor, { routingDescription: whole })).details.decision,
      ).toMatchObject({ reason: "new_child_recommended" });
      expect(choices(modelRegistry)).toHaveLength(62);
      expect(choices(modelRegistry).slice(-2)).toEqual(["split", "none"]);
      addOwner(scenario, releaseId, "Own release packaging verification");
      expect(
        (await call(advisor, { routingDescription: whole })).details.decision,
      ).toMatchObject({ reason: "payload_too_large" });
      expect(modelRegistry.classify).toHaveBeenCalledOnce();
      expect(
        (await call(advisor, { routingDescription: apiWork, part: true }))
          .details.decision,
      ).toMatchObject({
        reason: recursive ? "payload_too_large" : "new_child_recommended",
      });
      expect(modelRegistry.classify).toHaveBeenCalledTimes(recursive ? 1 : 2);
    },
  );
});
it.each(["optional", "forced"] as const)(
  "leaves an uncertain ordinary split to the parent with no children in %s mode",
  async (mode) => {
    const s = await setup(mode);
    s.modelRegistry.classify.mockResolvedValueOnce(
      classifierResult("split", { split: 0.51, none: 0.49 }),
    );
    const result = await s.call(advisor, { routingDescription: whole });
    expect(result.details.decision.kind).toBe("split_uncertain");
    expect(result.content[0].text).toContain("Decide in the parent");
    expect(s.prompt).toContain("On `split_uncertain`, decide in the parent");
    expect(s.prompt).not.toMatch(
      /ask the user whether to split|explicitTarget/,
    );
    expect(s.prompt).toContain("ownerConstraint");
    expect(send).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  },
);

describe("explicit handoff scope check", () => {
  it.each([
    ["candidate_0", 0.96, "fit"],
    ["none", 0.96, "mismatch"],
    ["none", 0.51, "uncertain"],
  ] as const)(
    "maps %s at %s to %s without dispatch",
    async (choice, p, kind) => {
      const s = await setup("optional");
      addOwner(s, apiId, "Review the API, read-only");
      addOwner(s, releaseId, "Publish release packages");
      s.modelRegistry.classify.mockResolvedValueOnce(
        classifierResult(choice, {
          candidate_0: choice === "candidate_0" ? p : 1 - p,
          none: choice === "none" ? p : 1 - p,
        }),
      );
      const result = await s.call(advisor, {
        scopeCheckChildId: apiId,
        routingDescription: apiWork,
      });
      expect(result.details).toMatchObject({
        status: "scope_advice",
        decision: { kind },
      });
      expect(choices(s.modelRegistry)).toEqual(["candidate_0", "none"]);
      const serialized = expectSafePayload(s, 0, apiWork);
      expect(serialized).not.toContain("Publish release packages");
      expect(send).not.toHaveBeenCalled();
      expect(launch).not.toHaveBeenCalled();
    },
  );

  it("redacts eligible sibling IDs from scope-check classifier text", async () => {
    const s = await setup("optional", false);
    addOwner(s, apiId, `Review ${releaseId} API work`);
    addOwner(s, releaseId, "Publish packages");
    addOwner(s, "abcdef12", "Short sibling");
    addOwner(s, "abcdef1234567890", "Long sibling");
    s.modelRegistry.classify.mockResolvedValueOnce(
      classifierResult("candidate_0", { candidate_0: 0.96, none: 0.04 }),
    );

    const result = await s.call(advisor, {
      scopeCheckChildId: apiId,
      routingDescription: `Review ${releaseId}; task abcdef1234567890; criteria ${releaseId}`,
    });

    expect(result.details).toMatchObject({ decision: { kind: "fit" } });
    const payload = JSON.stringify(s.modelRegistry.classify.mock.calls[0][1]);
    expect(payload).not.toContain(releaseId);
    expect(payload).not.toContain("abcdef12");
    expect(payload).not.toContain(apiId);
    expect(choices(s.modelRegistry)).toEqual(["candidate_0", "none"]);
  });

  it("does not fail selected-child scope advice for unrelated incomplete siblings", async () => {
    const s = await setup("optional", false);
    addOwner(s, apiId, "Review API");
    addOwner(s, releaseId, "Publish packages");
    s.scope.interactiveStates.delete(releaseId);
    s.modelRegistry.classify.mockResolvedValueOnce(
      classifierResult("none", { candidate_0: 0.01, none: 0.99 }),
    );

    const result = await s.call(advisor, {
      scopeCheckChildId: apiId,
      routingDescription: apiWork,
    });

    expect(result.details).toMatchObject({ decision: { kind: "mismatch" } });
  });
  it("keeps scope advice when another child is registered during classification", async () => {
    const s = await setup("optional", false);
    addOwner(s, apiId, "Review API");
    s.modelRegistry.classify.mockImplementationOnce(async () => {
      addOwner(s, releaseId, "Publish packages");
      return classifierResult("candidate_0", { candidate_0: 0.99, none: 0.01 });
    });
    const result = await s.call(advisor, {
      scopeCheckChildId: apiId,
      routingDescription: apiWork,
    });
    expect(result.details.decision).toMatchObject({ kind: "fit" });
  });

  it("rechecks the selected target after the sibling's final probe", async () => {
    const s = await setup("optional", false);
    addOwner(s, apiId, "Review API");
    addOwner(s, releaseId, "Other work");
    const siblingProbeStarted = Promise.withResolvers<void>();
    const releaseSiblingProbe = Promise.withResolvers<"alive">();
    let siblingProbeCount = 0;
    __setTmuxMultiplexer({
      getPaneLivenessAsync: async (paneId: string) => {
        if (paneId === `%${releaseId}` && ++siblingProbeCount === 2) {
          siblingProbeStarted.resolve();
          return releaseSiblingProbe.promise;
        }
        return "alive";
      },
    } as never);
    s.modelRegistry.classify.mockResolvedValueOnce(
      classifierResult("candidate_0", {
        candidate_0: 0.96,
        none: 0.04,
      }),
    );
    const pending = s.call(advisor, {
      scopeCheckChildId: apiId,
      routingDescription: apiWork,
    });
    await siblingProbeStarted.promise;
    await new Promise((resolve) => setImmediate(resolve));
    s.scope.interactiveStates.get(apiId)!.status = "cancelled";
    releaseSiblingProbe.resolve("alive");

    expect((await pending).details.decision).toEqual({
      kind: "error",
      reason: "state_changed",
    });
    expect(send).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it("rejects unknown targets, legacy input, and part routing without a classifier call", async () => {
    const s = await setup("optional", false);
    addOwner(s, apiId, "Read-only review");
    for (const params of [
      { scopeCheckChildId: releaseId, routingDescription: apiWork },
      { scopeCheckChildId: apiId, task: apiMaterial },
      { scopeCheckChildId: apiId, routingDescription: apiWork, part: true },
    ])
      expect((await s.call(advisor, params)).details.decision.kind).toBe(
        "error",
      );
    expect(s.modelRegistry.classify).not.toHaveBeenCalled();
  });
});
