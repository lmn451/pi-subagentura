import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveMuxForLaunch } from "../src/multiplexer";
import { withCoreInspectionSlot } from "../src/multiplexer-core-inspection-queue";
import { debugLog } from "../src/helpers";
import { muxEnvironmentKeys } from "./helpers/mux-environment";
import {
  resolveCurrentMuxContext,
  resolveCurrentMuxContextAsync,
} from "../src/multiplexer-current-context";

vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  lstatSync: (path: string) => ({
    isCharacterDevice: () => true,
    rdev: path === "/dev/ttys001" ? 0x10000001 : 0x10000002,
  }),
}));

type Query = (
  file: string,
  args: string[],
  options: { timeout: number },
) => string;
const { query } = vi.hoisted(() => ({ query: vi.fn<Query>() }));
vi.mock("../src/helpers", () => ({ debugLog: vi.fn() }));
vi.mock("node:child_process", () => ({
  execFileSync: query,
  execFile: (
    file: string,
    args: string[],
    options: { timeout: number },
    reply: (error: unknown, output: string) => void,
  ) => {
    try {
      reply(null, query(file, args, options));
    } catch (error) {
      reply(error, "");
    }
    return { stdin: { end() {} } };
  },
}));
// Isolate process and host observations from the developer's socket and environment.
vi.mock("../src/multiplexer-herdr-core", async (original) => ({
  ...(await original<typeof import("../src/multiplexer-herdr-core")>()),
  herdrCoreEnv: (_socket: string, env: NodeJS.ProcessEnv) => env,
  herdrCoreEnvAsync: async (_socket: string, env: NodeJS.ProcessEnv) => env,
}));
const env = {
  HC_TERMINAL_ID: "t1",
  HC_TERMINAL_SOCKET: "/tmp/synthetic-core.sock",
};
const self = process.pid;
const shell = self + 1;
const server = self + 2;
const pids = [self, shell, server, 1].map(String);
const links = `${self} ${shell}\n${shell} ${server}\n${server} 1\n1 0\n`;
const details = `${self} ${shell} 16/1 pi\n${shell} ${server} 16/1 sh\n${server} 1 ?? hc\n1 0 ?? launchd\n`;
const ancestryFailure = (stage: string, reason: string, elapsedMs = 0) => ({
  kind: "unavailable",
  candidates: ["herdr-core"],
  message: `Herdr Core context is unavailable: process ancestry unavailable (stage=${stage}, reason=${reason}, elapsed=${elapsedMs} ms); refusing to guess.`,
});
const ownershipFailure = {
  kind: "unavailable",
  candidates: ["herdr-core"],
  message:
    "Herdr Core context is unavailable: host ownership not verified; refusing to guess.",
};
let graph: string;
let snapshot: string;
let reportPid: number;
let now: number;
let linkTime: number;
let detailTime: number;
let hostError: boolean;

beforeEach(() => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  vi.spyOn(performance, "now").mockImplementation(() => now);
  graph = links + `${self + 3} 1\n`;
  snapshot = details;
  reportPid = shell;
  now = 0;
  linkTime = 0;
  detailTime = 0;
  hostError = false;
  query.mockReset().mockImplementation((file, args) => {
    if (file === "hc" && !hostError)
      return JSON.stringify({ address: "t1", state: "live", pid: reportPid });
    if (file === "ps" && args.join(" ") === "-axo pid=,ppid=") {
      now += linkTime;
      return graph;
    }
    if (
      file === "ps" &&
      args.join(" ") === `-p ${args[1]} -o pid=,ppid=,tdev=,comm=`
    ) {
      if (args[1]!.includes(",")) return timeout();
      now += detailTime;
      return snapshot
        .split("\n")
        .filter((row) => row.startsWith(`${args[1]} `))
        .map((row) => row + "\n")
        .join("");
    }
    throw new Error("private subprocess diagnostic");
  });
});
afterEach(() => vi.restoreAllMocks());

function timeout(): never {
  now += query.mock.lastCall![2].timeout + 119;
  throw Object.assign(new Error("timed out"), {
    code: null,
    killed: true,
    signal: "SIGKILL",
  });
}

