import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import * as fsPromises from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadInteractiveStates } from "../src/artifact";
import { getMux } from "../src/multiplexer";
import {
  launchInteractiveSubagent,
  cancelInteractiveSubagent,
  cancelInteractiveSubagentByState,
  cancelInteractiveDescendantByState,
  type InteractiveSubagentState,
} from "../src/interactive-tmux";
import { HerdrCoreMultiplexer } from "../src/multiplexer-herdr-core";
import { settleLaunches } from "../src/owned-reset";
import { rehydrateInteractiveSubagents } from "../src/rehydrate";
import { clearSessionScopes } from "../src/session-scope";
import { registerInteractiveSubagentTools } from "../src/tools/interactive";
import { createTestSessionScope } from "./session-scope-fixture";
import { muxEnvironmentKeys } from "./helpers/mux-environment";

vi.mock("node:child_process", () => ({
  execFile: vi.fn(),
  execFileSync: vi.fn(),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fsPromises>();
  return { ...actual, stat: vi.fn(actual.stat) };
});

type Reply = (error: Error | null, output: string, stderr: string) => void;
type Command = {
  file: string;
  args: readonly string[];
  options: { env?: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number };
  reply: Reply;
};

const parent = "t123";
const child = "t456";
let cwd: string;
let socket: string;
let server: Server;
let pending: Command[];

beforeEach(async () => {
  clearSessionScopes();
  vi.resetAllMocks();
  pending = [];
  cwd = mkdtempSync(join(tmpdir(), "launch-heartbeat-"));
  socket = join(cwd, "hc.sock");
  server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject).listen(socket, resolve);
  });
  for (const key of muxEnvironmentKeys) vi.stubEnv(key, undefined);
  vi.stubEnv("HC_TERMINAL_ID", parent);
  vi.stubEnv("HC_TERMINAL_SOCKET", socket);
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", cwd);
  vi.mocked(execFileSync).mockImplementation((file, args) => {
    if (file === "hc" && (args?.[0] === "send" || args?.[0] === "kill"))
      return "";
    throw new Error(`Unexpected synchronous command: ${file} ${args}`);
  });
  vi.mocked(execFile).mockImplementation(((
    file: Command["file"],
    args: Command["args"],
    options: Command["options"],
    reply: Reply,
  ) => {
    pending.push({ file, args, options, reply });
    const pipe = { destroy: vi.fn() };
    return {
      kill: vi.fn(),
      stdin: { ...pipe, end: vi.fn() },
      stdout: pipe,
      stderr: pipe,
    };
  }) as never);
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(cwd, { recursive: true, force: true });
  clearSessionScopes();
});

function createLauncher() {
  const tools: Parameters<ExtensionAPI["registerTool"]>[0][] = [];
  const pi = {
    getFlag: () => false,
    registerTool: (tool: (typeof tools)[number]) => tools.push(tool),
  } as unknown as ExtensionAPI;
  const scope = createTestSessionScope({ pi });
  registerInteractiveSubagentTools(pi, scope);
  const tool = tools.find(
    (candidate) => candidate.name === "subagent_interactive",
  )!;
  let calls = 0;
  return (mux?: "auto" | "herdr-core") => {
    const controller = new AbortController();
    const name = `launch-test-${++calls}`;
    const launch = tool.execute(
      name,
      { name, task: "Check launch responsiveness", ...(mux ? { mux } : {}) },
      controller.signal,
      undefined,
      {
        cwd,
        ui: { setStatus: vi.fn() },
        sessionManager: { getSessionId: () => parent },
      } as unknown as Parameters<typeof tool.execute>[4],
    );
    return { launch, controller, scope };
  };
}

function startLaunch(mux?: "auto" | "herdr-core") {
  return createLauncher()(mux);
}

function takePending(file: string, operation?: string): Command[] {
  const matches = (command: Command) =>
    command.file === file && (!operation || command.args[0] === operation);
  const selected = pending.filter(matches);
  pending = pending.filter((command) => !matches(command));
  return selected;
}

