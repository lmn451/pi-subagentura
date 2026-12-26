import { afterEach, describe, expect, it, vi } from "vitest";
import { importFresh } from "./test-utils";

const socket = "/tmp/wezterm-test.sock";
const parentPane = "7";
const childPane = "8";

afterEach(() => {
  vi.doUnmock("node:child_process");
  vi.restoreAllMocks();
});

describe("WezTermMultiplexer", () => {
  it("reports activity only for one valid attached client", async () => {
    let clientOutput = JSON.stringify([
      { focused_pane_id: Number(childPane) },
      { focused_pane_id: Number(parentPane) },
    ]);
    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      execFileSync: () => "",
      execFile: (
        _file: string,
        _args: string[],
        _options: Record<string, unknown>,
        callback: (error: Error | null, output: string) => void,
      ) => {
        callback(null, clientOutput);
        return { stdin: { end: () => {} } };
      },
    }));
    const { WezTermMultiplexer } = await importFresh<
      typeof import("../src/multiplexer-wezterm")
    >("../src/multiplexer-wezterm");
    const mux = new WezTermMultiplexer();

    expect(await mux.getPaneActivityAsync(childPane, undefined, socket)).toBe(
      "unknown",
    );
    clientOutput = JSON.stringify([{ focused_pane_id: Number(childPane) }]);
    expect(await mux.getPaneActivityAsync(childPane, undefined, socket)).toBe(
      "active",
    );
    clientOutput = JSON.stringify([{ focused_pane_id: Number(parentPane) }]);
    expect(await mux.getPaneActivityAsync(childPane, undefined, socket)).toBe(
      "inactive",
    );
    clientOutput = JSON.stringify([{ focused_pane_id: "8" }]);
    expect(await mux.getPaneActivityAsync(childPane, undefined, socket)).toBe(
      "unknown",
    );
  });

  it("targets the owning socket and supports the child pane lifecycle", async () => {
    const calls: Array<{ args: string[]; options: Record<string, unknown> }> =
      [];
    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      execFileSync: (
        _file: string,
        args: string[],
        options: Record<string, unknown>,
      ) => {
        calls.push({ args, options });
        if (args.includes("list"))
          return JSON.stringify([{ pane_id: Number(childPane) }]);
        return "";
      },
      execFile: (
        _file: string,
        args: string[],
        options: Record<string, unknown>,
        callback: (error: Error | null, output: string) => void,
      ) => {
        calls.push({ args, options });
        const output = args.includes("spawn")
          ? `${childPane}\n`
          : args.includes("get-text")
            ? "one\ntwo\nthree"
            : "[]";
        callback(null, output);
        return { stdin: { end: () => {} } };
      },
    }));
    const { WezTermMultiplexer } = await importFresh<
      typeof import("../src/multiplexer-wezterm")
    >("../src/multiplexer-wezterm");
    const mux = new WezTermMultiplexer();
    const created = await mux.createPane({
      context: {
        kind: "attached",
        mux: "wezterm",
        paneId: parentPane,
        server: socket,
      },
      name: "probe",
      cwd: "/tmp",
      background: true,
    });
    expect(created).toMatchObject({ paneId: childPane, server: socket });
    expect(calls[0]?.args).toContain(parentPane);
    expect(mux.getPaneLiveness(childPane, undefined, socket)).toBe("alive");
    mux.sendKeys(childPane, "echo hello", undefined, socket);
    mux.sendEnter(childPane, undefined, socket);
    expect(calls.at(-2)?.options.input).toBe("echo hello");
    expect(calls.at(-1)?.options.input).toBe("\r");
    const capture = await mux.capturePane(
      { paneId: childPane, server: socket },
      { maxLines: 2, maxBytes: 100 },
    );
    expect(capture).toEqual({ output: "two\nthree", truncated: true });
    mux.killPane(childPane, undefined, socket);
    expect(
      calls.every(
        (call) =>
          (call.options.env as NodeJS.ProcessEnv).WEZTERM_UNIX_SOCKET ===
          socket,
      ),
    ).toBe(true);
  });
  it("rechecks owner authority immediately before dispatching a launch close", async () => {
    const calls: string[][] = [];
    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      execFileSync: vi.fn(),
      execFile: (
        _file: string,
        args: string[],
        _options: Record<string, unknown>,
        callback: (error: Error | null, output: string) => void,
      ) => {
        calls.push(args);
        callback(null, "");
        return { stdin: { end: () => {} } };
      },
    }));
    const { WezTermMultiplexer } = await importFresh<
      typeof import("../src/multiplexer-wezterm")
    >("../src/multiplexer-wezterm");
    const mux = new WezTermMultiplexer();
    const assertCurrent = vi.fn(() => {
      throw new Error("owner generation changed");
    });

    await expect(
      mux.closeLaunchPane({ paneId: childPane, server: socket }, assertCurrent),
    ).rejects.toThrow("owner generation changed");
    expect(calls).toEqual([]);
  });
});

it("classifies a failed wezterm spawn before Enter as a definite rejection", async () => {
  vi.resetModules();
  let calls = 0;
  vi.doMock("node:child_process", () => ({
    execFileSync: () => "",
    execFile: (
      _file: string,
      _args: string[],
      _options: Record<string, unknown>,
      callback: (error: unknown, output: string) => void,
    ) => {
      calls++;
      const child = {
        on: () => child,
        stdin: { end: () => {}, on: () => {} },
      };
      if (calls === 2)
        callback(
          Object.assign(new Error("spawn wezterm ENOENT"), {
            code: "ENOENT",
            syscall: "spawn wezterm",
          }),
          "",
        );
      else callback(null, "");
      return child;
    },
  }));
  const { WezTermMultiplexer } = await importFresh<
    typeof import("../src/multiplexer-wezterm")
  >("../src/multiplexer-wezterm");
  const mux = new WezTermMultiplexer();
  await expect(
    mux.sendLaunchCommand(childPane, "echo hi", socket, () => {}),
  ).rejects.toMatchObject({
    code: "ENOENT",
    syscall: "spawn wezterm",
  });
  await expect(
    mux.closeLaunchPane({ paneId: childPane, server: socket }),
  ).resolves.toBeUndefined();
  expect(calls).toBe(3);
});

it("classifies a positive Enter exit after spawn as an unconfirmed submission", async () => {
  vi.resetModules();
  let calls = 0;
  vi.doMock("node:child_process", () => ({
    execFileSync: () => "",
    execFile: (
      _file: string,
      _args: string[],
      _options: Record<string, unknown>,
      callback: (error: unknown, output: string) => void,
    ) => {
      calls++;
      const child = {
        on: (event: string, listener: () => void) => {
          if (event === "spawn" && calls > 1) {
            listener();
            queueMicrotask(() =>
              callback(
                Object.assign(new Error("Command failed"), { code: 1 }),
                "",
              ),
            );
          }
          return child;
        },
        stdin: { end: () => {}, on: () => {} },
      };
      if (calls === 1) callback(null, "");
      return child;
    },
  }));
  const { WezTermMultiplexer } = await importFresh<
    typeof import("../src/multiplexer-wezterm")
  >("../src/multiplexer-wezterm");
  const { UnconfirmedLaunchSubmissionError } =
    await import("../src/multiplexer-contracts");
  const mux = new WezTermMultiplexer();
  await expect(
    mux.sendLaunchCommand(childPane, "echo hi", socket, () => {}),
  ).rejects.toBeInstanceOf(UnconfirmedLaunchSubmissionError);
});
