import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SubagentResult } from "../src/helpers";

const { mockAwaitInteractiveResult, mockStartSubagentJob, mockRename } =
  vi.hoisted(() => ({
    mockAwaitInteractiveResult: vi.fn(),
    mockStartSubagentJob: vi.fn(),
    mockRename: vi.fn(),
  }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  mockRename.mockImplementation(actual.rename);
  return { ...actual, rename: mockRename };
});

vi.mock("../src/multiplexer-process-context", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/multiplexer-process-context")>();
  const read = () => ({
    pid: process.pid,
    ancestors: [{ pid: 1, parentPid: 0, command: "launchd" }],
    processes: new Map([
      [process.pid, { pid: process.pid, parentPid: 1, command: "node" }],
      [1, { pid: 1, parentPid: 0, command: "launchd" }],
    ]),
  });
  return {
    ...actual,
    readProcessContext: read,
    readProcessContextAsync: async () => read(),
  };
});

vi.mock("../src/multiplexer-kitty", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/multiplexer-kitty")>();
  class KittyMultiplexer extends actual.KittyMultiplexer {
    constructor() {
      super(1_500);
    }
  }
  return { ...actual, KittyMultiplexer };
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

import { __resetMuxInstances } from "../src/multiplexer";
import { clearSessionScopes } from "../src/session-scope";
import { createTelemetrySession } from "../src/telemetry";
import { workflowJobRegistry } from "../src/workflow-jobs";
import { registerWorkflowTool } from "../src/workflow-tool";
import {
  typedMarkerDir,
  waitForFakeKittyShells,
  writeStubPi,
} from "./fake-kitty-fixture";
import { createTestSessionScope } from "./session-scope-fixture";

const helper = fileURLToPath(
  new URL("./helpers/fake-kitty.mjs", import.meta.url),
);
const MUX_MARKERS = [
  "TMUX",
  "TMUX_PANE",
  "PI_SUBAGENTURA_TMUX_SOCKET",
  "ZELLIJ",
  "ZELLIJ_SESSION_NAME",
  "ZELLIJ_PANE_ID",
  "HERDR_ENV",
  "HERDR_PANE_ID",
  "HC_TERMINAL_ID",
  "HC_TERMINAL_SOCKET",
  "REX_SESSION",
  "REX_BLOCK",
  "REX_SERVER",
  "TERM_PROGRAM",
  "WEZTERM_PANE",
  "WEZTERM_UNIX_SOCKET",
  "CMUX_SOCKET_PATH",
  "CMUX_WORKSPACE_ID",
  "CMUX_SURFACE_ID",
];
const SCRIPT =
  `export const meta = { name: "kitty-launch", description: "d" };\n` +
  `try { return await agent("inspect"); } ` +
  `catch (error) { return "failed: " + (error instanceof Error ? error.message : String(error)); }`;

let dir: string;
let statePath: string;

interface FakeWindow {
  id: number;
  received?: Array<{ text?: string; keys?: string[] }>;
}

function childWindow(): FakeWindow | undefined {
  const state = JSON.parse(readFileSync(statePath, "utf8")) as {
    osWindows: Array<{ tabs: Array<{ windows: FakeWindow[] }> }>;
  };
  return state.osWindows
    .flatMap((os) => os.tabs.flatMap((tab) => tab.windows))
    .find((window) => window.id === 10);
}

function result(output: string): SubagentResult {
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

async function runWorkflow(faults: Array<Record<string, unknown>>) {
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  writeFileSync(statePath, JSON.stringify({ ...state, faults }));
  const tools: Array<{ name: string; execute: (...args: unknown[]) => any }> =
    [];
  const pi = {
    registerTool: vi.fn((tool) => tools.push(tool)),
    registerCommand: vi.fn(),
    sendMessage: vi.fn(),
  };
  const context = createTestSessionScope({
    id: 1,
    generation: 1,
    lifecycle: "started",
    pi: pi as never,
    ui: { notify: vi.fn(), setStatus: vi.fn(), setWidget: vi.fn() } as never,
    sessionManager: { getSessionId: () => "kitty-workflow-parent" },
    parentStreaming: false,
    inProcessJobs: new Map(),
    interactiveStates: new Map(),
    telemetry: createTelemetrySession(false),
  });
  registerWorkflowTool(pi as never, context);
  const tool = tools.find((entry) => entry.name === "workflow")!;
  const output = await tool.execute(
    "kitty-workflow",
    { script: SCRIPT, async: false },
    undefined,
    vi.fn(),
    { cwd: dir, modelRegistry: {} },
  );
  return { text: String(output.content[0]?.text ?? ""), context };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kitty-workflow-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  symlinkSync(helper, join(bin, "kitty"));
  writeStubPi(bin);
  writeFileSync(join(dir, "kitty.sock"), "");
  const server = `unix:${join(dir, "kitty.sock")}`;
  statePath = join(dir, "state.json");
  writeFileSync(
    statePath,
    JSON.stringify({
      to: server,
      nextWindowId: 10,
      nextTabId: 10,
      osWindows: [
        {
          id: 1,
          is_focused: true,
          tabs: [
            {
              id: 1,
              is_active: true,
              windows: [{ id: 3, pid: process.pid, is_active: true }],
            },
          ],
        },
      ],
    }),
  );
  for (const marker of MUX_MARKERS) vi.stubEnv(marker, undefined);
  vi.stubEnv(
    "PATH",
    [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
  );
  vi.stubEnv("FAKE_KITTY_STATE", statePath);
  vi.stubEnv("KITTY_WINDOW_ID", "3");
  vi.stubEnv("KITTY_LISTEN_ON", server);
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", dir);
  mockAwaitInteractiveResult.mockResolvedValue(result("kitty child output"));
  mockStartSubagentJob.mockRejectedValue(new Error("in-process runner"));
});

afterEach(async () => {
  await waitForFakeKittyShells(dir);
  workflowJobRegistry.clear();
  clearSessionScopes();
  __resetMuxInstances();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("kitty workflow launch submission", () => {
  it("never runs the task in-process when kitty withholds the Enter reply", async () => {
    const { text } = await runWorkflow([
      { sub: "send-key", afterEffect: true, delayMs: 4_000 },
    ]);
    expect(text).toContain("kitty child output");
    expect(mockAwaitInteractiveResult).toHaveBeenCalledOnce();
    expect(mockStartSubagentJob).not.toHaveBeenCalled();
    expect(childWindow()?.received?.at(-1)).toEqual({ keys: ["enter"] });
  }, 30_000);

  it("never runs the task in-process when the submission cannot be confirmed", async () => {
    mockRename.mockRejectedValueOnce(
      Object.assign(new Error("EACCES"), { code: "EACCES" }),
    );
    const { text } = await runWorkflow([{ sub: "send-key", drop: true }]);
    expect(text).toContain(
      "failed: kitty could not confirm whether the child started",
    );
    expect(mockAwaitInteractiveResult).not.toHaveBeenCalled();
    expect(mockStartSubagentJob).not.toHaveBeenCalled();
    expect(childWindow()).toBeUndefined();
  }, 30_000);

  it("falls back in-process only after the undelivered command is fenced", async () => {
    const { text } = await runWorkflow([{ sub: "send-key", drop: true }]);
    expect(mockStartSubagentJob).toHaveBeenCalledOnce();
    expect(text).toContain("failed: in-process runner");
    expect(mockAwaitInteractiveResult).not.toHaveBeenCalled();
    expect(childWindow()).toBeUndefined();
    const [typed] = JSON.parse(
      readFileSync(join(dir, "calls.ndjson"), "utf8")
        .trim()
        .split("\n")
        .filter((line) => line.includes('"send-text"'))[0]!,
    ).stdin.split("\n");
    expect(existsSync(typedMarkerDir(typed))).toBe(false);
  }, 30_000);
});
