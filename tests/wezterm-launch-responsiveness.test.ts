import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadInteractiveStates } from "../src/artifact";
import { rehydrateInteractiveSubagents } from "../src/rehydrate";
import { clearSessionScopes } from "../src/session-scope";
import { registerInteractiveSubagentTools } from "../src/tools/interactive";
import { createTestSessionScope } from "./session-scope-fixture";

const launchEnv = [
  "TMUX",
  "TMUX_PANE",
  "ZELLIJ",
  "ZELLIJ_SESSION_NAME",
  "ZELLIJ_PANE_ID",
  "HERDR_ENV",
  "HERDR_PANE_ID",
  "HERDR_SOCKET_PATH",
  "HC_TERMINAL_ID",
  "HC_TERMINAL_SOCKET",
  "REX_SESSION",
  "REX_BLOCK",
  "TERM_PROGRAM",
  "WEZTERM_PANE",
  "WEZTERM_UNIX_SOCKET",
  "CMUX_SOCKET_PATH",
  "CMUX_WORKSPACE_ID",
  "CMUX_SURFACE_ID",
  "TEST_WEZTERM_DELAY_MS",
  "TEST_WEZTERM_HOLD_OP",
  "TEST_WEZTERM_FAIL",
  "TEST_WEZTERM_PANE_REPLY",
  "TEST_WEZTERM_TTY",
] as const;
const parentSessionId = "wezterm-test-parent";
let cwd: string;
let server: string;
let trace: string;

beforeEach(() => {
  clearSessionScopes();
  cwd = mkdtempSync(join(tmpdir(), "wezterm-heartbeat-"));
  server = join(cwd, "wezterm.sock");
  trace = join(cwd, "trace.ndjson");
  writeFileSync(trace, "");
  for (const key of launchEnv) vi.stubEnv(key, undefined);
  vi.stubEnv("WEZTERM_PANE", "7");
  vi.stubEnv("WEZTERM_UNIX_SOCKET", server);
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", cwd);
  vi.stubEnv(
    "PATH",
    [cwd, dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
  );
  writeFileSync(
    join(cwd, "ps"),
    `#!/bin/sh\nprintf '%s\\n' '${process.pid} 1 ttys42 node' '1 0 ? init'\n`,
    { mode: 0o700 },
  );
  writeFileSync(
    join(cwd, "wezterm"),
    `#!/usr/bin/env node
const { appendFileSync, existsSync } = require("node:fs");
const [sub, flag, op, ...args] = process.argv.slice(2);
if (sub !== 'cli' || flag !== '--no-auto-start' || process.env.WEZTERM_UNIX_SOCKET !== ${JSON.stringify(server)}) process.exit(4);
const started = Date.now();
const record = (stage, input = '') => appendFileSync(${JSON.stringify(trace)}, JSON.stringify({op, args, stage, input, at: Date.now()}) + '\\n');
record('started');
let input = '';
process.stdin.setEncoding('utf8').on('data', text => { input += text; });
function finish() {
  if (process.env.TEST_WEZTERM_HOLD_OP === (input === '\\r' ? 'enter' : op) && !existsSync(${JSON.stringify(join(cwd, "release"))})) {
    setTimeout(finish, 10);
    return;
  }
  record('finished', input);
  if (process.env.TEST_WEZTERM_FAIL === (input === '\\r' ? 'enter' : op)) {
    process.stderr.write('fixture declined ' + op);
    process.exitCode = 6;
  } else if (op === 'list') {
    process.stdout.write(JSON.stringify([{pane_id: 7, tty_name: process.env.TEST_WEZTERM_TTY ?? '/dev/ttys42'}, {pane_id: 8, tab_id: 9}]));
  } else if (op === 'spawn' || op === 'split-pane') {
    process.stdout.write((process.env.TEST_WEZTERM_PANE_REPLY ?? '8') + '\\n');
  } else if (!['set-tab-title', 'send-text', 'kill-pane'].includes(op)) {
    process.exitCode = 5;
  }
}
process.stdin.on('end', () => setTimeout(finish, Math.max(0, Number(process.env.TEST_WEZTERM_DELAY_MS ?? '0') - (Date.now() - started))));
`,
    { mode: 0o700 },
  );
});

afterEach(() => {
  clearSessionScopes();
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true });
});

function startLaunch(mux: "auto" | "wezterm", background: boolean) {
  const controller = new AbortController();
  const tools: Parameters<ExtensionAPI["registerTool"]>[0][] = [];
  const pi = {
    getFlag: () => false,
    registerTool: (tool: (typeof tools)[number]) => tools.push(tool),
  } as unknown as ExtensionAPI;
  const scope = createTestSessionScope({ pi });
  registerInteractiveSubagentTools(pi, scope);
  const tool = tools.find((entry) => entry.name === "subagent_interactive")!;
  const result = tool.execute(
    "wezterm-test",
    { task: "Check WezTerm launch", mux, background },
    controller.signal,
    undefined,
    {
      cwd,
      ui: { setStatus: vi.fn() },
      sessionManager: { getSessionId: () => parentSessionId },
    } as unknown as Parameters<typeof tool.execute>[4],
  );
  return { result, scope, controller };
}

