import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { startSubagentJob, debugLog } = vi.hoisted(() => ({
  startSubagentJob: vi.fn(),
  debugLog: vi.fn(),
}));

const tty = "ttys172";
vi.mock("../src/multiplexer-process-context", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/multiplexer-process-context")>();
  const read = () => ({
    pid: process.pid,
    ancestors: [],
    processes: new Map([
      [process.pid, { pid: process.pid, parentPid: 1, command: "node", tty }],
    ]),
  });
  return {
    ...actual,
    readProcessContext: read,
    readProcessContextAsync: async () => read(),
  };
});
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: (...args: Parameters<typeof actual.execFile>) => {
      const [file, , , callback] = args;
      if (file === "/bin/ps") {
        queueMicrotask(() => callback?.(null, `${tty}\n`, ""));
        return {};
      }
      return Reflect.apply(actual.execFile, undefined, args);
    },
  };
});
vi.mock("../src/helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/helpers")>();
  return { ...actual, startSubagentJob, debugLog };
});

import { loadInteractiveStates } from "../src/artifact";
import { registerInteractiveSubagentTools } from "../src/tools/interactive";
import { createRootSpawnTreeContext } from "../src/spawn-tree-context";
import {
  hashLineageRoot,
  readLineageManifest,
} from "../src/interactive-lineage";
import {
  cancelInteractiveDescendantByState,
  type InteractiveSubagentState,
} from "../src/interactive-tmux";
import { CmuxMultiplexer } from "../src/multiplexer-cmux";
import { clearSessionScopes, type SessionScope } from "../src/session-scope";
import { registerWorkflowTool } from "../src/workflow-tool";
import { workflowJobRegistry } from "../src/workflow-jobs";
import { createTestSessionScope } from "./session-scope-fixture";

const SOCKET_METHODS = [
  "system.capabilities",
  "system.identify",
  "system.top",
  "surface.create",
  "surface.split",
  "surface.list",
  "surface.close",
  "surface.focus",
  "surface.send_text",
  "surface.send_key",
  "terminal.paste",
];
const WORKSPACE = "01234567-89ab-cdef-0123-456789abcdef";
const PARENT_SURFACE = "fedcba98-7654-3210-fedc-ba9876543210";
const PARENT_PANE = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const CHILD_SURFACE = "11111111-2222-4333-8444-555555555555";
const CHILD_PANE = "66666666-7777-4888-8999-aaaaaaaaaaaa";
let originalEnv: NodeJS.ProcessEnv;
let rootDir: string;
let socketPath: string;
let requestLog: string;
let server: ChildProcess | undefined;