function answerBatchHostCommands(count: number): number {
  for (const command of [
    ...takePending("tmux"),
    ...takePending("wezterm"),
    ...takePending("kitty"),
  ])
    command.reply(new Error("stale selector"), "", "");
  for (const probe of takePending("hc", "get")) answerOwnership(probe);
  for (const create of takePending("hc", "run"))
    create.reply(null, JSON.stringify({ address: `t${++count}` }), "");
  for (const send of takePending("hc", "send")) send.reply(null, "", "");
  return count;
}

it.each(["clean", "polluted"] as const)(
  "gives ten overlapping auto launches fresh ancestry deadlines (%s markers)",
  async (markers) => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    if (markers === "polluted") {
      vi.stubEnv("TMUX", `${cwd}/stale-tmux.sock,1,0`);
      vi.stubEnv("TMUX_PANE", "%404");
      vi.stubEnv("WEZTERM_PANE", "404");
      vi.stubEnv("WEZTERM_UNIX_SOCKET", join(cwd, "stale-wezterm.sock"));
      vi.stubEnv("KITTY_WINDOW_ID", "404");
      vi.stubEnv("KITTY_LISTEN_ON", `unix:${cwd}/stale-kitty.sock`);
    }
    const start = createLauncher();
    const batch = Array.from({ length: 10 }, () => start());
    let nextChild = 0;
    let settled = 0;
    const results = Promise.all(
      batch.map(async ({ launch }) => {
        const result = await launch;
        settled++;
        return result;
      }),
    );
    for (let wave = 0; wave < 5; wave++) {
      // A slot covers links, both per-PID reads and the final links check.
      for (const [operation, output] of [
        ["-axo", `${process.pid} 1\n1 0\n`],
        ["-p", `${process.pid} 1 ttys1 node\n`],
        ["-p", "1 0 ? init\n"],
        ["-axo", `${process.pid} 1\n1 0\n`],
      ] as const) {
        await delay(0);
        const reads = takePending("ps", operation);
        expect(reads).toHaveLength(2);
        now += 210;
        for (const read of reads) read.reply(null, output, "");
      }
      nextChild = answerBatchHostCommands(nextChild);
    }
    await vi.waitFor(() => {
      nextChild = answerBatchHostCommands(nextChild);
      expect(settled).toBe(10);
    });
    expect((await results).filter((r) => !r.isError)).toHaveLength(10);
    expect(
      vi
        .mocked(execFile)
        .mock.calls.filter(
          ([file, args]) => file === "ps" && args?.[0] === "-axo",
        ),
    ).toHaveLength(20);
    expect(
      vi.mocked(execFile).mock.calls.filter(([file]) => file === "kitty"),
    ).toHaveLength(markers === "polluted" ? 10 : 0);
    expect(batch[0]!.scope.interactiveStates.size).toBe(10);
    expect(nextChild).toBe(10);
    expect(pending).toEqual([]);
  },
);

it("cancels a queued launch without a process read or pane allocation", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  const start = createLauncher();
  const active = [start(), start()];
  const queued = start();
  queued.controller.abort();
  await expect(queued.launch).resolves.toMatchObject({
    isError: true,
    details: { error: "Interactive launch cancelled" },
  });
  const reads = takePending("ps", "-axo");
  expect(reads).toHaveLength(2);
  // Missing caller identity retires both active slots without a host request.
  for (const read of reads) read.reply(null, "1 0\n", "");
  for (const { launch } of active)
    await expect(launch).resolves.toMatchObject({
      isError: true,
      details: {
        error: expect.stringMatching(
          /process ancestry unavailable \(stage=links, reason=invalid_chain, elapsed=\d+ ms\)/,
        ),
      },
    });
  expect(queued.scope.interactiveStates.size).toBe(0);
  expect(execFile).toHaveBeenCalledTimes(2);
  expect(execFileSync).not.toHaveBeenCalled();
  expect(pending).toEqual([]);
});

