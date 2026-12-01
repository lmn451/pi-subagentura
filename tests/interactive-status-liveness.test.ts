import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendCompletionEvent, artifactPath } from "../src/artifact";
import type { InteractiveSubagentState } from "../src/interactive-tmux";
import { __setTmuxMultiplexer, type PaneLiveness } from "../src/multiplexer";
import { TmuxMultiplexer } from "../src/multiplexer-tmux";
import {
  advanceSessionScopeGeneration,
  clearSessionScopes,
  type SessionScope,
} from "../src/session-scope";
import { registerInteractiveSubagentTools } from "../src/tools/interactive";
import { createTestSessionScope } from "./session-scope-fixture";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, stat: vi.fn(fs.stat) };
});

type TestTool = {
  name: string;
  execute: (
    callId: string,
    args: { jobId?: string },
    signal: undefined,
    onUpdate: undefined,
    ctx: { ui: { setStatus: () => void } },
  ) => Promise<{ structuredContent: Record<string, unknown> }>;
};

const statusTool = "get_interactive_subagent_status";
const artifactTool = "list_subagent_artifacts";

describe("registered interactive status liveness", () => {
  let root: string;
  let scope: SessionScope;
  const tools = new Map<string, TestTool>();

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-status-"));
    writeFileSync(join(root, "calls"), "");
    writeFileSync(
      join(root, "tmux"),
      `#!/bin/sh
printf '%s\\n' "$2" >> "$FIXTURE/calls"
[ "$1" = -S ] && [ "$3" = list-panes ] || exit 2
case "$2" in
  "$FIXTURE/a.sock")
    /bin/sleep 0.45; : > "$FIXTURE/slow-finished"; printf '%%1\\n%%2\\n';;
  "$FIXTURE/b.sock")
    if [ -e "$FIXTURE/listing-changed" ]; then printf '%%9\\n'; else printf '%%3\\n'; fi;;
  *) exit 1;;
esac
`,
      { mode: 0o700 },
    );
    vi.stubEnv("PATH", root);
    vi.stubEnv("FIXTURE", root);
    vi.stubEnv("TMUX", undefined);
    vi.stubEnv("TMUX_PANE", undefined);
    vi.stubEnv("PI_SUBAGENTURA_TMUX_SOCKET", undefined);
    scope = createTestSessionScope({
      cwd: root,
      pi: {
        registerTool: (tool: TestTool) => tools.set(tool.name, tool),
      } as unknown as ExtensionAPI,
    });
    registerInteractiveSubagentTools(scope.pi, scope);
  });

  afterEach(() => {
    tools.clear();
    clearSessionScopes();
    __setTmuxMultiplexer(undefined);
    vi.mocked(stat).mockReset();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  function track(id: string, paneId: string, endpoint: string) {
    const state: InteractiveSubagentState = {
      id,
      name: id,
      task: "Fixture",
      paneId,
      mux: "tmux",
      muxSession: "owned",
      muxServer: join(root, `${endpoint}.sock`),
      sessionFile: join(root, `${id}.jsonl`),
      cwd: root,
      startedAt: Date.now(),
      status: "running",
      attachCommand: "fixture attach",
      selectPaneCommand: "fixture select",
      launchScriptFile: join(root, `${id}.sh`),
      artifactDir: join(root, id),
    };
    scope.interactiveStates.set(id, state);
    return state;
  }

  function calls(): string[] {
    return readFileSync(join(root, "calls"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean);
  }

  function execute(name: string, jobId?: string) {
    return tools
      .get(name)!
      .execute("fixture-call", { jobId }, undefined, undefined, {
        ui: { setStatus: vi.fn() },
      });
  }

  it.each(["missing", ""])(
    "rejects an unknown ID %j without probing",
    async (id) => {
      track("a", "%1", "a");
      track("b", "%1", "b");
      expect((await execute(statusTool, id)).structuredContent).toMatchObject({
        status: "not_found",
        jobId: id,
      });
      expect(calls()).toEqual([]);
    },
  );

  it.each([false, true])(
    "only refreshes the requested child (polluted=%s)",
    async (polluted) => {
      if (polluted) {
        vi.stubEnv("TMUX", `${join(root, "unowned.sock")},123,0`);
        vi.stubEnv("TMUX_PANE", "%1");
        vi.stubEnv("PI_SUBAGENTURA_TMUX_SOCKET", "unowned");
      }
      const a = track("a", "%1", "a");
      const b = track("b", "%1", "b");
      await execute(statusTool, a.id);
      expect(calls()).toEqual([a.muxServer]);
      expect(b.status).toBe("running");
    },
  );

  it("Core waits for async socket validation without blocking parent work", async () => {
    writeFileSync(
      join(root, "hc"),
      `#!/bin/sh
[ "$HC_SOCKET" = "$FIXTURE/core.sock" ] && [ "$HC_TERMINAL_SOCKET" = "$HC_SOCKET" ] && [ -z "$HC_TERMINAL_ID" ] || exit 1
[ "$1" = get ] && [ "$2" = --json ] && [ "$3" = tlive ] || exit 1
printf '%s\\n' "$HC_SOCKET" >> "$FIXTURE/calls"
printf '%s\\n' '{"address":"tlive","state":"live"}'
`,
      { mode: 0o700 },
    );
    vi.stubEnv("HC_SOCKET", join(root, "unowned.sock"));
    vi.stubEnv("HC_TERMINAL_SOCKET", join(root, "unowned.sock"));
    vi.stubEnv("HC_TERMINAL_ID", "tunowned");
    const state = track("core", "tlive", "core");
    state.mux = "herdr-core";
    const gate = Promise.withResolvers<Stats>();
    const socketStat = vi.mocked(stat).mockReturnValueOnce(gate.promise);
    const heartbeat = delay(0);
    let settled = false;
    const refresh = execute(statusTool, state.id).finally(() => {
      settled = true;
    });
    try {
      await heartbeat;
      expect(socketStat).toHaveBeenCalledWith(state.muxServer);
      expect(settled).toBe(false);
      expect(calls()).toEqual([]);
    } finally {
      gate.resolve({ isSocket: () => true } as Stats);
      await refresh;
    }
    expect(calls()).toEqual([state.muxServer]);
    expect(state.status).toBe("running");
  });

  it.each([statusTool, artifactTool])(
    "%s shares the listing for one route, separates servers, and leaves the parent responsive",
    async (name) => {
      const a = track("a", "%1", "a");
      track("same-server", "%2", "a").muxSession = "another-owned-session";
      const finished = join(root, "slow-finished");
      const b = track("b", "%1", "b");
      const unavailable = track("unavailable", "%1", "unavailable");
      const completion = appendCompletionEvent(
        artifactPath(root, unavailable.id),
        {
          turnId: "turn-fixture",
          outcome: "done",
          source: "agent_settled",
        },
      );
      if (!completion) throw new Error("fixture completion was not written");
      const started = performance.now();
      let resultMs = 0;
      // Schedule a real timer before the tool call. It and an unrelated status
      // lookup must finish while the fixture executable is still sleeping.
      const heartbeat = delay(25).then(() => ({
        pending: resultMs === 0 && !existsSync(finished),
        elapsedMs: performance.now() - started,
      }));
      const refresh = execute(name).finally(() => {
        resultMs = performance.now() - started;
      });
      const { pending: pendingAtHeartbeat, elapsedMs: heartbeatMs } =
        await heartbeat;
      const unrelatedStarted = performance.now();
      const unrelated = await execute(statusTool, "not-in-this-session");
      const unrelatedMs = performance.now() - unrelatedStarted;
      const pendingAfterUnrelated = resultMs === 0 && !existsSync(finished);
      const result = await refresh;
      if (process.env.PI_STATUS_HEARTBEAT_REPORT === "1") {
        console.info(
          `${name}: heartbeat=${heartbeatMs.toFixed(1)}ms, list result=${resultMs.toFixed(1)}ms, unrelated lookup=${unrelatedMs.toFixed(1)}ms`,
        );
      }
      expect(pendingAtHeartbeat).toBe(true);
      expect(unrelated.structuredContent).toMatchObject({
        status: "not_found",
      });
      expect(pendingAfterUnrelated).toBe(true);
      expect(existsSync(finished)).toBe(true);
      expect(calls().sort()).toEqual(
        [a.muxServer, b.muxServer, unavailable.muxServer].sort(),
      );
      expect(result.structuredContent).toMatchObject({ count: 4 });
      expect(a.status).toBe("running");
      expect(b.status).toBe("exited");
      expect(unavailable.status).toBe("unknown");
      if (name === artifactTool) {
        expect(result.structuredContent).toMatchObject({
          artifacts: expect.arrayContaining([
            {
              id: unavailable.id,
              name: unavailable.name,
              status: "unknown",
              lastUpdate: completion.ts,
            },
          ]),
        });
      }
    },
  );

  it("uses a fresh observation instead of a warmed pane-probe cache", async () => {
    const state = track("cached", "%3", "b");
    const mux = new TmuxMultiplexer();
    __setTmuxMultiplexer(mux);
    expect(
      await mux.getPaneLivenessAsync(
        state.paneId,
        state.muxSession,
        state.muxServer,
      ),
    ).toBe("alive");
    writeFileSync(join(root, "listing-changed"), "");
    await execute(statusTool, state.id);
    expect(calls()).toEqual([state.muxServer, state.muxServer]);
    expect(state.status).toBe("exited");
  });

  it("coalesces Zellij listings within each session, not across sessions", async () => {
    vi.stubEnv("ZELLIJ_SESSION_NAME", "unowned");
    writeFileSync(
      join(root, "zellij"),
      `#!/bin/sh
printf '%s\\n' "$2" >> "$FIXTURE/calls"
[ "$1" = --session ] && [ "$3" = action ] && [ "$4" = list-panes ] || exit 1
case "$2" in
  first) printf '%s\\n' '[{"id":1},{"id":2,"exited":true}]';;
  second) printf '%s\\n' '[{"id":1,"is_plugin":true}]';;
  *) exit 1;;
esac
`,
      { mode: 0o700 },
    );
    const a = track("first-live", "terminal_1", "a");
    const b = track("first-exited", "2", "a");
    const c = track("second-plugin", "terminal_1", "a");
    Object.assign(a, {
      mux: "zellij",
      muxSession: "first",
      muxServer: undefined,
    });
    Object.assign(b, {
      mux: "zellij",
      muxSession: "first",
      muxServer: undefined,
    });
    Object.assign(c, {
      mux: "zellij",
      muxSession: "second",
      muxServer: undefined,
    });
    await execute(statusTool);
    expect(calls().sort()).toEqual(["first", "second"]);
    expect(a.status).toBe("running");
    expect(b.status).toBe("exited");
    expect(c.status).toBe("exited");
  });

  it("preserves folded exit codes, cancellation, and idle semantics", async () => {
    const exited = track("done-dead", "%1", "b");
    exited.lifecycle = {
      completionOutcome: "done",
      completionSource: "explicit",
      completionExitCode: 0,
    };
    const cancelled = track("cancelled", "%2", "b");
    cancelled.lifecycle = { parentCancelled: true };
    const idle = track("done-alive", "%3", "b");
    idle.lifecycle = { completionOutcome: "done" };
    await execute(statusTool);
    expect(calls()).toEqual([exited.muxServer]);
    expect(exited).toMatchObject({ status: "exited", exitCode: 0 });
    expect(cancelled.status).toBe("cancelled");
    expect(idle.status).toBe("idle");
  });

  function installSnapshotProbe() {
    const mux = new TmuxMultiplexer();
    __setTmuxMultiplexer(mux);
    return vi.spyOn(mux, "getPaneLivenessSnapshotAsync");
  }

  it("bounds active liveness probes across distinct routes", async () => {
    for (let i = 0; i < 9; i++) track(String(i), "%1", `server-${i}`);
    const terminal = track("cancelled", "%1", "cancelled");
    terminal.status = "cancelled";
    const gate = Promise.withResolvers<void>();
    const snapshot = installSnapshotProbe().mockImplementation(async () => {
      await gate.promise;
      return () => "alive";
    });
    const refresh = execute(statusTool);
    const activeWhileHeld = snapshot.mock.calls.length;
    gate.resolve();
    await refresh;
    expect(activeWhileHeld).toBe(4);
    expect(snapshot).toHaveBeenCalledTimes(9);
    expect(terminal.status).toBe("cancelled");
  });

  it("does not publish or apply results across a generation change", async () => {
    const state = track("old", "%1", "b");
    const probe = Promise.withResolvers<() => PaneLiveness>();
    installSnapshotProbe().mockReturnValue(probe.promise);
    const refresh = execute(statusTool, state.id);
    advanceSessionScopeGeneration(scope.id);
    probe.resolve(() => "dead");
    expect((await refresh).structuredContent).toMatchObject({
      status: "not_found",
    });
    expect(state.status).toBe("running");
  });

  it("does not apply a result after a child ID is replaced", async () => {
    const original = track("replaced", "%1", "b");
    const probe = Promise.withResolvers<() => PaneLiveness>();
    installSnapshotProbe().mockReturnValue(probe.promise);
    const refresh = execute(statusTool, original.id);
    const replacement = track(original.id, "%3", "b");
    probe.resolve(() => "dead");
    expect((await refresh).structuredContent).toMatchObject({
      status: "not_found",
    });
    expect(original.status).toBe("running");
    expect(replacement.status).toBe("running");
  });

  it("does not overwrite newer observations or an advanced artifact turn", async () => {
    const state = track("race", "%1", "b");
    const older = Promise.withResolvers<() => PaneLiveness>();
    const advanced = Promise.withResolvers<() => PaneLiveness>();
    installSnapshotProbe()
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce(() => "alive")
      .mockReturnValueOnce(advanced.promise);
    const first = execute(statusTool, state.id);
    await execute(statusTool, state.id);
    older.resolve(() => "dead");
    await first;
    expect(state.status).toBe("running");
    const third = execute(statusTool, state.id);
    state.eventByteCursor = 50;
    state.activeTurnId = "next-turn";
    advanced.resolve(() => "dead");
    await third;
    expect(state.status).toBe("running");
  });

  it("coalesces a delayed cmux socket listing without blocking parent work", async () => {
    const socketPath = join(root, "c.sock");
    const workspace = "00000000-0000-0000-0000-000000000001";
    const paneId = "00000000-0000-0000-0000-000000000002";
    const dead = "00000000-0000-0000-0000-000000000003";
    const requests: unknown[] = [];
    const gate = Promise.withResolvers<void>();
    const server = createServer((socket) => {
      createInterface({ input: socket }).once("line", (line) => {
        const request = JSON.parse(line);
        requests.push(request);
        void gate.promise.then(() =>
          socket.end(
            JSON.stringify({
              id: request.id,
              ok: true,
              result: {
                workspace_id: workspace,
                surfaces: [{ type: "terminal", id: paneId }],
              },
            }) + "\n",
          ),
        );
      });
    });
    const listening = once(server, "listening");
    server.listen(socketPath);
    await listening;
    const a = track("cmux-alive", paneId, "c");
    const b = track("cmux-dead", dead, "c");
    Object.assign(a, { mux: "cmux", muxSession: workspace });
    Object.assign(b, { mux: "cmux", muxSession: workspace });
    const refresh = execute(statusTool);
    try {
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      expect(
        (await execute(statusTool, "missing")).structuredContent,
      ).toMatchObject({ status: "not_found" });
    } finally {
      gate.resolve();
      await Promise.all([
        refresh,
        new Promise<void>((resolve) => server.close(() => resolve())),
      ]);
    }
    expect(requests).toEqual([
      expect.objectContaining({
        method: "surface.list",
        params: { workspace_id: workspace },
      }),
    ]);
    expect(a.status).toBe("running");
    expect(b.status).toBe("exited");
  });
});
