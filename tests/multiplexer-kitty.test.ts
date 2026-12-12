import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadInteractiveStates } from "../src/artifact";
import {
  LINEAGE_SCHEMA_VERSION,
  hashLineageRoot,
  projectManifests,
  resolveLineageStorePaths,
  validateLineageManifest,
  writeLineageManifestAtomic,
  type LineageManifest,
} from "../src/interactive-lineage";
import { registerInteractiveSupervisor } from "../src/interactive-supervisor-registration";
import type { InteractiveSupervisorComponent } from "../src/interactive-supervisor-ui";
import { createRootSpawnTreeContext } from "../src/spawn-tree-context";
import {
  cancelInteractiveSubagent,
  cancelInteractiveSubagentByState,
  getLineagePaneLiveness,
  type InteractiveSubagentState,
} from "../src/interactive-tmux";
import {
  __resetMuxInstances,
  isKittyListenAddress,
  isKittyNonce,
  isKittyWindowId,
  MUX_CAPABILITIES,
  resolveMux,
  UnconfirmedLaunchSubmissionError,
  UnconfirmedPaneAllocationError,
  validateMuxLaunchContext,
} from "../src/multiplexer";
import { KittyMultiplexer, kittyLaunchContext } from "../src/multiplexer-kitty";
import { clearSessionScopes } from "../src/session-scope";
import { registerInteractiveSubagentTools } from "../src/tools/interactive";
import {
  typedMarkerDir,
  waitForFakeKittyShells,
  writeStubPi,
} from "./fake-kitty-fixture";
import { createTestSessionScope } from "./session-scope-fixture";

const helper = fileURLToPath(
  new URL("./helpers/fake-kitty.mjs", import.meta.url),
);
const NONCE = "0123456789abcdef";

type LsOverrides = Record<string, unknown>;
interface FakeWindow {
  id: number;
  pid?: number;
  is_active?: boolean;
  cwd?: string;
  shell?: boolean;
  user_vars?: Record<string, string>;
  received?: Array<{ text?: string; bracketedPaste?: string; keys?: string[] }>;
  ls?: LsOverrides;
}
interface FakeTab {
  id: number;
  is_active?: boolean;
  windows: FakeWindow[];
  ls?: LsOverrides;
}
interface FakeState {
  to: string;
  nextWindowId: number;
  nextTabId: number;
  osWindows: Array<{
    id: number;
    is_focused?: boolean;
    tabs: FakeTab[];
    ls?: LsOverrides;
  }>;
  text?: Record<string, { all?: string; screen?: string }>;
  faults?: Array<Record<string, unknown>>;
}
interface Call {
  argv: string[];
  stdin: string;
  start: number;
  end: number;
  hasPassword: boolean;
}

let dir: string;
let socket: string;
let server: string;
let statePath: string;

function initialState(): FakeState {
  return {
    to: server,
    nextWindowId: 10,
    nextTabId: 10,
    osWindows: [
      {
        id: 1,
        is_focused: true,
        tabs: [
          {
            id: 1,
            is_active: true,
            windows: [{ id: 1, pid: 100, is_active: true, user_vars: {} }],
          },
        ],
      },
    ],
  };
}

function readState(): FakeState {
  return JSON.parse(readFileSync(statePath, "utf8")) as FakeState;
}

function writeState(state: FakeState): void {
  writeFileSync(statePath, JSON.stringify(state));
}

function updateState(change: (state: FakeState) => void): void {
  const state = readState();
  change(state);
  writeState(state);
}

function addChild(id = 7, nonce = NONCE, extra: Partial<FakeWindow> = {}) {
  updateState((state) =>
    state.osWindows[0]!.tabs[0]!.windows.push({
      id,
      pid: 200,
      is_active: false,
      user_vars: { pi_subagentura: nonce },
      received: [],
      ...extra,
    }),
  );
}

function fault(entry: Record<string, unknown>): void {
  updateState((state) => (state.faults ??= []).push(entry));
}

function calls(): Call[] {
  const file = join(dir, "calls.ndjson");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Call);
}

function commands(): string[][] {
  return calls().map((call) => call.argv.slice(3));
}

function allWindows(): FakeWindow[] {
  return readState().osWindows.flatMap((os) =>
    os.tabs.flatMap((tab) => tab.windows),
  );
}

function window(id: number): FakeWindow | undefined {
  return allWindows().find((entry) => entry.id === id);
}

function listedFlags(id: number) {
  const listing = JSON.parse(
    execFileSync(
      process.execPath,
      [helper, "@", `--to=${server}`, "--use-password=never", "ls"],
      {
        encoding: "utf8",
        env: { ...process.env, FAKE_KITTY_CALLS: join(dir, "flags.ndjson") },
      },
    ),
  ) as Array<{
    is_focused: unknown;
    tabs: Array<{
      is_active: unknown;
      windows: Array<{ id: number; is_focused: unknown; is_active: unknown }>;
    }>;
  }>;
  for (const os of listing)
    for (const tab of os.tabs)
      for (const entry of tab.windows)
        if (entry.id === id)
          return {
            osWindow: os.is_focused,
            tab: tab.is_active,
            isFocused: entry.is_focused,
            isActive: entry.is_active,
          };
  return undefined;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fake-kitty-"));
  mkdirSync(join(dir, "bin"));
  symlinkSync(helper, join(dir, "bin", "kitty"));
  socket = join(dir, "kitty.sock");
  writeFileSync(socket, "");
  server = `unix:${socket}`;
  statePath = join(dir, "state.json");
  writeState(initialState());
  vi.stubEnv("PATH", `${join(dir, "bin")}${delimiter}${process.env.PATH}`);
  vi.stubEnv("FAKE_KITTY_STATE", statePath);
});

