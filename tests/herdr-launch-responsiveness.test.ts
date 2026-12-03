import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  artifactPath,
  cleanupOldArtifacts,
  loadInteractiveStates,
  readEvents,
} from "../src/artifact";
import type { StartSubagentJobResult } from "../src/helpers";
import {
  hashLineageRoot,
  projectLineageStore,
  resolveLineageStorePathsSync,
} from "../src/interactive-lineage";
import { cancelInteractiveDescendantByState } from "../src/interactive-tmux";
import { rehydrateInteractiveSubagents } from "../src/rehydrate";
import { clearSessionScopes } from "../src/session-scope";
import { createRootSpawnTreeContext } from "../src/spawn-tree-context";
import { registerInteractiveSubagentTools } from "../src/tools/interactive";
import { zeroUsage } from "../src/usage";
import { registerWorkflowTool } from "../src/workflow-tool";
import { createTestSessionScope } from "./session-scope-fixture";

const { startSubagentJob } = vi.hoisted(() => ({
  startSubagentJob: vi.fn(),
}));
vi.mock("../src/helpers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/helpers")>()),
  startSubagentJob,
}));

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
  pane:get)
    case "$3" in ${parent}|${child}) ;; *) exit 66 ;; esac ;;
  pane:split) test "$3" = ${parent} ;;
  tab:create) test "$3" = --workspace && test "$4" = w1 ;;
  pane:send-text)
    test "$3" = ${child}
    case "$4" in "exec bash "*) ;; *) exit 66 ;; esac ;;
  pane:send-keys)
    if [ "$3" != ${child} ] || [ "$4" != enter ]; then exit 66; fi ;;
  pane:close) test "$3" = ${child} ;;
  *) exit 67 ;;
esac
printf '%s\\n' "$stage:start" >> "$TEST_HERDR_LOG"
if [ "$stage" = tab:create ]; then
  printf '%s\\n' '${child}' >> "$TEST_HERDR_LOG.created"
fi
case ",$TEST_WAIT_STAGES," in
  *",$stage,"*)
    for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
      test ! -f "$TEST_HERDR_LOG.$stage" || break
      /bin/sleep 0.025
    done
    ;;
esac
if [ "$stage" = pane:send-keys ] && [ "$TEST_WORKFLOW_ENTER" != off ]; then
  i=0
  while [ "$i" -lt 200 ] && [ ! -f "$TEST_HERDR_LOG.release" ]; do
    i=$((i + 1))
    /bin/sleep 0.025
  done
  test -f "$TEST_HERDR_LOG.release" || exit 68
  if [ "$TEST_WORKFLOW_ENTER" = close-error ] && [ -f "$TEST_HERDR_LOG.closed" ]; then
    printf '%s\\n' 'pane:send-keys:closed-error' >> "$TEST_HERDR_LOG"
    printf '%s\\n' 'pane closed before acknowledgement' >&2
    exit 5
  fi
fi
if [ "\${TEST_HANG_STAGE:-}" = "$stage" ]; then exec /bin/sleep 12; fi
printf '%s\\n' "$stage:ack" >> "$TEST_HERDR_LOG"
if [ "\${TEST_FAIL_STAGE:-}" = "$stage" ]; then
  printf '%s\\n' 'no usable acknowledgement' >&2
  exit 5
fi
if [ "$stage" = pane:close ] && [ "\${TEST_REJECT_CLOSE:-}" = 1 ]; then
  printf '%s\\n' 'close rejected' >&2
  exit 5
