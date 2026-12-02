import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  nodeManifestPath,
  readLineageManifest,
  resolveLineageStorePathsSync,
} from "../src/interactive-lineage";
import { cancelInteractiveDescendantByState } from "../src/interactive-tmux";
import { __setTmuxMultiplexer } from "../src/multiplexer";
import { UnconfirmedPaneStopError } from "../src/multiplexer-contracts";
import { clearSessionScopes } from "../src/session-scope";
import { createRootSpawnTreeContext } from "../src/spawn-tree-context";
import { zeroUsage } from "../src/usage";
import { registerWorkflowTool } from "../src/workflow-tool";
import { createTestSessionScope } from "./session-scope-fixture";

const { startSubagentJob } = vi.hoisted(() => ({ startSubagentJob: vi.fn() }));
vi.mock("../src/helpers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/helpers")>()),
  startSubagentJob,
}));
vi.mock("../src/multiplexer-current-context", () => ({
  resolveCurrentMuxContext: vi.fn(() => ({ kind: "absent" })),
  resolveCurrentMuxContextAsync: vi.fn(async () => ({ kind: "absent" })),
}));

const ROOT_ID = "pending-launch-fixture";
const WORKFLOW_SCRIPT = `
export const meta = {name: "pending-launch", description: "fixture"};
return await agent("Only run this task once", { label: "pending" });
`;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pending-interactive-launch-"));
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", dir);
  vi.stubEnv("PI_SUBAGENTURA_TMUX_SOCKET", undefined);
  startSubagentJob.mockReset();
  startSubagentJob.mockResolvedValue({
    jobId: "fallback-fixture",
    jobPromise: Promise.resolve({
      isError: false,
      output: "in-process fallback result",
      usage: zeroUsage(),
    }),
    liveStatus: { turn: 0, output: "", usage: zeroUsage() },
    session: { abort: vi.fn() },
    modelLabel: "fixture",
    thinkingLevel: "medium",
    start: vi.fn(() => true),
  });
});

