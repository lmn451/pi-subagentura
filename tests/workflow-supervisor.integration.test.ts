/**
 * End-to-end coverage for workflow-owned children as seen by the parent session's
 * live surfaces: the supervisor overlay, the activity widget, the running-agents
 * footer, the job registries, and `session_shutdown`.
 *
 * Only the two process boundaries are stubbed — `launchInteractiveSubagent` (which
 * would spawn a real tmux pane) and `startSubagentJob` (which would open a real
 * model session). Everything in between is the real code path: `registerWorkflowTool`
 * → `startWorkflowJob` → `runWorkflow` in a real Worker → `runAgent` →
 * `awaitInteractiveResult`, plus the real poller, the real session context stack
 * and the real `session_shutdown` handler.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { annotateSpawnFailure, type SubagentResult } from "../src/helpers";

const { mockAwaitInteractiveResult, mockLaunch, mockStartSubagentJob } =
  vi.hoisted(() => ({
    mockAwaitInteractiveResult: vi.fn(),
    mockLaunch: vi.fn(),
    mockStartSubagentJob: vi.fn(),
  }));

const { mockBackend } = vi.hoisted(() => ({
  mockBackend: (name: string) => ({
    name,
    isAvailable: vi.fn(() => false),
    createPane: vi.fn(() => {
      throw new Error(`Unexpected pane creation via ${name}`);
    }),
    killPane: vi.fn(),
    getPaneLiveness: vi.fn(() => "alive"),
    getPaneLivenessAsync: vi.fn(async () => "alive"),
  }),
}));

vi.mock("../src/multiplexer-tmux", () => ({
  TmuxMultiplexer: vi.fn(function () {
    return mockBackend("tmux");
  }),
}));
vi.mock("../src/multiplexer-zellij", () => ({
  ZellijMultiplexer: vi.fn(function () {
    return mockBackend("zellij");
  }),
}));
vi.mock("../src/multiplexer-herdr", () => ({
  HerdrMultiplexer: vi.fn(function () {
    return mockBackend("herdr");
  }),
}));
vi.mock("../src/multiplexer-rex", () => ({
  RexMultiplexer: vi.fn(function () {
    return mockBackend("rex");
  }),
}));

// This synthetic suite exercises detached launch and fallback, not host probes.
vi.mock("../src/multiplexer-current-context", () => ({
  resolveCurrentMuxContext: vi.fn(() => ({ kind: "absent" })),
  resolveCurrentMuxContextAsync: vi.fn(async () => ({ kind: "absent" })),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const blocked = () => {
    throw new Error("Unexpected process launch in workflow supervisor fixture");
  };
  return {
    ...actual,
    exec: vi.fn(blocked),
    execSync: vi.fn(blocked),
    execFile: vi.fn(blocked),
    execFileSync: vi.fn(blocked),
    spawn: vi.fn(blocked),
    spawnSync: vi.fn(blocked),
    fork: vi.fn(blocked),
  };
});

vi.mock("node:net", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:net")>();
  const blocked = () => {
    throw new Error(
      "Unexpected socket connection in workflow supervisor fixture",
    );
  };
  class Socket extends actual.Socket {
    connect = vi.fn(blocked);
  }
  return {
    ...actual,
    Socket,
    connect: vi.fn(blocked),
    createConnection: vi.fn(blocked),
  };
});

vi.mock("../src/interactive-tmux", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/interactive-tmux")>();
  return { ...actual, launchInteractiveSubagent: mockLaunch };
});

vi.mock("../src/workflow-worker", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/workflow-worker")>();
  return { ...actual, awaitInteractiveResult: mockAwaitInteractiveResult };
});

vi.mock("../src/helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/helpers")>();
  return { ...actual, startSubagentJob: mockStartSubagentJob };
});

import { pollArtifactChanges } from "../src/artifact-poller";
import {
  buildAsyncSupervisorItems,
  directSupervisorItems,
} from "../src/interactive-supervisor-registration";
import type { AsyncSupervisorItem } from "../src/interactive-supervisor-ui";
import { type InteractiveSubagentState } from "../src/interactive-tmux";
import type * as InteractiveTmux from "../src/interactive-tmux";
import { __resetMuxInstances, __setTmuxMultiplexer } from "../src/multiplexer";
import {
  advanceSessionScopeGeneration,
  clearSessionScopes,
  sessionOwner,
  removeSessionScope,
  type SessionScope,
} from "../src/session-scope";
import {
  MAX_WORKFLOW_JOBS,
  workflowJobRegistry,
  type WorkflowJobState,
} from "../src/workflow-jobs";
import { mkdirSync, writeFileSync } from "node:fs";
import { registerWorkflowTool } from "../src/workflow-tool";
import {
  registerNamedAgents,
  RUNTIME_AGENT_REGISTER_EVENT,
} from "../src/named-agents";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { createTelemetrySession } from "../src/telemetry";
import {
  clearCompletionCoordinator,
  registerCompletionCoordinator,
  registerCompletionMember,
  sealCompletionGroups,
} from "../src/completion-coordinator";
import { createTestSessionScope } from "./session-scope-fixture";

const ACTIVITY_WIDGET_KEY = "subagentura-activity";
const RUNNING_FOOTER_KEY = "subagentura-running";

const tempDirs: string[] = [];
let releaseAgent!: (result: SubagentResult) => void;
let killPane: ReturnType<typeof vi.fn>;

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "workflow-supervisor-"));
  tempDirs.push(dir);
  return dir;
}

function subagentResult(output: string): SubagentResult {
  return {
    isError: false,
    output,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
      turns: 1,
    },
    model: "test/model",
  };
}

function fakeUi() {
  return {
    notify: vi.fn(),
    setStatus: vi.fn(),
    setWidget: vi.fn(),
  };
}

/** Register a live session context the way `registerSessionHandlers` does. */
function liveSessionContext(options: {
  id: number;
  sessionId: string;
  ui?: ReturnType<typeof fakeUi>;
}): { context: SessionScope; ui: ReturnType<typeof fakeUi> } {
  const ui = options.ui ?? fakeUi();
  const context = createTestSessionScope({
    id: options.id,
    generation: 1,
    lifecycle: "started",
    pi: { sendMessage: vi.fn() } as never,
    ui: ui as never,
    sessionManager: {
      getSessionId: () => options.sessionId,
      // makePi does not persist entries, so ledger observation is unavailable.
    },
    parentStreaming: false,
    inProcessJobs: new Map(),
    interactiveStates: new Map(),
    telemetry: createTelemetrySession(false),
  });
  return { context, ui };
}

