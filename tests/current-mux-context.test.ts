import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveCurrentMuxContext } from "../src/multiplexer-current-context";
import type { ProcessContext } from "../src/multiplexer-process-context";
import {
  MultiplexerContextUnavailableError,
  resolveMux,
} from "../src/multiplexer";

const { readContext, nearest, probe } = vi.hoisted(() => ({
  readContext: vi.fn(),
  nearest: vi.fn(),
  probe: vi.fn(),
}));
vi.mock("../src/multiplexer-process-context", () => ({
  readProcessContext: readContext,
  closestMuxAncestor: nearest,
}));
vi.mock("../src/multiplexer-live-probes", () => ({
  probeLiveMuxTarget: probe,
}));
const context = {
  pid: 99,
  processes: new Map(),
  ancestors: [{ pid: 10, parentPid: 20, command: "zellij" }],
} as ProcessContext;
const nested = {
  TMUX: "/tmp/tmux.sock,1,0",
  TMUX_PANE: "%7",
  ZELLIJ: "0",
  ZELLIJ_SESSION_NAME: "work",
  ZELLIJ_PANE_ID: "3",
  HERDR_ENV: "1",
  HERDR_SOCKET_PATH: "/tmp/herdr.sock",
  HERDR_PANE_ID: "w1:p2",
  REX_SESSION: "session:01234567-89ab-cdef-0123-456789abcdef",
  REX_BLOCK: "block:01234567-89ab-cdef-0123-456789abcdef",
  REX_SERVER: "unix:///tmp/rex.sock",
};

describe("current mux ownership", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    readContext.mockReturnValue(context);
    probe.mockReturnValue({ kind: "unknown" });
  });

  it.each(["/tmp/mux sockets #1/live.sock", "/tmp/live.sock "])(
    "preserves exact actual tmux socket %s despite a contradictory named socket",
    (server) => {
      probe.mockImplementation((target) => ({
        kind: "match",
        target,
        distance: 0,
      }));
      expect(
        resolveCurrentMuxContext({
          TMUX: `${server},1,0`,
          TMUX_PANE: "%7",
          PI_SUBAGENTURA_TMUX_SOCKET: "contradictory",
        }),
      ).toEqual({
        kind: "ready",
        target: { mux: "tmux", paneId: "%7", server },
      });
      expect(probe.mock.calls[0]?.[0]).toEqual({
        mux: "tmux",
        paneId: "%7",
        server,
      });
    },
  );

  it("keeps detached fallback free of process and server probes", () => {
    expect(
      resolveCurrentMuxContext({ REX_SERVER: "unix:///tmp/default.sock" }),
    ).toEqual({ kind: "absent" });
    expect(readContext).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });

  it("selects a verified WezTerm pane and rejects incomplete markers", () => {
    probe.mockImplementation((target) => ({
      kind: "match",
      target,
      distance: 0,
    }));
    expect(
      resolveCurrentMuxContext({
        WEZTERM_PANE: "7",
        WEZTERM_UNIX_SOCKET: "/tmp/wezterm.sock",
      }),
    ).toEqual({
      kind: "ready",
      target: { mux: "wezterm", paneId: "7", server: "/tmp/wezterm.sock" },
    });
    expect(resolveCurrentMuxContext({ WEZTERM_PANE: "7" }).kind).toBe(
      "unavailable",
    );
  });

  it.each(["tmux", "zellij", "herdr", "rex"] as const)(
    "selects the live inner %s, not a fixed env priority",
    (mux) => {
      probe.mockImplementation((target) => ({
        kind: "match",
        target,
        distance: target.mux === mux ? 0 : 10,
      }));
      expect(resolveCurrentMuxContext(nested)).toMatchObject({
        kind: "ready",
        target: { mux },
      });
      expect(probe).toHaveBeenCalledTimes(4);
    },
  );

  it("does not let a stale outer marker veto proven inner ownership", () => {
    probe.mockImplementation((target) =>
      target.mux === "tmux"
        ? { kind: "match", target, distance: 1 }
        : { kind: "mismatch" },
    );
    expect(resolveCurrentMuxContext(nested)).toMatchObject({
      kind: "ready",
      target: { mux: "tmux", paneId: "%7" },
    });
  });

  it("refuses equally close or unverified targets instead of guessing", () => {
    probe.mockImplementation((target) => ({
      kind: "match",
      target,
      distance: 1,
    }));
    expect(resolveCurrentMuxContext(nested).kind).toBe("unavailable");
    probe.mockReturnValue({ kind: "unknown" });
    expect(resolveCurrentMuxContext(nested).kind).toBe("unavailable");
  });

  it("does not select a verified outer pane past an unverified inner mux", () => {
    nearest.mockReturnValue({ mux: "zellij", pid: 10 });
    probe.mockImplementation((target) =>
      target.mux === "tmux"
        ? { kind: "match", target, distance: 3 }
        : { kind: "unknown" },
    );
    expect(resolveCurrentMuxContext(nested).kind).toBe("unavailable");
  });

  it("does not let a farther outer mux ancestor veto a closer proven pane root", () => {
    nearest.mockReturnValue({ mux: "zellij", pid: 10 });
    probe.mockImplementation((target) =>
      target.mux === "tmux"
        ? { kind: "match", target, distance: -1 }
        : { kind: "unknown" },
    );
    expect(resolveCurrentMuxContext(nested)).toMatchObject({
      kind: "ready",
      target: { mux: "tmux" },
    });
  });

  it("fails closed without process evidence, including a single live-looking hint", () => {
    readContext.mockReturnValue(undefined);
    expect(
      resolveCurrentMuxContext({ TMUX: "/tmp/tmux.sock,1,0", TMUX_PANE: "%7" })
        .kind,
    ).toBe("unavailable");
    expect(probe).not.toHaveBeenCalled();
  });

  it.each([
    { TMUX: "bad" },
    { TMUX_PANE: "%7" },
    { ZELLIJ: "0" },
    { HERDR_ENV: "1" },
    { TERM_PROGRAM: "rex" },
  ])("does not mistake incomplete markers for detached mode: %j", (env) => {
    expect(resolveCurrentMuxContext(env).kind).toBe("unavailable");
  });

  it("does not forward malformed selectors to backend commands", () => {
    expect(
      resolveCurrentMuxContext({
        ZELLIJ: "1",
        ZELLIJ_SESSION_NAME: "--bad",
        ZELLIJ_PANE_ID: "3",
      }).kind,
    ).toBe("unavailable");
    expect(probe).not.toHaveBeenCalled();
  });
});