afterEach(() => {
  __setTmuxMultiplexer(undefined);
  clearSessionScopes();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function startWorkflow(script = WORKFLOW_SCRIPT) {
  const registerTool = vi.fn();
  const pi = { registerTool } as unknown as ExtensionAPI;
  const scope = createTestSessionScope({
    pi,
    cwd: dir,
    spawnTreeContext: createRootSpawnTreeContext(ROOT_ID, dir),
  });
  registerWorkflowTool(pi, scope);
  const tool = registerTool.mock.calls.find(
    ([t]) => t.name === "workflow",
  )?.[0];
  if (!tool) throw new Error("Workflow tool not registered");
  const abort = new AbortController();
  return {
    scope,
    abort,
    result: tool.execute(
      "pending-call",
      { script, async: false },
      abort.signal,
      vi.fn(),
      { cwd: dir, modelRegistry: {} },
    ),
  };
}

function fakeMux() {
  const pane = { paneId: "%101", session: "fixture", server: "/fixture.sock" };
  const ack = Promise.withResolvers<void>();
  const sent = Promise.withResolvers<void>();
  const killPane = vi.fn();
  const closeLaunchPane = vi.fn(
    async (_pane: typeof pane, guard?: () => void) => guard?.(),
  );
  const sendLaunchCommand = vi.fn(
    async (
      _paneId: string,
      _text: string,
      _server: string,
      _guard: () => void,
    ) => {
      sent.resolve();
      await ack.promise;
    },
  );
  __setTmuxMultiplexer({
    name: "tmux",
    isAvailable: () => true,
    createPane: async () => pane,
    getPaneLiveness: () => "alive",
    killPane,
    closeLaunchPane,
    buildAttachCommands: () => ({
      attachCommand: "attach",
      focusCommand: "focus",
    }),
    sendLaunchCommand,
  } as never);
  return { ack, sent, pane, killPane, closeLaunchPane, sendLaunchCommand };
}

async function pendingDescendant() {
  const { nodesDir } = resolveLineageStorePathsSync(dir, ROOT_ID);
  const [file] = readdirSync(nodesDir);
  expect(file).toMatch(/\.json$/);
  const id = file!.slice(0, -".json".length);
  const manifest = await readLineageManifest(nodeManifestPath(nodesDir, id));
  return {
    id: manifest.agentId,
    name: manifest.name,
    task: manifest.taskPreview,
    paneId: manifest.pane.paneId,
    mux: "tmux" as const,
    muxSession: manifest.pane.muxSession,
    muxServer: manifest.pane.muxServer,
    cwd: manifest.cwd,
    startedAt: Date.parse(manifest.startedAt),
    status: "running" as const,
    parentSessionId: manifest.ownerSessionId,
    attachCommand: "attach",
    selectPaneCommand: "focus",
    launchScriptFile: "unknown",
    artifactDir: manifest.artifactDir!,
    sessionFile: manifest.childSessionFile!,
  };
}

it.each(["acknowledged", "close-induced rejection"])(
  "cancels a pending workflow child without fallback after %s",
  async (ackOutcome) => {
    const { ack, sent, pane, killPane, closeLaunchPane, sendLaunchCommand } =
      fakeMux();
    const { abort, scope, result } = startWorkflow();
    try {
      await sent.promise;
      const state = await pendingDescendant();
      expect(scope.interactiveStates.has(state.id)).toBe(false);
      await cancelInteractiveDescendantByState(state);
      if (ackOutcome === "close-induced rejection") {
        ack.reject(new Error("child closed while awaiting submission reply"));
      } else {
        ack.resolve();
      }
      const workflow = await result;
      expect(startSubagentJob).not.toHaveBeenCalled();
      expect(workflow.details).toMatchObject({
        status: "done",
        agentsSpawned: 1,
        cancelledCount: 1,
        errorCount: 0,
      });
      expect(abort.signal.aborted).toBe(false);
      expect(scope.interactiveStates.has(state.id)).toBe(false);
      expect(sendLaunchCommand).toHaveBeenCalledOnce();
      expect(closeLaunchPane).toHaveBeenCalledExactlyOnceWith(
        pane,
        expect.any(Function),
      );
      expect(closeLaunchPane.mock.calls[0]?.[0]).toBe(pane);
      expect(killPane).not.toHaveBeenCalled();
    } finally {
      ack.resolve();
      await result;
    }
  },
);

it("still falls back once after an ordinary submission failure", async () => {
  const { ack, sent, pane, closeLaunchPane, sendLaunchCommand } = fakeMux();
  const { result } = startWorkflow();
  try {
    await sent.promise;
    ack.reject(new Error("ordinary backend submission failure"));
    expect((await result).details).toMatchObject({
      status: "done",
      agentsSpawned: 1,
      cancelledCount: 0,
      errorCount: 0,
    });
    expect(startSubagentJob).toHaveBeenCalledOnce();
    expect(sendLaunchCommand).toHaveBeenCalledOnce();
    expect(closeLaunchPane).toHaveBeenCalledExactlyOnceWith(pane, undefined);
  } finally {
    ack.resolve();
    await result;
  }
});

it("keeps the original authority when an explicit pending stop is rejected", async () => {
  const { ack, sent, pane, killPane, closeLaunchPane } = fakeMux();
  closeLaunchPane.mockRejectedValueOnce(new Error("stop rejected"));
  const { scope, result } = startWorkflow();
  try {
    await sent.promise;
    const state = await pendingDescendant();
    await expect(cancelInteractiveDescendantByState(state)).rejects.toThrow(
      "stop rejected",
    );
    expect(state.status).toBe("running");
    expect(existsSync(join(state.artifactDir, ".cancelled"))).toBe(false);
    expect(await pendingDescendant()).toMatchObject({ id: state.id });
    expect(scope.interactiveStates.has(state.id)).toBe(false);
    ack.reject(new Error("submission failed"));
    expect((await result).details).toMatchObject({ status: "error" });
    expect(closeLaunchPane).toHaveBeenCalledExactlyOnceWith(
      pane,
      expect.any(Function),
    );
    expect(await pendingDescendant()).toMatchObject({ id: state.id });
    await cancelInteractiveDescendantByState(state);
    expect(startSubagentJob).not.toHaveBeenCalled();
    expect(
      closeLaunchPane.mock.calls.map(([target]) => target === pane),
    ).toEqual([true, true]);
    expect(killPane).not.toHaveBeenCalled();
  } finally {
    ack.resolve();
    await result;
  }
});

it("keeps a marker-only launch tracked without stopping a possible replacement", async () => {
  const { ack, sent, killPane, closeLaunchPane } = fakeMux();
  const { scope, result } = startWorkflow();
  try {
    await sent.promise;
    const state = await pendingDescendant();
    writeFileSync(join(state.artifactDir, ".cancelled"), "", { mode: 0o600 });
    ack.reject(new Error("could not reach the launched child"));
    expect((await result).details).toMatchObject({
      cancelledCount: 1,
      errorCount: 0,
    });
    expect(await pendingDescendant()).toMatchObject({ id: state.id });
    expect(scope.interactiveStates.has(state.id)).toBe(false);
    await expect(cancelInteractiveDescendantByState(state)).rejects.toThrow(
      "pane stop unconfirmed",
    );
    expect(startSubagentJob).not.toHaveBeenCalled();
    expect(closeLaunchPane).not.toHaveBeenCalled();
    expect(killPane).not.toHaveBeenCalled();
  } finally {
    ack.resolve();
    await result;
  }
});

it("waits for confirmation while an independent peer continues", async () => {
  const { ack, sent, pane, closeLaunchPane } = fakeMux();
  const finishClose = Promise.withResolvers<void>();
  const beganClose = Promise.withResolvers<void>();
  closeLaunchPane.mockImplementationOnce(async () => {
    beganClose.resolve();
    ack.reject(new Error("stop interrupted the reply"));
    await finishClose.promise;
  });
  const script = `
    export const meta = { name: "pending-with-peer", description: "fixture" };
    const child = agent("Only run this task once", { label: "pending" });
    const peer = agent("Independent peer", { isolation: "in-process" });
    return await Promise.all([child, peer]);
  `;
  const { result, abort } = startWorkflow(script);
  const settled = vi.fn();
  void result.then(settled);
  try {
    await sent.promise;
    const state = await pendingDescendant();
    const stop = cancelInteractiveDescendantByState(state);
    await beganClose.promise;
    const duplicate = cancelInteractiveDescendantByState(state);
    await vi.waitFor(() => expect(startSubagentJob).toHaveBeenCalledOnce());
    expect(startSubagentJob).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ task: "Independent peer" }),
    );
    expect(settled).not.toHaveBeenCalled();
    expect(abort.signal.aborted).toBe(false);
    finishClose.resolve();
    await Promise.all([stop, duplicate]);
    expect((await result).details).toMatchObject({
      status: "done",
      agentsSpawned: 2,
      cancelledCount: 1,
      errorCount: 0,
    });
    expect(startSubagentJob).toHaveBeenCalledOnce();
    expect(closeLaunchPane).toHaveBeenCalledExactlyOnceWith(
      pane,
      expect.any(Function),
    );
  } finally {
    finishClose.resolve();
    ack.resolve();
    await result;
  }
});

