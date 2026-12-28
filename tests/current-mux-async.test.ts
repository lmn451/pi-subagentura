import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { resolveCurrentMuxContextAsync } from "../src/multiplexer-current-context";
import { readProcessContextAsync } from "../src/multiplexer-process-context";
import { resolveMuxForLaunch } from "../src/multiplexer";
import { muxEnvironmentKeys } from "./helpers/mux-environment";

vi.mock("node:child_process", () => ({
  execFile: vi.fn(),
  execFileSync: vi.fn(),
}));
const env = {
  TMUX: "/tmp/test-tmux.sock,80,0",
  TMUX_PANE: "%4",
  HERDR_ENV: "1",
  HERDR_SOCKET_PATH: "/tmp/test-herdr.sock",
  HERDR_PANE_ID: "w1:p2",
};

type Reply = (error: Error | null, output: string, stderr: string) => void;
let pending: { file: string; args: readonly string[]; reply: Reply }[];
const table = `${process.pid} 101 pts/2 node\n101 100 pts/2 sh\n100 1 ? tmux\n1 0 ? init\n`;

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  pending = [];
  vi.mocked(execFileSync).mockImplementation(() => {
    throw new Error("sync discovery blocks Pi");
  });
  vi.mocked(execFile).mockImplementation(((
    file: string,
    args: readonly string[],
    _options: object,
    reply: Reply,
  ) => {
    pending.push({ file, args, reply });
    return { stdin: { end: vi.fn() } };
  }) as never);
});
afterEach(() => vi.restoreAllMocks());