it("binds Herdr Core to its injected terminal socket, not a CLI override", () => {
  readContext.mockReturnValue(context);
  probe.mockImplementation((target) => ({
    kind: "match",
    target,
    distance: 0,
  }));
  expect(
    resolveCurrentMuxContext({
      HC_TERMINAL_ID: "t7",
      HC_TERMINAL_SOCKET: "/tmp/herdr-core.sock",
      HC_SOCKET: "/tmp/other.sock",
    }),
  ).toEqual({
    kind: "ready",
    target: { mux: "herdr-core", paneId: "t7", server: "/tmp/herdr-core.sock" },
  });
  expect(
    resolveCurrentMuxContext({
      HC_TERMINAL_ID: "t7",
      HC_SOCKET: "/tmp/other.sock",
    }).kind,
  ).toBe("unavailable");
});

it("blocks detached auto fallback when only the Herdr Core terminal socket is set", () => {
  const env = { HC_TERMINAL_SOCKET: "/tmp/herdr-core.sock" };
  const originalEnv = process.env;
  process.env = env;
  try {
    readContext.mockReturnValue(context);
    probe.mockClear();
    expect(resolveCurrentMuxContext(env)).toMatchObject({
      kind: "unavailable",
      message: expect.stringContaining("Herdr Core"),
    });
    expect(() => resolveMux()).toThrow(MultiplexerContextUnavailableError);
    expect(probe).not.toHaveBeenCalled();
  } finally {
    process.env = originalEnv;
  }
});