it.each(["split Enter", "whole command"] as const)(
  "fences %s before the supervisor close reply",
  async (kind) => {
    const { ack, sent, closeLaunchPane, sendLaunchCommand } = fakeMux();
    const finishClose = Promise.withResolvers<void>();
    const checked = Promise.withResolvers<void>();
    const dispatch = vi.fn();
    closeLaunchPane.mockImplementationOnce(() => finishClose.promise);
    sendLaunchCommand.mockImplementationOnce(
      async (_id, _text, _server, guard) => {
        sent.resolve();
        try {
          await ack.promise;
          guard();
          dispatch(kind);
        } finally {
          checked.resolve();
        }
      },
    );
    const { result } = startWorkflow();
    let stop: ReturnType<typeof cancelInteractiveDescendantByState> | undefined;
    try {
      await sent.promise;
      stop = cancelInteractiveDescendantByState(await pendingDescendant());
      expect(closeLaunchPane).toHaveBeenCalledOnce();
      ack.resolve();
      await checked.promise;
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      ack.resolve();
      finishClose.resolve();
      await stop;
      await result;
    }
    expect((await result).details).toMatchObject({ cancelledCount: 1 });
  },
);

it("does not reuse a retained failed stop after the owning generation changes", async () => {
  const { ack, sent, closeLaunchPane, killPane } = fakeMux();
  closeLaunchPane.mockRejectedValueOnce(
    new Error("stop refused before dispatch"),
  );
  const { scope, result } = startWorkflow();
  try {
    await sent.promise;
    const stale = await pendingDescendant();
    await expect(cancelInteractiveDescendantByState(stale)).rejects.toThrow(
      "stop refused",
    );
    ack.reject(new Error("submission failed"));
    await result;
    scope.generation++;
    await expect(cancelInteractiveDescendantByState(stale)).rejects.toThrow(
      /owner|generation|unverified/i,
    );
    expect(closeLaunchPane).toHaveBeenCalledOnce();
    expect(killPane).not.toHaveBeenCalled();
    expect(existsSync(join(stale.artifactDir, ".pending-launch"))).toBe(true);
  } finally {
    ack.resolve();
    await result;
  }
});

