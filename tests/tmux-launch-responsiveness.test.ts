import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadInteractiveStates } from "../src/artifact";
import { __resetMuxInstances } from "../src/multiplexer";
import { clearSessionScopes } from "../src/session-scope";
import { registerInteractiveSubagentTools } from "../src/tools/interactive";
import { createTestSessionScope } from "./session-scope-fixture";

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
case "$op" in
  new-session|split-window) phase=allocate; reply=%2;;
  new-window) phase=allocate; reply=%3;;
  has-session) phase=has-session; reply=;;
  display-message)
    phase=verify
    if [ -e "$TMUX_FIXTURE/enter.end" ]; then phase=attach; fi
    case "\${5:-}" in
      '#{socket_path}') reply="$TMUX_FIXTURE_SOCKET";;
      *) reply="$(printf 'work\\t1\\t0')";;
    esac;;
  select-pane) phase=title; reply=;;
  send-keys)
    phase=send; reply=
    if [ "$4" = Enter ]; then phase=enter; fi;;
  kill-pane)
    phase=kill; reply=
    printf '%s\\n' "$3" >> "$TMUX_FIXTURE/killed";;
  *) exit 65;;
esac
printf '%s\\n' "$op" >> "$TMUX_FIXTURE/commands"
if [ ! -e "$TMUX_FIXTURE/$phase.start" ]; then
  : > "$TMUX_FIXTURE/$phase.start"
  if [ "$phase" = "\${TMUX_FIXTURE_TIMEOUT:-}" ]; then exec /bin/sleep 30; fi
  if [ "$phase" = "\${TMUX_FIXTURE_PAUSE:-}" ]; then
    while [ ! -e "$TMUX_FIXTURE/$phase.release" ]; do /bin/sleep 0.02; done
  else
    /bin/sleep 0.16
  fi
  : > "$TMUX_FIXTURE/$phase.end"
fi
if [ "$phase" = "\${TMUX_FIXTURE_FAIL:-}" ]; then
  printf '%s\\n' 'tmux fixture rejected operation' >&2
  exit 4
fi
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

function startLaunch(mux?: "tmux") {
  const tools: Parameters<ExtensionAPI["registerTool"]>[0][] = [];
  const pi = {
    getFlag: () => false,
    registerTool: (tool: (typeof tools)[number]) => tools.push(tool),
  } as unknown as ExtensionAPI;
  const scope = createTestSessionScope({ pi });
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
        ...(mux ? { background: false } : {}),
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
      "verify",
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
    calls.filter((op) => /^(new-session|new-window|has-session)$/.test(op)),
  ).toEqual(["new-session", "has-session", "new-window"]);
  expect(calls.filter((op) => op === "send-keys")).toHaveLength(4);
});
