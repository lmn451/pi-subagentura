import { spawn } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ambientKittyAddresses,
  assertDisposableKittyTarget,
  compareKittyVersions,
  KITTY_MIN_VERSION,
  KITTY_TEST_MARKER,
  kittyIntegrationRequest,
  parseKittyVersion,
  parsePsEnvironment,
  type AmbientKittyAddress,
} from "./helpers/kitty-integration-guard";

let root: string;
let directory: string;
let server: string;
let socketServer: Server | undefined;

function listen(path: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const created = createServer();
    created.once("error", reject);
    created.listen(path, () => resolve(created));
  });
}

function marker(listenOn: string): void {
  writeFileSync(
    join(directory, KITTY_TEST_MARKER),
    JSON.stringify({ listenOn }),
    {
      mode: 0o600,
    },
  );
}

function check(
  overrides: { server?: string; windowId?: string } = {},
  ambient: AmbientKittyAddress[] = [],
  roots: string[] = [root],
) {
  return assertDisposableKittyTarget(
    { server: overrides.server ?? server, windowId: overrides.windowId ?? "1" },
    ambient,
    roots,
  );
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "pkg-")));
  directory = join(root, "d");
  mkdirSync(directory, { mode: 0o700 });
  server = `unix:${join(directory, "s.sock")}`;
  socketServer = await listen(join(directory, "s.sock"));
  marker(server);
});

afterEach(async () => {
  await new Promise<void>((resolve) =>
    socketServer ? socketServer.close(() => resolve()) : resolve(),
  );
  socketServer = undefined;
  rmSync(root, { recursive: true, force: true });
});

