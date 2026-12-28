import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  cleanupOldArtifacts,
  loadInteractiveStates,
  saveInteractiveStates,
  type InteractiveSubagentPersistedStateV2,
} from "../src/artifact";
import { rehydrateInteractiveSubagents } from "../src/rehydrate";
import {
  cancelInteractiveDescendantByState,
  InteractiveLaunchCancelledError,
  launchInteractiveSubagent,
} from "../src/interactive-tmux";
import { hasPendingLaunchFence } from "../src/pending-launch-fence";
import { __setTmuxMultiplexer } from "../src/multiplexer";
import {
  type Multiplexer,
  UnconfirmedPaneAllocationError,
} from "../src/multiplexer-contracts";
import { clearSessionScopes } from "../src/session-scope";
import { parseSpawnTreeContext } from "../src/spawn-tree-context";
import { createTestSessionScope } from "./session-scope-fixture";

const { fenceWriteFailure, afterFenceWrite } = vi.hoisted(() => ({
  fenceWriteFailure: { value: false },
  afterFenceWrite: {
    value: undefined as ((artifactDir: string) => void) | undefined,
  },
}));
vi.mock("../src/pending-launch-fence", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/pending-launch-fence")>();
  return {
    ...actual,
    writePendingLaunchFence: async (
      ...args: Parameters<typeof actual.writePendingLaunchFence>
    ) => {
      if (fenceWriteFailure.value)
        throw new Error("fixture fence write failed");
      await actual.writePendingLaunchFence(...args);
      afterFenceWrite.value?.(args[0]);
    },
  };
});

const STATE_ID = process.env.PENDING_LAUNCH_STATE_ID ?? "crash-pending-1";
const OWNER_SESSION = "ambiguous-owner";
const FENCE = ".pending-launch";
const CHILD_MODE = process.env.PENDING_LAUNCH_RECOVERY_CHILD === "1";
const PRODUCER_MODE = process.env.PENDING_LAUNCH_PRODUCER === "1";
const STALE_READER_MODE = process.env.PENDING_LAUNCH_STALE_READER === "1";
let dir: string;

beforeEach(() => {
  dir =
    process.env.PENDING_LAUNCH_RECOVERY_DIR ??
    mkdtempSync(join(tmpdir(), "pending-launch-recovery-"));
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", dir);
  vi.stubEnv("PI_SUBAGENTURA_TMUX_SOCKET", undefined);
});