it.each(["another parent", "ambiguous"] as const)(
  "does not allocate after a queued launch observes %s ownership",
  async (ownership) => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const start = createLauncher();
    const active = [start(), start()];
    if (ownership === "ambiguous") {
      vi.stubEnv("TMUX", `${cwd}/other-tmux.sock,1,0`);
      vi.stubEnv("TMUX_PANE", "%404");
    }
    const { launch, scope } = start();
    const reads = takePending("ps", "-axo");
    expect(reads).toHaveLength(2);
    for (const read of reads) read.reply(null, "1 0\n", "");
    await Promise.all(active.map(({ launch }) => launch));
    await answerProcessInspection();
    if (ownership === "ambiguous") {
      await vi.waitFor(() =>
        expect(pending.some(({ file }) => file === "tmux")).toBe(true),
      );
      const [other] = takePending("tmux");
      expect(other).toBeDefined();
      other!.reply(null, `%404\t${process.pid}\tttys1\n`, "");
    }
    answerOwnership(
      await takeCommand("hc", "get"),
      ownership === "another parent" ? process.pid + 1 : process.pid,
    );
    await expect(launch).resolves.toMatchObject({
      isError: true,
      details: {
        error: expect.stringContaining("host ownership not verified"),
      },
    });
    expect(scope.interactiveStates.size).toBe(0);
    expect(pending).toEqual([]);
    expect(execFileSync).not.toHaveBeenCalled();
  },
);

async function heartbeat(launch: ReturnType<typeof startLaunch>["launch"]) {
  // Do not release the pending CLI reply until a real parent timer fires.
  await expect(Promise.race([launch, delay(0, "timer")])).resolves.toBe(
    "timer",
  );
}

async function takeCommand(file: string, operation?: string) {
  await vi.waitFor(() => expect(pending[0]?.file).toBe(file));
  const invocation = pending.shift();
  if (operation) expect(invocation?.args[0]).toBe(operation);
  expect(pending).toEqual([]);
  return invocation!;
}

it("does not allocate if the final ancestry check loses the caller", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  const { launch, scope } = startLaunch();
  await answerProcessInspection("1 0\n");
  await expect(launch).resolves.toMatchObject({
    isError: true,
    details: {
      error: expect.stringMatching(/chain_mismatch.*No pane was created/),
    },
  });
  expect(scope.interactiveStates.size).toBe(0);
  expect(pending).toEqual([]);
  expect(vi.mocked(execFile).mock.calls.every(([file]) => file === "ps")).toBe(
    true,
  );
});

async function answerProcessInspection(finalLinks = `${process.pid} 1\n1 0\n`) {
  const inspection = await takeCommand("ps");
  if (process.platform === "darwin") {
    expect(inspection.args).toEqual(["-axo", "pid=,ppid="]);
    inspection.reply(null, `${process.pid} 1\n1 0\n`, "");
    const details = await takeCommand("ps");
    expect(details.args.slice(0, 2)).toEqual(["-p", String(process.pid)]);
    details.reply(null, `${process.pid} 1 ttys1 node\n`, "");
    const init = await takeCommand("ps", "-p");
    expect(init.args[1]).toBe("1");
    init.reply(null, "1 0 ? init\n", "");
    (await takeCommand("ps", "-axo")).reply(null, finalLinks, "");
  } else {
    inspection.reply(null, `${process.pid} 1 pts/1 node\n1 0 ? init\n`, "");
  }
}

function answerOwnership(probe: Command, pid = process.pid) {
  expect(probe.args).toEqual(["get", "--json", parent]);
  expect(probe.options.env?.HC_SOCKET).toBe(socket);
  probe.reply(
    null,
    JSON.stringify({ address: parent, state: "live", pid }),
    "",
  );
}

