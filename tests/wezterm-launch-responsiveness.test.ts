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
import type { StartSubagentJobResult } from "../src/helpers";
import { resolveLineageStorePathsSync } from "../src/interactive-lineage";
import { registerInteractiveSupervisor } from "../src/interactive-supervisor-registration";
import type { InteractiveSupervisorComponent } from "../src/interactive-supervisor-ui";
import { rehydrateInteractiveSubagents } from "../src/rehydrate";
import { clearSessionScopes } from "../src/session-scope";
import { createRootSpawnTreeContext } from "../src/spawn-tree-context";
import { registerInteractiveSubagentTools } from "../src/tools/interactive";
import { registerWorkflowTool } from "../src/workflow-tool";
import { createTestSessionScope } from "./session-scope-fixture";

const { prepareInProcess, startInProcess } = vi.hoisted(() => ({
  prepareInProcess: vi.fn(),
  startInProcess: vi.fn(() => true),
}));
vi.mock("../src/helpers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/helpers")>()),
  startSubagentJob: prepareInProcess,
}));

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
  "TEST_WEZTERM_RELEASE_ON_CLOSE",
  "TEST_WEZTERM_CLOSE_ACK",
  "TEST_WEZTERM_PANE_REPLY",
  "TEST_WEZTERM_TTY",
] as const;
const parentSessionId = "wezterm-test-parent";
let cwd: string;
let server: string;
let trace: string;

