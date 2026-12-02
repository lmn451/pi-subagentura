import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  readdirSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { abortableWait } from "../src/abortable-wait";
import { cleanupOldArtifacts, loadInteractiveStates } from "../src/artifact";
import { hasPendingLaunchFence } from "../src/pending-launch-fence";
import { __resetMuxInstances } from "../src/multiplexer";
import {
  resolveLineageStorePathsSync,
  hashLineageRoot,
  writeLineageManifestAtomicSync,
  type LineageManifest,
} from "../src/interactive-lineage";
import {
  cancelInteractiveDescendantByState,
  type InteractiveSubagentState,
} from "../src/interactive-tmux";
import { registerWorkflowTool } from "../src/workflow-tool";
import { startSubagentJob } from "../src/helpers";
import { clearSessionScopes } from "../src/session-scope";
import {
  createRootSpawnTreeContext,
  parseSpawnTreeContext,
} from "../src/spawn-tree-context";
import { registerInteractiveSubagentTools } from "../src/tools/interactive";
import { createTestSessionScope } from "./session-scope-fixture";

vi.mock("../src/abortable-wait", { spy: true });

vi.mock("../src/helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/helpers")>();
  return {
    ...actual,
    startSubagentJob: vi.fn(async () => ({
      jobId: "fixture-fallback",
      modelLabel: "test/model",
      thinkingLevel: "off",
      session: { abort: vi.fn() },
      liveStatus: { turn: 0, output: "", usage: {} },
      start: () => true,
      jobPromise: Promise.resolve({
        output: "in-process control",
        model: "test/model",
        isError: false,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cost: 0,
          turns: 0,
        },
      }),
    })),
  };
});