afterEach(() => {
  __setTmuxMultiplexer(undefined);
  fenceWriteFailure.value = false;
  afterFenceWrite.value = undefined;
  clearSessionScopes();
  vi.unstubAllEnvs();
  if (!process.env.PENDING_LAUNCH_RECOVERY_DIR) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makePersistedPendingState(): InteractiveSubagentPersistedStateV2 {
  const artifactDir = join(dir, "artifacts", STATE_ID);
  mkdirSync(artifactDir, { recursive: true });
  saveInteractiveStates(dir, {
    schemaVersion: 2,
    parent: OWNER_SESSION,
    states: {
      [STATE_ID]: {
        id: STATE_ID,
        paneId: "%42",
        windowName: "reused-selector",
        mux: "tmux",
        muxSession: "replacement-session",
        muxServer: "/tmp/replacement.sock",
        artifactDir,
        sessionFile: join(dir, "child-session.jsonl"),
        parentSessionId: OWNER_SESSION,
        eventByteCursor: 0,
        pendingDeliveries: [],
        deliveryReceipts: [],
      },
    },
  });
  // Model the marker written before an asynchronous, send-capable allocation.
  writeFileSync(join(artifactDir, FENCE), "", { mode: 0o600 });
  return {
    id: STATE_ID,
    paneId: "%42",
    windowName: "reused-selector",
    mux: "tmux",
    muxSession: "replacement-session",
    muxServer: "/tmp/replacement.sock",
    artifactDir,
    sessionFile: join(dir, "child-session.jsonl"),
    parentSessionId: OWNER_SESSION,
    eventByteCursor: 0,
    pendingDeliveries: [],
    deliveryReceipts: [],
  };
}

function freshOwner() {
  const scope = createTestSessionScope({
    pi: {} as ExtensionAPI,
    cwd: dir,
    sessionManager: { getSessionId: () => OWNER_SESSION },
  });
  return scope;
}

it("does not let an unacknowledged owner create an orphan during rollback", async () => {
  const launch = makePersistedPendingState();
  const createPane = vi.fn(() => {
    throw new Error("nested allocation");
  });
  __setTmuxMultiplexer({
    name: "tmux",
    isAvailable: () => true,
    createPane,
  } as unknown as Multiplexer);
  const spawnTreeContext = parseSpawnTreeContext({
    schemaVersion: 1,
    role: "descendant",
    rootId: OWNER_SESSION,
    sessionRoot: dir,
    currentAgentId: launch.id,
    artifactDir: launch.artifactDir,
    depth: 1,
    maxDepth: 2,
    maxNodes: 32,
  });
  const scope = freshOwner();
  scope.spawnTreeContext = spawnTreeContext;
  const spawn = () =>
    launchInteractiveSubagent({
      name: "nested",
      task: "nested",
      cwd: dir,
      parentSessionId: OWNER_SESSION,
      sessionScope: scope,
      spawnTreeContext,
      muxPreference: "tmux",
    });
  await expect(spawn()).rejects.toThrow("parent launch is not acknowledged");
  expect(createPane).not.toHaveBeenCalled();
  rmSync(join(launch.artifactDir, FENCE));
  await expect(spawn()).rejects.toThrow("nested allocation");
  expect(createPane).toHaveBeenCalledOnce();
});

it("producer exits during pending ack after the real launch path persists state", async () => {
  if (!PRODUCER_MODE) return;
  const pane = {
    paneId: "%42",
    session: "replacement-session",
    server: "/tmp/replacement.sock",
  };
  const sent = Promise.withResolvers<void>();
  __setTmuxMultiplexer({
    name: "tmux",
    isAvailable: () => true,
    createPane: async () => pane,
    getPaneLiveness: () => "alive",
    killPane: vi.fn(),
    closeLaunchPane: vi.fn(async () => {}),
    buildAttachCommands: () => ({
      attachCommand: "attach",
      focusCommand: "focus",
    }),
    sendLaunchCommand: async () => {
      sent.resolve();
      await new Promise<void>(() => {});
    },
  } as never);
  const scope = freshOwner();
  void launchInteractiveSubagent({
    name: "ambiguous",
    task: "pending first turn",
    cwd: dir,
    parentCwd: dir,
    parentSessionId: OWNER_SESSION,
    sessionScope: scope,
    muxPreference: "tmux",
  }).catch(() => {});
  await sent.promise;
  const states = loadInteractiveStates(dir)?.states ?? {};
  const [state] = Object.values(
    states,
  ) as InteractiveSubagentPersistedStateV2[];
  expect(state).toBeDefined();
  writeFileSync(
    join(dir, "launch-probe.json"),
    JSON.stringify({
      id: state!.id,
      artifactDir: state!.artifactDir,
      markerPresent: existsSync(join(state!.artifactDir, FENCE)),
    }),
  );
});

it("fresh process does not rehydrate or cancel a same-selector replacement", async () => {
  if (CHILD_MODE) {
    const killPane = vi.fn();
    __setTmuxMultiplexer({
      name: "tmux",
      isAvailable: () => true,
      getPaneLiveness: vi.fn(() => "alive"),
      killPane,
      buildAttachCommands: () => ({
        attachCommand: "attach",
        focusCommand: "focus",
      }),
    } as never);
    const scope = freshOwner();
    const result = rehydrateInteractiveSubagents(dir, OWNER_SESSION, [], scope);
    const persisted = loadInteractiveStates(dir)?.states[STATE_ID];
    const recovered = scope.interactiveStates.get(STATE_ID);
    let directCancelRejected = false;
    if (persisted) {
      await expect(
        cancelInteractiveDescendantByState(persisted as never),
      ).rejects.toThrow(
        "Pending launch pane is unverified; no stop was attempted",
      );
      directCancelRejected = true;
    }
    if (recovered) await cancelInteractiveDescendantByState(recovered);
    writeFileSync(
      join(dir, "fresh-process-probe.json"),
      JSON.stringify({
        recovered: result.recovered,
        registered: Boolean(recovered),
        killCount: killPane.mock.calls.length,
        directCancelRejected,
        markerPresent: existsSync(join(persisted?.artifactDir ?? "", FENCE)),
      }),
    );
    return;
  }

  const producerOutput = join(dir, "launch-probe.json");
  execFileSync(
    resolve("node_modules/.bin/vitest"),
    [
      "run",
      "tests/pending-launch-recovery.test.ts",
      "-t",
      "producer exits during pending ack",
    ],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PENDING_LAUNCH_PRODUCER: "1",
        PENDING_LAUNCH_RECOVERY_DIR: dir,
      },
      stdio: "pipe",
    },
  );
  const launch = JSON.parse(readFileSync(producerOutput, "utf8")) as {
    id: string;
    artifactDir: string;
    markerPresent: boolean;
  };
  expect(launch.markerPresent).toBe(true);
  expect(existsSync(join(launch.artifactDir, FENCE))).toBe(true);

  // The writer process has exited. A new Vitest/Node process reads disk only.
  const output = join(dir, "fresh-process-probe.json");
  execFileSync(
    resolve("node_modules/.bin/vitest"),
    [
      "run",
      "tests/pending-launch-recovery.test.ts",
      "-t",
      "fresh process does not rehydrate",
    ],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PENDING_LAUNCH_RECOVERY_CHILD: "1",
        PENDING_LAUNCH_RECOVERY_DIR: dir,
        PENDING_LAUNCH_STATE_ID: launch.id,
      },
      stdio: "pipe",
    },
  );
  const probe = JSON.parse(readFileSync(output, "utf8")) as {
    recovered: number;
    registered: boolean;
    killCount: number;
    markerPresent: boolean;
    directCancelRejected: boolean;
  };
  expect(probe).toEqual({
    recovered: 0,
    registered: false,
    killCount: 0,
    directCancelRejected: true,
    markerPresent: true,
  });
}, 60_000);

