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
import * as fs from "node:fs";
import * as artifact from "../src/artifact";
import { loadInteractiveStates } from "../src/artifact";
import * as interactive from "../src/interactive-tmux";
import {
  cancelInteractiveDescendantByState,
  type InteractiveSubagentState,
} from "../src/interactive-tmux";
import { clearSessionScopes } from "../src/session-scope";
import { registerInteractiveSubagentTools } from "../src/tools/interactive";
import { registerWorkflowTool } from "../src/workflow-tool";
import { createTestSessionScope } from "./session-scope-fixture";

const { startFallback } = vi.hoisted(() => ({ startFallback: vi.fn() }));

vi.mock("../src/helpers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/helpers")>()),
  startSubagentJob: startFallback,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, rmSync: vi.fn(actual.rmSync) };
});

// This executable runs outside the parent. Every command independently waits
// for a parent timer tick, then records whether it happened before CLI exit.
const cli = `#!/bin/sh
set -eu
if [ "$1" = attach ]; then
  phase=attach
  session=$3
  printf '%s\n' "$session" > "$FIXTURE/active-session"
  if [ -e "$FIXTURE/fail-attach" ]; then echo 'attach acknowledgement lost' >&2; exit 1; fi
elif [ "$1" = list-sessions ]; then
  phase=confirm-sessions
  session=$(cat "$FIXTURE/active-session")
elif [ "$1" = delete-session ]; then
  phase=$1
  session=$2
  printf 'delete-session %s\\n' "$2" >> "$FIXTURE/targets"
  if [ -e "$FIXTURE/fail-delete" ]; then echo 'session still exists' >&2; exit 1; fi
else
  [ "$1" = --session ] && [ "$3" = action ] || exit 2
  session=$2
  phase=$4
  if [ "$phase" = list-panes ]; then
    if [ -e "$FIXTURE/created" ]; then phase=after; else phase=before; fi
  fi
fi
touch "$FIXTURE/$phase.ready"
observed=no
for attempt in $(/usr/bin/seq 1 60); do
  if [ -e "$FIXTURE/$phase.tick" ]; then observed=yes; break; fi
  /bin/sleep 0.01
done
printf '%s %s %s\\n' "$phase" "$observed" "$session" >> "$FIXTURE/commands"
case "$phase" in
  confirm-sessions) printf '%s [Created 1s ago]\\n' "$session";;
  before)
    if [ -e "$FIXTURE/starting" ]; then rm "$FIXTURE/starting"; echo "no active session" >&2; exit 1; fi
    if [ -e "$FIXTURE/empty-before" ]; then rm "$FIXTURE/empty-before"; echo '[]'; exit 0; fi
    if [ -e "$FIXTURE/fail-before" ]; then echo malformed; else printf '[{"id":0,"is_plugin":false,"tab_id":0}]\\n'; fi;;
  current-tab-info) printf '{"position":1}\\n';;
  new-tab)
    printf '%s' "$6" > "$FIXTURE/window-name"; touch "$FIXTURE/created"
    printf '%s\\n' "$session" > "$FIXTURE/active-session"
    if [ -e "$FIXTURE/fail-new-tab" ]; then echo 'tab acknowledgement lost' >&2; exit 1; fi
    if [ ! -e "$FIXTURE/no-tab-id" ]; then printf '17\\n'; fi;;
  new-pane) printf '%s' "$8" > "$FIXTURE/title"; touch "$FIXTURE/created"; printf 'terminal_73\\n';;
  after)
    if [ -e "$FIXTURE/fail-after" ]; then rm "$FIXTURE/fail-after"; echo malformed; exit 0; fi
    title=unrelated
    if [ -e "$FIXTURE/title" ]; then title=$(cat "$FIXTURE/title"); fi
    tab_name=launch-heartbeat
    if [ -e "$FIXTURE/window-name" ]; then tab_name=$(cat "$FIXTURE/window-name"); fi
    if [ -e "$FIXTURE/delay-tab-visibility" ]; then
      count=$(cat "$FIXTURE/delay-tab-visibility")
      count=$((count + 1))
      printf '%s' "$count" > "$FIXTURE/delay-tab-visibility"
      if [ "$count" -lt 4 ]; then
        printf '[{"id":0,"is_plugin":false,"tab_id":0}]\\n'
      else
        rm "$FIXTURE/delay-tab-visibility"
        printf '[{"id":0,"is_plugin":false,"tab_id":0},{"id":8,"is_plugin":false,"tab_name":"%s","tab_id":16,"title":"unrelated"},{"id":9,"is_plugin":true,"tab_id":17,"title":"%s"},{"id":9,"is_plugin":false,"tab_name":"%s","tab_id":17,"title":"%s"}]\\n' "unrelated-new-tab" "$title" "$tab_name" "$title"
      fi
    else
      printf '[{"id":0,"is_plugin":false,"tab_id":0},{"id":8,"is_plugin":false,"tab_name":"%s","tab_id":16,"title":"unrelated"},{"id":9,"is_plugin":true,"tab_id":17,"title":"%s"},{"id":9,"is_plugin":false,"tab_name":"%s","tab_id":17,"title":"%s"}]\\n' "unrelated-new-tab" "$title" "$tab_name" "$title"
    fi;;
  write-chars)
    [ "$5" = --pane-id ] && [ "$6" = 9 ] && [ "$7" = -- ] || exit 2
    case "$8" in "exec bash "*) true;; *) exit 2;; esac
    if [ -e "$FIXTURE/fail-write-chars" ]; then echo 'paste rejected' >&2; exit 1; fi;;
  write)
    [ "$5" = --pane-id ] && [ "$6" = 9 ] && [ "$7" = -- ] && [ "$8" = 13 ] || exit 2
    if [ -e "$FIXTURE/stall-write" ]; then exec /bin/sleep 30; fi
    printf 'interactive\\n' >> "$FIXTURE/executions";;
  close-pane)
    [ "$5" = --pane-id ] && [ "$6" = 9 ] || exit 2
    printf 'close-pane %s\n' "$6" >> "$FIXTURE/targets"
    if [ -e "$FIXTURE/fail-close" ]; then echo 'pane still exists' >&2; exit 1; fi;;
  close-tab)
    [ "$5" = --tab-id ] && [ "$6" = 17 ] || exit 2
    printf 'close-tab %s\n' "$6" >> "$FIXTURE/targets"
    if [ -e "$FIXTURE/fail-close" ]; then echo 'tab still exists' >&2; exit 1; fi;;
esac
`;