let cwd: string;
let bin: string;
let socket: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "tmux-heartbeat-"));
  bin = join(cwd, "bin");
  socket = join(cwd, "dedicated.sock");
  mkdirSync(bin);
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
    "HC_TERMINAL_ID",
    "HC_TERMINAL_SOCKET",
    "HC_SOCKET",
    "REX_SESSION",
    "REX_BLOCK",
    "REX_SERVER",
    "TERM_PROGRAM",
    "WEZTERM_PANE",
    "WEZTERM_UNIX_SOCKET",
    "CMUX_SOCKET_PATH",
    "CMUX_WORKSPACE_ID",
    "CMUX_SURFACE_ID",
  ])
    vi.stubEnv(key, undefined);
  vi.stubEnv("PATH", `${bin}:/usr/bin:/bin`);
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", join(cwd, "sessions"));
  vi.stubEnv("PI_SUBAGENTURA_TELEMETRY", "0");
  vi.stubEnv("TMUX_FIXTURE", cwd);
  vi.stubEnv("TMUX_FIXTURE_SOCKET", socket);
  vi.stubEnv("TMUX_FIXTURE_FAIL", undefined);
  vi.stubEnv("TMUX_FIXTURE_TIMEOUT", undefined);
  vi.stubEnv("TMUX_FIXTURE_PAUSE", undefined);
  writeFileSync(
    join(bin, "tmux"),
    `#!/bin/sh
set -eu
case "\${1:-}" in
  -S) test "$2" = "$TMUX_FIXTURE_SOCKET"; shift 2;;
  *) test -z "\${TMUX:-}";;
esac
op="$1"
request="$*"
case "$1" in
  kill-pane) printf 'close\\n' >> "$TMUX_FIXTURE/close-attempts";;
  if-shell) case "$4" in
    "'kill-pane'"*) printf 'close\\n' >> "$TMUX_FIXTURE/close-attempts";;
  esac;;
esac
case "$op" in
  start-server) op=has-session;;
  if-shell)
    test "$2" = -F
    case "$3" in
      *',1}'*)
        if [ ! -e "$TMUX_FIXTURE/server" ] || [ -e "$TMUX_FIXTURE/replacement" ]; then
          case "$4" in
            "'kill-pane'"*) exit 0;;
            *) printf '%s\\n' 'pi-subagentura launch target changed'; exit 0;;
          esac
        fi;;
      *) exit 65;;
    esac
    case "$4" in
      "'kill-pane'"*) set -- kill-pane -t %2;;
      "'select-pane'"*) set -- select-pane;;
      "'send-keys'"*"'Enter'") set -- send-keys -t %2 Enter;;
      "'send-keys'"*) set -- send-keys -t %2 -l;;
      "'display-message'"*) set -- display-message;;
      *) exit 65;;
    esac
    op="$1";;
esac
case "$op" in
  new-session|split-window) phase=allocate; reply=%2; : > "$TMUX_FIXTURE/server";;
  new-window)
    phase=allocate; reply=%3
    if [ -e "$TMUX_FIXTURE/check-teardown" ] && [ ! -e "$TMUX_FIXTURE/server" ]; then
      printf '%s\\n' "$op" >> "$TMUX_FIXTURE/commands"
      exit 1
    fi;;
  has-session) phase=has-session; reply=;;
  list-panes) phase=lineage; reply=%91
    if [ "$2" = '-a' ] && [ ! -e "$TMUX_FIXTURE/lineage-test" ]; then reply=%2; fi
    if [ -e "$TMUX_FIXTURE/lineage-unknown" ]; then exit 4; fi;;
  display-message)
    phase=verify
    if [ -e "$TMUX_FIXTURE/enter.end" ]; then phase=attach; fi
    case "\${5:-}" in
      '#{socket_path}') reply="$TMUX_FIXTURE_SOCKET";;
      *window_index*)
        if [ "$phase" != attach ]; then phase=location; fi
        reply="$(printf 'work\\t1\\t0')";;
      *) reply="$(printf 'work\\t1\\t0')";;
    esac;;
  select-pane) phase=title; reply=;;
  send-keys)
    phase=send; reply=
    if [ "$4" = Enter ]; then phase=enter; fi;;
  kill-pane)
    phase=kill; reply=
    printf '%s\\n' "$3" >> "$TMUX_FIXTURE/killed"
    rm -f "$TMUX_FIXTURE/server" "$TMUX_FIXTURE/replacement";;
  *) exit 65;;
esac
if [ "$1" = start-server ]; then log_op="$1"; else log_op="$op"; fi
printf '%s\\n' "$log_op" >> "$TMUX_FIXTURE/commands"
if [ ! -e "$TMUX_FIXTURE/$phase.start" ]; then
  : > "$TMUX_FIXTURE/$phase.start"
  if [ "$phase" = "\${TMUX_FIXTURE_TIMEOUT:-}" ]; then exec /bin/sleep 30; fi
  if [ "$phase" = "\${TMUX_FIXTURE_PAUSE:-}" ]; then
    while [ ! -e "$TMUX_FIXTURE/$phase.release" ]; do /bin/sleep 0.02; done
  elif [ "$phase" = lineage ] && [ -e "$TMUX_FIXTURE/lineage-test" ]; then
    # Give the parent timer a chance to release us, including under CI load.
    remaining=75
    while [ "$remaining" -gt 0 ] && [ ! -e "$TMUX_FIXTURE/lineage.release" ]; do
      /bin/sleep 0.02
      remaining=$((remaining - 1))
    done
  else
    /bin/sleep 0.16
  fi
  : > "$TMUX_FIXTURE/$phase.end"
fi
if [ "$phase" = "\${TMUX_FIXTURE_FAIL:-}" ]; then
  printf '%s\\n' 'tmux fixture rejected operation' >&2
  exit 4
fi
if [ "$phase" = enter ] && [ -e "$TMUX_FIXTURE/close-error" ] && [ ! -e "$TMUX_FIXTURE/server" ]; then
  printf '%s\\n' "can't find pane: %2" >&2
  exit 1
fi
if [ "$1" = start-server ]; then
  if [ -e "$TMUX_FIXTURE/server" ]; then
    printf '%s\\n' new-window >> "$TMUX_FIXTURE/commands"
    reply=%3
  else
    printf '%s\\n' new-session >> "$TMUX_FIXTURE/commands"
    : > "$TMUX_FIXTURE/server"
    reply=%2
  fi
  phase=allocate
fi
case "$phase:$request" in
  allocate:*'#{start_time}'*)
    if [ -e "$TMUX_FIXTURE/malformed-allocate" ]; then
      printf '%s\\n' "$reply"
      exit 0
    fi
    printf '%s\\t1\\t1\\t$0\\t%s\\twork\\n' "$reply" "$TMUX_FIXTURE_SOCKET"
    exit 0;;
esac
printf '%s\\n' "$reply"
`,
    { mode: 0o700 },
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  clearSessionScopes();
  __resetMuxInstances();
  rmSync(cwd, { recursive: true, force: true });
});

