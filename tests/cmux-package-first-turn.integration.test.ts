import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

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
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

function requireCommand(command: string, args: string[]): string {
  const result = spawnSync(command, args, { cwd: REPO, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(
      `${command} failed: ${result.error ?? `${result.stderr}${result.stdout}`}`,
    );
  }
  return result.stdout.trim();
}

async function waitFor<T>(name: string, read: () => T | undefined): Promise<T> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = read();
    if (value !== undefined) return value;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${name}`);
}

function readEvents(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .slice(0, -1)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function installTarball(root: string, agentDir: string): string {
  const unpackDir = join(root, "unpack");
  const packageInstall = join(agentDir, "npm/node_modules/pi-subagentura");
  mkdirSync(unpackDir);
  const archive = requireCommand("npm", [
    "pack",
    "--pack-destination",
    root,
    "--silent",
  ])
    .split("\n")
    .at(-1)!;
  requireCommand("tar", ["-xzf", join(root, archive), "-C", unpackDir]);
  cpSync(join(unpackDir, "package"), packageInstall, { recursive: true });
  symlinkSync(
    join(REPO, "node_modules"),
    join(packageInstall, "node_modules"),
    "dir",
  );
  return packageInstall;
}

function prepareFixture(root: string) {
  const project = join(root, "project");
  const agentDir = join(root, "agent");
  const restrictedBin = join(root, "restricted-bin");
  const parentBin = join(root, "parent-bin");
  const socketPath = join(root, "cmux.sock");
  const piArgsLog = join(root, "pi-args.ndjson");
  const providerLog = join(root, "provider.ndjson");
  const networkLog = join(root, "network.ndjson");
  for (const dir of [
    join(project, ".pi"),
    agentDir,
    restrictedBin,
    parentBin,
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  const packageInstall = installTarball(root, agentDir);
  const piCli = realpathSync(join(REPO, "node_modules/.bin/pi"));
  const nodeExe = process.execPath;
  writeFileSync(
    join(parentBin, "pi"),
    `#!/bin/sh\nprintf '%s\\n' "$@" >> ${quote(piArgsLog)}\nexec ${quote(nodeExe)} ${quote(piCli)} --approve "$@"\n`,
    { mode: 0o700 },
  );
  writeFileSync(
    join(parentBin, "node"),
    `#!/bin/sh\nexec ${quote(nodeExe)} "$@"\n`,
    { mode: 0o700 },
  );
  const environment = {
    HOME: root,
    TMPDIR: root,
    SHELL: "/bin/bash",
    TERM: "xterm-256color",
    PATH: [parentBin, dirname(nodeExe), process.env.PATH ?? ""].join(":"),
    SUBAGENTURA_E2E_ALLOW_CMUX_SOCKET: "1",
    CMUX_SOCKET_PATH: socketPath,
    CMUX_WORKSPACE_ID: WORKSPACE_ID,
    CMUX_SURFACE_ID: PARENT_SURFACE_ID,
    PI_CODING_AGENT_DIR: agentDir,
    PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"),
    PI_OFFLINE: "1",
    SUBAGENTURA_E2E_API_KEY: "subagentura-cmux-package-test-key",
    SUBAGENTURA_E2E_LOG: providerLog,
    SUBAGENTURA_E2E_NETWORK_LOG: networkLog,
    NODE_OPTIONS: `--require=${NETWORK_GUARD}`,
  };
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({
      radiusIntroShown: true,
      packages: ["npm:pi-subagentura"],
      extensions: [MOCK_PROVIDER, "-builtin:mcp"],
    }),
  );
  writeFileSync(join(project, ".pi/settings.json"), "{}");
  return {
    project,
    restrictedBin,
    packageInstall,
    piCli,
    nodeExe,
    piArgsLog,
    socketPath,
    providerLog,
    networkLog,
    environment,
  };
}

