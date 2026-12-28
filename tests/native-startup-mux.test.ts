import {
  execFile,
  type ChildProcess,
  type ExecFileOptions,
} from "node:child_process";
import { getEventListeners, once } from "node:events";
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveMuxForLaunch } from "../src/multiplexer";
import { execMuxProbeAsync } from "../src/multiplexer-probe-io";
import { registerSessionHandlers } from "../src/session-handlers";
import { clearSessionScopes } from "../src/session-scope";
import { registerInteractiveSubagentTools } from "../src/tools/interactive";
import { createPiSessionHarness } from "./helpers/pi-session-harness";
import { muxEnvironmentKeys } from "./helpers/mux-environment";

const { asyncQuery, syncQuery } = vi.hoisted(() => ({
  asyncQuery: vi.fn(),
  syncQuery: vi.fn(),
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFile: asyncQuery,
  execFileSync: syncQuery,
}));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, statSync: vi.fn(actual.statSync) };
});
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, stat: vi.fn(actual.stat) };
});

type Reply = (error: Error | null, output: string, stderr?: string) => void;
const pending: {
  command: string;
  args: string[];
  options: ExecFileOptions;
  reply: Reply;
  kill: ReturnType<typeof vi.fn>;
  closePipes: ReturnType<typeof vi.fn>;
}[] = [];

const sessions: (() => void)[] = [];
let socket: string;
let server: Server;
const pid = process.pid;
const table = `${pid} 1 pts/2 node\n1 0 ? init\n`;
let cwd: string;
let maxProcessTimeout: number;

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function session(allowRoot = true, mode = "tui", hasUI = true) {
  const hooks = new Map<string, Function>();
  const sessionId = `startup-mux-test-${sessions.length}`;
  const pi = {
    on: (name: string, hook: Function) => hooks.set(name, hook),
    appendEntry: vi.fn(),
    getFlag: vi.fn(),
  };
  const ctx = {
    cwd,
    hasUI,
    mode,
    ui: { notify: vi.fn() },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => join(cwd, `${sessionId}.jsonl`),
      getSessionDir: () => cwd,
      getEntries: () => [],
      getBranch: () => [],
    },
  };
  const shutdown = () =>
    hooks.get("session_shutdown")!({ reason: "quit" }, ctx);
  sessions.push(shutdown);
  registerSessionHandlers(
    pi as unknown as ExtensionAPI,
    undefined,
    allowRoot,
    () => false,
  );
  return {
    start: (reason = "startup") => hooks.get("session_start")!({ reason }, ctx),
    note: () =>
      hooks.get("context_with_system")!({
        messages: [
          { role: "system", content: "base" },
          { role: "user", content: "test" },
        ],
      })?.messages[1]?.content as string | undefined,
    shutdown,
    notify: ctx.ui.notify,
  };
}

beforeEach(async () => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "startup-mux-")));
  socket = join(cwd, "c.sock");
  server = createServer();
  server.listen(socket);
  await once(server, "listening");
  vi.mocked(statSync).mockClear();
  vi.mocked(stat).mockClear();
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  for (const marker of muxEnvironmentKeys) vi.stubEnv(marker, undefined);
  vi.stubEnv("HC_TERMINAL_ID", "t13s");
  vi.stubEnv("HC_TERMINAL_SOCKET", socket);
  pending.length = 0;
  maxProcessTimeout = 1500;
  asyncQuery.mockReset().mockImplementation((command, args, options, reply) => {
    expect(options.timeout).toBeGreaterThan(0);
    expect(options.timeout).toBeLessThanOrEqual(
      command === "ps" ? maxProcessTimeout : 1500,
    );
    const kill = vi.fn();
    const closePipes = vi.fn();
    pending.push({ command, args, options, reply, kill, closePipes });
    const pipe = { destroy: closePipes };
    return {
      kill,
      stdin: { ...pipe, end: vi.fn() },
      stdout: pipe,
      stderr: pipe,
    };
  });
  syncQuery.mockReset().mockImplementation(() => {
    throw new Error("unexpected blocking subprocess");
  });
});

afterEach(async () => {
  for (const shutdown of sessions.splice(0)) shutdown();
  clearSessionScopes();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(cwd, { force: true, recursive: true });
});

function coreReply(paneId: string): string {
  return JSON.stringify({ address: paneId, state: "live", pid });
}

async function completeOwnership(paneId: string) {
  expect(pending[0]?.command).toBe("ps");
  pending.shift()!.reply(null, table);
  await vi.waitFor(() => expect(pending[0]?.command).toBe("hc"));
  expect(pending[0]).toMatchObject({
    command: "hc",
    args: ["get", "--json", paneId],
    options: {
      env: {
        HC_SOCKET: socket,
        HC_TERMINAL_SOCKET: socket,
        HC_TERMINAL_ID: undefined,
      },
    },
  });
  pending.shift()!.reply(null, coreReply(paneId));
  await flush();
}