fi
case "$stage" in
  pane:process-info)
    printf '{"result":{"process_info":{"shell_pid":%s}}}\\n' "$TEST_PARENT_PID" ;;
  pane:get) printf '{"result":{"pane":{"pane_id":"%s","workspace_id":"w1"}}}\\n' "$3" ;;
  pane:close)
    printf '%s\\n' 'closed' > "$TEST_HERDR_LOG.closed"
    printf '%s\\n' '{"result":{}}' ;;
  pane:split) printf '%s\\n' '{"result":{"pane":{"pane_id":"${child}","terminal_id":"terminal-child"}}}' ;;
  tab:create)
    if [ "$TEST_MALFORM_CREATE" = 1 ]; then
      printf '%s\\n' '{"result":{}}'
    else
      printf '%s\\n' '{"result":{"root_pane":{"pane_id":"${child}","terminal_id":"terminal-child"}}}'
    fi ;;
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
  vi.stubEnv("TEST_REJECT_CLOSE", undefined);
  vi.stubEnv("TEST_HANG_STAGE", undefined);
  vi.stubEnv("TEST_MALFORM_CREATE", "0");
  vi.stubEnv("TEST_WAIT_STAGES", "");
  vi.stubEnv("TEST_WORKFLOW_ENTER", "off");
  vi.stubEnv("SUBAGENT_CANCEL_SNAPSHOT", undefined);
  startSubagentJob.mockReset();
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
  { pane: parent, key: "enter", accepts: false },
  { pane: child, key: "escape", accepts: false },
  { pane: child, key: "enter", accepts: true },
])("checks Enter fixture input ($pane, $key)", ({ pane, key, accepts }) => {
  const result = spawnSync(
    join(cwd, "herdr"),
    ["pane", "send-keys", pane, key],
    { encoding: "utf8" },
  );
  expect(result.error).toBeUndefined();
  if (accepts) {
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ result: {} });
    expect(logEntries()).toEqual([
      "pane:send-keys:start",
      "pane:send-keys:ack",
    ]);
  } else {
    expect(result.status).toBe(66);
    expect(result.stdout).toBe("");
    expect(logEntries()).toEqual([]);
  }
});

function startWorkflow() {
  const tools: Parameters<ExtensionAPI["registerTool"]>[0][] = [];
  const pi = {
    registerTool: (tool: (typeof tools)[number]) => tools.push(tool),
  } as unknown as ExtensionAPI;
  const rootId = "classic-herdr-workflow";
  const scope = createTestSessionScope({
    pi,
    spawnTreeContext: createRootSpawnTreeContext(rootId, cwd),
  });
  registerWorkflowTool(pi, scope);
  const tool = tools.find(({ name }) => name === "workflow")!;
  const controller = new AbortController();
  const execution = tool.execute(
    "classic-herdr-workflow",
    {
      script:
        'export const meta = { name: "classic-herdr-workflow", description: "fixture" };\n' +
        'return await agent("Test pending launch");',
      async: false,
    },
    controller.signal,
    undefined,
    { cwd, sessionManager: scope.sessionManager } as Parameters<
      typeof tool.execute
    >[4],
  );
  return { execution, rootId, scope, controller };
}

async function cancelWorkflowLineageChild(rootId: string) {
  const store = resolveLineageStorePathsSync(cwd, rootId);
  const projection = await projectLineageStore(
    store.nodesDir,
    hashLineageRoot(rootId),
    () => false,
  );
  expect(projection.roots).toHaveLength(1);
  const node = projection.roots[0]!;
  expect(node).toMatchObject({ state: "actionable" });
  const manifest = node.manifest;
  expect(manifest.pane).toMatchObject({
    backend: "herdr",
    paneId: child,
    muxSession: session,
  });
  const { artifactDir, childSessionFile } = manifest;
  if (!artifactDir || !childSessionFile) {
    throw new Error("Pending child manifest is missing artifact identity");
  }
  await cancelInteractiveDescendantByState({
    id: manifest.agentId,
    name: manifest.name,
    task: manifest.taskPreview,
    cwd: manifest.cwd,
    startedAt: Date.parse(manifest.startedAt),
    parentSessionId: manifest.ownerSessionId,
    paneId: manifest.pane.paneId,
    mux: "herdr",
    muxSession: manifest.pane.muxSession,
    artifactDir,
    sessionFile: childSessionFile,
    status: "running",
    attachCommand: "",
    selectPaneCommand: "",
    launchScriptFile: "",
  });
  return artifactPath(dirname(artifactDir), manifest.agentId);
}