beforeEach(() => vi.mocked(startSubagentJob).mockClear());

function startLaunch(
  mux?: "tmux",
  scopeOverrides: Parameters<typeof createTestSessionScope>[0] = {},
  background = false,
) {
  const tools: Parameters<ExtensionAPI["registerTool"]>[0][] = [];
  const pi = {
    getFlag: () => false,
    registerTool: (tool: (typeof tools)[number]) => tools.push(tool),
  } as unknown as ExtensionAPI;
  const scope = createTestSessionScope({ pi, ...scopeOverrides });
  registerInteractiveSubagentTools(pi, scope);
  const tool = tools.find((tool) => tool.name === "subagent_interactive")!;
  const controller = new AbortController();
  return {
    scope,
    controller,
    launch: tool.execute(
      "tmux-launch",
      {
        name: "tmux-launch",
        task: "Check tmux launch responsiveness",
        mux,
        ...(mux ? { background } : {}),
      },
      controller.signal,
      undefined,
      {
        cwd,
        ui: { setStatus: vi.fn() },
        sessionManager: { getSessionId: () => "tmux-parent" },
      } as unknown as Parameters<typeof tool.execute>[4],
    ),
  };
}

function findFencedFixtures(): string[] {
  return readdirSync(join(cwd, "sessions"), {
    recursive: true,
    encoding: "utf8",
  })
    .filter((file) => basename(file) === ".pending-launch")
    .map((file) => dirname(join(cwd, "sessions", file)));
}

function allocationCommands(): string[] {
  return readFileSync(join(cwd, "commands"), "utf8")
    .trim()
    .split("\n")
    .filter((op) =>
      /^(new-session|new-window|start-server|split-window)$/.test(op),
    );
}

async function expireFencedFixture(artifactDir: string) {
  const payload = join(artifactDir, "output.md");
  // Also exercise the non-retired scanner, which requires a direct artifact.
  writeFileSync(payload, "fixture payload");
  const prompt = readdirSync(artifactDir).find((name) =>
    name.endsWith("-prompt.md"),
  );
  expect(prompt).toBeDefined();
  const now = Date.now();
  const old = new Date(now - 60_000);
  utimesSync(artifactDir, old, old);
  cleanupOldArtifacts(dirname(artifactDir), 1_000, { now });
  expect(hasPendingLaunchFence(artifactDir)).toBe(true);
  const stale: InteractiveSubagentState = {
    id: basename(artifactDir),
    paneId: "%2",
    mux: "tmux",
    muxServer: socket,
    artifactDir,
    sessionFile: join(cwd, "stale-session.jsonl"),
    cwd,
    name: "stale-reader",
    task: "must not stop a replacement",
    status: "running",
    startedAt: 0,
    launchScriptFile: join(artifactDir, "launch.sh"),
    attachCommand: "",
    selectPaneCommand: "",
  };
  const closePath = join(cwd, "close-attempts");
  const closeAttempts = () =>
    existsSync(closePath) ? readFileSync(closePath, "utf8") : "";
  const previous = closeAttempts();
  await expect(cancelInteractiveDescendantByState(stale)).rejects.toThrow(
    "Pending launch pane is unverified; no stop was attempted",
  );
  expect(closeAttempts()).toBe(previous);
  return {
    payload: existsSync(payload),
    prompt: existsSync(join(artifactDir, prompt!)),
  };
}