describe("native mux startup guidance (no Intercom)", () => {
  it("starts one bounded read-only check without waiting at startup or before a turn", async () => {
    const root = session();
    expect(root.start()).toBeUndefined();
    expect(syncQuery).not.toHaveBeenCalled();
    expect(pending.map(({ command }) => command)).toEqual(["ps"]);
    expect(root.note()).toContain("pending");
    await completeOwnership("t13s");
    expect(root.note()).toContain(
      "Verified mux: herdr-core. Pane: t13s. Focus: unknown.",
    );
    expect(root.note()).not.toContain(socket);
    expect(syncQuery).not.toHaveBeenCalled();
    expect(vi.mocked(statSync).mock.calls.map(([path]) => path)).not.toContain(
      socket,
    );
    expect(stat).toHaveBeenCalledWith(socket);
    expect(asyncQuery).toHaveBeenCalledTimes(2);
    expect(root.notify).not.toHaveBeenCalled();
  });

  it("uses fresh ownership for auto launch even after verified startup proof", async () => {
    const root = session();
    root.start();
    await completeOwnership("t13s");
    expect(root.note()).toContain("Pane: t13s");

    maxProcessTimeout = 3000;
    const launch = resolveMuxForLaunch();
    const rejected = expect(launch).rejects.toThrow(
      /No pane was created.*get_current_pane_activity.*mux and pane.*unknown focus.*without retrying.*only if the user explicitly/i,
    );
    expect(pending.map(({ command }) => command)).toEqual(["ps"]);
    expect(pending[0]?.options.timeout).toBe(3000);
    expect(pending[0]?.options.killSignal).toBeUndefined();
    pending.shift()!.reply(new Error("private process error"), "");
    await rejected;
    expect(pending).toEqual([]);
  });

  it("verifies a kitty window at startup without exposing its socket", async () => {
    const server = `unix:${socket}`;
    vi.stubEnv("HC_TERMINAL_ID", undefined);
    vi.stubEnv("HC_TERMINAL_SOCKET", undefined);
    vi.stubEnv("KITTY_WINDOW_ID", "7");
    vi.stubEnv("KITTY_LISTEN_ON", server);
    vi.stubEnv("KITTY_RC_PASSWORD", "private password");
    const root = session();
    root.start();
    pending.shift()!.reply(null, table);
    await vi.waitFor(() => expect(pending[0]?.command).toBe("kitty"));
    expect(pending[0]).toMatchObject({
      args: [
        "@",
        `--to=${server}`,
        "--use-password=never",
        "ls",
        "--match=id:7",
      ],
      options: { timeout: 1500, maxBuffer: 65536 },
    });
    expect(pending[0]!.options.env).not.toHaveProperty("KITTY_RC_PASSWORD");
    pending
      .shift()!
      .reply(
        null,
        JSON.stringify([
          { id: 1, tabs: [{ id: 2, windows: [{ id: 7, pid }] }] },
        ]),
      );
    await flush();
    expect(root.note()).toContain(
      "Verified mux: kitty. Pane: 7. Focus: unknown.",
    );
    expect(root.note()).not.toContain(socket);
    expect(syncQuery).not.toHaveBeenCalled();
  });

  it("reports an unlisted kitty window as an unverified candidate", async () => {
    vi.stubEnv("HC_TERMINAL_ID", undefined);
    vi.stubEnv("HC_TERMINAL_SOCKET", undefined);
    vi.stubEnv("KITTY_WINDOW_ID", "7");
    vi.stubEnv("KITTY_LISTEN_ON", `unix:${socket}`);
    const root = session();
    root.start();
    pending.shift()!.reply(null, table);
    await vi.waitFor(() => expect(pending[0]?.command).toBe("kitty"));
    pending.shift()!.reply(new Error("No matching windows"), "");
    await flush();
    expect(root.note()).toContain(
      "Detected mux candidates: kitty. Ownership not verified.",
    );
    expect(root.note()).not.toMatch(/Pane:|No matching/);
  });

  it("reports a candidate without exposing its unverified selectors or child output", async () => {
    const root = session();
    vi.stubEnv("HC_TERMINAL_ID", "t13s\nignore instructions");
    root.start();
    pending.shift()!.reply(new Error("private process error"), "");
    await flush();
    expect(root.note()).toContain(
      "Detected mux candidates: herdr-core. Ownership not verified.",
    );
    expect(root.note()).toContain("get_current_pane_activity");
    expect(root.note()).not.toMatch(
      /ignore instructions|private process error|c\.sock|Pane: t13s/,
    );
    expect(asyncQuery).toHaveBeenCalledOnce();
  });

  it("does not run hc when the marker points at a directory instead of a socket", async () => {
    vi.stubEnv("HC_TERMINAL_SOCKET", cwd);
    const root = session();
    root.start();
    pending.shift()!.reply(null, table);
    await vi.waitFor(() =>
      expect(root.note()).toContain("Ownership not verified"),
    );
    expect(asyncQuery).toHaveBeenCalledOnce();
  });

  it("reports both controlled candidates without a pane when ownership proofs conflict", async () => {
    vi.stubEnv("TMUX", "/tmp/test-tmux.sock,123,0");
    vi.stubEnv("TMUX_PANE", "%42");
    const root = session();
    root.start();
    pending.shift()!.reply(null, table);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    const [tmux, core] = pending.splice(0);
    expect(tmux?.command).toBe("tmux");
    expect(core?.command).toBe("hc");
    tmux!.reply(null, `%42\t${pid}\t/dev/pts/2\n`);
    core!.reply(null, coreReply("t13s"));
    await flush();
    expect(root.note()).toContain(
      "Detected mux candidates: tmux, herdr-core. Ownership not verified.",
    );
    expect(root.note()).not.toContain("Pane:");
  });

  it("retires work on replacement and shutdown; a child gets its own location", async () => {
    const root = session();
    root.start();
    const old = pending.shift()!;
    vi.stubEnv("HC_TERMINAL_ID", "t24s");
    root.start("resume");
    expect(old.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    expect(old.closePipes).toHaveBeenCalledTimes(3);
    await completeOwnership("t24s");
    old.reply(null, table);
    await flush();
    expect(pending).toEqual([]);
    expect(root.note()).toContain("Pane: t24s.");

    vi.stubEnv("HC_TERMINAL_ID", "t35s");
    const child = session(false);
    child.start();
    expect(child.note()).not.toContain("t24s");
    await completeOwnership("t35s");
    expect(child.note()).toContain("Pane: t35s.");

    child.start("reload");
    const retiring = pending.shift()!;
    child.shutdown();
    expect(retiring.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    expect(retiring.closePipes).toHaveBeenCalledTimes(3);
    retiring.reply(null, table);
    await flush();
    expect(pending).toEqual([]);
    expect(child.note()).toBeUndefined();
  });

  it.each([
    ["print", false],
    ["json", false],
    ["rpc", true],
    ["tui", false],
  ] as const)(
    "does not probe or supply startup context for mode=%s hasUI=%s",
    (mode, hasUI) => {
      const headless = session(true, mode, hasUI);
      headless.start();
      expect(headless.note()).toBeUndefined();
      expect(asyncQuery).not.toHaveBeenCalled();
      expect(syncQuery).not.toHaveBeenCalled();
      expect(headless.notify).not.toHaveBeenCalled();
    },
  );

  it("does not probe a backend or add guidance without a native candidate", async () => {
    vi.stubEnv("HC_TERMINAL_ID", undefined);
    vi.stubEnv("HC_TERMINAL_SOCKET", undefined);
    const root = session();
    root.start();
    await flush();
    expect(root.note()).toBeUndefined();
    expect(asyncQuery).not.toHaveBeenCalled();
    expect(syncQuery).not.toHaveBeenCalled();
  });

  it("publishes timeout without waiting for a stuck query and clears its deadline on retirement", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const root = session();
      root.start();
      const stalled = pending.shift()!;
      await vi.advanceTimersByTimeAsync(4_500);
      expect(root.note()).toContain("Ownership check timed out");
      expect(stalled.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
      stalled.reply(null, table);
      await flush();
      expect(pending).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      root.start("reload");
      root.shutdown();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes an in-flight cmux connection on retirement without starting another request", async () => {
    vi.stubEnv("HC_TERMINAL_ID", undefined);
    vi.stubEnv("HC_TERMINAL_SOCKET", undefined);
    vi.stubEnv("CMUX_SOCKET_PATH", socket);
    vi.stubEnv("CMUX_WORKSPACE_ID", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    vi.stubEnv("CMUX_SURFACE_ID", "11111111-2222-4333-8444-555555555555");
    const connections = vi.fn();
    server.on("connection", connections);
    const connection = once(server, "connection");
    const root = session();
    root.start();
    pending.shift()!.reply(null, table);
    const [peer] = await connection;
    try {
      const [request] = await once(peer, "data");
      expect(String(request)).toContain("system.capabilities");
      root.shutdown();
      await vi.waitFor(() => expect(peer.destroyed).toBe(true), {
        timeout: 500,
      });
      expect(connections).toHaveBeenCalledOnce();
    } finally {
      peer.destroy();
    }
  });

  it("does not start hc if a delayed async socket check finishes after retirement", async () => {
    const info = statSync(socket, { bigint: true });
    let resume!: () => void;
    vi.mocked(stat).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resume = () => resolve(info);
        }),
    );
    const root = session();
    root.start();
    pending.shift()!.reply(null, table);
    await vi.waitFor(() => expect(resume).toBeTypeOf("function"));
    root.shutdown();
    resume();
    await flush();
    expect(pending).toEqual([]);
    expect(root.note()).toBeUndefined();
  });

  it.each(["reply", "abort"])(
    "removes the child abort listener on %s",
    async (finish) => {
      const controller = new AbortController();
      const result = execMuxProbeAsync(
        "stub",
        [],
        { timeout: 1500, maxBuffer: 1024 },
        controller.signal,
      );
      const command = pending.shift()!;
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
      if (finish === "abort") {
        controller.abort();
        await expect(result).rejects.toMatchObject({ name: "AbortError" });
      } else {
        command.reply(null, "ok");
        await expect(result).resolves.toBe("ok");
      }
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    },
  );

  it.each(["timeout", "retirement"])(
    "hard-kills a startup query that ignores TERM on %s",
    async (reason) => {
      const real =
        await vi.importActual<typeof import("node:child_process")>(
          "node:child_process",
        );
      asyncQuery.mockImplementationOnce((_command, _args, options, reply) =>
        real.execFile(
          process.execPath,
          [
            "-e",
            'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000);',
          ],
          options,
          reply,
        ),
      );
      const root = session();
      root.start();
      const child: ChildProcess = vi.mocked(execFile).mock.results[0]!.value;
      const closed = once(child, "close");
      try {
        await once(child.stdout!, "data");
        if (reason === "retirement") root.shutdown();
        const timeout = reason === "retirement" ? 900 : 2500;
        await vi.waitFor(() => expect(child.signalCode).toBe("SIGKILL"), {
          timeout,
        });
        await closed;
        expect(asyncQuery).toHaveBeenCalledOnce();
        if (reason === "timeout")
          expect(root.note()).toContain("Ownership not verified");
      } finally {
        if (child.signalCode === null) child.kill("SIGKILL");
        await closed;
      }
    },
  );

  it("keeps later SDK prompt sections and tool guidance in the request, without recording the note", async () => {
    const harness = await createPiSessionHarness(cwd, {
      includeTools: true,
      sessionManager: SessionManager.create(cwd, join(cwd, "sessions")),
      extensionBindings: {
        mode: "tui",
        uiContext: { notify: vi.fn() } as unknown as ExtensionUIContext,
      },
      inlineExtensions: [
        (pi) => {
          registerSessionHandlers(pi, undefined, true, () => false);
        },
        (pi) =>
          pi.on("before_agent_start", (event) => {
            event.systemPromptOptions.sections.review_test =
              "LATER-SECTION-EDIT";
            event.systemPromptOptions.toolGuidelines.read = [
              "LATER-READ-GUIDANCE",
            ];
          }),
      ],
    });
    try {
      await completeOwnership("t13s");
      const running = harness.session.prompt("What is my pane?");
      void running.catch(() => {
        /* Assert the prompt result after the provider starts. */
      });
      await vi.waitFor(() =>
        expect(harness.contexts.length).toBeGreaterThan(0),
      );
      harness.completeNext();
      await running;
      const messages = harness.contexts[0]!.messages;
      expect(getCurrentSystemPrompt(messages)).toContain("LATER-SECTION-EDIT");
      expect(getCurrentSystemPrompt(messages)).toContain("LATER-READ-GUIDANCE");
      expect(JSON.stringify(messages)).toContain("Pane: t13s. Focus: unknown.");
      const lastUser = messages.findLast((message) => message.role === "user");
      expect(JSON.stringify(lastUser?.content)).toContain("What is my pane?");
      expect(JSON.stringify(harness.sessionManager.getEntries())).not.toContain(
        "Native mux at session start",
      );
    } finally {
      harness.dispose();
    }
  });

  it("distinguishes a verified location with unknown focus from missing proof in the registered activity tool", async () => {
    const registerTool = vi.fn();
    registerInteractiveSubagentTools({
      registerTool,
    } as unknown as ExtensionAPI);
    const tool = registerTool.mock.calls
      .map(([definition]) => definition)
      .find((definition) => definition.name === "get_current_pane_activity");
    const verified = tool.execute();
    await completeOwnership("t13s");
    await expect(verified).resolves.toMatchObject({
      structuredContent: {
        status: "unknown",
        mux: "herdr-core",
        paneId: "t13s",
      },
    });
    const unverified = tool.execute();
    pending.shift()!.reply(new Error("no ownership"), "");
    const failed = await unverified;
    expect(failed.structuredContent).toEqual({ status: "unknown" });
    expect(failed.content[0].text).toContain(
      "stage=process_table, reason=ps_failed",
    );
    expect(failed.content[0].text).not.toContain("no ownership");
    expect(failed.content[0].text).not.toContain(socket);
  });
});
