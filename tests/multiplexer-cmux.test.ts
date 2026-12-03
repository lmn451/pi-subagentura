import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  statSync,
  type Stats,
} from "node:fs";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupOldArtifacts, loadInteractiveStates } from "../src/artifact";
import { CmuxMultiplexer, cmuxLaunchContext } from "../src/multiplexer-cmux";
import * as cmuxModule from "../src/multiplexer-cmux";
import {
  cancelInteractiveDescendantByState,
  cancelInteractiveSubagent,
  launchInteractiveSubagent,
  type InteractiveSubagentState,
} from "../src/interactive-tmux";

import { resolveMux } from "../src/multiplexer";
import { resolveCurrentMuxContextAsync } from "../src/multiplexer-current-context";
import type { ProcessIdentity } from "../src/multiplexer-process-context";
import { registerInteractiveSubagentTools } from "../src/tools/interactive";
import { createTestSessionScope } from "./session-scope-fixture";

const controllingTTY = vi.hoisted(() => ({ value: "ttys172" }));
const ancestry: ProcessIdentity[] = [];
const checkTmuxAvailability = vi.fn(() => "");
const tmuxProbe = vi.fn(() => "");
vi.mock("../src/multiplexer-process-context", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/multiplexer-process-context")>();
  const read = () => ({
    pid: process.pid,
    ancestors: ancestry,
    processes: new Map([
      [
        process.pid,
        {
          pid: process.pid,
          parentPid: 1,
          command: "node",
          tty: controllingTTY.value,
        },
      ],
      ...ancestry.map((entry) => [entry.pid, entry] as const),
    ]),
  });
  return {
    ...actual,
    readProcessContext: read,
    readProcessContextAsync: async () => read(),
  };
});
const tmuxAsyncProbe = vi.fn();
const synchronousCommand = vi.fn();
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: (...args: Parameters<typeof actual.execFile>) => {
      const [file, , , reply] = args;
      if (file === "/bin/ps") {
        queueMicrotask(() => reply?.(null, `${controllingTTY.value}\n`, ""));
        return {};
      }
      if (file === "tmux") {
        tmuxAsyncProbe();
        const error = Object.assign(new Error("stale tmux selector"), {
          cmd: "tmux",
        });
        queueMicrotask(() => reply?.(error, "", ""));
        return {};
      }
      return Reflect.apply(actual.execFile, undefined, args);
    },
    execFileSync: (...args: Parameters<typeof execFileSync>) => {
      synchronousCommand(args[0]);
      if (args[0] === "/bin/ps") return `${controllingTTY.value}\n`;
      if (args[0] === "tmux") return tmuxProbe();
      if (
        args[0] === "/bin/sh" &&
        String(args[1]).includes("command -v 'tmux'")
      ) {
        return checkTmuxAvailability();
      }
      return Reflect.apply(actual.execFileSync, undefined, args);
    },
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, stat: vi.fn(actual.stat) };
});

const SOCKET_METHODS = [
  "system.capabilities",
  "system.identify",
  "system.top",
  "surface.create",
  "surface.split",
  "surface.list",
  "surface.close",
  "surface.focus",
  "surface.send_text",
  "surface.send_key",
  "terminal.paste",
];
const WORKSPACE_ID = "01234567-89ab-cdef-0123-456789abcdef";
const PARENT_SURFACE_ID = "fedcba98-7654-3210-fedc-ba9876543210";
const PARENT_PANE_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const CHILD_SURFACE_ID = "11111111-2222-4333-8444-555555555555";
const CHILD_PANE_ID = "66666666-7777-4888-8999-aaaaaaaaaaaa";
let originalEnv: NodeJS.ProcessEnv;
let rootDir: string;
let socketServer: ChildProcess | undefined;
let socketPath: string;
let requestLog: string;