it("lets parent timers run during automatic ownership discovery and targeted Core allocation", async () => {
  const { launch, scope } = startLaunch();
  await heartbeat(launch);
  expect(pending.map(({ file }) => file)).toEqual(["ps"]);
  await answerProcessInspection();
  const probe = await takeCommand("hc", "get");
  await heartbeat(launch);
  expect(execFileSync).not.toHaveBeenCalled();
  answerOwnership(probe);
  const create = await takeCommand("hc", "run");
  await heartbeat(launch);
  expect(execFileSync).not.toHaveBeenCalled();
  expect(scope.interactiveStates.size).toBe(0);
  expect(create.args).toEqual([
    "run",
    "--bg",
    "--json",
    "--no-notify",
    "--outlive-parent",
    "--parent",
    parent,
    "--name",
    expect.any(String),
    "--cwd",
    cwd,
    "--",
    "/bin/bash",
    "--noprofile",
    "--norc",
    "-i",
  ]);
  expect(create.options).toMatchObject({
    env: {
      HC_SOCKET: socket,
      HC_TERMINAL_SOCKET: socket,
      HC_TERMINAL_ID: undefined,
    },
    timeout: 5_000,
    maxBuffer: 64 * 1024,
  });
  create.reply(null, JSON.stringify({ address: child }), "");
  const send = await Promise.race([
    takeCommand("hc", "send"),
    launch.then(() => {
      throw new Error("Launch settled before asynchronous Core send");
    }),
  ]);
  await heartbeat(launch);
  expect(scope.interactiveStates.size).toBe(0);
  expect(execFileSync).not.toHaveBeenCalled();
  expect(send.args).toEqual([
    "send",
    "--json",
    child,
    "--",
    expect.stringMatching(/^exec \/bin\/bash /),
  ]);
  expect(send.options).toMatchObject({
    ...create.options,
    killSignal: "SIGKILL",
  });
  send.reply(null, "", "");
  await expect(launch).resolves.toMatchObject({
    details: {
      status: "started",
      mux: "herdr-core",
      paneId: child,
      muxServer: socket,
    },
  });
  expect(scope.interactiveStates.size).toBe(1);
  expect(pending).toEqual([]);
  expect(execFileSync).not.toHaveBeenCalled();
});

it("refuses a marked host without verified ownership instead of checking detached tmux", async () => {
  const { launch } = startLaunch();
  await answerProcessInspection();
  answerOwnership(await takeCommand("hc", "get"), 2);
  await expect(launch).resolves.toMatchObject({
    isError: true,
    details: { error: expect.stringContaining("host ownership not verified") },
  });
  expect(execFileSync).not.toHaveBeenCalled();
  expect(pending).toEqual([]);
});

it("lets parent timers run while checking the detached tmux fallback on PATH", async () => {
  vi.stubEnv("HC_TERMINAL_ID", undefined);
  vi.stubEnv("HC_TERMINAL_SOCKET", undefined);
  const { launch } = startLaunch();
  const check = await takeCommand("/bin/sh", "-c");
  expect(check.args[1]).toBe("command -v 'tmux'");
  await heartbeat(launch);
  expect(execFileSync).not.toHaveBeenCalled();
  check.reply(new Error("not on PATH"), "", "");
  await expect(launch).resolves.toMatchObject({
    isError: true,
    details: { error: expect.stringContaining("No multiplexer available") },
  });
  expect(execFileSync).not.toHaveBeenCalled();
  expect(pending).toEqual([]);
});