afterEach(async () => {
  await waitForFakeKittyShells(dir);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  __resetMuxInstances();
  clearSessionScopes();
  rmSync(dir, { recursive: true, force: true });
});

const attached = () =>
  ({ kind: "attached", mux: "kitty", paneId: "1", server }) as const;

describe("kitty identity and selection", () => {
  it("accepts only window ids, unix listen addresses, and hex nonces", () => {
    expect(isKittyWindowId("1")).toBe(true);
    expect(isKittyWindowId("9999999999")).toBe(true);
    for (const id of ["0", "01", "-1", "12345678901", "1a", ""])
      expect(isKittyWindowId(id)).toBe(false);
    expect(isKittyListenAddress("unix:/tmp/kitty sock's")).toBe(true);
    expect(isKittyListenAddress("unix:@mykitty-1.2_3")).toBe(true);
    for (const address of [
      "tcp:localhost:1234",
      "fd:3",
      "unix:relative.sock",
      "unix:/tmp/bad\npath",
      "unix:/tmp/bad\0path",
      "unix:@bad/name",
      "unix:@",
      `unix:/${"a".repeat(5000)}`,
    ])
      expect(isKittyListenAddress(address)).toBe(false);
    expect(isKittyNonce(NONCE)).toBe(true);
    expect(isKittyNonce("0123456789ABCDEF")).toBe(false);
    expect(isKittyNonce("0123456789abcde")).toBe(false);
  });

  it("validates attached contexts and rejects a child nonce on the parent", () => {
    expect(() => validateMuxLaunchContext("kitty", attached())).not.toThrow();
    for (const context of [
      { ...attached(), paneId: "0" },
      { ...attached(), server: "tcp:127.0.0.1:9" },
      { ...attached(), server: "unix:kitty.sock" },
      { ...attached(), session: NONCE },
    ])
      expect(() => validateMuxLaunchContext("kitty", context as never)).toThrow(
        "Invalid multiplexer launch context",
      );
    expect(() =>
      validateMuxLaunchContext("kitty", {
        kind: "detached",
        mux: "kitty",
      } as never),
    ).toThrow();
  });

  it("selects an explicit kitty context from the parent markers without commands", () => {
    vi.stubEnv("KITTY_WINDOW_ID", "1");
    vi.stubEnv("KITTY_LISTEN_ON", server);
    const resolved = resolveMux({ preference: "kitty" });
    expect(resolved.adapter.name).toBe("kitty");
    expect(resolved.context).toEqual(attached());
    vi.stubEnv("KITTY_LISTEN_ON", "tcp:localhost:1");
    expect(() => resolveMux({ preference: "kitty" })).toThrow(
      /KITTY_LISTEN_ON/,
    );
    expect(() => kittyLaunchContext({})).toThrow(/KITTY_WINDOW_ID/);
    expect(calls()).toEqual([]);
  });

  it("advertises focus, bounded capture, and the overlay viewer", () => {
    const mux = new KittyMultiplexer();
    expect(mux.capabilities).toBe(MUX_CAPABILITIES.kitty);
    expect(mux.capabilities).toEqual({
      structuredFocus: true,
      boundedCapture: true,
      nativeOverlay: true,
    });
    expect(mux.confirmsPaneStop).toBe(true);
  });
});