async function startCmux(options: Record<string, unknown> = {}) {
  rootDir = mkdtempSync(join(tmpdir(), "cmux-pending-launch-"));
  socketPath = join(rootDir, "cmux.sock");
  requestLog = join(rootDir, "requests.ndjson");
  const fixture = {
    workspaceId: WORKSPACE,
    surfaceId: PARENT_SURFACE,
    paneId: PARENT_PANE,
    childSurfaceId: CHILD_SURFACE,
    childPaneId: CHILD_PANE,
    parentTTY: tty,
    methods: SOCKET_METHODS,
    replyGates: ["surface.send_key:1"],
    top: {
      windows: [
        {
          workspaces: [
            {
              id: WORKSPACE,
              panes: [
                {
                  id: PARENT_PANE,
                  surfaces: [
                    {
                      id: PARENT_SURFACE,
                      pane_id: PARENT_PANE,
                      processes: [{ pid: process.pid, ppid: 1, children: [] }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
    ...options,
  };
  server = spawn(
    process.execPath,
    [
      join(import.meta.dirname, "helpers/cmux-socket-server.mjs"),
      socketPath,
      requestLog,
      JSON.stringify(fixture),
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  await new Promise<void>((resolve, reject) => {
    let output = "";
    server?.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (output.includes("ready\n")) resolve();
    });
    server?.once("error", reject);
    server?.once("exit", (code) => {
      if (code !== null && code !== 0)
        reject(new Error(`fixture exited ${code}`));
    });
  });
  Object.assign(process.env, {
    CMUX_SOCKET_PATH: socketPath,
    CMUX_WORKSPACE_ID: WORKSPACE,
    CMUX_SURFACE_ID: PARENT_SURFACE,
    PI_CODING_AGENT_SESSION_DIR: rootDir,
  });
}

function requests(): Record<string, unknown>[] {
  if (!existsSync(requestLog)) return [];
  return readFileSync(requestLog, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function waitForEnter() {
  await vi.waitFor(
    () =>
      expect(
        requests().filter((request) => request.method === "surface.send_key"),
      ).toHaveLength(1),
    { interval: 5, timeout: 5_000 },
  );
}

async function releaseEnter() {
  await delay(0);
  // The existing fixture exposes an independently controlled acknowledgement.
  writeFileSync(join(rootDir, "release-surface.send_key:1"), "");
}

function pendingDescendantState(): InteractiveSubagentState {
  const pending = (globalThis as Record<string, unknown>)
    .__piSubagenturaPendingInteractiveLaunches as
    | Map<string, unknown>
    | undefined;
  const id = [...(pending?.keys() ?? [])].at(-1);
  if (!id) throw new Error("workflow child launch is not pending");
  const sessionRoot = join(rootDir, "subagentura");
  const sessionDir = readdirSync(sessionRoot)
    .map((name) => join(sessionRoot, name))
    .find((dir) => existsSync(join(dir, "artifacts", id)));
  if (!sessionDir)
    throw new Error("pending child artifact directory is missing");
  const artifactDir = join(sessionDir, "artifacts", id);
  const scriptName = readdirSync(artifactDir).find((name) =>
    name.endsWith("-launch.sh"),
  );
  if (!scriptName) throw new Error("pending child launch script is missing");
  const launchScriptFile = join(artifactDir, scriptName);
  const sessionFile = readFileSync(launchScriptFile, "utf8")
    .match(/ --session '([^\n]+?)' --name /)?.[1]
    ?.replaceAll("'\\''", "'");
  if (!sessionFile || !sessionFile.endsWith(`-${id}.jsonl`))
    throw new Error("pending child session file is missing from launch script");
  return {
    id,
    name: "workflow child",
    task: "pending workflow test",
    paneId: CHILD_SURFACE,
    mux: "cmux",
    muxSession: WORKSPACE,
    muxServer: socketPath,
    sessionFile,
    cwd: rootDir,
    startedAt: Date.now(),
    status: "running",
    attachCommand: "attach",
    selectPaneCommand: "focus",
    launchScriptFile,
    artifactDir,
    parentSessionId: "cmux-workflow-parent",
  };
}

function registerWorkflow(scope: SessionScope) {
  const tools: Parameters<ExtensionAPI["registerTool"]>[0][] = [];
  const pi = {
    registerTool: (tool: (typeof tools)[number]) => tools.push(tool),
    registerCommand: vi.fn(),
    sendMessage: vi.fn(),
  } as unknown as ExtensionAPI;
  scope.pi = pi;
  registerWorkflowTool(pi, scope);
  return tools.find((tool) => tool.name === "workflow")!;
}
function workflowIdFromResult(result: unknown): string {
  if (result === null || typeof result !== "object")
    throw new Error("workflow tool returned a non-object result");
  const details = (result as { details?: unknown }).details;
  if (details === null || typeof details !== "object")
    throw new Error("workflow tool result has no details object");
  const id = (details as { workflowId?: unknown }).workflowId;
  if (typeof id !== "string")
    throw new Error("workflow tool result has no workflow id");
  return id;
}

function persistedStandaloneState() {
  const persisted = loadInteractiveStates(rootDir);
  const state = Object.values(persisted?.states ?? {})[0];
  if (!state) throw new Error("standalone launch state is not persisted");
  const artifactFiles = readdirSync(state.artifactDir);
  const launchScript = artifactFiles.find((name) =>
    name.endsWith("-launch.sh"),
  );
  if (!launchScript) throw new Error("standalone launch script is missing");
  return {
    state: {
      ...state,
      name: "child",
      task: "Inspect the pending launch",
      startedAt: Date.now(),
      status: "running",
      attachCommand: "attach",
      selectPaneCommand: "focus",
      launchScriptFile: join(state.artifactDir, launchScript),
    } as unknown as InteractiveSubagentState,
    lineageNode: join(
      rootDir,
      "subagentura",
      "trees",
      hashLineageRoot("cmux-lineage-root"),
      "nodes",
      `${state.id}.json`,
    ),
  };
}

async function expectRetainedStandaloneChild(
  child: ReturnType<typeof persistedStandaloneState>,
) {
  const rows = loadInteractiveStates(rootDir)?.states;
  expect.soft(rows?.[child.state.id]).toMatchObject({
    paneId: CHILD_SURFACE,
    mux: "cmux",
    muxSession: WORKSPACE,
    muxServer: socketPath,
  });
  await expect
    .soft(readLineageManifest(child.lineageNode))
    .resolves.toMatchObject({
      agentId: child.state.id,
      pane: {
        backend: "cmux",
        paneId: CHILD_SURFACE,
        muxSession: WORKSPACE,
        muxServer: socketPath,
      },
    });
  expect(existsSync(join(child.state.artifactDir, ".cancelled"))).toBe(false);
}

function launchStandaloneTool() {
  const controller = new AbortController();
  const tools: Parameters<ExtensionAPI["registerTool"]>[0][] = [];
  const pi = {
    getFlag: () => false,
    registerTool: (tool: (typeof tools)[number]) => tools.push(tool),
    registerCommand: vi.fn(),
  } as unknown as ExtensionAPI;
  const sessionId = "cmux-standalone-parent";
  const scope = createTestSessionScope({
    pi,
    spawnTreeContext: createRootSpawnTreeContext("cmux-lineage-root", rootDir),
    sessionManager: { getSessionId: () => sessionId },
  });
  registerInteractiveSubagentTools(pi, scope);
  process.env.PI_CODING_AGENT_SESSION_DIR = rootDir;
  const tool = tools.find(({ name }) => name === "subagent_interactive")!;
  const launch = tool.execute(
    "cmux-standalone-launch",
    {
      name: "child",
      task: "Inspect the pending launch",
      background: true,
      mux: "cmux",
    },
    controller.signal,
    undefined,
    {
      cwd: rootDir,
      ui: { setStatus: vi.fn() },
      sessionManager: { getSessionId: () => sessionId },
    } as unknown as Parameters<typeof tool.execute>[4],
  );
  return { launch, scope };
}
beforeEach(() => {
  originalEnv = { ...process.env };
  for (const key of [
    "CMUX_SOCKET_PATH",
    "CMUX_WORKSPACE_ID",
    "CMUX_SURFACE_ID",
    "TMUX",
    "TMUX_PANE",
    "ZELLIJ",
    "ZELLIJ_SESSION_NAME",
    "ZELLIJ_PANE_ID",
    "HERDR_ENV",
    "HERDR_PANE_ID",
    "HC_TERMINAL_ID",
    "HC_TERMINAL_SOCKET",
    "WEZTERM_PANE",
    "WEZTERM_UNIX_SOCKET",
    "REX_SESSION",
    "REX_BLOCK",
  ])
    delete process.env[key];
  startSubagentJob.mockReset();
  startSubagentJob.mockRejectedValue(new Error("fallback should not run"));
  clearSessionScopes();
  workflowJobRegistry.clear();
});

afterEach(async () => {
  process.env = originalEnv;
  workflowJobRegistry.clear();
  clearSessionScopes();
  if (server && server.exitCode === null) {
    const child = server;
    child.kill("SIGTERM");
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  }
  server = undefined;
  if (rootDir) rmSync(rootDir, { recursive: true, force: true });
});

describe("cmux pending workflow launch cancellation", () => {
  it.each([
    [
      "ambiguous close with successful Enter reply",
      { dropBeforeHandle: ["surface.close"] },
      "success",
      true,
      "alive",
      true,
    ],
    [
      "confirmed close with successful Enter reply",
      {},
      "success",
      false,
      "dead",
      false,
    ],
    [
      "confirmed close with matched Enter error",
      { failPendingReplyOnClose: "surface.send_key:1" },
      "error",
      false,
      "dead",
      false,
    ],
  ] as const)(
    "does not fall back after workflow cancellation: %s",
    async (
      _scenario,
      fixture,
      replyKind,
      expectCloseError,
      expectedLiveness,
      expectWorkflowReject,
    ) => {
      await startCmux(fixture);
      const scope = createTestSessionScope({
        pi: {} as ExtensionAPI,
        sessionManager: { getSessionId: () => "cmux-workflow-parent" },
      });
      const tool = registerWorkflow(scope);
      const result = await tool.execute(
        "workflow-cmux-cancel",
        {
          async: true,
          script:
            'export const meta = { name: "pending-cancel", description: "d" };\n' +
            'return await agent("inspect", { label: "reviewer" });',
        },
        undefined,
        vi.fn(),
        {
          cwd: rootDir,
          modelRegistry: {},
          sessionManager: { getSessionId: () => "cmux-workflow-parent" },
        } as unknown as Parameters<typeof tool.execute>[4],
      );
      const workflowId = workflowIdFromResult(result);
      await waitForEnter();
      const pendingState = pendingDescendantState();
      let closeError: unknown;
      try {
        await cancelInteractiveDescendantByState(pendingState);
      } catch (error) {
        closeError = error;
      }
      expect(Boolean(closeError)).toBe(expectCloseError);
      if (replyKind === "success") await releaseEnter();
      const replyMarker =
        replyKind === "success"
          ? "replied-surface.send_key:1"
          : "replied-error-surface.send_key:1";
      await vi.waitFor(
        () => expect(existsSync(join(rootDir, replyMarker))).toBe(true),
        { interval: 5, timeout: 2_000 },
      );
      const job = workflowJobRegistry.get(String(workflowId));
      expect(job).toBeDefined();
      const workflowOutcome = await job!.promise.then(
        (workflowRun: unknown) => ({ workflowRun }),
        (error: unknown) => ({ error }),
      );
      expect.soft(startSubagentJob).not.toHaveBeenCalled();
      expect
        .soft(
          requests().filter((request) => request.method === "surface.send_key"),
        )
        .toHaveLength(1);
      expect
        .soft(
          requests().filter((request) => request.method === "surface.close"),
        )
        .toHaveLength(1);
      expect("error" in workflowOutcome).toBe(expectWorkflowReject);
      if ("error" in workflowOutcome) {
        expect(String(workflowOutcome.error)).toContain(
          "close could not be confirmed",
        );
      } else {
        expect(
          (workflowOutcome.workflowRun as { agentsSpawned: number })
            .agentsSpawned,
        ).toBe(1);
      }
      expect(
        new CmuxMultiplexer().getPaneLiveness(
          CHILD_SURFACE,
          WORKSPACE,
          socketPath,
        ),
      ).toBe(expectedLiveness);
    },
  );
  it("retains recovery when cmux moves a surface and loses the Enter reply", async () => {
    const destination = "bbbbbbbb-cccc-4ddd-8eee-aaaaaaaaaaaa";
    await startCmux({
      replyGates: [],
      dropReplies: ["surface.send_key"],
      moveAfterEnter: destination,
    });
    const { launch, scope } = launchStandaloneTool();
    await expect(launch).resolves.toMatchObject({ isError: true });
    expect(scope.interactiveStates.size).toBe(0);
    expect(
      JSON.parse(readFileSync(join(rootDir, "moved-surface"), "utf8")),
    ).toMatchObject({
      workspace_id: destination,
      id: CHILD_SURFACE,
    });
    expect(
      requests().filter(({ method }) => method === "surface.send_key"),
    ).toHaveLength(1);
    expect(
      requests().filter(({ method }) => method === "surface.close"),
    ).toHaveLength(0);
    const child = persistedStandaloneState();
    await expectRetainedStandaloneChild(child);
    expect(
      existsSync(join(child.state.artifactDir, ".pending-launch-retired")),
    ).toBe(false);
  });

  it("keeps the ordinary unavailable-mux fallback", async () => {
    rootDir = mkdtempSync(join(tmpdir(), "cmux-fallback-control-"));
    process.env.PI_CODING_AGENT_SESSION_DIR = rootDir;
    process.env.PATH = "";
    const scope = createTestSessionScope({
      pi: {} as ExtensionAPI,
      sessionManager: { getSessionId: () => "cmux-workflow-control" },
    });
    const tool = registerWorkflow(scope);
    const result = await tool.execute(
      "workflow-safe-fallback",
      {
        async: true,
        script:
          'export const meta = { name: "safe-fallback", description: "d" };\n' +
          'return await agent("inspect", { label: "reviewer" });',
      },
      undefined,
      vi.fn(),
      {
        cwd: rootDir,
        modelRegistry: {},
        sessionManager: { getSessionId: () => "cmux-workflow-control" },
      } as unknown as Parameters<typeof tool.execute>[4],
    );
    const job = workflowJobRegistry.get(workflowIdFromResult(result));
    expect(job).toBeDefined();
    await expect(job!.promise).rejects.toThrow(/fallback should not run/);
    expect(startSubagentJob).toHaveBeenCalledTimes(1);
  });
  it("treats a close-caused Enter error as a confirmed cancellation", async () => {
    await startCmux({ failPendingReplyOnClose: "surface.send_key:1" });
    const { launch } = launchStandaloneTool();
    await waitForEnter();
    const child = persistedStandaloneState();
    expect(existsSync(join(rootDir, ".pi", "subagentura-state.json"))).toBe(
      true,
    );
    expect(existsSync(child.lineageNode)).toBe(true);
    await cancelInteractiveDescendantByState(child.state);
    await vi.waitFor(
      () =>
        expect(
          existsSync(join(rootDir, "replied-error-surface.send_key:1")),
        ).toBe(true),
      { interval: 5, timeout: 2_000 },
    );
    const result = await launch;
    expect(result.isError).toBe(true);
    expect(startSubagentJob).not.toHaveBeenCalled();
    expect(
      requests().filter((request) => request.method === "surface.send_key"),
    ).toHaveLength(1);
    expect(
      requests().filter((request) => request.method === "surface.close"),
    ).toHaveLength(1);
    expect(
      new CmuxMultiplexer().getPaneLiveness(
        CHILD_SURFACE,
        WORKSPACE,
        socketPath,
      ),
    ).toBe("dead");
  });

  it("keeps successful close as a working standalone cancellation control", async () => {
    await startCmux({ replyGates: [] });
    const { launch, scope } = launchStandaloneTool();
    await expect(launch).resolves.toMatchObject({
      details: { status: "started", mux: "cmux", paneId: CHILD_SURFACE },
    });
    const state = [...scope.interactiveStates.values()][0];
    expect(state).toBeDefined();
    await cancelInteractiveDescendantByState(state!);
    expect(
      requests().filter((request) => request.method === "surface.close"),
    ).toHaveLength(1);
    expect(
      new CmuxMultiplexer().getPaneLiveness(
        CHILD_SURFACE,
        WORKSPACE,
        socketPath,
      ),
    ).toBe("dead");
  });

  it("does not send close when stop authority changes during cmux preflight", async () => {
    const gate = "surface.list:1";
    await startCmux({ replyGates: [gate] });
    const mux = new CmuxMultiplexer();
    let current = true;
    const stopping = mux.closeLaunchPane(
      {
        paneId: PARENT_SURFACE,
        windowName: "fixture",
        session: WORKSPACE,
        server: socketPath,
      },
      () => {
        if (!current) throw new Error("stop authority changed");
      },
    );
    try {
      await vi.waitFor(() =>
        expect(requests().some(({ method }) => method === "surface.list")).toBe(
          true,
        ),
      );
      current = false;
    } finally {
      writeFileSync(join(rootDir, `release-${gate}`), "");
    }
    await expect(stopping).rejects.toThrow("stop authority changed");
    expect(
      requests().filter(({ method }) => method === "surface.close"),
    ).toHaveLength(0);
  });

  it.each([
    [
      "rejected",
      { rejectClose: true, failPendingReplyOnClose: "surface.send_key:1" },
      1,
    ],
    ["ambiguous", { dropBeforeHandle: ["surface.close"] }, 1],
  ] as const)(
    "retains failed standalone child state and lineage after %s stop",
    async (_kind, fixture, expectedCloseCount) => {
      await startCmux(fixture);
      const { launch } = launchStandaloneTool();
      await waitForEnter();
      const child = persistedStandaloneState();
      expect(existsSync(child.lineageNode)).toBe(true);
      let supervisorError: unknown;
      try {
        await cancelInteractiveDescendantByState(child.state);
      } catch (error) {
        supervisorError = error;
      }
      expect(supervisorError).toBeDefined();
      await releaseEnter();
      await vi.waitFor(
        () =>
          expect(
            existsSync(
              join(
                rootDir,
                _kind === "rejected"
                  ? "replied-error-surface.send_key:1"
                  : "replied-surface.send_key:1",
              ),
            ),
          ).toBe(true),
        { interval: 5, timeout: 2_000 },
      );
      const result = await launch;
      expect(result.isError).toBe(true);
      expect(startSubagentJob).not.toHaveBeenCalled();
      await expectRetainedStandaloneChild(child);
      expect(
        requests().filter((request) => request.method === "surface.close"),
      ).toHaveLength(expectedCloseCount);
      expect(
        new CmuxMultiplexer().getPaneLiveness(
          CHILD_SURFACE,
          WORKSPACE,
          socketPath,
        ),
      ).toBe("alive");
    },
  );
  it("retains state and lineage when ordinary rollback close is rejected", async () => {
    await startCmux({ failReplies: ["surface.send_key:1"], rejectClose: true });
    const { launch } = launchStandaloneTool();
    await waitForEnter();
    const child = persistedStandaloneState();
    expect(existsSync(child.lineageNode)).toBe(true);
    expect(existsSync(join(child.state.artifactDir, ".cancelled"))).toBe(false);
    await releaseEnter();
    await vi.waitFor(
      () =>
        expect(
          existsSync(join(rootDir, "replied-error-surface.send_key:1")),
        ).toBe(true),
      { interval: 5, timeout: 2_000 },
    );
    const result = await launch;
    expect(result.isError).toBe(true);
    expect(startSubagentJob).not.toHaveBeenCalled();
    expect(
      requests().filter((request) => request.method === "surface.close"),
    ).toHaveLength(1);
    await expectRetainedStandaloneChild(child);
    expect(
      new CmuxMultiplexer().getPaneLiveness(
        CHILD_SURFACE,
        WORKSPACE,
        socketPath,
      ),
    ).toBe("alive");
  });
});