it.each(["abort", "generation"] as const)(
  "does not allocate after %s during discovery",
  async (change) => {
    const { launch, controller, scope } = startLaunch();
    await answerProcessInspection();
    const probe = await takeCommand("hc", "get");
    if (change === "abort") controller.abort();
    else scope.generation++;
    answerOwnership(probe);
    await expect(launch).resolves.toMatchObject({
      isError: true,
      details: {
        error: expect.stringContaining("Interactive launch cancelled"),
      },
    });
    expect(existsSync(join(cwd, "subagentura"))).toBe(false);
    expect(pending).toEqual([]);
    expect(execFileSync).not.toHaveBeenCalled();
    expect(scope.interactiveStates.size).toBe(0);
    expect(existsSync(join(cwd, ".pi/subagentura-state.json"))).toBe(false);
  },
);

it.each(["abort", "generation"] as const)(
  "kills only the late Core terminal after %s during allocation",
  async (change) => {
    const { launch, controller, scope } = startLaunch("herdr-core");
    const create = await takeCommand("hc", "run");
    await heartbeat(launch);
    if (change === "abort") controller.abort();
    else scope.generation++;
    create.reply(null, JSON.stringify({ address: child }), "");
    const close = await takeCommand("hc", "kill");
    expect(close.args).toEqual(["kill", "--json", child]);
    close.reply(
      null,
      JSON.stringify({ address: child, state: "finished" }),
      "",
    );
    await expect(launch).resolves.toMatchObject({
      isError: true,
      details: {
        error: expect.stringContaining("Interactive launch cancelled"),
      },
    });
    expect(execFileSync).not.toHaveBeenCalled();
    expect(scope.interactiveStates.size).toBe(0);
    expect(existsSync(join(cwd, ".pi/subagentura-state.json"))).toBe(false);
  },
);

it("keeps a late Core allocation fenced if the close reply is still live", async () => {
  const { launch, scope } = startLaunch("herdr-core");
  const create = await takeCommand("hc", "run");
  scope.generation++;
  create.reply(null, JSON.stringify({ address: child }), "");
  const close = await takeCommand("hc", "kill");
  close.reply(null, JSON.stringify({ address: child, state: "live" }), "");
  await expect(launch).resolves.toMatchObject({
    isError: true,
    details: {
      error: expect.stringContaining("pane close could not be confirmed"),
    },
  });
  const [state] = Object.values(loadInteractiveStates(cwd)?.states ?? {});
  expect(state?.paneId).toBe(child);
  expect(existsSync(join(state!.artifactDir, ".pending-launch"))).toBe(true);
  expect(scope.interactiveStates.size).toBe(0);
  expect(pending).toEqual([]);
});

it("keeps a lost Core allocation unresolved on retry and owner recovery", async () => {
  const { launch, scope } = startLaunch("herdr-core");
  const create = await takeCommand("hc", "run");
  scope.cwd = cwd;
  scope.sessionManager = { getSessionId: () => parent };
  scope.drainingChildren = true;
  const drain = settleLaunches(scope);
  create.reply(
    Object.assign(new Error("reply lost"), { code: "ETIMEDOUT" }),
    "",
    "",
  );
  await expect(drain).rejects.toThrow();
  await expect(launch).resolves.toMatchObject({ isError: true });
  await expect(settleLaunches(scope)).rejects.toThrow();
  const restored = createTestSessionScope({
    cwd,
    sessionManager: { getSessionId: () => parent },
  });
  await expect(settleLaunches(restored)).rejects.toThrow();
  await expect(
    settleLaunches(createTestSessionScope({ cwd })),
  ).resolves.toBeUndefined();
  expect(pending).toEqual([]);
});

it("keeps the Core allocation error diagnostics without spawning or killing a pane", async () => {
  const { launch, scope } = startLaunch("herdr-core");
  const create = await takeCommand("hc", "run");
  create.reply(
    Object.assign(new Error("command failed"), { code: 4 }),
    "partial reply",
    "server refused run",
  );
  await expect(launch).resolves.toMatchObject({
    isError: true,
    details: {
      error:
        "[herdr-core] run failed: exit code 4, stderr: server refused run, stdout: partial reply",
    },
  });
  expect(execFileSync).not.toHaveBeenCalled();
  expect(scope.interactiveStates.size).toBe(0);
});