it("reclaims a prompt-only artifact when ownership aborts after fencing", async () => {
  const controller = new AbortController();
  let artifactDir: string | undefined;
  const createPane = vi.fn(async () => ({ paneId: "%43", session: "fixture" }));
  const sendLaunchCommand = vi.fn(async () => {});
  __setTmuxMultiplexer({
    name: "tmux",
    isAvailable: () => true,
    createPane,
    getPaneLiveness: () => "alive",
    killPane: vi.fn(),
    buildAttachCommands: () => ({
      attachCommand: "attach",
      focusCommand: "focus",
    }),
    sendLaunchCommand,
  } as never);
  afterFenceWrite.value = (path) => {
    artifactDir = path;
    controller.abort();
  };
  await expect(
    launchInteractiveSubagent({
      name: "owner-abort",
      task: "never reaches pane allocation",
      cwd: dir,
      parentCwd: dir,
      parentSessionId: OWNER_SESSION,
      sessionScope: freshOwner(),
      muxPreference: "tmux",
      signal: controller.signal,
    }),
  ).rejects.toThrow();
  expect(createPane).not.toHaveBeenCalled();
  expect(sendLaunchCommand).not.toHaveBeenCalled();
  expect(artifactDir).toBeDefined();
  const prompt = readdirSync(artifactDir!).find((name) =>
    name.endsWith("-prompt.md"),
  );
  expect(prompt).toBeDefined();
  const old = new Date(Date.now() - 60_000);
  utimesSync(artifactDir!, old, old);
  cleanupOldArtifacts(dirname(artifactDir!), 1_000, { now: Date.now() });
  expect(existsSync(join(artifactDir!, prompt!))).toBe(false);
});

