import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import {
  appendCompletionEvent,
  appendEvent,
  appendInteractiveState,
  artifactPath,
  eventLogEndOffset,
} from "../src/artifact";
import { type InteractiveSubagentState } from "../src/interactive-tmux";
import { __setTmuxMultiplexer, getMux } from "../src/multiplexer";
import { pollArtifactChanges } from "../src/artifact-poller";
import { clearSessionScopes, registerSessionScope } from "../src/session-scope";
import { awaitInteractiveResult } from "../src/workflow-worker";

const temporaryDirectories: string[] = [];

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}
function interactiveState(
  id: string,
  cwd: string,
  parentSessionId?: string,
): InteractiveSubagentState {
  const artifactDir = join(cwd, id);
  mkdirSync(artifactDir, { recursive: true });
  return {
    id,
    name: id,
    task: "performance regression",
    paneId: `%${id.replace(/\D/g, "") || "1"}`,
    mux: "tmux",
    sessionFile: join(artifactDir, "session.jsonl"),
    cwd,
    startedAt: Date.now(),
    status: "running",
    attachCommand: "tmux attach -t test",
    selectPaneCommand: "tmux select-pane -t test",
    launchScriptFile: join(artifactDir, "launch.sh"),
    artifactDir,
    parentSessionId,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  __setTmuxMultiplexer(undefined);
  clearSessionScopes();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function coreFixture(id = 902) {
  const cwd = temporaryDirectory("subagentura-idle-core-");
  const scope = registerSessionScope({
    id,
    generation: 1,
    pi: { sendMessage: vi.fn() } as never,
  });
  const add = (index: number, idle = true) => {
    const state = interactiveState(`agent-${index}`, cwd);
    state.mux = "herdr-core";
    state.paneId = `t${index}`;
    if (idle) {
      state.status = "idle";
      state.lifecycle = {
        completionOutcome: "done",
        completionTurnId: "first",
      };
    }
    scope.interactiveStates.set(state.id, state);
    return state;
  };
  const poll = () =>
    pollArtifactChanges(scope.pi, { id, generation: scope.generation });
  return { add, poll, scope };
}

function mockCoreProbe() {
  vi.useFakeTimers({ toFake: ["performance"] });
  return vi
    .spyOn(getMux({ preference: "herdr-core" }), "getPaneLivenessAsync")
    .mockResolvedValue("alive");
}

describe("idle Herdr Core monitoring", () => {
  it("checks 12 idle panes twice each over 12 ticks but checks active panes every tick", async () => {
    const probe = mockCoreProbe();
    const { add, poll } = coreFixture();
    const idle = Array.from({ length: 12 }, (_, index) => add(index));
    const active = add(12, false);
    for (let tick = 0; tick < 12; tick++) {
      await poll();
      vi.advanceTimersByTime(5_000);
    }
    const count = (state: InteractiveSubagentState) =>
      probe.mock.calls.filter(([pane]) => pane === state.paneId).length;
    expect(count(active)).toBe(12);
    expect(probe.mock.calls.length - count(active)).toBe(24);
    expect(idle.map(count)).toEqual(Array(12).fill(2));
  });

  it("probes on new bytes and folds steering and completion without waiting for the idle deadline", async () => {
    const probe = mockCoreProbe();
    const { add, poll } = coreFixture();
    const state = add(1);
    const art = artifactPath(state.cwd, state.id);
    await poll();
    await poll();
    expect(probe).toHaveBeenCalledOnce();
    for (const turnId of ["second", "steering"]) {
      appendEvent(art, {
        version: 2,
        eventId: turnId,
        turnId,
        ts: 1,
        type: "turn_started",
        status: "running",
      });
      await poll();
      expect(state.activeTurnId).toBe(turnId);
      expect(state.status).toBe("running");
    }
    appendCompletionEvent(art, {
      turnId: "steering",
      outcome: "done",
      source: "agent_settled",
    });
    await poll();
    expect(state.status).toBe("idle");
    expect(state.pendingDeliveries?.map(({ turnId }) => turnId)).toEqual([
      "steering",
    ]);
    expect(state.eventByteCursor).toBe(eventLogEndOffset(art));
    expect(probe).toHaveBeenCalledTimes(4);
  });

  it("starts probes across read waves and ignores results after owner cleanup", async () => {
    const probe = mockCoreProbe();
    const { add, poll, scope } = coreFixture();
    const panes = Array.from({ length: 12 }, (_, i) => add(i));
    await poll();
    for (const state of panes) {
      appendEvent(artifactPath(state.cwd, state.id), {
        version: 2,
        eventId: "closed",
        turnId: "first",
        ts: 2,
        type: "process_exited",
        status: "done",
        exitCode: 0,
      });
    }
    const gate = Promise.withResolvers<"dead">();
    probe.mockClear().mockReturnValue(gate.promise);
    const pending = poll();
    try {
      await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(12));
      scope.generation++;
    } finally {
      gate.resolve("dead");
      await pending;
    }
    expect(panes.every((state) => state.status === "idle")).toBe(true);
    await poll();
    expect(panes.every((state) => state.status === "exited")).toBe(true);
  });

  it("detects silent exit at 30 seconds and retries uncertain probes next tick", async () => {
    const probe = mockCoreProbe();
    const { add, poll } = coreFixture();
    const gone = add(1);
    const uncertain = add(2);
    await poll();
    probe
      .mockResolvedValueOnce("dead")
      .mockRejectedValueOnce(new Error("timeout"));
    vi.advanceTimersByTime(29_999);
    await poll();
    expect(gone.status).toBe("idle");
    vi.advanceTimersByTime(1);
    await Promise.all([poll(), poll()]);
    expect(gone.status).toBe("exited");
    expect(uncertain.status).toBe("unknown");
    expect(probe).toHaveBeenCalledTimes(4);
    await poll();
    expect(uncertain.status).toBe("idle");
  });

  it("does not share idle deadlines between owners, replacement states or generations", async () => {
    const probe = mockCoreProbe();
    const first = coreFixture();
    const second = coreFixture(903);
    first.add(1);
    second.add(1);
    await Promise.all([first.poll(), second.poll()]);
    await first.poll();
    expect(probe).toHaveBeenCalledTimes(2);
    first.add(1);
    second.scope.generation++;
    await Promise.all([first.poll(), second.poll()]);
    expect(probe).toHaveBeenCalledTimes(4);
  });
});

describe("high-concurrency input latency regressions", () => {
  it("does not block the parent event loop on workflow pane liveness", async () => {
    const cwd = temporaryDirectory("subagentura-workflow-latency-");
    const state = interactiveState("agent-1", cwd);
    const eventsFile = join(state.artifactDir, "events.ndjson");
    writeFileSync(
      eventsFile,
      `${JSON.stringify({
        version: 2,
        eventId: "latency-start",
        turnId: "latency-turn",
        ts: 1,
        type: "turn_started",
        status: "running",
      })}\n`,
    );
    const synchronousProbe = vi.fn(() => {
      const deadline = performance.now() + 250;
      while (performance.now() < deadline) {
        // Model a slow synchronous tmux/zellij subprocess on Pi's main thread.
      }
      return "alive" as const;
    });
    const startedAt = performance.now();
    const heartbeat = new Promise<number>((resolve) =>
      setTimeout(() => resolve(performance.now() - startedAt), 0),
    );
    const asynchronousProbe = vi.fn(async () => {
      await heartbeat;
      appendFileSync(
        eventsFile,
        `${JSON.stringify({
          version: 2,
          eventId: "latency-done",
          turnId: "latency-turn",
          ts: 2,
          type: "completion",
          status: "done",
          outcome: "done",
          source: "agent_settled",
          exitCode: 0,
        })}\n`,
      );
      return "alive" as const;
    });
    __setTmuxMultiplexer({
      getPaneLiveness: synchronousProbe,
      getPaneLivenessAsync: asynchronousProbe,
    } as never);

    await awaitInteractiveResult(state, undefined, 1);

    expect(await heartbeat).toBeLessThan(125);
    expect(synchronousProbe).not.toHaveBeenCalled();
    expect(asynchronousProbe).toHaveBeenCalled();
  });

  it("persists a 200-subagent poll without quadratic input delay", async () => {
    const cwd = temporaryDirectory("subagentura-poller-latency-");
    const owner = { id: 901, generation: 1 };
    const pi = { sendMessage: vi.fn() };
    const scope = registerSessionScope({ ...owner, pi: pi as never });
    const parentSessionId = "performance-parent";
    const count = 200;

    for (let index = 0; index < count; index++) {
      const state = interactiveState(
        `agent-${index + 1}`,
        cwd,
        parentSessionId,
      );
      appendInteractiveState(cwd, {
        id: state.id,
        paneId: state.paneId,
        mux: state.mux,
        artifactDir: state.artifactDir,
        sessionFile: state.sessionFile,
        parentSessionId,
      });
      scope.interactiveStates.set(state.id, state);
    }
    __setTmuxMultiplexer({
      getPaneLivenessAsync: async () => "alive",
    } as never);

    const startedAt = performance.now();
    await pollArtifactChanges(pi as never, owner);
    const pollDurationMs = performance.now() - startedAt;

    expect(pollDurationMs).toBeLessThan(100);
  });
});
