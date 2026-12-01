import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadInteractiveStates } from "../src/artifact";
import { rehydrateInteractiveSubagents } from "../src/rehydrate";
import { clearSessionScopes } from "../src/session-scope";
import { registerInteractiveSubagentTools } from "../src/tools/interactive";
import { createTestSessionScope } from "./session-scope-fixture";

const parent = "w1:p1";
const child = "w1:p2";
// This is an external CLI stand-in. It waits for a real timer in the parent
// to release each selected request, with a bounded fallback on blocking code.
const fakeHerdr = `#!/bin/sh
set -eu
stage="$1:$2"
if [ "$HERDR_SOCKET_PATH" != "$TEST_EXPECTED_SOCKET" ]; then exit 65; fi
case "$stage" in
  pane:process-info) test "$3" = --pane && test "$4" = ${parent} ;;
  pane:get|pane:split) test "$3" = ${parent} ;;
  tab:create) test "$3" = --workspace && test "$4" = w1 ;;
  pane:send-text)
    test "$3" = ${child}
    case "$4" in "exec bash "*) ;; *) exit 66 ;; esac ;;
  pane:send-keys) test "$3" = ${child} && test "$4" = enter ;;
  pane:close) test "$3" = ${child} ;;
  *) exit 67 ;;
esac
printf '%s\\n' "$stage:start" >> "$TEST_HERDR_LOG"
case ",$TEST_WAIT_STAGES," in
  *",$stage,"*)
    for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
      test ! -f "$TEST_HERDR_LOG.$stage" || break
      /bin/sleep 0.025
    done
    ;;
esac
if [ "\${TEST_HANG_STAGE:-}" = "$stage" ]; then exec /bin/sleep 12; fi
printf '%s\\n' "$stage:ack" >> "$TEST_HERDR_LOG"
if [ "\${TEST_FAIL_STAGE:-}" = "$stage" ]; then
  printf '%s\\n' 'no usable acknowledgement' >&2
  exit 5
fi
case "$stage" in
  pane:process-info)
    printf '{"result":{"process_info":{"shell_pid":%s}}}\\n' "$TEST_PARENT_PID" ;;
  pane:get) printf '%s\\n' '{"result":{"pane":{"pane_id":"${parent}","workspace_id":"w1"}}}' ;;
  pane:split) printf '%s\\n' '{"result":{"pane":{"pane_id":"${child}","terminal_id":"terminal-child"}}}' ;;
  tab:create) printf '%s\\n' '{"result":{"root_pane":{"pane_id":"${child}","terminal_id":"terminal-child"}}}' ;;
  *) printf '%s\\n' '{"result":{}}' ;;
esac
`;
let cwd: string;
let logPath: string;
let session: string;