describe("kitty pane allocation", () => {
  it.each([true, false])(
    "launches a verified child with background=%s",
    async (background) => {
      vi.stubEnv("KITTY_RC_PASSWORD", "secret");
      const mux = new KittyMultiplexer();
      const created = await mux.createPane({
        context: attached(),
        name: "Review v2!",
        cwd: dir,
        background,
        windowName: "review-v2",
      });
      expect(created).toEqual({
        paneId: "10",
        session: expect.stringMatching(/^[0-9a-f]{16}$/),
        server,
        ...(background ? { windowName: "review-v2" } : {}),
      });
      const [launch, ls] = calls();
      expect(launch!.argv.slice(0, 3)).toEqual([
        "@",
        `--to=${server}`,
        "--use-password=never",
      ]);
      expect(launch!.argv.slice(3)).toEqual([
        "launch",
        background ? "--type=tab" : "--type=window",
        "--keep-focus",
        "--match=window_id:1",
        "--next-to=id:1",
        ...(background ? ["--tab-title=review-v2"] : []),
        "--title=review-v2",
        `--cwd=${dir}`,
        `--var=pi_subagentura=${created.session}`,
        "--",
        "/bin/bash",
        "--noprofile",
        "--norc",
        "-i",
      ]);
      expect(ls!.argv.slice(3)).toEqual(["ls"]);
      expect(calls().every((call) => !call.hasPassword)).toBe(true);
      const tabs = readState().osWindows[0]!.tabs;
      expect(tabs).toHaveLength(background ? 2 : 1);
      expect(tabs.at(-1)!.windows.at(-1)).toMatchObject({
        id: 10,
        is_active: background,
        user_vars: { pi_subagentura: created.session },
      });
      expect(tabs.map((tab) => tab.is_active)).toEqual(
        background ? [true, false] : [true],
      );
    },
  );

  it("refuses unsafe launch inputs before running kitty", async () => {
    const mux = new KittyMultiplexer();
    await expect(
      mux.createPane({
        context: attached(),
        name: "x",
        cwd: "relative/dir",
        background: true,
      }),
    ).rejects.toThrow("absolute working directory");
    await expect(
      mux.createPane({
        context: { ...attached(), server: "tcp:localhost:1" },
        name: "x",
        cwd: dir,
        background: true,
      }),
    ).rejects.toThrow("Invalid multiplexer launch context");
    await expect(
      mux.createPane({ name: "x", cwd: dir, background: true }),
    ).rejects.toThrow("Start Pi inside a kitty window");
    expect(calls()).toEqual([]);
  });

  it.each([
    [
      "a timed-out launch",
      { sub: "launch", delayMs: 3_000, afterEffect: true },
    ],
    ["a misplaced window", { sub: "launch", wrongTab: true }],
    ["a malformed launch reply", { sub: "launch", stdout: "window 10\n" }],
    ["a failed listing", { sub: "ls", exitCode: 1 }],
  ] as const)(
    "closes the nonce-tagged window after %s",
    async (_label, entry) => {
      fault(entry);
      const mux = new KittyMultiplexer(400);
      const failure = mux.createPane({
        context: attached(),
        name: "child",
        cwd: dir,
        background: true,
      });
      await expect(failure).rejects.toBeInstanceOf(
        UnconfirmedPaneAllocationError,
      );
      const close = commands().find(([sub]) => sub === "close-window");
      expect(close).toEqual([
        "close-window",
        expect.stringMatching(/^--match=var:pi_subagentura=[0-9a-f]{16}$/),
        "--ignore-no-match",
      ]);
      expect(allWindows().map((entry) => entry.id)).toEqual([1]);
    },
  );

  it.each([
    ["a non-array listing", '{"env":{"SECRET_ENV_MARKER":"x"}}'],
    ["invalid JSON", '[{"env":SECRET_ENV_MARKER}]'],
  ])("keeps listing output out of errors for %s", async (_label, stdout) => {
    fault({ sub: "ls", stdout });
    addChild(7);
    expect(() =>
      new KittyMultiplexer().sendKeys("7", "x", NONCE, server),
    ).toThrow("malformed window listing");
    fault({ sub: "ls", stdout });
    const error = await new KittyMultiplexer()
      .createPane({
        context: attached(),
        name: "c",
        cwd: dir,
        background: false,
      })
      .catch((caught: unknown) => caught as Error);
    expect(error).toBeInstanceOf(UnconfirmedPaneAllocationError);
    expect((error as Error).message).not.toContain("SECRET");
    expect(String((error as Error).cause)).not.toContain("SECRET");
  });
});