describe("asynchronous current mux discovery", () => {
  it("keeps the event loop responsive while process inspection is pending", async () => {
    const result = readProcessContextAsync();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(pending.map(({ file }) => file)).toEqual(["ps"]);
    expect(execFileSync).not.toHaveBeenCalled();
    pending.shift()!.reply(null, table, "");
    await expect(result).resolves.toMatchObject({ pid: process.pid });
  });

  it("probes inherited backends concurrently without synchronous execution", async () => {
    const result = resolveCurrentMuxContextAsync(env);
    pending.shift()!.reply(null, table, "");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(pending.map(({ file }) => file).sort()).toEqual(["herdr", "tmux"]);
    const tmux = pending.find(({ file }) => file === "tmux")!;
    const herdr = pending.find(({ file }) => file === "herdr")!;
    tmux.reply(null, "%4\t101\t/dev/pts/2\n", "");
    let settled = false;
    void result.then(() => {
      settled = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    herdr.reply(new Error("timeout"), "", "");
    await expect(result).resolves.toMatchObject({
      kind: "ready",
      target: { mux: "tmux", paneId: "%4" },
    });
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it("has the same fail-closed behavior for failed or malformed process reads", async () => {
    const failed = resolveCurrentMuxContextAsync(env);
    pending.shift()!.reply(new Error("timeout"), "", "");
    await expect(failed).resolves.toMatchObject({ kind: "unavailable" });
    const malformed = readProcessContextAsync();
    pending.shift()!.reply(null, "not a process table\n", "");
    await expect(malformed).resolves.toBeUndefined();
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it("does not start discovery for detached contexts", async () => {
    await expect(resolveCurrentMuxContextAsync({})).resolves.toEqual({
      kind: "absent",
    });
    expect(execFile).not.toHaveBeenCalled();
    expect(execFileSync).not.toHaveBeenCalled();
  });
});
const candidates = [
  ["tmux", { TMUX_PANE: "%4" }],
  ["zellij", { ZELLIJ: "1" }],
  ["herdr", { HERDR_ENV: "1" }],
  ["rex", { TERM_PROGRAM: "rex" }],
  [
    "herdr-core",
    { HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: "/tmp/core.sock" },
  ],
  ["wezterm", { WEZTERM_PANE: "1" }],
  ["cmux", { TERM_PROGRAM: "cmux" }],
  ["kitty", { KITTY_WINDOW_ID: "1", KITTY_LISTEN_ON: "unix:/tmp/kitty.sock" }],
] as const;

it.each(candidates)(
  "reports Linux process-table failures before probing %s",
  async (mux, markers) => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    const now = vi.spyOn(performance, "now").mockReturnValue(20);
    const result = resolveCurrentMuxContextAsync(markers);
    const read = pending.shift()!;
    expect(read.file).toBe("ps");
    expect(vi.mocked(execFile).mock.calls[0]![2]).toMatchObject({
      timeout: 1500,
    });
    now.mockReturnValue(1522);
    read.reply(
      Object.assign(new Error("private process text"), {
        code: null,
        killed: true,
        signal: "SIGTERM",
      }),
      "",
      "",
    );
    await expect(result).resolves.toMatchObject({
      kind: "unavailable",
      candidates: [mux],
      message: expect.stringMatching(
        /process ancestry unavailable \(stage=process_table, reason=ps_timeout, elapsed=1502 ms\); refusing to guess\.$/,
      ),
    });
    expect(execFile).toHaveBeenCalledTimes(1);
  },
);

it.each(candidates)(
  "limits %s launch discovery to two process reads on Linux after timeouts",
  async (mux, markers) => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    const result = resolveCurrentMuxContextAsync(markers, undefined, "launch");
    for (const timeout of [3000, 5000]) {
      const read = pending.shift()!;
      expect(read.file).toBe("ps");
      expect(vi.mocked(execFile).mock.lastCall![2]).toMatchObject({ timeout });
      read.reply(
        Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }),
        "",
        "",
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(pending).toEqual([]);
    await expect(result).resolves.toMatchObject({
      kind: "unavailable",
      candidates: [mux],
      message: expect.stringContaining(
        "stage=process_table, reason=ps_timeout",
      ),
    });
  },
);

it.each([
  [
    "cmux",
    {
      CMUX_SOCKET_PATH: "/tmp/test-cmux.sock",
      CMUX_WORKSPACE_ID: "11111111-1111-4111-8111-111111111111",
      CMUX_SURFACE_ID: "22222222-2222-4222-8222-222222222222",
    },
  ],
  ["tmux", { TMUX: env.TMUX, TMUX_PANE: env.TMUX_PANE }],
  ["kitty", { KITTY_LISTEN_ON: "unix:/tmp/k.sock", KITTY_WINDOW_ID: "2" }],
  ["zellij", { ZELLIJ_SESSION_NAME: "demo", ZELLIJ_PANE_ID: "2" }],
] as const)(
  "limits macOS %s details to ancestors and rejects a changed parent before probing",
  async (_mux, markers) => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const result = resolveCurrentMuxContextAsync(markers, undefined, "launch");
    const links = `${process.pid} 1\n1 0\n999999 1\n`;
    const respond = async (args: string[], output: string) => {
      const read = pending.shift()!;
      expect(read.file).toBe("ps");
      expect(read.args.slice(0, args.length)).toEqual(args);
      read.reply(null, output, "");
      await new Promise<void>((resolve) => setImmediate(resolve));
    };
    await respond(["-axo", "pid=,ppid="], links);
    await respond(
      ["-p", String(process.pid), "-o", "pid=,ppid=,tdev=,comm="],
      `${process.pid} 1 ?? node\n`,
    );
    await respond(["-p", "1", "-o"], "1 0 ?? launchd\n");
    await respond(
      ["-axo", "pid=,ppid="],
      `${process.pid} 999999\n1 0\n999999 1\n`,
    );
    await expect(result).resolves.toMatchObject({
      kind: "unavailable",
      message: expect.stringContaining("process ancestry unavailable"),
    });
    expect(pending).toEqual([]);
  },
);

it("rejects a late full process table for an incomplete macOS cmux marker", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  const result = resolveCurrentMuxContextAsync(
    { TERM_PROGRAM: "cmux" },
    undefined,
    "launch",
  );
  now.mockReturnValue(3000);
  pending.shift()!.reply(null, table, "");
  await expect(result).resolves.toMatchObject({
    kind: "unavailable",
    message: expect.stringContaining(
      "stage=process_table, reason=deadline_elapsed",
    ),
  });
  expect(execFile).toHaveBeenCalledOnce();
});

describe("asynchronous kitty discovery", () => {
  const server = "unix:/tmp/test kitty #1.sock";
  const kittyEnv = { KITTY_WINDOW_ID: "7", KITTY_LISTEN_ON: server };
  const kittyTable = `${process.pid} 101 ttys002 node\n101 100 ttys002 zsh\n100 1 ?? kitty\n1 0 ?? launchd\n`;
  const listing = (pid: number) =>
    JSON.stringify([{ id: 1, tabs: [{ id: 2, windows: [{ id: 7, pid }] }] }]);

  function stubKittyProcessEnv(): void {
    for (const marker of muxEnvironmentKeys) vi.stubEnv(marker, undefined);
    vi.stubEnv("KITTY_WINDOW_ID", kittyEnv.KITTY_WINDOW_ID);
    vi.stubEnv("KITTY_LISTEN_ON", kittyEnv.KITTY_LISTEN_ON);
  }
  afterEach(() => vi.unstubAllEnvs());

  it("launches into the verified kitty window instead of detached tmux", async () => {
    stubKittyProcessEnv();
    const launch = resolveMuxForLaunch({}, undefined);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(pending.map(({ file }) => file)).toEqual(["ps"]);
    pending.shift()!.reply(null, kittyTable, "");
    await vi.waitFor(() =>
      expect(pending.map(({ file }) => file)).toEqual(["kitty"]),
    );
    expect(pending[0]!.args).toEqual([
      "@",
      `--to=${server}`,
      "--use-password=never",
      "ls",
      "--match=id:7",
    ]);
    pending.shift()!.reply(null, listing(101), "");
    const resolved = await launch;
    expect(resolved.adapter.name).toBe("kitty");
    expect(resolved.context).toEqual({
      kind: "attached",
      mux: "kitty",
      paneId: "7",
      server,
    });
    expect(pending).toEqual([]);
    expect(execFile).toHaveBeenCalledTimes(2);
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it("verifies the kitty owner after a full process table timeout", async () => {
    stubKittyProcessEnv();
    const launch = resolveMuxForLaunch();
    const timeout = Object.assign(new Error("timeout"), {
      code: null,
      killed: true,
      signal: "SIGTERM",
    });
    pending.shift()!.reply(timeout, "", "");
    await Promise.race([
      launch,
      new Promise<void>((resolve) => setImmediate(resolve)),
    ]);
    expect(pending.map(({ file }) => file)).toEqual(["ps"]);
    pending.shift()!.reply(null, kittyTable, "");
    await vi.waitFor(() => expect(pending[0]?.file).toBe("kitty"));
    expect(vi.mocked(execFile).mock.lastCall![2]).toMatchObject({
      timeout: 1500,
    });
    pending.shift()!.reply(null, listing(101), "");
    await expect(launch).resolves.toMatchObject({
      context: { mux: "kitty", paneId: "7" },
    });
  });

  it("blocks auto launch when the kitty window is not listed", async () => {
    stubKittyProcessEnv();
    const launch = resolveMuxForLaunch({}, undefined);
    const rejected = expect(launch).rejects.toThrow(
      /kitty context is unavailable: host ownership not verified/,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    pending.shift()!.reply(null, kittyTable, "");
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending.shift()!.reply(new Error("No matching windows"), "", "");
    await rejected;
    expect(pending).toEqual([]);
  });

  it("selects tmux inside kitty when inherited kitty markers name a foreign window", async () => {
    const result = resolveCurrentMuxContextAsync({ ...env, ...kittyEnv });
    pending.shift()!.reply(null, table, "");
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    for (const command of pending.splice(0)) {
      if (command.file === "tmux")
        command.reply(null, "%4\t101\t/dev/pts/2\n", "");
      else if (command.file === "kitty") command.reply(null, listing(5555), "");
      else command.reply(new Error("timeout"), "", "");
    }
    await expect(result).resolves.toMatchObject({
      kind: "ready",
      target: { mux: "tmux", paneId: "%4" },
    });
  });
});
