import { describe, expect, it } from "vitest";
import { detectEnvironment } from "../src/environment";
import {
  buildTelemetryPayload,
  createTelemetrySession,
  type TelemetryEvent,
} from "../src/telemetry";

describe("parent multiplexer environment observation", () => {
  it.each([
    [{}, "unknown"],
    [{ TMUX: "/private/socket,123,0" }, "tmux"],
    [{ ZELLIJ_SESSION_NAME: "private-session" }, "zellij"],
    [{ HERDR_ENV: "1" }, "herdr"],
    [
      {
        CMUX_SOCKET_PATH: "/tmp/cmux.sock",
        CMUX_WORKSPACE_ID: "01234567-89ab-cdef-0123-456789abcdef",
        CMUX_SURFACE_ID: "fedcba98-7654-3210-fedc-ba9876543210",
      },
      "cmux",
    ],
    [
      {
        REX_SESSION: "session:01234567-89ab-cdef-0123-456789abcdef",
        REX_BLOCK: "block:01234567-89ab-cdef-0123-456789abcdef",
        REX_SERVER: "unix:///tmp/rex.sock",
      },
      "rex",
    ],
    [
      {
        REX_SESSION: "session:01234567-89ab-cdef-0123-456789abcdef",
        REX_BLOCK: "block:01234567-89ab-cdef-0123-456789abcdef",
      },
      "unknown",
    ],
    [{ HERDR_ENV: "0" }, "unknown"],
    [{ HERDR_SOCKET_PATH: "/private/socket" }, "unknown"],
    [{ TMUX: "" }, "unknown"],
    [{ TMUX: "   " }, "unknown"],
    [{ TMUX: "bad\nvalue" }, "unknown"],
    [{ ZELLIJ_SESSION_NAME: "x".repeat(4097) }, "unknown"],
    [{ CMUX_SOCKET_PATH: "/tmp/cmux.sock" }, "unknown"],
    [
      {
        CMUX_SOCKET_PATH: "/tmp/cmux.sock",
        CMUX_WORKSPACE_ID: "01234567-89ab-cdef-0123-456789abcdef",
      },
      "unknown",
    ],
    [
      {
        CMUX_SOCKET_PATH: "/tmp/cmux.sock",
        CMUX_WORKSPACE_ID: "01234567-89ab-cdef-0123-456789abcdef",
        CMUX_SURFACE_ID: "fedcba98-7654-3210-fedc-ba9876543210",
        TMUX: "nested",
      },
      "unknown",
    ],
    [{ TMUX: "socket", ZELLIJ_SESSION_NAME: "name" }, "unknown"],
    [{ TMUX: "socket", HERDR_ENV: "1" }, "unknown"],
    [
      {
        TMUX: "socket",
        REX_SESSION: "session:01234567-89ab-cdef-0123-456789abcdef",
        REX_BLOCK: "block:01234567-89ab-cdef-0123-456789abcdef",
        REX_SERVER: "unix:///tmp/rex.sock",
      },
      "unknown",
    ],
    [{ ZELLIJ_SESSION_NAME: "name", HERDR_ENV: "1" }, "unknown"],
    [
      { TMUX: "socket", ZELLIJ_SESSION_NAME: "name", HERDR_ENV: "1" },
      "unknown",
    ],
    [
      {
        CMUX_SOCKET_PATH: "/tmp/cmux.sock",
        CMUX_WORKSPACE_ID: "01234567-89ab-cdef-0123-456789abcdef",
        CMUX_SURFACE_ID: "fedcba98-7654-3210-fedc-ba9876543210",
        HERDR_ENV: "1",
      },
      "unknown",
    ],
    [{ KITTY_WINDOW_ID: "1", KITTY_LISTEN_ON: "unix:/tmp/kitty" }, "kitty"],
    [{ KITTY_WINDOW_ID: "1" }, "unknown"],
    [{ KITTY_LISTEN_ON: "unix:/tmp/kitty" }, "unknown"],
    [{ KITTY_WINDOW_ID: " ", KITTY_LISTEN_ON: "unix:/tmp/kitty" }, "unknown"],
    [{ KITTY_WINDOW_ID: "1", KITTY_LISTEN_ON: "unix:/tmp/a\nb" }, "unknown"],
    [{ KITTY_WINDOW_ID: "1", KITTY_LISTEN_ON: "unix:@kitty" }, "kitty"],
    [
      { KITTY_WINDOW_ID: "1", KITTY_LISTEN_ON: "tcp:localhost:12345" },
      "unknown",
    ],
    [{ KITTY_WINDOW_ID: "1", KITTY_LISTEN_ON: "fd:3" }, "unknown"],
    [{ KITTY_WINDOW_ID: "1", KITTY_LISTEN_ON: "unix:relative" }, "unknown"],
    [{ TERM_PROGRAM: "kitty" }, "unknown"],
    [
      {
        TMUX: "/tmp/tmux.sock,1,0",
        KITTY_WINDOW_ID: "1",
        KITTY_LISTEN_ON: "unix:/tmp/kitty",
      },
      "unknown",
    ],
    [
      {
        ZELLIJ_SESSION_NAME: "name",
        KITTY_WINDOW_ID: "1",
        KITTY_LISTEN_ON: "unix:/tmp/kitty",
      },
      "unknown",
    ],
  ] as const)("classifies case %# as %s", (env, expected) => {
    const input = Object.freeze({ ...env });
    expect(detectEnvironment(input).parentMux).toBe(expected);
  });
  it("keeps cmux terminal attribution on the existing TERM_PROGRAM allowlist", () => {
    const cmuxMarkers = {
      CMUX_SOCKET_PATH: "/tmp/cmux.sock",
      CMUX_WORKSPACE_ID: "01234567-89ab-cdef-0123-456789abcdef",
      CMUX_SURFACE_ID: "fedcba98-7654-3210-fedc-ba9876543210",
    };
    expect(
      detectEnvironment({ ...cmuxMarkers, TERM_PROGRAM: "ghostty" })
        .terminalProgram,
    ).toBe("ghostty");
    expect(
      detectEnvironment({ ...cmuxMarkers, TERM_PROGRAM: "cmux" })
        .terminalProgram,
    ).toBe("unknown");
  });
  it("keeps the kitty parent_mux label separate from terminal_program", () => {
    const markers = {
      KITTY_WINDOW_ID: "1",
      KITTY_LISTEN_ON: "unix:/tmp/kitty",
    };
    expect(
      detectEnvironment({ ...markers, TERM_PROGRAM: "ghostty" }),
    ).toMatchObject({ parentMux: "kitty", terminalProgram: "ghostty" });
    expect(detectEnvironment({ TERM_PROGRAM: "kitty" })).toMatchObject({
      parentMux: "unknown",
      terminalProgram: "kitty",
    });
    expect(JSON.stringify(detectEnvironment(markers))).not.toContain(
      "/tmp/kitty",
    );
  });
  it("only emits closed labels on root starts", () => {
    const session = createTelemetrySession(true);
    const event = {
      event: "session_started",
      parent_mux: "/private/socket",
    } as unknown as TelemetryEvent;
    const payload = buildTelemetryPayload(session, event);
    expect(payload.properties.parent_mux).toBe("unknown");
    expect(JSON.stringify(payload)).not.toContain("/private/socket");
    expect(
      buildTelemetryPayload(session, { event: "session_started" }).properties
        .parent_mux,
    ).toBe("unknown");
    expect(
      buildTelemetryPayload(session, {
        event: "session_setup_failed",
        failure_stage: "state_recovery",
      }).properties,
    ).not.toHaveProperty("parent_mux");
  });
});