function stubWorkflowFallback() {
  const usage = zeroUsage();
  const start = vi.fn(() => true);
  startSubagentJob.mockResolvedValue({
    jobId: "workflow-fallback-fixture",
    jobPromise: Promise.resolve({
      isError: false,
      output: "fallback fixture",
      usage,
    }),
    session: {} as StartSubagentJobResult["session"],
    liveStatus: { turn: 0, output: "", usage },
    start,
    disposeBeforeStart: vi.fn(),
  } satisfies StartSubagentJobResult);
  return start;
}

it.each([
  {
    name: "success reply after supervisor close",
    cancel: true,
    closeError: false,
  },
  {
    name: "command error after supervisor close",
    cancel: true,
    closeError: true,
  },
  { name: "ordinary command error", cancel: false, closeError: false },
])("handles pending workflow launch: $name", async ({ cancel, closeError }) => {
  vi.stubEnv("TEST_WORKFLOW_ENTER", closeError ? "close-error" : "success");
  if (!cancel) vi.stubEnv("TEST_FAIL_STAGE", "pane:send-keys");
  const start = stubWorkflowFallback();
  const { execution, rootId, scope, controller } = startWorkflow();
  const deadline = setTimeout(() => controller.abort(), 8_000);
  let cancelledArtifact: ReturnType<typeof artifactPath> | undefined;
  try {
    await vi.waitFor(
      () => expect(logEntries()).toContain("pane:send-keys:start"),
      { timeout: 4_000 },
    );
    expect(logEntries()).not.toContain("pane:send-keys:ack");
    expect(scope.interactiveStates.size).toBe(0);
    if (cancel) {
      cancelledArtifact = await cancelWorkflowLineageChild(rootId);
      expect(existsSync(`${logPath}.closed`)).toBe(true);
    }
  } finally {
    writeFileSync(`${logPath}.release`, "release");
    try {
      await execution;
    } finally {
      clearTimeout(deadline);
    }
  }
  const result = await execution;
  expect(controller.signal.aborted).toBe(false);
  expect(logEntries()).toContain(
    closeError ? "pane:send-keys:closed-error" : "pane:send-keys:ack",
  );
  expect(startSubagentJob).toHaveBeenCalledTimes(cancel ? 0 : 1);
  expect(start).toHaveBeenCalledTimes(cancel ? 0 : 1);
  expect(result.details).toMatchObject({
    status: "done",
    errorCount: 0,
    cancelledCount: cancel ? 1 : 0,
  });
  expect(
    startedCommands().filter((command) => command === "pane:send-keys"),
  ).toHaveLength(1);
  expect(
    startedCommands().filter((command) => command === "pane:close"),
  ).toHaveLength(1);
  if (cancelledArtifact) {
    expect(readEvents(cancelledArtifact)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          outcome: "cancelled",
          cancellationOrigin: "supervisor_descendant",
        }),
      ]),
    );
  }
});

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

function onlyLaunchArtifact() {
  const root = join(cwd, "subagentura");
  const labels = readdirSync(root);
  expect(labels).toHaveLength(1);
  const artifactRoot = join(root, labels[0]!, "artifacts");
  const ids = readdirSync(artifactRoot);
  expect(ids).toHaveLength(1);
  const id = ids[0]!;
  return { artifactRoot, id, dir: join(artifactRoot, id) };
}