it.each([
  [new Error("preflight failed"), "prove no dispatch"],
  [new InteractiveLaunchCancelledError(), "prove no dispatch"],
  [new Error("allocation rejected"), "retain tracking"],
  [new UnconfirmedPaneAllocationError("lost reply"), "retain tracking"],
] as const)("preserves %s and can %s", async (reason, disposition) => {
  const confirmed = disposition === "prove no dispatch";
  const dispatch = vi.fn();
  const sendLaunchCommand = vi.fn();
  const closeLaunchPane = vi.fn();
  let artifactDir: string | undefined;
  type Allocation = Parameters<Multiplexer["createPane"]>[0];
  __setTmuxMultiplexer({
    name: "tmux",
    isAvailable: () => true,
    createPane: async (opts: Allocation) => {
      await Promise.resolve();
      if (confirmed) opts.allocationNotDispatched?.(reason);
      else dispatch();
      throw reason;
    },
    sendLaunchCommand,
    closeLaunchPane,
  } as never);
  afterFenceWrite.value = (path) => {
    artifactDir = path;
    writeFileSync(join(path, "output.md"), "payload");
  };
  await expect(
    launchInteractiveSubagent({
      name: "pre-dispatch-rejection",
      task: "preflight did not return a pane",
      cwd: dir,
      parentCwd: dir,
      parentSessionId: OWNER_SESSION,
      sessionScope: freshOwner(),
      muxPreference: "tmux",
    }),
  ).rejects.toBe(reason);
  expect(dispatch).toHaveBeenCalledTimes(confirmed ? 0 : 1);
  expect(sendLaunchCommand).not.toHaveBeenCalled();
  expect(closeLaunchPane).not.toHaveBeenCalled();
  expect(hasPendingLaunchFence(artifactDir!)).toBe(true);
  const old = new Date(Date.now() - 60_000);
  utimesSync(artifactDir!, old, old);
  cleanupOldArtifacts(dirname(artifactDir!), 1_000, { now: Date.now() });
  expect(existsSync(join(artifactDir!, "output.md"))).toBe(!confirmed);
  expect(hasPendingLaunchFence(artifactDir!)).toBe(true);
});

it("keeps the fence when an adapter replays proof from another attempt", async () => {
  type Allocation = Parameters<Multiplexer["createPane"]>[0];
  let previousProof: Allocation["allocationNotDispatched"];
  let artifactDir: string | undefined;
  __setTmuxMultiplexer({
    name: "tmux",
    isAvailable: () => true,
    createPane: async (opts: Allocation) => {
      if (previousProof) previousProof(new Error("stale proof"));
      previousProof = opts.allocationNotDispatched;
      throw new Error("no proof for current attempt");
    },
    sendLaunchCommand: vi.fn(),
  } as never);
  afterFenceWrite.value = (path) => {
    artifactDir = path;
    writeFileSync(join(path, "output.md"), "payload");
  };
  const launch = (name: string) =>
    launchInteractiveSubagent({
      name,
      task: name,
      cwd: dir,
      parentCwd: dir,
      parentSessionId: OWNER_SESSION,
      sessionScope: freshOwner(),
      muxPreference: "tmux",
    });
  await expect(launch("first-attempt")).rejects.toThrow(
    "no proof for current attempt",
  );
  await expect(launch("second-attempt")).rejects.toThrow(
    "Pane allocation was not dispatched",
  );
  const old = new Date(Date.now() - 60_000);
  utimesSync(artifactDir!, old, old);
  cleanupOldArtifacts(dirname(artifactDir!), 1_000, { now: Date.now() });
  expect(existsSync(join(artifactDir!, "output.md"))).toBe(true);
  expect(hasPendingLaunchFence(artifactDir!)).toBe(true);
});

