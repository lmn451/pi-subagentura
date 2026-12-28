import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanupOldArtifacts, loadInteractiveStates } from "../src/artifact";
import { clearSessionScopes } from "../src/session-scope";
import { importFresh } from "./test-utils";
import { createTestSessionScope } from "./session-scope-fixture";

const session = "session:01234567-89ab-cdef-0123-456789abcdef";
const parent = "block:01234567-89ab-cdef-0123-456789abcdef";
const child = "block:11234567-89ab-cdef-0123-456789abcdef";
let cwd: string;
let trace: string;
let selector: string;
let server: string;

const fixture = `
const { appendFileSync, existsSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const commandIndex = args.indexOf('--server') + 2;
const operation = args[0] === 'help' ? 'help:' + args.slice(1).join(' ') : args.slice(commandIndex, commandIndex + (args[commandIndex] === 'block' ? 2 : 1)).join(' ');
const log = (phase, extra) => appendFileSync(process.env.REX_TEST_TRACE, JSON.stringify({operation, phase, args, ...extra}) + '\\n');
const output = (value) => console.log(JSON.stringify(value));
const allocated = process.env.REX_TEST_TRACE + '.allocated';
const block = ${JSON.stringify(child)};
(async () => {
  if (!operation.startsWith('help:') && (args[0] !== '--autostart=false' || commandIndex < 3)) process.exit(2);
  log('start');
  let input = '';
  if (operation === 'send') for await (const chunk of process.stdin) input += chunk;
  if (operation === process.env.REX_TEST_HANG) {
    process.on('SIGTERM', () => {});
    await new Promise((resolve) => setTimeout(resolve, 8_000));
  }
  if ((process.env.REX_TEST_DELAY ?? '').split(',').includes(operation))
    await new Promise((resolve) => setTimeout(resolve, 200));
  log('end', input && { input });
  if (operation === process.env.REX_TEST_FAIL) process.exit(3);
  if (operation.startsWith('help:')) console.log('--json --cwd --label --keep-open --focus --split --block --session --trim enter');
  if (operation === 'whoami') output({ session_id: ${JSON.stringify(session)}, block_id: ${JSON.stringify(parent)}, endpoint: process.env.REX_TEST_SERVER });
  if (operation === 'block ls') {
    const inventory = process.env.REX_TEST_INVENTORY;
    const blocks = inventory === 'missing-parent' ? [] : [{ block_id: ${JSON.stringify(parent)} }];
    if (inventory === 'alias' && !existsSync(allocated))
      blocks.push({ block_id: 'block:' + block.slice(6).toUpperCase() });
    else if (inventory === 'pre-existing' || (inventory !== 'missing-child' && existsSync(allocated)))
      blocks.push({ block_id: block });
    output({ blocks });
  }
  if (operation === 'block call') output({ child: { pid: Number(process.env.REX_TEST_PID) } });
  if (operation === 'run') {
    writeFileSync(allocated, '');
    if (process.env.REX_TEST_LOSE_RECEIPT === '1') process.exit(5);
    output({ block_id: process.env.REX_TEST_CHILD_BLOCK });
  }
})().catch(() => process.exit(4));
`;