it("rechecks the owner after close preflight and before the mux mutation", async () => {
  const { ack, sent, closeLaunchPane, killPane } = fakeMux();
  const preflight = Promise.withResolvers<void>();
  const mutate = vi.fn();
  closeLaunchPane.mockImplementationOnce(async (_pane, guard) => {
    await preflight.promise;
    guard?.();
    mutate();
  });
  const { scope, result } = startWorkflow();
  try {
    await sent.promise;
    const stop = cancelInteractiveDescendantByState(await pendingDescendant());
    const rejected = expect(stop).rejects.toThrow(/owner|generation/i);
    scope.generation++;
    preflight.resolve();
    ack.resolve();
    await rejected;
    expect(mutate).not.toHaveBeenCalled();
    expect(killPane).not.toHaveBeenCalled();
    expect(startSubagentJob).not.toHaveBeenCalled();
  } finally {
    preflight.resolve();
    ack.resolve();
    await result;
  }
});

it("does not repeat a close when its acknowledgement was lost", async () => {
  const { ack, sent, pane, closeLaunchPane } = fakeMux();
  closeLaunchPane.mockRejectedValueOnce(
    new UnconfirmedPaneStopError("lost close acknowledgement"),
  );
  const { result } = startWorkflow();
  try {
    await sent.promise;
    const state = await pendingDescendant();
    await expect(cancelInteractiveDescendantByState(state)).rejects.toThrow(
      "lost close acknowledgement",
    );
    ack.reject(new Error("original pane may have closed"));
    expect((await result).details).toMatchObject({ status: "error" });
    expect(await pendingDescendant()).toMatchObject({ id: state.id });
    await expect(cancelInteractiveDescendantByState(state)).rejects.toThrow(
      "lost close acknowledgement",
    );
    expect(closeLaunchPane).toHaveBeenCalledExactlyOnceWith(
      pane,
      expect.any(Function),
    );
    expect(startSubagentJob).not.toHaveBeenCalled();
    expect(existsSync(join(state.artifactDir, ".cancelled"))).toBe(false);
  } finally {
    ack.resolve();
    await result;
  }
});