function ownerOf(context: SessionScope) {
  return sessionOwner(context);
}

/** [id, depth] pairs, the two things the grouped supervisor list is about. */
function rowShape(items: AsyncSupervisorItem[]): [string, number][] {
  return items.map((item) => [
    item.kind === "in-process" || item.kind === "workflow"
      ? item.job.id
      : item.state.id,
    item.depth,
  ]);
}

function lastWidgetRows(
  ui: ReturnType<typeof fakeUi>,
): string[] | undefined | "never-painted" {
  const calls = ui.setWidget.mock.calls.filter(
    ([key]) => key === ACTIVITY_WIDGET_KEY,
  );
  if (calls.length === 0) return "never-painted";
  const content = calls.at(-1)?.[1];
  if (typeof content !== "function") return content as string[] | undefined;
  return content({ terminal: { rows: 24 }, requestRender: vi.fn() }, {}).render(
    80,
  );
}

function lastFooter(
  ui: ReturnType<typeof fakeUi>,
): string | undefined | "never-painted" {
  const calls = ui.setStatus.mock.calls.filter(
    ([key]) => key === RUNNING_FOOTER_KEY,
  );
  if (calls.length === 0) return "never-painted";
  return calls.at(-1)?.[1] as string | undefined;
}

function plainInteractiveState(
  id: string,
  parentSessionId: string,
): InteractiveSubagentState {
  return {
    id,
    name: id,
    task: "unrelated work",
    paneId: `%${id}`,
    mux: "tmux",
    sessionFile: `/tmp/${id}.jsonl`,
    cwd: "/tmp",
    parentSessionId,
    startedAt: Date.now(),
    status: "running",
    attachCommand: "attach",
    selectPaneCommand: "focus",
    launchScriptFile: `/tmp/${id}.sh`,
    artifactDir: tempDir(),
  };
}

function workflowTool(pi: { registerTool: ReturnType<typeof vi.fn> }): any {
  const tools: any[] = [];
  (pi.registerTool as any).mockImplementation((tool: any) => tools.push(tool));
  return () => tools.find((tool) => tool.name === "workflow");
}

function makePi() {
  const pi = {
    registerTool: vi.fn(),
    registerCommand: vi.fn(),
    sendMessage: vi.fn(),
  };
  const findTool = workflowTool(pi as never);
  return { pi, findTool };
}

const SINGLE_AGENT_SCRIPT = (name: string) =>
  `export const meta = { name: "${name}", description: "d" };\n` +
  'return await agent("inspect", { label: "reviewer" });';
type TelemetryPayload = {
  event?: string;
  properties?: Record<string, unknown>;
};

function captureTelemetryPayloads(): TelemetryPayload[] {
  const payloads: TelemetryPayload[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input, init) => {
      payloads.push(JSON.parse(String(init?.body)) as TelemetryPayload);
      return new Response(null, { status: 204 });
    }),
  );
  return payloads;
}

beforeEach(() => {
  mockAwaitInteractiveResult.mockReset();
  mockLaunch.mockReset();
  mockStartSubagentJob.mockReset();
  clearSessionScopes();
  workflowJobRegistry.clear();
  killPane = vi.fn();
  __setTmuxMultiplexer({
    getPaneLiveness: vi.fn(() => "alive"),
    getPaneLivenessAsync: vi.fn(async () => "alive"),
    killPane,
  } as never);
  mockAwaitInteractiveResult.mockImplementation(
    () =>
      new Promise<SubagentResult>((resolve) => {
        releaseAgent = resolve;
      }),
  );
  mockStartSubagentJob.mockRejectedValue(
    new Error("unexpected in-process fallback"),
  );
  mockLaunch.mockImplementation((params) => {
    const state = {
      id: "workflow-child",
      name: params.name,
      task: params.task,
      paneId: "%42",
      mux: "tmux",
      sessionFile: "/tmp/workflow-child.jsonl",
      cwd: params.cwd,
      startedAt: Date.now(),
      status: "running",
      attachCommand: "attach",
      selectPaneCommand: "focus",
      launchScriptFile: "/tmp/workflow-child.sh",
      artifactDir: tempDir(),
      supervisorOwner: params.supervisorOwner,
      workflowId: params.workflowId,
      completionOwner: params.completionOwner,
    };
    if (!params.sessionScope) throw new Error("Missing workflow child scope");
    params.sessionScope.interactiveStates.set(state.id, state as never);
    return state;
  });
});

afterEach(() => {
  workflowJobRegistry.clear();
  clearSessionScopes();
  __resetMuxInstances();
  vi.clearAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  vi.unstubAllGlobals();
});