it("expires fenced payload after queued tmux allocation is cancelled before dispatch", async () => {
  vi.stubEnv("TMUX_FIXTURE_PAUSE", "allocate");
  const first = startLaunch();
  let artifact: string | undefined;
  try {
    await atPhase("allocate");
    const [active] = findFencedFixtures();
    expect(active).toBeDefined();
    const second = startLaunch();
    await vi.waitFor(() =>
      expect(
        vi
          .mocked(abortableWait)
          .mock.calls.some((call) => call[1] === second.controller.signal),
      ).toBe(true),
    );
    second.controller.abort();
    await expect(second.launch).resolves.toMatchObject({
      isError: true,
      details: { status: "cancelled" },
    });
    const pending = findFencedFixtures().filter((dir) => dir !== active);
    expect(pending).toHaveLength(1);
    [artifact] = pending;
    expect(allocationCommands()).toEqual(["new-session"]);
  } finally {
    writeFileSync(join(cwd, "allocate.release"), "");
    await expect(first.launch).resolves.toMatchObject({
      details: { status: "started" },
    });
  }
  expect(await expireFencedFixture(artifact!)).toEqual({
    payload: false,
    prompt: false,
  });
});

it("expires fenced payload after attached tmux location fails before dispatch", async () => {
  vi.stubEnv("TMUX", `${socket},1,0`);
  vi.stubEnv("TMUX_PANE", "%1");
  vi.stubEnv("TMUX_FIXTURE_FAIL", "location");
  const { launch } = startLaunch("tmux", {}, true);
  await expect(launch).resolves.toMatchObject({
    isError: true,
    details: {
      status: "error",
      error: expect.stringContaining("display-message"),
    },
  });
  expect(existsSync(join(cwd, "location.end"))).toBe(true);
  expect(allocationCommands()).toEqual([]);
  const [artifact] = findFencedFixtures();
  expect(artifact).toBeDefined();
  expect(await expireFencedFixture(artifact!)).toEqual({
    payload: false,
    prompt: false,
  });
});

it.each(["allocate", "enter", "lost reply", "malformed reply"] as const)(
  "compares fence TTL after tmux %s rejection",
  async (phase) => {
    if (phase === "lost reply") vi.stubEnv("TMUX_FIXTURE_TIMEOUT", "allocate");
    else if (phase === "malformed reply")
      writeFileSync(join(cwd, "malformed-allocate"), "");
    else vi.stubEnv("TMUX_FIXTURE_FAIL", phase);
    const { launch } = startLaunch();
    await expect(launch).resolves.toMatchObject({
      isError: true,
      details: {
        status: "error",
        error: expect.stringContaining(
          phase.endsWith("reply") ? "may have allocated a pane" : "failed",
        ),
      },
    });
    expect(allocationCommands()).toEqual(["new-session"]);
    expect(existsSync(join(cwd, "server"))).toBe(phase !== "enter");
    const [artifact] = findFencedFixtures();
    expect(artifact).toBeDefined();
    const retained = phase !== "enter";
    expect(await expireFencedFixture(artifact!)).toEqual({
      payload: retained,
      prompt: retained,
    });
  },
  20_000,
);

it.each(["clean detached auto", "polluted attached explicit"] as const)(
  "runs the parent heartbeat during tmux launch I/O (%s)",
  async (scenario) => {
    const attached = scenario === "polluted attached explicit";
    if (attached) {
      vi.stubEnv("TMUX", `${socket},1,0`);
      vi.stubEnv("TMUX_PANE", "%1");
      vi.stubEnv("WEZTERM_PANE", "404");
      vi.stubEnv("WEZTERM_UNIX_SOCKET", join(cwd, "unrelated.sock"));
    }
    const phases = [
      "allocate",
      ...(attached ? ["title"] : []),
      "send",
      "enter",
      "attach",
    ];
    const heartbeats = new Set<string>();
    const timer = setInterval(() => {
      for (const phase of phases) {
        if (
          existsSync(join(cwd, `${phase}.start`)) &&
          !existsSync(join(cwd, `${phase}.end`))
        )
          heartbeats.add(phase);
      }
    }, 5);
    try {
      const { launch, scope } = startLaunch(attached ? "tmux" : undefined);
      await expect(launch).resolves.toMatchObject({
        details: {
          status: "started",
          mux: "tmux",
          paneId: "%2",
          muxServer: socket,
        },
      });
      expect(scope.interactiveStates.size).toBe(1);
      expect(
        readFileSync(join(cwd, "commands"), "utf8").match(/^send-keys$/gm),
      ).toHaveLength(2);
      expect([...heartbeats]).toEqual(phases);
    } finally {
      clearInterval(timer);
    }
  },
);

