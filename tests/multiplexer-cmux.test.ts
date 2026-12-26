import {
  execFileSync,
  spawn,
  type ChildProcess,
  spawnSync,
} from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { createTestSessionScope } from "./session-scope-fixture";
import { PENDING_CANCELLATION_WRITE_FILE } from "../src/artifact";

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
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: (...args: Parameters<typeof execFileSync>) => {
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
  options?: CmuxFixtureOptions,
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
  return readFileSync(requestLog, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

beforeEach(() => {
  controllingTTY.value = "ttys172";
  ancestry.length = 0;
  tmuxProbe.mockClear();
  checkTmuxAvailability.mockClear();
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

  it("does not launch when the parent's generation changes during verification", async () => {
    await startSocketServer(SOCKET_METHODS, { hideChildForLists: 1 });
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
    scope.generation++;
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
    ).toBe("unknown");
    expect(() =>
      mux.killPane(CHILD_SURFACE_ID, WORKSPACE_ID, socketPath),
    ).toThrow(/unavailable/);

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
async function rejectedCloseCanRetry() {
  await startSocketServer(SOCKET_METHODS, { rejectCloseOnce: true });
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
  const cancel = () =>
    cancelInteractiveSubagent(state.id, "cancel_interactive_subagent", state);
  expect(cancel).toThrow(/surface.close failed/);
  expect(state.status).toBe("running");
  expect(cancel).not.toThrow();
  expect(state.status).toBe("cancelled");
  expect(mux.getPaneLiveness(CHILD_SURFACE_ID, WORKSPACE_ID, socketPath)).toBe(
    "unknown",
  );
  expect(
    requests().filter((request) => request.method === "surface.close"),
  ).toHaveLength(2);
}
it(
  "permits a legitimate retry after a rejected cmux close",
  rejectedCloseCanRetry,
);
function makeCancellableCmuxState(): InteractiveSubagentState {
  return {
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
}
it.each(["before", "between", "refused", "malformed", "wrong-ack"] as const)(
  "preserves recovery when cmux moves the child: %s",
  async (phase) => {
    const { mkdirSync } = await import("node:fs");
    const {
      appendInteractiveState,
      artifactPath,
      loadInteractiveStates,
      readEvents,
    } = await import("../src/artifact");
    const { registerInteractiveSubagentState } =
      await import("../src/interactive-tmux");
    const { registerSessionHandlers } = await import("../src/session-handlers");
    const { clearSessionScopes, sessionOwner } =
      await import("../src/session-scope");
    const { pollArtifactChanges } = await import("../src/artifact-poller");
    const otherWorkspaceId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const during = phase !== "before" && phase !== "between";
    await startSocketServer(SOCKET_METHODS, {
      movement: during ? "during" : phase,
      otherWorkspaceId,
      rejectClose: phase === "refused",
      closeReply:
        phase === "malformed"
          ? { ok: false, error: {} }
          : phase === "wrong-ack"
            ? {
                ok: true,
                result: {
                  workspace_id: otherWorkspaceId,
                  surface_id: CHILD_SURFACE_ID,
                },
              }
            : undefined,
    });
    const mux = new CmuxMultiplexer();
    const state = makeCancellableCmuxState();
    const art = artifactPath(rootDir, state.id);
    state.artifactDir = art.dir;
    state.parentSessionId = "fixture-owner";
    state.recoveryStatePersisted = true;
    mkdirSync(state.artifactDir);
    writeFileSync(art.outputFile, "original");
    const handlers = new Map<string, Function>();
    const pi = {
      on: (name: string, fn: Function) => handlers.set(name, fn),
      sendMessage: vi.fn(),
    };
    const ctx = {
      cwd: rootDir,
      sessionManager: {
        getSessionId: () => state.parentSessionId,
        getEntries: () => [],
      },
    };
    clearSessionScopes();
    try {
      const scope = registerSessionHandlers(pi as never);
      await handlers.get("session_start")!({ reason: "new" }, ctx);
      appendInteractiveState(rootDir, state);
      registerInteractiveSubagentState(state, scope);
      const cancel = () =>
        cancelInteractiveSubagent(
          state.id,
          "cancel_interactive_subagent",
          state,
        );
      expect(cancel).toThrow();
      const claim = join(art.dir, PENDING_CANCELLATION_WRITE_FILE);
      const attempt = readFileSync(claim, "utf8");
      const assertRecovery = () => {
        expect(readFileSync(claim, "utf8")).toBe(attempt);
        expect(
          JSON.parse(
            readFileSync(join(art.dir, ".pending-launch-stop"), "utf8"),
          ),
        ).toMatchObject({ attemptId: attempt, outcome: "uncertain" });
        expect(existsSync(join(art.dir, ".cancelled"))).toBe(false);
        expect(readEvents(art)).toEqual([]);
        expect(readFileSync(art.outputFile, "utf8")).toBe("original");
        expect(loadInteractiveStates(rootDir)?.states[state.id]).toMatchObject({
          paneId: CHILD_SURFACE_ID,
          muxSession: WORKSPACE_ID,
          muxServer: socketPath,
          parentSessionId: state.parentSessionId,
        });
      };
      assertRecovery();
      expect(cancel).toThrow(/fenced/);
      expect(
        mux.getPaneLiveness(CHILD_SURFACE_ID, WORKSPACE_ID, socketPath),
      ).toBe("unknown");
      expect(
        await mux.getPaneLivenessAsync(
          CHILD_SURFACE_ID,
          WORKSPACE_ID,
          socketPath,
        ),
      ).toBe("unknown");
      await pollArtifactChanges(pi as never, sessionOwner(scope));
      assertRecovery();
      await handlers.get("session_shutdown")!({ reason: "new" }, ctx);
      assertRecovery();
      expect(
        mux.getPaneLiveness(CHILD_SURFACE_ID, otherWorkspaceId, socketPath),
      ).toBe("alive");
      const closes = requests().filter((r) => r.method === "surface.close");
      expect(closes).toHaveLength(during ? 1 : 0);
      if (during)
        expect(closes[0]?.params).toMatchObject({
          surface_id: CHILD_SURFACE_ID,
          workspace_id: WORKSPACE_ID,
        });
    } finally {
      clearSessionScopes();
    }
  },
);
async function malformedCloseKeepsFence({
  reply,
}: {
  reply: Record<string, unknown>;
}) {
  await startSocketServer(SOCKET_METHODS, { closeReply: reply });
  const mux = new CmuxMultiplexer();
  await mux.createPane({
    context: cmuxLaunchContext(),
    name: "child",
    cwd: rootDir,
    background: true,
  });
  const state = makeCancellableCmuxState();
  const liveness = () =>
    mux.getPaneLiveness(CHILD_SURFACE_ID, WORKSPACE_ID, socketPath);
  expect(liveness()).toBe("alive");
  const cancel = () =>
    cancelInteractiveSubagent(state.id, "cancel_interactive_subagent", state);
  expect(cancel).toThrow(/surface.close failed/);
  expect(state.status).toBe("running");
  const marker = join(rootDir, PENDING_CANCELLATION_WRITE_FILE);
  const attempt = readFileSync(marker, "utf8");
  expect(cancel).toThrow(/attempt-specific durable cancellation marker/);
  expect(readFileSync(marker, "utf8")).toBe(attempt);
  expect(
    requests().filter((request) => request.method === "surface.close"),
  ).toHaveLength(1);
  expect(liveness()).toBe("alive");
}
it.each([
  { name: "missing message", reply: { ok: false, error: {} } },
  { name: "numeric message", reply: { ok: false, error: { message: 42 } } },
  { name: "missing error", reply: { ok: false } },
  { name: "null error", reply: { ok: false, error: null } },
  { name: "array error", reply: { ok: false, error: [] } },
  {
    name: "wrong response identity",
    reply: { id: "another-request", ok: false, error: { message: "rejected" } },
  },
  {
    name: "wrong success discriminator",
    reply: { ok: "false", error: { message: "rejected" } },
  },
])(
  "keeps the retry fence for a malformed cmux negative reply: $name",
  malformedCloseKeepsFence,
);
async function lifecycleCloseRecovery(
  {
    reason,
    outcome,
    wrapperExitBeforeAck = false,
  }: {
    wrapperExitBeforeAck?: boolean;
    reason: "new" | "fork";
    outcome: "accepted" | "rejected" | "uncertain" | "retry-accepted";
  },
  wrapperExitAfterAck?: boolean,
  legacyHelper?: boolean,
) {
  const { registerSessionHandlers } = await import("../src/session-handlers");
  const { registerInteractiveSubagentState, writeLaunchScript } =
    await import("../src/interactive-tmux");
  const {
    appendInteractiveState,
    loadInteractiveStates,
    artifactPath,
    readEvents,
  } = await import("../src/artifact");
  const { clearSessionScopes, sessionOwner } =
    await import("../src/session-scope");
  const { pollArtifactChanges } = await import("../src/artifact-poller");
  const { mkdirSync } = await import("node:fs");
  const { upsertOrchestratorRoutingEntry, loadOrchestratorRoutingMetadata } =
    await import("../src/orchestrator-routing");
  await startSocketServer(
    SOCKET_METHODS,
    outcome === "rejected"
      ? { rejectClose: true }
      : outcome === "retry-accepted"
        ? { rejectCloseOnce: true }
        : outcome === "uncertain"
          ? { closeReply: { ok: false, error: {} } }
          : { wrapperExitBeforeAck, wrapperExitAfterAck },
  );
  const mux = new CmuxMultiplexer();
  await mux.createPane({
    context: cmuxLaunchContext(),
    name: "child",
    cwd: rootDir,
    background: true,
  });
  const state = makeCancellableCmuxState();
  state.parentSessionId = "owned-lifecycle";
  state.artifactDir = join(rootDir, state.id);
  state.recoveryStatePersisted = true;
  mkdirSync(state.artifactDir);
  const peer = {
    ...state,
    id: "fedcba9876543210",
    paneId: PARENT_SURFACE_ID,
    parentSessionId: "unrelated-owner",
    artifactDir: join(rootDir, "fedcba9876543210"),
    sessionFile: join(rootDir, "peer.jsonl"),
  };
  mkdirSync(peer.artifactDir);
  const handlers = new Map<string, Function>();
  const peerHandlers = new Map<string, Function>();
  const pi = { on: (name: string, fn: Function) => handlers.set(name, fn) };
  const peerPi = {
    on: (name: string, fn: Function) => peerHandlers.set(name, fn),
  };
  const ctx = {
    cwd: rootDir,
    sessionManager: {
      getSessionId: () => "owned-lifecycle",
      getEntries: () => [],
    },
  };
  const peerCtx = {
    ...ctx,
    sessionManager: {
      ...ctx.sessionManager,
      getSessionId: () => "unrelated-owner",
    },
  };
  const art = artifactPath(rootDir, state.id);
  const marker = join(state.artifactDir, PENDING_CANCELLATION_WRITE_FILE);
  let wrapper: ChildProcess | undefined;
  let wrapperExit: Promise<number | null> | undefined;
  clearSessionScopes();
  try {
    const scope = registerSessionHandlers(pi as never);
    const peerScope = registerSessionHandlers(peerPi as never);
    await handlers.get("session_start")!({ reason: "new" }, ctx);
    await peerHandlers.get("session_start")!({ reason: "new" }, peerCtx);
    for (const child of [state, peer]) {
      const {
        id,
        paneId,
        mux: muxName,
        muxSession,
        muxServer,
        artifactDir,
        sessionFile,
        parentSessionId,
      } = child;
      appendInteractiveState(rootDir, {
        id,
        paneId,
        mux: muxName,
        muxSession,
        muxServer,
        artifactDir,
        sessionFile,
        parentSessionId,
        lifecycle: {},
      });
      upsertOrchestratorRoutingEntry(rootDir, {
        childId: id,
        description: "Keep exact owner recovery",
        provenance: "user",
      });
    }
    const before = loadInteractiveStates(rootDir)!;
    const routingBefore = loadOrchestratorRoutingMetadata(rootDir).entries;
    registerInteractiveSubagentState(state, scope);
    registerInteractiveSubagentState(peer, peerScope);
    if (wrapperExitBeforeAck || wrapperExitAfterAck) {
      writeFileSync(
        join(state.artifactDir, "active-turn.json"),
        JSON.stringify({ turnId: "cmux-close-order" }),
      );
      writeFileSync(
        join(state.artifactDir, "output.md"),
        "original running wrapper output",
      );
      const launch = join(state.artifactDir, "probe-launch.sh");
      const childBody =
        'printf ready > "$ARTIFACT_DIR/worker-ready"; while [[ ! -e "$ARTIFACT_DIR/release-worker" ]]; do if (( SECONDS > 8 )); then exit 52; fi; /bin/sleep .01; done; exit 129';
      writeLaunchScript(launch, childBody, state.artifactDir, {
        PI_SUBAGENTURA_MUX: "cmux",
      });
      wrapper = spawn("/bin/bash", [launch], { stdio: "ignore" });
      wrapperExit = new Promise<number | null>((resolve, reject) => {
        wrapper!.once("error", reject);
        wrapper!.once("close", resolve);
      });
      for (
        let iteration = 0;
        iteration < 200 && !existsSync(join(state.artifactDir, "worker-ready"));
        iteration++
      ) {
        await delay(5);
      }
      expect(existsSync(join(state.artifactDir, "worker-ready"))).toBe(true);
    }
    if (legacyHelper)
      writeFileSync(
        join(state.artifactDir, "cli.mjs"),
        readFileSync(
          join(import.meta.dirname, "helpers/legacy-98d280-cli.mjs"),
          "utf8",
        ),
      );
    await handlers.get("session_shutdown")!({ reason }, ctx);
    if (legacyHelper)
      expect(readFileSync(join(state.artifactDir, "cli.mjs"), "utf8")).toBe(
        (await import("../src/subagent-artifact-cli")).CLI_SOURCE,
      );
    let expected = outcome === "accepted" ? undefined : before.states[state.id];
    const assertRows = () => {
      expect(loadInteractiveStates(rootDir)?.states[state.id]).toEqual(
        expected,
      );
      expect(loadInteractiveStates(rootDir)?.states[peer.id]).toEqual(
        before.states[peer.id],
      );
      expect(
        mux.getPaneLiveness(peer.paneId, peer.muxSession, peer.muxServer),
      ).toBe("alive");
      expect(loadOrchestratorRoutingMetadata(rootDir).entries).toEqual(
        routingBefore,
      );
    };
    assertRows();
    expect(
      mux.getPaneLiveness(state.paneId, state.muxSession, state.muxServer),
    ).toBe(outcome === "accepted" ? "unknown" : "alive");
    expect(existsSync(join(state.artifactDir, ".cancelled"))).toBe(
      outcome === "accepted",
    );
    if (wrapperExitBeforeAck || wrapperExitAfterAck) {
      if (wrapperExitAfterAck) {
        expect(
          readEvents(art).filter((event) => event.type === "completion"),
        ).toEqual([
          expect.objectContaining({
            turnId: "cmux-close-order",
            outcome: "cancelled",
          }),
        ]);
        writeFileSync(
          join(state.artifactDir, "release-worker"),
          "acknowledgement already committed",
        );
      }
      const wrapperCode = await wrapperExit;
      const journal = readFileSync(join(rootDir, "ordering.ndjson"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const events = readEvents(art);
      const completions = events.filter((event) => event.type === "completion");
      const exits = events.filter((event) => event.type === "process_exited");
      const original = completions.find(
        (event) => event.turnId === "cmux-close-order",
      );
      writeFileSync(
        join(state.artifactDir, "output.md"),
        "later staging mutation",
      );
      const originalOutput =
        original?.output && readFileSync(original.output.path, "utf8");
      const receipt = {
        journal,
        completions,
        exits,
        originalOutput,
        wrapperCode,
        rowRemoved: !loadInteractiveStates(rootDir)?.states[state.id],
        peerRetained: Boolean(loadInteractiveStates(rootDir)?.states[peer.id]),
      };
      writeFileSync(
        join(
          process.env.PI_ORDER_RECEIPTS ?? rootDir,
          `${reason}-${legacyHelper ? "legacy-" : ""}${wrapperExitBeforeAck ? "exit-before-ack" : "ack-before-exit"}.json`,
        ),
        JSON.stringify(receipt, null, 2),
      );
      expect(journal).toEqual(
        (wrapperExitBeforeAck
          ? ["dispatched", "wrapper_exit_observed", "accepted_ack"]
          : ["dispatched", "accepted_ack"]
        ).map((step) => ({
          step,
          id: CHILD_SURFACE_ID,
        })),
      );
      expect(wrapperCode).toBe(129);
      expect(originalOutput).toBe("original running wrapper output");
      expect(completions).toEqual([
        expect.objectContaining({
          turnId: "cmux-close-order",
          outcome: "cancelled",
        }),
      ]);
    }
    expect(
      readEvents(art).filter((event) => event.type === "completion"),
    ).toHaveLength(outcome === "accepted" ? 1 : 0);
    const attempt =
      outcome === "uncertain" ? readFileSync(marker, "utf8") : undefined;
    if (!attempt) expect(existsSync(marker)).toBe(false);
    // First preserve unrelated fresh generations, then restore the ORIGINAL saved ID.
    for (const nextReason of ["new", "fork"] as const) {
      const nextCtx = {
        ...ctx,
        sessionManager: {
          ...ctx.sessionManager,
          getSessionId: () => `other-${nextReason}`,
        },
      };
      await handlers.get("session_start")!({ reason: nextReason }, nextCtx);
      await handlers.get("session_shutdown")!({ reason: nextReason }, nextCtx);
      assertRows();
      await handlers.get("session_start")!({ reason: "resume" }, ctx);
      await pollArtifactChanges(pi as never, sessionOwner(scope));
      if (expected) {
        expect(scope.interactiveStates.get(state.id)).toBeDefined();

        expect(scope.interactiveStates.get(state.id)?.status).toBe("running");
        expect(
          readEvents(art).filter((event) => event.type === "completion"),
        ).toHaveLength(0);
      } else {
        expect(scope.interactiveStates.has(state.id)).toBe(false);
      }
      await handlers.get("session_shutdown")!({ reason: nextReason }, ctx);
      if (outcome === "retry-accepted") expected = undefined;
      assertRows();
      if (attempt) expect(readFileSync(marker, "utf8")).toBe(attempt);
      else expect(existsSync(marker)).toBe(false);
      expect(
        mux.getPaneLiveness(state.paneId, state.muxSession, state.muxServer),
      ).toBe(expected ? "alive" : "unknown");
    }
    expect(
      requests().filter((request) => request.method === "surface.close"),
    ).toHaveLength(
      outcome === "rejected" ? 3 : outcome === "retry-accepted" ? 2 : 1,
    );
    expect(
      readEvents(art).filter((event) => event.type === "completion"),
    ).toHaveLength(expected ? 0 : 1);
  } finally {
    if (wrapper && wrapper.exitCode === null && wrapper.signalCode === null)
      wrapper.kill();
    clearSessionScopes();
  }
}

it.each([
  { reason: "new", outcome: "accepted" },
  { reason: "fork", outcome: "accepted" },
  { reason: "new", outcome: "rejected" },
  { reason: "fork", outcome: "rejected" },
  { reason: "new", outcome: "uncertain" },
  { reason: "fork", outcome: "uncertain" },
  { reason: "new", outcome: "retry-accepted" },
  { reason: "fork", outcome: "retry-accepted" },
] as const)(
  "retains exact owned recovery across $reason after $outcome lifecycle close",
  (params) => lifecycleCloseRecovery(params),
);

it.each(["new", "fork"] as const)(
  "genuinely dispatched cmux close exits before acknowledgement: %s",
  (reason) =>
    lifecycleCloseRecovery({
      reason,
      outcome: "accepted",
      wrapperExitBeforeAck: true,
    }),
);

it.each(["new", "fork"] as const)(
  "genuinely dispatched cmux close acknowledges before wrapper exit: %s",
  (reason) => lifecycleCloseRecovery({ reason, outcome: "accepted" }, true),
);
type CmuxFixtureOptions = {
  movement?: "before" | "between" | "during";
  otherWorkspaceId?: string;
  rejectClose?: boolean;
  rejectCloseOnce?: boolean;
  wrapperExitBeforeAck?: boolean;
  wrapperExitAfterAck?: boolean;
  closeReply?: Record<string, unknown>;
  surfaceListDelayMs?: number;
  hideChildForLists?: number;
  createdSurfaceListDelayMs?: number;
  createdSurfaceListFault?: "type" | "workspace" | "malformed" | "rpc";
};
async function exitedTaskStillRetainsLivePane({
  reason,
  outcome,
}: {
  reason: "new" | "fork";
  outcome: "rejected" | "uncertain" | "retry-accepted";
}) {
  const { registerSessionHandlers } = await import("../src/session-handlers");
  const { registerInteractiveSubagentState, writeLaunchScript } =
    await import("../src/interactive-tmux");
  const {
    appendInteractiveState,
    loadInteractiveStates,
    artifactPath,
    readEvents,
  } = await import("../src/artifact");
  const { clearSessionScopes, sessionOwner } =
    await import("../src/session-scope");
  const { pollArtifactChanges } = await import("../src/artifact-poller");
  const { mkdirSync } = await import("node:fs");
  const { upsertOrchestratorRoutingEntry, loadOrchestratorRoutingMetadata } =
    await import("../src/orchestrator-routing");
  await startSocketServer(
    SOCKET_METHODS,
    outcome === "rejected"
      ? { rejectClose: true }
      : outcome === "retry-accepted"
        ? { rejectCloseOnce: true }
        : { closeReply: { ok: false, error: {} } },
  );
  const mux = new CmuxMultiplexer();
  await mux.createPane({
    context: cmuxLaunchContext(),
    name: "child",
    cwd: rootDir,
    background: true,
  });
  const state = makeCancellableCmuxState();
  state.parentSessionId = "exited-owned-session";
  state.artifactDir = join(rootDir, state.id);
  state.recoveryStatePersisted = true;
  mkdirSync(state.artifactDir);
  const peer = {
    ...state,
    id: "fedcba9876543210",
    paneId: PARENT_SURFACE_ID,
    parentSessionId: "unrelated-owner",
    artifactDir: join(rootDir, "fedcba9876543210"),
    sessionFile: join(rootDir, "peer.jsonl"),
  };
  mkdirSync(peer.artifactDir);
  const handlers = new Map<string, Function>(),
    peerHandlers = new Map<string, Function>();
  const pi = {
    on: (name: string, fn: Function) => handlers.set(name, fn),
    sendMessage: vi.fn(),
  };
  const peerPi = {
    on: (name: string, fn: Function) => peerHandlers.set(name, fn),
  };
  const ctx = {
    cwd: rootDir,
    sessionManager: {
      getSessionId: () => "exited-owned-session",
      getEntries: () => [],
    },
  };
  const peerCtx = {
    ...ctx,
    sessionManager: {
      ...ctx.sessionManager,
      getSessionId: () => "unrelated-owner",
    },
  };
  const art = artifactPath(rootDir, state.id),
    claim = join(state.artifactDir, PENDING_CANCELLATION_WRITE_FILE);
  clearSessionScopes();
  try {
    const scope = registerSessionHandlers(pi as never),
      peerScope = registerSessionHandlers(peerPi as never);
    await handlers.get("session_start")!({ reason: "new" }, ctx);
    await peerHandlers.get("session_start")!({ reason: "new" }, peerCtx);
    for (const child of [state, peer]) {
      appendInteractiveState(rootDir, {
        id: child.id,
        paneId: child.paneId,
        mux: child.mux,
        muxSession: child.muxSession,
        muxServer: child.muxServer,
        artifactDir: child.artifactDir,
        sessionFile: child.sessionFile,
        parentSessionId: child.parentSessionId,
        lifecycle: {},
      });
      upsertOrchestratorRoutingEntry(rootDir, {
        childId: child.id,
        description: "Keep exact recovery",
        provenance: "user",
      });
    }
    const before = loadInteractiveStates(rootDir)!,
      routing = loadOrchestratorRoutingMetadata(rootDir).entries;
    const ownedIdentity = Object.fromEntries(
      Object.entries(before.states[state.id]!).filter(
        ([key]) =>
          ![
            "eventByteCursor",
            "pendingDeliveries",
            "deliveryReceipts",
            "lifecycle",
            "activeTurnId",
          ].includes(key),
      ),
    );
    registerInteractiveSubagentState(state, scope);
    registerInteractiveSubagentState(peer, peerScope);
    writeFileSync(
      join(state.artifactDir, "active-turn.json"),
      JSON.stringify({ turnId: "failed-before-close-request" }),
    );
    writeFileSync(
      join(state.artifactDir, "output.md"),
      "original independent failure output",
    );
    const launch = join(state.artifactDir, "failed-worker.sh");
    writeLaunchScript(launch, "exit 23", state.artifactDir, {
      PI_SUBAGENTURA_MUX: "cmux",
    });
    expect(spawnSync("/bin/bash", [launch], { stdio: "ignore" }).status).toBe(
      23,
    );
    const original = readEvents(art).find(
      (event) => event.type === "completion",
    );
    expect(original).toMatchObject({
      turnId: "failed-before-close-request",
      outcome: "error",
    });
    await handlers.get("session_shutdown")!({ reason }, ctx);
    expect(
      mux.getPaneLiveness(state.paneId, state.muxSession, state.muxServer),
    ).toBe("alive");
    expect(loadInteractiveStates(rootDir)?.states[state.id]).toMatchObject(
      ownedIdentity,
    );
    const unknownClaim =
      outcome === "uncertain" ? readFileSync(claim, "utf8") : undefined;
    if (!unknownClaim) expect(existsSync(claim)).toBe(false);
    let removed = false;
    for (const nextReason of ["new", "fork"] as const) {
      await handlers.get("session_start")!({ reason: "resume" }, ctx);
      await pollArtifactChanges(pi as never, sessionOwner(scope));
      if (!removed) {
        expect(scope.interactiveStates.get(state.id)?.status).toBe("exited");
        expect(loadInteractiveStates(rootDir)?.states[state.id]).toMatchObject(
          ownedIdentity,
        );
      } else expect(scope.interactiveStates.has(state.id)).toBe(false);
      await handlers.get("session_shutdown")!({ reason: nextReason }, ctx);
      if (outcome === "retry-accepted") removed = true;
      if (removed)
        expect(
          loadInteractiveStates(rootDir)?.states[state.id],
        ).toBeUndefined();
      else
        expect(loadInteractiveStates(rootDir)?.states[state.id]).toMatchObject(
          ownedIdentity,
        );
      expect(loadInteractiveStates(rootDir)?.states[peer.id]).toEqual(
        before.states[peer.id],
      );
      expect(
        mux.getPaneLiveness(peer.paneId, peer.muxSession, peer.muxServer),
      ).toBe("alive");
      expect(loadOrchestratorRoutingMetadata(rootDir).entries).toEqual(routing);
      if (unknownClaim) expect(readFileSync(claim, "utf8")).toBe(unknownClaim);
      else expect(existsSync(claim)).toBe(false);
      expect(
        readEvents(art).filter(
          (event) =>
            event.type === "completion" &&
            event.turnId === "failed-before-close-request",
        ),
      ).toEqual([original]);
    }
    expect(
      requests().filter((request) => request.method === "surface.close"),
    ).toHaveLength(
      outcome === "uncertain" ? 1 : outcome === "retry-accepted" ? 2 : 3,
    );
  } finally {
    clearSessionScopes();
  }
}

it.each([
  { reason: "new", outcome: "rejected" },
  { reason: "fork", outcome: "rejected" },
  { reason: "new", outcome: "uncertain" },
  { reason: "fork", outcome: "uncertain" },
  { reason: "new", outcome: "retry-accepted" },
  { reason: "fork", outcome: "retry-accepted" },
] as const)(
  "retains a live pane after its task exited: $reason / $outcome",
  exitedTaskStillRetainsLivePane,
);

it.each(["new", "fork"] as const)(
  "atomically upgrades the prior shipped exit helper before native close: %s",
  (reason) =>
    lifecycleCloseRecovery(
      { reason, outcome: "accepted", wrapperExitBeforeAck: true },
      false,
      true,
    ),
);