beforeEach(() => {
  // The fake ps below returns a Linux full-table snapshot.
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  clearSessionScopes();
  cwd = mkdtempSync(join(tmpdir(), "rex-heartbeat-"));
  trace = join(cwd, "trace.ndjson");
  selector = join(cwd, "rex.sock");
  server = `unix://${join(cwd, "canonical.sock")}`;
  writeFileSync(trace, "");
  writeFileSync(join(cwd, "rex.cjs"), fixture);
  writeFileSync(
    join(cwd, "rex"),
    `#!/bin/sh\nexec "${process.execPath}" "${cwd}/rex.cjs" "$@"\n`,
    { mode: 0o700 },
  );
  for (const name of ["tmux", "wezterm"])
    writeFileSync(join(cwd, name), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  writeFileSync(
    join(cwd, "ps"),
    `#!/bin/sh\nprintf '%s\\n' '${process.pid} 1 ttys1 node' '1 0 ? init'\n`,
    { mode: 0o700 },
  );
  for (const key of [
    "TMUX",
    "TMUX_PANE",
    "PI_SUBAGENTURA_TMUX_SOCKET",
    "ZELLIJ",
    "ZELLIJ_SESSION_NAME",
    "ZELLIJ_PANE_ID",
    "HERDR_ENV",
    "HERDR_PANE_ID",
    "HERDR_SOCKET_PATH",
    "HC_SOCKET",
    "HC_TERMINAL_ID",
    "HC_TERMINAL_SOCKET",
    "WEZTERM_PANE",
    "WEZTERM_UNIX_SOCKET",
    "CMUX_SOCKET_PATH",
    "CMUX_WORKSPACE_ID",
    "CMUX_SURFACE_ID",
  ])
    vi.stubEnv(key, undefined);
  vi.stubEnv("PATH", `${cwd}:/usr/bin:/bin`);
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", cwd);
  vi.stubEnv("REX_TEST_TRACE", trace);
  vi.stubEnv("REX_TEST_PID", String(process.pid));
  vi.stubEnv("REX_TEST_SERVER", server);
  vi.stubEnv("REX_TEST_FAIL", undefined);
  vi.stubEnv("REX_TEST_HANG", undefined);
  vi.stubEnv("REX_TEST_CHILD_BLOCK", child);
  vi.stubEnv("REX_TEST_INVENTORY", undefined);
  vi.stubEnv("REX_TEST_LOSE_RECEIPT", undefined);
  vi.stubEnv("REX_TEST_DELAY", "");
  vi.stubEnv("TERM_PROGRAM", "rex");
  vi.stubEnv("REX_SERVER", selector);
  vi.stubEnv("REX_SESSION", session);
  vi.stubEnv("REX_BLOCK", parent);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true });
  clearSessionScopes();
});

type Request = {
  operation: string;
  phase: "start" | "end";
  args: string[];
  input?: string;
};
function requests(): Request[] {
  return readFileSync(trace, "utf8")
    .split("\n")
    .slice(0, -1)
    .map((line) => JSON.parse(line));
}

async function launch(
  mux: "auto" | "rex",
  during?: (operation: string, controller: AbortController) => void,
) {
  const tools: Parameters<ExtensionAPI["registerTool"]>[0][] = [];
  const pi = {
    getFlag: () => false,
    registerTool: (tool: (typeof tools)[number]) => tools.push(tool),
  } as unknown as ExtensionAPI;
  const scope = createTestSessionScope({ pi });
  // Each launch needs a fresh Rex CLI contract cache; production keeps its cache.
  const { registerInteractiveSubagentTools } = await importFresh<
    typeof import("../src/tools/interactive")
  >("../src/tools/interactive");
  registerInteractiveSubagentTools(pi, scope);
  const tool = tools.find(({ name }) => name === "subagent_interactive")!;
  const controller = new AbortController();
  const observed = new Set<string>();
  // A tick only counts when a real subprocess has started and not replied.
  const timer = setInterval(() => {
    const request = requests().at(-1);
    if (request?.phase === "start" && !observed.has(request.operation)) {
      observed.add(request.operation);
      during?.(request.operation, controller);
    }
  }, 5);
  try {
    const result = await tool.execute(
      "rex-launch",
      { name: "Rex heartbeat", task: "Rex test", mux },
      controller.signal,
      undefined,
      {
        cwd,
        ui: { setStatus: vi.fn() },
        sessionManager: { getSessionId: () => "rex-fixture-parent" },
      } as unknown as Parameters<typeof tool.execute>[4],
    );
    return { result, observed, scope };
  } finally {
    clearInterval(timer);
  }
}

function mutations(): Request[] {
  return requests().filter(({ operation }) =>
    ["run", "send", "send-key", "block close"].includes(operation),
  );
}

