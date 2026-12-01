import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  nodeManifestPath,
  readLineageManifest,
  resolveLineageStorePathsSync,
} from "../src/interactive-lineage";
import {
  cancelInteractiveDescendantByState,
  type InteractiveSubagentState,
} from "../src/interactive-tmux";
import { registerWorkflowTool } from "../src/workflow-tool";
import { zeroUsage } from "../src/usage";
import { createRootSpawnTreeContext } from "../src/spawn-tree-context";
import { clearSessionScopes } from "../src/session-scope";
import { createTestSessionScope } from "./session-scope-fixture";

const parentBlock = "block:01234567-89ab-cdef-0123-456789abcdef";
const childBlock = "block:11234567-89ab-cdef-0123-456789abcdef";
const sessionId = "session:01234567-89ab-cdef-0123-456789abcdef";
const server = "unix:///tmp/rex-pending-workflow.sock";
const cliHelp =
  "--json --cwd --label --keep-open --shell --focus --split --block --session --trim enter";
const rootId = "rex-pending-workflow-fixture";

const { fake, startSubagentJob } = vi.hoisted(() => ({
  fake: {
    calls: [] as { args: string[] }[],
    releaseSendKey: undefined as ((error?: Error | null) => void) | undefined,
    childCreated: false,
    rejectSendKeyOnClose: false,
    rejectSendKey: false,
  },
  startSubagentJob: vi.fn(),
}));

vi.mock("../src/multiplexer-current-context", () => ({
  resolveCurrentMuxContext: vi.fn(() => ({ kind: "absent" })),
  resolveCurrentMuxContextAsync: vi.fn(async () => ({
    kind: "ready",
    target: { mux: "rex", paneId: parentBlock, session: sessionId, server },
  })),
}));
vi.mock("../src/helpers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/helpers")>()),
  startSubagentJob,
}));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const blocks = () => ({
    blocks: [
      { block_id: parentBlock },
      ...(fake.childCreated ? [{ block_id: childBlock }] : []),
    ],
  });
  const close = () => {
    fake.childCreated = false;
    if (fake.rejectSendKeyOnClose)
      fake.releaseSendKey?.(new Error("Rex close rejected pending send-key"));
  };
  return {
    ...actual,
    execFileSync: (file: string, args: string[]) => {
      if (file === "/bin/sh") return "rex";
      if (args[0] === "help") return cliHelp;
      if (args.includes("whoami"))
        return JSON.stringify({
          endpoint: server,
          session_id: sessionId,
          block_id: parentBlock,
        });
      if (args.includes("ls")) return JSON.stringify(blocks());
      if (args.includes("close")) {
        fake.calls.push({ args: [...args] });
        close();
        return "";
      }
      throw new Error(`Unexpected synchronous Rex command: ${args.join(" ")}`);
    },
    execFile: (
      _file: string,
      args: string[],
      _options: unknown,
      callback: (error: Error | null, stdout: string, stderr?: string) => void,
    ) => {
      fake.calls.push({ args: [...args] });
      if (args.includes("help")) return callback(null, cliHelp, "");
      if (args.includes("whoami"))
        return callback(
          null,
          JSON.stringify({
            endpoint: server,
            session_id: sessionId,
            block_id: parentBlock,
          }),
          "",
        );
      if (args.includes("ls"))
        return callback(null, JSON.stringify(blocks()), "");
      if (args.includes("run")) {
        fake.childCreated = true;
        return callback(null, JSON.stringify({ block_ids: [childBlock] }), "");
      }
      if (args.includes("send-key")) {
        if (fake.rejectSendKey)
          return callback(new Error("Rex command failed"), "", "");
        fake.releaseSendKey = (error = null) => {
          fake.releaseSendKey = undefined;
          callback(error, "", "");
        };
        return;
      }
      if (args.includes("close")) close();
      else if (!args.includes("send"))
        throw new Error(
          `Unexpected asynchronous Rex command: ${args.join(" ")}`,
        );
      callback(null, "", "");
    },
  };
});

const startFallback = vi.fn(() => true);
const scratch: string[] = [];
let originalEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  fake.calls = [];
  fake.releaseSendKey = undefined;
  fake.childCreated = false;
  fake.rejectSendKeyOnClose = false;
  fake.rejectSendKey = false;
  startSubagentJob.mockReset();
  startFallback.mockClear();
  startSubagentJob.mockResolvedValue({
    jobId: "fallback-child",
    jobPromise: Promise.resolve({
      isError: false,
      output: "in-process fallback result",
      usage: zeroUsage(),
    }),
    liveStatus: { turn: 0, output: "", usage: zeroUsage() },
    session: { abort: vi.fn() },
    modelLabel: "test/model",
    start: startFallback,
  });
  originalEnv = { ...process.env };
  for (const key of [
    "TERM_PROGRAM",
    "TMUX",
    "TMUX_PANE",
    "ZELLIJ",
    "ZELLIJ_SESSION_NAME",
    "WEZTERM_PANE",
    "WEZTERM_UNIX_SOCKET",
    "HERDR_ENV",
    "HERDR_SOCKET_PATH",
    "HERDR_PANE_ID",
    "HC_TERMINAL_ID",
    "HC_TERMINAL_SOCKET",
    "CMUX_SURFACE_ID",
    "CMUX_WORKSPACE_ID",
    "CMUX_SOCKET_PATH",
  ])
    delete process.env[key];
  process.env.REX_SESSION = sessionId;
  process.env.REX_BLOCK = parentBlock;
  process.env.REX_SERVER = server;
});