it.each(["allocate", "send", "enter"] as const)(
  "rolls back cancellation during tmux %s without resubmitting",
  async (phase) => {
    vi.stubEnv("TMUX_FIXTURE_PAUSE", phase);
    const { launch, controller, scope } = startLaunch();
    try {
      await vi.waitFor(
        () => expect(existsSync(join(cwd, `${phase}.start`))).toBe(true),
        { interval: 5, timeout: 5000 },
      );
      expect(scope.interactiveStates.size).toBe(0);
      if (phase !== "allocate") {
        const [pending] = Object.values(
          loadInteractiveStates(cwd)?.states ?? {},
        );
        expect(pending?.paneId).toBe("%2");
      }
    } finally {
      controller.abort();
      writeFileSync(join(cwd, `${phase}.release`), "");
    }
    await expect(launch).resolves.toMatchObject({
      isError: true,
      details: {
        error: expect.stringContaining("Interactive launch cancelled"),
      },
    });
    expect(readFileSync(join(cwd, "killed"), "utf8")).toBe("%2\n");
    expect(
      readFileSync(join(cwd, "commands"), "utf8").match(/^new-session$/gm),
    ).toHaveLength(1);
    expect(
      readFileSync(join(cwd, "commands"), "utf8").match(/^send-keys$/gm) ?? [],
    ).toHaveLength(phase === "allocate" ? 0 : phase === "send" ? 1 : 2);
    expect(loadInteractiveStates(cwd)?.states ?? {}).toEqual({});
    expect(scope.interactiveStates.size).toBe(0);
  },
);

it.each(["fail", "timeout"] as const)(
  "reports Enter %s once and cleans up the exact pane",
  async (failure) => {
    vi.stubEnv(
      failure === "fail" ? "TMUX_FIXTURE_FAIL" : "TMUX_FIXTURE_TIMEOUT",
      "enter",
    );
    const { launch, scope } = startLaunch();
    await expect(launch).resolves.toMatchObject({
      isError: true,
      details: {
        error:
          failure === "fail"
            ? "[tmux] send-keys Enter failed: exit code 4, stderr: tmux fixture rejected operation"
            : "[tmux] send-keys Enter failed",
      },
    });
    expect(readFileSync(join(cwd, "killed"), "utf8")).toBe("%2\n");
    expect(
      readFileSync(join(cwd, "commands"), "utf8").match(/^send-keys$/gm),
    ).toHaveLength(2);
    expect(loadInteractiveStates(cwd)?.states ?? {}).toEqual({});
    expect(scope.interactiveStates.size).toBe(0);
  },
);

it("does not retry or guess a pane when tmux loses the allocation reply", async () => {
  vi.stubEnv("TMUX_FIXTURE_TIMEOUT", "allocate");
  const { launch, scope } = startLaunch();
  await expect(launch).resolves.toMatchObject({
    isError: true,
    details: {
      error:
        "[tmux] new-session failed; tmux may have allocated a pane. Inspect the server before retrying.",
    },
  });
  expect(readFileSync(join(cwd, "commands"), "utf8")).toBe("new-session\n");
  expect(existsSync(join(cwd, "allocate.end"))).toBe(false);
  expect(loadInteractiveStates(cwd)?.states ?? {}).toEqual({});
  expect(scope.interactiveStates.size).toBe(0);
}, 20_000);