function startFixture(root: string, paths: ReturnType<typeof prepareFixture>) {
  const requestLog = join(root, "socket-requests.ndjson");
  const config = {
    executeCommands: true,
    hideChildForLists: 1,
    workspaceId: WORKSPACE_ID,
    surfaceId: PARENT_SURFACE_ID,
    paneId: PARENT_PANE_ID,
    childSurfaceId: CHILD_SURFACE_ID,
    childPaneId: CHILD_PANE_ID,
    cwd: paths.project,
    parentCommand: `exec ${quote(paths.nodeExe)} ${quote(paths.piCli)} --approve --model subagentura-e2e/mock '[E2E:CMUX_INTERACTIVE]'`,
    childEnv: { PATH: paths.restrictedBin },
    methods: [
      "system.capabilities",
      "system.identify",
      "surface.create",
      "surface.split",
      "surface.list",
      "surface.close",
      "surface.focus",
      "terminal.paste",
      "surface.send_key",
    ],
  };
  const server = spawn(
    paths.nodeExe,
    [
      join(REPO, "tests/helpers/cmux-socket-server.mjs"),
      paths.socketPath,
      requestLog,
      JSON.stringify(config),
    ],
    { env: paths.environment, stdio: ["ignore", "pipe", "inherit"] },
  );
  const close = new Promise<number | null>((resolveClose) =>
    server.once("close", resolveClose),
  );
  const ready = new Promise<void>((resolveReady, reject) => {
    let output = "";
    server.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
      if (output.includes("ready\n")) resolveReady();
    });
    server.once("error", reject);
    server.once("close", (code, signal) =>
      reject(new Error(`cmux fixture exited (${code ?? signal})`)),
    );
  });
  return {
    ready,
    requestLog,
    async stop() {
      if (server.exitCode === null && server.signalCode === null)
        server.kill("SIGTERM");
      const exitCode = await Promise.race([
        close,
        delay(10_000, undefined, { ref: false }).then(() => {
          throw new Error("cmux fixture did not reap its terminal processes");
        }),
      ]);
      if (exitCode !== 0)
        throw new Error(`cmux fixture exited during teardown (${exitCode})`);
    },
  };
}

function sendToParent(
  socketPath: string,
  method: string,
  params: object,
): Promise<void> {
  return new Promise((resolveSend, reject) => {
    const id = randomUUID();
    const socket = createConnection(socketPath);
    socket.setTimeout(3_000, () =>
      socket.destroy(new Error("fixture request timed out")),
    );
    socket.once("error", reject);
    socket.once("connect", () =>
      socket.write(
        `${JSON.stringify({
          id,
          method,
          params: {
            workspace_id: WORKSPACE_ID,
            surface_id: PARENT_SURFACE_ID,
            ...params,
          },
        })}\n`,
      ),
    );
    let response = "";
    socket.setEncoding("utf8").on("data", (chunk: string) => {
      response += chunk;
    });
    socket.once("end", () => {
      try {
        const result = JSON.parse(response);
        if (result.id !== id || !result.ok)
          throw new Error(`Fixture rejected ${method}`);
        resolveSend();
      } catch (error) {
        reject(error);
      }
    });
  });
}

function cmuxState(project: string): Record<string, unknown> | undefined {
  const path = join(project, ".pi/subagentura-state.json");
  if (!existsSync(path)) return;
  const states = JSON.parse(readFileSync(path, "utf8")).states ?? {};
  return (Object.values(states) as Record<string, unknown>[]).find(
    (state) => state.mux === "cmux",
  );
}

function assertTurn(
  state: Record<string, unknown>,
  turn: number,
  events: Record<string, unknown>[],
) {
  const started = events.filter((event) => event.type === "turn_started")[
    turn - 1
  ];
  const completion = events.filter((event) => event.type === "completion")[
    turn - 1
  ];
  expect(started?.turnId).toBeTypeOf("string");
  expect(completion).toMatchObject({
    outcome: "done",
    source: "agent_settled",
    turnId: started?.turnId,
  });
  const output = completion.output as { bytes: number; path: string };
  expect(output.bytes).toBeGreaterThan(0);
  expect(readFileSync(output.path, "utf8")).toContain(
    `[E2E:INTERACTIVE_OUTPUT_${turn}]`,
  );
  const marker =
    turn === 1 ? "CHILD_CMUX_PACKAGE" : "CHILD_CMUX_PACKAGE_FOLLOWUP";
  expect(JSON.stringify(readEvents(String(state.sessionFile)))).toContain(
    `Child result for [E2E:${marker}].`,
  );
}

