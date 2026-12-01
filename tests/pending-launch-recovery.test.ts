import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  loadInteractiveStates,
  saveInteractiveStates,
  type InteractiveSubagentPersistedStateV2,
} from "../src/artifact";
import { rehydrateInteractiveSubagents } from "../src/rehydrate";
import {
  cancelInteractiveDescendantByState,
  launchInteractiveSubagent,
} from "../src/interactive-tmux";
import { __setTmuxMultiplexer } from "../src/multiplexer";
import { clearSessionScopes } from "../src/session-scope";
import { createTestSessionScope } from "./session-scope-fixture";

const { fenceWriteFailure } = vi.hoisted(() => ({
  fenceWriteFailure: { value: false },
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
      return actual.writePendingLaunchFence(...args);
    },
  };
});

const STATE_ID = process.env.PENDING_LAUNCH_STATE_ID ?? "crash-pending-1";
const OWNER_SESSION = "ambiguous-owner";
const FENCE = ".pending-launch";
const CHILD_MODE = process.env.PENDING_LAUNCH_RECOVERY_CHILD === "1";
const PRODUCER_MODE = process.env.PENDING_LAUNCH_PRODUCER === "1";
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