it("reclaims confirmed-close artifacts but rejects stale snapshots without a second stop", async () => {
  const pane = {
    paneId: "%47",
    session: "replacement-session",
    server: "/tmp/replacement.sock",
  };
  let persistedSnapshot: InteractiveSubagentPersistedStateV2 | undefined;
  const closeLaunchPane = vi.fn(async () => {});
  const killPane = vi.fn();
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
    sendLaunchCommand: async () => {
      const states = loadInteractiveStates(dir)?.states ?? {};
      [persistedSnapshot] = Object.values(
        states,
      ) as InteractiveSubagentPersistedStateV2[];
      expect(persistedSnapshot).toBeDefined();
      writeFileSync(
        join(persistedSnapshot!.artifactDir, "output.md"),
        "partial payload",
      );
      throw new Error("ordinary submission rejection");
    },
  } as never);
  await expect(
    launchInteractiveSubagent({
      name: "confirmed-close",
      task: "submission rejected",
      cwd: dir,
      parentCwd: dir,
      parentSessionId: OWNER_SESSION,
      sessionScope: freshOwner(),
      muxPreference: "tmux",
    }),
  ).rejects.toThrow("ordinary submission rejection");
  expect(persistedSnapshot).toBeDefined();
  expect(closeLaunchPane).toHaveBeenCalledOnce();
  expect(killPane).not.toHaveBeenCalled();
  expect(
    (loadInteractiveStates(dir)?.states ?? {})[persistedSnapshot!.id],
  ).toBeUndefined();
  const old = new Date(Date.now() - 60_000);
  utimesSync(persistedSnapshot!.artifactDir, old, old);
  cleanupOldArtifacts(dirname(persistedSnapshot!.artifactDir), 1_000, {
    now: Date.now(),
  });
  expect(existsSync(join(persistedSnapshot!.artifactDir, "output.md"))).toBe(
    false,
  );
  expect(hasPendingLaunchFence(persistedSnapshot!.artifactDir)).toBe(true);
  await expect(
    cancelInteractiveDescendantByState(persistedSnapshot as never),
  ).rejects.toThrow("Pending launch pane is unverified; no stop was attempted");
  expect(closeLaunchPane).toHaveBeenCalledOnce();
  expect(killPane).not.toHaveBeenCalled();
  expect(
    (loadInteractiveStates(dir)?.states ?? {})[persistedSnapshot!.id],
  ).toBeUndefined();
});

it("a stale reader process cannot stop a selector after close and TTL cleanup", async () => {
  const readyPath = join(dir, "stale-reader-ready");
  const releasePath = join(dir, "release-stale-reader");
  const resultPath = join(dir, "stale-reader-result.json");
  if (STALE_READER_MODE) {
    const state = loadInteractiveStates(dir)?.states[STATE_ID];
    expect(state).toBeDefined();
    const killPane = vi.fn();
    __setTmuxMultiplexer({
      name: "tmux",
      isAvailable: () => true,
      getPaneLiveness: () => "alive",
      killPane,
      buildAttachCommands: () => ({
        attachCommand: "attach",
        focusCommand: "focus",
      }),
    } as never);
    writeFileSync(readyPath, JSON.stringify(state));
    await vi.waitFor(() => expect(existsSync(releasePath)).toBe(true), {
      interval: 10,
      timeout: 60_000,
    });
    let rejected = false;
    try {
      await cancelInteractiveDescendantByState(state as never);
    } catch {
      rejected = true;
    }
    writeFileSync(
      resultPath,
      JSON.stringify({ rejected, killCount: killPane.mock.calls.length }),
    );
    return;
  }
  const pane = {
    paneId: "%49",
    session: "replacement-session",
    server: "/tmp/replacement.sock",
  };
  const sent = Promise.withResolvers<void>();
  const finishSubmission = Promise.withResolvers<void>();
  const closeLaunchPane = vi.fn(async () => {});
  __setTmuxMultiplexer({
    name: "tmux",
    isAvailable: () => true,
    createPane: async () => pane,
    getPaneLiveness: () => "alive",
    killPane: vi.fn(),
    closeLaunchPane,
    buildAttachCommands: () => ({
      attachCommand: "attach",
      focusCommand: "focus",
    }),
    sendLaunchCommand: async () => {
      sent.resolve();
      await finishSubmission.promise;
      throw new Error("ordinary submission rejection");
    },
  } as never);
  const launch = launchInteractiveSubagent({
    name: "stale-reader",
    task: "persist before close",
    cwd: dir,
    parentCwd: dir,
    parentSessionId: OWNER_SESSION,
    sessionScope: freshOwner(),
    muxPreference: "tmux",
  });
  await sent.promise;
  const states = loadInteractiveStates(dir)?.states ?? {};
  const [snapshot] = Object.values(
    states,
  ) as InteractiveSubagentPersistedStateV2[];
  expect(snapshot).toBeDefined();
  writeFileSync(join(snapshot!.artifactDir, "output.md"), "candidate payload");
  const child = spawn(
    resolve("node_modules/.bin/vitest"),
    [
      "run",
      "tests/pending-launch-recovery.test.ts",
      "-t",
      "stale reader process",
    ],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PENDING_LAUNCH_STALE_READER: "1",
        PENDING_LAUNCH_RECOVERY_DIR: dir,
        PENDING_LAUNCH_STATE_ID: snapshot!.id,
      },
      stdio: "ignore",
    },
  );
  const childExit = new Promise<number | null>((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolveExit(code));
  });
  try {
    await vi.waitFor(() => expect(existsSync(readyPath)).toBe(true), {
      interval: 10,
      timeout: 60_000,
    });
    finishSubmission.resolve();
    await expect(launch).rejects.toThrow("ordinary submission rejection");
    expect(closeLaunchPane).toHaveBeenCalledOnce();
    expect(
      (loadInteractiveStates(dir)?.states ?? {})[snapshot!.id],
    ).toBeUndefined();
    const old = new Date(Date.now() - 60_000);
    utimesSync(snapshot!.artifactDir, old, old);
    cleanupOldArtifacts(dirname(snapshot!.artifactDir), 1_000, {
      now: Date.now(),
    });
    expect(existsSync(join(snapshot!.artifactDir, "output.md"))).toBe(false);
    writeFileSync(releasePath, "continue");
    expect(await childExit).toBe(0);
    expect(JSON.parse(readFileSync(resultPath, "utf8"))).toEqual({
      rejected: true,
      killCount: 0,
    });
    expect(closeLaunchPane).toHaveBeenCalledOnce();
  } finally {
    finishSubmission.resolve();
    if (!existsSync(releasePath)) writeFileSync(releasePath, "abort");
    if (child.exitCode === null) await childExit;
  }
}, 60_000);

