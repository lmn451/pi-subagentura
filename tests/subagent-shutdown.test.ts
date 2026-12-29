import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
  type MockInstance,
} from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  appendCompletionEvent,
  appendEvent,
  appendInteractiveState,
  artifactPath,
  INTERACTIVE_ARTIFACT_OWNER_FILE,
  loadInteractiveStates,
  readPendingCancellationWriteId,
  MAX_TURN_ID_LENGTH,
  readEvents,
} from "../src/artifact";
import { registerInProcessJob, type JobState } from "../src/helpers";
import * as interactiveTmux from "../src/interactive-tmux";
import type { InteractiveSubagentState } from "../src/interactive-tmux";
import {
  __setTmuxMultiplexer,
  getMux,
  type Multiplexer,
  type PaneLiveness,
} from "../src/multiplexer";
import {
  clearSessionScopes,
  getSessionScopes,
  sessionOwner,
  type SessionScope,
} from "../src/session-scope";
import registerExtension, { pollArtifactChanges } from "../src/subagent";
import { workflowJobRegistry } from "../src/workflow";
import type { WorkflowJobState } from "../src/workflow-jobs";

interface TestExtensionApi {
  registerTool: Mock;
  registerMessageRenderer: Mock;
  registerFlag: Mock;
  getFlag: Mock;
  sendMessage: Mock;
  sendUserMessage: Mock;
  on: Mock;
}

interface ShutdownGlobalState {
  __piSubagenturaInteractivePollerHandle?: NodeJS.Timeout;
}

function shutdownGlobalState(): typeof globalThis & ShutdownGlobalState {
  return globalThis as typeof globalThis & ShutdownGlobalState;
}

function installLivenessMultiplexer(
  getPaneLivenessAsync: () => Promise<PaneLiveness>,
): void {
  const testMultiplexer = {
    getPaneLiveness: (): PaneLiveness => "alive",
    getPaneLivenessAsync,
  };
  // This unit seam exercises only the two liveness methods used by the poller.
  __setTmuxMultiplexer(testMultiplexer as unknown as Multiplexer);
}

interface SessionStartHandler {
  (
    event: { reason: string },
    ctx: {
      cwd: string;
      ui: Record<string, unknown>;
      sessionManager: {
        getSessionId: () => string;
        getEntries: () => unknown[];
      };
    },
  ): void;
}

interface Registration {
  api: TestExtensionApi;
  scope: SessionScope;
  start: (
    sessionId?: string,
    ui?: Record<string, unknown>,
    reason?: string,
  ) => void;
  shutdown: (
    event?: { reason?: string },
    ctx?: {
      cwd?: string;
      ui?: { notify: Mock };
      sessionManager?: { getSessionId?: () => string };
    },
  ) => void;
}

function setupExtension(
  options: {
    startSession?: boolean;
    sessionId?: string;
    ui?: Record<string, unknown>;
    cwd?: string;
  } = {},
): Registration {
  const api = {
    registerTool: vi.fn(),
    registerMessageRenderer: vi.fn(),
    registerFlag: vi.fn(),
    getFlag: vi.fn().mockReturnValue(false),
    sendMessage: vi.fn(),
    sendUserMessage: vi.fn(),
    on: vi.fn(),
  };
  // The stub implements the extension methods exercised by registration.
  const extensionApi = api as unknown as ExtensionAPI;
  registerExtension(extensionApi);

  const scope = getSessionScopes().find(
    (candidate) => candidate.pi === extensionApi,
  );
  if (!scope) throw new Error("extension did not register a session scope");

  const sessionStartHandler = api.on.mock.calls.find(
    ([event]) => event === "session_start",
  )?.[1] as SessionStartHandler;
  let shutdownHandler: Registration["shutdown"] | undefined;
  for (const [event, handler] of api.on.mock.calls) {
    if (event === "session_shutdown") {
      shutdownHandler = handler as Registration["shutdown"];
    }
  }
  if (!shutdownHandler)
    throw new Error("session_shutdown handler not registered");

  const start = (
    sessionId = options.sessionId ?? `parent-${scope.id}`,
    ui = options.ui ?? {},
    reason = "new",
  ) => {
    sessionStartHandler(
      { reason },
      {
        cwd: options.cwd ?? "/tmp",
        ui,
        sessionManager: {
          getSessionId: () => sessionId,
          getEntries: () => [],
        },
      },
    );
  };

  const registration = { api, scope, start, shutdown: shutdownHandler };
  if (options.startSession !== false) start();
  return registration;
}