describe("workflow supervisor integration", () => {
  it.each(["process", "in-process"] as const)(
    "resolves named workflow agents on the host for %s",
    async (isolation) => {
      const cwd = tempDir();
      vi.stubEnv("PI_CODING_AGENT_DIR", cwd);
      mkdirSync(join(cwd, "agents"));
      writeFileSync(
        join(cwd, "agents/reviewer.md"),
        "---\nname: reviewer\ndescription: Review\nmodel: test/model\nthinkingLevel: high\ntools: []\n---\nReview carefully.",
      );
      const { context } = liveSessionContext({
        id: 51,
        sessionId: "named-workflow",
      });
      const { pi, findTool } = makePi();
      registerWorkflowTool(pi as never, context);
      const model = { provider: "test", id: "override" };
      const script = `export const meta = { name: "named", description: "d" };
      return await agent("inspect", { agent: "reviewer", isolation: "${isolation}",
        persona: "Check changes.", model: "test/override", thinkingLevel: "low" });`;
      mockStartSubagentJob.mockResolvedValueOnce({
        jobId: "named-child",
        jobPromise: Promise.resolve(subagentResult("done")),
        liveStatus: { turn: 0, output: "", usage: {} },
        session: { abort: vi.fn() },
        modelLabel: "test/override",
        thinkingLevel: "low",
        start: vi.fn(() => true),
      });
      try {
        const execution = findTool().execute(
          "call-named",
          { script, async: false },
          undefined,
          vi.fn(),
          { cwd, modelRegistry: { getAll: () => [model] } },
        );
        if (isolation === "process") {
          await vi.waitFor(() => expect(mockLaunch).toHaveBeenCalledOnce(), {
            timeout: 10_000,
          });
          expect(mockLaunch).toHaveBeenCalledWith(
            expect.objectContaining({
              model: "test/override",
              modelProvider: "test",
              tools: [],
              thinkingLevel: "low",
              persona: "Review carefully.\n\nCheck changes.",
            }),
          );
          releaseAgent(subagentResult("done"));
        } else {
          await vi.waitFor(
            () => expect(mockStartSubagentJob).toHaveBeenCalledOnce(),
            { timeout: 10_000 },
          );
          expect(mockStartSubagentJob).toHaveBeenCalledWith(
            expect.objectContaining({
              resolvedModel: model,
              modelOverride: undefined,
              tools: [],
              thinkingLevel: "low",
              systemPrompt: "Review carefully.\n\nCheck changes.",
            }),
          );
        }
        await execution;
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([
    { agent: "missing", message: "Named agent not found", model: undefined },
    { agent: "reviewer", message: "Unknown model", model: "unavailable" },
    { agent: "reviewer", message: "Ambiguous model", model: "shared" },
    { agent: "reviewer", message: "Ambiguous named agent", model: undefined },
  ])(
    "rejects invalid named launch $message without either backend",
    async ({ agent, model, message }) => {
      const cwd = tempDir();
      vi.stubEnv("PI_CODING_AGENT_DIR", cwd);
      mkdirSync(join(cwd, "agents"));
      writeFileSync(
        join(cwd, "agents/reviewer.md"),
        "---\nname: reviewer\ndescription: Review\ntools: []\n---\nReview.",
      );
      const { context } = liveSessionContext({
        id: 52,
        sessionId: "unknown-workflow",
      });
      const { pi, findTool } = makePi();
      if (message === "Ambiguous named agent") {
        const events = createEventBus();
        Object.assign(pi, { events });
        registerNamedAgents(pi as never);
        events.emit(RUNTIME_AGENT_REGISTER_EVENT, {
          version: 1,
          name: "reviewer",
          definition: { description: "Review", systemPrompt: "runtime" },
        });
      }
      registerWorkflowTool(pi as never, context);
      try {
        const response = await findTool().execute(
          "call-unknown",
          {
            script: `export const meta = { name: "unknown", description: "d" };
          return await agent("inspect", ${JSON.stringify({ agent, model })});`,
            async: false,
          },
          undefined,
          vi.fn(),
          {
            cwd,
            modelRegistry: {
              getAll: () => [
                { provider: "a", id: "shared" },
                { provider: "b", id: "shared" },
              ],
            },
          },
        );
        expect(JSON.stringify(response)).toContain(message);
        expect(mockLaunch).not.toHaveBeenCalled();
        expect(mockStartSubagentJob).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("isolates every concrete backend construction and pane creation path", async () => {
    const backends = [
      (await import("../src/multiplexer-tmux")).TmuxMultiplexer,
      (await import("../src/multiplexer-zellij")).ZellijMultiplexer,
      (await import("../src/multiplexer-herdr")).HerdrMultiplexer,
      (await import("../src/multiplexer-rex")).RexMultiplexer,
    ];
    __resetMuxInstances();
    const { getMux } = await import("../src/multiplexer");
    const names = ["tmux", "zellij", "herdr", "rex"] as const;
    for (const [index, Backend] of backends.entries()) {
      // Check isolation before constructing anything, so this regression is safe
      // even before the concrete backend mocks have been installed.
      expect(vi.isMockFunction(Backend)).toBe(true);
      const backend = new Backend();
      expect(vi.isMockFunction(backend.createPane)).toBe(true);
      expect(backend.isAvailable()).toBe(false);
      expect(() => backend.createPane({} as never)).toThrow(
        "Unexpected pane creation",
      );
      const selected = getMux({ preference: names[index] });
      expect(vi.isMockFunction(selected.createPane)).toBe(true);
      expect(() => selected.createPane({} as never)).toThrow(
        "Unexpected pane creation",
      );
    }
    const processes = await import("node:child_process");
    for (const operation of [
      processes.exec,
      processes.execSync,
      processes.execFile,
      processes.execFileSync,
      processes.spawn,
      processes.spawnSync,
      processes.fork,
    ]) {
      expect(vi.isMockFunction(operation)).toBe(true);
      expect(operation).not.toHaveBeenCalled();
    }
    const sockets = await import("node:net");
    expect(vi.isMockFunction(sockets.connect)).toBe(true);
    expect(vi.isMockFunction(sockets.createConnection)).toBe(true);
    const socket = new sockets.Socket();
    expect(vi.isMockFunction(socket.connect)).toBe(true);
    socket.destroy();
  });
  it("reports resolved sync child cancellation with warning presentation", async () => {
    const { context } = liveSessionContext({
      id: 44,
      sessionId: "sync-cancellation-session",
    });
    const { pi, findTool } = makePi();
    registerWorkflowTool(pi as never, context);
    mockAwaitInteractiveResult.mockResolvedValueOnce({
      isError: false,
      output: "",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
        turns: 0,
      },
      cancelled: true,
    });

    const result = await findTool().execute(
      "call-sync-cancelled-child",
      { script: SINGLE_AGENT_SCRIPT("sync-cancelled-child"), async: false },
      undefined,
      vi.fn(),
      { cwd: "/tmp", modelRegistry: {} },
    );

    expect(result.details).toMatchObject({
      status: "done",
      presentationStatus: "completed with cancellations",
      errorCount: 0,
      cancelledCount: 1,
    });
    expect(result.content[0]?.text).toContain("completed with cancellations");
    expect(result.content[0]?.text).toContain("1 cancellation");
  });

  it("keeps mixed child errors and cancellations as an error group notice", async () => {
    const { context } = liveSessionContext({
      id: 45,
      sessionId: "mixed-cancellation-session",
    });
    const owner = ownerOf(context);
    const entries: Array<{ customType: string; data: unknown }> = [];
    const pi = {
      registerTool: vi.fn(),
      registerCommand: vi.fn(),
      on: vi.fn(),
      sendMessage: vi.fn(),
      appendEntry: vi.fn((customType: string, data: unknown) =>
        entries.push({ customType, data }),
      ),
    };
    const findTool = workflowTool(pi);
    context.pi = pi as never;
    registerCompletionCoordinator(pi as never, context);
    registerCompletionMember(
      "workflow",
      "unsettled-peer",
      "group",
      "mixed-cancellation",
      owner,
    );
    registerWorkflowTool(pi as never, context);

    const usage = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
      turns: 0,
    };
    const failed: SubagentResult = {
      isError: true,
      output: "partial failure",
      usage,
      errorMessage: "child failed",
    };
    const cancelled: SubagentResult = {
      isError: false,
      output: "",
      usage,
      cancelled: true,
    };
    mockAwaitInteractiveResult.mockImplementation(
      (state: InteractiveSubagentState) =>
        Promise.resolve(state.task === "cancelled" ? cancelled : failed),
    );

    let workflowId: string | undefined;
    try {
      const started = await findTool().execute(
        "call-mixed-cancellation",
        {
          script:
            'export const meta = { name: "mixed-cancellation", description: "d" };\n' +
            'await agent("failed", { label: "failed" });\n' +
            'await agent("cancelled", { label: "cancelled" });\n' +
            'return "finished";',
          async: true,
          completionPolicy: "group",
          completionGroupId: "mixed-cancellation",
        },
        undefined,
        vi.fn(),
        { cwd: "/tmp", modelRegistry: {} },
      );
      const id = started.details.workflowId;
      if (typeof id !== "string") {
        throw new Error("Workflow tool did not return a workflow ID.");
      }
      workflowId = id;
      const job = workflowJobRegistry.get(id);
      if (!job) throw new Error("Started workflow job was not registered.");
      sealCompletionGroups(owner);
      const run = await job.promise;
      expect(job.status).toBe("done");
      expect(run).toMatchObject({
        errorCount: 1,
        cancelledCount: 1,
      });

      await vi.waitFor(() =>
        expect(
          entries.some(
            (entry) => entry.customType === "subagentura-completion",
          ),
        ).toBe(true),
      );
      const completion = entries.find(
        (entry) => entry.customType === "subagentura-completion",
      )?.data;
      expect(completion).toMatchObject({
        status: "error",
        groupId: "mixed-cancellation",
        references: expect.arrayContaining([
          {
            label: "status",
            value: "completed with errors and cancellations",
          },
          { label: "errors", value: "1" },
          { label: "cancellations", value: "1" },
        ]),
      });
    } finally {
      if (workflowId) workflowJobRegistry.delete(workflowId);
      clearCompletionCoordinator(owner);
    }
  });

  it.each([
    [{ async: true }, "each"],
    [
      {
        async: true,
        completionPolicy: "group",
        completionGroupId: "analytics-group",
      },
      "group",
    ],
  ] as const)(
    "threads the resolved background policy to process children (%s)",
    async (params, expectedPolicy) => {
      const { context } = liveSessionContext({
        id: expectedPolicy === "each" ? 41 : 42,
        sessionId: `session-${expectedPolicy}`,
      });
      const { pi, findTool } = makePi();
      context.pi = pi as never;
      registerCompletionCoordinator(pi as never, context);
      registerWorkflowTool(pi as never, context);

      await findTool().execute(
        `call-${expectedPolicy}`,
        { script: SINGLE_AGENT_SCRIPT(`policy-${expectedPolicy}`), ...params },
        undefined,
        vi.fn(),
        { cwd: "/tmp", modelRegistry: {} },
      );
      await vi.waitFor(() => expect(mockLaunch).toHaveBeenCalledOnce());

      expect(mockLaunch).toHaveBeenCalledWith(
        expect.objectContaining({
          telemetryCompletionPolicy: expectedPolicy,
        }),
      );
      releaseAgent(subagentResult("done"));
    },
  );

  it("rejects an ownerless background process invocation instead of borrowing a peer", async () => {
    const { context } = liveSessionContext({
      id: 43,
      sessionId: "peer-session",
    });
    const sibling = plainInteractiveState("peer-child", "peer-session");
    context.interactiveStates.set(sibling.id, sibling);
    const { pi, findTool } = makePi();
    registerWorkflowTool(pi as never);

    const result = await findTool().execute(
      "call-ownerless",
      { script: SINGLE_AGENT_SCRIPT("ownerless-process"), async: true },
      undefined,
      vi.fn(),
      { cwd: "/tmp", modelRegistry: {} },
    );

    expect(result).toMatchObject({
      isError: true,
      details: { status: "session_unavailable" },
    });
    expect(mockLaunch).not.toHaveBeenCalled();
    expect(mockStartSubagentJob).not.toHaveBeenCalled();
    expect(workflowJobRegistry.size).toBe(0);
    expect(context.interactiveStates.get(sibling.id)).toBe(sibling);
    expect(killPane).not.toHaveBeenCalled();
  });
  it("shows a live process child under its tracked sync workflow", async () => {
    const { context } = liveSessionContext({ id: 7, sessionId: "session-a" });
    const owner = ownerOf(context);
    const { pi, findTool } = makePi();
    registerWorkflowTool(pi as never, context);

    const execution = findTool().execute(
      "call-sync",
      { script: SINGLE_AGENT_SCRIPT("sync-visible"), async: false },
      undefined,
      vi.fn(),
      { cwd: "/tmp", modelRegistry: {} },
    );

    await vi.waitFor(() => expect(mockLaunch).toHaveBeenCalledOnce());
    const workflow = [...workflowJobRegistry.values()].find(
      (job) => job.name === "sync-visible",
    );
    expect(workflow).toBeDefined();
    expect(workflow?.executionMode).toBe("sync");
    expect(mockLaunch).toHaveBeenCalledWith(
      expect.objectContaining({
        background: true,
        completionOwner: "workflow",
        supervisorOwner: owner,
        workflowId: workflow?.id,
        telemetryCompletionPolicy: "inline",
      }),
    );
    // Workflow children are never persisted, so they carry no parentSessionId —
    // the reason ownership must be answered by supervisorOwner everywhere.
    expect(mockLaunch.mock.calls[0]?.[0]?.parentSessionId).toBeUndefined();

    const items = buildAsyncSupervisorItems(
      directSupervisorItems(undefined, owner),
      owner,
    );
    expect(rowShape(items)).toEqual([
      [workflow!.id, 0],
      ["workflow-child", 1],
    ]);

    releaseAgent(subagentResult("reviewed"));
    const result = await execution;

    expect(result.details.status).toBe("done");
    // Aggregating the result does not dispose the process pane. The registry keeps
    // the live state until artifact polling observes completion and transitions it
    // to idle, preserving the pane for inspection.
    expect(context.interactiveStates.has("workflow-child")).toBe(true);
    expect(
      (
        context.interactiveStates.get(
          "workflow-child",
        ) as InteractiveSubagentState & {
          workflowResultConsumed?: boolean;
        }
      ).workflowResultConsumed,
    ).toBe(true);
    expect(killPane).not.toHaveBeenCalled();
    // A sync workflow returned its result inline, so it must not linger where
    // get_workflow_result could re-serve it or the supervisor could show it.
    expect(workflowJobRegistry.has(workflow!.id)).toBe(false);
  });

  it("counts and lists a workflow child on the owning session's footer and widget", async () => {
    // The merge-defect guard. The base branch scoped both surfaces on
    // (ui identity + state.parentSessionId), a key workflow children structurally
    // cannot satisfy: a textually clean merge left them visible in the supervisor
    // but missing from the widget and undercounted in the footer.
    const a = liveSessionContext({ id: 7, sessionId: "session-a" });
    const b = liveSessionContext({ id: 8, sessionId: "session-b" });
    const ownerA = ownerOf(a.context);

    // A sibling session's plain agent must NOT be counted or listed for A.
    const sibling = plainInteractiveState("sibling-agent", "session-b");
    b.context.interactiveStates.set(sibling.id, sibling);

    const { pi, findTool } = makePi();
    registerWorkflowTool(pi as never, a.context);
    const execution = findTool().execute(
      "call-widget",
      { script: SINGLE_AGENT_SCRIPT("widget-visible"), async: false },
      undefined,
      vi.fn(),
      { cwd: "/tmp", modelRegistry: {} },
    );
    await vi.waitFor(() => expect(mockLaunch).toHaveBeenCalledOnce());
    expect(a.context.interactiveStates.get("workflow-child")).toBe(
      mockLaunch.mock.results[0]?.value,
    );

    await pollArtifactChanges(a.context.pi, ownerA);

    const rows = lastWidgetRows(a.ui);
    expect(Array.isArray(rows) ? rows : rows).toHaveLength(1);
    // The activity row renders the child's display name ("reviewer" is the
    // workflow agent label passed through to launchInteractiveSubagent).
    expect((rows as string[]).join("\n")).toContain("reviewer");
    expect((rows as string[]).join("\n")).not.toContain("sibling-agent");
    expect(lastFooter(a.ui)).toBe(
      "⚡ 1 sub-agent alive · 1 working · workflow widget-visible",
    );
    // B's surfaces are untouched by A's tick.
    expect(lastWidgetRows(b.ui)).toBe("never-painted");

    releaseAgent(subagentResult("reviewed"));
    await execution;
  });

  it("registers, settles, and deregisters an in-process fallback child", async () => {
    const payloads = captureTelemetryPayloads();
    const { context } = liveSessionContext({ id: 7, sessionId: "session-a" });
    context.telemetry = createTelemetrySession(true);
    const owner = ownerOf(context);
    const start = vi.fn(() => true);
    let releaseChild!: (result: SubagentResult) => void;
    const tempSessionDir = tempDir();
    const envNames = [
      "TMUX",
      "TMUX_PANE",
      "PI_CODING_AGENT_SESSION_DIR",
      "PI_SUBAGENTURA_TMUX_SOCKET",
      "HERDR_ENV",
      "ZELLIJ",
      "ZELLIJ_SESSION_NAME",
    ];
    const previousEnv = new Map(
      envNames.map((name) => [name, process.env[name]] as const),
    );
    const restoreEnv = (): void => {
      for (const [name, value] of previousEnv) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    };
    try {
      process.env.TMUX = "/tmp/tmux-test,123,0";
      process.env.TMUX_PANE = "%9";
      process.env.PI_CODING_AGENT_SESSION_DIR = tempSessionDir;
      delete process.env.PI_SUBAGENTURA_TMUX_SOCKET;
      delete process.env.HERDR_ENV;
      delete process.env.ZELLIJ;
      delete process.env.ZELLIJ_SESSION_NAME;
      __setTmuxMultiplexer({
        name: "tmux",
        isAvailable: vi.fn(() => true),
        createPane: vi.fn(() => {
          throw new Error("mux unavailable");
        }),
        killPane,
      } as never);
      const actualTmux = await vi.importActual<typeof InteractiveTmux>(
        "../src/interactive-tmux",
      );
      mockLaunch.mockImplementationOnce(
        (
          params: Parameters<
            typeof InteractiveTmux.launchInteractiveSubagent
          >[0],
        ) => actualTmux.launchInteractiveSubagent(params),
      );
      mockStartSubagentJob.mockResolvedValueOnce({
        jobId: "fallback-child",
        jobPromise: new Promise<SubagentResult>((resolve) => {
          releaseChild = resolve;
        }),
        liveStatus: { turn: 0, output: "", usage: {} },
        session: { abort: vi.fn() },
        modelLabel: "test/model",
        thinkingLevel: "medium",
        start,
      });
      const { pi, findTool } = makePi();
      registerWorkflowTool(pi as never, context);

      const execution = findTool().execute(
        "call-fallback",
        { script: SINGLE_AGENT_SCRIPT("fallback"), async: false },
        undefined,
        vi.fn(),
        {
          cwd: "/tmp",
          modelRegistry: {},
          sessionManager: { getSessionId: () => "session-a" },
        },
      );

      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
      expect(mockStartSubagentJob).toHaveBeenCalledWith(
        expect.objectContaining({
          telemetry: expect.objectContaining({
            completionPolicy: "inline",
            depth: 1,
          }),
          // The runtime depth must match the reported one. Left unset, the child
          // bound depth 0, so its own nested spawns reported depth 1 — the same
          // as their parent — and never counted against the depth cap.
          depth: 1,
          // No ambient orchestration context here, so the child's logs are
          // attributed through the parent's own session id.
          rootSessionId: "session-a",
        }),
      );
      const childJob = context.inProcessJobs.get("fallback-child");
      expect(childJob).toBeDefined();
      expect(childJob?.status).toBe("running");
      expect(childJob?.completionOwner).toBe("workflow");
      expect(childJob?.abort).toBeInstanceOf(AbortController);
      // Reachable by every owner-scoped sweep, including session_shutdown's drain.
      expect(childJob?.deliveryOwner).toMatchObject({
        sessionScopeId: owner.id,
        sessionScopeGeneration: owner.generation,
      });
      const workflow = [...workflowJobRegistry.values()].find(
        (job) => job.name === "fallback",
      );
      const items = buildAsyncSupervisorItems(
        directSupervisorItems(undefined, owner),
        owner,
      );
      expect(rowShape(items)).toEqual([
        [workflow!.id, 0],
        ["fallback-child", 1],
      ]);

      releaseChild(subagentResult("fallback complete"));
      const result = await execution;

      expect(result.details.status).toBe("done");
      expect(result.content[0]?.text).toContain("fallback complete");
      // Settlement wrote a terminal status, so the row is never actionable-forever,
      // never double-counted against its own workflow, and never picked up by
      // session_shutdown's "status === running" cancellation-record loop.
      expect(childJob?.status).toBe("done");
      expect(childJob?.result?.output).toBe("fallback complete");
      expect(context.inProcessJobs.has("fallback-child")).toBe(false);
      const launchResolutions = payloads.filter(
        (payload) => payload.event === "pi_subagentura_agent_launch_resolved",
      );
      expect(launchResolutions).toHaveLength(1);
      expect(launchResolutions[0].properties).toMatchObject({
        outcome: "recovered",
        requested_execution: "interactive",
        requested_mux: "auto",
        execution: "in-process",
        mux: "none",
        fallback_attempted: true,
        initial_failure_stage: "pane_launch",
        initial_failure_operation: "pane_launch",
      });
      const processFailures = payloads.filter(
        (payload) => payload.event === "pi_subagentura_agent_spawn_failed",
      );
      expect(processFailures).toHaveLength(1);
      expect(processFailures[0].properties).toMatchObject({
        execution: "interactive",
        mux: "tmux",
        failure_stage: "pane_launch",
        failure_operation: "pane_launch",
      });
    } finally {
      restoreEnv();
    }
  });

  it.each([
    [
      "unverified mux context",
      "mux_resolution",
      "Rex pane context could not be verified",
    ],
    [
      "unconfirmed cmux allocation",
      "pane_launch",
      "cmux did not verify the created child surface",
    ],
  ] as const)(
    "rejects %s without an in-process retry",
    async (_scenario, stage, message) => {
      const payloads = captureTelemetryPayloads();
      // Use the same cached multiplexer module instance as workflow-tool.
      const {
        MultiplexerContextUnavailableError,
        UnconfirmedPaneAllocationError,
      } = await import("../src/multiplexer");
      const { context } = liveSessionContext({
        id: 15,
        sessionId: "session-a",
      });
      context.telemetry = createTelemetrySession(true);
      mockLaunch.mockImplementationOnce(
        (
          params: Parameters<
            typeof InteractiveTmux.launchInteractiveSubagent
          >[0],
        ) => {
          params.onSpawnFailure?.({
            stage,
            operation: stage,
            ...(stage === "pane_launch" ? { mux: "cmux" } : {}),
          });
          throw stage === "pane_launch"
            ? new UnconfirmedPaneAllocationError(message)
            : new MultiplexerContextUnavailableError(message);
        },
      );
      const { pi, findTool } = makePi();
      registerWorkflowTool(pi as never, context);

      const result = await findTool().execute(
        "call-unverified-mux",
        {
          script:
            `export const meta = { name: "unverified-mux", description: "d" };\n` +
            `let message; ` +
            `try { await agent("inspect"); } catch (error) { ` +
            `message = error instanceof Error ? error.message : String(error); } ` +
            `return message;`,
          async: false,
        },
        undefined,
        vi.fn(),
        { cwd: "/tmp", modelRegistry: {} },
      );

      expect(result.details).toMatchObject({ status: "done", errorCount: 1 });
      expect(result.content[0]?.text).toContain(message);
      expect(mockLaunch).toHaveBeenCalledOnce();
      expect(mockStartSubagentJob).not.toHaveBeenCalled();
      expect(context.inProcessJobs.size).toBe(0);

      const resolutions = payloads.filter(
        (payload) => payload.event === "pi_subagentura_agent_launch_resolved",
      );
      expect(resolutions).toHaveLength(1);
      expect(resolutions[0]?.properties).toMatchObject({
        outcome: "rejected",
        requested_execution: "interactive",
        requested_mux: "auto",
        fallback_attempted: false,
        initial_failure_stage: stage,
        initial_failure_operation: stage,
      });
      expect(resolutions[0]?.properties).not.toHaveProperty("execution");
    },
  );

  it.each(["model_resolution", "session_creation"] as const)(
    "emits one in-process failure when %s preparation rejects",
    async (failureStage) => {
      const payloads = captureTelemetryPayloads();
      const { context } = liveSessionContext({
        id: 6,
        sessionId: "session-a",
      });
      context.telemetry = createTelemetrySession(true);
      mockLaunch.mockImplementationOnce(
        (
          params: Parameters<
            typeof InteractiveTmux.launchInteractiveSubagent
          >[0],
        ) => {
          params.onSpawnFailure?.({
            stage: "mux_resolution",
            mux: "tmux",
            operation: "mux_resolution",
          });
          throw new Error("mux unavailable");
        },
      );
      mockStartSubagentJob.mockRejectedValueOnce(
        annotateSpawnFailure(new Error("preparation failed"), failureStage),
      );
      const { pi, findTool } = makePi();
      context.pi = pi as never;
      registerWorkflowTool(pi as never, context);

      try {
        const result = await findTool().execute(
          "call-preparation-failure",
          {
            script: SINGLE_AGENT_SCRIPT(`preparation-${failureStage}`),
            async: false,
          },
          undefined,
          vi.fn(),
          { cwd: "/tmp", modelRegistry: {} },
        );

        expect(result.details.status).toBe("error");
        const failures = payloads.filter(
          (payload) =>
            payload.event === "pi_subagentura_agent_spawn_failed" &&
            payload.properties?.execution === "in-process",
        );
        expect(failures).toHaveLength(1);
        expect(failures[0]?.properties).toMatchObject({
          failure_stage: failureStage,
        });
        expect(
          payloads.filter(
            (payload) => payload.event === "pi_subagentura_agent_created",
          ),
        ).toHaveLength(0);
        const resolutions = payloads.filter(
          (payload) => payload.event === "pi_subagentura_agent_launch_resolved",
        );
        expect(resolutions).toHaveLength(1);
        expect(resolutions[0].properties).toMatchObject({
          outcome: "rejected",
          requested_execution: "interactive",
          requested_mux: "auto",
          mux: "tmux",
          fallback_attempted: true,
          initial_failure_stage: "mux_resolution",
          initial_failure_operation: "mux_resolution",
          final_failure_stage: failureStage,
        });
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("preserves the failed mux when a prepared fallback declines to start", async () => {
    const payloads = captureTelemetryPayloads();
    const { context } = liveSessionContext({ id: 14, sessionId: "session-a" });
    context.telemetry = createTelemetrySession(true);
    mockLaunch.mockImplementationOnce(
      (
        params: Parameters<typeof InteractiveTmux.launchInteractiveSubagent>[0],
      ) => {
        params.onSpawnFailure?.({
          stage: "pane_launch",
          mux: "tmux",
          operation: "pane_launch",
        });
        throw new Error("pane launch unavailable");
      },
    );
    mockStartSubagentJob.mockResolvedValueOnce({
      jobId: "declined-fallback",
      jobPromise: Promise.resolve({
        isError: true,
        cancelled: true,
        output: "",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cost: 0,
          turns: 0,
        },
      }),
      liveStatus: { turn: 0, output: "", usage: {} },
      session: { abort: vi.fn() },
      modelLabel: "test/model",
      start: () => false,
    });
    const { pi, findTool } = makePi();
    registerWorkflowTool(pi as never, context);

    try {
      await findTool().execute(
        "call-declined-fallback",
        { script: SINGLE_AGENT_SCRIPT("declined-fallback"), async: false },
        undefined,
        vi.fn(),
        { cwd: "/tmp", modelRegistry: {} },
      );

      const resolutions = payloads.filter(
        (payload) => payload.event === "pi_subagentura_agent_launch_resolved",
      );
      expect(resolutions).toHaveLength(1);
      expect(resolutions[0].properties).toMatchObject({
        outcome: "cancelled",
        requested_execution: "interactive",
        requested_mux: "auto",
        mux: "tmux",
        fallback_attempted: true,
        initial_failure_stage: "pane_launch",
        initial_failure_operation: "pane_launch",
      });
      expect(resolutions[0].properties).not.toHaveProperty("execution");
      expect(context.inProcessJobs.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not start an in-process child whose parent shut down mid-spawn", async () => {
    const payloads = captureTelemetryPayloads();
    const { context } = liveSessionContext({ id: 7, sessionId: "session-a" });
    context.telemetry = createTelemetrySession(true);
    const start = vi.fn();
    const disposeBeforeStart = vi.fn();
    const sessionAbort = vi.fn();
    let releaseSpawn!: (prepared: unknown) => void;
    mockLaunch.mockImplementationOnce(
      (
        params: Parameters<typeof InteractiveTmux.launchInteractiveSubagent>[0],
      ) => {
        params.onSpawnFailure?.({
          stage: "mux_resolution",
          mux: "tmux",
          operation: "mux_resolution",
        });
        throw new Error("mux unavailable");
      },
    );
    mockStartSubagentJob.mockReturnValueOnce(
      new Promise((resolve) => {
        releaseSpawn = resolve;
      }),
    );
    const { pi, findTool } = makePi();
    registerWorkflowTool(pi as never, context);

    const execution = findTool().execute(
      "call-escape",
      { script: SINGLE_AGENT_SCRIPT("escape"), async: false },
      undefined,
      vi.fn(),
      { cwd: "/tmp", modelRegistry: {} },
    );
    await vi.waitFor(() => expect(mockStartSubagentJob).toHaveBeenCalledOnce());

    // The parent session shuts down while startSubagentJob is still pending.
    advanceSessionScopeGeneration(context.id);
    removeSessionScope(context.id);
    releaseSpawn({
      jobId: "escaped-child",
      jobPromise: new Promise(() => {}),
      liveStatus: { turn: 0, output: "", usage: {} },
      session: { abort: sessionAbort },
      modelLabel: "test/model",
      start,
      disposeBeforeStart,
    });

    try {
      const result = await execution;

      expect(start).not.toHaveBeenCalled();
      expect(disposeBeforeStart).toHaveBeenCalledOnce();
      expect(sessionAbort).toHaveBeenCalledOnce();
      expect(context.inProcessJobs.has("escaped-child")).toBe(false);
      expect(result.details.status).toBe("error");
      const failures = payloads.filter(
        (payload) =>
          payload.event === "pi_subagentura_agent_spawn_failed" &&
          payload.properties?.execution === "in-process",
      );
      expect(failures).toHaveLength(1);
      expect(failures[0]?.properties).toMatchObject({
        failure_stage: "parent_shutdown",
      });
      expect(
        payloads.filter(
          (payload) => payload.event === "pi_subagentura_agent_created",
        ),
      ).toHaveLength(0);
      const resolutions = payloads.filter(
        (payload) => payload.event === "pi_subagentura_agent_launch_resolved",
      );
      expect(resolutions).toHaveLength(1);
      expect(resolutions[0].properties).toMatchObject({
        outcome: "cancelled",
        requested_execution: "interactive",
        requested_mux: "auto",
        mux: "tmux",
        fallback_attempted: true,
        initial_failure_stage: "mux_resolution",
        initial_failure_operation: "mux_resolution",
        final_failure_stage: "parent_shutdown",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects an ownerless sync invocation before preparing an in-process fallback", async () => {
    const { context } = liveSessionContext({
      id: 12,
      sessionId: "peer-session",
    });
    const start = vi.fn();
    mockLaunch.mockImplementationOnce(() => {
      throw new Error("mux unavailable");
    });
    mockStartSubagentJob.mockResolvedValueOnce({
      jobId: "unowned-child",
      jobPromise: new Promise<SubagentResult>(() => {}),
      liveStatus: { turn: 0, output: "", usage: {} },
      session: { abort: vi.fn() },
      modelLabel: "test/model",
      start,
    });
    const { pi, findTool } = makePi();
    registerWorkflowTool(pi as never);

    const result = await findTool().execute(
      "call-unowned",
      { script: SINGLE_AGENT_SCRIPT("unowned"), async: false },
      undefined,
      vi.fn(),
      { cwd: "/tmp", modelRegistry: {} },
    );

    expect(result).toMatchObject({
      isError: true,
      details: { status: "session_unavailable" },
    });
    expect(mockLaunch).not.toHaveBeenCalled();
    expect(mockStartSubagentJob).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(context.inProcessJobs.size).toBe(0);
    expect(workflowJobRegistry.size).toBe(0);
  });

  it("leaves a workflow child unattributed when the caller has no session id", async () => {
    const { context } = liveSessionContext({ id: 11, sessionId: "session-a" });
    const start = vi.fn(() => true);
    let releaseChild!: (result: SubagentResult) => void;
    mockLaunch.mockImplementationOnce(() => {
      throw new Error("mux unavailable");
    });
    mockStartSubagentJob.mockResolvedValueOnce({
      jobId: "unattributed-child",
      jobPromise: new Promise<SubagentResult>((resolve) => {
        releaseChild = resolve;
      }),
      liveStatus: { turn: 0, output: "", usage: {} },
      session: { abort: vi.fn() },
      modelLabel: "test/model",
      thinkingLevel: "medium",
      start,
    });
    const { pi, findTool } = makePi();
    registerWorkflowTool(pi as never, context);

    const execution = findTool().execute(
      "call-unattributed",
      { script: SINGLE_AGENT_SCRIPT("unattributed"), async: false },
      undefined,
      vi.fn(),
      // No ambient orchestration context and no session manager to fall back
      // on: the child runs, it just carries no root attribution.
      { cwd: "/tmp", modelRegistry: {} },
    );

    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    expect(mockStartSubagentJob).toHaveBeenCalledWith(
      expect.objectContaining({ depth: 1, rootSessionId: undefined }),
    );

    releaseChild(subagentResult("unattributed complete"));
    await execution;
  });

  it("retains a completed interactive child when the workflow later fails", async () => {
    const { context } = liveSessionContext({ id: 7, sessionId: "session-a" });
    const { pi, findTool } = makePi();
    registerWorkflowTool(pi as never, context);

    const execution = findTool().execute(
      "call-failure",
      {
        script:
          'export const meta = { name: "failing", description: "d" };\n' +
          'await agent("inspect", { label: "reviewer" });\n' +
          'throw new Error("script blew up");',
        async: false,
      },
      undefined,
      vi.fn(),
      { cwd: "/tmp", modelRegistry: {} },
    );
    await vi.waitFor(() => expect(mockLaunch).toHaveBeenCalledOnce());
    expect(context.interactiveStates.has("workflow-child")).toBe(true);
    const workflow = [...workflowJobRegistry.values()].find(
      (job) => job.name === "failing",
    );
    expect(workflow).toBeDefined();

    releaseAgent(subagentResult("reviewed"));
    const result = await execution;

    expect(result.isError).toBe(true);
    // A later workflow-script error likewise does not dispose the child whose
    // successful result was already aggregated.
    expect(context.interactiveStates.has("workflow-child")).toBe(true);
    expect(killPane).not.toHaveBeenCalled();
    expect(workflowJobRegistry.has(workflow!.id)).toBe(false);
  });

  it("runs a sync workflow even when the async job cap is saturated", async () => {
    const { context } = liveSessionContext({ id: 7, sessionId: "session-a" });
    const owner = ownerOf(context);
    for (let index = 0; index < MAX_WORKFLOW_JOBS; index++) {
      const id = `saturating-${index}`;
      workflowJobRegistry.set(id, {
        id,
        name: id,
        status: "running",
        startedAt: Date.now(),
        promise: new Promise(() => {}),
        abort: new AbortController(),
        parentSessionOwner: owner,
        snapshot: {
          agentsSpawned: 0,
          errorCount: 0,
          tokensSpent: 0,
          phases: [],
        },
      } as unknown as WorkflowJobState);
    }
    const { pi, findTool } = makePi();
    registerWorkflowTool(pi as never, context);

    // The async path still refuses — the cap is what protects the registry.
    const refused = await findTool().execute(
      "call-async-capped",
      { script: SINGLE_AGENT_SCRIPT("async-capped") },
      undefined,
      vi.fn(),
      { cwd: "/tmp", modelRegistry: {} },
    );
    expect(refused.isError).toBe(true);
    expect(refused.content[0]?.text).toContain(
      "workflow jobs are retained or running",
    );

    // The blocking sync path must not acquire a new failure mode from being
    // tracked: it always ran before, so it still runs now.
    const awaitImplementation =
      mockAwaitInteractiveResult.getMockImplementation()!;
    let reportChildReady!: () => void;
    const childReady = new Promise<void>((resolve) => {
      reportChildReady = resolve;
    });
    mockAwaitInteractiveResult.mockImplementationOnce((...args) => {
      const completion = awaitImplementation(...args);
      reportChildReady();
      return completion;
    });
    const execution = findTool().execute(
      "call-sync-capped",
      { script: SINGLE_AGENT_SCRIPT("sync-capped"), async: false },
      undefined,
      vi.fn(),
      { cwd: "/tmp", modelRegistry: {} },
    );
    await Promise.race([
      childReady,
      execution.then((result: unknown) => {
        throw new Error(
          `Synchronous workflow completed before launching its process agent: ${JSON.stringify(result)}`,
        );
      }),
    ]);
    expect(mockLaunch).toHaveBeenCalledOnce();
    releaseAgent(subagentResult("reviewed"));
    const result = await execution;

    expect(result.details.status).toBe("done");
    expect(
      [...workflowJobRegistry.values()].some(
        (job) => job.name === "sync-capped",
      ),
    ).toBe(false);
  });
});