it("runs the installed cmux tools after delayed child visibility through one multiline follow-up", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-cmux-package-"));
  let fixture: ReturnType<typeof startFixture> | undefined;
  try {
    const paths = prepareFixture(root);
    fixture = startFixture(root, paths);
    await fixture.ready;
    const state = await waitFor("child registration", () =>
      cmuxState(paths.project),
    );
    expect(state).toMatchObject({
      paneId: CHILD_SURFACE_ID,
      muxServer: paths.socketPath,
      muxSession: WORKSPACE_ID,
    });
    expect(
      existsSync(join(paths.packageInstall, "src/multiplexer-cmux.ts")),
    ).toBe(true);
    const eventsPath = join(String(state.artifactDir), "events.ndjson");
    const first = await waitFor("first completion", () => {
      const events = readEvents(eventsPath);
      return events.some((event) => event.type === "completion")
        ? events
        : undefined;
    });
    assertTurn(state, 1, first);
    const methods = readEvents(fixture.requestLog).map(({ method }) => method);
    expect(
      methods.filter(
        (method) => method === "surface.create" || method === "surface.split",
      ),
    ).toEqual(["surface.create"]);
    expect(
      methods.slice(
        methods.indexOf("surface.create") + 1,
        methods.indexOf("terminal.paste"),
      ),
    ).toEqual([
      "surface.list", // Initially absent.
      "surface.list", // Exact terminal becomes visible.
      "surface.list", // Revalidate before input.
    ]);
    expect(
      methods.filter((method) => method === "terminal.paste"),
    ).toHaveLength(1);
    expect(
      methods.filter((method) => method === "surface.send_key"),
    ).toHaveLength(1);
    expect(readFileSync(paths.piArgsLog, "utf8")).toContain("--session");
    expect(
      readFileSync(
        join(String(state.artifactDir), "cmux-package-child-launch.sh"),
        "utf8",
      ),
    ).toContain(`export PATH=${quote(paths.environment.PATH)}`);

    // Do not send a follow-up during the first turn. Wait for the parent
    // poller to consume its completion through the asynchronous mux probe.
    const firstEnd = statSync(eventsPath).size;
    await waitFor("parent poll of the first completion", () => {
      const cursor = cmuxState(paths.project)?.eventByteCursor;
      return typeof cursor === "number" && cursor >= firstEnd
        ? true
        : undefined;
    });
    await sendToParent(paths.socketPath, "surface.send_text", {
      text: "[E2E:CMUX_INTERACTIVE_FOLLOWUP_PARENT]",
    });
    await sendToParent(paths.socketPath, "surface.send_key", { key: "enter" });
    const second = await waitFor("follow-up completion", () => {
      const events = readEvents(eventsPath);
      return events.filter((event) => event.type === "completion").length >= 2
        ? events
        : undefined;
    });
    assertTurn(state, 2, second);
    expect(
      second.filter((event) => event.type === "turn_started"),
    ).toHaveLength(2);
    expect(
      new Set(
        second
          .filter((event) => event.type === "completion")
          .map((event) => event.turnId),
      ).size,
    ).toBe(2);
    const childRequests = readEvents(fixture.requestLog).filter(
      (request) =>
        (request.params as { surface_id?: string }).surface_id ===
        CHILD_SURFACE_ID,
    );
    const paste = childRequests.filter(
      (request) => request.method === "terminal.paste",
    );
    expect(paste).toHaveLength(2);
    expect(paste[1]?.params).toMatchObject({
      submit_key: "none",
      text: expect.stringContaining(
        "two lines:\n[E2E:CHILD_CMUX_PACKAGE_FOLLOWUP]",
      ),
    });
    expect(
      readEvents(paths.networkLog).filter((record) => record.kind !== "armed"),
    ).toEqual([]);
  } catch (error) {
    const logs = [
      "socket-requests.ndjson",
      "provider.ndjson",
      "network.ndjson",
      `${PARENT_SURFACE_ID}.log`,
      `${CHILD_SURFACE_ID}.log`,
    ]
      .filter((name) => existsSync(join(root, name)))
      .map(
        (name) =>
          `${name}:\n${readFileSync(join(root, name), "utf8").slice(-4000)}`,
      )
      .join("\n");
    throw new Error(`${String(error)}\n${logs}`, { cause: error });
  } finally {
    // The server closes only after reaping both fixture-owned PTYs. Removing
    // scratch directories while a Pi/wrapper can still write causes ENOTEMPTY.
    await fixture?.stop();
    rmSync(root, { recursive: true, force: true });
  }
}, 65_000);
