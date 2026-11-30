import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

const REPO = resolve(fileURLToPath(import.meta.url), "..", "..");
const MOCK_PROVIDER = join(
  REPO,
  "tests/terminal-e2e/fixtures/mock-provider.ts",
);
const NETWORK_GUARD = join(
  REPO,
  "tests/terminal-e2e/fixtures/deny-network.cjs",
);
const WORKSPACE_ID = "01234567-89ab-cdef-0123-456789abcdef";
const PARENT_SURFACE_ID = "fedcba98-7654-3210-fedc-ba9876543210";
const PARENT_PANE_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const CHILD_SURFACE_ID = "11111111-2222-4333-8444-555555555555";
const CHILD_PANE_ID = "66666666-7777-4888-8999-aaaaaaaaaaaa";
let originalEnv: NodeJS.ProcessEnv;
let root: string;
let muxServer: ChildProcess | undefined;
let parentPi: ChildProcess | undefined;

function requireCommand(command: string, args: string[], cwd: string): string {
  const result = spawnSync(command, args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed: ${result.stderr || result.stdout}`,
    );
  }
  return result.stdout.trim();
}

async function waitForReady(child: ChildProcess): Promise<void> {
  await new Promise<void>((resolveReady, reject) => {
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (output.includes("ready\n")) resolveReady();
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code !== null && code !== 0)
        reject(new Error(`cmux fixture exited ${code}`));
    });
  });
}

async function waitFor<T>(
  read: () => T | undefined,
  timeoutMs: number,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error("Timed out waiting for the cmux package child turn");
}

function readEvents(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

afterEach(async () => {
  process.env = originalEnv;
  if (parentPi && parentPi.exitCode === null) parentPi.kill("SIGTERM");
  if (muxServer && muxServer.exitCode === null) {
    const child = muxServer;
    child.kill("SIGTERM");
    await new Promise<void>((resolveExit) =>
      child.once("exit", () => resolveExit()),
    );
  }
  if (root) rmSync(root, { recursive: true, force: true });
  parentPi = undefined;
  muxServer = undefined;
});

it("runs the installed npm tarball through the registered cmux tool and first child turn", async () => {
  originalEnv = { ...process.env };
  root = mkdtempSync(join(tmpdir(), "pi-cmux-package-"));
  const project = join(root, "project");
  const agentDir = join(root, "agent");
  const sessionsDir = join(root, "sessions");
  const packageInstall = join(agentDir, "npm/node_modules/pi-subagentura");
  const packDir = join(root, "pack");
  const unpackDir = join(root, "unpack");
  const restrictedBin = join(root, "restricted-bin");
  const parentBin = join(root, "parent-bin");
  const socketPath = join(root, "cmux.sock");
  const requestLog = join(root, "socket-requests.ndjson");
  const fixturePath = join(root, "cmux-fixture.json");
  const providerLog = join(root, "provider.ndjson");
  const networkLog = join(root, "network.ndjson");
  const piArgsLog = join(root, "pi-args.ndjson");
  for (const dir of [
    project,
    agentDir,
    packDir,
    unpackDir,
    restrictedBin,
    parentBin,
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  const tarball = requireCommand(
    "npm",
    ["pack", "--pack-destination", packDir, "--silent"],
    REPO,
  );
  const archive = join(packDir, tarball.split("\n").at(-1)!);
  requireCommand("tar", ["-xzf", archive, "-C", unpackDir], REPO);
  cpSync(join(unpackDir, "package"), packageInstall, { recursive: true });
  symlinkSync(
    join(REPO, "node_modules"),
    join(packageInstall, "node_modules"),
    "dir",
  );
  const piCli = realpathSync(join(REPO, "node_modules/.bin/pi"));
  const nodeExe = process.execPath;
  const quote = (value: string) => `'${value.replace(/'/g, `'\''`)}'`;
  writeFileSync(
    join(parentBin, "pi"),
    `#!/bin/sh\nprintf '%s\\n' "$@" >> ${quote(piArgsLog)}\nexec ${quote(nodeExe)} ${quote(piCli)} --print --approve "$@"\n`,
    { mode: 0o700 },
  );
  writeFileSync(
    join(parentBin, "node"),
    `#!/bin/sh\nexec ${quote(nodeExe)} "$@"\n`,
    { mode: 0o700 },
  );
  chmodSync(join(parentBin, "pi"), 0o700);
  chmodSync(join(parentBin, "node"), 0o700);
  const environment = {
    HOME: root,
    TMPDIR: root,
    SHELL: "/bin/bash",
    TERM: "xterm-256color",
    PATH: [
      parentBin,
      restrictedBin,
      dirname(nodeExe),
      process.env.PATH ?? "",
    ].join(":"),
    SUBAGENTURA_E2E_ALLOW_CMUX_SOCKET: "1",
    CMUX_SOCKET_PATH: socketPath,
    CMUX_WORKSPACE_ID: WORKSPACE_ID,
    CMUX_SURFACE_ID: PARENT_SURFACE_ID,
    PI_CODING_AGENT_DIR: agentDir,
    PI_CODING_AGENT_SESSION_DIR: sessionsDir,
    PI_OFFLINE: "1",
    SUBAGENTURA_E2E_API_KEY: "subagentura-cmux-package-test-key",
    SUBAGENTURA_E2E_LOG: providerLog,
    SUBAGENTURA_E2E_NETWORK_LOG: networkLog,
    NODE_OPTIONS: `--require=${NETWORK_GUARD}`,
  };
  const globalSettings = {
    packages: ["npm:pi-subagentura"],
    extensions: [MOCK_PROVIDER, "-builtin:mcp"],
  };
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify(globalSettings),
  );
  mkdirSync(join(project, ".pi"), { recursive: true });
  writeFileSync(join(project, ".pi/settings.json"), JSON.stringify({}));

  const fixture = {
    executeCommands: true,
    workspaceId: WORKSPACE_ID,
    surfaceId: PARENT_SURFACE_ID,
    paneId: PARENT_PANE_ID,
    childSurfaceId: CHILD_SURFACE_ID,
    childPaneId: CHILD_PANE_ID,
    cwd: project,
    childEnv: {
      ...environment,
      PATH: restrictedBin,
    },
    methods: [
      "system.capabilities",
      "system.top",
      "surface.create",
      "surface.split",
      "surface.list",
      "surface.close",
      "surface.focus",
      "surface.send_text",
      "surface.send_key",
    ],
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
                      processes: [] as {
                        pid: number;
                        ppid: number;
                        children: unknown[];
                      }[],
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
  writeFileSync(fixturePath, JSON.stringify(fixture));
  const helperPath = join(REPO, "tests/helpers/cmux-socket-server.mjs");
  muxServer = spawn(
    nodeExe,
    [helperPath, socketPath, requestLog, `@${fixturePath}`],
    { env: environment, stdio: ["ignore", "pipe", "inherit"] },
  );
  await waitForReady(muxServer);

  parentPi = spawn(
    nodeExe,
    [
      piCli,
      "--print",
      "--approve",
      "--model",
      "subagentura-e2e/mock",
      "[E2E:CMUX_INTERACTIVE]",
    ],
    { cwd: project, env: environment, stdio: ["ignore", "pipe", "pipe"] },
  );
  if (!parentPi.pid) throw new Error("Pi parent did not start");
  fixture.top.windows[0]!.workspaces[0]!.panes[0]!.surfaces[0]!.processes = [
    { pid: parentPi.pid, ppid: process.pid, children: [] },
  ];
  writeFileSync(fixturePath, JSON.stringify(fixture));
  let stdout = "";
  let stderr = "";
  parentPi.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  parentPi.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const parentResult = await new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolveExit, reject) => {
    parentPi?.once("error", reject);
    parentPi?.once("close", (code, signal) => resolveExit({ code, signal }));
  });
  expect(parentResult.code, `${stdout}\n${stderr}`).toBe(0);

  const statePath = join(project, ".pi/subagentura-state.json");
  const state = await waitFor(() => {
    if (!existsSync(statePath)) return undefined;
    const value = JSON.parse(readFileSync(statePath, "utf8")) as {
      states?: Record<string, Record<string, unknown>>;
    };
    return Object.values(value.states ?? {}).find(
      (candidate) => candidate.mux === "cmux",
    );
  }, 15_000).catch((error: unknown) => {
    const requests = existsSync(requestLog)
      ? readFileSync(requestLog, "utf8")
      : "<no socket requests>";
    const provider = existsSync(providerLog)
      ? readFileSync(providerLog, "utf8")
      : "<no provider calls>";
    const network = existsSync(networkLog)
      ? readFileSync(networkLog, "utf8")
      : "<no network log>";
    throw new Error(
      `${String(error)}\nparent stdout:\n${stdout}\nparent stderr:\n${stderr}\nrequests:\n${requests}\nnetwork:\n${network}\nprovider:\n${provider}`,
    );
  });
  expect(state.paneId).toBe(CHILD_SURFACE_ID);
  expect(state.muxServer).toBe(socketPath);
  expect(existsSync(join(packageInstall, "src/multiplexer-cmux.ts"))).toBe(
    true,
  );

  const eventsPath = join(String(state.artifactDir), "events.ndjson");
  const events = await waitFor(() => {
    const records = readEvents(eventsPath);
    const completion = records.find((event) => event.type === "completion");
    return completion ? records : undefined;
  }, 30_000);
  const started = events.find((event) => event.type === "turn_started");
  const completion = events.find((event) => event.type === "completion");
  expect(completion).toMatchObject({
    type: "completion",
    outcome: "done",
    source: "agent_settled",
    turnId: started?.turnId,
  });
  const childSession = readEvents(String(state.sessionFile));
  expect(JSON.stringify(childSession)).toContain(
    "Child result for [E2E:CHILD_CMUX_PACKAGE].",
  );
  const completionOutput = completion?.output as Record<string, unknown>;
  expect(completionOutput.bytes).toBeGreaterThan(0);
  expect(readFileSync(String(completionOutput.path), "utf8")).toContain(
    "[E2E:INTERACTIVE_OUTPUT_1]",
  );
  expect(readFileSync(piArgsLog, "utf8")).toContain("--session");
  expect(
    readFileSync(
      join(String(state.artifactDir), "cmux-package-child-launch.sh"),
      "utf8",
    ),
  ).toContain(`export PATH='${environment.PATH}'`);
  const socketRequests = readFileSync(requestLog, "utf8")
    .split("\n")
    .filter(Boolean)
    .map(
      (line) =>
        JSON.parse(line) as { method: string; params: Record<string, unknown> },
    );
  expect(
    socketRequests.some((request) => request.method === "surface.create"),
  ).toBe(true);
  expect(
    socketRequests.some(
      (request) =>
        request.method === "surface.send_text" &&
        request.params.surface_id === CHILD_SURFACE_ID,
    ),
  ).toBe(true);
  expect(
    socketRequests.some(
      (request) =>
        request.method === "surface.send_key" &&
        request.params.surface_id === CHILD_SURFACE_ID,
    ),
  ).toBe(true);
  const networkRecords = readEvents(networkLog);
  expect(networkRecords.filter((record) => record.kind !== "armed")).toEqual(
    [],
  );
});
