import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  MAX_CAPTURE_READ_BYTES,
  sanitizeViewerTitle,
  type MuxLaunchContext,
  type PaneRef,
} from "../src/multiplexer-contracts";
import { KittyMultiplexer } from "../src/multiplexer-kitty";
import {
  ambientKittyAddresses,
  assertDisposableKittyTarget,
  compareKittyVersions,
  KITTY_MIN_VERSION,
  kittyIntegrationRequest,
  parseKittyVersion,
  type DisposableKittyTarget,
} from "./helpers/kitty-integration-guard";
import {
  effectiveFocus,
  flattenListing,
  focusSnapshot,
  kittyFreeEnv,
  kittyRc,
  kittyRcOk,
  listRaw,
  listWindows,
  type ListedWindow,
} from "./helpers/kitty-real";
import { waitForMuxValue as waitFor } from "./helpers/mux-cli";

const request = kittyIntegrationRequest(process.env);
const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const fakeKitty = fileURLToPath(
  new URL("./helpers/fake-kitty.mjs", import.meta.url),
);
const ownershipProbe = fileURLToPath(
  new URL("./helpers/kitty-ownership-probe.mjs", import.meta.url),
);
const SLOW = { timeout: 90_000 };

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function positive(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function assertListingContract(listing: unknown, label: string): void {
  expect(Array.isArray(listing), `${label}: top level is an array`).toBe(true);
  for (const osWindow of listing as unknown[]) {
    expect(isRecord(osWindow), `${label}: OS window object`).toBe(true);
    const os = osWindow as Json;
    expect(positive(os.id), `${label}: OS window id`).toBe(true);
    expect(typeof os.is_focused, `${label}: OS window is_focused`).toBe(
      "boolean",
    );
    expect(Array.isArray(os.tabs), `${label}: tabs array`).toBe(true);
    for (const tab of os.tabs as unknown[]) {
      expect(isRecord(tab), `${label}: tab object`).toBe(true);
      expect(positive((tab as Json).id), `${label}: tab id`).toBe(true);
      expect(typeof (tab as Json).is_active, `${label}: tab is_active`).toBe(
        "boolean",
      );
      expect(Array.isArray((tab as Json).windows), `${label}: windows`).toBe(
        true,
      );
      for (const window of (tab as Json).windows as unknown[]) {
        expect(isRecord(window), `${label}: window object`).toBe(true);
        const entry = window as Json;
        expect(positive(entry.id), `${label}: window id`).toBe(true);
        expect(positive(entry.pid), `${label}: window pid`).toBe(true);
        expect(typeof entry.is_focused, `${label}: is_focused`).toBe("boolean");
        expect(isRecord(entry.user_vars), `${label}: user_vars object`).toBe(
          true,
        );
        for (const value of Object.values(entry.user_vars as Json))
          expect(typeof value, `${label}: user_vars values`).toBe("string");
      }
    }
  }
}

function windowFieldTypes(
  listing: unknown,
  id: string | number,
): Record<string, string> | undefined {
  for (const osWindow of listing as Json[])
    for (const tab of osWindow.tabs as Json[])
      for (const window of tab.windows as Json[])
        if (String(window.id) === String(id))
          return Object.fromEntries(
            ["id", "pid", "is_focused", "user_vars"].map((key) => [
              key,
              typeof window[key],
            ]),
          );
  return undefined;
}

function otherNonce(nonce: string): string {
  return `${nonce[0] === "0" ? "1" : "0"}${nonce.slice(1)}`;
}

function activityFor(window: ListedWindow): string {
  const focused = effectiveFocus(window);
  return focused === undefined ? "unknown" : focused ? "active" : "inactive";
}

function byId(
  windows: readonly ListedWindow[],
  id: string | number,
): ListedWindow | undefined {
  return windows.find((window) => String(window.id) === String(id));
}

describe.skipIf(!request)("kitty backend against a disposable kitty", () => {
  let target: DisposableKittyTarget | undefined;
  let mux: KittyMultiplexer;
  let work: string;
  let children: PaneRef[] = [];
  let extraWindows: string[] = [];

  function disposable(): DisposableKittyTarget {
    if (!target) throw new Error("the disposable kitty guard did not pass");
    return target;
  }

  function context(): MuxLaunchContext {
    const { windowId, server } = disposable();
    return { kind: "attached", mux: "kitty", paneId: windowId, server };
  }

  async function spawnChild(background: boolean, name: string) {
    const ref = await mux.createPane({
      context: context(),
      name,
      cwd: work,
      background,
    });
    children.push(ref);
    return ref;
  }

  async function capture(ref: PaneRef): Promise<string> {
    return (await mux.capturePane(ref, { maxLines: 200, maxBytes: 64 * 1024 }))
      .output;
  }

  async function waitForOutput(ref: PaneRef, text: string, timeoutMs = 15_000) {
    return waitFor(
      async () => ((await capture(ref)).includes(text) ? true : undefined),
      `kitty window ${ref.paneId} never showed ${JSON.stringify(text)}`,
      timeoutMs,
    );
  }

  async function waitForPrompt(ref: PaneRef) {
    await waitFor(
      async () => (/\$\s*$/.test(await capture(ref)) ? true : undefined),
      `kitty window ${ref.paneId} never showed a bash prompt`,
    );
  }

  beforeAll(async () => {
    target = assertDisposableKittyTarget(request!, ambientKittyAddresses());
    const version = parseKittyVersion(
      execFileSync("kitty", ["--version"], {
        encoding: "utf8",
        env: kittyFreeEnv(),
        timeout: 5_000,
      }),
    );
    expect(version, "kitty --version output").toBeDefined();
    expect(
      compareKittyVersions(version!, KITTY_MIN_VERSION),
      `kitty ${version} is older than the tested ${KITTY_MIN_VERSION}`,
    ).toBeGreaterThanOrEqual(0);
    expect(
      byId(await listWindows(target), target.windowId),
      "PI_SUBAGENTURA_TEST_KITTY_WINDOW_ID is not a window of the disposable kitty",
    ).toBeDefined();
    mux = new KittyMultiplexer();
    work = realpathSync(mkdtempSync(join(tmpdir(), "pi-kitty-it-")));
  });

  afterEach(async () => {
    if (!target) return;
    for (const ref of children)
      await kittyRc(target, [
        "close-window",
        `--match=var:pi_subagentura=${ref.session}`,
        "--ignore-no-match",
      ]);
    for (const id of extraWindows)
      await kittyRc(target, [
        "close-window",
        `--match=id:${id}`,
        "--ignore-no-match",
      ]);
    children = [];
    extraWindows = [];
  });

  afterAll(() => {
    if (work) rmSync(work, { recursive: true, force: true });
  });

  it("targets only the verified disposable instance", () => {
    expect(disposable().server).toBe(request!.server);
  });

  it("lists the ls fields the fake kitty reproduces", SLOW, async () => {
    const kitty = disposable();
    const real = await listRaw(kitty);
    assertListingContract(real, "real kitty");

    const stateDir = mkdtempSync(join(work, "fake-"));
    const statePath = join(stateDir, "state.json");
    const fakeServer = `unix:${join(stateDir, "kitty.sock")}`;
    writeFileSync(join(stateDir, "kitty.sock"), "");
    writeFileSync(
      statePath,
      JSON.stringify({
        to: fakeServer,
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
                windows: [
                  { id: 1, pid: 100, is_active: true, user_vars: {} },
                  {
                    id: 2,
                    pid: 101,
                    is_active: false,
                    user_vars: { pi_subagentura: "0123456789abcdef" },
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    const fake = (args: string[]) =>
      execFileSync(
        process.execPath,
        [fakeKitty, "@", `--to=${fakeServer}`, "--use-password=never", ...args],
        {
          encoding: "utf8",
          env: { ...kittyFreeEnv(), FAKE_KITTY_STATE: statePath },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    const fakeListing = JSON.parse(fake(["ls"])) as unknown;
    assertListingContract(fakeListing, "fake kitty");
    const realTypes = windowFieldTypes(real, kitty.windowId);
    expect(realTypes).toBeDefined();
    expect(realTypes).toEqual(windowFieldTypes(fakeListing, 1));

    const child = await spawnChild(true, "kitty contract");
    const match = `id:${child.paneId} and var:pi_subagentura=${child.session}`;
    const filtered = await listRaw(kitty, match);
    assertListingContract(filtered, "real filtered ls");
    const filteredWindows = flattenListing(filtered);
    expect(filteredWindows.map((window) => String(window.id))).toEqual([
      child.paneId,
    ]);
    expect(filteredWindows[0]!.userVars).toMatchObject({
      pi_subagentura: child.session,
    });
    expect(
      flattenListing(
        JSON.parse(
          fake(["ls", "--match=id:2 and var:pi_subagentura=0123456789abcdef"]),
        ),
      ).map((window) => window.id),
    ).toEqual([2]);

    const missing = `id:${child.paneId} and var:pi_subagentura=${otherNonce(child.session!)}`;
    expect((await kittyRc(kitty, ["ls", `--match=${missing}`])).code).not.toBe(
      0,
    );
    expect(() =>
      fake(["ls", "--match=id:2 and var:pi_subagentura=1123456789abcdef"]),
    ).toThrow();
    expect(
      (
        await kittyRc(kitty, [
          "close-window",
          `--match=${missing}`,
          "--ignore-no-match",
        ])
      ).code,
    ).toBe(0);
    expect(byId(await listWindows(kitty), child.paneId)).toBeDefined();
    for (const args of [
      ["send-text", `--match=${missing}`, "--stdin"],
      ["send-key", `--match=${missing}`, "enter"],
    ]) {
      expect((await kittyRc(kitty, args, { input: "x" })).code).toBe(0);
      expect(() =>
        fake([
          args[0]!,
          "--match=id:2 and var:pi_subagentura=1123456789abcdef",
          ...args.slice(2),
        ]),
      ).not.toThrow();
    }
  });

  it(
    "opens a background tab in the parent's OS window without changing focus",
    SLOW,
    async () => {
      const kitty = disposable();
      const before = await listWindows(kitty);
      const knownTabs = new Set(before.map((window) => window.tabId));
      const child = await spawnChild(true, "kitty background");
      expect(child).toMatchObject({ server: kitty.server });
      expect(child.windowName).toBeDefined();
      const after = await listWindows(kitty);
      const parent = byId(after, kitty.windowId)!;
      const listed = byId(after, child.paneId)!;
      expect(listed.osWindowId).toBe(parent.osWindowId);
      expect(listed.tabId).not.toBe(parent.tabId);
      expect(knownTabs.has(listed.tabId)).toBe(false);
      expect(listed.tabActive).toBe(false);
      expect(typeof listed.isFocused).toBe("boolean");
      expect(effectiveFocus(listed)).toBe(false);
      expect(listed.userVars).toMatchObject({ pi_subagentura: child.session });
      expect(focusSnapshot(after, knownTabs)).toEqual(
        focusSnapshot(before, knownTabs),
      );
    },
  );

  it(
    "opens a visible window in the parent's tab without changing focus",
    SLOW,
    async () => {
      const kitty = disposable();
      const before = await listWindows(kitty);
      const knownTabs = new Set(before.map((window) => window.tabId));
      const child = await spawnChild(false, "kitty visible");
      const after = await listWindows(kitty);
      const parent = byId(after, kitty.windowId)!;
      const listed = byId(after, child.paneId)!;
      expect(listed.tabId).toBe(parent.tabId);
      expect(listed.osWindowId).toBe(parent.osWindowId);
      expect(listed.isFocused).toBe(false);
      expect(effectiveFocus(listed)).toBe(false);
      expect(focusSnapshot(after, knownTabs)).toEqual(
        focusSnapshot(before, knownTabs),
      );
    },
  );

  it(
    "delivers dash-leading, backslash, multiline text through --stdin plus Enter",
    SLOW,
    async () => {
      const child = await spawnChild(true, "kitty send");
      await waitForPrompt(child);
      const text =
        "-dash first \\ single \\\\ double \\n literal $HOME\n" +
        "second line ends with \\";
      const viaKeys = join(work, "send-keys.txt");
      const viaLaunch = join(work, "send-launch.txt");

      await mux.sendLaunchCommand(
        child.paneId,
        "head -n 2 > send-keys.txt",
        child.server,
        () => undefined,
        child.session,
      );
      await waitForOutput(child, "> send-keys.txt");
      await new Promise((resolve) => setTimeout(resolve, 300));
      mux.sendKeys(child.paneId, text, child.session, child.server);
      mux.sendEnter(child.paneId, child.session, child.server);
      await waitFor(
        () =>
          existsSync(viaKeys) && readFileSync(viaKeys, "utf8") === `${text}\n`
            ? true
            : undefined,
        "sendKeys/sendEnter did not deliver the exact text",
      );

      await waitForPrompt(child);
      const line = "-dash first \\ single \\\\ double \\n literal $HOME";
      await mux.sendLaunchCommand(
        child.paneId,
        `printf '%s\\n' '${line}' > send-launch.txt`,
        child.server,
        () => undefined,
        child.session,
      );
      await waitFor(
        () =>
          existsSync(viaLaunch) &&
          readFileSync(viaLaunch, "utf8") === `${line}\n`
            ? true
            : undefined,
        "sendLaunchCommand did not deliver the exact text",
      );
    },
  );

  it(
    "fences a launch line that the shell reads after the launch deadline",
    SLOW,
    async () => {
      const child = await spawnChild(true, "kitty fence");
      await waitForPrompt(child);
      mux.sendKeys(child.paneId, "sleep 3", child.session, child.server);
      mux.sendEnter(child.paneId, child.session, child.server);
      await waitForOutput(child, "sleep 3");
      await expect(
        new KittyMultiplexer(500).sendLaunchCommand(
          child.paneId,
          "touch launched-late",
          child.server,
          () => undefined,
          child.session,
        ),
      ).rejects.toThrow("kitty child did not start");
      await waitForOutput(child, "No such file or directory");
      await waitForPrompt(child);
      expect(existsSync(join(work, "launched-late"))).toBe(false);
    },
  );

  it(
    "captures with client-side bounds and falls back to the screen on overflow",
    SLOW,
    async () => {
      const kitty = disposable();
      const child = await spawnChild(true, "kitty capture");
      await waitForPrompt(child);
      await mux.sendLaunchCommand(
        child.paneId,
        "printf 'KITTY_IT_%s\\n' one two three four five",
        child.server,
        () => undefined,
        child.session,
      );
      await waitForOutput(child, "KITTY_IT_five");
      const lines = await mux.capturePane(child, {
        maxLines: 2,
        maxBytes: 4096,
      });
      expect(lines.truncated).toBe(true);
      expect(lines.output.split("\n").length).toBeLessThanOrEqual(2);
      const bytes = await mux.capturePane(child, {
        maxLines: 100,
        maxBytes: 8,
      });
      expect(bytes.truncated).toBe(true);
      expect(Buffer.byteLength(bytes.output)).toBeLessThanOrEqual(8);

      await mux.sendLaunchCommand(
        child.paneId,
        `yes '${"X".repeat(59)}' | head -n 30000; echo KITTY_IT_TAIL_$((6*7))`,
        child.server,
        () => undefined,
        child.session,
      );
      await waitForOutput(child, "KITTY_IT_TAIL_42", 60_000);
      await waitForPrompt(child);
      const match = `--match=id:${child.paneId}`;
      const all = await kittyRcOk(kitty, ["get-text", match, "--extent=all"], {
        maxBuffer: 64 * 1024 * 1024,
      });
      expect(
        Buffer.byteLength(all),
        "scrollback must exceed MAX_CAPTURE_READ_BYTES; start kitty with tests/helpers/kitty-disposable.mjs (scrollback_lines=40000)",
      ).toBeGreaterThan(MAX_CAPTURE_READ_BYTES);
      const screen = await kittyRcOk(kitty, [
        "get-text",
        match,
        "--extent=screen",
      ]);
      const fallback = await mux.capturePane(child, {
        maxLines: 10_000,
        maxBytes: 10 * 1024 * 1024,
      });
      expect(fallback.truncated).toBe(true);
      expect(fallback.output).toBe(screen.trimEnd());
      const bounded = await mux.capturePane(child, {
        maxLines: 3,
        maxBytes: 64,
      });
      expect(bounded.truncated).toBe(true);
      expect(bounded.output.split("\n").length).toBeLessThanOrEqual(3);
      expect(Buffer.byteLength(bounded.output)).toBeLessThanOrEqual(64);
      expect(bounded.output).toContain("KITTY_IT_TAIL_42");
    },
  );

  it("maps effective focus to pane activity", SLOW, async () => {
    const kitty = disposable();
    const child = await spawnChild(true, "kitty activity");
    const windows = await listWindows(kitty);
    const parent = byId(windows, kitty.windowId)!;
    expect(
      await mux.getPaneActivityAsync(kitty.windowId, undefined, kitty.server),
    ).toBe(activityFor(parent));
    expect(
      await mux.getPaneActivityAsync(child.paneId, child.session, child.server),
    ).toBe("inactive");
    expect(
      await mux.getPaneActivityAsync(
        child.paneId,
        otherNonce(child.session!),
        child.server,
      ),
    ).toBe("unknown");
  });

  it("focuses a child window", SLOW, async () => {
    const kitty = disposable();
    const child = await spawnChild(false, "kitty focus");
    try {
      await mux.focusPane(child);
      const listed = await waitFor(async () => {
        const window = byId(await listWindows(kitty), child.paneId);
        return (window?.isActive ?? window?.isFocused) === true
          ? window
          : undefined;
      }, "focus-window did not activate the child");
      expect(
        await mux.getPaneActivityAsync(
          child.paneId,
          child.session,
          child.server,
        ),
      ).toBe(activityFor(listed));
    } finally {
      await kittyRc(kitty, ["focus-window", `--match=id:${kitty.windowId}`]);
    }
  });

  it("launches the overlay viewer over the parent window", SLOW, async () => {
    const kitty = disposable();
    const saved = {
      KITTY_WINDOW_ID: process.env.KITTY_WINDOW_ID,
      KITTY_LISTEN_ON: process.env.KITTY_LISTEN_ON,
    };
    const before = new Set(
      (await listWindows(kitty)).map((window) => window.id),
    );
    let overlay: ListedWindow | undefined;
    const title = "  -Kitty #viewer\ttest ";
    try {
      process.env.KITTY_WINDOW_ID = kitty.windowId;
      process.env.KITTY_LISTEN_ON = kitty.server;
      expect(
        await mux.showNativeViewer(
          title,
          "first viewer line\nsecond \u001b[31mred\u001b[0m line",
        ),
      ).toBe(true);
      const after = await listWindows(kitty);
      const parent = byId(after, kitty.windowId)!;
      overlay = after.find((window) => !before.has(window.id));
      expect(overlay, "overlay window").toBeDefined();
      extraWindows.push(String(overlay!.id));
      expect(overlay!.tabId).toBe(parent.tabId);
      expect(overlay!.title).toBe(sanitizeViewerTitle(title));
      expect(
        await kittyRcOk(kitty, ["ls", `--match=id:${overlay!.id}`]),
      ).not.toContain("first viewer line");
      const text = await waitFor(async () => {
        const output = await kittyRcOk(kitty, [
          "get-text",
          `--match=id:${overlay!.id}`,
        ]);
        return output.includes("Press Enter to close") ? output : undefined;
      }, "the overlay never printed its content");
      expect(text).toContain("first viewer line");
      expect(text).toContain("second [31mred[0m line");
      await kittyRcOk(kitty, [
        "send-key",
        `--match=id:${overlay!.id}`,
        "enter",
      ]);
      await waitFor(
        async () =>
          byId(await listWindows(kitty), overlay!.id) ? undefined : true,
        "the overlay did not close after Enter",
      );
    } finally {
      for (const [key, value] of Object.entries(saved))
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
  });

  it(
    "reports a nonce mismatch as unknown and confirms kills with a listing",
    SLOW,
    async () => {
      const kitty = disposable();
      const child = await spawnChild(true, "kitty kill");
      const wrong = otherNonce(child.session!);
      expect(
        mux.getPaneLiveness(child.paneId, child.session, child.server),
      ).toBe("alive");
      expect(
        await mux.getPaneLivenessAsync(
          child.paneId,
          child.session,
          child.server,
        ),
      ).toBe("alive");
      expect(mux.getPaneLiveness(child.paneId, wrong, child.server)).toBe(
        "unknown",
      );
      expect(
        await mux.getPaneLivenessAsync(child.paneId, wrong, child.server),
      ).toBe("unknown");

      expect(() => mux.killPane(child.paneId, wrong, child.server)).toThrow(
        "not confirmed",
      );
      expect(byId(await listWindows(kitty), child.paneId)).toBeDefined();

      mux.killPane(child.paneId, child.session, child.server);
      expect(byId(await listWindows(kitty), child.paneId)).toBeUndefined();
      expect(
        mux.getPaneLiveness(child.paneId, child.session, child.server),
      ).toBe("dead");
      expect(
        await mux.getPaneLivenessAsync(
          child.paneId,
          child.session,
          child.server,
        ),
      ).toBe("dead");
    },
  );

  it(
    "verifies auto ownership from a process inside a kitty window",
    SLOW,
    async () => {
      const kitty = disposable();
      const runProbe = async (name: string, override?: string) => {
        const output = join(work, `${name}.json`);
        const id = (
          await kittyRcOk(kitty, [
            "launch",
            "--type=tab",
            "--keep-focus",
            `--match=window_id:${kitty.windowId}`,
            `--cwd=${repositoryRoot}`,
            `--title=${name}`,
            "--",
            "/bin/sh",
            "-c",
            '"$0" --experimental-transform-types --no-warnings "$1" "$2" "$3"; exit $?',
            process.execPath,
            ownershipProbe,
            output,
            override ?? "",
          ])
        ).trim();
        extraWindows.push(id);
        const result = await waitFor(
          () =>
            existsSync(output)
              ? (JSON.parse(readFileSync(output, "utf8")) as Json)
              : undefined,
          `ownership probe ${name} wrote no result`,
          30_000,
        );
        expect(result.ok, String(result.error)).toBe(true);
        return { id, result };
      };

      const owned = await runProbe("kitty-owner");
      expect(owned.result.markers).toEqual({
        KITTY_WINDOW_ID: owned.id,
        KITTY_LISTEN_ON: kitty.server,
      });
      const expected = {
        kind: "ready",
        target: { mux: "kitty", paneId: owned.id, server: kitty.server },
      };
      expect(owned.result.sync).toMatchObject(expected);
      expect(owned.result.async).toMatchObject(expected);

      const borrowed = await runProbe("kitty-borrowed", kitty.windowId);
      expect(borrowed.result.sync).toMatchObject({ kind: "unavailable" });
      expect(borrowed.result.async).toMatchObject({ kind: "unavailable" });
    },
  );
});
