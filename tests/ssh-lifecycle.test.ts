import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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
import { registerInteractiveSubagentTools } from "../src/tools/interactive";
import { createTestSessionScope } from "./session-scope-fixture";

vi.mock("../src/interactive-supervisor-ui", async (original) => ({
  ...(await original<typeof import("../src/interactive-supervisor-ui")>()),
  showInteractiveSupervisor: vi.fn(),
}));

const online = 'test "$3" = dev || exit 255; exec sh -c "$4"';
const offline = "exit 255";
const lostReply = 'sh -c "$4"; exit 255';
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  clearSessionScopes();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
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
  vi.stubEnv("HOME", home);
  vi.stubEnv("TMUX_TMPDIR", home);
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", cwd);
  vi.stubEnv("PATH", `${home}:${process.env.PATH}`);
  const executable = (name: string, body: string) =>
    fs.writeFileSync(join(home, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  const ssh = (script: string) => executable("ssh", script);
  ssh(online);
  executable(
    "pi",
    `test "$1" = --session || exit 1
printf '%s' "$2" > "$ARTIFACT_DIR/actual-session"
echo ok > "$ARTIFACT_DIR/output.md"
"$ARTIFACT_DIR/cli.mjs" done 0
sleep 60`,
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
  cleanups.push(() => {
    clearCompletionCoordinator(owner);
    // Only the disposable server(s) created under this test's private HOME.
    const root = join(home, ".pi/ssh");
    if (fs.existsSync(root)) {
      for (const id of fs.readdirSync(root)) {
        if (/^[a-f0-9]{16}$/.test(id))
          spawnSync("tmux", ["-L", `pi-${id}`, "kill-server"]);
      }
    }
    // A terminating wrapper can append its final event after kill-server.
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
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
  return {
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
  };
}

describe.skipIf(!commandExists("tmux"))("SSH lifecycle", () => {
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
      expect(await poll(s)).toBe("dead");
      expect(fs.readFileSync(join(f.dir(s.id), "confirmed"), "utf8")).toBe(
        attempt,
      );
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
      expect(await poll(s)).toBe("dead");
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
  while [ ! -e "$ARTIFACT_DIR/release" ]; do sleep 0.05; done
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
      expect(await poll(state)).toBe("dead");
      expect(
        fs.readFileSync(join(f.dir(state.id), "events.ndjson"), "utf8"),
      ).toContain('"cancellationOrigin":"cancel_all"');
    }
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
      await (replace ? start : shutdown)(
        { reason, targetSessionFile: target },
        ctx,
      );
      const dir = f.dir(s.id);
      const removed = ["new", "fork", "replacement"].includes(mode);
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
    f.executable(
      "pi",
      'while [ ! -e "$ARTIFACT_DIR/finish" ]; do sleep 0.05; done',
    );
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