function verifyFailedSendCleanup(artifactDir: string, closeCount: number) {
  expect(loadInteractiveStates(cwd)?.states ?? {}).toEqual({});
  expect(readdirSync(artifactDir)).not.toContainEqual(
    expect.stringMatching(/^\.child-artifact-bootstrap-/),
  );
  expect(execFileSync).not.toHaveBeenCalled();
  expect(vi.mocked(execFile).mock.calls.map(([, args]) => args?.[0])).toEqual([
    "run",
    "send",
    ...Array.from({ length: closeCount }, () => "kill"),
  ]);
  expect(pending).toEqual([]);
}

it("does not submit a whole Core command after the supervisor starts a close", async () => {
  const { launch, scope } = startLaunch("herdr-core");
  const create = await takeCommand("hc", "run");
  const release = Promise.withResolvers<void>();
  const sendPreflight = Promise.withResolvers<void>();
  const { stat } = await vi.importActual<typeof fsPromises>("node:fs/promises");
  const originalSend = HerdrCoreMultiplexer.prototype.sendLaunchCommand;
  let settled = false;
  vi.spyOn(
    HerdrCoreMultiplexer.prototype,
    "sendLaunchCommand",
  ).mockImplementation(async function (this: HerdrCoreMultiplexer, ...args) {
    vi.mocked(fsPromises.stat).mockImplementationOnce((async (
      ...statArgs: Parameters<typeof stat>
    ) => {
      sendPreflight.resolve();
      await release.promise;
      return stat(...statArgs);
    }) as typeof stat);
    try {
      await originalSend.apply(this, args);
    } finally {
      settled = true;
    }
  });
  create.reply(null, JSON.stringify({ address: child }), "");
  let stopping: Promise<unknown> | undefined;
  let close: Awaited<ReturnType<typeof takeCommand>> | undefined;
  try {
    await sendPreflight.promise;
    const [record] = Object.values(loadInteractiveStates(cwd)?.states ?? {});
    expect(record?.paneId).toBe(child);
    stopping = Promise.resolve(
      cancelInteractiveDescendantByState({
        ...record!,
        name: "Core command",
        task: "check close ordering",
        cwd,
        startedAt: Date.now(),
        status: "running",
        attachCommand: "",
        selectPaneCommand: "",
        launchScriptFile: "",
      }),
    );
    close = await takeCommand("hc", "kill");
    release.resolve();
    await vi.waitFor(() =>
      expect(settled || pending.some(({ args }) => args[0] === "send")).toBe(
        true,
      ),
    );
    expect(pending.filter(({ args }) => args[0] === "send")).toHaveLength(0);
  } finally {
    release.resolve();
    for (const send of takePending("hc", "send")) send.reply(null, "", "");
    close?.reply(
      null,
      JSON.stringify({ address: child, state: "finished" }),
      "",
    );
    await Promise.all([stopping, launch]);
  }
  expect(scope.interactiveStates.size).toBe(0);
  expect(await launch).toMatchObject({
    isError: true,
    details: { error: expect.stringContaining("Interactive launch cancelled") },
  });
});