describe("kitty liveness and activity", () => {
  const mux = () => new KittyMultiplexer(2_000);
  const both = async (paneId: string, session?: string, to = server) => {
    const sync = mux().getPaneLiveness(paneId, session, to);
    const async = await mux().getPaneLivenessAsync(paneId, session, to);
    expect(async).toBe(sync);
    return sync;
  };

  it("reports alive only for the listed window with its nonce", async () => {
    addChild();
    expect(await both("7", NONCE)).toBe("alive");
    expect(await both("1")).toBe("alive");
    expect(await both("8", NONCE)).toBe("dead");
    updateState((state) => {
      state.osWindows[0]!.tabs[0]!.windows[1]!.user_vars = {
        pi_subagentura: "fedcba9876543210",
      };
    });
    expect(await both("7", NONCE)).toBe("unknown");
  });

  it("reports unknown, not dead, while the socket cannot be reached", async () => {
    addChild();
    rmSync(socket);
    expect(await both("7", NONCE)).toBe("unknown");
    expect(window(7)).toBeDefined();
  });

  it.each([
    ["a failed listing", { sub: "ls", exitCode: 1 }],
    ["a malformed listing", { sub: "ls", stdout: "[{" }],
    ["an oversized listing", { sub: "ls", oversizeBytes: 4 * 1024 * 1024 + 1 }],
  ])("reports unknown after %s", async (_label, entry) => {
    addChild();
    fault(entry);
    expect(await both("7", NONCE)).toBe("unknown");
  });

  it("never reports dead for an unreachable abstract socket", async () => {
    expect(await both("7", NONCE, "unix:@pi-kitty-test")).toBe("unknown");
    expect(commands()).toEqual([["ls"], ["ls"]]);
  });

  it("rejects malformed identities as unknown without commands", async () => {
    expect(await both("07", NONCE)).toBe("unknown");
    expect(await both("7", "not-a-nonce")).toBe("unknown");
    expect(await both("7", NONCE, "tcp:localhost:1")).toBe("unknown");
    expect(calls()).toEqual([]);
  });

  it("maps the OS window, tab, and window focus flags to activity", async () => {
    addChild(7, NONCE);
    addChild(9, "2222222222222222", { ls: { is_focused: "yes" } });
    const activity = (id: string, nonce?: string) =>
      mux().getPaneActivityAsync(id, nonce, server);
    expect(await activity("1")).toBe("active");
    expect(await activity("7", NONCE)).toBe("inactive");
    expect(await activity("9", "2222222222222222")).toBe("unknown");
    expect(await activity("7", "1111111111111111")).toBe("unknown");
    expect(await activity("11", NONCE)).toBe("unknown");
    await mux().focusPane({ paneId: "7", session: NONCE, server });
    expect(await activity("7", NONCE)).toBe("active");
    expect(await activity("1")).toBe("inactive");
  });

  it("reports a background-tab child inactive although kitty lists it focused", async () => {
    const child = await mux().createPane({
      context: attached(),
      name: "background",
      cwd: dir,
      background: true,
    });
    expect(listedFlags(Number(child.paneId))).toEqual({
      osWindow: true,
      tab: false,
      isFocused: true,
      isActive: true,
    });
    expect(
      await mux().getPaneActivityAsync(child.paneId, child.session, server),
    ).toBe("inactive");
    expect(await mux().getPaneActivityAsync("1", undefined, server)).toBe(
      "active",
    );
  });

  it("reports the parent inactive after its tab is switched away", async () => {
    const child = await mux().createPane({
      context: attached(),
      name: "background",
      cwd: dir,
      background: true,
    });
    await mux().focusPane(child);
    expect(listedFlags(1)).toEqual({
      osWindow: true,
      tab: false,
      isFocused: true,
      isActive: true,
    });
    expect(await mux().getPaneActivityAsync("1", undefined, server)).toBe(
      "inactive",
    );
    expect(
      await mux().getPaneActivityAsync(child.paneId, child.session, server),
    ).toBe("active");
  });

  it("reports a visible child launched with --keep-focus inactive", async () => {
    const child = await mux().createPane({
      context: attached(),
      name: "visible",
      cwd: dir,
      background: false,
    });
    expect(listedFlags(Number(child.paneId))).toEqual({
      osWindow: true,
      tab: true,
      isFocused: false,
      isActive: false,
    });
    expect(
      await mux().getPaneActivityAsync(child.paneId, child.session, server),
    ).toBe("inactive");
    expect(await mux().getPaneActivityAsync("1", undefined, server)).toBe(
      "active",
    );
  });

  it("reports every window inactive while the OS window is unfocused", async () => {
    updateState((state) => {
      state.osWindows[0]!.is_focused = false;
    });
    expect(listedFlags(1)).toMatchObject({ isFocused: false, isActive: true });
    expect(await mux().getPaneActivityAsync("1", undefined, server)).toBe(
      "inactive",
    );
  });

  it.each([
    ["missing tab flags", { tab: { is_active: null, is_focused: null } }],
    ["a non-boolean tab is_active", { tab: { is_active: 1 } }],
    ["a missing OS window is_focused", { os: { is_focused: null } }],
    ["a non-boolean OS window is_focused", { os: { is_focused: "true" } }],
    ["a missing window is_focused", { window: { is_focused: null } }],
  ] as const)("reports unknown activity for %s", async (_label, overrides) => {
    updateState((state) => {
      const os = state.osWindows[0]!;
      if ("os" in overrides) os.ls = overrides.os;
      if ("tab" in overrides) os.tabs[0]!.ls = overrides.tab;
      if ("window" in overrides) os.tabs[0]!.windows[0]!.ls = overrides.window;
    });
    expect(await mux().getPaneActivityAsync("1", undefined, server)).toBe(
      "unknown",
    );
  });

  it("falls back to the tab's is_focused when is_active is absent", async () => {
    updateState((state) => {
      state.osWindows[0]!.tabs[0]!.ls = { is_active: null };
    });
    expect(await mux().getPaneActivityAsync("1", undefined, server)).toBe(
      "active",
    );
  });
});

