import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importFresh } from "./test-utils";

const sessionId = "session:01234567-89ab-cdef-0123-456789abcdef";
const currentBlockId = "block:01234567-89ab-cdef-0123-456789abcdef";
const childBlockId = "block:11234567-89ab-cdef-0123-456789abcdef";
const server = "unix:///tmp/rex.sock";
const cliHelp =
  "--json --cwd --label --keep-open --shell --focus --split --block --session --trim enter";

interface RexCall {
  readonly file: string;
  readonly args: string[];
  readonly options?: Record<string, unknown>;
}

let originalEnvironment: NodeJS.ProcessEnv;
let blockListing: unknown;
let createOutput = JSON.stringify({ block_ids: [childBlockId] });
let captureOutput = "first\nlast";
let captureError: Error | undefined;

function setRexEnvironment(): void {
  process.env.REX_SESSION = sessionId;
  process.env.REX_BLOCK = currentBlockId;
  process.env.REX_SERVER = server;
  delete process.env.TERM_PROGRAM;
}

function installRexMock(
  options: {
    serverStartCounter?: { value: number };
    closeError?: Error;
    createError?: Error;
    postCreateInventoryError?: Error;
    postCreateInventoryPersistent?: boolean;
    postCreateInventoryWithoutCandidate?: boolean;
  } = {},
): RexCall[] {
  const { closeError, createError, postCreateInventoryError } = options;
  let remainingPostCreateInventoryError = postCreateInventoryError;
  const postCreateInventoryWithoutCandidate =
    options.postCreateInventoryWithoutCandidate;
  const persistentPostCreateInventoryFailure =
    options.postCreateInventoryPersistent;
  const calls: RexCall[] = [];
  let serverStarted = false;
  let launched = false;
  const contactServer = (args: string[]): void => {
    const counter = options.serverStartCounter;
    if (!counter || args[0] === "help") return;
    if (args.includes("--autostart=false"))
      throw new Error("Rex server is stopped");
    if (!serverStarted) {
      serverStarted = true;
      counter.value += 1;
    }
  };
  vi.resetModules();
  vi.doMock("node:child_process", () => ({
    execFileSync: (
      file: string,
      args: string[],
      options?: Record<string, unknown>,
    ) => {
      calls.push({ file, args: [...args], options });
      if (file === "/bin/sh") return "";
      if (args[0] === "help") return cliHelp;
      contactServer(args);
      if (args.includes("whoami")) {
        return JSON.stringify({
          endpoint: server,
          session_id: sessionId,
          block_id: currentBlockId,
        });
      }
      if (args.includes("ls")) return JSON.stringify(blockListing);
      if (args.includes("run")) return createOutput;
      return "";
    },
    execFile: (
      file: string,
      args: string[],
      options: Record<string, unknown>,
      callback: (error: Error | null, stdout: string, stderr?: string) => void,
    ) => {
      calls.push({ file, args: [...args], options });
      if (file === "/bin/sh" || args[0] === "help") {
        callback(null, file === "/bin/sh" ? "" : cliHelp, "");
        return;
      }
      try {
        contactServer(args);
      } catch {
        callback(new Error("Rex server is stopped"), "", "");
        return;
      }
      if (args.includes("capture")) {
        callback(captureError ?? null, captureError ? "" : captureOutput, "");
      } else if (args.includes("ls")) {
        if (launched && remainingPostCreateInventoryError) {
          const error = remainingPostCreateInventoryError;
          if (!persistentPostCreateInventoryFailure)
            remainingPostCreateInventoryError = undefined;
          callback(error, "", "");
          return;
        }
        const listing = launched
          ? {
              blocks: [
                { block_id: currentBlockId },
                ...(postCreateInventoryWithoutCandidate
                  ? []
                  : [{ block_id: childBlockId }]),
              ],
            }
          : blockListing;
        callback(null, JSON.stringify(listing), "");
      } else if (args.includes("whoami")) {
        callback(
          null,
          JSON.stringify({
            endpoint: server,
            session_id: sessionId,
            block_id: currentBlockId,
          }),
          "",
        );
      } else if (args.includes("run")) {
        launched = true;
        callback(createError ?? null, createError ? "" : createOutput, "");
      } else if (args.includes("close")) {
        callback(closeError ?? null, "", "");
      } else {
        callback(null, "", "");
      }
    },
  }));
  return calls;
}

async function loadRex(): Promise<typeof import("../src/multiplexer-rex")> {
  return await importFresh<typeof import("../src/multiplexer-rex")>(
    "../src/multiplexer-rex",
  );
}

