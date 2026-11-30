import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CmuxMultiplexer, cmuxLaunchContext } from "../src/multiplexer-cmux";

import { resolveMux } from "../src/multiplexer";
const SOCKET_METHODS = [
  "system.capabilities",
  "system.top",
  "surface.create",
  "surface.split",
  "surface.list",
  "surface.close",
  "surface.focus",
  "surface.send_text",
  "surface.send_key",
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

async function startSocketServer(methods = SOCKET_METHODS): Promise<void> {
  rootDir = mkdtempSync(join(tmpdir(), "pi-subagentura-cmux-"));
  socketPath = join(rootDir, "cmux.sock");
  requestLog = join(rootDir, "requests.ndjson");
  const helperPath = join(
    import.meta.dirname,
    "helpers/cmux-socket-server.mjs",
  );
  const fixture = baseFixture(methods);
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
  originalEnv = { ...process.env };
  delete process.env.CMUX_SOCKET_PATH;
  delete process.env.CMUX_WORKSPACE_ID;
  delete process.env.CMUX_SURFACE_ID;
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
  it("requires the socket process tree to bind this PID to the marked surface", async () => {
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
    expect(() => cmuxLaunchContext(process.env, process.pid + 1)).toThrow(
      "could not verify this process belongs to its marked surface",
    );
    expect(
      requests().filter((request) => request.method === "system.top"),
    ).toHaveLength(3);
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

  it("creates an empty background surface or a split without using focus defaults", async () => {
    await startSocketServer();
    const mux = new CmuxMultiplexer();
    const context = cmuxLaunchContext();
    const background = mux.createPane({
      context,
      name: "background worker\n",
      cwd: "/tmp/project",
      background: true,
    });
    expect(background).toEqual({
      paneId: CHILD_SURFACE_ID,
      windowName: "background-worker",
      session: WORKSPACE_ID,
      server: socketPath,
    });
    mux.createPane({
      context,
      name: "visible worker",
      cwd: "/tmp/project",
      background: false,
    });

    const create = requests().find(
      (request) => request.method === "surface.create",
    );
    expect(create?.params).toMatchObject({
      workspace_id: WORKSPACE_ID,
      pane_id: PARENT_PANE_ID,
      type: "terminal",
      focus: false,
      working_directory: "/tmp/project",
      name: "background-worker",
    });
    expect(create?.params).not.toHaveProperty("initial_input");
    const split = requests().find(
      (request) => request.method === "surface.split",
    );
    expect(split?.params).toMatchObject({
      workspace_id: WORKSPACE_ID,
      surface_id: PARENT_SURFACE_ID,
      direction: "right",
      focus: true,
    });
    expect(split?.params).not.toHaveProperty("initial_input");
  });

  it("targets persisted workspace and exact surface for input, focus, and close", async () => {
    await startSocketServer();
    const mux = new CmuxMultiplexer();
    mux.createPane({
      context: cmuxLaunchContext(),
      name: "child",
      cwd: "/tmp/project",
      background: true,
    });
    mux.sendKeys(CHILD_SURFACE_ID, "echo hello", WORKSPACE_ID, socketPath);
    mux.sendEnter(CHILD_SURFACE_ID, WORKSPACE_ID, socketPath);
    await mux.focusPane({
      paneId: CHILD_SURFACE_ID,
      session: WORKSPACE_ID,
      server: socketPath,
    });
    expect(
      mux.getPaneLiveness(CHILD_SURFACE_ID, WORKSPACE_ID, socketPath),
    ).toBe("unknown");
    mux.killPane(CHILD_SURFACE_ID, WORKSPACE_ID, socketPath);
    expect(
      mux.getPaneLiveness(CHILD_SURFACE_ID, WORKSPACE_ID, socketPath),
    ).toBe("dead");
    mux.killPane(CHILD_SURFACE_ID, WORKSPACE_ID, socketPath);

    const mutations = requests().filter((request) =>
      [
        "surface.send_text",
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