beforeEach(() => {
  clearSessionScopes();
  cwd = mkdtempSync(join(tmpdir(), "herdr-launch-"));
  logPath = join(cwd, "commands");
  session = join(cwd, "target.sock");
  for (const key of [
    "TMUX",
    "TMUX_PANE",
    "PI_SUBAGENTURA_TMUX_SOCKET",
    "ZELLIJ",
    "ZELLIJ_SESSION_NAME",
    "ZELLIJ_PANE_ID",
    "REX_SESSION",
    "REX_SERVER",
    "REX_BLOCK",
    "HC_TERMINAL_ID",
    "HC_TERMINAL_SOCKET",
    "TERM_PROGRAM",
    "WEZTERM_PANE",
    "WEZTERM_UNIX_SOCKET",
    "CMUX_SOCKET_PATH",
    "CMUX_WORKSPACE_ID",
    "CMUX_SURFACE_ID",
  ])
    vi.stubEnv(key, undefined);
  vi.stubEnv("PATH", `${cwd}:/usr/bin:/bin`);
  vi.stubEnv("HERDR_ENV", "1");
  vi.stubEnv("HERDR_PANE_ID", parent);
  vi.stubEnv("HERDR_SOCKET_PATH", session);
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", cwd);
  vi.stubEnv("TEST_HERDR_LOG", logPath);
  vi.stubEnv("TEST_EXPECTED_SOCKET", session);
  vi.stubEnv("TEST_PARENT_PID", String(process.pid));
  vi.stubEnv("TEST_FAIL_STAGE", undefined);
  vi.stubEnv("TEST_HANG_STAGE", undefined);
  vi.stubEnv("TEST_WAIT_STAGES", "");
  writeFileSync(join(cwd, "herdr"), fakeHerdr, { mode: 0o700 });
  writeFileSync(
    join(cwd, "ps"),
    `#!/bin/sh\nprintf '%s\\n' "$TEST_PARENT_PID 1 ttys1 node" '1 0 ? init'\n`,
    { mode: 0o700 },
  );
  for (const command of ["tmux", "wezterm"]) {
    writeFileSync(join(cwd, command), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  clearSessionScopes();
  rmSync(cwd, { recursive: true, force: true });
});

function startLaunch(background = true, mux?: "herdr") {
  const tools: Parameters<ExtensionAPI["registerTool"]>[0][] = [];
  const pi = {
    getFlag: () => false,
    registerTool: (tool: (typeof tools)[number]) => tools.push(tool),
  } as unknown as ExtensionAPI;
  const scope = createTestSessionScope({ pi });
  registerInteractiveSubagentTools(pi, scope);
  const tool = tools.find(({ name }) => name === "subagent_interactive")!;
  const controller = new AbortController();
  const launch = tool.execute(
    "classic-herdr-launch",
    { name: "classic-herdr-launch", task: "Test launch", background, mux },
    controller.signal,
    undefined,
    {
      cwd,
      ui: { setStatus: vi.fn() },
      sessionManager: { getSessionId: () => "test-parent" },
    } as unknown as Parameters<typeof tool.execute>[4],
  );
  return { controller, launch, scope };
}

function logEntries() {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8").trim().split("\n");
}

function startedCommands() {
  return logEntries()
    .filter((entry) => entry.endsWith(":start"))
    .map((entry) => entry.slice(0, -6));
}

function trackHeartbeat(
  stages: readonly string[],
  onWait?: (stage: string) => void,
) {
  vi.stubEnv("TEST_WAIT_STAGES", stages.join(","));
  const observed = new Set<string>();
  const timer = setInterval(() => {
    const entries = logEntries();
    for (const stage of stages) {
      if (
        observed.has(stage) ||
        !entries.includes(`${stage}:start`) ||
        entries.includes(`${stage}:ack`)
      )
        continue;
      observed.add(stage);
      onWait?.(stage);
      writeFileSync(`${logPath}.${stage}`, "release");
    }
  }, 2);
  return { observed, stop: () => clearInterval(timer) };
}

it.each([
  { stage: "pane:process-info", background: true },
  { stage: "pane:get", background: true },
  { stage: "tab:create", background: true },
  { stage: "pane:split", background: false },
  { stage: "pane:send-text", background: true },
  { stage: "pane:send-keys", background: true },
])(
  "runs a parent heartbeat while classic Herdr waits at $stage",
  async ({ stage, background }) => {
    const heartbeat = trackHeartbeat([stage]);
    try {
      const { launch, scope } = startLaunch(background);
      const result = await launch;
      expect(result.isError, JSON.stringify(result.details)).not.toBe(true);
      expect(result).toMatchObject({
        details: {
          status: "started",
          mux: "herdr",
          paneId: child,
          muxSession: session,
        },
      });
      expect(heartbeat.observed).toEqual(new Set([stage]));
      expect(scope.interactiveStates.size).toBe(1);
      expect(startedCommands()).toEqual([
        "pane:process-info",
        ...(background ? ["pane:get", "tab:create"] : ["pane:split"]),
        "pane:send-text",
        "pane:send-keys",
      ]);
    } finally {
      heartbeat.stop();
    }
  },
);

it("keeps the verified pane and socket with polluted and changing selectors", async () => {
  vi.stubEnv("TMUX", `${cwd}/stale-tmux.sock,1,0`);
  vi.stubEnv("TMUX_PANE", "%404");
  vi.stubEnv("WEZTERM_UNIX_SOCKET", join(cwd, "stale-wezterm.sock"));
  vi.stubEnv("WEZTERM_PANE", "404");
  vi.stubEnv("HERDR_WORKSPACE_ID", "stale-workspace");
  const waits = [
    "pane:process-info",
    "pane:get",
    "tab:create",
    "pane:send-text",
    "pane:send-keys",
  ];
  const heartbeat = trackHeartbeat(waits, (stage) => {
    if (stage !== "pane:process-info") return;
    vi.stubEnv("HERDR_SOCKET_PATH", join(cwd, "wrong.sock"));
    vi.stubEnv("HERDR_PANE_ID", "w99:p99");
  });
  try {
    await expect(startLaunch().launch).resolves.toMatchObject({
      details: {
        status: "started",
        mux: "herdr",
        paneId: child,
        muxSession: session,
      },
    });
    expect(heartbeat.observed).toEqual(new Set(waits));
    expect(startedCommands()).toEqual(waits);
  } finally {
    heartbeat.stop();
  }
});

it("persists the exact pane before submitting, without rehydrating it while the acknowledgement is pending", async () => {
  let launched: ReturnType<typeof startLaunch>;
  let persistedStates: unknown[] = [];
  let registeredDuringSubmission: number | undefined;
  const heartbeat = trackHeartbeat(["pane:send-keys"], () => {
    persistedStates = Object.values(loadInteractiveStates(cwd)?.states ?? {});
    rehydrateInteractiveSubagents(cwd, "test-parent", [], launched.scope);
    registeredDuringSubmission = launched.scope.interactiveStates.size;
  });
  try {
    launched = startLaunch(true, "herdr");
    await expect(launched.launch).resolves.toMatchObject({
      details: {
        status: "started",
        mux: "herdr",
        paneId: child,
        muxSession: session,
      },
    });
    expect(persistedStates).toEqual([
      expect.objectContaining({
        mux: "herdr",
        paneId: child,
        muxSession: session,
      }),
    ]);
    expect(registeredDuringSubmission).toBe(0);
    expect(launched.scope.interactiveStates.size).toBe(1);
  } finally {
    heartbeat.stop();
  }
});

it.each([
  { stage: "pane:get", change: "signal", expected: ["pane:get"] },
  {
    stage: "tab:create",
    change: "signal",
    expected: ["pane:get", "tab:create", "pane:close"],
  },
  {
    stage: "pane:send-text",
    change: "generation",
    expected: ["pane:get", "tab:create", "pane:send-text", "pane:close"],
  },
  {
    stage: "pane:send-keys",
    change: "signal",
    expected: [
      "pane:get",
      "tab:create",
      "pane:send-text",
      "pane:send-keys",
      "pane:close",
    ],
  },
])(
  "stops launch after $change is retired during $stage",
  async ({ stage, change, expected }) => {
    let launched: ReturnType<typeof startLaunch>;
    const stages = [
      stage,
      ...(expected.includes("pane:close") ? ["pane:close"] : []),
    ];
    const heartbeat = trackHeartbeat(stages, (waiting) => {
      if (waiting !== stage) return;
      vi.stubEnv("HERDR_SOCKET_PATH", join(cwd, "wrong.sock"));
      if (change === "signal") launched.controller.abort();
      else launched.scope.generation++;
    });
    try {
      launched = startLaunch(true, "herdr");
      await expect(launched.launch).resolves.toMatchObject({
        isError: true,
        details: {
          error: expect.stringContaining("Interactive launch cancelled"),
        },
      });
      expect(heartbeat.observed).toEqual(new Set(stages));
      expect(startedCommands()).toEqual(expected);
      expect(launched.scope.interactiveStates.size).toBe(0);
      expect(loadInteractiveStates(cwd)?.states ?? {}).toEqual({});
    } finally {
      heartbeat.stop();
    }
  },
);

it.each([
  { stage: "tab:create", expected: ["pane:get", "tab:create"] },
  {
    stage: "pane:send-text",
    expected: ["pane:get", "tab:create", "pane:send-text", "pane:close"],
  },
  {
    stage: "pane:send-keys",
    expected: [
      "pane:get",
      "tab:create",
      "pane:send-text",
      "pane:send-keys",
      "pane:close",
    ],
  },
])(
  "does not retry a mutation with an uncertain acknowledgement at $stage",
  async ({ stage, expected }) => {
    vi.stubEnv("TEST_FAIL_STAGE", stage);
    const heartbeat = trackHeartbeat([stage]);
    try {
      const { launch, scope } = startLaunch(true, "herdr");
      await expect(launch).resolves.toMatchObject({
        isError: true,
        details: {
          error: expect.stringContaining("no usable acknowledgement"),
        },
      });
      expect(heartbeat.observed).toEqual(new Set([stage]));
      expect(startedCommands()).toEqual(expected);
      expect(scope.interactiveStates.size).toBe(0);
      expect(loadInteractiveStates(cwd)?.states ?? {}).toEqual({});
    } finally {
      heartbeat.stop();
    }
  },
);

it("times out an unacknowledged Enter and cleans up only the known pane", async () => {
  vi.stubEnv("TEST_HANG_STAGE", "pane:send-keys");
  const heartbeat = trackHeartbeat(["pane:send-keys", "pane:close"]);
  try {
    const { launch, scope } = startLaunch(true, "herdr");
    await expect(launch).resolves.toMatchObject({
      isError: true,
      details: { error: "[herdr] pane send-keys timed out" },
    });
    expect(heartbeat.observed).toEqual(
      new Set(["pane:send-keys", "pane:close"]),
    );
    expect(startedCommands()).toEqual([
      "pane:get",
      "tab:create",
      "pane:send-text",
      "pane:send-keys",
      "pane:close",
    ]);
    expect(logEntries()).not.toContain("pane:send-keys:ack");
    expect(scope.interactiveStates.size).toBe(0);
    expect(loadInteractiveStates(cwd)?.states ?? {}).toEqual({});
  } finally {
    heartbeat.stop();
  }
});
