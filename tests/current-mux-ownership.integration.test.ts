import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { resolveCurrentMuxContext } from "../src/multiplexer-current-context";
import type { MuxName } from "../src/multiplexer-contracts";

vi.mock("node:child_process", () => ({
  execFileSync: vi.fn(),
  spawn: vi.fn(),
}));
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  lstatSync: (path: string) => ({
    isCharacterDevice: () => true,
    rdev: 0x10000000 + Number(path.slice(-3)),
  }),
}));
const env = {
  TMUX: "/tmp/test-tmux.sock,80,0",
  TMUX_PANE: "%4",
  ZELLIJ: "0",
  ZELLIJ_SESSION_NAME: "test",
  ZELLIJ_PANE_ID: "4",
  HERDR_ENV: "1",
  HERDR_SOCKET_PATH: "/tmp/test-herdr.sock",
  HERDR_PANE_ID: "w1:p2",
  REX_SESSION: "session:12345678-1234-1234-1234-123456789abc",
  REX_BLOCK: "block:12345678-1234-1234-1234-123456789abc",
  REX_SERVER: "unix:///tmp/test-rex.sock",
};

function installNested(
  inner: MuxName,
  outer: MuxName,
  options: { panePid?: number; callerTty?: string } = {},
): void {
  vi.mocked(execFileSync).mockImplementation((file, args) => {
    if (file === "ps") {
      const rows = [
        `${process.pid} 101 ${options.callerTty ?? "pts/2"} node`,
        "101 100 pts/2 sh",
        `100 91 pts/1 ${inner}`,
        "91 90 pts/1 sh",
        `90 1 ? ${outer}`,
        "1 0 ? init",
      ];
      if (process.platform === "linux") return rows.join("\n") + "\n";
      if (args?.[0] === "-axo")
        return (
          rows.map((row) => row.split(" ").slice(0, 2).join(" ")).join("\n") +
          "\n"
        );
      const row = rows.find((row) => row.startsWith(args?.[1] + " "))!;
      return row.replace("pts/", "16/") + "\n";
    }
    const panePid = options.panePid ?? (file === inner ? 101 : 91);
    if (file === "tmux")
      return `%4\t${panePid}\t/dev/${process.platform === "linux" ? "pts/" : "ttys00"}${panePid === 101 ? 2 : 1}\n`;
    if (file === "herdr")
      return JSON.stringify({
        result: { process_info: { shell_pid: panePid } },
      });
    if (file === "rex") return JSON.stringify({ child: { pid: panePid } });
    if (file === "zellij")
      return JSON.stringify([{ id: 4, is_plugin: false, exited: false }]);
    throw new Error("unexpected process boundary");
  });
}

beforeEach(() => vi.resetAllMocks());
afterEach(() => vi.restoreAllMocks());
describe.each(["darwin", "linux"] as const)(
  "process snapshot through live pane ownership on %s",
  (platform) => {
    beforeEach(() => {
      vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    });
    it.each([
      ["tmux", "zellij"],
      ["herdr", "rex"],
      ["rex", "herdr"],
      ["tmux", "herdr"],
      ["herdr", "tmux"],
      ["rex", "zellij"],
    ] as const)(
      "selects inner %s inside %s despite all inherited markers",
      (inner, outer) => {
        installNested(inner, outer);
        expect(resolveCurrentMuxContext(env)).toMatchObject({
          kind: "ready",
          target: { mux: inner },
        });
        expect(spawn).not.toHaveBeenCalled();
        expect(
          vi
            .mocked(execFileSync)
            .mock.calls.every(
              ([, args]) =>
                !args?.some((arg) =>
                  /^(new-pane|new-window|split|create|kill-pane)$/.test(arg),
                ),
            ),
        ).toBe(true);
      },
    );

    it.each(["tmux", "rex"] as const)(
      "rejects unverified inner Zellij instead of selecting outer %s",
      (outer) => {
        installNested("zellij", outer);
        expect(resolveCurrentMuxContext(env).kind).toBe("unavailable");
        expect(spawn).not.toHaveBeenCalled();
      },
    );

    it("rejects outer pane evidence when an inner mux is not verifiable", () => {
      installNested("zellij", "tmux");
      expect(
        resolveCurrentMuxContext({ TMUX: env.TMUX, TMUX_PANE: env.TMUX_PANE })
          .kind,
      ).toBe("unavailable");
    });
    it("accepts verified pane ownership through a PTY wrapper with another TTY", () => {
      installNested("tmux", "zellij", { callerTty: "pts/9" });
      expect(
        resolveCurrentMuxContext({
          TMUX: env.TMUX,
          TMUX_PANE: env.TMUX_PANE,
        }),
      ).toMatchObject({
        kind: "ready",
        target: { mux: "tmux", paneId: "%4" },
      });
    });

    it.each([
      ["same-kind ancestor", "tmux", 91],
      ["same-kind pane-root/server boundary", "tmux", 100],
      ["different-kind ancestor", "zellij", 91],
      ["different-kind pane-root/server boundary", "zellij", 100],
    ] as const)(
      "keeps TMUX ownership unavailable at a %s",
      (_scenario, innerMux, panePid) => {
        installNested(innerMux, "rex", { panePid });
        expect(
          resolveCurrentMuxContext({
            TMUX: env.TMUX,
            TMUX_PANE: env.TMUX_PANE,
          }).kind,
        ).toBe("unavailable");
        expect(execFileSync).toHaveBeenCalledWith(
          "tmux",
          expect.any(Array),
          expect.objectContaining({ shell: false }),
        );
      },
    );
  },
);