beforeEach(() => {
  // The fake ps below returns a Linux full-table snapshot.
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  clearSessionScopes();
  prepareInProcess.mockReset();
  startInProcess.mockClear();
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
const { appendFileSync, existsSync, unlinkSync, writeFileSync } = require("node:fs");
const releasePath = ${JSON.stringify(join(cwd, "release"))};
const closedPath = ${JSON.stringify(join(cwd, "pane-closed"))};
const replacementPath = ${JSON.stringify(join(cwd, "pane-replaced"))};
const [sub, flag, op, ...args] = process.argv.slice(2);
if (sub !== 'cli' || flag !== '--no-auto-start' || process.env.WEZTERM_UNIX_SOCKET !== ${JSON.stringify(server)}) process.exit(4);
const started = Date.now();
const record = (stage, input = '') => appendFileSync(${JSON.stringify(trace)}, JSON.stringify({op, args, stage, input, at: Date.now()}) + '\\n');
record('started');
let input = '';
process.stdin.setEncoding('utf8').on('data', text => { input += text; });
function finish() {
  if (process.env.TEST_WEZTERM_HOLD_OP === (input === '\\r' ? 'enter' : op) && !existsSync(releasePath)) {
    setTimeout(finish, 10);
    return;
  }
  if (input === '\\r' && process.env.TEST_WEZTERM_FAIL === 'lost-rpc-reply') {
    writeFileSync(${JSON.stringify(join(cwd, "enter-applied"))}, 'remote task started');
    record('finished', input);
    process.stderr.write('Error while decoding response pdu: unexpected end of file; terminating');
    process.exitCode = 1;
    return;
  }
  if (process.env.TEST_WEZTERM_FAIL === 'missing-before-enter' && op === 'send-text' && input !== '\\r') {
    unlinkSync(process.argv[1]);
    record('finished', input);
    return;
  }
  const failure = process.env.TEST_WEZTERM_FAIL;
  const closeAck = op === 'kill-pane' && process.env.TEST_WEZTERM_CLOSE_ACK;
  if (closeAck === 'lost-replaced') {
    writeFileSync(closedPath, '');
    writeFileSync(replacementPath, '');
  }
  const closedEnter = failure === 'closed-enter' && input === '\\r' && existsSync(closedPath);
  const declined = failure === (input === '\\r' ? 'enter' : op) || closedEnter || closeAck;
  record(declined ? 'failed' : 'finished', input);
  if (declined) {
    process.stderr.write('fixture ' + (closeAck === 'lost-replaced' ? 'lost close acknowledgement for ' : 'declined ') + op);
    process.exitCode = 6;
  } else if (op === 'list') {
    const rows = [{pane_id: 7, tty_name: process.env.TEST_WEZTERM_TTY ?? '/dev/ttys42'}];
    if (existsSync(replacementPath)) rows.push({pane_id: 8, tab_id: 10, tab_title: 'Replacement'});
    else if (!existsSync(closedPath)) rows.push({pane_id: 8, tab_id: 9});
    process.stdout.write(JSON.stringify(rows));
  } else if (op === 'spawn' || op === 'split-pane') {
    process.stdout.write((process.env.TEST_WEZTERM_PANE_REPLY ?? '8') + '\\n');
  } else if (op === 'kill-pane' && process.env.TEST_WEZTERM_RELEASE_ON_CLOSE === '1') {
    writeFileSync(closedPath, '');
    writeFileSync(releasePath, '');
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
  vi.restoreAllMocks();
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

function waitForEnter() {
  return vi.waitFor(
    () =>
      expect(operations().filter((op) => op === "send-text")).toHaveLength(2),
    { interval: 5, timeout: 6_000 },
  );
}

function releaseCommand() {
  writeFileSync(join(cwd, "release"), "");
}

function startProcessWorkflow() {
  const tools: Parameters<ExtensionAPI["registerTool"]>[0][] = [];
  const controller = new AbortController();
  let supervisor: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
  const pi = {
    registerTool: (tool: (typeof tools)[number]) => tools.push(tool),
    registerCommand: (name: string, command: typeof supervisor) => {
      if (name === "subagents") supervisor = command;
    },
  } as unknown as ExtensionAPI;
  const sessionManager = { getSessionId: () => parentSessionId };
  const scope = createTestSessionScope({
    pi,
    sessionManager,
    spawnTreeContext: createRootSpawnTreeContext(
      parentSessionId,
      join(cwd, "lineage"),
    ),
  });
  registerWorkflowTool(pi, scope);
  registerInteractiveSupervisor(pi, scope);
  const tool = tools.find((entry) => entry.name === "workflow")!;
  const result = tool.execute(
    "wezterm-workflow",
    {
      script:
        'export const meta = { name: "WezTerm pending launch", description: "test" }; return await agent("Run once", { label: "fixture child", isolation: "process" });',
      async: false,
    },
    controller.signal,
    vi.fn(),
    {
      cwd,
      sessionManager,
      modelRegistry: {},
    } as unknown as Parameters<typeof tool.execute>[4],
  );
  return { result, supervisor: supervisor!, scope, controller };
}

async function cancelProcessChild(
  supervisor: ReturnType<typeof startProcessWorkflow>["supervisor"],
  expected = "1 cancelled",
) {
  const notify = vi.fn();
  const ui = {
    setStatus: vi.fn(),
    confirm: vi.fn().mockResolvedValue(true),
    notify,
    custom: async (
      factory: (...args: unknown[]) => InteractiveSupervisorComponent,
    ) => {
      const component = factory(
        { requestRender: vi.fn() },
        undefined,
        undefined,
        vi.fn(),
      );
      const selected = () =>
        component.render(160).find((line) => line.includes("▶"));
      for (let i = 0; i < 3 && !selected()?.includes("fixture child"); i++) {
        component.handleInput("j");
      }
      expect(selected()).toContain("fixture child");
      component.handleInput("X");
      await vi.waitFor(
        () =>
          expect(notify).toHaveBeenCalledWith(
            expect.stringContaining("Subtree cancellation:"),
            expect.anything(),
          ),
        { interval: 5, timeout: 4_000 },
      );
      expect(notify).toHaveBeenCalledWith(
        expect.stringContaining(expected),
        expect.anything(),
      );
      return { kind: "close" };
    },
  };
  await supervisor.handler("", {
    ui,
    sessionManager: { getSessionId: () => parentSessionId },
  } as unknown as Parameters<typeof supervisor.handler>[1]);
}

function prepareFallbackFixture() {
  prepareInProcess.mockResolvedValue({
    jobId: "in-process-replay",
    jobPromise: Promise.resolve({
      isError: false,
      output: "in-process replay",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
        turns: 1,
      },
    }),
    session: {} as StartSubagentJobResult["session"],
    liveStatus: {} as StartSubagentJobResult["liveStatus"],
    start: startInProcess,
    disposeBeforeStart: vi.fn(),
  } satisfies StartSubagentJobResult);
}

it.each([
  {
    name: "cancelled, acknowledgement succeeds",
    cancel: true,
    error: undefined,
  },
  {
    name: "cancelled, close rejects acknowledgement",
    cancel: true,
    error: "closed-enter",
  },
  {
    name: "declined Enter acknowledgement, no cancellation",
    cancel: false,
    error: "enter",
  },
])(
  "does not replay the workflow child on supervisor cancellation: $name",
  async ({ cancel, error }) => {
    prepareFallbackFixture();
    vi.stubEnv("TEST_WEZTERM_HOLD_OP", "enter");
    vi.stubEnv("TEST_WEZTERM_FAIL", error);
    vi.stubEnv("TEST_WEZTERM_RELEASE_ON_CLOSE", "1");
    const { result, supervisor, scope, controller } = startProcessWorkflow();
    try {
      await waitForEnter();
      expect(readTrace().at(-1)).toMatchObject({
        op: "send-text",
        stage: "started",
      });
      expect(scope.interactiveStates.size).toBe(0);
      if (cancel) await cancelProcessChild(supervisor);
      else releaseCommand();
      const workflow = await result;
      expect.soft(prepareInProcess).not.toHaveBeenCalled();
      expect.soft(startInProcess).not.toHaveBeenCalled();
      if (cancel) {
        expect.soft(workflow.details).toMatchObject({
          status: "done",
          cancelledCount: 1,
        });
      } else {
        expect.soft(workflow.details).toMatchObject({ status: "error" });
        expect
          .soft(JSON.stringify(workflow))
          .toContain("WezTerm launch submission outcome unconfirmed");
      }
      const settled = readTrace().filter(({ stage }) => stage !== "started");
      expect.soft(settled.filter(({ op }) => op === "send-text")).toEqual([
        expect.objectContaining({
          input: expect.stringMatching(/^exec bash /),
          stage: "finished",
        }),
        expect.objectContaining({
          input: "\r",
          stage: error ? "failed" : "finished",
        }),
      ]);
      expect.soft(settled.filter(({ op }) => op === "kill-pane")).toEqual([
        expect.objectContaining({
          args: ["--pane-id", "8"],
          stage: "finished",
        }),
      ]);
      if (cancel) {
        expect
          .soft(settled.findIndex(({ op }) => op === "kill-pane"))
          .toBeLessThan(settled.findIndex(({ input }) => input === "\r"));
      }
      expect(scope.interactiveStates.size).toBe(0);
    } finally {
      controller.abort();
      releaseCommand();
      await result;
    }
  },
);

it("does not replay the workflow child when the final Enter acknowledgement times out", async () => {
  prepareFallbackFixture();
  vi.stubEnv("TEST_WEZTERM_HOLD_OP", "enter");
  const { result, scope, controller } = startProcessWorkflow();
  try {
    const workflow = await result;
    expect(prepareInProcess).not.toHaveBeenCalled();
    expect(startInProcess).not.toHaveBeenCalled();
    expect(JSON.stringify(workflow)).toContain(
      "WezTerm launch submission outcome unconfirmed",
    );
    expect(operations()).toContain("kill-pane");
    expect(scope.interactiveStates.size).toBe(0);
  } finally {
    controller.abort();
    releaseCommand();
    await result;
  }
}, 15_000);

it("does not fall back after delivered Enter followed by a lost RPC reply and exit 1", async () => {
  prepareFallbackFixture();
  vi.stubEnv("TEST_WEZTERM_HOLD_OP", "enter");
  vi.stubEnv("TEST_WEZTERM_FAIL", "lost-rpc-reply");
  const { result, scope, controller } = startProcessWorkflow();
  try {
    await waitForEnter();
    releaseCommand();
    const workflow = await result;
    expect(readFileSync(join(cwd, "enter-applied"), "utf8")).toBe(
      "remote task started",
    );
    expect(JSON.stringify(workflow)).toContain(
      "WezTerm launch submission outcome unconfirmed",
    );
    expect(prepareInProcess).not.toHaveBeenCalled();
    expect(startInProcess).not.toHaveBeenCalled();
    expect(operations().filter((op) => op === "send-text")).toHaveLength(2);
    expect(operations().filter((op) => op === "kill-pane")).toHaveLength(1);
    expect(workflow.details).toMatchObject({ status: "error" });
    expect(scope.interactiveStates.size).toBe(0);
  } finally {
    controller.abort();
    releaseCommand();
    await result;
  }
});

it("does not replay when the Enter spawn is missing and its pane close is unconfirmed", async () => {
  prepareFallbackFixture();
  vi.stubEnv("TEST_WEZTERM_FAIL", "missing-before-enter");
  const { result, scope, controller } = startProcessWorkflow();
  try {
    const workflow = await result;
    expect(JSON.stringify(workflow)).toContain(
      "pane close could not be confirmed",
    );
    expect(prepareInProcess).not.toHaveBeenCalled();
    expect(startInProcess).not.toHaveBeenCalled();
    expect(scope.interactiveStates.size).toBe(0);
  } finally {
    controller.abort();
    await result;
  }
});

it.each(["declined", "lost-replaced"])(
  "keeps an unconfirmed pending stop tracked without closing again: %s",
  async (closeAck) => {
    prepareFallbackFixture();
    vi.stubEnv("TEST_WEZTERM_HOLD_OP", "send-text");
    vi.stubEnv("TEST_WEZTERM_FAIL", "send-text");
    vi.stubEnv("TEST_WEZTERM_CLOSE_ACK", closeAck);
    const { result, supervisor, scope, controller } = startProcessWorkflow();
    try {
      await waitForCommand("send-text");
      const { nodesDir } = resolveLineageStorePathsSync(
        join(cwd, "lineage"),
        parentSessionId,
      );
      const manifests = readdirSync(nodesDir);
      expect(manifests).toHaveLength(1);
      const manifestPath = join(nodesDir, manifests[0]!);
      const manifest = readFileSync(manifestPath, "utf8");
      const { artifactDir } = JSON.parse(manifest) as { artifactDir: string };
      await cancelProcessChild(supervisor, "1 failed");
      expect(existsSync(join(cwd, "pane-replaced"))).toBe(
        closeAck === "lost-replaced",
      );
      expect(existsSync(join(artifactDir, ".cancelled"))).toBe(false);

      // Even a further explicit request cannot close an ambiguous selector.
      await cancelProcessChild(supervisor, "1 failed");
      releaseCommand();
      const workflow = await result;
      expect(JSON.stringify(workflow)).toContain("could not be confirmed");
      expect(prepareInProcess).not.toHaveBeenCalled();
      expect(startInProcess).not.toHaveBeenCalled();
      expect(operations().filter((op) => op === "kill-pane")).toEqual([
        "kill-pane",
      ]);
      expect(operations().filter((op) => op === "send-text")).toEqual([
        "send-text",
      ]);
      expect(scope.interactiveStates.size).toBe(0);
      expect(existsSync(join(artifactDir, ".cancelled"))).toBe(false);
      expect(readFileSync(manifestPath, "utf8")).toBe(manifest);
    } finally {
      controller.abort();
      releaseCommand();
      await result;
    }
  },
);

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

it.each([
  { stage: "spawn", cancel: true, commands: ["spawn", "kill-pane"] },
  { stage: "list", cancel: true, commands: ["spawn", "list", "kill-pane"] },
  {
    stage: "spawn",
    cancel: false,
    commands: ["spawn", "list", "set-tab-title", "send-text", "send-text"],
  },
  {
    stage: "list",
    cancel: false,
    commands: ["spawn", "list", "set-tab-title", "send-text", "send-text"],
  },
])(
  "guards background naming while $stage waits (cancel=$cancel)",
  async ({ stage, cancel, commands }) => {
    vi.stubEnv("TEST_WEZTERM_HOLD_OP", stage);
    const { result, controller, scope } = startLaunch("wezterm", true);
    try {
      await waitForCommand(stage);
      expect(readTrace().at(-1)).toMatchObject({ op: stage, stage: "started" });
      if (cancel) controller.abort();
      releaseCommand();
      if (cancel) {
        await expect(result).resolves.toMatchObject({
          isError: true,
          details: { error: "Interactive launch cancelled" },
        });
        expect(scope.interactiveStates.size).toBe(0);
        expect(Object.keys(loadInteractiveStates(cwd)?.states ?? {})).toEqual(
          [],
        );
        expect(
          readTrace().filter(
            ({ op, stage }) => op === "kill-pane" && stage === "finished",
          ),
        ).toEqual([expect.objectContaining({ args: ["--pane-id", "8"] })]);
      } else {
        await expect(result).resolves.toMatchObject({
          details: { status: "started", paneId: "8" },
        });
        expect(
          readTrace()
            .find(({ op }) => op === "set-tab-title")
            ?.args.slice(0, 2),
        ).toEqual(["--tab-id", "9"]);
      }
      expect(operations()).toEqual(commands);
    } finally {
      releaseCommand();
      await result;
    }
  },
);

it.each(["signal", "marker after replacement", "generation"] as const)(
  "does not send Enter after %s cancellation during launch text",
  async (cancel) => {
    vi.stubEnv("TEST_WEZTERM_HOLD_OP", "send-text");
    const remoteMarker = cancel === "marker after replacement";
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
      else {
        writeFileSync(join(cwd, "pane-replaced"), "");
        writeFileSync(join(artifactDir, ".cancelled"), "");
      }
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
    expect(operations()).toEqual(
      remoteMarker
        ? ["split-pane", "send-text"]
        : ["split-pane", "send-text", "kill-pane"],
    );
    expect(Object.keys(loadInteractiveStates(cwd)?.states ?? {})).toHaveLength(
      remoteMarker ? 1 : 0,
    );
    expect(scope.interactiveStates.size).toBe(0);
    expect(existsSync(artifactDir!)).toBe(true);
    if (!remoteMarker) {
      expect(
        readdirSync(artifactDir!).some((file) =>
          file.startsWith(".child-artifact-bootstrap-"),
        ),
      ).toBe(false);
    }
  },
);

it("closes the known pane once if cancelled while Enter is being acknowledged", async () => {
  vi.stubEnv("TEST_WEZTERM_HOLD_OP", "enter");
  const { result, controller, scope } = startLaunch("wezterm", false);
  try {
    await waitForEnter();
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
  {
    failed: "send-text",
    commands: ["split-pane", "send-text", "kill-pane"],
    error: expect.stringContaining("fixture declined send-text"),
  },
  {
    failed: "enter",
    commands: ["split-pane", "send-text", "send-text", "kill-pane"],
    error: expect.stringContaining(
      "WezTerm launch submission outcome unconfirmed",
    ),
  },
])(
  "does not retry unacknowledged $failed",
  async ({ failed, commands, error }) => {
    vi.stubEnv("TEST_WEZTERM_FAIL", failed);
    const { result, scope } = startLaunch("wezterm", false);
    await expect(result).resolves.toMatchObject({
      isError: true,
      details: { error },
    });
    expect(operations()).toEqual(commands);
    expect(scope.interactiveStates.size).toBe(0);
    expect(Object.keys(loadInteractiveStates(cwd)?.states ?? {})).toEqual([]);
  },
);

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