afterEach(() => {
  process.env = originalEnv;
  clearSessionScopes();
  vi.restoreAllMocks();
  for (const dir of scratch.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const script = `export const meta = { name: "rex-pending", description: "d" };\nreturn await agent("Only run this task once", { label: "pending" });`;

function startWorkflow() {
  const cwd = mkdtempSync(join(tmpdir(), "rex-pending-workflow-"));
  scratch.push(cwd);
  process.env.PI_CODING_AGENT_SESSION_DIR = cwd;
  const pi = { registerTool: vi.fn() };
  const scope = createTestSessionScope({
    pi: pi as never,
    cwd,
    spawnTreeContext: createRootSpawnTreeContext(rootId, cwd),
  });
  type RegisteredTool = Parameters<ExtensionAPI["registerTool"]>[0];
  const tools: RegisteredTool[] = [];
  pi.registerTool.mockImplementation((tool: RegisteredTool) =>
    tools.push(tool),
  );
  registerWorkflowTool(pi as unknown as ExtensionAPI, scope);
  const workflow = tools.find((tool) => tool.name === "workflow");
  if (!workflow) throw new Error("workflow tool was not registered");
  const abort = new AbortController();
  return {
    cwd,
    scope,
    abort,
    result: workflow.execute(
      "rex-pending-call",
      { script, async: false },
      abort.signal,
      vi.fn(),
      { cwd, modelRegistry: {} } as unknown as Parameters<
        typeof workflow.execute
      >[4],
    ),
  };
}

async function pendingDescendant(
  cwd: string,
): Promise<InteractiveSubagentState> {
  const { nodesDir } = resolveLineageStorePathsSync(cwd, rootId);
  const [file] = readdirSync(nodesDir);
  if (!file) throw new Error("lineage manifest not found");
  const id = file.slice(0, -".json".length);
  const manifest = await readLineageManifest(nodeManifestPath(nodesDir, id));
  return {
    id: manifest.agentId,
    name: manifest.name,
    task: manifest.taskPreview,
    paneId: manifest.pane.paneId,
    mux: "rex",
    muxSession: manifest.pane.muxSession,
    muxServer: manifest.pane.muxServer,
    cwd: manifest.cwd,
    startedAt: Date.parse(manifest.startedAt),
    status: "running",
    parentSessionId: manifest.ownerSessionId,
    attachCommand: "attach",
    selectPaneCommand: "focus",
    launchScriptFile: "unknown",
    artifactDir: manifest.artifactDir!,
    sessionFile: manifest.childSessionFile!,
  } as InteractiveSubagentState;
}

async function beginPendingLaunch() {
  const { cwd, scope, abort, result } = startWorkflow();
  try {
    await vi.waitFor(() => expect(fake.releaseSendKey).toBeTypeOf("function"), {
      timeout: 4_000,
    });
    const state = await pendingDescendant(cwd);
    expect(scope.interactiveStates.has(state.id)).toBe(false);
    return { scope, abort, result, state };
  } catch (error) {
    abort.abort();
    fake.releaseSendKey?.();
    await result.catch(() => {
      // Preserve the fixture failure instead of the teardown abort.
    });
    throw error;
  }
}

function expectRexCounts() {
  expect(fake.calls.filter((call) => call.args.includes("run"))).toHaveLength(
    1,
  );
  expect(
    fake.calls.filter(
      (call) => call.args.includes("send") && !call.args.includes("send-key"),
    ),
  ).toHaveLength(1);
  expect(
    fake.calls.filter((call) => call.args.includes("send-key")),
  ).toHaveLength(1);
}

describe("Rex pending workflow cancellation regression", () => {
  it.each([
    "confirmed acknowledgement",
    "close-induced command rejection",
  ] as const)(
    "cancels the pending workflow child without fallback after %s",
    async (mode) => {
      const pending = await beginPendingLaunch();
      try {
        fake.rejectSendKeyOnClose = mode === "close-induced command rejection";
        await cancelInteractiveDescendantByState(pending.state);
        if (mode !== "close-induced command rejection") {
          fake.releaseSendKey?.();
        }
        const result = await pending.result;
        const fallbackObservation = startSubagentJob.mock.calls.map(
          ([params]) => ({
            task: params.task,
            signalAborted: params.signal?.aborted,
          }),
        );
        expect
          .soft(
            result.details,
            `Fallback observations: ${JSON.stringify(fallbackObservation)}`,
          )
          .toMatchObject({
            status: "done",
            agentsSpawned: 1,
            cancelledCount: 1,
            errorCount: 0,
          });
        expect.soft(startSubagentJob).not.toHaveBeenCalled();
        expect.soft(startFallback).not.toHaveBeenCalled();
        expect(pending.abort.signal.aborted).toBe(false);
        expect(pending.scope.interactiveStates.has(pending.state.id)).toBe(
          false,
        );
        expectRexCounts();
        expect(
          fake.calls.filter((call) => call.args.includes("close")),
        ).toEqual([
          {
            args: [
              "--autostart=false",
              "--server",
              server,
              "block",
              "close",
              childBlock,
              "--session",
              sessionId,
            ],
          },
        ]);
      } finally {
        fake.releaseSendKey?.();
        await pending.result;
      }
    },
  );

  it("still falls back once after an ordinary Rex submission failure", async () => {
    fake.rejectSendKey = true;
    const pending = startWorkflow();
    try {
      const result = await pending.result;
      expect(result.details).toMatchObject({
        status: "done",
        agentsSpawned: 1,
        cancelledCount: 0,
        errorCount: 0,
      });
      expect(startSubagentJob).toHaveBeenCalledOnce();
      expect(startFallback).toHaveBeenCalledOnce();
      expect(pending.abort.signal.aborted).toBe(false);
      expectRexCounts();
      expect(
        fake.calls.filter((call) => call.args.includes("close")),
      ).toHaveLength(1);
    } finally {
      fake.releaseSendKey?.();
      await pending.result;
    }
  });
});