it.each([
  "abort",
  "generation",
  "supervisor cancel",
  "supervisor cancel without marker",
  "nonzero exit",
  "timeout",
] as const)(
  "cleans up a pending Core send after %s without resubmitting",
  async (change) => {
    const { launch, controller, scope } = startLaunch("herdr-core");
    const create = await takeCommand("hc", "run");
    create.reply(null, JSON.stringify({ address: child }), "");
    const send = await takeCommand("hc", "send");
    const [record] = Object.values(loadInteractiveStates(cwd)?.states ?? {});
    expect(record?.paneId).toBe(child);
    expect(readdirSync(record!.artifactDir)).toContainEqual(
      expect.stringMatching(/^\.child-artifact-bootstrap-/),
    );
    expect(scope.interactiveStates.size).toBe(0);
    if (change === "abort") controller.abort();
    if (change === "generation") {
      scope.generation++;
      expect(
        rehydrateInteractiveSubagents(cwd, parent, [], scope),
      ).toMatchObject({
        recovered: 0,
      });
    }
    if (change === "supervisor cancel") {
      writeFileSync(join(record!.artifactDir, ".cancelled"), "", {
        mode: 0o600,
      });
    }
    if (change === "supervisor cancel without marker") {
      vi.stubEnv("SUBAGENT_CANCEL_SNAPSHOT", undefined);
      const cancel = cancelInteractiveDescendantByState({
        ...record!,
        name: "Pending launch",
        task: "Check launch cancellation",
        cwd,
        startedAt: Date.now(),
        status: "running",
        attachCommand: "",
        selectPaneCommand: "",
        launchScriptFile: "",
      });
      const close = await takeCommand("hc", "kill");
      close.reply(
        null,
        JSON.stringify({ address: child, state: "finished" }),
        "",
      );
      await cancel;
      rmSync(join(record!.artifactDir, ".cancelled"));
    }
    await heartbeat(launch);
    expect(execFileSync).not.toHaveBeenCalled();
    let failure = "Interactive launch cancelled";
    if (change === "nonzero exit") {
      send.reply(
        Object.assign(new Error("send failed"), { code: 4 }),
        "partial reply",
        "server refused send",
      );
      failure =
        "[herdr-core] send failed: exit code 4, stderr: server refused send, stdout: partial reply";
    } else if (change === "timeout") {
      send.reply(
        Object.assign(new Error("timed out"), {
          killed: true,
          signal: "SIGKILL",
        }),
        "",
        "",
      );
      failure = "[herdr-core] send failed";
    } else {
      send.reply(null, "", "");
    }
    if (
      change !== "supervisor cancel" &&
      change !== "supervisor cancel without marker"
    ) {
      const close = await takeCommand("hc", "kill");
      close.reply(
        null,
        JSON.stringify({ address: child, state: "finished" }),
        "",
      );
    }
    await expect(launch).resolves.toMatchObject({
      isError: true,
      details: { error: expect.stringContaining(failure) },
    });
    expect(scope.interactiveStates.size).toBe(0);
    if (change === "supervisor cancel") {
      expect(loadInteractiveStates(cwd)?.states[record!.id]).toBeDefined();
      expect(
        vi.mocked(execFile).mock.calls.map(([, args]) => args?.[0]),
      ).toEqual(["run", "send"]);
    } else {
      verifyFailedSendCleanup(record!.artifactDir, 1);
    }
  },
);

it("fails closed with the existing diagnostic if the Core socket disappears before send", async () => {
  const { launch, scope } = startLaunch("herdr-core");
  const create = await takeCommand("hc", "run");
  rmSync(socket);
  create.reply(null, JSON.stringify({ address: child }), "");
  await expect(launch).resolves.toMatchObject({
    isError: true,
    details: {
      error: expect.stringContaining("pane close could not be confirmed"),
    },
  });
  expect(scope.interactiveStates.size).toBe(0);
  expect(Object.values(loadInteractiveStates(cwd)?.states ?? {})).toHaveLength(
    1,
  );
  expect(execFile).toHaveBeenCalledTimes(1);
  expect(execFileSync).not.toHaveBeenCalled();
  expect(pending).toEqual([]);
});