it("fence persistence failure prevents pane allocation and send", async () => {
  const createPane = vi.fn(async () => ({ paneId: "%43", session: "fixture" }));
  const sendLaunchCommand = vi.fn(async () => {});
  __setTmuxMultiplexer({
    name: "tmux",
    isAvailable: () => true,
    createPane,
    getPaneLiveness: () => "alive",
    killPane: vi.fn(),
    buildAttachCommands: () => ({
      attachCommand: "attach",
      focusCommand: "focus",
    }),
    sendLaunchCommand,
  } as never);
  fenceWriteFailure.value = true;
  await expect(
    launchInteractiveSubagent({
      name: "fence-failure",
      task: "must not reach terminal",
      cwd: dir,
      parentCwd: dir,
      parentSessionId: OWNER_SESSION,
      sessionScope: freshOwner(),
      muxPreference: "tmux",
    }),
  ).rejects.toThrow("fixture fence write failed");
  expect(createPane).not.toHaveBeenCalled();
  expect(sendLaunchCommand).not.toHaveBeenCalled();
});

it("retains the fence when submission and rollback both fail", async () => {
  const pane = {
    paneId: "%45",
    session: "replacement-session",
    server: "/tmp/replacement.sock",
  };
  const stateReady = Promise.withResolvers<void>();
  const closeLaunchPane = vi.fn(async () => {
    throw new Error("rollback unconfirmed");
  });
  __setTmuxMultiplexer({
    name: "tmux",
    isAvailable: () => true,
    createPane: async () => pane,
    getPaneLiveness: () => "alive",
    killPane: vi.fn(),
    closeLaunchPane,
    buildAttachCommands: () => ({
      attachCommand: "attach",
      focusCommand: "focus",
    }),
    sendLaunchCommand: async () => {
      const current = loadInteractiveStates(dir)?.states ?? {};
      const [persisted] = Object.values(
        current,
      ) as InteractiveSubagentPersistedStateV2[];
      expect(persisted).toBeDefined();
      writeFileSync(
        join(persisted!.artifactDir, "output.md"),
        "possibly submitted",
      );
      stateReady.resolve();
      throw new Error("ack lost after submission");
    },
  } as never);
  const launch = launchInteractiveSubagent({
    name: "rollback-failure",
    task: "submission was ambiguous",
    cwd: dir,
    parentCwd: dir,
    parentSessionId: OWNER_SESSION,
    sessionScope: freshOwner(),
    muxPreference: "tmux",
  });
  await stateReady.promise;
  await expect(launch).rejects.toThrow("pane close could not be confirmed");
  const states = loadInteractiveStates(dir)?.states ?? {};
  const [state] = Object.values(
    states,
  ) as InteractiveSubagentPersistedStateV2[];
  expect(state).toBeDefined();
  expect(existsSync(join(state!.artifactDir, FENCE))).toBe(true);
  expect(closeLaunchPane).toHaveBeenCalledOnce();
  expect(hasPendingLaunchFence(state!.artifactDir)).toBe(true);
  const old = new Date(Date.now() - 60_000);
  utimesSync(state!.artifactDir, old, old);
  cleanupOldArtifacts(dirname(state!.artifactDir), 1_000, { now: Date.now() });
  expect(existsSync(join(state!.artifactDir, "output.md"))).toBe(true);
  expect(hasPendingLaunchFence(state!.artifactDir)).toBe(true);
  expect((loadInteractiveStates(dir)?.states ?? {})[state!.id]).toBeDefined();
});