describe("kitty integration opt-in", () => {
  it("skips unless both variables are set", () => {
    expect(kittyIntegrationRequest({})).toBeUndefined();
    expect(
      kittyIntegrationRequest({ PI_SUBAGENTURA_TEST_KITTY_LISTEN_ON: server }),
    ).toBeUndefined();
    expect(
      kittyIntegrationRequest({ PI_SUBAGENTURA_TEST_KITTY_WINDOW_ID: "1" }),
    ).toBeUndefined();
    expect(
      kittyIntegrationRequest({
        PI_SUBAGENTURA_TEST_KITTY_LISTEN_ON: server,
        PI_SUBAGENTURA_TEST_KITTY_WINDOW_ID: "1",
      }),
    ).toEqual({ server, windowId: "1" });
  });

  it("accepts a marked private socket under a temp root", () => {
    expect(check()).toMatchObject({
      server,
      windowId: "1",
      directory,
      socketPath: join(directory, "s.sock"),
    });
  });

  it.each([
    ["tcp:localhost:1234"],
    ["unix:@pi-kitty-test"],
    ["unix:relative/s.sock"],
    ["fd:3"],
  ])("refuses the non-path address %s", (address) => {
    expect(() => check({ server: address })).toThrow(/unix:\/absolute/);
  });

  it("refuses an unnormalized path and an invalid window id", () => {
    expect(() => check({ server: `unix:${directory}/../d/s.sock` })).toThrow(
      /normalized/,
    );
    expect(() => check({ windowId: "0" })).toThrow(/window id/);
    expect(() => check({ windowId: "1 or id:2" })).toThrow(/window id/);
  });

  it("refuses the ambient and inherited KITTY_LISTEN_ON", () => {
    expect(() =>
      check({}, [{ source: "in the ambient environment", address: server }]),
    ).toThrow(/KITTY_LISTEN_ON in the ambient environment/);
    expect(() =>
      check({}, [{ source: "inherited by this process", address: server }]),
    ).toThrow(/KITTY_LISTEN_ON inherited by this process/);
  });

  it("refuses an alias of the ambient socket", () => {
    const alias = join(root, "alias");
    symlinkSync(directory, alias);
    expect(() =>
      check({}, [
        {
          source: "in the ambient environment",
          address: `unix:${alias}/s.sock`,
        },
      ]),
    ).toThrow(/ambient/);
    const link = join(directory, "link.sock");
    symlinkSync(join(directory, "s.sock"), link);
    expect(() =>
      check({}, [
        { source: "in the ambient environment", address: `unix:${link}` },
      ]),
    ).toThrow(/ambient/);
  });

  it("refuses sockets outside a dedicated temp subdirectory", () => {
    expect(() => check({}, [], [directory])).toThrow(/dedicated subdirectory/);
    expect(() => check({}, [], [realpathSync(tmpdir())])).toThrow(
      /dedicated subdirectory/,
    );
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), "pkg-other-")));
    try {
      expect(() => check({}, [], [elsewhere])).toThrow(
        /dedicated subdirectory/,
      );
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("refuses a group- or world-writable socket directory", () => {
    chmodSync(directory, 0o777);
    try {
      expect(() => check()).toThrow(/not group\/world writable/);
    } finally {
      chmodSync(directory, 0o700);
    }
  });

  it("refuses without the helper's marker for this exact socket", () => {
    marker(`unix:${join(directory, "other.sock")}`);
    expect(() => check()).toThrow(/does not name this socket/);
    rmSync(join(directory, KITTY_TEST_MARKER));
    expect(() => check()).toThrow(/kitty-disposable\.mjs/);
  });

  it("refuses when nothing listens at the address", () => {
    const stale = `unix:${join(directory, "gone.sock")}`;
    marker(stale);
    expect(() => check({ server: stale })).toThrow(/no socket is listening/);
  });

  it("parses ps environments and refuses unreadable or ambiguous ones", () => {
    expect(
      parsePsEnvironment(
        "node -e x PATH=/bin KITTY_LISTEN_ON=unix:/tmp/k-1 HOME=/h\n",
        "KITTY_LISTEN_ON",
      ),
    ).toEqual(["unix:/tmp/k-1"]);
    expect(
      parsePsEnvironment("node PATH=/bin HOME=/h", "KITTY_LISTEN_ON"),
    ).toEqual([]);
    expect(() =>
      parsePsEnvironment(
        "node -e x KITTY_LISTEN_ON=unix:/a",
        "KITTY_LISTEN_ON",
      ),
    ).toThrow(/no PATH entry/);
    for (const output of [
      "node PATH=/bin KITTY_LISTEN_ON=unix:/tmp/a b HOME=/h",
      "node PATH=/bin KITTY_LISTEN_ON=unix:/tmp/a b",
      "node PATH=/bin KITTY_LISTEN_ON=unix:/tmp/a\tb HOME=/h",
    ])
      expect(() => parsePsEnvironment(output, "KITTY_LISTEN_ON")).toThrow(
        /contains whitespace/,
      );
  });

  async function startEnvChild(env: NodeJS.ProcessEnv) {
    const child = spawn(
      process.execPath,
      ["-e", "process.stdout.write('ready'); setTimeout(() => {}, 10000)"],
      { env, stdio: ["ignore", "pipe", "ignore"] },
    );
    await new Promise((resolve) => child.stdout!.once("data", resolve));
    return child;
  }

  it.runIf(process.platform === "linux" || process.platform === "darwin")(
    "refuses a process environment that could not be read",
    async () => {
      const child = await startEnvChild({ KITTY_LISTEN_ON: server });
      try {
        expect(() => ambientKittyAddresses({}, [child.pid!])).toThrow(
          /PATH entry/,
        );
      } finally {
        child.kill("SIGKILL");
      }
    },
  );

  it.runIf(process.platform === "linux" || process.platform === "darwin")(
    "reads KITTY_LISTEN_ON from a process's exec-time environment",
    async () => {
      const child = await startEnvChild({
        PATH: process.env.PATH,
        KITTY_LISTEN_ON: server,
      });
      try {
        expect(ambientKittyAddresses({}, [child.pid!])).toEqual([
          { source: `inherited by process ${child.pid}`, address: server },
        ]);
        expect(
          ambientKittyAddresses({ KITTY_LISTEN_ON: "unix:/x" }, []),
        ).toEqual([
          { source: "in the ambient environment", address: "unix:/x" },
        ]);
      } finally {
        child.kill("SIGKILL");
      }
    },
  );
});

describe("kitty integration scripts and version floor", () => {
  it("keeps the real-kitty suite out of default runs", () => {
    const { scripts } = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { scripts: Record<string, string> };
    for (const name of ["test", "test:unit", "coverage:check"])
      expect(scripts[name]).toContain(
        "--exclude tests/kitty.integration.test.ts",
      );
    expect(scripts["test:kitty"]).toBe(
      "vitest run tests/kitty.integration.test.ts",
    );
  });

  it("parses and compares kitty versions", () => {
    expect(KITTY_MIN_VERSION).toBe("0.51.1");
    expect(parseKittyVersion("kitty 0.51.1 created by Kovid Goyal\n")).toBe(
      "0.51.1",
    );
    expect(parseKittyVersion("not kitty")).toBeUndefined();
    expect(compareKittyVersions("0.51.1", KITTY_MIN_VERSION)).toBe(0);
    expect(compareKittyVersions("0.52.0", KITTY_MIN_VERSION)).toBe(1);
    expect(compareKittyVersions("0.50.9", KITTY_MIN_VERSION)).toBe(-1);
  });
});