const retentionScenarios: {
  name: string;
  waitAt: string;
  commands: string[];
  reclaim: boolean;
  error?: string;
  cancel?: boolean;
  rejectClose?: boolean;
  failure?: string;
  malformed?: boolean;
}[] = [
  {
    name: "no dispatch: abort while background workspace is pending",
    waitAt: "pane:get",
    error: "Interactive launch cancelled",
    cancel: true,
    commands: ["pane:get"],
    reclaim: true,
  },
  {
    name: "ordinary successful launch",
    waitAt: "pane:get",
    commands: ["pane:get", "tab:create", "pane:send-text", "pane:send-keys"],
    reclaim: false,
  },
  {
    name: "ambiguous failure after create dispatch",
    waitAt: "tab:create",
    failure: "tab:create",
    error: "no usable acknowledgement",
    commands: ["pane:get", "tab:create"],
    reclaim: false,
  },
  {
    name: "malformed acknowledgement after create dispatch",
    waitAt: "tab:create",
    malformed: true,
    error: "Malformed herdr pane id",
    commands: ["pane:get", "tab:create"],
    reclaim: false,
  },
  {
    name: "known pane closed after create dispatch",
    waitAt: "tab:create",
    error: "Interactive launch cancelled",
    cancel: true,
    commands: ["pane:get", "tab:create", "pane:close"],
    reclaim: true,
  },
  {
    name: "unconfirmed stop after failed send",
    waitAt: "pane:send-text",
    failure: "pane:send-text",
    rejectClose: true,
    error: "pane close could not be confirmed",
    commands: [
      "pane:get",
      "tab:create",
      "pane:send-text",
      "pane:close",
      "pane:get",
    ],
    reclaim: false,
  },
  {
    name: "unconfirmed stop after user cancellation",
    waitAt: "tab:create",
    cancel: true,
    rejectClose: true,
    error: "pane close could not be confirmed",
    commands: ["pane:get", "tab:create", "pane:close", "pane:get"],
    reclaim: false,
  },
];

it.each(retentionScenarios)(
  "classic launch retention: $name",
  async (scenario) => {
    if (scenario.failure) vi.stubEnv("TEST_FAIL_STAGE", scenario.failure);
    if (scenario.rejectClose) vi.stubEnv("TEST_REJECT_CLOSE", "1");
    if (scenario.malformed) vi.stubEnv("TEST_MALFORM_CREATE", "1");
    let launch: ReturnType<typeof startLaunch>;
    const heartbeat = trackHeartbeat([scenario.waitAt], () => {
      if (scenario.cancel) launch.controller.abort();
    });
    try {
      launch = startLaunch(true, "herdr");
      const result = await launch.launch;
      if (scenario.error) {
        expect(result).toMatchObject({
          isError: true,
          details: { error: expect.stringContaining(scenario.error) },
        });
        expect(launch.scope.interactiveStates.size).toBe(0);
        const persisted = Object.values(
          loadInteractiveStates(cwd)?.states ?? {},
        );
        if (scenario.rejectClose && !scenario.cancel) {
          expect(persisted).toEqual([
            expect.objectContaining({ paneId: child, muxSession: session }),
          ]);
        } else {
          expect(persisted).toEqual([]);
        }
      } else {
        expect(result).toMatchObject({ details: { status: "started" } });
        expect(launch.scope.interactiveStates.size).toBe(1);
      }
      expect(heartbeat.observed).toEqual(new Set([scenario.waitAt]));
      expect(startedCommands()).toEqual(scenario.commands);
      const createdLog = `${logPath}.created`;
      if (scenario.commands.includes("tab:create")) {
        expect(readFileSync(createdLog, "utf8")).toBe(`${child}\n`);
      } else {
        expect(existsSync(createdLog)).toBe(false);
      }
      const { artifactRoot, dir, id } = onlyLaunchArtifact();
      const prompt = join(dir, "classic-herdr-launch-prompt.md");
      expect(existsSync(prompt)).toBe(true);
      const ttl = cleanupOldArtifacts(artifactRoot, 1_000, {
        now: Date.now() + 60_000,
        activeIds: new Set(scenario.error ? [] : [id]),
        ownerSessionId: "test-parent",
      });
      expect({
        removed: ttl.removed,
        errors: ttl.errors,
        prompt: existsSync(prompt),
        fence: existsSync(join(dir, ".pending-launch")),
        retired: existsSync(join(dir, ".pending-launch-retired")),
      }).toEqual({
        removed: scenario.reclaim ? 1 : 0,
        errors: [],
        prompt: !scenario.reclaim,
        fence: !!scenario.error,
        retired: scenario.reclaim,
      });
    } finally {
      heartbeat.stop();
    }
  },
);
