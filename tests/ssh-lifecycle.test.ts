import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { pollArtifactChanges } from "../src/artifact-poller";
import { cancelAllFlows } from "../src/cancel-all-flows";
import { registerCancelAllFlows } from "../src/cancel-all-flows-registration";
import { registerSessionHandlers } from "../src/session-handlers";
import { cleanupOldArtifacts } from "../src/artifact";
import {
  loadInteractiveStates,
  readPendingCancellationWriteId,
} from "../src/artifact";
import {
  clearCompletionCoordinator,
  flushCompletionManifests,
  registerCompletionCoordinator,
  settleCompletionParentTurn,
} from "../src/completion-coordinator";
import { registerInteractiveSupervisor } from "../src/interactive-supervisor-registration";
import { showInteractiveSupervisor } from "../src/interactive-supervisor-ui";
import { commandExists } from "../src/multiplexer-contracts";
import { rehydrateInteractiveSubagents } from "../src/rehydrate";
import {
  advanceSessionScopeGeneration,
  clearSessionScopes,
  sessionOwner,
} from "../src/session-scope";
import {
  createRootSpawnTreeContext,
  parseSpawnTreeContext,
} from "../src/spawn-tree-context";
import { poll } from "../src/ssh";
import { registerChildProtocol } from "../src/child-protocol";
import {
  acquireRuntimeChildArtifactOwnership,
  CHILD_ARTIFACT_BOOTSTRAP_ENV,
  resetRuntimeChildArtifactOwnershipForTests,
} from "../src/child-artifact-ownership";
import { makeState } from "./subagent-rehydrate-helpers";
import { __setTmuxMultiplexer, type Multiplexer } from "../src/multiplexer";
import { registerInteractiveSubagentState } from "../src/interactive-tmux";
import { registerInteractiveSubagentTools } from "../src/tools/interactive";
import { createTestSessionScope } from "./session-scope-fixture";
import { cliStdio, installTmuxFixture } from "./helpers/tmux-fixture";

vi.mock("../src/interactive-supervisor-ui", async (original) => ({
  ...(await original<typeof import("../src/interactive-supervisor-ui")>()),
  showInteractiveSupervisor: vi.fn(),
}));

const online = 'test "$3" = dev || exit 255; exec sh -c "$4"';
const offline = "exit 255";
const lostReply = 'sh -c "$4"; exit 255';
const idlePi = 'wait_for "$ARTIFACT_DIR/finish"';
const cleanups: Array<() => Promise<void>> = [];
const pollers = globalThis as typeof globalThis & {
  __piSubagenturaInteractivePollerHandle?: NodeJS.Timeout;
};
const initialPoller = pollers.__piSubagenturaInteractivePollerHandle;

afterEach(async () => {
  // A simulated replacement can leave our original test scope registered.
  const timer = pollers.__piSubagenturaInteractivePollerHandle;
  if (timer && timer !== initialPoller) {
    clearInterval(timer);
    pollers.__piSubagenturaInteractivePollerHandle = initialPoller;
  }
  try {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  } finally {
    clearSessionScopes();
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    __setTmuxMultiplexer(undefined);
    resetRuntimeChildArtifactOwnershipForTests();
  }
});

function fixture(maxNodes = 8) {
  // Keep the socket path below the Unix limit, even on macOS.
  const home = fs.mkdtempSync("/tmp/pi-ssh-");
  const cwd = join(home, "parent");
  const remote = join(home, "remote 'workspace");
  fs.mkdirSync(cwd);
  fs.mkdirSync(remote);
  for (const key of Object.keys(process.env)) {
    if (/^(TMUX|HERDR_|HC_|WEZTERM_|KITTY_|ZELLIJ|CMUX_|REX_|SSH_)/.test(key))
      vi.stubEnv(key, undefined);
  }
  const dispose = installTmuxFixture(home, home);
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", cwd);
  vi.stubEnv("PATH", `${home}:${process.env.PATH}`);
  const executable = (name: string, body: string) =>
    fs.writeFileSync(
      join(home, name),
      `#!/bin/sh
${name === "node" ? cliStdio : ""}
wait_for() {
  attempts=0
  while [ -d "$HOME/launches" ] && [ ! -e "$1" ]; do
    attempts=$((attempts + 1))
    [ "$attempts" -lt 1200 ] || exit 1
    sleep 0.05
  done
}
${body}
`,
      { mode: 0o700 },
    );
  const ssh = (script: string) => executable("ssh", script);
  ssh(online);
  executable(
    "pi",
    `test "$1" = --session || exit 1
printf '%s' "$2" > "$ARTIFACT_DIR/actual-session"
echo ok > "$ARTIFACT_DIR/output.md"
"$ARTIFACT_DIR/cli.mjs" done 0
${idlePi}`,
  );
  const entries: Array<{
    type: "custom";
    id: string;
    parentId: null;
    timestamp: string;
    customType: string;
    data: unknown;
  }> = [];
  const scope = createTestSessionScope({
    sessionManager: {
      getSessionId: () => "parent",
      getSessionDir: () => cwd,
      getEntries: () => entries,
    },
    spawnTreeContext: parseSpawnTreeContext({
      ...createRootSpawnTreeContext("parent", cwd),
      maxNodes,
    }),
  });
  const owner = sessionOwner(scope);
  cleanups.push(async () => {
    clearCompletionCoordinator(owner);
    try {
      const root = join(home, ".pi/ssh");
      if (fs.existsSync(root)) {
        for (const id of fs.readdirSync(root)) {
          if (
            /^[a-f0-9]{16}$/.test(id) &&
            fs.existsSync(join(root, id, ".zellij-launch"))
          )
            spawnSync("zellij", ["kill-session", `pi-${id}`]);
        }
      }
    } finally {
      await dispose();
    }
  });
  const tools = new Map();
  const sendMessage = vi.fn();
  const pi = scope.pi;
  Object.assign(pi, {
    on: vi.fn(),
    appendEntry: (customType: string, data: unknown) => {
      entries.push({
        type: "custom",
        id: String(entries.length),
        parentId: null,
        timestamp: new Date().toISOString(),
        customType,
        data,
      });
    },
    registerEntryRenderer: vi.fn(),
    sendMessage,
  });
  pi.registerTool = (t) => tools.set(t.name, t);
  registerCompletionCoordinator(pi, scope);
  registerInteractiveSubagentTools(pi, scope);
  const confirm = vi.fn(
    async (
      _title: string,
      _message: string,
      _opts?: { signal?: AbortSignal },
    ) => true,
  );
  const ui = { hasUI: true, ui: { confirm } };
  const run = (name: string, args: object, signal?: AbortSignal) =>
    tools
      .get(name)
      .execute(name, args, signal, undefined, { ...scope, cwd, ...ui });
  const launch = (options: object = {}, signal?: AbortSignal) =>
    run(
      "subagent_interactive",
      { host: "dev", cwd: remote, task: "count", ...options },
      signal,
    );
  const start = async (options: object = {}) => {
    const result = await launch(options);
    expect(result.isError, result.content[0].text).not.toBe(true);
    return scope.interactiveStates.get(result.details.id)!;
  };
  const reload = (id: string) => {
    scope.interactiveStates.clear();
    rehydrateInteractiveSubagents(cwd, "parent", entries, scope);
    return scope.interactiveStates.get(id)!;
  };
  const cancel = (jobId: string) =>
    run("cancel_interactive_subagent", { jobId });
  const tick = () => pollArtifactChanges(pi, owner);
  const dir = (id: string) => join(home, ".pi/ssh", id);
  type State = Awaited<ReturnType<typeof start>>;
  const wrapperPid = (id: string) => {
    const started = fs.readFileSync(join(dir(id), "started"), "utf8");
    const pid = Number(started.trim().split(" ")[1]);
    expect(Number.isSafeInteger(pid) && pid > 1).toBe(true);
    return pid;
  };
  const waitForExit = async (id: string) => {
    const pid = wrapperPid(id);
    await vi.waitFor(
      () => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/),
      { timeout: 5000 },
    );
  };
  const confirmedClaim = (s: State) => {
    const claim = readPendingCancellationWriteId(s.artifactDir);
    expect(claim).toBeTruthy();
    expect(s.status).toBe("cancelled");
    expect(fs.readFileSync(join(dir(s.id), "confirmed"), "utf8")).toBe(claim);
    return claim;
  };
  // A stop receipt can precede the EXIT trap. Fold the final ledger before
  // checking retirement: an earlier batch may already contain the receipt.
  const drainStops = async (...states: State[]) => {
    const claims = states.map(confirmedClaim);
    for (const state of states) {
      await waitForExit(state.id);
      expect(await poll(state)).toBe("dead");
    }
    await vi.waitFor(
      async () => {
        await tick();
        for (const state of states)
          expect(loadInteractiveStates(cwd)?.states[state.id]).toBeUndefined();
      },
      { timeout: 5000 },
    );
    for (const [i, s] of states.entries()) {
      expect(s.lifecycle?.parentCancellationEventId).toBe(claims[i]);
      expect(fs.readFileSync(join(s.artifactDir, ".ssh-exited"), "utf8")).toBe(
        s.paneId,
      );
      expect(readPendingCancellationWriteId(s.artifactDir)).toBeUndefined();
    }
  };
  const holdKillReply = (id: string) => {
    const pid = wrapperPid(id);
    fs.renameSync(join(home, "tmux"), join(home, "real-tmux"));
    executable(
      "tmux",
      `real-tmux "$@" || exit $?
if [ "$3" = kill-pane ]; then
  touch "$HOME/killed"
  wait_for "$HOME/release"
fi`,
    );
    return {
      wait: () =>
        vi.waitFor(
          () => {
            expect(fs.existsSync(join(home, "killed"))).toBe(true);
            expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
          },
          { timeout: 3500 },
        ),
      release: () => fs.writeFileSync(join(home, "release"), ""),
    };
  };
  return {
    holdKillReply,
    wrapperPid,
    waitForExit,
    confirmedClaim,
    drainStops,
    confirm,
    ui,
    scope,
    owner,
    run,
    start,
    launch,
    cancel,
    reload,
    tick,
    ssh,
    dir,
    sendMessage,
    executable,
    cwd,
    home,
  };
}