describe("kitty current-window ownership", () => {
  const server = "unix:/tmp/kitty sockets #1/main";
  const kittyEnv = { KITTY_WINDOW_ID: "7", KITTY_LISTEN_ON: server };
  const kittyTarget = { mux: "kitty", paneId: "7", server };
  const tmuxEnv = { TMUX: "/tmp/tmux.sock,1,0", TMUX_PANE: "%7" };

  function withProcessEnv<T>(env: NodeJS.ProcessEnv, run: () => T): T {
    const originalEnv = process.env;
    process.env = env;
    try {
      return run();
    } finally {
      process.env = originalEnv;
    }
  }

  beforeEach(() => {
    vi.resetAllMocks();
    readContext.mockReturnValue(context);
    probe.mockReturnValue({ kind: "unknown" });
  });

  it("selects a verified kitty window from its remote-control markers", () => {
    probe.mockImplementation((target) => ({
      kind: "match",
      target,
      distance: 0,
    }));
    expect(resolveCurrentMuxContext(kittyEnv)).toEqual({
      kind: "ready",
      target: kittyTarget,
    });
    expect(probe).toHaveBeenCalledExactlyOnceWith(
      kittyTarget,
      context,
      kittyEnv,
    );
    const resolved = withProcessEnv(kittyEnv, () => resolveMux());
    expect(resolved.adapter.name).toBe("kitty");
    expect(resolved.context).toEqual({ ...kittyTarget, kind: "attached" });
  });

  it.each([
    { KITTY_WINDOW_ID: "7" },
    { KITTY_WINDOW_ID: "7", KITTY_LISTEN_ON: "tcp:localhost:12345" },
    { KITTY_WINDOW_ID: "7", KITTY_LISTEN_ON: "unix:relative.sock" },
    { KITTY_WINDOW_ID: "7", KITTY_LISTEN_ON: "" },
    { KITTY_PID: "123", KITTY_PUBLIC_KEY: "1:abc" },
  ])(
    "keeps the detached fallback without a usable listen address: %j",
    (env) => {
      expect(resolveCurrentMuxContext(env)).toEqual({ kind: "absent" });
      expect(readContext).not.toHaveBeenCalled();
      expect(probe).not.toHaveBeenCalled();
    },
  );

  it.each([
    { KITTY_LISTEN_ON: server },
    { KITTY_LISTEN_ON: server, KITTY_WINDOW_ID: "0" },
    { KITTY_LISTEN_ON: server, KITTY_WINDOW_ID: "--help" },
  ])("treats a listen address without a window as unverified: %j", (env) => {
    expect(resolveCurrentMuxContext(env)).toMatchObject({
      kind: "unavailable",
      candidates: ["kitty"],
      message: expect.stringContaining("kitty context is unavailable"),
    });
    expect(probe).not.toHaveBeenCalled();
  });

  it.each([
    ["stale", { kind: "unknown" }],
    ["foreign-PID", { kind: "mismatch" }],
  ] as const)("blocks launch for a %s kitty window", (_name, result) => {
    probe.mockReturnValue(result);
    expect(resolveCurrentMuxContext(kittyEnv)).toMatchObject({
      kind: "unavailable",
      candidates: ["kitty"],
    });
    expect(() => withProcessEnv(kittyEnv, () => resolveMux())).toThrow(
      MultiplexerContextUnavailableError,
    );
  });

  it.each([
    ["foreign", { kind: "mismatch" }],
    ["unreachable", { kind: "unknown" }],
  ] as const)(
    "selects verified tmux inside kitty past a %s inherited kitty window",
    (_name, kittyResult) => {
      probe.mockImplementation((target) =>
        target.mux === "tmux"
          ? { kind: "match", target, distance: 0 }
          : kittyResult,
      );
      expect(
        resolveCurrentMuxContext({ ...tmuxEnv, ...kittyEnv }),
      ).toMatchObject({ kind: "ready", target: { mux: "tmux", paneId: "%7" } });
      expect(probe).toHaveBeenCalledTimes(2);
    },
  );

  it("does not select a farther kitty window past a nearer unverified mux", () => {
    readContext.mockReturnValue({
      pid: 99,
      processes: new Map(),
      ancestors: [
        { pid: 40, parentPid: 30, command: "sh" },
        { pid: 30, parentPid: 20, command: "herdr" },
        { pid: 20, parentPid: 10, command: "zsh" },
        { pid: 10, parentPid: 1, command: "sh" },
      ],
    } as ProcessContext);
    nearest.mockReturnValue({ mux: "herdr", pid: 30 });
    probe.mockImplementation((target) => ({
      kind: "match",
      target,
      distance: 3,
    }));
    expect(resolveCurrentMuxContext(kittyEnv)).toMatchObject({
      kind: "unavailable",
      candidates: ["kitty"],
    });
    expect(probe).toHaveBeenCalledExactlyOnceWith(
      kittyTarget,
      expect.anything(),
      kittyEnv,
    );
  });

  it("uses the nearest verified window, not a fixed detection order", () => {
    probe.mockImplementation((target) => ({
      kind: "match",
      target,
      distance: target.mux === "kitty" ? 1 : 4,
    }));
    expect(resolveCurrentMuxContext({ ...tmuxEnv, ...kittyEnv })).toEqual({
      kind: "ready",
      target: kittyTarget,
    });
    probe.mockImplementation((target) => ({
      kind: "match",
      target,
      distance: 2,
    }));
    expect(resolveCurrentMuxContext({ ...tmuxEnv, ...kittyEnv })).toMatchObject(
      { kind: "unavailable", candidates: ["tmux", "kitty"] },
    );
  });
});