function shutdownContext(sessionId: string) {
  return {
    cwd: "/tmp",
    sessionManager: { getSessionId: () => sessionId },
  };
}

function makeState(
  id: string,
  status: InteractiveSubagentState["status"],
  artifactDir = `/tmp/art-${id}`,
): InteractiveSubagentState {
  return {
    id,
    name: `test-${id}`,
    task: "test",
    paneId: `%${id}`,
    sessionFile: `/tmp/sess-${id}.jsonl`,
    cwd: "/tmp",
    startedAt: Date.now(),
    status,
    mux: "tmux",
    attachCommand: `tmux attach -t ${id}`,
    selectPaneCommand: `tmux select-pane -t '%${id}'`,
    launchScriptFile: `/tmp/launch-${id}.sh`,
    artifactDir,
  };
}

function ownedInteractive(
  scope: SessionScope,
  id: string,
  status: InteractiveSubagentState["status"],
  options: Partial<InteractiveSubagentState> = {},
): InteractiveSubagentState {
  const state = Object.assign(makeState(id, status), options);
  interactiveTmux.registerInteractiveSubagentState(state, scope);
  return state;
}

function ownedWorkflow(scope: SessionScope, id: string) {
  const abort = new AbortController();
  const workflow = {
    id,
    name: id,
    status: "running" as const,
    startedAt: Date.now(),
    promise: new Promise<never>(() => {}),
    abort,
    suppressCompletionNotification: false,
    parentSessionOwner: sessionOwner(scope),
    snapshot: {
      agentsSpawned: 0,
      errorCount: 0,
      tokensSpent: 0,
      phases: [],
    },
  };
  // The fixture supplies the lifecycle fields consumed by shutdown.
  workflowJobRegistry.set(id, workflow as unknown as WorkflowJobState);
  return { workflow, abort };
}

function ownedJob(scope: SessionScope, id: string) {
  const abort = vi.fn().mockResolvedValue(undefined);
  const job = {
    id,
    status: "running",
    session: { abort } as unknown as JobState["session"],
    startedAt: Date.now(),
    promise: new Promise<never>(() => {}),
    liveStatus: {
      turn: 0,
      output: "",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
        turns: 0,
      },
    },
    deliveryOwner: {
      pi: scope.pi,
      sessionScopeId: scope.id,
      sessionScopeGeneration: scope.generation,
    },
  } satisfies JobState;
  if (!registerInProcessJob(job, sessionOwner(scope))) {
    throw new Error(`failed to register owned job ${id}`);
  }
  return { job, abort };
}

