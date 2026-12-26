import {
  appendEvent,
  appendCompletionEvent,
  artifactPath,
} from "../src/artifact";
import { dirname } from "node:path";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  installFakeKitty,
  fakeKittyCalls,
} from "./fake-kitty-fixture";
import { createTestSessionScope } from "./session-scope-fixture";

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

async function runWorkflow(
  faults: Array<Record<string, unknown>>,
  durable = false,
) {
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
    {
      script: durable
        ? SCRIPT.replace(
            'agent("inspect")',
            'agent("inspect",{id:"one",isolation:"process"})',
          )
        : SCRIPT,
      async: false,
      ...(durable ? { checkpointId: "kitty-test" } : {}),
    },
    undefined,
    vi.fn(),
    {
      cwd: dir,
      modelRegistry: {},
      ...(durable
        ? {
            model: { provider: "test", id: "model" },
            sessionManager: { getSessionId: () => "kitty-workflow-parent" },
          }
        : {}),
    },
  );
  return { text: String(output.content[0]?.text ?? ""), context };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kitty-workflow-"));
  const { bin, server, statePath: path } = installFakeKitty(dir);
  statePath = path;
  writeStubPi(bin);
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
    const typed = fakeKittyCalls(dir).find(
      (call) => call.argv[3] === "send-text",
    )!.stdin;
    expect(existsSync(typedMarkerDir(typed))).toBe(false);
  }, 30_000);
});

it("launches a checkpoint child once and writes the recorded nonce before Pi", async () => {
  vi.stubEnv("HOME", dir);
  const { text } = await runWorkflow([], true);
  expect(text).toContain("kitty child output");
  await waitForFakeKittyShells(dir);
  const state = mockAwaitInteractiveResult.mock.calls[0][0];
  const proof = readFileSync(
    join(state.artifactDir, ".workflow-started"),
    "utf8",
  ).trim();
  expect(proof).toMatch(/^[a-f0-9-]{36} [0-9]+ .+$/);
  expect(mockStartSubagentJob).not.toHaveBeenCalled();
}, 30000);

it("recovers the fake terminal output after the first parent loses its result", async () => {
  vi.stubEnv("HOME", dir);
  mockAwaitInteractiveResult.mockRejectedValueOnce(
    new Error("parent interrupted"),
  );
  expect((await runWorkflow([], true)).text).toContain("parent interrupted");
  await waitForFakeKittyShells(dir);
  const state = mockAwaitInteractiveResult.mock.calls[0][0];
  const art = artifactPath(dirname(state.artifactDir), state.id);
  writeFileSync(art.statusFile, "");
  appendEvent(art, {
    version: 2,
    eventId: "first",
    turnId: "original",
    ts: 1,
    type: "turn_started",
    status: "running",
  });
  appendCompletionEvent(art, {
    turnId: "original",
    outcome: "done",
    source: "agent_settled",
    capturedOutput: "recovered output",
  });
  workflowJobRegistry.clear();
  clearSessionScopes();
  const previous = fakeKittyCalls(dir).length;
  expect((await runWorkflow([], true)).text).toContain("recovered output");
  expect(mockAwaitInteractiveResult).toHaveBeenCalledTimes(1);
  expect(mockStartSubagentJob).not.toHaveBeenCalled();
  expect(fakeKittyCalls(dir)).toHaveLength(previous);
}, 30000);