it.each(["manual", "guarded", "descendant", "shutdown"])(
  "Zellij %s cancellation records intent before async teardown and leaves timers live",
  async (origin) => {
    const state: InteractiveSubagentState = {
      id: "child33",
      name: "test",
      task: "cancel",
      mux: "zellij",
      muxSession: "original",
      paneId: "terminal_7",
      sessionFile: join(cwd, "missing.jsonl"),
      artifactDir: cwd,
      cwd,
      startedAt: Date.now(),
      status: "running",
      attachCommand: "",
      selectPaneCommand: "",
      launchScriptFile: "",
    };
    vi.stubEnv("ZELLIJ_SESSION_NAME", "other");
    const marker = join(cwd, ".cancelled");
    const adapter = getMux({ preference: "zellij" });
    const original = adapter.killPaneAsync!.bind(adapter);
    const stop = vi
      .spyOn(adapter, "killPaneAsync")
      .mockImplementation((...args) => {
        expect(existsSync(marker)).toBe(true);
        expect(existsSync(join(cwd, "events.ndjson"))).toBe(true);
        return original(...args);
      });
    if (origin === "guarded")
      cancelInteractiveSubagent(state.id, "supervisor", state, () => {
        if (state.status !== "running") throw new Error("No longer actionable");
      });
    else if (origin === "manual")
      cancelInteractiveSubagent(state.id, "supervisor", state);
    else if (origin === "shutdown") cancelInteractiveSubagentByState(state);
    else cancelInteractiveDescendantByState(state);
    expect(state.status).toBe(origin === "shutdown" ? "running" : "cancelled");
    const close = await takeCommand("zellij");
    expect(close.args).toEqual([
      "--session",
      "original",
      "action",
      "close-pane",
      "--pane-id",
      "7",
    ]);
    expect(close.options.timeout).toBe(5000);
    expect(execFileSync).not.toHaveBeenCalled();
    const promise = stop.mock.results[0].value;
    expect(await Promise.race([promise, delay(0, "timer")])).toBe("timer");
    expect(adapter.killPaneAsync!("7", "original")).toBe(promise);
    expect(pending).toEqual([]);
    close.reply(new Error("already stopped"), "", "");
    await expect(promise).resolves.toBeUndefined();
  },
);
it("keeps pending Zellij closes and cached liveness separate by session", async () => {
  const mux = getMux({ preference: "zellij" });
  const probe = mux.getPaneLivenessAsync("8", "first");
  (await takeCommand("zellij")).reply(null, '[{"id":8}]', "");
  expect(await probe).toBe("alive");
  const first = mux.killPaneAsync!("8", "first");
  const other = mux.killPaneAsync!("8", "other");
  const calls = takePending("zellij");
  expect(calls.map((c) => c.args[1])).toEqual(["first", "other"]);
  for (const command of calls) command.reply(null, "", "");
  await Promise.all([first, other]);
  const after = mux.getPaneLivenessAsync("8", "first");
  (await takeCommand("zellij")).reply(null, "[]", "");
  expect(await after).toBe("dead");
  expect(execFileSync).not.toHaveBeenCalled();
});

it("waits for Zellij rollback without blocking the event loop or masking the launch error", async () => {
  const mux = getMux({ preference: "zellij" });
  vi.spyOn(mux, "createPane").mockResolvedValue({
    paneId: "7",
    session: "allocated",
  });
  const launch = launchInteractiveSubagent({
    name: "rollback",
    task: "test failure",
    cwd,
    muxPreference: "zellij",
    parentSessionId: parent,
    sessionScope: createTestSessionScope(),
  });
  const write = await takeCommand("zellij");
  expect(write.args).toContain("write-chars");
  write.reply(
    Object.assign(new Error("send failed"), { code: 1 }),
    "",
    "initial failure",
  );
  const close = await takeCommand("zellij");
  expect(close.args).toEqual([
    "--session",
    "allocated",
    "action",
    "close-pane",
    "--pane-id",
    "7",
  ]);
  expect(await Promise.race([launch, delay(0, "timer")])).toBe("timer");
  close.reply(new Error("teardown failed"), "", "secondary failure");
  await expect(launch).rejects.toThrow("initial failure");
  expect(pending).toEqual([]);
  expect(execFileSync).not.toHaveBeenCalled();
  expect(loadInteractiveStates(cwd)?.states ?? {}).toEqual({});
});