let cwd: string;

beforeEach(() => {
  clearSessionScopes();
  cwd = mkdtempSync(join(tmpdir(), "zellij-launch-heartbeat-"));
  vi.stubEnv("PATH", `${cwd}:/usr/bin:/bin`);
  vi.stubEnv("FIXTURE", cwd);
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", cwd);
  for (const key of [
    "ZELLIJ",
    "ZELLIJ_SESSION_NAME",
    "ZELLIJ_PANE_ID",
    "TMUX",
    "TMUX_PANE",
    "WEZTERM_PANE",
    "WEZTERM_UNIX_SOCKET",
    "HC_TERMINAL_ID",
    "HC_TERMINAL_SOCKET",
    "HERDR_ENV",
    "HERDR_PANE_ID",
    "HERDR_SOCKET_PATH",
    "REX_SESSION",
    "REX_BLOCK",
    "REX_SERVER",
    "CMUX_SOCKET_PATH",
    "CMUX_WORKSPACE_ID",
    "CMUX_SURFACE_ID",
  ])
    vi.stubEnv(key, undefined);
  writeFileSync(join(cwd, "zellij"), cli, { mode: 0o700 });
  startFallback.mockReset().mockImplementation(() => {
    fs.appendFileSync(join(cwd, "executions"), "in-process\n");
    throw new Error("test fallback entered");
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(fs.rmSync).mockReset();
  vi.unstubAllEnvs();
  clearSessionScopes();
  rmSync(cwd, { force: true, recursive: true });
});

function startLaunch(signal: AbortSignal, background = true) {
  const tools: Parameters<ExtensionAPI["registerTool"]>[0][] = [];
  const pi = {
    getFlag: () => false,
    registerTool: (tool: (typeof tools)[number]) => tools.push(tool),
  } as unknown as ExtensionAPI;
  const scope = createTestSessionScope({ pi });
  registerInteractiveSubagentTools(pi, scope);
  const tool = tools.find((item) => item.name === "subagent_interactive")!;
  const launch = tool.execute(
    "heartbeat-test",
    {
      task: "Check launch responsiveness",
      name: "launch-heartbeat",
      mux: "zellij",
      background,
      parentSessionId: "zellij-rollback-test",
    },
    signal,
    undefined,
    {
      cwd,
      ui: { setStatus: vi.fn() },
      sessionManager: { getSessionId: () => "zellij-heartbeat-test" },
    } as unknown as Parameters<typeof tool.execute>[4],
  );
  return { launch, scope };
}

function parentTimer(phases: string[], beforeTick?: (phase: string) => void) {
  const pending = new Set(phases);
  return setInterval(() => {
    for (const phase of pending) {
      if (!existsSync(join(cwd, `${phase}.ready`))) continue;
      pending.delete(phase);
      beforeTick?.(phase);
      writeFileSync(join(cwd, `${phase}.tick`), "");
    }
  }, 10);
}

function commands(): string[] {
  return readFileSync(join(cwd, "commands"), "utf8").trim().split("\n");
}

function attachedFixture() {
  vi.stubEnv("ZELLIJ", "0");
  vi.stubEnv("ZELLIJ_SESSION_NAME", "zellij-fixture");
  vi.stubEnv("ZELLIJ_PANE_ID", "0");
  vi.stubEnv("TMUX", "/tmp/not-a-real-server,1,2");
  vi.stubEnv("TMUX_PANE", "%8");
  vi.stubEnv("WEZTERM_PANE", "60");
}

function runLaunchWorkflow(signal: AbortSignal, persist = false) {
  // Keep the real launcher and backend, but select the stubbed CLI explicitly
  // to avoid host discovery. Only the injected persistence case needs a row.
  const launch = interactive.launchInteractiveSubagent;
  vi.spyOn(interactive, "launchInteractiveSubagent").mockImplementationOnce(
    (params) =>
      launch({
        ...params,
        muxPreference: "zellij",
        ...(persist ? { parentSessionId: "workflow-test" } : {}),
      }),
  );
  const tools: Parameters<ExtensionAPI["registerTool"]>[0][] = [];
  const pi = {
    getFlag: () => false,
    registerTool: (tool: (typeof tools)[number]) => tools.push(tool),
  } as unknown as ExtensionAPI;
  const scope = createTestSessionScope({ pi });
  registerWorkflowTool(pi, scope);
  const tool = tools.find((item) => item.name === "workflow")!;
  const run = tool.execute(
    "workflow-zellij-launch",
    {
      async: false,
      script:
        'export const meta = { name: "zellij-launch", description: "test" };\n' +
        'return await agent("Check launch", { isolation: "process" });',
    },
    signal,
    undefined,
    { cwd, modelRegistry: {} } as Parameters<typeof tool.execute>[4],
  );
  return { run, scope };
}

function executedLaunchCommands(): string[] {
  const path = join(cwd, "executions");
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : [];
}

it.each(["detached", "attached-tab", "attached-split"] as const)(
  "keeps the parent responsive through the actual %s Zellij launch",
  async (mode) => {
    const attached = mode !== "detached";
    if (attached) attachedFixture();
    const allocation =
      mode === "attached-split"
        ? ["before", "new-pane", "after"]
        : attached
          ? ["before", "current-tab-info", "new-tab", "go-to-tab", "after"]
          : ["attach", "before", "new-tab", "after"];
    const phases = [...allocation, "write-chars", "write"];
    const timer = parentTimer(phases);
    try {
      const { launch, scope } = startLaunch(
        new AbortController().signal,
        mode !== "attached-split",
      );
      const result = await launch;
      expect(result).toMatchObject({
        details: { status: "started", mux: "zellij", paneId: "9" },
      });
      expect(scope.interactiveStates.size).toBe(1);
      const session = commands()[0].split(" ")[2];
      expect(session).toMatch(
        attached ? /^zellij-fixture$/ : /^pi-subagent-[a-f0-9]+$/,
      );
      expect(commands()).toEqual(
        phases.map((phase) => `${phase} yes ${session}`),
      );
    } finally {
      clearInterval(timer);
    }
  },
);

it("does not allocate if the fresh before listing is malformed", async () => {
  attachedFixture();
  writeFileSync(join(cwd, "fail-before"), "");
  const timer = parentTimer(["before"]);
  try {
    const { launch, scope } = startLaunch(new AbortController().signal);
    await expect(launch).resolves.toMatchObject({ isError: true });
    expect(scope.interactiveStates.size).toBe(0);
    expect(commands()).toEqual(["before yes zellij-fixture"]);
  } finally {
    clearInterval(timer);
  }
});

it("verifies the new tab by its unique name when the CLI omits the ID", async () => {
  attachedFixture();
  writeFileSync(join(cwd, "no-tab-id"), "");
  const phases = [
    "before",
    "current-tab-info",
    "new-tab",
    "go-to-tab",
    "after",
    "write-chars",
    "write",
  ];
  const timer = parentTimer(phases);
  try {
    const { launch } = startLaunch(new AbortController().signal);
    await expect(launch).resolves.toMatchObject({
      details: {
        status: "started",
        paneId: "9",
        windowName: expect.stringMatching(/^launch-heartbeat-[a-f0-9]{16}$/),
      },
    });
    expect(commands()).toEqual(phases.map((op) => `${op} yes zellij-fixture`));
  } finally {
    clearInterval(timer);
  }
});

it("does not close an acknowledged tab whose exact terminal is unverified", async () => {
  attachedFixture();
  writeFileSync(join(cwd, "fail-after"), "");
  const phases = [
    "before",
    "current-tab-info",
    "new-tab",
    "go-to-tab",
    "after",
  ];
  const timer = parentTimer(phases);
  try {
    const { launch, scope } = startLaunch(new AbortController().signal);
    await expect(launch).resolves.toMatchObject({
      isError: true,
      details: { error: expect.stringContaining("was not confirmed") },
    });
    expect(scope.interactiveStates.size).toBe(0);
    expect(commands()).toEqual(phases.map((op) => `${op} yes zellij-fixture`));
  } finally {
    clearInterval(timer);
  }
});

it("treats a non-timeout new-tab disconnect with delayed visibility as unconfirmed", async () => {
  attachedFixture();
  writeFileSync(join(cwd, "fail-new-tab"), "");
  writeFileSync(join(cwd, "delay-tab-visibility"), "0");
  const phases = ["before", "current-tab-info", "new-tab"];
  const timer = parentTimer(phases);
  try {
    const { launch } = startLaunch(new AbortController().signal);
    const result = await launch;
    expect(result).toMatchObject({
      isError: true,
      details: { error: expect.stringContaining("was not confirmed") },
    });
    expect(commands()).toEqual(phases.map((op) => `${op} yes zellij-fixture`));
  } finally {
    clearInterval(timer);
  }
});

it.each(["starting", "empty-before"])(
  "retries only the read while a detached server starts (%s)",
  async (condition) => {
    writeFileSync(join(cwd, condition), "");
    const phases = [
      "attach",
      "before",
      "before",
      "new-tab",
      "after",
      "write-chars",
      "write",
    ];
    const timer = parentTimer(phases);
    try {
      const { launch } = startLaunch(new AbortController().signal);
      await expect(launch).resolves.toMatchObject({
        details: { status: "started", paneId: "9" },
      });
      const session = commands()[0].split(" ")[2];
      expect(commands()).toEqual(phases.map((op) => `${op} yes ${session}`));
    } finally {
      clearInterval(timer);
    }
  },
);

it("retires only the new detached session if cancelled during attach", async () => {
  const controller = new AbortController();
  const timer = parentTimer(["attach", "delete-session"], (phase) => {
    if (phase === "attach") controller.abort();
  });
  try {
    const { launch, scope } = startLaunch(controller.signal);
    await expect(launch).resolves.toMatchObject({ isError: true });
    expect(scope.interactiveStates.size).toBe(0);
    const session = commands()[0].split(" ")[2];
    expect(session).toMatch(/^pi-subagent-[a-f0-9]+$/);
    expect(commands()).toEqual([
      `attach yes ${session}`,
      `delete-session yes ${session}`,
    ]);
  } finally {
    clearInterval(timer);
  }
});

it.each(["before", "new-tab", "write-chars", "write"] as const)(
  "cancels during %s without extra mutation, registration or blocking cleanup",
  async (phase) => {
    attachedFixture();
    const controller = new AbortController();
    const all = [
      "before",
      "current-tab-info",
      "new-tab",
      "go-to-tab",
      "after",
      "write-chars",
      "write",
    ];
    const reached =
      phase === "new-tab"
        ? all.slice(0, 5)
        : all.slice(0, all.indexOf(phase) + 1);
    if (phase !== "before") reached.push("close-pane");
    const timer = parentTimer(reached, (pending) => {
      if (pending === phase) controller.abort();
    });
    try {
      const { launch, scope } = startLaunch(controller.signal);
      await expect(launch).resolves.toMatchObject({
        isError: true,
        details: {
          error: expect.stringContaining("Interactive launch cancelled"),
        },
      });
      expect(scope.interactiveStates.size).toBe(0);
      expect(commands()).toEqual(
        reached.map((op) => `${op} yes zellij-fixture`),
      );
    } finally {
      clearInterval(timer);
    }
  },
);

it("bounds a hung Enter acknowledgement and cleans up without resubmitting", async () => {
  attachedFixture();
  writeFileSync(join(cwd, "stall-write"), "");
  const phases = [
    "before",
    "current-tab-info",
    "new-tab",
    "go-to-tab",
    "after",
    "write-chars",
    "write",
    "close-pane",
  ];
  const timer = parentTimer(phases);
  try {
    const { launch, scope } = startLaunch(new AbortController().signal);
    await expect(launch).resolves.toMatchObject({
      isError: true,
      details: { error: "[zellij] write timed out" },
    });
    expect(scope.interactiveStates.size).toBe(0);
    const state = JSON.parse(
      readFileSync(join(cwd, ".pi/subagentura-state.json"), "utf8"),
    );
    expect(state.states).toEqual({});
    expect(commands()).toEqual(phases.map((op) => `${op} yes zellij-fixture`));
  } finally {
    clearInterval(timer);
  }
});

it.each(["detached", "attached-tab"] as const)(
  "retains exact %s rollback evidence when stop is rejected after failed submit",
  async (mode) => {
    if (mode === "attached-tab") attachedFixture();
    const controller = new AbortController();
    const isDetached = mode === "detached";
    writeFileSync(join(cwd, isDetached ? "fail-delete" : "fail-close"), "");
    writeFileSync(join(cwd, "stall-write"), "");
    const phases = isDetached
      ? [
          "attach",
          "before",
          "new-tab",
          "after",
          "write-chars",
          "write",
          "delete-session",
          "confirm-sessions",
        ]
      : [
          "before",
          "current-tab-info",
          "new-tab",
          "go-to-tab",
          "after",
          "write-chars",
          "write",
          "close-pane",
          "after",
        ];
    const timer = parentTimer(phases);
    try {
      const { launch, scope } = startLaunch(controller.signal);
      const result = await launch;
      const targets = existsSync(join(cwd, "targets"))
        ? readFileSync(join(cwd, "targets"), "utf8").trim()
        : `missing; commands=${commands().join(",")}`;
      expect(targets).toMatch(
        isDetached
          ? /^delete-session pi-subagent-[a-f0-9]+$/
          : /^close-pane 9$/,
      );
      expect(result).toMatchObject({
        isError: true,
        details: { error: expect.stringContaining("stop unconfirmed") },
      });
      const persisted = JSON.parse(
        readFileSync(join(cwd, ".pi/subagentura-state.json"), "utf8"),
      );
      expect(Object.keys(persisted.states)).toHaveLength(1);
      expect(Object.values(persisted.states)[0]).toMatchObject({
        mux: "zellij",
        launchUnconfirmed: true,
      });
      {
        const { rehydrateInteractiveSubagents } =
          await import("../src/rehydrate");
        rehydrateInteractiveSubagents(cwd, "zellij-heartbeat-test", [], scope);
        expect(scope.interactiveStates.size).toBe(0);
      }
    } finally {
      clearInterval(timer);
    }
  },
);

it("rejects an uncertain detached session after attach acknowledgement fails", async () => {
  writeFileSync(join(cwd, "fail-attach"), "");
  writeFileSync(join(cwd, "fail-delete"), "");
  const phases = ["attach", "delete-session", "confirm-sessions"];
  const timer = parentTimer(phases);
  try {
    const { launch, scope } = startLaunch(new AbortController().signal);
    await expect(launch).resolves.toMatchObject({
      isError: true,
      details: { error: expect.stringContaining("stop unconfirmed") },
    });
    expect(readFileSync(join(cwd, "targets"), "utf8").trim()).toMatch(
      /^delete-session pi-subagent-[a-f0-9]+$/,
    );
    expect(scope.interactiveStates.size).toBe(0);
  } finally {
    clearInterval(timer);
  }
});

it("rejects an uncertain attached tab after new-tab acknowledgement fails", async () => {
  attachedFixture();
  writeFileSync(join(cwd, "fail-new-tab"), "");
  writeFileSync(join(cwd, "fail-close"), "");
  const phases = ["before", "current-tab-info", "new-tab"];
  const timer = parentTimer(phases);
  try {
    const { launch } = startLaunch(new AbortController().signal);
    await expect(launch).resolves.toMatchObject({
      isError: true,
      details: { error: expect.stringContaining("was not confirmed") },
    });
    expect(existsSync(join(cwd, "targets"))).toBe(false);
    expect(commands()).toEqual(phases.map((op) => `${op} yes zellij-fixture`));
  } finally {
    clearInterval(timer);
  }
});

it("rejects an uncertain attached tab after verification fails", async () => {
  attachedFixture();
  writeFileSync(join(cwd, "fail-after"), "");
  writeFileSync(join(cwd, "fail-close"), "");
  const phases = [
    "before",
    "current-tab-info",
    "new-tab",
    "go-to-tab",
    "after",
  ];
  const timer = parentTimer(phases);
  try {
    const { launch } = startLaunch(new AbortController().signal);
    await expect(launch).resolves.toMatchObject({
      isError: true,
      details: { error: expect.stringContaining("was not confirmed") },
    });
    expect(existsSync(join(cwd, "targets"))).toBe(false);
    expect(commands()).toEqual(phases.map((op) => `${op} yes zellij-fixture`));
  } finally {
    clearInterval(timer);
  }
});

it("surfaces an unconfirmed tab stop after cancellation before registration", async () => {
  attachedFixture();
  writeFileSync(join(cwd, "fail-close"), "");
  const controller = new AbortController();
  const phases = [
    "before",
    "current-tab-info",
    "new-tab",
    "go-to-tab",
    "after",
    "close-pane",
    "after",
  ];
  const timer = parentTimer(phases, (phase) => {
    if (phase === "after") controller.abort();
  });
  try {
    const { launch } = startLaunch(controller.signal);
    await expect(launch).resolves.toMatchObject({
      isError: true,
      details: { error: expect.stringContaining("stop unconfirmed") },
    });
    expect(readFileSync(join(cwd, "targets"), "utf8").trim()).toBe(
      "close-pane 9",
    );
    expect(commands().some((line) => line.includes(" write-chars "))).toBe(
      false,
    );
    expect(existsSync(join(cwd, ".pi/subagentura-state.json"))).toBe(false);
  } finally {
    clearInterval(timer);
  }
});

it("recovers the owned split by title after a failed verification", async () => {
  attachedFixture();
  writeFileSync(join(cwd, "fail-after"), "");
  const phases = ["before", "new-pane", "after", "after", "close-pane"];
  const timer = parentTimer(phases);
  try {
    const { launch, scope } = startLaunch(new AbortController().signal, false);
    await expect(launch).resolves.toMatchObject({ isError: true });
    expect(scope.interactiveStates.size).toBe(0);
    expect(commands()).toEqual(phases.map((op) => `${op} yes zellij-fixture`));
  } finally {
    clearInterval(timer);
  }
});

it("cancels a visible split after typing but before Enter", async () => {
  attachedFixture();
  const controller = new AbortController();
  const phases = ["before", "new-pane", "after", "write-chars", "close-pane"];
  const timer = parentTimer(phases, (phase) => {
    if (phase === "write-chars") controller.abort();
  });
  try {
    const { launch } = startLaunch(controller.signal, false);
    await expect(launch).resolves.toMatchObject({ isError: true });
    expect(commands()).toEqual(phases.map((op) => `${op} yes zellij-fixture`));
  } finally {
    clearInterval(timer);
  }
});

it("lets the launch owner handle a supervisor stop, then fences the old projection", async () => {
  attachedFixture();
  writeFileSync(join(cwd, "fail-close"), "");
  const signal = new AbortController().signal;
  let projected: InteractiveSubagentState | undefined;
  const phases = [
    "before",
    "current-tab-info",
    "new-tab",
    "go-to-tab",
    "after",
    "write-chars",
    "close-pane",
    "after",
  ];
  const timer = parentTimer(phases, (phase) => {
    if (phase !== "write-chars") return;
    const entry = Object.values(loadInteractiveStates(cwd)?.states ?? {})[0];
    if (!entry) return;
    projected = {
      ...entry,
      cwd,
      status: "running",
    } as InteractiveSubagentState;
    cancelInteractiveDescendantByState(projected);
  });
  try {
    const { launch, scope } = startLaunch(signal);
    await expect(launch).resolves.toMatchObject({
      isError: true,
      details: { error: expect.stringContaining("stop unconfirmed") },
    });
    expect(signal.aborted).toBe(false);
    expect(scope.interactiveStates.size).toBe(0);
    expect(projected).toBeDefined();
    expect(() => cancelInteractiveDescendantByState(projected!)).toThrow(
      "Zellij launch is not confirmed",
    );
    expect(commands()).toEqual(phases.map((op) => `${op} yes zellij-fixture`));
  } finally {
    clearInterval(timer);
  }
});

const workflowAllocationPhases = [
  "before",
  "current-tab-info",
  "new-tab",
  "go-to-tab",
  "after",
  "write-chars",
];

it.each([true, false])(
  "handles rejected workflow write-chars with supervisor stop=%s",
  async (stop) => {
    attachedFixture();
    writeFileSync(join(cwd, "fail-write-chars"), "");
    const signal = new AbortController().signal;
    let stopped = false;
    const phases = [...workflowAllocationPhases, "close-pane"];
    const timer = parentTimer(phases, (phase) => {
      if (phase !== "write-chars" || !stop) return;
      const entry = Object.values(loadInteractiveStates(cwd)?.states ?? {})[0];
      if (!entry) return;
      cancelInteractiveDescendantByState({
        ...entry,
        cwd,
        status: "running",
      } as InteractiveSubagentState);
      stopped = true;
    });
    try {
      const { run, scope } = runLaunchWorkflow(signal, true);
      const result = await run;
      expect(stopped, JSON.stringify(result.content)).toBe(stop);
      expect(signal.aborted).toBe(false);
      expect(scope.interactiveStates.size).toBe(0);
      expect(loadInteractiveStates(cwd)?.states).toEqual({});
      expect(commands()).toEqual(
        phases.map((op) => `${op} yes zellij-fixture`),
      );
      expect(readFileSync(join(cwd, "targets"), "utf8").trim()).toBe(
        "close-pane 9",
      );
      expect(result).toMatchObject({
        isError: true,
        details: { status: "error" },
      });
      expect(executedLaunchCommands()).toEqual(stop ? [] : ["in-process"]);
      expect(startFallback).toHaveBeenCalledTimes(stop ? 0 : 1);
      expect(JSON.stringify(result.content)).toContain(
        stop ? "Interactive launch cancelled" : "test fallback entered",
      );
    } finally {
      clearInterval(timer);
    }
  },
);

it.each(["state flag", "fence unlink"] as const)(
  "does not retry a workflow after acknowledged Enter and failed %s",
  async (failure) => {
    attachedFixture();
    let faults = 0;
    const fail = () => {
      faults++;
      throw new Error(`injected ${failure} failure`);
    };
    if (failure === "state flag") {
      vi.spyOn(artifact, "updateInteractiveState").mockImplementationOnce(fail);
    } else {
      const remove = vi.mocked(fs.rmSync).getMockImplementation()!;
      vi.mocked(fs.rmSync).mockImplementation((path, options) => {
        if (String(path).endsWith("/.zellij-launch-unconfirmed")) fail();
        return remove(path, options);
      });
    }
    const phases = [...workflowAllocationPhases, "write", "close-pane"];
    const timer = parentTimer(phases);
    try {
      const { run, scope } = runLaunchWorkflow(
        new AbortController().signal,
        failure === "state flag",
      );
      const result = await run;
      expect(faults, JSON.stringify(result.content)).toBe(1);
      expect(scope.interactiveStates.size).toBe(0);
      expect(commands()).toEqual(
        phases.map((op) => `${op} yes zellij-fixture`),
      );
      expect(readFileSync(join(cwd, "targets"), "utf8").trim()).toBe(
        "close-pane 9",
      );
      expect(result).toMatchObject({
        isError: true,
        details: { status: "error" },
      });
      expect(executedLaunchCommands()).toEqual(["interactive"]);
      expect(startFallback).not.toHaveBeenCalled();
      expect(JSON.stringify(result.content)).toContain(
        `injected ${failure} failure`,
      );
    } finally {
      clearInterval(timer);
    }
  },
);