type Entry = {
  op: string;
  args: string[];
  stage: string;
  input: string;
  at: number;
};

function readTrace(): Entry[] {
  return readFileSync(trace, "utf8")
    .split("\n")
    .slice(0, -1)
    .map((line) => JSON.parse(line) as Entry);
}

function operations() {
  return readTrace()
    .filter((event) => event.stage === "started")
    .map((event) => event.op);
}

function waitForCommand(op: string) {
  return vi.waitFor(() => expect(operations()).toContain(op), {
    interval: 5,
    timeout: 6_000,
  });
}

function releaseCommand() {
  writeFileSync(join(cwd, "release"), "");
}

it.each([
  {
    mux: "auto",
    background: true,
    polluted: false,
    expected: [
      "list",
      "spawn",
      "list",
      "set-tab-title",
      "send-text",
      "send-text",
    ],
  },
  {
    mux: "wezterm",
    background: false,
    polluted: true,
    expected: ["split-pane", "send-text", "send-text"],
  },
] as const)(
  "keeps parent timers running through $mux WezTerm launch (background=$background)",
  async ({ mux, background, polluted, expected }) => {
    if (polluted) {
      vi.stubEnv("TMUX", `${join(cwd, "not-tmux.sock")},123,0`);
      vi.stubEnv("TMUX_PANE", "%123");
      vi.stubEnv("HC_TERMINAL_ID", "t999");
      vi.stubEnv("HC_TERMINAL_SOCKET", join(cwd, "not-hc.sock"));
    }
    vi.stubEnv("TEST_WEZTERM_DELAY_MS", "220");
    const ticks: number[] = [];
    const clock = setInterval(() => ticks.push(Date.now()), 5);
    try {
      await expect(startLaunch(mux, background).result).resolves.toMatchObject({
        details: {
          status: "started",
          mux: "wezterm",
          paneId: "8",
          muxServer: server,
        },
      });
    } finally {
      clearInterval(clock);
    }
    const events = readTrace();
    const starts = events.filter((e) => e.stage === "started");
    const ends = events.filter((e) => e.stage === "finished");
    expect(starts.map((e) => e.op)).toEqual(expected);
    expect(ends.map((e) => e.op)).toEqual(expected);
    expect(ends.at(-2)).toMatchObject({
      args: ["--pane-id", "8", "--no-paste"],
      input: expect.stringMatching(/^exec bash /),
    });
    expect(ends.at(-1)).toMatchObject({
      args: ["--pane-id", "8", "--no-paste"],
      input: "\r",
    });
    expect(
      ends
        .filter(
          (event, i) =>
            !ticks.some((tick) => tick > starts[i]!.at && tick < event.at),
        )
        .map((event) => event.op),
    ).toEqual([]);
  },
);

it("fails closed if the live WezTerm TTY does not own the caller", async () => {
  vi.stubEnv("TEST_WEZTERM_TTY", "/dev/ttys99");
  const { result, scope } = startLaunch("auto", true);
  await expect(result).resolves.toMatchObject({
    isError: true,
    details: { error: expect.stringContaining("host ownership not verified") },
  });
  expect(operations()).toEqual(["list"]);
  expect(scope.interactiveStates.size).toBe(0);
});

it("does not send or close a pane when allocation does not return a child id", async () => {
  vi.stubEnv("TEST_WEZTERM_PANE_REPLY", "007");
  const { result, scope } = startLaunch("wezterm", false);
  await expect(result).resolves.toMatchObject({
    isError: true,
    details: {
      error: expect.stringContaining("WezTerm returned its parent pane"),
    },
  });
  expect(operations()).toEqual(["split-pane"]);
  expect(scope.interactiveStates.size).toBe(0);
});

it("does not retry a timed-out allocation or guess its pane id", async () => {
  vi.stubEnv("TEST_WEZTERM_HOLD_OP", "split-pane");
  const { result, scope } = startLaunch("wezterm", false);
  await expect(result).resolves.toMatchObject({
    isError: true,
    details: { error: expect.stringContaining("Command failed") },
  });
  expect(readTrace().map(({ stage, op }) => [stage, op])).toEqual([
    ["started", "split-pane"],
  ]);
  expect(loadInteractiveStates(cwd)).toBeNull();
  expect(scope.interactiveStates.size).toBe(0);
});