it("rehydrates a real acknowledged launch after its fence is cleared", async () => {
  const pane = { paneId: "%46", session: "acknowledged-session" };
  __setTmuxMultiplexer({
    name: "tmux",
    isAvailable: () => true,
    createPane: async () => pane,
    getPaneLiveness: () => "alive",
    killPane: vi.fn(),
    buildAttachCommands: () => ({
      attachCommand: "attach",
      focusCommand: "focus",
    }),
    sendLaunchCommand: async () => {},
  } as never);
  await launchInteractiveSubagent({
    name: "acknowledged",
    task: "safe to recover",
    cwd: dir,
    parentCwd: dir,
    parentSessionId: OWNER_SESSION,
    sessionScope: freshOwner(),
    muxPreference: "tmux",
  });
  const states = loadInteractiveStates(dir)?.states ?? {};
  const [state] = Object.values(
    states,
  ) as InteractiveSubagentPersistedStateV2[];
  expect(state).toBeDefined();
  expect(existsSync(join(state!.artifactDir, FENCE))).toBe(false);
  clearSessionScopes();
  const recoveredScope = freshOwner();
  const result = rehydrateInteractiveSubagents(
    dir,
    OWNER_SESSION,
    [],
    recoveredScope,
  );
  expect(result.recovered).toBe(1);
  expect(recoveredScope.interactiveStates.has(state!.id)).toBe(true);
});

it("preserves unsupported state without attempting pane recovery", () => {
  const artifactDir = join(dir, "unsupported-artifacts");
  mkdirSync(artifactDir, { recursive: true });
  writeFileSync(join(artifactDir, FENCE), "", { mode: 0o600 });
  const statePath = join(dir, ".pi", "subagentura-state.json");
  mkdirSync(join(dir, ".pi"), { recursive: true });
  const unsupported = JSON.stringify({ schemaVersion: 1, states: {} });
  writeFileSync(statePath, unsupported, { mode: 0o600 });
  const scope = freshOwner();
  const mux = {
    name: "tmux",
    isAvailable: () => true,
    getPaneLiveness: vi.fn(() => "alive"),
    killPane: vi.fn(),
    buildAttachCommands: vi.fn(() => ({
      attachCommand: "attach",
      focusCommand: "focus",
    })),
  };
  __setTmuxMultiplexer(mux as never);
  expect(
    rehydrateInteractiveSubagents(dir, OWNER_SESSION, [], scope).recovered,
  ).toBe(0);
  expect(readFileSync(statePath, "utf8")).toBe(unsupported);
  expect(mux.getPaneLiveness).not.toHaveBeenCalled();
  expect(mux.killPane).not.toHaveBeenCalled();
});

it("recovers an acknowledged state without a pending-launch fence", () => {
  const persisted = makePersistedPendingState();
  rmSync(join(persisted.artifactDir, FENCE));
  const scope = freshOwner();
  const mux = {
    name: "tmux",
    isAvailable: () => true,
    getPaneLiveness: () => "alive",
    killPane: vi.fn(),
    buildAttachCommands: () => ({
      attachCommand: "attach",
      focusCommand: "focus",
    }),
  };
  __setTmuxMultiplexer(mux as never);
  const result = rehydrateInteractiveSubagents(dir, OWNER_SESSION, [], scope);
  expect(result.recovered).toBe(1);
  expect(scope.interactiveStates.get(STATE_ID)?.status).toBe("running");
  expect(mux.killPane).not.toHaveBeenCalled();
});