beforeEach(() => {
  originalEnvironment = { ...process.env };
  for (const key of [
    "TMUX",
    "TMUX_PANE",
    "ZELLIJ",
    "ZELLIJ_SESSION_NAME",
    "ZELLIJ_PANE_ID",
    "HERDR_ENV",
    "HERDR_SOCKET_PATH",
    "HERDR_WORKSPACE_ID",
    "HERDR_PANE_ID",
    "HC_TERMINAL_ID",
    "HC_TERMINAL_SOCKET",
    "WEZTERM_PANE",
    "WEZTERM_UNIX_SOCKET",
    "TERM_PROGRAM",
    "CMUX_SOCKET_PATH",
    "CMUX_WORKSPACE_ID",
    "CMUX_SURFACE_ID",
  ])
    delete process.env[key];
  setRexEnvironment();
  blockListing = { blocks: [{ block_id: currentBlockId }] };
  createOutput = JSON.stringify({ block_ids: [childBlockId] });
  captureOutput = "first\nlast";
  captureError = undefined;
});

afterEach(() => {
  process.env = originalEnvironment;
  vi.doUnmock("node:child_process");
  vi.restoreAllMocks();
});

describe("RexMultiplexer", () => {
  it("does not retry an unconfirmed Rex launch close", async () => {
    const closeError = new Error("fixture close acknowledgement timeout");
    const calls = installRexMock({ closeError });
    const { RexMultiplexer } = await loadRex();
    const { UnconfirmedPaneStopError } =
      await import("../src/multiplexer-contracts");
    const close = new RexMultiplexer().closeLaunchPane({
      paneId: childBlockId,
      session: sessionId,
      server,
    });
    await expect(close).rejects.toBeInstanceOf(UnconfirmedPaneStopError);
    await expect(close).rejects.toMatchObject({ cause: closeError });
    expect(calls.map(({ args }) => args)).toEqual([
      [
        "--autostart=false",
        "--server",
        server,
        "block",
        "close",
        childBlockId,
        "--session",
        sessionId,
      ],
    ]);
  });

  it("requires a live Rex context and the documented CLI command set", async () => {
    const calls = installRexMock();
    const { RexMultiplexer } = await loadRex();
    expect(new RexMultiplexer().isAvailable()).toBe(true);
    expect(calls.filter((call) => call.args[0] === "help")).toHaveLength(8);

    delete process.env.REX_SESSION;
    expect(new RexMultiplexer().isAvailable()).toBe(false);
  });

  it("creates a background block in the current Rex session and persists server identity", async () => {
    const calls = installRexMock();
    const { RexMultiplexer } = await loadRex();
    const created = await new RexMultiplexer().createPane({
      name: "Review agent",
      cwd: "/workspace/project",
      background: true,
      windowName: "review-agent",
    });
    expect(created).toEqual({
      paneId: childBlockId,
      windowName: "review-agent",
      session: sessionId,
      server,
    });

    const run = calls.find(
      (call) => call.args.includes("--server") && call.args.includes("run"),
    );
    expect(run?.args).toContain("--json");
    expect(run?.args).toContain("--focus=false");
    expect(run?.args).toContain("--keep-open");
    expect(run?.args).not.toContain("--shell=none");
    expect(run?.args).toContain("--cwd");
    expect(run?.args).toContain("/workspace/project");
    expect(run?.args.slice(-5)).toEqual([
      "--",
      "/bin/bash",
      "--noprofile",
      "--norc",
      "-i",
    ]);
    expect(run?.options?.timeout).toBe(10_000);
  });
  it("reconciles a transient post-create inventory failure without rerunning create", async () => {
    const inventoryFailure = new Error("temporary Rex inventory failure");
    const calls = installRexMock({
      postCreateInventoryError: inventoryFailure,
    });
    const { RexMultiplexer } = await loadRex();
    await expect(
      new RexMultiplexer().createPane({
        name: "Review agent",
        cwd: "/workspace/project",
        background: true,
      }),
    ).resolves.toMatchObject({
      paneId: childBlockId,
      session: sessionId,
      server,
    });
    expect(
      calls.filter((call) => call.args.includes("--keep-open")),
    ).toHaveLength(1);
    expect(
      calls.some(
        (call) =>
          call.args.includes("block") &&
          call.args.includes("close") &&
          call.args.includes(childBlockId),
      ),
    ).toBe(false);
  });
  it("classifies a lost create response as unconfirmed allocation", async () => {
    const createError = new Error("Rex run response lost");
    const calls = installRexMock({ createError });
    const { RexMultiplexer } = await loadRex();
    const failure = await new RexMultiplexer()
      .createPane({
        name: "Review agent",
        cwd: "/workspace/project",
        background: true,
      })
      .catch((error: unknown) => error);
    const { UnconfirmedPaneAllocationError } =
      await import("../src/multiplexer-contracts");
    expect(failure).toBeInstanceOf(UnconfirmedPaneAllocationError);
    expect(failure).toMatchObject({
      message: "Rex create was dispatched but its response was not confirmed",
      cause: createError,
    });
    expect("candidate" in (failure as object)).toBe(false);
    expect(
      calls.filter((call) => call.args.includes("--keep-open")),
    ).toHaveLength(1);
  });
  it.each([
    ["malformed response", "not-json"],
    ["parent block response", JSON.stringify({ block_ids: [currentBlockId] })],
  ])(
    "classifies a %s after dispatch as uncertain allocation",
    async (_, output) => {
      createOutput = output;
      installRexMock();
      const { RexMultiplexer } = await loadRex();
      const failure = await new RexMultiplexer()
        .createPane({
          name: "Review agent",
          cwd: "/workspace/project",
          background: true,
        })
        .catch((error: unknown) => error);
      const { UnconfirmedPaneAllocationError } =
        await import("../src/multiplexer-contracts");
      expect(failure).toBeInstanceOf(UnconfirmedPaneAllocationError);
      expect(failure).toMatchObject({
        message: "Rex create was dispatched but its response was not confirmed",
      });
      expect("candidate" in (failure as object)).toBe(false);
    },
  );
  it("keeps an absent create candidate unresolved during inventory lag", async () => {
    const calls = installRexMock({
      postCreateInventoryWithoutCandidate: true,
    });
    const { RexMultiplexer } = await loadRex();
    const { UnconfirmedRexPaneAllocationError } =
      await import("../src/multiplexer-rex");
    const creation = new RexMultiplexer().createPane({
      name: "Review agent",
      cwd: "/workspace/project",
      background: true,
    });
    const failure = await creation.catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(UnconfirmedRexPaneAllocationError);
    expect(failure).toMatchObject({
      candidate: { paneId: childBlockId, session: sessionId, server },
    });
    expect(failure).toMatchObject({
      message: expect.stringContaining(childBlockId),
    });
    expect(
      calls.filter((call) => call.args.includes("--keep-open")),
    ).toHaveLength(1);
  });
  it("retains the Rex candidate route after persistent inventory failure", async () => {
    const inventoryFailure = new Error("persistent Rex inventory failure");
    const calls = installRexMock({
      postCreateInventoryError: inventoryFailure,
      postCreateInventoryPersistent: true,
    });
    const { RexMultiplexer } = await loadRex();
    const { UnconfirmedRexPaneAllocationError } =
      await import("../src/multiplexer-rex");
    const failure = await new RexMultiplexer()
      .createPane({
        name: "Review agent",
        cwd: "/workspace/project",
        background: true,
      })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(UnconfirmedRexPaneAllocationError);
    expect(failure).toMatchObject({
      candidate: { paneId: childBlockId, session: sessionId, server },
      cause: inventoryFailure,
    });
    expect(
      calls.filter((call) => call.args.includes("--keep-open")),
    ).toHaveLength(1);
  });

  it("anchors visible Rex splits to the exact current block", async () => {
    const calls = installRexMock();
    const { RexMultiplexer } = await loadRex();
    await new RexMultiplexer().createPane({
      name: "Review agent",
      cwd: "/workspace/project",
      background: false,
      parentPane: currentBlockId,
    });
    const run = calls.find(
      (call) => call.args.includes("--server") && call.args.includes("run"),
    );
    expect(run?.args).toContain("--split=right");
    expect(run?.args).toContain("--block");
    expect(run?.args).toContain(currentBlockId);
  });

  it("sends literal text through stdin and targets the persisted server/session", async () => {
    const calls = installRexMock();
    const { RexMultiplexer } = await loadRex();
    const mux = new RexMultiplexer();
    mux.sendKeys(childBlockId, "-literal text\n", sessionId, server);
    mux.sendEnter(childBlockId, sessionId, server);
    const sends = calls.filter((call) => call.file === "rex");
    const textSend = sends.find((call) => call.args.includes("send"));
    expect(textSend?.args).toEqual([
      "--autostart=false",
      "--server",
      server,
      "send",
      "--block",
      childBlockId,
      "--session",
      sessionId,
    ]);
    expect(textSend?.options?.input).toBe("-literal text\n");
    expect(sends.some((call) => call.args.includes("send-key"))).toBe(true);
    expect(() => mux.sendKeys("-bad", "text", sessionId, server)).toThrow(
      /Invalid Rex block id/,
    );
  });
  it("does not start a stopped server for verification, liveness, or controls", async () => {
    const serverStartCounter = { value: 0 };
    installRexMock({ serverStartCounter });
    const { RexMultiplexer } = await loadRex();
    const mux = new RexMultiplexer();
    const ref = { paneId: childBlockId, session: sessionId, server };

    expect(mux.probeContext().kind).toBe("invalid");
    expect(mux.getPaneLiveness(childBlockId, sessionId, server)).toBe(
      "unknown",
    );
    await expect(
      mux.getPaneLivenessAsync(childBlockId, sessionId, server),
    ).resolves.toBe("unknown");

    await expect(
      mux.createPane({
        name: "Review agent",
        cwd: "/workspace/project",
        background: true,
      }),
    ).rejects.toThrow(/could not be verified/);
    expect(() => mux.sendKeys(childBlockId, "text", sessionId, server)).toThrow(
      /Rex server is stopped/,
    );
    expect(() => mux.sendEnter(childBlockId, sessionId, server)).toThrow(
      /Rex server is stopped/,
    );
    mux.killPane(childBlockId, sessionId, server);
    await expect(mux.focusPane(ref)).rejects.toThrow(/focus failed/);
    await expect(
      mux.capturePane(ref, { maxBytes: 64, maxLines: 1 }),
    ).rejects.toThrow(/capture failed/);

    const commands = mux.buildAttachCommands(ref);
    expect(commands.attachCommand).toContain("rex --autostart=false");
    expect(commands.focusCommand).toContain("rex --autostart=false");
    expect(serverStartCounter.value).toBe(0);
  });

  it("uses tri-state liveness, but makes no undocumented activity claim", async () => {
    const calls = installRexMock();
    const { RexMultiplexer } = await loadRex();
    const mux = new RexMultiplexer();
    expect(mux.getPaneLiveness(currentBlockId, sessionId, server)).toBe(
      "alive",
    );
    blockListing = { blocks: [] };
    expect(mux.getPaneLiveness(childBlockId, sessionId, server)).toBe("dead");
    blockListing = { malformed: true };
    expect(mux.getPaneLiveness(childBlockId, sessionId, server)).toBe(
      "unknown",
    );
    await expect(
      mux.getPaneActivityAsync(currentBlockId, sessionId, server),
    ).resolves.toBe("unknown");
    expect(calls.some((call) => call.args.includes("client"))).toBe(false);
  });

  it("bounds capture by a hard subprocess buffer and fails closed on overflow", async () => {
    const calls = installRexMock();
    const { RexMultiplexer } = await loadRex();
    const mux = new RexMultiplexer();
    const ref = { paneId: childBlockId, session: sessionId, server };
    await expect(
      mux.capturePane(ref, { maxBytes: 64, maxLines: 1 }),
    ).resolves.toEqual({ output: "last", truncated: true });
    const capture = calls.find((call) => call.args.includes("capture"));
    expect(capture?.args).toContain("--trim");
    expect(capture?.options?.maxBuffer).toBe(1024 * 1024);
    expect(capture?.options?.timeout).toBe(5_000);

    captureError = new Error("maxBuffer exceeded");
    await expect(
      mux.capturePane(ref, { maxBytes: 64, maxLines: 1 }),
    ).rejects.toThrow(/safe read bound/);
  });

  it("focuses and builds attach commands from persisted server-scoped IDs", async () => {
    const calls = installRexMock();
    const { RexMultiplexer } = await loadRex();
    const mux = new RexMultiplexer();
    const ref = { paneId: childBlockId, session: sessionId, server };
    await expect(mux.focusPane(ref)).resolves.toBeUndefined();
    expect(mux.buildAttachCommands(ref)).toEqual({
      attachCommand: `rex --autostart=false --server '${server}' focus '${childBlockId}' --session '${sessionId}'`,
      focusCommand: `rex --autostart=false --server '${server}' focus '${childBlockId}' --session '${sessionId}'`,
    });
    expect(calls.some((call) => call.args.includes("focus"))).toBe(true);
    expect(() =>
      mux.buildAttachCommands({ paneId: childBlockId, session: sessionId }),
    ).toThrow(/missing its validated server\/session identity/);
  });

  it("closes a Rex block best-effort through the public CLI", async () => {
    const calls = installRexMock();
    const { RexMultiplexer } = await loadRex();
    new RexMultiplexer().killPane(childBlockId, sessionId, server);
    expect(
      calls.some(
        (call) =>
          call.args.includes("close") && call.args.includes(childBlockId),
      ),
    ).toBe(true);
  });
});