describe("kitty input, capture, focus, and kill", () => {
  it("sends sanitized bracketed-paste text and a separate Enter", () => {
    addChild();
    const mux = new KittyMultiplexer();
    mux.sendKeys("7", "line one\n\u001b[201~rm -rf ~\r\tdone", NONCE, server);
    mux.sendEnter("7", NONCE, server);
    expect(commands()).toEqual([
      ["ls", `--match=id:7 and var:pi_subagentura=${NONCE}`],
      [
        "send-text",
        `--match=id:7 and var:pi_subagentura=${NONCE}`,
        "--stdin",
        "--bracketed-paste=auto",
      ],
      ["send-key", `--match=id:7 and var:pi_subagentura=${NONCE}`, "enter"],
      ["ls", `--match=id:7 and var:pi_subagentura=${NONCE}`],
    ]);
    expect(window(7)!.received).toEqual([
      { text: "line one\n[201~rm -rf ~\tdone", bracketedPaste: "auto" },
      { keys: ["enter"] },
    ]);
  });

  it("does not report a follow-up as sent if its window closes just before Enter", () => {
    addChild();
    const mux = new KittyMultiplexer();
    mux.sendKeys("7", "follow-up", NONCE, server);
    fault({ sub: "send-key", closeBeforeDelivery: true });
    expect(() => mux.sendEnter("7", NONCE, server)).toThrow(
      /delivery unconfirmed/,
    );
    expect(window(7)).toBeUndefined();
  });

  it("refuses to send to a missing or reused window", () => {
    addChild(7, "fedcba9876543210");
    const mux = new KittyMultiplexer();
    expect(() => mux.sendKeys("7", "hello", NONCE, server)).toThrow(
      "[kitty] ls failed",
    );
    expect(() => mux.sendEnter("8", NONCE, server)).toThrow();
    expect(() => mux.sendKeys("7", "hello", undefined, server)).toThrow(
      "Invalid kitty window identity",
    );
    expect(commands().map(([sub]) => sub)).toEqual(["ls", "send-key", "ls"]);
    expect(window(7)!.received).toEqual([]);
  });

  function typedLine(id: number): string {
    const [typed] = window(id)!.received!;
    return typed!.text!;
  }

  function runLate(line: string): number | null {
    return spawnSync("/bin/bash", ["-c", line], { cwd: dir, stdio: "ignore" })
      .status;
  }

  it("reports a launch only after the child shell runs the submitted line", async () => {
    addChild(7, NONCE, { shell: true, cwd: dir });
    const mux = new KittyMultiplexer();
    await mux.sendLaunchCommand(
      "7",
      "printf ok > launched",
      server,
      () => {},
      NONCE,
    );
    expect(commands().map(([sub]) => sub)).toEqual([
      "ls",
      "send-text",
      "send-key",
    ]);
    const line = typedLine(7);
    expect(line).toMatch(/^: > '.+\/started' && printf ok > launched$/);
    expect(window(7)!.received).toEqual([
      { text: line, bracketedPaste: "disable" },
      { keys: ["enter"] },
    ]);
    await vi.waitFor(() =>
      expect(readFileSync(join(dir, "launched"), "utf8")).toBe("ok"),
    );
    expect(existsSync(typedMarkerDir(line))).toBe(false);
  });

  it("stops before Enter when cancelled and fences the typed line", async () => {
    addChild(7, NONCE, { shell: true, cwd: dir });
    const mux = new KittyMultiplexer();
    let checks = 0;
    await expect(
      mux.sendLaunchCommand(
        "7",
        "touch launched",
        server,
        () => {
          if (++checks === 2) throw new Error("Interactive launch cancelled");
        },
        NONCE,
      ),
    ).rejects.toThrow("Interactive launch cancelled");
    expect(commands().map(([sub]) => sub)).toEqual(["ls", "send-text"]);
    expect(runLate(typedLine(7))).not.toBe(0);
    expect(existsSync(join(dir, "launched"))).toBe(false);
  });

  it("does not trust a successful send-key exit that delivered nothing", async () => {
    addChild(7, NONCE, { shell: true, cwd: dir });
    fault({ sub: "send-key", drop: true });
    const mux = new KittyMultiplexer(300);
    const error = await mux
      .sendLaunchCommand("7", "touch launched", server, () => {}, NONCE)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(UnconfirmedLaunchSubmissionError);
    expect((error as Error).message).toBe("kitty child did not start");
    expect(window(7)!.received).toHaveLength(1);
    expect(runLate(typedLine(7))).not.toBe(0);
    expect(existsSync(join(dir, "launched"))).toBe(false);
  });

  it("does not trust a window listing when the window closes before delivery", async () => {
    addChild(7, NONCE, { shell: true, cwd: dir });
    const mux = new KittyMultiplexer(300);
    let checks = 0;
    await expect(
      mux.sendLaunchCommand(
        "7",
        "touch launched",
        server,
        () => {
          if (++checks === 1)
            updateState((state) => {
              const tab = state.osWindows[0]!.tabs[0]!;
              tab.windows = tab.windows.filter((entry) => entry.id !== 7);
            });
        },
        NONCE,
      ),
    ).rejects.toThrow("kitty child did not start");
    expect(commands().map(([sub]) => sub)).toEqual([
      "ls",
      "send-text",
      "send-key",
    ]);
    expect(existsSync(join(dir, "launched"))).toBe(false);
  });

  it("accepts the child's evidence when kitty never answers the Enter", async () => {
    addChild(7, NONCE, { shell: true, cwd: dir });
    fault({ sub: "send-key", afterEffect: true, delayMs: 3_000 });
    const mux = new KittyMultiplexer(500);
    await mux.sendLaunchCommand(
      "7",
      "printf ok > launched",
      server,
      () => {},
      NONCE,
    );
    await vi.waitFor(() =>
      expect(readFileSync(join(dir, "launched"), "utf8")).toBe("ok"),
    );
  });

  it("reports an unconfirmed submission when the evidence cannot be checked", async () => {
    addChild(7, NONCE, { shell: true, cwd: dir });
    const mux = new KittyMultiplexer(300);
    let checks = 0;
    await expect(
      mux.sendLaunchCommand(
        "7",
        "touch launched",
        server,
        () => {
          if (++checks === 2)
            rmSync(typedMarkerDir(typedLine(7)), { recursive: true });
        },
        NONCE,
      ),
    ).rejects.toBeInstanceOf(UnconfirmedLaunchSubmissionError);
  });

  it("refuses a multi-line launch command before contacting kitty", async () => {
    addChild(7, NONCE, { shell: true, cwd: dir });
    const mux = new KittyMultiplexer();
    await expect(
      mux.sendLaunchCommand(
        "7",
        "true\ntouch launched",
        server,
        () => {},
        NONCE,
      ),
    ).rejects.toThrow("kitty launch commands must be a single line");
    expect(commands()).toEqual([]);
  });

  it("captures scrollback, strips trailing blank lines, and falls back to the screen", async () => {
    addChild();
    updateState((state) => {
      state.text = {
        "7": { all: "one\ntwo\nthree\n\n  \n", screen: "screen" },
      };
    });
    const mux = new KittyMultiplexer();
    const ref = { paneId: "7", session: NONCE, server };
    await expect(
      mux.capturePane(ref, { maxLines: 2, maxBytes: 100 }),
    ).resolves.toEqual({ output: "two\nthree", truncated: true });
    await expect(
      mux.capturePane(ref, { maxLines: 10, maxBytes: 100 }),
    ).resolves.toEqual({ output: "one\ntwo\nthree", truncated: false });
    fault({
      sub: "get-text",
      when: "--extent=all",
      oversizeBytes: 1024 * 1024 + 1,
    });
    await expect(
      mux.capturePane(ref, { maxLines: 10, maxBytes: 100 }),
    ).resolves.toEqual({ output: "screen", truncated: true });
    expect(commands().slice(-2)).toEqual([
      [
        "get-text",
        `--match=id:7 and var:pi_subagentura=${NONCE}`,
        "--extent=all",
      ],
      [
        "get-text",
        `--match=id:7 and var:pi_subagentura=${NONCE}`,
        "--extent=screen",
      ],
    ]);
  });

  it("bounds trailing blank-line stripping to linear time", async () => {
    addChild();
    updateState((state) => {
      state.text = { "7": { all: `${"\n".repeat(500_000)}prompt\n\n` } };
    });
    const started = performance.now();
    await expect(
      new KittyMultiplexer().capturePane(
        { paneId: "7", session: NONCE, server },
        { maxLines: 1, maxBytes: 100 },
      ),
    ).resolves.toEqual({ output: "prompt", truncated: true });
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("requires the child nonce to focus or capture", async () => {
    addChild();
    const ref = { paneId: "7", server };
    const mux = new KittyMultiplexer();
    await expect(mux.focusPane(ref)).rejects.toThrow(
      "Invalid kitty window identity",
    );
    await expect(
      mux.capturePane(ref, { maxLines: 1, maxBytes: 10 }),
    ).rejects.toThrow("Invalid kitty window identity");
    expect(calls()).toEqual([]);
  });

  it("focuses the exact child window", async () => {
    addChild();
    await new KittyMultiplexer().focusPane({
      paneId: "7",
      session: NONCE,
      server,
    });
    expect(window(7)!.is_active).toBe(true);
    expect(window(1)!.is_active).toBe(false);
    await expect(
      new KittyMultiplexer().focusPane({ paneId: "7", session: "x", server }),
    ).rejects.toThrow("Invalid kitty window identity");
  });

  it("confirms a stop with a post-close listing", () => {
    addChild();
    new KittyMultiplexer().killPane("7", NONCE, server);
    expect(window(7)).toBeUndefined();
    expect(commands()[0]).toEqual([
      "close-window",
      `--match=id:7 and var:pi_subagentura=${NONCE}`,
      "--ignore-no-match",
    ]);
    expect(commands()[1]).toEqual(["ls"]);
  });

  it("throws when the window survives the close until the deadline", () => {
    addChild();
    fault({ sub: "close-window", keep: true });
    const started = performance.now();
    expect(() =>
      new KittyMultiplexer(400).killPane("7", NONCE, server),
    ).toThrow("not confirmed");
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(window(7)).toBeDefined();
  });

  it("does not confirm a stop while the socket cannot be reached", () => {
    addChild();
    rmSync(socket);
    expect(() => new KittyMultiplexer().killPane("7", NONCE, server)).toThrow(
      "[kitty] close-window failed",
    );
    expect(window(7)).toBeDefined();
  });

  it.each(["socket unavailable", "nonce removed", "nonce changed"])(
    "does not record a cancellation with %s",
    (reason) => {
      addChild();
      const artifactDir = join(dir, "artifacts");
      mkdirSync(artifactDir);
      const state: InteractiveSubagentState = {
        id: "0123456789abcdef",
        name: "child",
        task: "test",
        mux: "kitty",
        paneId: "7",
        muxSession: NONCE,
        muxServer: server,
        cwd: dir,
        sessionFile: join(dir, "child.jsonl"),
        artifactDir,
        launchScriptFile: "",
        attachCommand: "",
        selectPaneCommand: "",
        status: "running",
        startedAt: Date.now(),
      };
      if (reason === "socket unavailable") {
        rmSync(socket);
      } else {
        updateState((state) => {
          state.osWindows[0]!.tabs[0]!.windows[1]!.user_vars =
            reason === "nonce removed"
              ? {}
              : { pi_subagentura: "fedcba9876543210" };
        });
      }
      const failure =
        reason === "socket unavailable"
          ? "[kitty] close-window failed"
          : "not confirmed";
      expect(() =>
        cancelInteractiveSubagent(
          state.id,
          "cancel_interactive_subagent",
          state,
        ),
      ).toThrow(failure);
      expect(() => cancelInteractiveSubagentByState(state)).toThrow(failure);
      expect(state.status).toBe("running");
      expect(existsSync(join(artifactDir, ".cancelled"))).toBe(false);
      expect(existsSync(join(artifactDir, "events.ndjson"))).toBe(false);
      expect(window(7)).toBeDefined();
    },
  );

  it("throws when the stop cannot be listed", () => {
    addChild();
    fault({ sub: "close-window", exitCode: 1, stderr: "denied" });
    fault({ sub: "ls", exitCode: 1, times: 1 });
    expect(() => new KittyMultiplexer().killPane("7", NONCE, server)).toThrow(
      "[kitty] close-window failed: exit code 1, stderr: denied",
    );
  });
});

describe("kitty viewer and attach commands", () => {
  it("returns false without parent markers and never runs kitty", async () => {
    await expect(
      new KittyMultiplexer().showNativeViewer("title", "content"),
    ).resolves.toBe(false);
    vi.stubEnv("KITTY_WINDOW_ID", "1");
    vi.stubEnv("KITTY_LISTEN_ON", "tcp:localhost:1");
    await expect(
      new KittyMultiplexer().showNativeViewer("title", "content"),
    ).resolves.toBe(false);
    expect(calls()).toEqual([]);
  });

  it("shows sanitized content from a private file that the overlay removes", async () => {
    const temp = join(dir, "tmp");
    mkdirSync(temp);
    const shown = join(dir, "overlay.out");
    vi.stubEnv("TMPDIR", temp);
    vi.stubEnv("FAKE_KITTY_OVERLAY_OUT", shown);
    vi.stubEnv("KITTY_WINDOW_ID", "1");
    vi.stubEnv("KITTY_LISTEN_ON", server);
    const secret = "token=hunter2";
    await expect(
      new KittyMultiplexer().showNativeViewer(
        "#(evil)\u001b]0;x\u0007",
        `body\u001b[31m red\n${secret}`,
      ),
    ).resolves.toBe(true);
    const [launch] = commands();
    expect(launch!.slice(0, 9)).toEqual([
      "launch",
      "--type=overlay",
      "--match=window_id:1",
      "--next-to=id:1",
      "--title=(evil) ]0;x",
      "--",
      "/bin/sh",
      "-c",
      '{ rm -rf -- "$1"; cat; } < "$1/snapshot"; printf "\\nPress Enter to close"; read _',
    ]);
    expect(launch!.slice(9, 10)).toEqual(["sh"]);
    expect(launch!.join("\n")).not.toContain(secret);
    expect(readdirSync(temp)).toEqual([]);
    await vi.waitFor(() =>
      expect(readFileSync(shown, "utf8")).toContain(
        `body[31m red\n${secret}\nPress Enter to close`,
      ),
    );
  });

  it("closes an overlay that never reads its file and removes the file", async () => {
    const temp = join(dir, "tmp");
    mkdirSync(temp);
    vi.stubEnv("TMPDIR", temp);
    vi.stubEnv("KITTY_WINDOW_ID", "1");
    vi.stubEnv("KITTY_LISTEN_ON", server);
    fault({ sub: "launch", skipProgram: true });
    await expect(
      new KittyMultiplexer(300).showNativeViewer("t", "c"),
    ).resolves.toBe(false);
    expect(commands().map(([sub]) => sub)).toEqual(["launch", "close-window"]);
    expect(allWindows().map((entry) => entry.id)).toEqual([1]);
    expect(readdirSync(temp)).toEqual([]);
  });

  it("removes the file when the overlay cannot be launched", async () => {
    const temp = join(dir, "tmp");
    mkdirSync(temp);
    vi.stubEnv("TMPDIR", temp);
    vi.stubEnv("KITTY_WINDOW_ID", "1");
    vi.stubEnv("KITTY_LISTEN_ON", server);
    fault({ sub: "launch", exitCode: 1 });
    await expect(
      new KittyMultiplexer().showNativeViewer("t", "c"),
    ).resolves.toBe(false);
    expect(readdirSync(temp)).toEqual([]);
  });

  it("returns false without kitty when the private file cannot be created", async () => {
    vi.stubEnv("TMPDIR", join(dir, "missing"));
    vi.stubEnv("KITTY_WINDOW_ID", "1");
    vi.stubEnv("KITTY_LISTEN_ON", server);
    await expect(
      new KittyMultiplexer().showNativeViewer("t", "c"),
    ).resolves.toBe(false);
    expect(calls()).toEqual([]);
  });

  it("builds copy-paste commands that refuse password negotiation", () => {
    const commandsFor = new KittyMultiplexer().buildAttachCommands({
      paneId: "7",
      session: NONCE,
      server: "unix:/tmp/it's here/kitty.sock",
    });
    const expected = `kitty @ '--to=unix:/tmp/it'\\''s here/kitty.sock' --use-password=never focus-window '--match=id:7 and var:pi_subagentura=${NONCE}'`;
    expect(commandsFor).toEqual({
      attachCommand: expected,
      focusCommand: expected,
    });
    expect(() =>
      new KittyMultiplexer().buildAttachCommands({ paneId: "7", server }),
    ).toThrow("Invalid kitty window identity");
  });

  it("runs the copy-paste command exactly as the backend would", () => {
    addChild();
    const { attachCommand } = new KittyMultiplexer().buildAttachCommands({
      paneId: "7",
      session: NONCE,
      server,
    });
    execFileSync("/bin/sh", ["-c", attachCommand], {
      env: { ...process.env, KITTY_RC_PASSWORD: "private password" },
    });
    expect(calls().map((call) => call.argv)).toEqual([
      [
        "@",
        `--to=${server}`,
        "--use-password=never",
        "focus-window",
        `--match=id:7 and var:pi_subagentura=${NONCE}`,
      ],
    ]);
    expect(window(7)!.is_active).toBe(true);
  });
});

describe("kitty allowlists", () => {
  function manifest(pane: LineageManifest["pane"]): LineageManifest {
    return {
      schemaVersion: LINEAGE_SCHEMA_VERSION,
      agentId: "kitty-agent",
      rootId: "root",
      rootHash: hashLineageRoot("root"),
      ownerSessionId: "owner",
      name: "kitty agent",
      taskPreview: "task",
      startedAt: "2026-12-01T10:00:00Z",
      cwd: "/work",
      pane,
      artifactDir: "/artifacts/kitty-agent",
    };
  }

  it("validates and projects lineage only with the nonce and socket", async () => {
    const valid = validateLineageManifest(
      manifest({
        backend: "kitty",
        paneId: "7",
        muxSession: NONCE,
        muxServer: server,
      }),
    );
    const projection = await projectManifests(
      [valid],
      hashLineageRoot("root"),
      () => false,
      { maxNodes: 1 },
    );
    expect(projection.roots[0]?.state).toBe("actionable");
    expect(() =>
      validateLineageManifest(
        manifest({ backend: "kitty", paneId: "7", muxServer: server }),
      ),
    ).toThrow("kitty window identity is incomplete or malformed");
  });

  it("probes lineage liveness through the kitty backend", () => {
    addChild();
    const pane = {
      backend: "kitty",
      paneId: "7",
      muxSession: NONCE,
      muxServer: server,
    };
    expect(getLineagePaneLiveness(manifest(pane))).toBe("alive");
    expect(getLineagePaneLiveness(manifest({ ...pane, paneId: "8" }))).toBe(
      "dead",
    );
  });
});

describe("kitty supervisor projection", () => {
  it("probes and renders a persisted kitty lineage node", async () => {
    addChild();
    const rootId = "kitty-root";
    const sessionRoot = join(dir, "sessions");
    const paths = await resolveLineageStorePaths(sessionRoot, rootId);
    await writeLineageManifestAtomic(paths.nodesDir, {
      schemaVersion: LINEAGE_SCHEMA_VERSION,
      agentId: "kitty-node",
      rootId,
      rootHash: hashLineageRoot(rootId),
      ownerSessionId: rootId,
      name: "agent-kitty-node",
      taskPreview: "inspect kitty",
      startedAt: new Date(Date.now() - 5_000).toISOString(),
      cwd: dir,
      pane: {
        backend: "kitty",
        paneId: "7",
        muxSession: NONCE,
        muxServer: server,
      },
      artifactDir: join(dir, "artifacts", "kitty-node"),
    });
    const context = createRootSpawnTreeContext(rootId, sessionRoot);
    const scope = createTestSessionScope({
      sessionManager: { getSessionId: () => rootId },
      spawnTreeContext: context,
    });
    let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
    registerInteractiveSupervisor(
      {
        registerCommand: (
          _name: string,
          command: { handler: typeof handler },
        ) => {
          handler = command.handler;
        },
        registerShortcut: vi.fn(),
      } as never,
      scope,
      context,
    );
    let rendered = "";
    const custom = vi.fn(async (factory: Function) => {
      const component = factory(
        { requestRender: vi.fn() },
        undefined,
        undefined,
        vi.fn(),
      ) as InteractiveSupervisorComponent;
      rendered = component.render(200).join("\n");
      return { kind: "close" };
    });
    await handler?.("", {
      ui: { custom, confirm: vi.fn(), notify: vi.fn(), setStatus: vi.fn() },
      sessionManager: { getSessionId: () => rootId },
    });
    expect(rendered).toContain("agent-kitty-node");
    expect(commands()).toContainEqual(["ls"]);
  });
});

describe("kitty interactive launch", () => {
  function launcher() {
    const tools: Parameters<ExtensionAPI["registerTool"]>[0][] = [];
    const pi = {
      getFlag: () => false,
      registerTool: (tool: (typeof tools)[number]) => tools.push(tool),
    } as unknown as ExtensionAPI;
    const scope = createTestSessionScope({ pi });
    registerInteractiveSubagentTools(pi, scope);
    const tool = tools.find((entry) => entry.name === "subagent_interactive")!;
    const launch = tool.execute(
      "kitty-launch",
      { name: "kitty child", task: "Check kitty launch", mux: "kitty" },
      new AbortController().signal,
      undefined,
      {
        cwd: dir,
        ui: { setStatus: vi.fn() },
        sessionManager: { getSessionId: () => "kitty-parent" },
      } as unknown as Parameters<typeof tool.execute>[4],
    );
    return { launch, scope };
  }

  it("keeps parent timers running through every remote-control request", async () => {
    writeStubPi(join(dir, "bin"));
    vi.stubEnv("KITTY_WINDOW_ID", "1");
    vi.stubEnv("KITTY_LISTEN_ON", server);
    vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", dir);
    for (const sub of ["launch", "ls", "send-text", "send-key"])
      fault({ sub, delayMs: 300 });
    const ticks: number[] = [];
    const timer = setInterval(() => ticks.push(Date.now()), 10);
    try {
      const { launch, scope } = launcher();
      await expect(launch).resolves.toMatchObject({
        details: { status: "started", mux: "kitty", paneId: "10" },
      });
      expect(scope.interactiveStates.size).toBe(1);
    } finally {
      clearInterval(timer);
    }
    const sequence = calls();
    expect(sequence.map((call) => call.argv[3])).toEqual([
      "launch",
      "ls",
      "ls",
      "send-text",
      "send-key",
    ]);
    for (const call of sequence)
      expect(
        ticks.some((tick) => tick > call.start + 50 && tick < call.end - 50),
      ).toBe(true);
    const send = sequence[3]!;
    const script = /^: > '.+\/started' && exec \/bin\/bash '(.*)'$/.exec(
      send.stdin,
    )![1]!;
    expect(readFileSync(script, "utf8")).toContain(
      `export PATH='${process.env.PATH}'`,
    );
    const [record] = Object.values(loadInteractiveStates(dir)?.states ?? {});
    expect(record).toMatchObject({
      mux: "kitty",
      paneId: "10",
      muxSession: expect.stringMatching(/^[0-9a-f]{16}$/),
      muxServer: server,
    });
  });
});