it("reuses the same detached session for overlapping launches without duplicate allocations", async () => {
  const first = startLaunch();
  await vi.waitFor(
    () => expect(existsSync(join(cwd, "allocate.start"))).toBe(true),
    { interval: 5, timeout: 5000 },
  );
  const second = startLaunch();
  const results = await Promise.all([first.launch, second.launch]);
  expect(results).toMatchObject([
    { details: { status: "started", paneId: "%2" } },
    { details: { status: "started", paneId: "%3" } },
  ]);
  const states = Object.values(loadInteractiveStates(cwd)?.states ?? {});
  expect(states).toHaveLength(2);
  expect(new Set(states.map((state) => state.muxSession)).size).toBe(1);
  const calls = readFileSync(join(cwd, "commands"), "utf8").split("\n");
  expect(
    calls.filter((op) =>
      /^(new-session|new-window|has-session|start-server)$/.test(op),
    ),
  ).toEqual(["new-session", "start-server", "new-window"]);
  expect(calls.filter((op) => op === "send-keys")).toHaveLength(4);
});

async function atPhase(phase: string) {
  await vi.waitFor(
    () => expect(existsSync(join(cwd, `${phase}.start`))).toBe(true),
    { interval: 5, timeout: 5000 },
  );
}

function pendingFromFixture(
  manifest?: LineageManifest,
): InteractiveSubagentState {
  const [persisted] = Object.values(loadInteractiveStates(cwd)?.states ?? {});
  const id = manifest?.agentId ?? persisted?.id;
  const paneId = manifest?.pane.paneId ?? persisted?.paneId;
  expect(paneId).toBe("%2");
  const artifactDir = manifest?.artifactDir ?? persisted?.artifactDir;
  const sessionFile = manifest?.childSessionFile ?? persisted?.sessionFile;
  if (!id || !artifactDir || !sessionFile)
    throw new Error("Missing pending fixture identity");
  return {
    id,
    paneId: paneId!,
    parentSessionId: manifest?.ownerSessionId ?? persisted?.parentSessionId,
    mux: "tmux",
    muxServer: manifest?.pane.muxServer ?? persisted?.muxServer,
    muxSession: manifest?.pane.muxSession ?? persisted?.muxSession,
    artifactDir,
    sessionFile,
    cwd,
    name: "fixture",
    task: "inspect",
    status: "running",
    startedAt: 0,
    launchScriptFile: join(artifactDir, "launch.sh"),
    attachCommand: "",
    selectPaneCommand: "",
  };
}

it("does not close a recycled pane after supervisor cancellation", async () => {
  vi.stubEnv("TMUX_FIXTURE_PAUSE", "enter");
  vi.stubEnv("TMUX_FIXTURE_FAIL", "enter");
  const { launch } = startLaunch();
  await atPhase("enter");
  try {
    const pending = pendingFromFixture();
    await cancelInteractiveDescendantByState(pending);
    expect(readFileSync(join(cwd, "killed"), "utf8")).toBe("%2\n");
    writeFileSync(join(cwd, "replacement"), "");
    writeFileSync(join(cwd, "server"), "");
  } finally {
    writeFileSync(join(cwd, "enter.release"), "");
  }
  await expect(launch).resolves.toMatchObject({ isError: true });
  expect(existsSync(join(cwd, "replacement"))).toBe(true);
  expect(readFileSync(join(cwd, "killed"), "utf8")).toBe("%2\n");
  expect(readFileSync(join(cwd, "close-attempts"), "utf8")).toBe("close\n");
});

it("rejects a pending state with a different parent-session owner", async () => {
  vi.stubEnv("TMUX_FIXTURE_PAUSE", "enter");
  const { launch } = startLaunch();
  await atPhase("enter");
  try {
    const pending = pendingFromFixture();
    pending.parentSessionId = "different-parent";
    await expect(cancelInteractiveDescendantByState(pending)).rejects.toThrow(
      "Pending interactive launch ownership changed",
    );
    expect(existsSync(join(cwd, "close-attempts"))).toBe(false);
  } finally {
    writeFileSync(join(cwd, "enter.release"), "");
  }
  await expect(launch).resolves.toMatchObject({
    details: { status: "started" },
  });
  expect(existsSync(join(cwd, "close-attempts"))).toBe(false);
});