describe("session_shutdown handler", () => {
  let setIntervalSpy: MockInstance<typeof setInterval>;
  let clearIntervalSpy: MockInstance<typeof clearInterval>;
  let cancelByStateSpy: MockInstance<
    typeof interactiveTmux.cancelInteractiveSubagentByState
  >;
  let fakeHandle: { unref: Mock };
  let tmpRoot: string | undefined;

  beforeEach(() => {
    clearSessionScopes();
    workflowJobRegistry.clear();
    const globalState = shutdownGlobalState();
    globalState.__piSubagenturaInteractivePollerHandle = undefined;

    installLivenessMultiplexer(async () => "alive");
    fakeHandle = { unref: vi.fn() };
    setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    setIntervalSpy.mockReturnValue(fakeHandle as unknown as NodeJS.Timeout);
    clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    clearIntervalSpy.mockImplementation(() => {});
    cancelByStateSpy = vi.spyOn(
      interactiveTmux,
      "cancelInteractiveSubagentByState",
    );
    cancelByStateSpy.mockImplementation(() => undefined);
  });

  afterEach(() => {
    setIntervalSpy.mockRestore();
    clearIntervalSpy.mockRestore();
    cancelByStateSpy.mockRestore();
    shutdownGlobalState().__piSubagenturaInteractivePollerHandle = undefined;
    clearSessionScopes();
    workflowJobRegistry.clear();
    __setTmuxMultiplexer(undefined);
    if (tmpRoot) {
      rmSync(tmpRoot, { recursive: true, force: true });
      tmpRoot = undefined;
    }
    vi.restoreAllMocks();
  });

  function coreFixture() {
    cancelByStateSpy.mockRestore();
    const cwd = (tmpRoot = mkdtempSync(join(tmpdir(), "reset-core-")));
    const id = "aa11223344556677";
    const art = artifactPath(join(cwd, "artifacts"), id);
    mkdirSync(art.dir, { recursive: true });
    const sessionId = "session-reset";
    const session = `child-${id}.jsonl`;
    const generation = "5b3cfe7a-59e7-4726-bcaa-b7388ccc8381";
    const save = (name: string, content: string) =>
      writeFileSync(join(art.dir, name), content, { mode: 0o600 });
    save(INTERACTIVE_ARTIFACT_OWNER_FILE, sessionId);
    save(
      ".reset-owner",
      JSON.stringify({
        session,
        generation,
        pid: process.pid,
        sessionId: "owner-session",
      }),
    );
    appendInteractiveState(cwd, {
      id,
      mux: "herdr-core",
      paneId: "t2",
      windowName: "child-aabbccdd",
      muxServer: join(cwd, "missing.sock"),
      sessionFile: join(cwd, session),
      workingCwd: cwd,
      artifactDir: art.dir,
      parentSessionId: sessionId,
      eventByteCursor: 0,
      deliveryReceipts: [],
      lifecycle: {},
    });
    const registration = setupExtension({ cwd, startSession: false });
    registration.start(sessionId, {}, "startup");
    expect(registration.scope.interactiveStates.has(id)).toBe(true);
    const notify = vi.fn();
    const reset = () =>
      registration.shutdown({ reason: "new" }, { cwd, ui: { notify } });
    return { registration, id, sessionId, cwd, art, save, notify, reset };
  }

  it("does not treat a retired dead Core leaf as a missing owner", async () => {
    const { registration, art, id, cwd, notify, reset } = coreFixture();
    const mux = getMux({ preference: "herdr-core" });
    vi.spyOn(mux, "getPaneLivenessAsync").mockResolvedValue("dead");
    appendEvent(art, {
      version: 2,
      eventId: "leaf-exit",
      turnId: "process",
      ts: 1,
      type: "process_exited",
      status: "done",
      exitCode: 0,
    });
    await pollArtifactChanges(
      registration.api as unknown as ExtensionAPI,
      sessionOwner(registration.scope),
    );
    expect(loadInteractiveStates(cwd)?.states[id]).toBeUndefined();
    expect(registration.scope.interactiveStates.has(id)).toBe(true);
    const sibling = ownedInteractive(
      registration.scope,
      "live-sibling",
      "running",
      { cwd, artifactDir: cwd },
    );
    const kill = vi.fn();
    __setTmuxMultiplexer({
      getPaneLiveness: () => "alive",
      killPane: kill,
    } as unknown as Multiplexer);
    await reset();
    expect(kill).toHaveBeenCalledWith(sibling.paneId, sibling.muxSession);
    expect(notify).not.toHaveBeenCalled();
    expect(readEvents(art)).toHaveLength(1);
  });

  it("keeps a quit Core owner's branch across poll retirement and parent reload", async () => {
    const { registration, art, id, cwd, notify, reset, sessionId } =
      coreFixture();
    const child = setupExtension({ cwd, sessionId: "owner-session" });
    const grandchild = ownedInteractive(child.scope, "grandchild", "idle", {
      cwd,
      artifactDir: join(cwd, "grandchild"),
      parentSessionId: "owner-session",
    });
    appendInteractiveState(cwd, {
      id: grandchild.id,
      paneId: "%42",
      mux: "tmux",
      artifactDir: grandchild.artifactDir,
      sessionFile: grandchild.sessionFile,
      parentSessionId: grandchild.parentSessionId,
    });
    await child.shutdown({ reason: "quit" }, { cwd });
    const mux = getMux({ preference: "herdr-core" });
    vi.spyOn(mux, "getPaneLivenessAsync").mockResolvedValue("dead");
    appendEvent(art, {
      version: 2,
      eventId: "owner-exit",
      turnId: "process",
      ts: 1,
      type: "process_exited",
      status: "done",
      exitCode: 0,
    });
    await pollArtifactChanges(
      registration.api as unknown as ExtensionAPI,
      sessionOwner(registration.scope),
    );
    expect(loadInteractiveStates(cwd)?.states[id]).toBeDefined();
    await registration.shutdown({ reason: "reload" }, { cwd });
    registration.start(sessionId, {}, "reload");
    const kill = vi.fn();
    __setTmuxMultiplexer({
      getPaneLiveness: () => "alive",
      killPane: kill,
    } as unknown as Multiplexer);
    await reset();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining(id), "warning");
    expect(kill).not.toHaveBeenCalled();
    expect(Object.keys(loadInteractiveStates(cwd)!.states).sort()).toEqual([
      id,
      grandchild.id,
    ]);
  });

  it("warns on an unconfirmed pending launch even after the launcher has settled", async () => {
    const { registration, sessionId, art, id, cwd, notify, reset, save } =
      coreFixture();
    await registration.shutdown({ reason: "reload" }, { cwd });
    save(".pending-launch", "");
    registration.start(sessionId, {}, "reload");
    expect(registration.scope.interactiveStates.has(id)).toBe(false);
    await reset();
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("pending launch"),
      "warning",
    );
    expect(loadInteractiveStates(cwd)?.states[id]).toBeDefined();
    expect(readEvents(art)).toHaveLength(0);
  });

  it("keeps an unverified Core stop recoverable for the same session", async () => {
    const { registration, id, sessionId, art, notify, reset } = coreFixture();
    await reset();
    expect(
      readEvents(art).filter((event) => event.type === "completion"),
    ).toEqual([]);
    expect(existsSync(join(art.dir, ".cancelled"))).toBe(false);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining(id), "warning");
    registration.start(sessionId, {}, "resume");
    expect(registration.scope.interactiveStates.has(id)).toBe(true);
  });

  it("retains a refused nested drain and retries only the same claim after resume", async () => {
    const { registration, id, sessionId, cwd, art, save, notify, reset } =
      coreFixture();
    const mux = getMux({ preference: "herdr-core" });
    const kill = vi.spyOn(mux, "killPane").mockImplementation(() => {});
    const liveness = vi
      .spyOn(mux, "getPaneLivenessAsync")
      .mockResolvedValue("alive");
    const requestPath = join(art.dir, ".reset-request");
    const first = reset();
    await vi.waitUntil(() => existsSync(requestPath));
    const request = JSON.parse(readFileSync(requestPath, "utf8"));
    save(".reset-reply", JSON.stringify({ ...request, drained: false }));
    await first;
    const claim = readPendingCancellationWriteId(art.dir);
    expect(claim).toBe(request.attempt);
    expect(notify).toHaveBeenCalledOnce();
    expect(loadInteractiveStates(cwd)?.states[id]).toBeDefined();
    expect(readEvents(art)).toEqual([]);
    registration.start(sessionId, {}, "resume");
    const second = reset();
    await vi.waitUntil(
      () =>
        JSON.parse(readFileSync(requestPath, "utf8")).request !==
        request.request,
    );
    const retried = JSON.parse(readFileSync(requestPath, "utf8"));
    expect(retried.attempt).toBe(claim);
    save(".reset-reply", JSON.stringify({ ...retried, drained: true }));
    liveness.mockResolvedValue("dead");
    const probe = vi
      .spyOn(process, "kill")
      .mockImplementation((pid, signal) => {
        expect([pid, signal]).toEqual([process.pid, 0]);
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      });
    await second;
    probe.mockRestore();
    expect(kill).not.toHaveBeenCalled();
    expect(readPendingCancellationWriteId(art.dir)).toBeUndefined();
    expect(loadInteractiveStates(cwd)?.states[id]).toBeUndefined();
    expect(readEvents(art)).toMatchObject([
      {
        type: "completion",
        eventId: claim,
        outcome: "cancelled",
        cancellationLifecycleReason: "new",
      },
    ]);
  });

  it("waits for launch rollback on /new without sending another command", async () => {
    const cwd = (tmpRoot = mkdtempSync(join(tmpdir(), "reset-launch-")));
    vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", cwd);
    const ack = Promise.withResolvers<void>();
    const close = Promise.withResolvers<void>();
    const sendLaunchCommand = vi.fn(() => ack.promise);
    const closeLaunchPane = vi.fn(() => close.promise);
    __setTmuxMultiplexer({
      name: "tmux",
      isAvailable: () => true,
      createPane: async () => ({ paneId: "%41" }),
      sendLaunchCommand,
      closeLaunchPane,
    } as unknown as Multiplexer);
    const registration = setupExtension({ cwd, sessionId: "launch-parent" });
    try {
      const launch = interactiveTmux.launchInteractiveSubagent({
        name: "pending",
        task: "pending",
        cwd,
        parentSessionId: "launch-parent",
        sessionScope: registration.scope,
        muxPreference: "tmux",
      });
      await vi.waitUntil(() => sendLaunchCommand.mock.calls.length === 1);
      const done = vi.fn();
      const shutdown = Promise.resolve(
        registration.shutdown({ reason: "new" }, { cwd }),
      ).then(done);
      ack.resolve();
      await vi.waitUntil(() => closeLaunchPane.mock.calls.length === 1);
      expect(done).not.toHaveBeenCalled();
      close.resolve();
      await expect(launch).rejects.toThrow("no longer live");
      await shutdown;
      expect(done).toHaveBeenCalledOnce();
      expect(sendLaunchCommand).toHaveBeenCalledOnce();
      expect(closeLaunchPane).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  const validTurnId = ":turn_A.1-".padEnd(MAX_TURN_ID_LENGTH, "x");
  it.each([
    ["invalid character", "turn/1", "process"],
    ["wrong type", 42, "process"],
    ["over length limit", `${validTurnId}x`, "process"],
    ["valid at length limit", validTurnId, validTurnId],
  ] as const)(
    "writes a readable parent cancellation: %s",
    (_, turnId, expected) => {
      tmpRoot = mkdtempSync(join(tmpdir(), "cancel-turn-"));
      const art = artifactPath(tmpRoot, "child");
      const state = makeState(art.id, "running", art.dir);
      mkdirSync(art.dir);
      writeFileSync(
        join(art.dir, "active-turn.json"),
        JSON.stringify({ turnId }),
      );
      __setTmuxMultiplexer({
        getPaneLiveness: () => "dead",
      } as unknown as Multiplexer);

      interactiveTmux.cancelInteractiveSubagent(
        state.id,
        "cancel_interactive_subagent",
        state,
      );

      expect(readEvents(art)).toMatchObject([
        {
          type: "completion",
          source: "parent",
          outcome: "cancelled",
          turnId: expected,
        },
      ]);
    },
  );

  it("shares one poller across peer scopes and tears it down after the final scope", () => {
    const a = setupExtension({ startSession: false });
    const b = setupExtension({ startSession: false });

    a.start("session-a");
    expect(setIntervalSpy).toHaveBeenCalledOnce();
    expect(fakeHandle.unref).toHaveBeenCalledOnce();
    const sharedPoller =
      shutdownGlobalState().__piSubagenturaInteractivePollerHandle;

    b.start("session-b");
    expect(setIntervalSpy).toHaveBeenCalledOnce();
    expect(shutdownGlobalState().__piSubagenturaInteractivePollerHandle).toBe(
      sharedPoller,
    );

    a.shutdown({ reason: "new" }, shutdownContext("session-a"));
    expect(clearIntervalSpy).not.toHaveBeenCalled();
    expect(shutdownGlobalState().__piSubagenturaInteractivePollerHandle).toBe(
      sharedPoller,
    );

    b.shutdown({ reason: "quit" }, shutdownContext("session-b"));
    expect(clearIntervalSpy).toHaveBeenCalledOnce();
    expect(clearIntervalSpy).toHaveBeenCalledWith(sharedPoller);
    expect(
      shutdownGlobalState().__piSubagenturaInteractivePollerHandle,
    ).toBeUndefined();
  });

  it.each(["a", "b"])(
    "shutting down scope %s cleans its exact owner and preserves its peer",
    (which) => {
      const a = setupExtension({ sessionId: "session-a" });
      const b = setupExtension({ sessionId: "session-b" });
      const aState = ownedInteractive(a.scope, "state-a", "unknown", {
        parentSessionId: "session-a",
      });
      const bState = ownedInteractive(b.scope, "state-b", "unknown", {
        parentSessionId: "session-b",
      });
      const aWorkflow = ownedWorkflow(a.scope, "workflow-a");
      const bWorkflow = ownedWorkflow(b.scope, "workflow-b");
      const aJob = ownedJob(a.scope, "job-a");
      const bJob = ownedJob(b.scope, "job-b");
      const shutting = which === "a" ? a : b;
      const surviving = which === "a" ? b : a;
      const shuttingState = which === "a" ? aState : bState;
      const survivingState = which === "a" ? bState : aState;
      const shuttingWorkflow = which === "a" ? aWorkflow : bWorkflow;
      const survivingWorkflow = which === "a" ? bWorkflow : aWorkflow;
      const shuttingJob = which === "a" ? aJob : bJob;
      const survivingJob = which === "a" ? bJob : aJob;

      shutting.shutdown({ reason: "new" }, shutdownContext(`session-${which}`));

      expect(shutting.scope.lifecycle).toBe("shutdown");
      expect(surviving.scope.lifecycle).toBe("started");
      expect(getSessionScopes()).toEqual([surviving.scope]);
      expect(shutting.scope.interactiveStates.size).toBe(0);
      expect(surviving.scope.interactiveStates.get(survivingState.id)).toBe(
        survivingState,
      );
      expect(cancelByStateSpy).toHaveBeenCalledWith(shuttingState, {
        origin: "session_shutdown",
        lifecycleReason: "new",
      });
      expect(cancelByStateSpy).not.toHaveBeenCalledWith(
        survivingState,
        expect.anything(),
      );
      expect(shutting.scope.interactiveStates.has(shuttingState.id)).toBe(
        false,
      );
      expect(surviving.scope.interactiveStates.get(survivingState.id)).toBe(
        survivingState,
      );
      expect(shuttingWorkflow.abort.signal.aborted).toBe(true);
      expect(shuttingWorkflow.workflow.suppressCompletionNotification).toBe(
        true,
      );
      expect(workflowJobRegistry.has(shuttingWorkflow.workflow.id)).toBe(false);
      expect(survivingWorkflow.abort.signal.aborted).toBe(false);
      expect(survivingWorkflow.workflow.suppressCompletionNotification).toBe(
        false,
      );
      expect(workflowJobRegistry.get(survivingWorkflow.workflow.id)).toBe(
        survivingWorkflow.workflow,
      );
      expect(shuttingJob.abort).toHaveBeenCalledOnce();
      expect(shutting.scope.inProcessJobs.has(shuttingJob.job.id)).toBe(false);
      expect(survivingJob.abort).not.toHaveBeenCalled();
      expect(surviving.scope.inProcessJobs.get(survivingJob.job.id)).toBe(
        survivingJob.job,
      );
      expect(shutdownGlobalState().__piSubagenturaInteractivePollerHandle).toBe(
        fakeHandle,
      );
    },
  );

  it("accepts an omitted shutdown event without guessing that panes should be killed", () => {
    const registration = setupExtension({ sessionId: "session-a" });
    const state = ownedInteractive(registration.scope, "state-a", "running");
    const workflow = ownedWorkflow(registration.scope, "workflow-a");
    const job = ownedJob(registration.scope, "job-a");

    expect(() => registration.shutdown()).not.toThrow();

    expect(cancelByStateSpy).not.toHaveBeenCalledWith(state, expect.anything());
    expect(workflow.abort.signal.aborted).toBe(true);
    expect(job.abort).toHaveBeenCalledOnce();
    expect(registration.scope.lifecycle).toBe("shutdown");
    expect(getSessionScopes()).toEqual([]);
    expect(
      shutdownGlobalState().__piSubagenturaInteractivePollerHandle,
    ).toBeUndefined();
  });

  it.each(["new", "fork"])(
    "stops panes on %s even when cancellation persistence fails",
    (reason) => {
      cancelByStateSpy.mockRestore();
      tmpRoot = mkdtempSync(join(tmpdir(), "cancel-persistence-"));
      mkdirSync(join(tmpRoot, "events.ndjson"));
      const killPane = vi.fn();
      __setTmuxMultiplexer({
        getPaneLiveness: () => "alive",
        killPane,
      } as unknown as Multiplexer);
      const registration = setupExtension({ cwd: tmpRoot });
      const state = ownedInteractive(registration.scope, "running", "running", {
        cwd: tmpRoot,
        artifactDir: tmpRoot,
      });

      expect(() => registration.shutdown({ reason })).not.toThrow();

      expect(killPane).toHaveBeenCalledWith(state.paneId, state.muxSession);
      expect(registration.scope.interactiveStates.size).toBe(0);
    },
  );

  it.each(["direct", "descendant", "lifecycle"] as const)(
    "attempts %s pane teardown before reporting a cancellation write failure",
    (kind) => {
      cancelByStateSpy.mockRestore();
      tmpRoot = mkdtempSync(join(tmpdir(), "cancel-persistence-"));
      mkdirSync(join(tmpRoot, "events.ndjson"));
      const state = makeState("running", "running", tmpRoot);
      const killPane = vi.fn();
      __setTmuxMultiplexer({
        getPaneLiveness: () => "alive",
        killPane,
      } as unknown as Multiplexer);

      expect(() => {
        if (kind === "direct") {
          interactiveTmux.cancelInteractiveSubagent(
            state.id,
            "cancel_interactive_subagent",
            state,
          );
        } else if (kind === "descendant") {
          interactiveTmux.cancelInteractiveDescendantByState(state);
        } else {
          interactiveTmux.cancelInteractiveSubagentByState(state);
        }
      }).toThrow();

      expect(killPane).toHaveBeenCalledWith(state.paneId, state.muxSession);
      if (kind !== "lifecycle") expect(state.status).toBe("cancelled");
    },
  );

  it.each(["new", "fork"])(
    "kills live panes owned by the scope for non-preserving reason %s",
    (reason) => {
      const registration = setupExtension();
      const running = ownedInteractive(
        registration.scope,
        "running",
        "running",
      );
      const idle = ownedInteractive(registration.scope, "idle", "idle");
      const unknown = ownedInteractive(
        registration.scope,
        "unknown",
        "unknown",
      );
      const cancelled = ownedInteractive(
        registration.scope,
        "cancelled",
        "cancelled",
      );
      const exited = ownedInteractive(registration.scope, "exited", "exited");

      registration.shutdown({ reason });

      expect(cancelByStateSpy).toHaveBeenCalledTimes(3);
      const context = {
        origin: "session_shutdown",
        lifecycleReason: reason,
      };
      expect(cancelByStateSpy).toHaveBeenCalledWith(running, context);
      expect(cancelByStateSpy).toHaveBeenCalledWith(idle, context);
      expect(cancelByStateSpy).toHaveBeenCalledWith(unknown, context);
      expect(cancelByStateSpy).not.toHaveBeenCalledWith(
        cancelled,
        expect.anything(),
      );
      expect(cancelByStateSpy).not.toHaveBeenCalledWith(
        exited,
        expect.anything(),
      );
      expect(registration.scope.interactiveStates.size).toBe(0);
      for (const state of [running, idle, unknown, cancelled, exited]) {
        expect(registration.scope.interactiveStates.has(state.id)).toBe(false);
      }
    },
  );

  it("preserves a completed idle pane and permits a same-pane follow-up across repeated startup", () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "pi-repeated-startup-"));
    const id = "a1b2c3d4e5f60718";
    const sessionId = "session-a";
    const art = artifactPath(tmpRoot, id);
    const killPane = vi.fn();
    const sendKeys = vi.fn();
    const sendEnter = vi.fn();
    let paneAlive = true;
    appendCompletionEvent(art, {
      turnId: "completed-turn",
      outcome: "done",
      source: "explicit",
    });
    writeFileSync(
      join(art.dir, "active-turn.json"),
      JSON.stringify({ turnId: "completed-turn" }),
    );
    appendInteractiveState(tmpRoot, {
      id,
      paneId: "%42",
      mux: "tmux",
      artifactDir: art.dir,
      sessionFile: join(tmpRoot, "child.jsonl"),
      parentSessionId: sessionId,
      eventByteCursor: 0,
      deliveryReceipts: [],
      lifecycle: {
        currentTurnId: "completed-turn",
        completionTurnId: "completed-turn",
        completionOutcome: "done",
        completionSource: "explicit",
      },
    });
    __setTmuxMultiplexer({
      getPaneLiveness: () => (paneAlive ? "alive" : "dead"),
      getPaneLivenessAsync: async () => (paneAlive ? "alive" : "dead"),
      buildAttachCommands: () => ({
        attachCommand: "attach",
        focusCommand: "focus",
      }),
      killPane: (...args: unknown[]) => {
        paneAlive = false;
        killPane(...args);
      },
      sendKeys,
      sendEnter,
    } as unknown as Multiplexer);
    cancelByStateSpy.mockRestore();
    const registration = setupExtension({
      startSession: false,
      sessionId,
      cwd: tmpRoot,
    });

    registration.start(sessionId, {}, "startup");
    expect(registration.scope.interactiveStates.get(id)?.status).toBe("idle");
    registration.start(sessionId, {}, "startup");

    const rehydrated = registration.scope.interactiveStates.get(id);
    expect(existsSync(join(art.dir, ".cancelled"))).toBe(false);
    expect(killPane).not.toHaveBeenCalled();
    expect(
      readEvents(art).filter(
        (event) =>
          event.type === "completion" &&
          event.outcome === "cancelled" &&
          event.source === "parent",
      ),
    ).toEqual([]);
    expect(rehydrated?.status).toBe("idle");
    interactiveTmux.sendCommandToPane(rehydrated!, "follow-up");
    expect(sendKeys).toHaveBeenCalledWith("%42", "follow-up", undefined);
    expect(sendEnter).toHaveBeenCalledWith("%42", undefined);
  });

  it("labels repeated-startup cleanup of workflow panes with its exact origin", () => {
    const registration = setupExtension({ sessionId: "session-a" });
    const workflowChild = ownedInteractive(
      registration.scope,
      "startup-workflow-child",
      "running",
      { completionOwner: "workflow", workflowId: "workflow-a" },
    );

    registration.start("session-a", {}, "startup");

    expect(cancelByStateSpy).toHaveBeenCalledWith(workflowChild, {
      origin: "session_start",
      lifecycleReason: "startup",
    });
  });

  it.each(["startup", "reload", "resume", "quit", "unexpected"])(
    "preserves standalone panes while removing their scope metadata for reason %s",
    (reason) => {
      const registration = setupExtension();
      const running = ownedInteractive(
        registration.scope,
        "running",
        "running",
      );
      const idle = ownedInteractive(registration.scope, "idle", "idle");
      const unknown = ownedInteractive(
        registration.scope,
        "unknown",
        "unknown",
      );

      registration.shutdown({ reason });

      expect(cancelByStateSpy).not.toHaveBeenCalled();
      expect(registration.scope.interactiveStates.size).toBe(0);
      for (const state of [running, idle, unknown]) {
        expect(registration.scope.interactiveStates.has(state.id)).toBe(false);
      }
    },
  );

  it.each(["startup", "reload", "resume", "quit", "unexpected"])(
    "kills workflow-origin panes but preserves standalone panes for reason %s",
    (reason) => {
      const registration = setupExtension();
      const workflowChild = ownedInteractive(
        registration.scope,
        "workflow-child",
        "running",
        { completionOwner: "workflow", workflowId: "workflow-a" },
      );
      const promotedChild = ownedInteractive(
        registration.scope,
        "promoted-child",
        "idle",
        {
          completionOwner: "standalone",
          workflowResultConsumed: true,
          workflowId: undefined,
        },
      );
      const standalone = ownedInteractive(
        registration.scope,
        "standalone",
        "running",
      );

      registration.shutdown({ reason });

      expect(cancelByStateSpy).toHaveBeenCalledTimes(2);
      const context = {
        origin: "session_shutdown",
        lifecycleReason:
          reason === "unexpected" ? ("unknown" as const) : reason,
      };
      expect(cancelByStateSpy).toHaveBeenCalledWith(workflowChild, context);
      expect(cancelByStateSpy).toHaveBeenCalledWith(promotedChild, context);
      expect(cancelByStateSpy).not.toHaveBeenCalledWith(
        standalone,
        expect.anything(),
      );
      expect(registration.scope.interactiveStates.size).toBe(0);
    },
  );

  it("drops an in-flight poll when its exact owner shuts down", async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "pi-shutdown-race-"));
    const ui = {
      notify: vi.fn(),
      setStatus: vi.fn(),
      setWidget: vi.fn(),
    };
    const registration = setupExtension({ sessionId: "session-a", ui });
    const state = ownedInteractive(
      registration.scope,
      "race-child",
      "running",
      {
        artifactDir: join(tmpRoot, "race-child"),
        parentSessionId: "session-a",
      },
    );
    appendCompletionEvent(artifactPath(tmpRoot, state.id), {
      turnId: "race-turn",
      outcome: "done",
      source: "agent_end",
    });

    let releaseLiveness!: (value: "alive") => void;
    const liveness = new Promise<"alive">((resolve) => {
      releaseLiveness = resolve;
    });
    installLivenessMultiplexer(() => liveness);
    const tick = setIntervalSpy.mock.calls[0][0] as () => void;

    tick();
    await Promise.resolve();
    registration.shutdown({ reason: "new" }, shutdownContext("session-a"));
    releaseLiveness("alive");
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(registration.api.sendMessage).not.toHaveBeenCalled();
    expect(ui.notify).not.toHaveBeenCalled();
  });

  it("does not re-deliver an artifact completion after shutdown", async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "pi-shutdown-delivery-"));
    const ui = {
      notify: vi.fn(),
      setStatus: vi.fn(),
      setWidget: vi.fn(),
    };
    const registration = setupExtension({ sessionId: "session-a", ui });
    const state = ownedInteractive(
      registration.scope,
      "done-child",
      "running",
      {
        cwd: tmpRoot,
        artifactDir: join(tmpRoot, "done-child"),
        parentSessionId: "session-a",
      },
    );
    appendInteractiveState(tmpRoot, {
      id: state.id,
      paneId: state.paneId,
      mux: state.mux,
      artifactDir: state.artifactDir,
      sessionFile: state.sessionFile,
      parentSessionId: state.parentSessionId,
    });
    appendCompletionEvent(artifactPath(tmpRoot, state.id), {
      turnId: "done-turn",
      outcome: "done",
      source: "agent_end",
    });
    const owner = sessionOwner(registration.scope);
    const tick = setIntervalSpy.mock.calls[0][0] as () => void;

    await pollArtifactChanges(
      registration.api as unknown as ExtensionAPI,
      owner,
    );
    expect(state.eventByteCursor).toBeGreaterThan(0);

    registration.shutdown({ reason: "quit" }, shutdownContext("session-a"));
    tick();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(state.eventByteCursor).toBeGreaterThan(0);
  });
});