function baseFixture(methods = SOCKET_METHODS) {
  return {
    workspaceId: WORKSPACE_ID,
    surfaceId: PARENT_SURFACE_ID,
    paneId: PARENT_PANE_ID,
    childSurfaceId: CHILD_SURFACE_ID,
    childPaneId: CHILD_PANE_ID,
    parentTTY: "ttys172",
    methods,
    top: {
      windows: [
        {
          workspaces: [
            {
              id: WORKSPACE_ID,
              panes: [
                {
                  id: PARENT_PANE_ID,
                  surfaces: [
                    {
                      id: PARENT_SURFACE_ID,
                      pane_id: PARENT_PANE_ID,
                      processes: [{ pid: process.pid, ppid: 1, children: [] }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

async function startSocketServer(
  methods = SOCKET_METHODS,
  options: {
    replyGates?: string[];
    failReplies?: string[];
    pendingAckCloseError?: string;
    dropReplies?: readonly string[];
    dropBeforeHandle?: readonly string[];
    rejectClose?: boolean;
    surfaceListDelayMs?: number;
    hideChildForLists?: number;
    createdSurfaceListDelayMs?: number;
    createdSurfaceListFault?: "type" | "workspace" | "malformed" | "rpc";
  } = {},
): Promise<void> {
  rootDir = mkdtempSync(join(tmpdir(), "pi-cmux-'"));
  socketPath = join(rootDir, "cmux.sock");
  requestLog = join(rootDir, "requests.ndjson");
  const helperPath = join(
    import.meta.dirname,
    "helpers/cmux-socket-server.mjs",
  );
  const fixture = { ...baseFixture(methods), ...options };
  socketServer = spawn(
    process.execPath,
    [helperPath, socketPath, requestLog, JSON.stringify(fixture)],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  await new Promise<void>((resolve, reject) => {
    let output = "";
    socketServer?.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (output.includes("ready\n")) resolve();
    });
    socketServer?.once("error", reject);
    socketServer?.once("exit", (code) => {
      if (code !== null && code !== 0)
        reject(new Error(`cmux fixture exited ${code}`));
    });
  });
  process.env.CMUX_SOCKET_PATH = socketPath;
  process.env.CMUX_WORKSPACE_ID = WORKSPACE_ID;
  process.env.CMUX_SURFACE_ID = PARENT_SURFACE_ID;
}

function requests(): Record<string, unknown>[] {
  if (!existsSync(requestLog)) return [];
  return readFileSync(requestLog, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function launchRegisteredTool(mux?: "cmux", background = true) {
  const controller = new AbortController();
  const tools: Parameters<ExtensionAPI["registerTool"]>[0][] = [];
  const pi = {
    getFlag: () => false,
    registerTool: (tool: (typeof tools)[number]) => tools.push(tool),
  } as unknown as ExtensionAPI;
  const scope = createTestSessionScope({ pi });
  registerInteractiveSubagentTools(pi, scope);
  process.env.PI_CODING_AGENT_SESSION_DIR = rootDir;
  const tool = tools.find(({ name }) => name === "subagent_interactive")!;
  const launch = tool.execute(
    "cmux-launch",
    { name: "child", task: "Check launch responsiveness", background, mux },
    controller.signal,
    undefined,
    {
      cwd: rootDir,
      ui: { setStatus: vi.fn() },
      sessionManager: { getSessionId: () => `test-session-${scope.id}` },
    } as unknown as Parameters<typeof tool.execute>[4],
  );
  return { launch, scope, controller };
}

async function awaitGate(gate: string) {
  const [method, count] = gate.split(":");
  await vi.waitFor(
    () =>
      expect(requests().filter((r) => r.method === method)).toHaveLength(
        Number(count),
      ),
    { interval: 5, timeout: 2_000 },
  );
}

async function releaseGate(gate: string, change?: () => void) {
  // Only a real parent event-loop timer can acknowledge this test request.
  await delay(0);
  change?.();
  writeFileSync(join(rootDir, `release-${gate}`), "");
}

beforeEach(() => {
  controllingTTY.value = "ttys172";
  ancestry.length = 0;
  tmuxProbe.mockClear();
  checkTmuxAvailability.mockClear();
  tmuxAsyncProbe.mockClear();
  synchronousCommand.mockClear();
  originalEnv = { ...process.env };
  for (const key of [
    "CMUX_SOCKET_PATH",
    "CMUX_WORKSPACE_ID",
    "CMUX_SURFACE_ID",
    "TMUX",
    "TMUX_PANE",
    "PI_SUBAGENTURA_TMUX_SOCKET",
    "ZELLIJ",
    "ZELLIJ_SESSION_NAME",
    "ZELLIJ_PANE_ID",
    "HERDR_ENV",
    "HERDR_PANE_ID",
    "HC_TERMINAL_ID",
    "HC_TERMINAL_SOCKET",
    "WEZTERM_PANE",
    "WEZTERM_UNIX_SOCKET",
    "REX_SESSION",
    "REX_BLOCK",
    "TERM_PROGRAM",
  ])
    delete process.env[key];
});

afterEach(async () => {
  process.env = originalEnv;
  if (socketServer && socketServer.exitCode === null) {
    const child = socketServer;
    child.kill("SIGTERM");
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  }
  socketServer = undefined;
  if (rootDir) rmSync(rootDir, { recursive: true, force: true });
});

describe("cmux local-socket backend", () => {
  it("uses the proven cmux surface ahead of an installed tmux", async () => {
    await startSocketServer();
    const target = {
      mux: "cmux",
      paneId: PARENT_SURFACE_ID,
      session: WORKSPACE_ID,
      server: socketPath,
    };
    expect(resolveMux().context).toEqual({ ...target, kind: "attached" });
    expect(checkTmuxAvailability).not.toHaveBeenCalled();
    await expect(resolveCurrentMuxContextAsync()).resolves.toEqual({
      kind: "ready",
      target,
    });
    expect(
      requests().filter(({ method }) => method === "system.identify"),
    ).toEqual([
      expect.objectContaining({ params: { caller_tty: "ttys172" } }),
      expect.objectContaining({ params: { caller_tty: "ttys172" } }),
    ]);
  });

  it("does not use detached tmux for partial or unverified cmux evidence", async () => {
    process.env.CMUX_SURFACE_ID = PARENT_SURFACE_ID;
    expect(() => resolveMux()).toThrow(/cmux context is unavailable/);
    await startSocketServer();
    controllingTTY.value = "ttys173";
    expect(() => resolveMux()).toThrow(/cmux context is unavailable/);
    await expect(resolveCurrentMuxContextAsync()).resolves.toMatchObject({
      kind: "unavailable",
    });
    expect(checkTmuxAvailability).not.toHaveBeenCalled();
  });

  it("rejects conflicting current owners and does not bypass a nearer unverified mux", () => {
    using proof = vi.spyOn(cmuxModule, "verifyCmuxTarget").mockReturnValue();
    Object.assign(process.env, {
      CMUX_SOCKET_PATH: "/tmp/test-cmux.sock",
      CMUX_WORKSPACE_ID: WORKSPACE_ID,
      CMUX_SURFACE_ID: PARENT_SURFACE_ID,
      TMUX: "/tmp/tmux-test.sock,1,0",
      TMUX_PANE: "%4",
    });
    ancestry.push({ pid: 101, parentPid: 1, command: "bash", tty: "ttys172" });
    tmuxProbe.mockReturnValueOnce("%4\t101\t/dev/ttys172\n");
    expect(() => resolveMux()).toThrow(/ownership not verified/);
    tmuxProbe.mockReturnValueOnce(`%4\t${process.pid}\t/dev/ttys172\n`);
    expect(() => resolveMux()).toThrow(/ownership not verified/);
    ancestry.unshift({
      pid: 102,
      parentPid: 101,
      command: "tmux",
      tty: "ttys172",
    });
    expect(() => resolveMux()).toThrow(/ownership not verified/);
    expect(proof).toHaveBeenCalledTimes(3);
    expect(checkTmuxAvailability).not.toHaveBeenCalled();
  });

  it("honors a proven tmux pane when inherited cmux selectors do not match the TTY", async () => {
    await startSocketServer();
    controllingTTY.value = "ttys173";
    Object.assign(process.env, {
      TMUX: "/tmp/tmux-test.sock,1,0",
      TMUX_PANE: "%4",
    });
    ancestry.push({ pid: 101, parentPid: 1, command: "bash", tty: "ttys173" });
    tmuxProbe.mockReturnValueOnce("%4\t101\t/dev/ttys173\n");
    expect(resolveMux().context).toMatchObject({
      kind: "attached",
      mux: "tmux",
      paneId: "%4",
    });
    expect(checkTmuxAvailability).not.toHaveBeenCalled();
  });

  it("honors an explicit mux and uses detached tmux when there is no host evidence", async () => {
    expect(resolveMux().context).toEqual({ kind: "detached", mux: "tmux" });
    await startSocketServer();
    expect(resolveMux({ preference: "tmux" }).context).toEqual({
      kind: "detached",
      mux: "tmux",
    });
    expect(existsSync(requestLog)).toBe(false);
  });

  it("requires cmux to bind the local controlling TTY to the marked surface", async () => {
    await startSocketServer();
    expect(cmuxLaunchContext()).toEqual({
      kind: "attached",
      mux: "cmux",
      paneId: PARENT_SURFACE_ID,
      session: WORKSPACE_ID,
      server: socketPath,
    });
    const resolved = resolveMux({ preference: "cmux" });
    expect(resolved.adapter.name).toBe("cmux");
    expect(resolved.context).toMatchObject({
      kind: "attached",
      mux: "cmux",
      paneId: PARENT_SURFACE_ID,
      session: WORKSPACE_ID,
      server: socketPath,
    });
    expect(
      requests().filter((request) => request.method === "system.identify"),
    ).toEqual([
      expect.objectContaining({ params: { caller_tty: "ttys172" } }),
      expect.objectContaining({ params: { caller_tty: "ttys172" } }),
    ]);
  });

  it("rejects an env-attributed PID whose local TTY belongs to another terminal", async () => {
    await startSocketServer();
    controllingTTY.value = "ttys173";
    expect(() => cmuxLaunchContext()).toThrow(/could not verify/);
    expect(
      requests().some((request) => request.method === "surface.create"),
    ).toBe(false);
  });

  it("rejects an unavailable controlling TTY", async () => {
    await startSocketServer();
    controllingTTY.value = "??";
    expect(() => cmuxLaunchContext()).toThrow(/could not verify/);
    expect(existsSync(requestLog)).toBe(false);
  });

  it("fails closed when required socket methods are not advertised", async () => {
    await startSocketServer(
      SOCKET_METHODS.filter((method) => method !== "surface.close"),
    );
    expect(() => cmuxLaunchContext()).toThrow(
      "lacks required sub-agent capabilities",
    );
    expect(requests().map((request) => request.method)).toEqual([
      "system.capabilities",
    ]);
  });

  it.each([true, false])(
    "creates an exact-target surface with background=%s",
    async (background) => {
      await startSocketServer();
      const mux = new CmuxMultiplexer();
      const context = cmuxLaunchContext();
      const child = await mux.createPane({
        context,
        name: "cmux worker\n",
        cwd: "/tmp/project",
        background,
      });
      expect(child).toEqual({
        paneId: CHILD_SURFACE_ID,
        session: WORKSPACE_ID,
        server: socketPath,
      });
      const method = background ? "surface.create" : "surface.split";
      const request = requests().find((request) => request.method === method);
      expect(request?.params).toMatchObject({
        workspace_id: WORKSPACE_ID,
        working_directory: "/tmp/project",
        ...(background
          ? { pane_id: PARENT_PANE_ID, type: "terminal", focus: false }
          : { surface_id: PARENT_SURFACE_ID, direction: "right", focus: true }),
      });
      expect(request?.params).not.toHaveProperty("initial_input");
    },
  );

  it.each([true, false])(
    "rechecks the same workspace without reallocating a child (background=%s)",
    async (background) => {
      await startSocketServer(SOCKET_METHODS, { hideChildForLists: 2 });
      const mux = new CmuxMultiplexer();
      const child = await mux.createPane({
        context: cmuxLaunchContext(),
        name: "child",
        cwd: rootDir,
        background,
      });
      expect(child).toEqual({
        paneId: CHILD_SURFACE_ID,
        session: WORKSPACE_ID,
        server: socketPath,
      });
      expect(
        requests()
          .slice(4)
          .map(({ method, params }) => [method, params]),
      ).toMatchObject([
        ["surface.list", { workspace_id: WORKSPACE_ID }],
        [
          background ? "surface.create" : "surface.split",
          { workspace_id: WORKSPACE_ID },
        ],
        ...Array.from({ length: 3 }, () => [
          "surface.list",
          { workspace_id: WORKSPACE_ID },
        ]),
      ]);
      expect(checkTmuxAvailability).not.toHaveBeenCalled();
      expect(tmuxProbe).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "missing",
      { hideChildForLists: Number.MAX_SAFE_INTEGER },
      /did not verify the created child surface/,
    ],
    [
      "type",
      { createdSurfaceListFault: "type" },
      /invalid created child surface/,
    ],
    [
      "workspace",
      { createdSurfaceListFault: "workspace" },
      /invalid workspace surface list/,
    ],
    [
      "malformed",
      { createdSurfaceListFault: "malformed" },
      /invalid workspace surface list/,
    ],
    ["rpc", { createdSurfaceListFault: "rpc" }, /surface.list failed/],
  ] as const)(
    "does not submit or close an unverified child (%s)",
    async (scenario, options, error) => {
      await startSocketServer(SOCKET_METHODS, options);
      process.env.PI_CODING_AGENT_SESSION_DIR = rootDir;
      const scope = createTestSessionScope();
      await expect(
        launchInteractiveSubagent({
          name: "child",
          task: "test",
          cwd: rootDir,
          muxPreference: "cmux",
          parentSessionId: "test-parent",
          sessionScope: scope,
        }),
      ).rejects.toThrow(error);
      const methods = requests().map(({ method }) => method);
      expect(
        methods.filter(
          (method) => method === "surface.create" || method === "surface.split",
        ),
      ).toEqual(["surface.create"]);
      const postCreate = methods.slice(methods.indexOf("surface.create") + 1);
      expect(postCreate.every((method) => method === "surface.list")).toBe(
        true,
      );
      if (scenario === "missing") expect(postCreate.length).toBeGreaterThan(1);
      else expect(postCreate).toHaveLength(1);
      expect(existsSync(join(rootDir, ".pi/subagentura-state.json"))).toBe(
        false,
      );
      expect(scope.interactiveStates.size).toBe(0);
      expect(tmuxProbe).not.toHaveBeenCalled();
      expect(checkTmuxAvailability).not.toHaveBeenCalled();
    },
  );

  it("keeps the parent responsive and bounds a stalled verification read", async () => {
    await startSocketServer(SOCKET_METHODS, {
      hideChildForLists: 1,
      createdSurfaceListDelayMs: 1_500,
    });
    const mux = new CmuxMultiplexer();
    const creation = mux.createPane({
      context: cmuxLaunchContext(),
      name: "child",
      cwd: rootDir,
      background: true,
    });
    const started = performance.now();
    const rejected = expect(creation).rejects.toThrow(
      /cmux socket request timed out/,
    );
    await expect(
      Promise.race([rejected, delay(5, "parent timer")]),
    ).resolves.toBe("parent timer");
    await rejected;
    expect(performance.now() - started).toBeLessThan(1_000);
    const methods = requests().map(({ method }) => method);
    expect(methods.slice(methods.indexOf("surface.create"))).toEqual([
      "surface.create",
      "surface.list",
      "surface.list",
    ]);
  });

  it.each([
    ["explicit cmux", "system.capabilities:1", "cmux"],
    ["parent re-verification", "system.identify:2"],
    ["parent listing", "surface.list:1"],
    ["parent capabilities re-verification", "system.capabilities:2"],
    ["create", "surface.create:1"],
    ["child verification", "surface.list:2"],
    ["pre-paste listing", "surface.list:3"],
    ["paste", "terminal.paste:1"],
    ["pre-Enter listing", "surface.list:4"],
    ["Enter acknowledgement", "surface.send_key:1"],
  ] as const)(
    "lets a parent timer run during %s",
    async (_stage, gate, mux?: "cmux") => {
      await startSocketServer(SOCKET_METHODS, { replyGates: [gate] });
      const { launch, scope } = launchRegisteredTool(mux);
      await awaitGate(gate);
      expect(scope.interactiveStates.size).toBe(0);
      if (gate === "terminal.paste:1" || gate === "surface.send_key:1") {
        expect(
          Object.values(loadInteractiveStates(rootDir)?.states ?? {}),
        ).toMatchObject([
          {
            paneId: CHILD_SURFACE_ID,
            muxServer: socketPath,
            muxSession: WORKSPACE_ID,
          },
        ]);
      }
      await releaseGate(gate);
      await expect(launch).resolves.toMatchObject({
        details: { status: "started", mux: "cmux", paneId: CHILD_SURFACE_ID },
      });
      expect(requests().map(({ method }) => method)).toEqual([
        "system.capabilities",
        "system.identify",
        "system.capabilities",
        "system.identify",
        "surface.list",
        "surface.create",
        "surface.list",
        "surface.list",
        "terminal.paste",
        "surface.list",
        "surface.send_key",
      ]);
      expect(scope.interactiveStates.size).toBe(1);
      expect(synchronousCommand).not.toHaveBeenCalled();
    },
  );

  it("uses only the verified cmux workspace even with stale tmux markers", async () => {
    const gate = "surface.split:1";
    await startSocketServer(SOCKET_METHODS, { replyGates: [gate] });
    process.env.TMUX = `${rootDir}/stale-tmux.sock,1,0`;
    process.env.TMUX_PANE = "%404";
    const { launch } = launchRegisteredTool(undefined, false);
    await awaitGate(gate);
    await releaseGate(gate);
    await expect(launch).resolves.toMatchObject({
      details: { status: "started", mux: "cmux", paneId: CHILD_SURFACE_ID },
    });
    expect(tmuxAsyncProbe).toHaveBeenCalledTimes(1);
    expect(tmuxProbe).not.toHaveBeenCalled();
    expect(
      requests().filter(({ method }) => method === "surface.split"),
    ).toEqual([
      expect.objectContaining({
        params: expect.objectContaining({
          workspace_id: WORKSPACE_ID,
          surface_id: PARENT_SURFACE_ID,
        }),
      }),
    ]);
  });

  it("does not create if the caller TTY no longer matches after selection", async () => {
    const gate = "system.identify:1";
    await startSocketServer(SOCKET_METHODS, { replyGates: [gate] });
    const { launch, scope } = launchRegisteredTool();
    await awaitGate(gate);
    await releaseGate(gate, () => {
      controllingTTY.value = "ttys173";
    });
    await expect(launch).resolves.toMatchObject({
      isError: true,
      details: {
        error:
          "cmux could not verify this process belongs to its marked surface",
      },
    });
    expect(requests().map(({ method }) => method)).toEqual([
      "system.capabilities",
      "system.identify",
      "system.capabilities",
      "system.identify",
    ]);
    expect(scope.interactiveStates.size).toBe(0);
  });

  it.each(["deadline", "abort", "normal reply"] as const)(
    "bounds a pending socket stat: %s",
    async (outcome) => {
      await startSocketServer();
      const hold = Promise.withResolvers<Stats>();
      vi.mocked(stat).mockImplementationOnce(() => hold.promise);
      const controller = new AbortController();
      const verify = cmuxModule
        .verifyCmuxTargetAsync(
          {
            mux: "cmux",
            server: socketPath,
            session: WORKSPACE_ID,
            paneId: PARENT_SURFACE_ID,
          },
          controllingTTY.value,
          controller.signal,
          outcome === "deadline" ? 25 : 1_500,
        )
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      if (outcome === "abort")
        controller.abort(new Error("socket stat aborted"));
      if (outcome === "normal reply") {
        expect(requests()).toEqual([]);
        hold.resolve(statSync(socketPath));
        await expect(verify).resolves.toBeUndefined();
        expect(requests().map(({ method }) => method)).toEqual([
          "system.capabilities",
          "system.identify",
        ]);
        return;
      }
      let beforeRelease: unknown;
      try {
        beforeRelease = await Promise.race([
          verify,
          delay(175, "still pending"),
        ]);
      } finally {
        hold.resolve(statSync(socketPath));
        await verify;
      }
      expect(beforeRelease).toBeInstanceOf(Error);
      expect(String(beforeRelease)).toMatch(
        outcome === "abort" ? /socket stat aborted/ : /cmux.*timed out/,
      );
      await delay(25);
      expect(requests()).toEqual([]);
    },
  );

  it.each([
    ["system.capabilities:2", []],
    ["system.identify:2", []],
    ["surface.list:1", []],
    ["surface.list:3", ["surface.create", "surface.close"]],
    ["surface.list:4", ["surface.create", "terminal.paste", "surface.close"]],
  ] as const)(
    "aborts the pending read %s before the backend replies",
    async (gate, expected) => {
      await startSocketServer(SOCKET_METHODS, { replyGates: [gate] });
      const { launch, scope, controller } = launchRegisteredTool();
      await awaitGate(gate);
      let beforeRelease: unknown;
      try {
        controller.abort();
        beforeRelease = await Promise.race([
          launch,
          delay(250, "still pending"),
        ]);
      } finally {
        await releaseGate(gate);
        await launch;
      }
      expect(beforeRelease).toMatchObject({ isError: true });
      await vi.waitFor(
        () => expect(existsSync(join(rootDir, `replied-${gate}`))).toBe(true),
        { interval: 5, timeout: 2_000 },
      );
      const methods = requests().map(({ method }) => method);
      expect(
        methods.filter((method) =>
          [
            "surface.create",
            "terminal.paste",
            "surface.send_key",
            "surface.close",
          ].includes(String(method)),
        ),
      ).toEqual(expected);
      if (gate === "system.capabilities:2") {
        expect(
          methods.filter((method) => method === "system.identify"),
        ).toHaveLength(1);
      }
      expect(scope.interactiveStates.size).toBe(0);
    },
  );

  it.each([
    ["preflight abort", "surface.list:1", [], true, "dead"],
    ["preflight read rejection", "surface.list:1", [], true, "dead"],
    [
      "confirmed rollback",
      "surface.send_key:1",
      ["surface.create", "terminal.paste", "surface.send_key", "surface.close"],
      true,
      "dead",
    ],
    [
      "dispatched create with lost reply",
      "surface.create:1",
      ["surface.create"],
      false,
      "alive",
    ],
  ] as const)(
    "post-fence payload TTL: %s",
    async (scenario, gate, mutations, retires, liveness) => {
      await startSocketServer(
        SOCKET_METHODS,
        scenario === "dispatched create with lost reply"
          ? { dropReplies: ["surface.create"] }
          : {
              replyGates: [gate],
              ...(scenario === "preflight read rejection"
                ? {
                    failReplies: [gate],
                    pendingAckCloseError: "fixture rejected the parent read",
                  }
                : {}),
            },
      );
      const { launch, scope, controller } = launchRegisteredTool();
      await awaitGate(gate);
      const sessionRoot = join(rootDir, "subagentura");
      const marker = readdirSync(sessionRoot, {
        encoding: "utf8",
        recursive: true,
      }).find((path) => path.endsWith("/.pending-launch"));
      if (!marker) throw new Error("pending launch fence is missing");
      const artifactDir = dirname(join(sessionRoot, marker));
      const prompt = join(artifactDir, "child-prompt.md");
      expect(readFileSync(prompt, "utf8")).toContain(
        "Check launch responsiveness",
      );
      if (scenario === "preflight abort") {
        controller.abort();
        await expect(
          Promise.race([launch, delay(250, "still pending")]),
        ).resolves.toMatchObject({ isError: true });
      } else if (scenario === "confirmed rollback") {
        controller.abort();
        await expect(
          Promise.race([launch, delay(100, "awaiting acknowledgement")]),
        ).resolves.toBe("awaiting acknowledgement");
      }
      if (scenario !== "dispatched create with lost reply") {
        await releaseGate(gate);
        const prefix =
          scenario === "preflight read rejection" ? "replied-error" : "replied";
        await vi.waitFor(
          () =>
            expect(existsSync(join(rootDir, `${prefix}-${gate}`))).toBe(true),
          { interval: 5, timeout: 2_000 },
        );
      }
      const result = await launch;
      expect(result.isError).toBe(true);
      if (
        scenario === "preflight abort" ||
        scenario === "preflight read rejection"
      ) {
        expect(result.details).toMatchObject({
          error: expect.stringContaining(
            scenario === "preflight abort"
              ? "Interactive launch cancelled"
              : "cmux surface.list failed: fixture rejected the parent read",
          ),
        });
      }
      expect(scope.interactiveStates.size).toBe(0);
      expect(
        requests()
          .map(({ method }) => method)
          .filter((method) =>
            /^(surface\.(create|split|send_key|close)|terminal\.paste)$/.test(
              String(method),
            ),
          ),
      ).toEqual(mutations);
      await expect(
        new CmuxMultiplexer().getPaneLivenessAsync(
          CHILD_SURFACE_ID,
          WORKSPACE_ID,
          socketPath,
        ),
      ).resolves.toBe(liveness);
      const cleanup = cleanupOldArtifacts(sessionRoot, 60_000, {
        now: Date.now() + 600_000,
      });
      expect(cleanup.errors).toEqual([]);
      expect(existsSync(join(artifactDir, ".pending-launch"))).toBe(true);
      expect
        .soft(existsSync(join(artifactDir, ".pending-launch-retired")))
        .toBe(retires);
      expect.soft(cleanup.removed).toBe(retires ? 1 : 0);
      expect.soft(existsSync(prompt)).toBe(!retires);
    },
  );

  it.each([
    ["abort before create", "surface.list:1", []],
    [
      "abort during create",
      "surface.create:1",
      ["surface.create", "surface.close"],
    ],
    [
      "abort during paste",
      "terminal.paste:1",
      ["surface.create", "terminal.paste", "surface.close"],
    ],
    [
      "abort during the pre-Enter surface check",
      "surface.list:4",
      ["surface.create", "terminal.paste", "surface.close"],
    ],
    [
      "generation changes during Enter",
      "surface.send_key:1",
      ["surface.create", "terminal.paste", "surface.send_key", "surface.close"],
    ],
  ] as const)("cleans up safely after %s", async (_change, gate, expected) => {
    const close = "surface.close:1";
    await startSocketServer(SOCKET_METHODS, { replyGates: [gate, close] });
    const { launch, scope, controller } = launchRegisteredTool();
    await awaitGate(gate);
    const awaitingMutation = !gate.startsWith("surface.list");
    let beforeRelease: unknown;
    try {
      if (gate === "surface.send_key:1") scope.generation++;
      else controller.abort();
      if (awaitingMutation) {
        beforeRelease = await Promise.race([
          launch,
          delay(100, "awaiting acknowledgement"),
        ]);
        expect(
          requests().some(({ method }) => method === "surface.close"),
        ).toBe(false);
      }
    } finally {
      await releaseGate(gate);
    }
    if (awaitingMutation)
      expect(beforeRelease).toBe("awaiting acknowledgement");
    if (expected.length > 0) {
      await awaitGate(close);
      await releaseGate(close);
    }
    await expect(launch).resolves.toMatchObject({
      isError: true,
      details: {
        error: expect.stringContaining("Interactive launch cancelled"),
      },
    });
    const mutations = requests().filter(({ method }) =>
      [
        "surface.create",
        "terminal.paste",
        "surface.send_key",
        "surface.close",
      ].includes(String(method)),
    );
    expect(mutations.map(({ method }) => method)).toEqual(expected);
    for (const mutation of mutations.slice(1)) {
      expect(mutation.params).toMatchObject({
        workspace_id: WORKSPACE_ID,
        surface_id: CHILD_SURFACE_ID,
      });
    }
    expect(scope.interactiveStates.size).toBe(0);
    expect(Object.values(loadInteractiveStates(rootDir)?.states ?? {})).toEqual(
      [],
    );
  });

  it.each([
    ["surface.create", ["surface.create"]],
    ["terminal.paste", ["surface.create", "terminal.paste", "surface.close"]],
    [
      "surface.send_key",
      ["surface.create", "terminal.paste", "surface.send_key", "surface.close"],
    ],
  ])(
    "never repeats a mutation if %s loses its reply",
    async (method, expected) => {
      await startSocketServer(SOCKET_METHODS, { dropReplies: [method] });
      const { launch, scope } = launchRegisteredTool();
      await expect(launch).resolves.toMatchObject({
        isError: true,
        details: {
          error:
            method === "surface.send_key"
              ? "cmux launch submission was attempted but not acknowledged"
              : "cmux socket closed without a complete response",
        },
      });
      expect(
        requests()
          .map(({ method }) => method)
          .filter((method) =>
            [
              "surface.create",
              "terminal.paste",
              "surface.send_key",
              "surface.close",
            ].includes(String(method)),
          ),
      ).toEqual(expected);
      expect(scope.interactiveStates.size).toBe(0);
      expect(
        Object.values(loadInteractiveStates(rootDir)?.states ?? {}),
      ).toEqual([]);
    },
  );

  it("does not launch when the parent's generation changes during verification", async () => {
    const gate = "surface.list:2";
    await startSocketServer(SOCKET_METHODS, {
      hideChildForLists: 1,
      replyGates: [gate],
    });
    process.env.PI_CODING_AGENT_SESSION_DIR = rootDir;
    const scope = createTestSessionScope();
    const creation = launchInteractiveSubagent({
      name: "child",
      task: "test",
      cwd: rootDir,
      muxPreference: "cmux",
      parentSessionId: "test-parent",
      sessionScope: scope,
    });
    await awaitGate(gate);
    await releaseGate(gate, () => scope.generation++);
    await expect(creation).rejects.toThrow(/parent session is no longer live/);
    const mutations = requests().filter(
      ({ method }) =>
        method === "surface.close" ||
        method === "terminal.paste" ||
        method === "surface.send_key",
    );
    expect(mutations).toMatchObject([
      {
        method: "surface.close",
        params: { surface_id: CHILD_SURFACE_ID, workspace_id: WORKSPACE_ID },
      },
    ]);
    expect(scope.interactiveStates.size).toBe(0);
  });

  it("targets persisted workspace and exact surface for input, focus, and close", async () => {
    await startSocketServer();
    const mux = new CmuxMultiplexer();
    await mux.createPane({
      context: cmuxLaunchContext(),
      name: "child",
      cwd: "/tmp/project",
      background: true,
    });
    mux.sendKeys(CHILD_SURFACE_ID, "first\nsecond", WORKSPACE_ID, socketPath);
    mux.sendEnter(CHILD_SURFACE_ID, WORKSPACE_ID, socketPath);
    await mux.focusPane({
      paneId: CHILD_SURFACE_ID,
      session: WORKSPACE_ID,
      server: socketPath,
    });
    expect(
      mux.getPaneLiveness(CHILD_SURFACE_ID, WORKSPACE_ID, socketPath),
    ).toBe("alive");
    mux.killPane(CHILD_SURFACE_ID, WORKSPACE_ID, socketPath);
    expect(
      mux.getPaneLiveness(CHILD_SURFACE_ID, WORKSPACE_ID, socketPath),
    ).toBe("dead");
    mux.killPane(CHILD_SURFACE_ID, WORKSPACE_ID, socketPath);

    const mutations = requests().filter((request) =>
      [
        "terminal.paste",
        "surface.send_key",
        "surface.focus",
        "surface.close",
      ].includes(String(request.method)),
    );
    expect(mutations).toHaveLength(4);
    for (const request of mutations) {
      expect(request.params).toMatchObject({
        workspace_id: WORKSPACE_ID,
        surface_id: CHILD_SURFACE_ID,
      });
    }
    expect(mutations[0]?.params).toMatchObject({
      text: "first\nsecond",
      submit_key: "none",
    });
    expect(mutations[3]?.params).toMatchObject({ force: true });
  });
  it("surfaces a close rejection for an exact listed child", async () => {
    await startSocketServer(SOCKET_METHODS, { rejectClose: true });
    const mux = new CmuxMultiplexer();
    await mux.createPane({
      context: cmuxLaunchContext(),
      name: "child",
      cwd: "/tmp/project",
      background: true,
    });
    expect(() =>
      mux.killPane(CHILD_SURFACE_ID, WORKSPACE_ID, socketPath),
    ).toThrow(/surface.close failed/);
    expect(
      mux.getPaneLiveness(CHILD_SURFACE_ID, WORKSPACE_ID, socketPath),
    ).toBe("alive");
  });

  describe.each(["sync", "async"] as const)("%s launch close", (mode) => {
    it.each([
      ["explicit rejection", { rejectClose: true }, "alive"],
      [
        "ambiguous with live child",
        { dropBeforeHandle: ["surface.close"] },
        "alive",
      ],
      [
        "lost reply with workspace-local absence",
        { dropReplies: ["surface.close"] },
        "dead",
      ],
    ] as const)("distinguishes %s", async (outcome, options, liveness) => {
      await startSocketServer(SOCKET_METHODS, { ...options });
      const mux = new CmuxMultiplexer();
      const ref = await mux.createPane({
        context: cmuxLaunchContext(),
        name: "child",
        cwd: rootDir,
        background: true,
      });
      const closed = Promise.resolve().then(() =>
        mode === "async"
          ? mux.closeLaunchPane(ref)
          : mux.killPane(ref.paneId, ref.session, ref.server),
      );
      if (outcome === "explicit rejection") {
        const rejection = await closed.catch((error: unknown) => error);
        expect(rejection).toBeInstanceOf(Error);
        expect(rejection?.constructor.name).not.toBe(
          "UnconfirmedPaneStopError",
        );
        expect(String(rejection)).toMatch(
          /surface.close failed: terminal close rejected/,
        );
      } else if (outcome === "ambiguous with live child" || mode === "async") {
        const rejection = await closed.catch((error: unknown) => error);
        expect(rejection).toBeInstanceOf(Error);
        expect(rejection?.constructor.name).toBe("UnconfirmedPaneStopError");
      } else {
        await expect(closed).resolves.toBeUndefined();
      }
      await expect(
        mux.getPaneLivenessAsync(ref.paneId, ref.session, ref.server),
      ).resolves.toBe(liveness);
      expect(
        requests().filter(({ method }) => method === "surface.close"),
      ).toEqual([
        expect.objectContaining({
          params: {
            workspace_id: WORKSPACE_ID,
            surface_id: CHILD_SURFACE_ID,
            force: true,
          },
        }),
      ]);
    });
  });

  it.each(["direct", "descendant"])(
    "does not record a rejected %s close as cancelled",
    async (kind) => {
      await startSocketServer(SOCKET_METHODS, { rejectClose: true });
      const mux = new CmuxMultiplexer();
      await mux.createPane({
        context: cmuxLaunchContext(),
        name: "child",
        cwd: rootDir,
        background: true,
      });
      const state: InteractiveSubagentState = {
        id: "0123456789abcdef",
        name: "child",
        task: "test",
        mux: "cmux",
        paneId: CHILD_SURFACE_ID,
        muxSession: WORKSPACE_ID,
        muxServer: socketPath,
        cwd: rootDir,
        sessionFile: join(rootDir, "child.jsonl"),
        artifactDir: rootDir,
        launchScriptFile: "",
        attachCommand: "",
        selectPaneCommand: "",
        status: "running",
        startedAt: Date.now(),
      };
      expect(() =>
        kind === "direct"
          ? cancelInteractiveSubagent(
              state.id,
              "cancel_interactive_subagent",
              state,
            )
          : cancelInteractiveDescendantByState(state),
      ).toThrow(/surface.close failed/);
      expect(state.status).toBe("running");
      expect(existsSync(join(rootDir, ".cancelled"))).toBe(false);
      expect(existsSync(join(rootDir, "events.ndjson"))).toBe(false);
    },
  );

  it("allows a parent timer to run while the delayed pane listing is pending", async () => {
    await startSocketServer(SOCKET_METHODS, { surfaceListDelayMs: 200 });
    const mux = new CmuxMultiplexer();
    const probe = mux.getPaneLivenessAsync(
      PARENT_SURFACE_ID,
      WORKSPACE_ID,
      socketPath,
    );
    const timer = new Promise<string>((resolve) =>
      setTimeout(() => resolve("timer"), 0),
    );
    await expect(Promise.race([probe, timer])).resolves.toBe("timer");
    await expect(probe).resolves.toBe("alive");
  });

  it("builds focus and attach commands that override the shell's cmux socket", async () => {
    await startSocketServer();
    const mux = new CmuxMultiplexer();
    writeFileSync(join(rootDir, "cmux"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', {
      mode: 0o700,
    });
    const commands = mux.buildAttachCommands({
      paneId: CHILD_SURFACE_ID,
      session: WORKSPACE_ID,
      server: socketPath,
    });
    for (const command of [commands.attachCommand, commands.focusCommand]) {
      const args = execFileSync("/bin/sh", ["-c", command], {
        encoding: "utf8",
        env: {
          ...process.env,
          CMUX_SOCKET_PATH: "/tmp/unrelated.sock",
          PATH: rootDir,
        },
      })
        .trimEnd()
        .split("\n");
      expect(args).toEqual([
        "--socket",
        socketPath,
        "focus-panel",
        "--workspace",
        WORKSPACE_ID,
        "--panel",
        CHILD_SURFACE_ID,
      ]);
    }
  });

  it("leaves unverified activity and capture unsupported", async () => {
    const mux = new CmuxMultiplexer();
    expect(mux.capabilities).toMatchObject({
      structuredFocus: true,
      boundedCapture: false,
      nativeOverlay: false,
    });
    await expect(mux.getPaneActivityAsync()).resolves.toBe("unknown");
    await expect(
      mux.capturePane(
        {
          paneId: CHILD_SURFACE_ID,
          session: WORKSPACE_ID,
          server: "/tmp/cmux.sock",
        },
        { maxBytes: 128, maxLines: 4 },
      ),
    ).rejects.toThrow(
      "does not advertise a verified bounded terminal capture operation",
    );
  });
});