it("allocates once when last-pane teardown races detached session selection", async () => {
  writeFileSync(join(cwd, "check-teardown"), "");
  const first = startLaunch();
  const [firstState] = await first.launch.then(() => [
    ...first.scope.interactiveStates.values(),
  ]);
  expect(firstState?.paneId).toBe("%2");
  vi.stubEnv("TMUX_FIXTURE_PAUSE", "has-session");
  const second = startLaunch();
  await atPhase("has-session");
  rmSync(join(cwd, "server"));
  writeFileSync(join(cwd, "has-session.release"), "");
  await expect(second.launch).resolves.toMatchObject({
    details: { status: "started" },
  });
  const ops = readFileSync(join(cwd, "commands"), "utf8").split("\n");
  expect(
    ops.filter((op) => op === "start-server" || op === "has-session"),
  ).toEqual(["start-server"]);
  expect(ops.filter((op) => /^(new-session|new-window)$/.test(op))).toEqual([
    "new-session",
    "new-session",
  ]);
});

function fixtureTree(maxNodes = 2) {
  const root = createRootSpawnTreeContext("tmux-fixture-root", cwd);
  return parseSpawnTreeContext({ ...root, maxNodes });
}

function fixtureNodes() {
  return resolveLineageStorePathsSync(cwd, fixtureTree().rootId).nodesDir;
}

function writeFixtureNode(
  agentId: string,
  paneId: string,
  parentAgentId?: string,
  artifactDir?: string,
) {
  const { rootId } = fixtureTree();
  writeLineageManifestAtomicSync(fixtureNodes(), {
    schemaVersion: 1,
    agentId,
    ...(parentAgentId ? { parentAgentId } : {}),
    rootId,
    rootHash: hashLineageRoot(rootId),
    ownerSessionId: "fixture-owner",
    name: agentId,
    taskPreview: "inspect",
    startedAt: new Date().toISOString(),
    cwd,
    pane: { backend: "tmux", paneId, muxServer: socket },
    ...(artifactDir ? { artifactDir } : {}),
  });
}

it("keeps the parent heartbeat and shares a lineage probe at the retained cap", async () => {
  writeFileSync(join(cwd, "lineage-test"), "");
  writeFixtureNode("dead-parent", "%90");
  writeFixtureNode("live-child", "%91", "dead-parent");
  let heartbeat = false;
  const timer = setInterval(() => {
    if (
      existsSync(join(cwd, "lineage.start")) &&
      !existsSync(join(cwd, "lineage.end"))
    ) {
      writeFileSync(join(cwd, "lineage.release"), "");
      heartbeat = true;
    }
  }, 5);
  try {
    const { launch } = startLaunch(undefined, {
      spawnTreeContext: fixtureTree(),
    });
    await expect(launch).resolves.toMatchObject({
      details: { status: "started" },
    });
  } finally {
    clearInterval(timer);
  }
  expect(readdirSync(fixtureNodes())).toContain("dead-parent.json");
  const commandCount = readFileSync(join(cwd, "commands"), "utf8").match(
    /^list-panes$/gm,
  )?.length;
  expect({ heartbeat, commandCount }).toEqual({
    heartbeat: true,
    commandCount: 1,
  });
});

it("denies admission when an unavailable pane already consumes the cap", async () => {
  writeFileSync(join(cwd, "lineage-unknown"), "");
  writeFixtureNode("unknown", "%90");
  const { launch } = startLaunch(undefined, {
    spawnTreeContext: fixtureTree(1),
  });
  await expect(launch).resolves.toMatchObject({
    isError: true,
    details: { error: expect.stringMatching(/reached max nodes 1/) },
  });
  expect(existsSync(join(cwd, "allocate.start"))).toBe(false);
});

it("retains a fenced node at the cap without probing its pane", async () => {
  const artifactDir = join(cwd, "fenced-child");
  mkdirSync(artifactDir);
  writeFileSync(join(artifactDir, ".pending-launch"), "");
  writeFixtureNode("fenced", "%90", undefined, artifactDir);
  const { launch } = startLaunch(undefined, {
    spawnTreeContext: fixtureTree(1),
  });
  await expect(launch).resolves.toMatchObject({
    isError: true,
    details: { error: expect.stringMatching(/reached max nodes 1/) },
  });
  expect(existsSync(join(cwd, "commands"))).toBe(false);
  expect(readdirSync(fixtureNodes())).toEqual(["fenced.json"]);
});