describe("automatic Herdr Core launch on macOS", () => {
  beforeEach(() => {
    for (const key of muxEnvironmentKeys) vi.stubEnv(key, undefined);
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.mocked(debugLog).mockClear();
  });

  it("launches when a PID list times out but single PID reads are fast", async () => {
    linkTime = 40;
    detailTime = 10;
    const launch = await resolveMuxForLaunch();
    expect(launch.context).toMatchObject({ mux: "herdr-core", paneId: "t1" });
    expect(
      query.mock.calls.map(([, args]) =>
        args[0] === "-p" ? args[1] : args[0],
      ),
    ).toEqual(["-axo", ...pids, "-axo", "get"]);
  });

  it("shares three seconds across all reads before checking the host", async () => {
    linkTime = 499;
    detailTime = 500;
    const launch = await resolveMuxForLaunch();
    expect(launch.context.mux).toBe("herdr-core");
    expect(query.mock.calls.map(([, , options]) => options.timeout)).toEqual([
      3000, 2501, 2001, 1501, 1001, 501, 1500,
    ]);
  });

  it("restarts from fresh links after a partial details timeout", async () => {
    query
      .mockReturnValueOnce(graph)
      .mockReturnValueOnce(`${self} ${shell} 16/1 pi\n`)
      .mockImplementationOnce(timeout);
    graph = `${self} ${server}\n${server} 1\n1 0\n`;
    snapshot = `${self} ${server} 16/1 pi\n${server} 1 ?? sh\n1 0 ?? launchd\n`;
    reportPid = server;
    linkTime = 1600;
    detailTime = 599;
    const launch = await resolveMuxForLaunch();
    expect(launch.context).toMatchObject({ mux: "herdr-core", paneId: "t1" });
    expect(
      query.mock.calls.map(([, args]) =>
        args[0] === "-p" ? args[1] : args[0],
      ),
    ).toEqual([
      "-axo",
      String(self),
      String(shell),
      "-axo",
      String(self),
      String(server),
      "1",
      "-axo",
      "get",
    ]);
    expect(query.mock.calls.map(([, , options]) => options.timeout)).toEqual([
      3000, 3000, 3000, 5000, 3400, 2801, 2202, 1603, 1500,
    ]);
    expect(vi.mocked(debugLog).mock.calls).toEqual([
      [
        "info",
        "mux_core_inspection",
        {
          purpose: "launch",
          attempt: 1,
          queueMs: 0,
          linksMs: 0,
          detailsMs: 3119,
          elapsedMs: 3119,
          stage: "details",
          reason: "ps_timeout",
        },
      ],
      [
        "info",
        "mux_core_inspection",
        {
          purpose: "launch",
          attempt: 2,
          queueMs: 0,
          linksMs: 3200,
          detailsMs: 1797,
          elapsedMs: 4997,
        },
      ],
    ]);
  });

  it("reports a full queue and separates wait time from the admitted deadline", async () => {
    const gate = Promise.withResolvers<void>();
    const active = [
      withCoreInspectionSlot(() => gate.promise),
      withCoreInspectionSlot(() => gate.promise),
    ];
    const queued = resolveMuxForLaunch();
    const rest = Array.from({ length: 15 }, () =>
      withCoreInspectionSlot(async () => true),
    );
    try {
      await expect(resolveMuxForLaunch()).rejects.toThrow(
        /stage=queue, reason=queue_full.*No pane was created/,
      );
      expect(query).not.toHaveBeenCalled();
      now = 4300;
    } finally {
      gate.resolve();
      await Promise.all([...active, ...rest, queued]);
    }
    expect(query.mock.calls[0]![2].timeout).toBe(3000);
    expect(vi.mocked(debugLog).mock.lastCall?.[2]).toMatchObject({
      queueMs: 4300,
      elapsedMs: 0,
    });
  });

  it("stops after one retry and reports the final failure", async () => {
    query
      .mockImplementationOnce(timeout)
      .mockReturnValueOnce(graph)
      .mockImplementationOnce(timeout);
    await expect(resolveMuxForLaunch()).rejects.toThrow(
      /stage=details, reason=ps_timeout, elapsed=5119 ms.*No pane was created/,
    );
    expect(query).toHaveBeenCalledTimes(3);
  });

  it.each([false, true])(
    "rejects late ownership evidence (retry=%s)",
    async (retry) => {
      if (retry) query.mockImplementationOnce(timeout);
      linkTime = 1000;
      detailTime = retry ? 4000 : 2000;
      await expect(resolveMuxForLaunch()).rejects.toThrow(
        /stage=details, reason=deadline_elapsed/,
      );
      expect(query).toHaveBeenCalledTimes(retry ? 3 : 2);
    },
  );

  it("rejects an unrelated host after a links timeout", async () => {
    query.mockImplementationOnce(timeout);
    reportPid = self + 3;
    await expect(resolveMuxForLaunch()).rejects.toThrow(
      /host ownership not verified/,
    );
    expect(query.mock.calls.at(-1)?.[0]).toBe("hc");
    expect(query).toHaveBeenCalledTimes(8);
  });

  it("retries the full process table on Linux before verifying Core", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    query.mockImplementationOnce(timeout).mockReturnValueOnce(details);
    const launch = await resolveMuxForLaunch();
    expect(launch.context.mux).toBe("herdr-core");
    expect(
      query.mock.calls.map(([file, , options]) => [file, options.timeout]),
    ).toEqual([
      ["ps", 3000],
      ["ps", 5000],
      ["hc", 1500],
    ]);
  });

  it("does not retry malformed evidence", async () => {
    query.mockReturnValueOnce("invalid\n");
    await expect(resolveMuxForLaunch()).rejects.toThrow(/invalid_table/);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("stops between detail reads when cancelled", async () => {
    const controller = new AbortController();
    query.mockReturnValueOnce(graph).mockImplementationOnce(() => {
      controller.abort(new Error("cancel launch"));
      return `${self} ${shell} 16/1 pi\n`;
    });
    await expect(resolveMuxForLaunch({}, controller.signal)).rejects.toThrow(
      /cancel launch/,
    );
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("rejects a chain that changed after the first PID was checked", async () => {
    query.mockReturnValueOnce(graph);
    graph = graph.replace(`${self} ${shell}`, `${self} ${server}`);
    await expect(resolveMuxForLaunch()).rejects.toThrow(
      /stage=links, reason=chain_mismatch.*No pane was created/,
    );
    expect(query).toHaveBeenCalledTimes(6);
    expect(query.mock.calls.every(([file]) => file === "ps")).toBe(true);
  });

  it("rejects a late final links check without retrying", async () => {
    linkTime = 500;
    detailTime = 500;
    await expect(resolveMuxForLaunch()).rejects.toThrow(
      /stage=links, reason=deadline_elapsed.*No pane was created/,
    );
    expect(query).toHaveBeenCalledTimes(6);
  });

  it("keeps the details byte bound across single PID reads", async () => {
    snapshot = details.replaceAll("16/1", "16/1 " + "x".repeat(512 * 1024));
    await expect(resolveMuxForLaunch()).rejects.toThrow(
      /stage=details, reason=invalid_table/,
    );
    expect(query).toHaveBeenCalledTimes(3);
  });

  it("does not retry after cancellation", async () => {
    const controller = new AbortController();
    query.mockImplementationOnce(() => {
      controller.abort(new Error("cancel launch"));
      return timeout();
    });
    await expect(resolveMuxForLaunch({}, controller.signal)).rejects.toThrow(
      /cancel launch/,
    );
    expect(query).toHaveBeenCalledTimes(1);
  });
});

for (const resolve of [
  resolveCurrentMuxContext,
  resolveCurrentMuxContextAsync,
]) {
  it(`${resolve.name}: queries details only for the validated chain and verifies the host`, async () => {
    graph = graph.trimEnd().split("\n").reverse().join("\n") + "\n";
    expect(await resolve(env)).toMatchObject({
      kind: "ready",
      target: { mux: "herdr-core", paneId: "t1" },
    });
    expect(
      query.mock.calls.map(([, args]) =>
        args[0] === "-p" ? args[1] : args[0],
      ),
    ).toEqual(["-axo", ...pids, "-axo", "get"]);
  });

  it.each([
    ["cycle", links.replace(`${server} 1`, `${server} ${self}`)],
    ["missing parent", links.replace(`${server} 1\n`, "")],
    ["premature root", links.replace(`${server} 1`, `${server} 0`)],
    ["duplicate PID", links + `${server} 1\n`],
    ["unsafe PID", links + "9007199254740992 1\n"],
    ["negative PID", links + "-9 1\n"],
    ["truncated row", links.trimEnd()],
    ["too many records", links + "9 1\n".repeat(8192)],
    [
      "too many ancestors",
      Array.from(
        { length: 66 },
        (_, i) => `${self + i} ${self + i + 1}\n`,
      ).join("") + `${self + 66} 1\n1 0\n`,
    ],
  ])(
    `${resolve.name}: rejects a %s in process links`,
    async (_label, invalid) => {
      graph = invalid;
      const invalidChain = [
        "cycle",
        "missing parent",
        "premature root",
        "too many ancestors",
      ].includes(_label);
      expect(await resolve(env)).toEqual(
        ancestryFailure(
          "links",
          invalidChain ? "invalid_chain" : "invalid_table",
        ),
      );
      expect(query).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [
      "reparented caller",
      details.replace(`${self} ${shell}`, `${self} ${server}`),
    ],
    [
      "reparented ancestor",
      details.replace(`${shell} ${server}`, `${shell} 1`),
    ],
    [
      "same PIDs with different parents",
      `${self} ${server} 16/1 pi\n${server} ${shell} 16/1 sh\n${shell} 1 ?? hc\n1 0 ?? launchd\n`,
    ],
    ["missing detail", details.replace(`${shell} ${server} 16/1 sh\n`, "")],
    ["unverified device", details.replace("16/1", "17/1")],
    ["malformed tty", details.replace("16/1", "../tty")],
  ])(
    `${resolve.name}: rejects %s before any host check`,
    async (_label, invalid) => {
      snapshot = invalid;
      const reason =
        _label === "missing detail" ||
        _label === "malformed tty" ||
        _label === "unverified device"
          ? "invalid_table"
          : "chain_mismatch";
      expect(await resolve(env)).toEqual(ancestryFailure("details", reason));
      expect(query.mock.calls.every(([file]) => file === "ps")).toBe(true);
    },
  );

  it.each([
    ["wrong PID", `${self + 3} ${shell} 16/1 pi\n`],
    ["extra row", details],
  ])(
    `${resolve.name}: rejects a %s in a single PID result`,
    async (_label, invalid) => {
      query.mockReturnValueOnce(graph).mockReturnValueOnce(invalid);
      expect(await resolve(env)).toEqual(
        ancestryFailure("details", "chain_mismatch"),
      );
      expect(query).toHaveBeenCalledTimes(2);
    },
  );

  it(`${resolve.name}: refuses a live host with an unrelated PID`, async () => {
    reportPid = self + 3;
    expect(await resolve(env)).toEqual(ownershipFailure);
    expect(query.mock.calls.at(-1)?.[0]).toBe("hc");
  });
  it(`${resolve.name}: refuses an outer shell beyond a nearer mux`, async () => {
    snapshot = details
      .replace("16/1 sh", "16/1 tmux")
      .replace("?? hc", "16/2 sh");
    reportPid = server;
    expect(await resolve(env)).toEqual(ownershipFailure);
  });
  it(`${resolve.name}: reports host verification failure without exposing subprocess text`, async () => {
    hostError = true;
    expect(await resolve(env)).toEqual(ownershipFailure);
  });
  it.each([1, 2])(
    `${resolve.name}: fails closed when process read %d times out`,
    async (failedRead) => {
      if (failedRead === 2) query.mockReturnValueOnce(graph);
      query.mockImplementationOnce(() => {
        throw Object.assign(new Error("private process diagnostic"), {
          code: "ETIMEDOUT",
        });
      });
      expect(await resolve(env)).toEqual(
        ancestryFailure(failedRead === 1 ? "links" : "details", "ps_timeout"),
      );
      expect(query).toHaveBeenCalledTimes(failedRead);
    },
  );
  it.each([
    [{ code: null, killed: true, signal: "SIGKILL" }, "ps_timeout"],
    [
      {
        code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
        killed: true,
        signal: "SIGKILL",
      },
      "ps_failed",
    ],
    [{ code: null, killed: false, signal: "SIGKILL" }, "ps_failed"],
  ] as const)(
    `${resolve.name}: reports bounded command evidence (%j)`,
    async (fields, reason) => {
      query.mockReturnValueOnce(graph).mockImplementationOnce(() => {
        now += 1384;
        throw Object.assign(new Error("private process output"), fields);
      });
      expect(await resolve(env)).toEqual(
        ancestryFailure("details", reason, 1384),
      );
      expect(query).toHaveBeenCalledTimes(2);
    },
  );
  it(`${resolve.name}: deducts time spent in the first read`, async () => {
    linkTime = 605;
    expect((await resolve(env)).kind).toBe("ready");
    expect(
      query.mock.calls.slice(0, 2).map(([, , options]) => options.timeout),
    ).toEqual([1500, 895]);
  });
  it.each([
    [1500, 0, 1],
    [1200, 301, 2],
  ])(
    `${resolve.name}: refuses late process evidence (%d + %d ms)`,
    async (first, second, calls) => {
      linkTime = first;
      detailTime = second;
      expect(await resolve(env)).toEqual(
        ancestryFailure(
          calls === 1 ? "links" : "details",
          "deadline_elapsed",
          first + second,
        ),
      );
      expect(query).toHaveBeenCalledTimes(calls);
    },
  );
  it(`${resolve.name}: keeps the existing Linux process read for Core`, async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    query.mockReturnValueOnce(details);
    expect((await resolve(env)).kind).toBe("ready");
    expect(query.mock.calls[0]?.[1]).toEqual(["-axo", "pid=,ppid=,tty=,comm="]);
    expect(query.mock.calls.map(([file]) => file)).toEqual(["ps", "hc"]);
  });
  it(`${resolve.name}: keeps incomplete Core markers unavailable`, async () => {
    query.mockReturnValueOnce(details);
    expect(
      await resolve({ HC_TERMINAL_SOCKET: env.HC_TERMINAL_SOCKET }),
    ).toEqual(ownershipFailure);
    expect(query.mock.calls[0]?.[1]).toEqual(["-axo", "pid=,ppid=,tty=,comm="]);
    expect(query).toHaveBeenCalledTimes(1);
  });
}