function assertPendingLaunchPayload(retained: boolean): void {
  const fences = readdirSync(cwd, {
    recursive: true,
    encoding: "utf8",
  }).filter((path) => path.endsWith("/.pending-launch"));
  expect(fences).toHaveLength(1);
  const fence = join(cwd, fences[0]!);
  const artifactDir = dirname(fence);
  const prompt = join(artifactDir, "rex-heartbeat-prompt.md");
  expect(existsSync(prompt)).toBe(true);
  const payload = join(artifactDir, "output.md");
  writeFileSync(payload, "Rex fixture payload");
  const root = dirname(artifactDir);
  const control = join(root, "unfenced-ttl-control");
  mkdirSync(control);
  writeFileSync(join(control, "output.md"), "Unfenced fixture payload");

  const cleanup = cleanupOldArtifacts(root, 1_000, {
    now: Date.now() + 120_000,
  });
  expect(cleanup.errors).toEqual([]);
  expect(existsSync(control)).toBe(false);
  expect(existsSync(fence)).toBe(true);
  expect(existsSync(prompt)).toBe(retained);
  expect(existsSync(payload)).toBe(retained);
}

function assertSubmission(targetServer: string) {
  const mutation = mutations();
  expect(
    mutation.map(({ operation, phase }) => `${operation}:${phase}`),
  ).toEqual([
    "run:start",
    "run:end",
    "send:start",
    "send:end",
    "send-key:start",
    "send-key:end",
  ]);
  for (const request of mutation) {
    expect(request.args.slice(0, 3)).toEqual([
      "--autostart=false",
      "--server",
      targetServer,
    ]);
    expect(request.args).toContain(session);
    if (request.operation !== "run") expect(request.args).toContain(child);
  }
  expect(
    requests()
      .filter(
        ({ operation, phase }) =>
          phase === "start" && operation !== "block call",
      )
      .slice(-5)
      .map(({ operation, args }) => [
        operation,
        args[2],
        args.includes(session),
      ]),
  ).toEqual([
    ["block ls", targetServer, true],
    ["run", targetServer, true],
    ["block ls", targetServer, true],
    ["send", targetServer, true],
    ["send-key", targetServer, true],
  ]);
  expect(
    mutation.find(
      ({ operation, phase }) => operation === "send" && phase === "end",
    )?.input,
  ).toMatch(/^exec bash '.*rex-heartbeat-launch\.sh'$/);
}

it("keeps the parent timer running through explicit Rex verification, create, send and Enter ack", async () => {
  const phases = ["help:run", "whoami", "block ls", "run", "send", "send-key"];
  vi.stubEnv("REX_TEST_DELAY", phases.join(","));
  const { result, observed, scope } = await launch("rex");
  expect(result.isError, JSON.stringify(result.details)).not.toBe(true);
  expect(scope.interactiveStates.size).toBe(1);
  assertSubmission(server);
  expect(phases.filter((phase) => !observed.has(phase))).toEqual([]);
});

async function withRexSocket<T>(run: () => Promise<T>): Promise<T> {
  const socket = createServer();
  await new Promise<void>((resolve, reject) =>
    socket.once("error", reject).listen(selector, resolve),
  );
  try {
    return await run();
  } finally {
    await new Promise<void>((resolve) => socket.close(() => resolve()));
  }
}

it("does not allocate after cancellation during the fresh Rex inventory", async () => {
  vi.stubEnv("REX_TEST_DELAY", "block ls");
  const { result, observed, scope } = await withRexSocket(() =>
    launch("auto", (operation, controller) => {
      if (operation === "block ls") controller.abort();
    }),
  );
  expect(observed.has("block ls")).toBe(true);
  expect(mutations()).toEqual([]);
  expect(scope.interactiveStates.size).toBe(0);
  expect(result).toMatchObject({
    isError: true,
    details: { error: "Interactive launch cancelled" },
  });
  expect(existsSync(trace + ".allocated")).toBe(false);
  assertPendingLaunchPayload(false);
});