it("rechecks capacity before publishing a late tmux allocation", async () => {
  vi.stubEnv("TMUX_FIXTURE_PAUSE", "allocate");
  const { launch } = startLaunch(undefined, {
    spawnTreeContext: fixtureTree(1),
  });
  await atPhase("allocate");
  try {
    writeFileSync(join(cwd, "lineage-unknown"), "");
    writeFixtureNode("concurrent", "%90");
  } finally {
    writeFileSync(join(cwd, "allocate.release"), "");
  }
  await expect(launch).resolves.toMatchObject({
    isError: true,
    details: { error: expect.stringMatching(/reached max nodes 1/) },
  });
  expect(existsSync(join(cwd, "send.start"))).toBe(false);
  expect(readFileSync(join(cwd, "killed"), "utf8")).toBe("%2\n");
});

function startWorkflow() {
  const tools: Parameters<ExtensionAPI["registerTool"]>[0][] = [];
  const pi = {
    registerTool: (tool: (typeof tools)[number]) => tools.push(tool),
    registerCommand: vi.fn(),
  } as unknown as ExtensionAPI;
  const scope = createTestSessionScope({ pi, spawnTreeContext: fixtureTree() });
  registerWorkflowTool(pi, scope);
  const tool = tools.find((entry) => entry.name === "workflow")!;
  return tool.execute(
    "tmux-workflow",
    {
      script:
        'export const meta = { name: "tmux", description: "test" };\nreturn await agent("inspect");',
      async: false,
    },
    undefined,
    undefined,
    {
      cwd,
      modelRegistry: {},
      sessionManager: scope.sessionManager,
    } as unknown as Parameters<typeof tool.execute>[4],
  );
}

it.each([
  ["supervisor", "acknowledges"],
  ["lineage", "close error"],
  ["external lineage", "close error"],
  ["none", "ordinary error"],
] as const)(
  "does not restart a cancelled workflow child (%s, %s)",
  async (actor, ack) => {
    vi.stubEnv("TMUX_FIXTURE_PAUSE", "enter");
    if (ack === "ordinary error") vi.stubEnv("TMUX_FIXTURE_FAIL", "enter");
    if (ack === "close error") writeFileSync(join(cwd, "close-error"), "");
    const result = startWorkflow();
    await atPhase("enter");
    if (actor !== "none") {
      const [file] = readdirSync(fixtureNodes());
      const manifest = JSON.parse(
        readFileSync(join(fixtureNodes(), file!), "utf8"),
      ) as LineageManifest;
      const pending = pendingFromFixture(manifest);
      try {
        if (actor === "external lineage") {
          writeFileSync(join(pending.artifactDir, ".cancelled"), "");
          rmSync(join(cwd, "server"));
        } else {
          await cancelInteractiveDescendantByState(pending);
        }
      } finally {
        writeFileSync(join(cwd, "enter.release"), "");
      }
    } else {
      writeFileSync(join(cwd, "enter.release"), "");
    }
    const finished = await result;
    expect(startSubagentJob).toHaveBeenCalledTimes(actor === "none" ? 1 : 0);
    if (actor !== "none")
      expect(finished.details).toMatchObject({ cancelledCount: 1 });
    else
      expect(finished.content[0]).toMatchObject({
        text: expect.stringContaining("in-process control"),
      });
    const commands = readFileSync(join(cwd, "commands"), "utf8");
    expect(commands.match(/^send-keys$/gm)).toHaveLength(2);
    const killed = join(cwd, "killed");
    const closeAttempts = join(cwd, "close-attempts");
    if (actor === "external lineage") {
      expect(existsSync(killed)).toBe(false);
      expect(existsSync(closeAttempts)).toBe(false);
    } else {
      expect(readFileSync(killed, "utf8")).toBe("%2\n");
      expect(readFileSync(closeAttempts, "utf8")).toBe("close\n");
    }
  },
);