it("cleans up the exact late allocation without blocking parent timers", async () => {
  vi.stubEnv("TEST_WEZTERM_HOLD_OP", "split-pane");
  vi.stubEnv("TEST_WEZTERM_DELAY_MS", "220");
  const ticks: number[] = [];
  const clock = setInterval(() => ticks.push(Date.now()), 5);
  const { result, controller, scope } = startLaunch("wezterm", false);
  try {
    await waitForCommand("split-pane");
    expect(readTrace().at(-1)?.stage).toBe("started");
    vi.stubEnv("WEZTERM_UNIX_SOCKET", join(cwd, "not-the-owning-socket"));
    controller.abort();
    releaseCommand();
    await expect(result).resolves.toMatchObject({
      isError: true,
      details: { error: "Interactive launch cancelled" },
    });
  } finally {
    clearInterval(clock);
    releaseCommand();
    await result;
  }
  const close = readTrace().filter((event) => event.op === "kill-pane");
  expect(close.map(({ stage }) => stage)).toEqual(["started", "finished"]);
  expect(close[0]?.args).toEqual(["--pane-id", "8"]);
  expect(ticks.some((tick) => tick > close[0]!.at && tick < close[1]!.at)).toBe(
    true,
  );
  expect(operations()).toEqual(["split-pane", "kill-pane"]);
  expect(loadInteractiveStates(cwd)).toBeNull();
  expect(scope.interactiveStates.size).toBe(0);
});

it.each(["signal", "durable marker", "generation"] as const)(
  "does not send Enter after %s cancellation during launch text",
  async (cancel) => {
    vi.stubEnv("TEST_WEZTERM_HOLD_OP", "send-text");
    const { result, controller, scope } = startLaunch("wezterm", false);
    let artifactDir: string | undefined;
    try {
      await waitForCommand("send-text");
      expect(readTrace().at(-1)?.stage).toBe("started");
      const persisted = Object.values(loadInteractiveStates(cwd)?.states ?? {});
      expect(persisted).toHaveLength(1);
      artifactDir = persisted[0]!.artifactDir;
      expect(
        rehydrateInteractiveSubagents(cwd, parentSessionId, [], scope)
          .recovered,
      ).toBe(0);
      expect(scope.interactiveStates.size).toBe(0);
      if (cancel === "signal") controller.abort();
      else if (cancel === "generation") scope.generation++;
      else writeFileSync(join(artifactDir, ".cancelled"), "");
      releaseCommand();
      await expect(result).resolves.toMatchObject({
        isError: true,
        details: {
          error: expect.stringContaining("Interactive launch cancelled"),
        },
      });
    } finally {
      releaseCommand();
      await result;
    }
    expect(operations()).toEqual(["split-pane", "send-text", "kill-pane"]);
    expect(Object.keys(loadInteractiveStates(cwd)?.states ?? {})).toEqual([]);
    expect(scope.interactiveStates.size).toBe(0);
    expect(existsSync(artifactDir!)).toBe(true);
    expect(
      readdirSync(artifactDir!).some((file) =>
        file.startsWith(".child-artifact-bootstrap-"),
      ),
    ).toBe(false);
  },
);

it("closes the known pane once if cancelled while Enter is being acknowledged", async () => {
  vi.stubEnv("TEST_WEZTERM_HOLD_OP", "enter");
  const { result, controller, scope } = startLaunch("wezterm", false);
  try {
    await vi.waitFor(
      () =>
        expect(operations().filter((op) => op === "send-text")).toHaveLength(2),
      { interval: 5, timeout: 6_000 },
    );
    expect(readTrace().at(-1)?.stage).toBe("started");
    controller.abort();
    releaseCommand();
    await expect(result).resolves.toMatchObject({
      isError: true,
      details: { error: "Interactive launch cancelled" },
    });
  } finally {
    releaseCommand();
    await result;
  }
  expect(operations()).toEqual([
    "split-pane",
    "send-text",
    "send-text",
    "kill-pane",
  ]);
  expect(scope.interactiveStates.size).toBe(0);
  expect(Object.keys(loadInteractiveStates(cwd)?.states ?? {})).toEqual([]);
});

it.each([
  { failed: "send-text", commands: ["split-pane", "send-text", "kill-pane"] },
  {
    failed: "enter",
    commands: ["split-pane", "send-text", "send-text", "kill-pane"],
  },
])("does not retry unacknowledged $failed", async ({ failed, commands }) => {
  vi.stubEnv("TEST_WEZTERM_FAIL", failed);
  const { result, scope } = startLaunch("wezterm", false);
  await expect(result).resolves.toMatchObject({
    isError: true,
    details: { error: expect.stringContaining("fixture declined send-text") },
  });
  expect(operations()).toEqual(commands);
  expect(scope.interactiveStates.size).toBe(0);
  expect(Object.keys(loadInteractiveStates(cwd)?.states ?? {})).toEqual([]);
});

it("submits once even when best-effort background naming fails", async () => {
  vi.stubEnv("TEST_WEZTERM_FAIL", "set-tab-title");
  await expect(startLaunch("wezterm", true).result).resolves.toMatchObject({
    details: { status: "started" },
  });
  expect(operations()).toEqual([
    "spawn",
    "list",
    "set-tab-title",
    "send-text",
    "send-text",
  ]);
});