it.each([
  ["inventory command fails", "block ls", undefined, "Command failed"],
  [
    "verified parent disappears",
    undefined,
    "missing-parent",
    "could not be verified before create",
  ],
] as const)(
  "reclaims expired Rex payload without dispatch when %s",
  async (_reason, fail, inventory, message) => {
    vi.stubEnv("REX_TEST_FAIL", fail);
    vi.stubEnv("REX_TEST_INVENTORY", inventory);
    const { result, scope } = await withRexSocket(() => launch("auto"));
    expect(result).toMatchObject({
      isError: true,
      details: { error: expect.stringContaining(message) },
    });
    expect(requests().some(({ operation }) => operation === "block ls")).toBe(
      true,
    );
    expect(mutations()).toEqual([]);
    expect(existsSync(trace + ".allocated")).toBe(false);
    expect(scope.interactiveStates.size).toBe(0);
    expect(Object.values(loadInteractiveStates(cwd)?.states ?? {})).toEqual([]);
    assertPendingLaunchPayload(false);
  },
);

it.each(["clean", "polluted"] as const)(
  "keeps verified auto Rex responsive with %s markers",
  async (markers) => {
    if (markers === "polluted") {
      vi.stubEnv("TMUX", `${cwd}/stale-tmux.sock,1,0`);
      vi.stubEnv("TMUX_PANE", "%404");
      vi.stubEnv("WEZTERM_PANE", "404");
      vi.stubEnv("WEZTERM_UNIX_SOCKET", join(cwd, "stale-wezterm.sock"));
    }
    const phases = ["block call", "block ls", "run", "send", "send-key"];
    vi.stubEnv("REX_TEST_DELAY", phases.join(","));
    const { result, observed } = await withRexSocket(() => launch("auto"));
    expect(result.isError, JSON.stringify(result.details)).not.toBe(true);
    assertSubmission(selector);
    expect(phases.filter((phase) => !observed.has(phase))).toEqual([]);
  },
);

it.each([
  ["whoami", []],
  ["run", ["run", "block close"]],
  ["send", ["run", "send", "block close"]],
  ["send-key", ["run", "send", "send-key", "block close"]],
] as const)(
  "cancels safely during Rex %s and never retries a mutation",
  async (operation, expected) => {
    vi.stubEnv("REX_TEST_DELAY", `${operation},block close`);
    let artifactDir: string | undefined;
    const { result, observed, scope } = await launch(
      "rex",
      (active, controller) => {
        if (active !== operation) return;
        artifactDir = Object.values(loadInteractiveStates(cwd)?.states ?? {})[0]
          ?.artifactDir;
        vi.stubEnv("REX_SERVER", join(cwd, "stale.sock"));
        controller.abort();
      },
    );
    expect(result).toMatchObject({
      isError: true,
      details: { error: "Interactive launch cancelled" },
    });
    expect(scope.interactiveStates.size).toBe(0);
    expect(Object.values(loadInteractiveStates(cwd)?.states ?? {})).toEqual([]);
    expect(
      mutations()
        .filter(({ phase }) => phase === "start")
        .map(({ operation }) => operation),
    ).toEqual(expected);
    if (operation !== "whoami") {
      expect(observed.has("block close")).toBe(true);
      expect(mutations().at(-1)?.args).toEqual([
        "--autostart=false",
        "--server",
        server,
        "block",
        "close",
        child,
        "--session",
        session,
      ]);
    }
    if (operation === "send" || operation === "send-key") {
      expect(artifactDir).toBeDefined();
      expect(
        readdirSync(artifactDir!).filter((name) =>
          name.startsWith(".child-artifact-bootstrap-"),
        ),
      ).toEqual([]);
    }
  },
);

