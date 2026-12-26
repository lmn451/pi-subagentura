import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChildProcess, ExecFileOptions } from "node:child_process";
import {
  probeLiveMuxTargetAsync,
  type LiveMuxTarget,
} from "../src/multiplexer-live-probes";
import type {
  ProcessContext,
  ProcessIdentity,
} from "../src/multiplexer-process-context";
import type { BigIntStats } from "node:fs";
import { stat } from "node:fs/promises";
vi.mock("node:fs/promises", () => ({ stat: vi.fn() }));

const { exec, sync } = vi.hoisted(() => ({
  exec: vi.fn<
    (
      command: string,
      args: readonly string[],
      options: ExecFileOptions,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => ChildProcess
  >(),
  sync: vi.fn(),
}));
vi.mock("node:child_process", () => ({
  execFile: exec,
  execFileSync: sync,
}));
const session = "session:12345678-1234-1234-1234-123456789abc";
const paneId = "block:12345678-1234-1234-1234-123456789abc";
const socket = "/tmp/mux sockets #1/live.sock";
const env = { TMUX: `${socket},20,0` };
const targets = [
  { mux: "tmux", paneId: "%4" },
  { mux: "herdr", paneId: "w1:p2", session: socket },
  { mux: "rex", paneId, session, server: `unix://${socket}` },
  { mux: "zellij", paneId: "terminal_4", session: "work" },
  { mux: "kitty", paneId: "4", server: `unix:${socket}` },
] as const;
const kittyTarget = targets[4];
function kittyListing(windows: unknown[]): string {
  return JSON.stringify([{ id: 1, tabs: [{ id: 2, windows }] }]);
}
function context(): ProcessContext {
  const own: ProcessIdentity = {
    pid: 100,
    parentPid: 90,
    tty: "pts/1",
    command: "node",
  };
  const ancestors = [
    { pid: 90, parentPid: 80, tty: "pts/1", command: "sh" },
    { pid: 80, parentPid: 1, tty: "pts/1", command: "zellij" },
  ];
  return {
    pid: 100,
    ancestors,
    processes: new Map([own, ...ancestors].map((row) => [row.pid, row])),
  };
}
function respond(stdout: string, error: Error | null = null): void {
  exec.mockImplementation((_command, _args, _options, callback) => {
    queueMicrotask(() => callback(error, stdout, "private stderr"));
    return {} as ChildProcess;
  });
}
function output(mux: LiveMuxTarget["mux"]): string {
  switch (mux) {
    case "tmux":
      return "%4\t90\t/dev/pts/1\n";
    case "herdr":
      return JSON.stringify({ result: { process_info: { shell_pid: 90 } } });
    case "rex":
      return JSON.stringify({ child: { pid: 90 } });
    case "zellij":
      return JSON.stringify([{ id: 4, is_plugin: false, exited: false }]);
    case "herdr-core":
      return JSON.stringify({ address: "t4", state: "live", pid: 90 });
    case "wezterm":
      return JSON.stringify([{ pane_id: 4, tty_name: "/dev/pts/1" }]);
    case "cmux":
      return "{}";
    case "kitty":
      return kittyListing([{ id: 4, pid: 90, is_focused: true }]);
  }
}
beforeEach(() => {
  vi.resetAllMocks();
  sync.mockImplementation(() => {
    throw new Error("synchronous child process calls are forbidden");
  });
});
afterEach(() => expect(sync).not.toHaveBeenCalled());
describe("asynchronous read-only live mux ownership probes", () => {
  it.each(targets.filter((target) => target.mux !== "zellij"))(
    "proves live ownership for $mux without sync calls",
    async (target) => {
      respond(output(target.mux));
      const pending = probeLiveMuxTargetAsync(target, context(), env);
      expect(pending).toBeInstanceOf(Promise);
      await expect(pending).resolves.toEqual({
        kind: "match",
        target,
        distance: 0,
      });
      expect(exec).toHaveBeenCalledTimes(1);
      expect(exec.mock.calls[0]?.[2]).toEqual(
        expect.objectContaining({
          encoding: "utf8",
          timeout: 1500,
          maxBuffer: 65536,
          shell: false,
        }),
      );
    },
  );
  it("preserves exact spaced tmux socket argv and disables server start", async () => {
    respond(output("tmux"));
    await probeLiveMuxTargetAsync(targets[0], context(), env);
    expect(exec.mock.calls[0]?.slice(0, 2)).toEqual([
      "tmux",
      [
        "-N",
        "-S",
        socket,
        "display-message",
        "-p",
        "-t",
        "%4",
        "#{pane_id}\t#{pane_pid}\t#{pane_tty}",
      ],
    ]);
  });
  it("pins named tmux sockets without server start", async () => {
    respond(output("tmux"));
    await probeLiveMuxTargetAsync(targets[0], context(), {
      PI_SUBAGENTURA_TMUX_SOCKET: "named-server",
    });
    expect(exec.mock.calls[0]?.[1]).toEqual(
      expect.arrayContaining(["-N", "-L", "named-server"]),
    );
  });
  it("pins Herdr's exact spaced socket in the child environment", async () => {
    respond(output("herdr"));
    await probeLiveMuxTargetAsync(targets[1], context(), {});
    expect(exec.mock.calls[0]?.slice(0, 2)).toEqual([
      "herdr",
      ["pane", "process-info", "--pane", "w1:p2"],
    ]);
    expect(exec.mock.calls[0]?.[2]).toEqual(
      expect.objectContaining({ env: { HERDR_SOCKET_PATH: socket } }),
    );
  });
  it.each([socket, `unix://${socket}`])(
    "pins Rex socket %s without autostart",
    async (server) => {
      respond(output("rex"));
      await expect(
        probeLiveMuxTargetAsync({ ...targets[2], server }, context(), {}),
      ).resolves.toMatchObject({ kind: "match" });
      expect(exec.mock.calls[0]?.slice(0, 2)).toEqual([
        "rex",
        [
          "--autostart=false",
          "--timeout=1s",
          "--server",
          server,
          "block",
          "call",
          "--session",
          session,
          "--block",
          paneId,
          "process",
        ],
      ]);
    },
  );
  it.each([
    "work space",
    "work#1",
    "work space #1",
    "проект #1",
    "x".repeat(256),
  ])(
    "preserves valid Zellij session name %j as one literal async argument",
    async (session) => {
      const target = { mux: "zellij", paneId: "4", session } as const;
      respond(output("zellij"));
      await expect(
        probeLiveMuxTargetAsync(target, context(), {}),
      ).resolves.toEqual({ kind: "unknown" });
      expect(exec).toHaveBeenCalledWith(
        "zellij",
        ["--session", session, "action", "list-panes", "--json"],
        expect.objectContaining({ shell: false }),
        expect.any(Function),
      );
      expect(exec).toHaveBeenCalledTimes(1);
    },
  );
  it.each([
    "",
    " ",
    "--help",
    "work\0name",
    "work\tname",
    "work\nname",
    "work\rname",
    "work\x7fname",
    "x".repeat(257),
  ])(
    "rejects unsafe or oversized Zellij session name %j without async exec",
    async (session) => {
      await expect(
        probeLiveMuxTargetAsync(
          { mux: "zellij", paneId: "4", session },
          context(),
          {},
        ),
      ).resolves.toEqual({ kind: "unknown" });
      expect(exec).not.toHaveBeenCalled();
    },
  );
  it.each([
    { mux: "tmux", paneId: "--help" },
    { mux: "tmux", paneId: "%4\n%5" },
    { mux: "herdr", paneId: "w1:p2", session: "/tmp/bad\0.sock" },
    { mux: "herdr", paneId: "--help", session: socket },
    { mux: "rex", paneId, session, server: "http://remote:8080" },
    { mux: "rex", paneId, session, server: "unix:///tmp/bad\n.sock" },
    { mux: "rex", paneId, session: "--help", server: socket },
    { mux: "zellij", paneId: "4", session: "--help" },
    { mux: "zellij", paneId: "4", session: "opaque\nname" },
  ] as const)(
    "rejects invalid target $mux $paneId before exec",
    async (target) => {
      await expect(
        probeLiveMuxTargetAsync(target, context(), env),
      ).resolves.toEqual({ kind: "unknown" });
      expect(exec).not.toHaveBeenCalled();
    },
  );
  it.each(targets)("fails closed on $mux timeouts", async (target) => {
    respond(
      "private output",
      Object.assign(new Error("timeout"), { killed: true, code: "ETIMEDOUT" }),
    );
    await expect(
      probeLiveMuxTargetAsync(target, context(), env),
    ).resolves.toEqual({ kind: "unknown" });
    expect(exec).toHaveBeenCalledTimes(1);
  });
  it.each(targets)("fails closed on malformed $mux output", async (target) => {
    respond("not valid protocol output");
    await expect(
      probeLiveMuxTargetAsync(target, context(), env),
    ).resolves.toEqual({ kind: "unknown" });
  });
  it.each([
    [targets[0], "%5\t90\t/dev/pts/1\n"],
    [targets[0], "%4\t999\t/dev/pts/1\n"],
    [targets[0], "%4\t90\t/dev/pts/9\n"],
    [
      targets[1],
      JSON.stringify({ result: { process_info: { shell_pid: 999 } } }),
    ],
    [
      targets[2],
      JSON.stringify({ child: { pid: 999 }, ancestors: [{ pid: 90 }] }),
    ],
    [targets[3], JSON.stringify([{ id: 5 }])],
    [kittyTarget, kittyListing([{ id: 4, pid: 999 }])],
  ] as const)(
    "rejects foreign or mismatched pane %j",
    async (target, response) => {
      respond(response);
      await expect(
        probeLiveMuxTargetAsync(target, context(), env),
      ).resolves.toEqual({ kind: "mismatch" });
    },
  );
  describe("reviewed mux regressions", () => {
    it("matches a pane-root PID when a PTY wrapper gives the caller another TTY", async () => {
      respond("%4\t90\t/dev/pts/1\n");
      const baseContext = context();
      const processes = new Map(baseContext.processes);
      const caller = processes.get(baseContext.pid)!;
      processes.set(baseContext.pid, { ...caller, tty: "pts/wrapper" });
      const processContext: ProcessContext = { ...baseContext, processes };

      await expect(
        probeLiveMuxTargetAsync(targets[0], processContext, env),
      ).resolves.toEqual({
        kind: "match",
        target: targets[0],
        distance: 0,
      });
    });

    it("derives the tmux socket when the named-socket override is empty", async () => {
      respond(output("tmux"));

      await expect(
        probeLiveMuxTargetAsync(targets[0], context(), {
          ...env,
          PI_SUBAGENTURA_TMUX_SOCKET: "",
        }),
      ).resolves.toEqual({ kind: "match", target: targets[0], distance: 0 });
      expect(exec.mock.calls[0]?.slice(0, 2)).toEqual([
        "tmux",
        [
          "-N",
          "-S",
          socket,
          "display-message",
          "-p",
          "-t",
          "%4",
          "#{pane_id}\t#{pane_pid}\t#{pane_tty}",
        ],
      ]);
    });

    it.each([
      "my server",
      "#server",
      "π",
      " server ",
      "-server",
      "x".repeat(128),
    ])("passes literal tmux label %j and proves ownership", async (label) => {
      respond(output("tmux"));

      await expect(
        probeLiveMuxTargetAsync(targets[0], context(), {
          ...env,
          PI_SUBAGENTURA_TMUX_SOCKET: label,
        }),
      ).resolves.toEqual({ kind: "match", target: targets[0], distance: 0 });
      expect(exec.mock.calls[0]?.slice(0, 2)).toEqual([
        "tmux",
        [
          "-N",
          "-L",
          label,
          "display-message",
          "-p",
          "-t",
          "%4",
          "#{pane_id}\t#{pane_pid}\t#{pane_tty}",
        ],
      ]);
    });

    it.each(["\x00", "\t", "\n", "\r", "\x1f", "\x7f", "x".repeat(129)])(
      "rejects unsafe or oversized tmux label %j without backend execution",
      async (label) => {
        await expect(
          probeLiveMuxTargetAsync(targets[0], context(), {
            ...env,
            PI_SUBAGENTURA_TMUX_SOCKET: label,
          }),
        ).resolves.toEqual({ kind: "unknown" });
        expect(exec).not.toHaveBeenCalled();
      },
    );

    it.each([" project", "project ", "  project  "])(
      "preserves accepted Zellij session name %j literally",
      async (session) => {
        const target = { mux: "zellij", paneId: "4", session } as const;
        respond(output("zellij"));

        await expect(
          probeLiveMuxTargetAsync(target, context(), {}),
        ).resolves.toEqual({ kind: "unknown" });
        expect(exec.mock.calls[0]?.[1]).toEqual([
          "--session",
          session,
          "action",
          "list-panes",
          "--json",
        ]);
      },
    );
  });
});

it("proves Herdr Core ownership using its exact socket and root PID", async () => {
  vi.mocked(stat).mockResolvedValue({ isSocket: () => true } as BigIntStats);
  const target = { mux: "herdr-core", paneId: "t4", server: socket } as const;
  respond(output(target.mux));
  await expect(
    probeLiveMuxTargetAsync(target, context(), {
      HC_SOCKET: "/tmp/wrong.sock",
    }),
  ).resolves.toEqual({ kind: "match", target, distance: 0 });
  expect(exec.mock.calls[0]?.slice(0, 2)).toEqual([
    "hc",
    ["get", "--json", "t4"],
  ]);
  expect(exec.mock.calls[0]?.[2].env).toMatchObject({
    HC_SOCKET: socket,
    HC_TERMINAL_SOCKET: socket,
  });
  respond(JSON.stringify({ address: "t4", state: "live", pid: 1234 }));
  await expect(probeLiveMuxTargetAsync(target, context())).resolves.toEqual({
    kind: "mismatch",
  });
  vi.mocked(stat).mockRejectedValue(new Error("socket missing"));
  exec.mockClear();
  await expect(probeLiveMuxTargetAsync(target, context())).resolves.toEqual({
    kind: "unknown",
  });
  expect(exec).not.toHaveBeenCalled();
});

describe("kitty remote-control ownership probe", () => {
  it("lists only its own window over the exact socket without a password", async () => {
    respond(output("kitty"));
    await expect(
      probeLiveMuxTargetAsync(kittyTarget, context(), {
        KITTY_RC_PASSWORD: "private password",
        KEEP: "1",
      }),
    ).resolves.toEqual({ kind: "match", target: kittyTarget, distance: 0 });
    expect(exec.mock.calls[0]?.slice(0, 2)).toEqual([
      "kitty",
      [
        "@",
        `--to=unix:${socket}`,
        "--use-password=never",
        "ls",
        "--match=id:4",
      ],
    ]);
    expect(exec.mock.calls[0]?.[2]).toEqual(
      expect.objectContaining({
        timeout: 1500,
        maxBuffer: 65536,
        shell: false,
        env: { KEEP: "1" },
      }),
    );
  });

  it("accepts an abstract socket and a window that is Pi's ancestor", async () => {
    const target = {
      mux: "kitty",
      paneId: "12",
      server: "unix:@kitty-main.1",
    } as const;
    respond(kittyListing([{ id: 12, pid: 80 }]));
    await expect(
      probeLiveMuxTargetAsync(target, context(), {}),
    ).resolves.toEqual({ kind: "match", target, distance: 1 });
    expect(exec.mock.calls[0]?.[1]).toContain("--to=unix:@kitty-main.1");
  });

  it("treats a missing window as missing evidence, not a conflict", async () => {
    respond("", Object.assign(new Error("Command failed"), { code: 1 }));
    await expect(
      probeLiveMuxTargetAsync(kittyTarget, context(), {}),
    ).resolves.toEqual({ kind: "unknown" });
  });

  it.each([
    ["an empty listing", "[]"],
    ["an empty tab", kittyListing([])],
    [
      "two windows",
      kittyListing([
        { id: 4, pid: 90 },
        { id: 4, pid: 90 },
      ]),
    ],
    ["another window id", kittyListing([{ id: 5, pid: 90 }])],
    ["a string window id", kittyListing([{ id: "4", pid: 90 }])],
    ["a missing pid", kittyListing([{ id: 4 }])],
    ["a non-positive pid", kittyListing([{ id: 4, pid: 0 }])],
    ["a malformed tab", JSON.stringify([{ id: 1, tabs: [{ id: 2 }] }])],
    ["a non-array listing", JSON.stringify({ id: 4, pid: 90 })],
  ])("returns unknown for %s", async (_name, response) => {
    respond(response);
    await expect(
      probeLiveMuxTargetAsync(kittyTarget, context(), {}),
    ).resolves.toEqual({ kind: "unknown" });
  });

  it("returns unknown when the listing overflows the probe buffer", async () => {
    respond(
      "",
      Object.assign(new Error("stdout maxBuffer length exceeded"), {
        code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
      }),
    );
    await expect(
      probeLiveMuxTargetAsync(kittyTarget, context(), {}),
    ).resolves.toEqual({ kind: "unknown" });
  });

  it.each([
    { paneId: "0", server: `unix:${socket}` },
    { paneId: "04", server: `unix:${socket}` },
    { paneId: "--help", server: `unix:${socket}` },
    { paneId: "4", server: "tcp:localhost:12345" },
    { paneId: "4", server: "fd:3" },
    { paneId: "4", server: "unix:relative.sock" },
    { paneId: "4", server: "unix:/tmp/bad\n.sock" },
    { paneId: "4", server: "unix:@bad name" },
    { paneId: "4", server: undefined },
  ])(
    "rejects invalid kitty target $paneId $server before exec",
    async (fields) => {
      await expect(
        probeLiveMuxTargetAsync({ mux: "kitty", ...fields }, context(), {}),
      ).resolves.toEqual({ kind: "unknown" });
      expect(exec).not.toHaveBeenCalled();
    },
  );
});