it.skipIf(
  !commandExists("zellij") ||
    !spawnSync("zellij", ["attach", "--help"], {
      encoding: "utf8",
    }).stdout?.includes("--close-on-exit"),
)(
  "runs, recovers, messages and stops a remote Zellij pane",
  async () => {
    const f = fixture();
    vi.stubEnv("ZELLIJ_SOCKET_DIR", f.home);
    vi.stubEnv("TERM", undefined);
    const s = await f.start({ mux: "zellij" });
    expect(s.mux).toBe("zellij");
    expect(s.attachCommand).toBe(`ssh -t -- dev zellij attach pi-${s.id}`);
    const restored = f.reload(s.id);
    expect(restored.attachCommand).toBe(s.attachCommand);
    expect(await poll(restored)).toBe("alive");
    const sent = await f.run("send_interactive_subagent_message", {
      id: s.id,
      message: "hello",
    });
    expect(sent.details.status).toBe("sent");
    await f.cancel(s.id);
    expect(fs.existsSync(join(f.dir(s.id), "confirmed"))).toBe(true);
  },
  20000,
);

describe.skipIf(!commandExists("tmux"))("SSH lifecycle", () => {
  it("returns remote attach and focus commands before recovery", async () => {
    const f = fixture();
    const s = await f.start();
    const command = `ssh -t -- dev tmux -L pi-${s.id} attach -t pi-${s.id}`;
    expect(s.attachCommand).toBe(command);
    expect(s.selectPaneCommand).toBe(command);
  });

  it("drains every wrapper group before removing the SSH fixture", async () => {
    const f = fixture();
    fs.symlinkSync(process.execPath, join(f.home, "real-node"));
    f.executable(
      "node",
      `if [ "$2" = process-exit ]; then
  sleep 0.3
  test -d "$ARTIFACT_DIR" || exit 1
fi
exec real-node "$@"`,
    );
    const groups: number[] = [];
    for (let i = 0; i < 2; i++) {
      const state = await f.start();
      const dir = f.dir(state.id);
      await vi.waitFor(
        () => expect(fs.existsSync(join(dir, "outputs"))).toBe(true),
        { timeout: 5000 },
      );
      const group = Number(
        fs.readFileSync(join(dir, "started"), "utf8").split(" ")[1],
      );
      expect(group).toBeGreaterThan(1);
      groups.push(group);
    }
    onTestFinished(() => {
      expect(fs.existsSync(f.home)).toBe(false);
      for (const group of groups)
        expect(() => process.kill(-group, 0)).toThrow(/ESRCH/);
    });
  });

  it("keeps a stopped group launch independent when its acknowledgement arrives late", async () => {
    const f = fixture();
    f.ssh('sh -c "$4"; touch "$HOME/waiting"; wait_for "$HOME/release"');
    const launch = f.launch({
      completionPolicy: "group",
      completionGroupId: "late",
    });
    try {
      await vi.waitFor(
        () => expect(fs.existsSync(join(f.home, "waiting"))).toBe(true),
        { timeout: 5000 },
      );
      f.ssh(online);
      expect((await cancelAllFlows(f.owner)).interactiveKilled).toBe(1);
    } finally {
      fs.writeFileSync(join(f.home, "release"), "");
    }
    expect((await launch).details.status).toBe("cancelled");
    const [s] = f.scope.interactiveStates.values();
    expect(loadInteractiveStates(f.cwd)?.states[s.id]).toMatchObject({
      completionPolicy: "each",
    });
    expect(f.reload(s.id).completionGroupId).toBeUndefined();
  });

  it("preserves a drained SSH exit across an offline status refresh before retirement", async () => {
    const f = fixture();
    f.executable("pi", idlePi);
    const s = await f.start();
    await f.cancel(s.id);
    f.confirmedClaim(s);
    await f.waitForExit(s.id);
    const status = () =>
      f.run("get_interactive_subagent_status", { jobId: s.id });
    await status();
    f.ssh(offline);
    await status();
    await f.tick();
    expect(loadInteractiveStates(f.cwd)?.states[s.id]).toBeUndefined();
    expect(readPendingCancellationWriteId(s.artifactDir)).toBeUndefined();
  });

  it("reacquires a dead writer exclusively for the same live pane after both kill and probe fail", async () => {
    const tmux = execFileSync("sh", ["-c", "command -v tmux"], {
      encoding: "utf8",
    }).trim();
    const f = fixture();
    f.executable("pi", idlePi);
    const s = await f.start();
    fs.symlinkSync(tmux, join(f.home, "real-tmux"));
    f.executable(
      "tmux",
      `if [ "$3" = kill-pane ]; then touch "$HOME/offline"; exit 1; fi
if [ "$3" = display-message ] && [ -e "$HOME/offline" ]; then exit 1; fi
exec real-tmux "$@"`,
    );
    await expect(f.cancel(s.id)).rejects.toThrow(/unconfirmed/);
    const claim = readPendingCancellationWriteId(s.artifactDir);
    expect(claim).toBeTruthy();
    const restored = f.reload(s.id);
    fs.unlinkSync(join(f.home, "offline"));
    const writer = join(f.dir(s.id), ".ssh-stop-writer");
    const original = fs.readFileSync(writer, "utf8");
    fs.writeFileSync(writer, JSON.stringify({ claim, pid: "unknown" }));
    await expect(f.cancel(s.id)).rejects.toThrow(/unconfirmed/);
    fs.writeFileSync(writer, original);
    f.executable(
      "tmux",
      `if [ "$3" = kill-pane ]; then
  echo kill >> "$HOME/retried"
  wait_for "$HOME/release"
fi
exec real-tmux "$@"`,
    );
    expect(await poll(restored)).toBe("alive");
    const contenders = [f.cancel(s.id), f.cancel(s.id)];
    const retries = Promise.allSettled(contenders);
    try {
      await vi.waitFor(
        () => expect(fs.existsSync(join(f.home, "retried"))).toBe(true),
        { timeout: 3200 },
      );
      await expect(Promise.race(contenders)).rejects.toThrow(/unconfirmed/);
      await expect(f.cancel(s.id)).rejects.toThrow(/unconfirmed/);
    } finally {
      fs.writeFileSync(join(f.home, "release"), "");
    }
    const replies = await retries;
    expect(replies.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(fs.readFileSync(join(f.home, "retried"), "utf8")).toBe("kill\n");
    expect(fs.readFileSync(join(f.dir(s.id), "confirmed"), "utf8")).toBe(claim);
  }, 30000);

  it.each(["before", "after"])(
    "recovers writer interruption %s stop-begin when the wrapper exits",
    async (stage) => {
      const f = fixture();
      fs.symlinkSync(process.execPath, join(f.home, "real-node"));
      f.executable(
        "node",
        `if [ "$2" = stop-begin ]; then
  ${stage === "after" ? 'real-node "$@" || exit 1' : ":"}
  touch "$HOME/finish"
  for n in $(seq 1 120); do grep -q '"process_exited"' "$ARTIFACT_DIR/events.ndjson" && break; sleep 0.02; done
  exit 1
fi
exec real-node "$@"`,
      );
      f.executable("pi", 'wait_for "$HOME/finish"; exit 1');
      const s = await f.start({
        completionPolicy: "group",
        completionGroupId: "interrupted",
      });
      await expect(f.cancel(s.id)).rejects.toThrow(/unconfirmed/);
      const claim = readPendingCancellationWriteId(s.artifactDir);
      expect(claim).toBeTruthy();
      const dir = f.dir(s.id);
      const pid = Number(
        fs.readFileSync(join(dir, "started"), "utf8").trim().split(" ")[1],
      );
      await vi.waitFor(
        () => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/),
        { timeout: 5000 },
      );
      const restored = f.reload(s.id);
      settleCompletionParentTurn(f.owner);
      expect((await f.cancel(s.id)).details.status).toBe("exited");
      await poll(restored);
      await f.tick();
      flushCompletionManifests(f.owner);
      expect(restored.lifecycle?.completionOutcome).toBe("error");
      expect(f.sendMessage).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(join(dir, "confirmed"))).toBe(false);
      expect(readPendingCancellationWriteId(s.artifactDir)).toBeUndefined();
    },
  );

  it.each([false, true])(
    "recovers a kill with no reply without claiming cancellation (prior terminal: %s)",
    async (prior) => {
      const tmux = execFileSync("sh", ["-c", "command -v tmux"], {
        encoding: "utf8",
      }).trim();
      const f = fixture();
      if (!prior) f.executable("pi", idlePi);
      const s = await f.start({
        completionPolicy: "group",
        completionGroupId: "stop-loss",
      });
      const dir = f.dir(s.id);
      const log = join(dir, "events.ndjson");
      if (prior)
        await vi.waitFor(
          () => expect(fs.readFileSync(log, "utf8")).toContain('"completion"'),
          { timeout: 5000 },
        );
      fs.symlinkSync(tmux, join(f.home, "real-tmux"));
      f.executable(
        "tmux",
        `real-tmux "$@" || exit $?
if [ "$3" = kill-pane ]; then echo killed >> "$HOME/kills"; exit 1; fi`,
      );
      await expect(f.cancel(s.id)).rejects.toThrow(/unconfirmed/);
      const claim = readPendingCancellationWriteId(s.artifactDir);
      expect(claim).toBeTruthy();
      const pid = Number(
        fs.readFileSync(join(dir, "started"), "utf8").trim().split(" ")[1],
      );
      await vi.waitFor(
        () => {
          expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
          expect(fs.readFileSync(log, "utf8")).toContain('"process_exited"');
        },
        { timeout: 5000 },
      );
      f.reload(s.id);
      expect((await f.cancel(s.id)).details.status).toBe("exited");
      expect.soft(readPendingCancellationWriteId(s.artifactDir)).toBe(claim);
      // A fresh-session shutdown before the fold must preserve the original
      // parent's recovery row and claim, not discard the pending result.
      f.scope.interactiveStates.clear();
      const hooks = new Map<string, Function>();
      registerSessionHandlers({
        on: (event: string, fn: Function) => hooks.set(event, fn),
      } as unknown as typeof f.scope.pi);
      const ctx = { cwd: f.cwd, sessionManager: f.scope.sessionManager };
      await hooks.get("session_start")!({ reason: "resume" }, ctx);
      await hooks.get("session_shutdown")!({ reason: "new" }, ctx);
      expect(loadInteractiveStates(f.cwd)?.states[s.id]).toBeDefined();
      expect(readPendingCancellationWriteId(s.artifactDir)).toBe(claim);
      const restored = f.reload(s.id);
      expect.soft(restored.status).toBe("exited");
      settleCompletionParentTurn(f.owner);
      expect((await f.cancel(s.id)).details.status).toBe("exited");
      await poll(restored);
      await f.tick();
      flushCompletionManifests(f.owner);
      expect(restored.lifecycle?.pendingStopAttemptId).toBeUndefined();
      expect(restored.lifecycle?.completionOutcome).toBe(
        prior ? "done" : "error",
      );
      const events = fs
        .readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const completions = events.filter((e) => e.type === "completion");
      expect(completions).toHaveLength(1);
      if (!prior)
        expect(completions[0]).toMatchObject({
          eventId: claim,
          source: "process_exit",
          outcome: "error",
          stopAttemptId: claim,
        });
      expect(fs.readFileSync(join(f.home, "kills"), "utf8")).toBe("killed\n");
      expect(f.sendMessage).toHaveBeenCalledTimes(1);
      expect(readPendingCancellationWriteId(s.artifactDir)).toBeUndefined();
      expect(loadInteractiveStates(f.cwd)?.states[s.id]).toBeUndefined();
    },
  );

  it.each([false, true])(
    "waits for the wrapper's final ledger after confirmed kill (fresh: %s)",
    async (fresh) => {
      const f = fixture(1);
      fs.symlinkSync(process.execPath, join(f.home, "real-node"));
      f.executable(
        "node",
        `if [ "$2" = process-exit ]; then
  touch "$HOME/delayed"
  wait_for "$HOME/release"
fi
exec real-node "$@"`,
      );
      f.executable("pi", idlePi);
      const s = await f.start();
      const dir = f.dir(s.id);
      let claim;
      try {
        if (fresh) {
          f.scope.interactiveStates.clear();
          const handlers = new Map<string, Function>();
          registerSessionHandlers({
            on: (event: string, fn: Function) => handlers.set(event, fn),
          } as unknown as typeof f.scope.pi);
          const ctx = { cwd: f.cwd, sessionManager: f.scope.sessionManager };
          await handlers.get("session_start")!({ reason: "resume" }, ctx);
          await handlers.get("session_shutdown")!({ reason: "new" }, ctx);
        } else expect((await f.cancel(s.id)).details.status).toBe("cancelled");
        const restored = f.reload(s.id);
        claim = f.confirmedClaim(restored);
        await vi.waitFor(
          () => expect(fs.existsSync(join(f.home, "delayed"))).toBe(true),
          { timeout: 5000 },
        );
        expect(() => process.kill(f.wrapperPid(s.id), 0)).not.toThrow();
        expect
          .soft(fs.existsSync(join(s.artifactDir, ".ssh-exited")))
          .toBe(false);
        expect(loadInteractiveStates(f.cwd)?.states[s.id]).toBeDefined();
        expect((await f.cancel(s.id)).details.status).toBe("cancelled");
        expect(await poll(restored)).toBe("alive");
        await f.tick();
        expect(loadInteractiveStates(f.cwd)?.states[s.id]).toBeDefined();
        expect(readPendingCancellationWriteId(s.artifactDir)).toBe(claim);
        expect((await f.launch()).details.error).toMatch(/max nodes/);
      } finally {
        fs.writeFileSync(join(f.home, "release"), "");
      }
      const recovered = f.reload(s.id);
      expect(f.confirmedClaim(recovered)).toBe(claim);
      settleCompletionParentTurn(f.owner);
      await f.drainStops(recovered);
      flushCompletionManifests(f.owner);
      const events = (d: string) =>
        fs
          .readFileSync(join(d, "events.ndjson"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
      const remote = events(dir);
      expect(events(s.artifactDir).map((e) => e.eventId)).toEqual(
        remote.map((e) => e.eventId),
      );
      expect(remote).toHaveLength(2);
      expect(remote.some((e) => e.type === "process_exited")).toBe(true);
      expect(remote.filter((e) => e.source === "parent")).toEqual([
        expect.objectContaining({ eventId: claim, outcome: "cancelled" }),
      ]);
      expect(f.sendMessage).toHaveBeenCalledTimes(1);
      expect((await f.start()).id).not.toBe(s.id);
    },
  );

  it("does not freeze the mirror between pane death and the stop receipt", async () => {
    const f = fixture();
    f.executable("pi", idlePi);
    const s = await f.start();
    const dir = f.dir(s.id);
    const gate = f.holdKillReply(s.id);
    const stop = f.cancel(s.id);
    try {
      await gate.wait();
      expect(await poll(s)).toBe("dead");
      expect(fs.existsSync(join(dir, "confirmed"))).toBe(false);
    } finally {
      gate.release();
      await stop;
    }
    const claim = readPendingCancellationWriteId(s.artifactDir);
    expect(claim).toBeTruthy();
    await poll(s);
    await f.tick();
    expect(s.lifecycle?.parentCancellationEventId).toBe(claim);
    expect(readPendingCancellationWriteId(s.artifactDir)).toBeUndefined();
  });

  it("does not open a new claim for an already drained natural exit", async () => {
    const f = fixture();
    f.executable("pi", "exit 0");
    const s = await f.start();
    await vi.waitFor(async () => expect(await poll(s)).toBe("dead"), {
      timeout: 5000,
    });
    f.ssh(offline);
    expect((await f.cancel(s.id)).details.status).toBe("exited");
    expect(readPendingCancellationWriteId(s.artifactDir)).toBeUndefined();
  });

  it("preserves local round-robin progress through an SSH-only refresh", async () => {
    const f = fixture();
    const remote = await f.start();
    await vi.waitFor(
      () =>
        expect(
          fs.readFileSync(join(f.dir(remote.id), "events.ndjson"), "utf8"),
        ).toContain('"completion"'),
      { timeout: 5000 },
    );
    __setTmuxMultiplexer({
      name: "tmux",
      getPaneLivenessAsync: async () => "alive",
    } as unknown as Multiplexer);
    const states = Array.from({ length: 256 }, (_, index) => {
      const local = makeState(f.cwd, "local-" + index);
      delete local.parentSessionId;
      registerInteractiveSubagentState(local, f.scope);
      return local;
    });
    const tail = states.at(-1)!;
    fs.mkdirSync(tail.artifactDir);
    fs.writeFileSync(
      join(tail.artifactDir, "events.ndjson"),
      JSON.stringify({
        version: 2,
        type: "turn_started",
        status: "running",
        ts: 1,
        turnId: "last",
        eventId: "last-start",
      }) + "\n",
    );
    await f.tick();
    expect(tail.lifecycle?.currentTurnId).toBeUndefined();
    await vi.waitFor(
      () => expect(remote.lifecycle?.completionOutcome).toBe("done"),
      { timeout: 5000 },
    );
    await f.tick();
    expect(tail.lifecycle?.currentTurnId).toBe("last");
  });

  it.each([false, true])(
    "mirrors real child hook snapshots once after reload (linked home: %s)",
    async (linked) => {
      const f = fixture();
      vi.stubEnv("HOME", fs.realpathSync(f.home));
      if (linked) {
        fs.mkdirSync(join(f.home, "private"));
        fs.symlinkSync(join(f.home, "private"), join(f.home, ".pi"));
      }
      f.executable("pi", idlePi);
      const state = await f.start();
      const remote = f.dir(state.id);
      const bootstrap = fs
        .readdirSync(remote)
        .find((name) => name.startsWith(".child-artifact-bootstrap-"))!;
      vi.stubEnv("ARTIFACT_DIR", remote);
      vi.stubEnv(CHILD_ARTIFACT_BOOTSTRAP_ENV, join(remote, bootstrap));
      const hooks = new Map<string, Function>();
      registerChildProtocol(
        {
          on: (event: string, fn: Function) => hooks.set(event, fn),
        } as unknown as typeof f.scope.pi,
        acquireRuntimeChildArtifactOwnership()!,
      );
      const entries: object[] = [];
      const ctx = { sessionManager: { getEntries: () => entries } };
      hooks.get("before_agent_start")!({}, ctx);
      entries.push({
        type: "message",
        id: "turn-a",
        message: { role: "user" },
      });
      hooks.get("turn_start")!({ timestamp: Date.now() }, ctx);
      fs.writeFileSync(join(remote, "output.md"), "draft");
      await poll(state);
      const draft = await f.run("read_subagent_artifact", { id: state.id });
      expect.soft(draft.structuredContent.output).toBe("draft");
      hooks.get("agent_end")!({ messages: [] }, ctx);
      hooks.get("agent_settled")!({ aborted: false }, ctx);
      const restored = f.reload(state.id);
      settleCompletionParentTurn(f.owner);
      expect(await poll(restored)).toBe("alive");
      await f.tick();
      flushCompletionManifests(f.owner);
      expect(f.sendMessage).toHaveBeenCalledTimes(1);
      const result = await f.run("read_subagent_artifact", {
        id: state.id,
        turnId: "turn-a",
      });
      expect(result.structuredContent.output).toBe("draft");
      await f.tick();
      expect(f.sendMessage).toHaveBeenCalledTimes(1);
    },
  );

  it("releases capacity when ssh exits 255 before the remote reader starts", async () => {
    const f = fixture(1);
    f.ssh(offline);
    expect((await f.launch()).isError).toBe(true);
    f.ssh(online);
    f.scope.interactiveStates.clear();
    rehydrateInteractiveSubagents(f.cwd, "parent", [], f.scope);
    expect(f.scope.interactiveStates.size).toBe(0);
    await f.start();
  });

  it.each(["before", "after", "lost"])(
    "never publishes a launch aborted %s dispatch",
    async (stage) => {
      const f = fixture(1);
      const barrier = 'touch "$HOME/waiting"; wait_for "$HOME/release"';
      f.ssh(
        stage === "before"
          ? barrier + '; exec sh -c "$4"'
          : 'sh -c "$4"; ' + barrier + (stage === "lost" ? "; exit 255" : ""),
      );
      const controller = new AbortController();
      const launched = f.launch({}, controller.signal);
      try {
        await vi.waitFor(
          () => expect(fs.existsSync(join(f.home, "waiting"))).toBe(true),
          { timeout: 5000 },
        );
        controller.abort();
        f.ssh(online);
      } finally {
        fs.writeFileSync(join(f.home, "release"), "");
      }
      const result = await launched;
      expect(result.details.status).toBe("cancelled");
      const root = join(f.home, ".pi/ssh");
      const ids = fs.existsSync(root) ? fs.readdirSync(root) : [];
      if (stage === "before") expect(ids).toHaveLength(0);
      else {
        expect(ids).toHaveLength(1);
        await f.drainStops(f.scope.interactiveStates.get(ids[0])!);
      }
      expect(await poll(await f.start())).toBe("alive");
    },
  );

  it("retains the same abort claim through an offline stop and reload", async () => {
    const f = fixture(1);
    f.ssh('sh -c "$4"; touch "$HOME/waiting"; wait_for "$HOME/release"');
    const controller = new AbortController();
    const launch = f.launch(
      { completionPolicy: "group", completionGroupId: "aborted" },
      controller.signal,
    );
    try {
      await vi.waitFor(
        () => expect(fs.existsSync(join(f.home, "waiting"))).toBe(true),
        { timeout: 5000 },
      );
      controller.abort();
      f.ssh(offline);
    } finally {
      fs.writeFileSync(join(f.home, "release"), "");
    }
    const result = await launch;
    expect(result.details.status).toBe("cancelled");
    expect(result.details.error).toMatch(/unconfirmed/);
    const [s] = f.scope.interactiveStates.values();
    const claim = readPendingCancellationWriteId(s.artifactDir);
    expect(claim).toBeTruthy();
    const row = loadInteractiveStates(f.cwd)!.states[s.id];
    expect.soft(row.completionGroupId).toBeUndefined();
    expect((await f.launch()).details.error).toMatch(/max nodes/);
    f.ssh(online);
    const restored = f.reload(s.id);
    // The first online poll resumes the pending abort, not necessarily its exit.
    expect(await poll(restored)).not.toBe("unknown");
    expect(f.confirmedClaim(restored)).toBe(claim);
    await f.drainStops(restored);
    await f.start();
  });

  it("records remote cancellation snapshots and never loses a confirmed stop behind earlier events", async () => {
    const f = fixture();
    vi.stubEnv("SUBAGENT_CANCEL_SNAPSHOT", "full");
    vi.stubEnv("SUBAGENT_CANCEL_SNAPSHOT_DIR", join(f.home, "snapshots"));
    const s = await f.start();
    await vi.waitFor(
      () => expect(fs.existsSync(join(f.dir(s.id), "outputs"))).toBe(true),
      { timeout: 4000 },
    );
    const cancelled = await f.cancel(s.id);
    expect.soft(cancelled.details.cancellationSnapshot?.status).toBe("written");
    await f.tick();
    expect.soft(s.status).toBe("cancelled");
    if (loadInteractiveStates(f.cwd)?.states[s.id])
      expect(f.reload(s.id).status).toBe("cancelled");
    expect(
      JSON.parse(fs.readFileSync(s.cancellationSnapshot!.path!, "utf8")).files
        .sessionFile,
    ).toEqual({ path: s.sessionFile, remote: true });
  });

  it("mirrors 200 complete events without duplicates, even across offset replay", async () => {
    const f = fixture();
    f.executable("pi", idlePi);
    const s = await f.start();
    const lines = Array.from({ length: 201 }, (_, n) =>
      JSON.stringify({
        version: 2,
        eventId: "id-" + n,
        turnId: "turn",
        ts: 300 - n,
        type: "tool_activity",
        status: "running",
        phase: "start",
        tool: "check",
        summary: "é",
      }),
    );
    const path = join(f.dir(s.id), "events.ndjson");
    fs.writeFileSync(path, lines.join("\n"));
    const local = join(s.artifactDir, "events.ndjson");
    const ids = () =>
      fs
        .readFileSync(local, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).eventId);
    expect(await poll(s)).toBe("alive");
    expect(ids()).toHaveLength(200);
    fs.unlinkSync(join(s.artifactDir, ".ssh-offset"));
    fs.appendFileSync(path, "\n");
    await poll(f.reload(s.id));
    expect(ids()).toEqual(lines.map((line) => JSON.parse(line).eventId));
  });

  it("drains bounded batches promptly and does not publish an old generation's reply", async () => {
    const f = fixture();
    f.executable("pi", idlePi);
    const s = await f.start();
    const remote = join(f.dir(s.id), "events.ndjson");
    const local = join(s.artifactDir, "events.ndjson");
    const events = Array.from(
      { length: 600 },
      (_, n) =>
        JSON.stringify({
          version: 2,
          eventId: "event-" + n,
          turnId: "turn-" + n,
          ts: 1,
          type: "turn_started",
          status: "running",
        }) + "\n",
    ).join("");
    fs.writeFileSync(remote, events);
    f.ssh('sh -c "$4"; touch "$HOME/waiting"; wait_for "$HOME/release"');
    const stale = poll(s);
    let current;
    try {
      await vi.waitFor(
        () => expect(fs.existsSync(join(f.home, "waiting"))).toBe(true),
        { timeout: 4000 },
      );
      current = f.reload(s.id);
      f.ssh(online);
    } finally {
      fs.writeFileSync(join(f.home, "release"), "");
    }
    expect(await stale).toBe("unknown");
    expect(fs.existsSync(local) && fs.statSync(local).size > 0).toBe(false);
    await f.tick();
    await vi.waitFor(
      () => expect(current.lifecycle?.currentTurnId).toBe("turn-599"),
      { timeout: 6000 },
    );
    expect(fs.readFileSync(local, "utf8").trim().split("\n")).toHaveLength(600);
    expect(loadInteractiveStates(f.cwd)?.states[s.id]?.eventByteCursor).toBe(
      fs.statSync(local).size,
    );
  });

  it("does not let a stalled SSH host block local or healthy remote events and coalesces polling", async () => {
    const f = fixture();
    f.ssh('exec sh -c "$4"');
    const slow = await f.start({ host: "slow" });
    const fast = await f.start();
    await vi.waitFor(
      () =>
        expect(
          fs.readFileSync(join(f.dir(fast.id), "events.ndjson"), "utf8"),
        ).toContain('"completion"'),
      { timeout: 5000 },
    );
    const local = makeState(f.cwd, "12345678");
    delete local.parentSessionId;
    fs.mkdirSync(local.artifactDir);
    fs.writeFileSync(
      join(local.artifactDir, "events.ndjson"),
      JSON.stringify({
        version: 2,
        type: "turn_started",
        status: "running",
        ts: 1,
        turnId: "local",
        eventId: "local-start",
      }) + "\n",
    );
    __setTmuxMultiplexer({
      name: "tmux",
      getPaneLivenessAsync: async () => "alive",
    } as unknown as Multiplexer);
    registerInteractiveSubagentState(local, f.scope);
    const calls = join(f.home, "slow-calls");
    f.ssh(
      'if [ "$3" = slow ]; then echo call >> "$HOME/slow-calls"; wait_for "$HOME/release"; exit 255; fi; exec sh -c "$4"',
    );
    const tick = f.tick();
    try {
      await vi.waitFor(
        () => {
          expect(fs.existsSync(calls)).toBe(true);
          expect(local.lifecycle?.currentTurnId).toBe("local");
          expect(fast.lifecycle?.completionOutcome).toBe("done");
        },
        { timeout: 4000 },
      );
      await f.tick();
      expect(fs.readFileSync(calls, "utf8")).toBe("call\n");
    } finally {
      fs.writeFileSync(join(f.home, "release"), "");
      await tick;
    }
    await poll(slow);
    const count = fs.readFileSync(calls, "utf8");
    await f.tick();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fs.readFileSync(calls, "utf8")).toBe(count);
  });

  it("requires a user for each new destination before starting SSH", async () => {
    const f = fixture();
    f.ui.hasUI = false;
    expect((await f.launch()).isError).toBe(true);
    expect(f.confirm).not.toHaveBeenCalled();
    f.ui.hasUI = true;
    f.confirm.mockResolvedValueOnce(false);
    expect((await f.launch()).isError).toBe(true);
    expect(f.scope.interactiveStates.size).toBe(0);
    await f.start();
    await f.start();
    f.confirm.mockResolvedValueOnce(false);
    expect((await f.launch({ host: "other" })).isError).toBe(true);
    expect(
      f.confirm.mock.calls.map(
        ([, message]) => message.split("destination ")[1]?.split(" ")[0],
      ),
    ).toEqual(["dev", "dev", "other"]);
  });

  it("serializes SSH consent and requests context for each launch", async () => {
    const f = fixture();
    const destination = Promise.withResolvers<boolean>();
    const context = Promise.withResolvers<boolean>();
    f.confirm
      .mockImplementationOnce(() => destination.promise)
      .mockImplementationOnce(() => context.promise)
      .mockResolvedValue(false);
    const first = f.launch({ includeContext: true });
    const second = f.launch({ includeContext: false, context: "private" });
    await new Promise(setImmediate);
    expect(f.confirm).toHaveBeenCalledTimes(1);
    destination.resolve(true);
    await new Promise(setImmediate);
    expect(f.confirm).toHaveBeenCalledTimes(2);
    expect(f.confirm.mock.calls[1][1]).toContain("parent conversation");
    context.resolve(false);
    expect((await first).isError).toBe(true);
    expect((await second).isError).toBe(true);
    expect(f.confirm).toHaveBeenCalledTimes(3);
    expect(f.confirm.mock.calls[2][1]).toContain("supplied context");
    expect(f.scope.interactiveStates.size).toBe(0);
  });

  it("cancels queued SSH consent without releasing the active selector", async () => {
    const f = fixture();
    const active = Promise.withResolvers<boolean>();
    f.confirm
      .mockImplementationOnce(() => active.promise)
      .mockResolvedValue(false);
    const first = f.launch();
    const controller = new AbortController();
    const middle = f.launch({ host: "middle" }, controller.signal);
    const last = f.launch({ host: "last" });
    await new Promise(setImmediate);
    controller.abort();
    expect((await middle).details.status).toBe("cancelled");
    expect(f.confirm).toHaveBeenCalledTimes(1);
    active.resolve(false);
    expect((await first).isError).toBe(true);
    expect((await last).isError).toBe(true);
    expect(f.confirm).toHaveBeenCalledTimes(2);
    expect(f.confirm.mock.calls[1][1]).toContain("destination last ");
  });

  it.each(["destination", "context"])(
    "cancels active SSH consent for %s without accepting a late answer",
    async (stage) => {
      const f = fixture();
      const active = Promise.withResolvers<boolean>();
      const controller = new AbortController();
      if (stage === "context") f.confirm.mockResolvedValueOnce(true);
      f.confirm
        .mockImplementationOnce(() => active.promise)
        .mockResolvedValue(false);
      const first = f.launch({ includeContext: true }, controller.signal);
      await new Promise(setImmediate);
      const prompt = f.confirm.mock.calls.at(-1)!;
      expect(prompt[1]).toContain(
        stage === "context" ? "parent conversation" : "destination dev ",
      );
      controller.abort();
      expect(prompt[2]?.signal?.aborted).toBe(true);
      expect((await first).details.status).toBe("cancelled");
      const next = f.launch({ includeContext: true });
      await new Promise(setImmediate);
      expect(f.confirm.mock.calls.at(-1)).toBe(prompt);
      active.resolve(true);
      expect((await next).isError).toBe(true);
      expect(f.confirm.mock.calls.at(-1)).not.toBe(prompt);
      expect(f.confirm.mock.calls.at(-1)![1]).toBe(prompt[1]);
      expect(f.scope.interactiveStates.size).toBe(0);
    },
  );

  it("cancels active and queued SSH consent on shutdown", async () => {
    const f = fixture();
    const active = Promise.withResolvers<boolean>();
    f.confirm
      .mockImplementationOnce(() => active.promise)
      .mockResolvedValue(false);
    const first = f.launch();
    const next = f.launch();
    await new Promise(setImmediate);
    f.scope.lifecycle = "shutdown";
    advanceSessionScopeGeneration(f.scope.id);
    expect(f.confirm.mock.calls[0][2]?.signal?.aborted).toBe(true);
    expect((await first).isError).toBe(true);
    expect((await next).isError).toBe(true);
    active.resolve(true);
    await new Promise(setImmediate);
    expect(f.confirm).toHaveBeenCalledTimes(1);
    expect(f.scope.interactiveStates.size).toBe(0);
  });

  it("discards a destination approval if the session changes during the prompt", async () => {
    const f = fixture();
    f.confirm.mockImplementationOnce(async () => {
      f.scope.generation++;
      return true;
    });
    expect((await f.launch()).isError).toBe(true);
    expect(f.scope.interactiveStates.size).toBe(0);
  });

  it("asks separately before reading history or sending context on each launch", async () => {
    const f = fixture();
    const project = vi.fn(() => ({ messages: [] }));
    Object.assign(f.scope.sessionManager!, { buildSessionProjection: project });
    f.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect((await f.launch({ includeContext: true })).isError).toBe(true);
    expect(project).not.toHaveBeenCalled();
    await f.start({ includeContext: true });
    expect(project).toHaveBeenCalledOnce();
    f.confirm.mockResolvedValueOnce(false);
    expect(
      (await f.launch({ includeContext: false, context: "private note" }))
        .isError,
    ).toBe(true);
    expect(f.confirm).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(f.confirm.mock.calls)).not.toContain("private note");
    expect(f.scope.interactiveStates.size).toBe(1);
  });

  it.each(["missing cwd", "offline"])(
    "does not block a peer after a failed group launch: %s",
    async (failure) => {
      const f = fixture();
      const group = { completionPolicy: "group", completionGroupId: "team" };
      const peer = await f.start(group);
      if (failure === "offline") f.ssh(offline);
      const failed = await f.launch({ ...group, cwd: join(f.cwd, "missing") });
      expect(failed.isError).toBe(true);
      f.ssh(online);
      settleCompletionParentTurn(f.owner);
      await vi.waitFor(
        async () => {
          await f.tick();
          flushCompletionManifests(f.owner);
          expect(
            f.sendMessage.mock.calls.filter(
              ([m]) => m.customType === "subagent-manifest",
            ),
          ).toHaveLength(1);
        },
        { timeout: 4000 },
      );
      const states = Object.values(loadInteractiveStates(f.cwd)!.states);
      expect(states.find((s) => s.id === peer.id)?.completionGroupId).toBe(
        "team",
      );
      expect(
        states.filter((s) => s.id !== peer.id && s.completionGroupId),
      ).toHaveLength(0);
      if (failure === "missing cwd") expect(states).toHaveLength(1);
    },
  );

  it.each([false, true])(
    "can retry a stop that never arrived (reload: %s)",
    async (reload) => {
      const f = fixture();
      let s = await f.start();
      f.ssh(offline);
      await expect(f.cancel(s.id)).rejects.toThrow(/SSH/);
      const attempt = readPendingCancellationWriteId(s.artifactDir);
      expect(attempt).toBeTruthy();
      if (reload) s = f.reload(s.id);
      f.ssh(online);
      expect(await poll(s)).toBe("alive");
      expect((await f.cancel(s.id)).isError).not.toBe(true);
      expect(f.confirmedClaim(s)).toBe(attempt);
      await f.drainStops(s);
    },
  );

  it("reconciles a lost stop reply without issuing a second kill", async () => {
    const f = fixture();
    const s = await f.start();
    f.ssh(lostReply);
    await expect(f.cancel(s.id)).rejects.toThrow(/SSH/);
    f.reload(s.id);
    f.ssh(online);
    expect((await f.cancel(s.id)).isError).not.toBe(true);
    const events = fs
      .readFileSync(join(f.dir(s.id), "events.ndjson"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events.filter((e) => e.source === "parent")).toHaveLength(1);
  });

  it.each(["cancelObserved", "cancelSubtree"] as const)(
    "cancels the registered remote pane through the supervisor: %s",

    async (action) => {
      const f = fixture();
      const s = await f.start();
      const { pi, sessionManager } = f.scope;
      let open!: () => Promise<void>;
      pi.registerCommand = (_, command) => {
        open = () =>
          command.handler("", {
            ui: { confirm: vi.fn(async () => true), notify: vi.fn() },
            sessionManager,
          } as unknown as Parameters<typeof command.handler>[1]);
      };
      pi.registerShortcut = vi.fn();
      registerInteractiveSupervisor(pi, f.scope);
      await open();
      const actions = vi.mocked(showInteractiveSupervisor).mock.calls[0][1]!;
      expect(
        actions.items!().some(
          (item) =>
            item.kind === "interactive" && item.state === s && item.actionable,
        ),
      ).toBe(true);
      await actions[action]!(s);
      expect(s.cancellationSnapshot?.source).toBe(
        "cancel_interactive_subagent",
      );
      await f.drainStops(s);
    },
  );

  it("reports the Pi --session path at launch and after reload", async () => {
    const f = fixture();
    const result = await f.launch();
    expect(result.isError, result.content[0].text).not.toBe(true);
    const { id, sessionFile } = result.details;
    const file = join(f.dir(id), "actual-session");
    await vi.waitFor(() => expect(fs.existsSync(file)).toBe(true));
    const actual = fs.readFileSync(file, "utf8");
    expect.soft(sessionFile).toBe(actual);
    f.reload(id);
    const status = await f.run("get_interactive_subagent_status", {
      jobId: id,
    });
    expect(status.structuredContent.subagents[0].sessionFile).toBe(actual);
  });

  it("does not retire a live wrapper on a failed tmux query", async () => {
    const f = fixture(1);
    const s = await f.start();
    f.executable("tmux", "exit 1");
    try {
      expect(await poll(s)).toBe("unknown");
      expect((await f.launch()).details.error).toMatch(/max nodes/);
    } finally {
      fs.unlinkSync(join(f.cwd, "..", "tmux"));
    }
    expect(await poll(s)).toBe("alive");
  });

  it("keeps the recovery row until the wrapper exits after recording process exit", async () => {
    const realTmux = execFileSync("sh", ["-c", "command -v tmux"], {
      encoding: "utf8",
    }).trim();
    const f = fixture(1);
    f.executable("pi", "exit 0");
    fs.symlinkSync(realTmux, join(f.cwd, "..", "real-tmux"));
    f.executable(
      "tmux",
      `if [ "$1" = set-option ]; then
  touch "$ARTIFACT_DIR/waiting"
  wait_for "$ARTIFACT_DIR/release"
fi
exec real-tmux "$@"`,
    );
    const s = await f.start();
    const dir = f.dir(s.id);
    await vi.waitFor(
      () => expect(fs.existsSync(join(dir, "waiting"))).toBe(true),
      { timeout: 4000 },
    );
    settleCompletionParentTurn(f.owner);
    await vi.waitFor(
      async () => {
        await f.tick();
        flushCompletionManifests(f.owner);
        expect(s.lifecycle?.processStatus).toBeDefined();
        expect(s.pendingDeliveries).toHaveLength(0);
        expect(f.sendMessage).toHaveBeenCalled();
      },
      { timeout: 4000 },
    );
    expect(loadInteractiveStates(f.cwd)?.states[s.id]).toBeDefined();
    f.reload(s.id);
    f.ssh(offline);
    await f.tick();
    expect(loadInteractiveStates(f.cwd)?.states[s.id]).toBeDefined();
    fs.writeFileSync(join(dir, "release"), "");
    f.ssh(online);
    await vi.waitFor(
      async () => {
        await f.tick();
        expect(loadInteractiveStates(f.cwd)?.states[s.id]).toBeUndefined();
      },
      { timeout: 4000 },
    );
    expect(f.sendMessage).toHaveBeenCalledTimes(1);
    expect((await f.start()).id).not.toBe(s.id);
  });

  it("releases an unsent launch on missing local ssh, including after reload", async () => {
    const f = fixture(1);
    const path = process.env.PATH;
    vi.stubEnv("PATH", f.cwd);
    try {
      const failed = await f.launch();
      expect(failed.isError).toBe(true);
      expect.soft(failed.details.error).toMatch(/cannot start local ssh/i);
      expect.soft(f.scope.interactiveStates.size).toBe(0);
      expect
        .soft(Object.keys(loadInteractiveStates(f.cwd)?.states ?? {}))
        .toEqual([]);
    } finally {
      vi.stubEnv("PATH", path);
    }
    f.scope.interactiveStates.clear();
    rehydrateInteractiveSubagents(f.cwd, "parent", [], f.scope);
    expect(f.scope.interactiveStates.size).toBe(0);
    await f.start();
  });

  it("retains an ambiguous launch after a lost reply and recovers it at the cap", async () => {
    const f = fixture(1);
    f.ssh(lostReply);
    expect((await f.launch()).isError).toBe(true);
    const [s] = f.scope.interactiveStates.values();
    expect(s.status).toBe("unknown");
    f.ssh(online);
    expect(await poll(f.reload(s.id))).toBe("alive");
    expect((await f.launch()).details.error).toMatch(/max nodes/);
  });

  it("gives an SSH child a leaf bootstrap and denies nested SSH", async () => {
    const f = fixture();
    const s = await f.start();
    const dir = f.dir(s.id);
    const file = fs
      .readdirSync(dir)
      .find((name) => name.startsWith(".lineage-bootstrap-"))!;
    const context = parseSpawnTreeContext(
      JSON.parse(fs.readFileSync(join(dir, file), "utf8")).context,
    );
    expect(context.maxDepth).toBe(context.depth);
    f.scope.spawnTreeContext = context;
    expect(
      (
        await f.run("subagent_interactive", {
          task: "nested",
          cwd: f.cwd,
          mux: "zellij",
        })
      ).details.error,
    ).toMatch(/depth/);
    f.scope.spawnTreeContext = parseSpawnTreeContext({
      ...context,
      maxDepth: 4,
    });
    expect((await f.launch()).isError).toBe(true);
    expect(f.scope.interactiveStates.size).toBe(1);
  });

  it("cancel-all stops running and unknown SSH children, but not idle ones", async () => {
    const f = fixture();
    const running = await f.start();
    const unknown = await f.start();
    const idle = await f.start();
    unknown.status = "unknown";
    idle.status = "idle";
    expect(await cancelAllFlows(f.owner)).toMatchObject({
      interactiveKilled: 2,
      interactivePreserved: 1,
    });
    for (const state of [running, unknown]) {
      expect(
        fs.readFileSync(join(f.dir(state.id), "events.ndjson"), "utf8"),
      ).toContain('"cancellationOrigin":"cancel_all"');
    }
    await f.drainStops(running, unknown);
    expect(await poll(idle)).toBe("alive");
  });

  it("reports unconfirmed cancel-all stops and reuses the claim on retry", async () => {
    const f = fixture(1);
    const s = await f.start();
    const { pi } = f.scope;
    const notify = vi.fn();
    const ctx = { ui: { notify } };
    const handlers: Array<() => Promise<unknown>> = [];
    pi.registerCommand = (_, command) => {
      handlers.push(() =>
        command.handler(
          "",
          ctx as unknown as Parameters<typeof command.handler>[1],
        ),
      );
    };
    pi.registerShortcut = (_, shortcut) => {
      handlers.push(async () =>
        shortcut.handler(
          ctx as unknown as Parameters<typeof shortcut.handler>[0],
        ),
      );
    };
    registerCancelAllFlows(pi, f.scope);
    f.ssh(offline);
    for (const run of handlers) {
      await run();
      expect(notify).toHaveBeenLastCalledWith(
        expect.stringContaining(s.id),
        "warning",
      );
    }
    expect(handlers).toHaveLength(2);
    const claim = readPendingCancellationWriteId(s.artifactDir);
    f.ssh(online);
    expect((await cancelAllFlows(f.owner)).interactiveKilled).toBe(1);
    expect(fs.readFileSync(join(f.dir(s.id), "confirmed"), "utf8")).toBe(claim);
    expect(readPendingCancellationWriteId(s.artifactDir)).toBe(claim);
    await poll(s);
    f.reload(s.id);
    await vi.waitFor(
      async () => {
        await f.tick();
        expect(loadInteractiveStates(f.cwd)?.states[s.id]).toBeUndefined();
      },
      { timeout: 5000 },
    );
    expect(readPendingCancellationWriteId(s.artifactDir)).toBeUndefined();
    f.scope.interactiveStates.clear();
    const cleanup = cleanupOldArtifacts(join(f.cwd, "subagentura"), 60_000, {
      now: Date.now() + 120_000,
      ownerSessionId: "parent",
    });
    expect(cleanup).toMatchObject({ removed: 1, errors: [] });
    expect(fs.existsSync(join(s.artifactDir, "events.ndjson"))).toBe(false);
    expect((await f.start()).id).not.toBe(s.id);
  });

  it.each([false, true])(
    "distinguishes exit before stop from a lost reply (retry: %s)",
    async (retry) => {
      const f = fixture();
      f.executable("pi", "exit 0");
      const s = await f.start();
      const pid = Number(
        fs
          .readFileSync(join(f.dir(s.id), "started"), "utf8")
          .trim()
          .split(" ")[1],
      );
      await vi.waitFor(
        () => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/),
        { timeout: 5000 },
      );
      if (retry) {
        f.ssh(offline);
        expect((await cancelAllFlows(f.owner)).unconfirmedStops).toEqual([
          s.id,
        ]);
        expect(readPendingCancellationWriteId(s.artifactDir)).toBeTruthy();
        f.ssh(online);
        f.reload(s.id);
      } else {
        const result = await cancelAllFlows(f.owner);
        expect(result.interactiveKilled).toBe(0);
        expect(result.unconfirmedStops).toBeUndefined();
      }
      const current = f.scope.interactiveStates.get(s.id)!;
      expect(await poll(current)).toBe("dead");
      expect(readPendingCancellationWriteId(s.artifactDir)).toBeUndefined();
      expect(fs.existsSync(join(f.dir(s.id), "confirmed"))).toBe(false);
      await vi.waitFor(
        async () => {
          await f.tick();
          expect(loadInteractiveStates(f.cwd)?.states[s.id]).toBeUndefined();
        },
        { timeout: 5000 },
      );
      await f.tick();
      expect(await poll(current)).toBe("dead");
    },
  );

  it.each([
    "new",
    "fork",
    "reload",
    "quit",
    "resume",
    "offline",
    "replacement",
    "pending notice",
  ])("handles SSH lifecycle teardown: %s", async (mode) => {
    const f = fixture();
    const s = await f.start();
    if (mode === "pending notice") {
      await f.cancel(s.id);
      f.scope.pi.appendEntry = () => {
        throw new Error("notice storage unavailable");
      };
      await vi.waitFor(
        async () => {
          await f.tick();
          expect(s.lifecycle?.parentCancellationEventId).toBeTruthy();
          expect(s.pendingDeliveries?.length).toBeGreaterThan(0);
        },
        { timeout: 5000 },
      );
    }
    f.scope.interactiveStates.clear();
    const handlers = new Map<string, Function>();
    const scope = registerSessionHandlers({
      on: (event: string, handler: Function) => handlers.set(event, handler),
    } as unknown as typeof f.scope.pi);
    const notify = vi.fn();
    const ctx = {
      cwd: f.cwd,
      sessionManager: {
        ...f.scope.sessionManager,
        getSessionFile: () => join(f.cwd, "parent.jsonl"),
      },
      ui: { notify },
    };
    const start = handlers.get("session_start")!;
    const shutdown = handlers.get("session_shutdown")!;
    try {
      await start({ reason: "resume" }, ctx);
      const restored = scope.interactiveStates.get(s.id)!;
      expect(restored).toBeDefined();
      if (mode === "pending notice") {
        expect(restored.status).toBe("cancelled");
        const claim = readPendingCancellationWriteId(s.artifactDir);
        expect(claim).toBe(restored.lifecycle?.parentCancellationEventId);
        await shutdown({ reason: "new" }, ctx);
        expect(loadInteractiveStates(f.cwd)?.states[s.id]).toBeDefined();
        expect(readPendingCancellationWriteId(s.artifactDir)).toBe(claim);
        return;
      }
      restored.status = "idle";
      if (mode === "offline") f.ssh(offline);
      const reason =
        mode === "offline" || mode === "replacement" ? "new" : mode;
      const replace = mode === "replacement";
      const target = join(f.cwd, "next.jsonl");
      // The detached owner gets one batch. Hold the real kill's successful
      // reply until the wrapper is gone for the immediate-retirement cases.
      const removed = ["new", "fork", "replacement"].includes(mode);
      const gate = removed ? f.holdKillReply(s.id) : undefined;
      const teardown = (replace ? start : shutdown)(
        { reason, targetSessionFile: target },
        ctx,
      );
      try {
        await gate?.wait();
      } finally {
        gate?.release();
        await teardown;
      }
      const dir = f.dir(s.id);
      expect(fs.existsSync(join(dir, "confirmed"))).toBe(removed);
      expect(!!loadInteractiveStates(f.cwd)?.states[s.id]).toBe(!removed);
      if (removed) {
        expect(readPendingCancellationWriteId(s.artifactDir)).toBeUndefined();
        const events = fs.readFileSync(join(dir, "events.ndjson"), "utf8");
        expect(events).toContain(
          '"cancellationOrigin":"' +
            (replace ? "session_start" : "session_shutdown") +
            '"',
        );
        expect(events).toContain(
          '"cancellationLifecycleReason":"' + reason + '"',
        );
      } else if (mode === "offline") {
        // Pi clears the outgoing TUI and registers fresh extension handlers.
        const bind = async (path: string) => {
          const next = new Map<string, Function>();
          registerSessionHandlers({
            on: (event: string, fn: Function) => next.set(event, fn),
          } as unknown as typeof f.scope.pi);
          const ui = { notify: vi.fn() };
          const context = {
            ...ctx,
            ui,
            sessionManager: {
              ...ctx.sessionManager,
              getSessionId: () => "next",
              getSessionFile: () => path,
            },
          };
          await next.get("session_start")!(
            {
              reason: "new",
              previousSessionFile: ctx.sessionManager.getSessionFile(),
            },
            context,
          );
          await next.get("session_shutdown")!({ reason: "quit" }, context);
          return ui.notify;
        };
        expect(await bind(target + ".peer")).not.toHaveBeenCalled();
        expect(await bind(target)).toHaveBeenCalledWith(
          expect.stringContaining(s.id),
          "warning",
        );
        expect(readPendingCancellationWriteId(s.artifactDir)).toBeTruthy();
        f.ssh(online);
        f.reload(s.id);
        expect((await f.cancel(s.id)).isError).not.toBe(true);
      }
    } finally {
      await shutdown({ reason: "quit" }, ctx);
    }
  });

  it("keeps unknown agents at the cap but frees capacity after exit", async () => {
    const f = fixture(1);
    f.executable("pi", idlePi);
    const s = await f.start();
    f.ssh(offline);
    expect(await poll(s)).toBe("unknown");
    expect((await f.launch()).details.error).toMatch(/max nodes/);
    f.ssh(online);
    fs.writeFileSync(join(f.dir(s.id), "finish"), "");
    await vi.waitFor(
      async () => {
        await f.tick();
        expect(s.status).toBe("exited");
        expect(loadInteractiveStates(f.cwd)?.states[s.id]).toBeUndefined();
      },
      { timeout: 4000 },
    );
    expect((await f.start()).id).not.toBe(s.id);
  });
});