it.each([
  [
    "invalid-block",
    "Rex create was dispatched but its response was not confirmed",
  ],
  [parent, "Rex create was dispatched but its response was not confirmed"],
])(
  "does not retry or guess a cleanup target after an unusable Rex create reply",
  async (blockId, message) => {
    vi.stubEnv("REX_TEST_CHILD_BLOCK", blockId);
    const { result, scope } = await launch("rex");
    expect(result).toMatchObject({
      isError: true,
      details: { error: expect.stringContaining(message) },
    });
    expect(scope.interactiveStates.size).toBe(0);
    expect(mutations().map(({ operation }) => operation)).toEqual([
      "run",
      "run",
    ]);
    expect(existsSync(trace + ".allocated")).toBe(true);
    assertPendingLaunchPayload(true);
  },
);

it("keeps expired Rex payload when a dispatched create loses its receipt", async () => {
  vi.stubEnv("REX_TEST_LOSE_RECEIPT", "1");
  const { result, scope } = await launch("rex");
  expect(result).toMatchObject({
    isError: true,
    details: {
      error: expect.stringContaining(
        "Rex create was dispatched but its response was not confirmed",
      ),
    },
  });
  expect(mutations().map(({ operation }) => operation)).toEqual(["run", "run"]);
  expect(existsSync(trace + ".allocated")).toBe(true);
  expect(scope.interactiveStates.size).toBe(0);
  assertPendingLaunchPayload(true);
});

it.each([
  [
    "pre-existing",
    undefined,
    "Rex create was dispatched but its response was not confirmed",
  ],
  [
    "pre-existing",
    "send",
    "Rex create was dispatched but its response was not confirmed",
  ],
  [
    "alias",
    undefined,
    "Rex create was dispatched but its response was not confirmed",
  ],
  ["missing-child", undefined, "could not be verified"],
])(
  "does not send or close a Rex block with %s inventory (command rejection: %s)",
  async (inventory, fail, message) => {
    vi.stubEnv("REX_TEST_INVENTORY", inventory);
    vi.stubEnv("REX_TEST_FAIL", fail);
    const { result, scope } = await launch("rex");
    expect(mutations().map(({ operation }) => operation)).toEqual([
      "run",
      "run",
    ]);
    expect(result).toMatchObject({
      isError: true,
      details: { error: expect.stringContaining(message) },
    });
    expect(scope.interactiveStates.size).toBe(0);
    assertPendingLaunchPayload(true);
    const paths = readdirSync(cwd, {
      recursive: true,
      encoding: "utf8",
    }).filter((path) => path.endsWith("/allocation-uncertain.json"));
    expect(paths).toHaveLength(1);
    const path = join(cwd, paths[0]!);
    const evidence = JSON.parse(readFileSync(path, "utf8"));
    expect(evidence).toMatchObject({
      schemaVersion: 1,
      attemptId: basename(dirname(path)),
      backend: "rex",
      kind: "allocation-uncertain",
      authority: "none",
    });
    if (inventory === "missing-child") {
      expect(evidence.candidate).toMatchObject({
        paneId: child,
        session,
        server,
      });
    } else {
      expect(evidence.candidate).toBeUndefined();
    }
  },
);

it("does not press Enter if Rex rejects the literal input", async () => {
  vi.stubEnv("REX_TEST_FAIL", "send");
  const { result, scope } = await launch("rex");
  expect(result.isError).toBe(true);
  expect(scope.interactiveStates.size).toBe(0);
  expect(
    mutations()
      .filter(({ phase }) => phase === "start")
      .map(({ operation }) => operation),
  ).toEqual(["run", "send", "block close"]);
  assertPendingLaunchPayload(false);
});

it("times out a hung Enter acknowledgement without blocking or resubmitting", async () => {
  vi.stubEnv("REX_TEST_HANG", "send-key");
  const { result, observed, scope } = await launch("rex");
  expect(result.isError).toBe(true);
  expect(scope.interactiveStates.size).toBe(0);
  expect(observed.has("send-key")).toBe(true);
  expect(
    mutations().map(({ operation, phase }) => `${operation}:${phase}`),
  ).toEqual([
    "run:start",
    "run:end",
    "send:start",
    "send:end",
    "send-key:start",
    "block close:start",
    "block close:end",
  ]);
});
