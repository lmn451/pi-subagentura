import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  mkdirSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, constants } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { CLI_SOURCE, writeCliScript } from "../src/subagent-artifact-cli";
import {
  artifactPath,
  MAX_EVENT_TEXT_LENGTH,
  MAX_OUTPUT_SNAPSHOT_BYTES,
  readEvents,
} from "../src/artifact";
const platformSignals = constants.signals as Record<string, number>;
const hostSignalName =
  platformSignals.SIGINFO !== undefined
    ? "SIGINFO"
    : platformSignals.SIGSTKFLT !== undefined
      ? "SIGSTKFLT"
      : undefined;
function makeTmp(): string {
  return mkdtempSync(join(tmpdir(), "pi-subagentura-cli-"));
}

function runCli(
  artDir: string,
  args: string[],
  input?: string,
): { status: number; stdout: string; stderr: string } {
  // Write the CLI source to the artifact dir, then invoke it.
  const cliPath = join(artDir, "cli.mjs");
  writeCliScript(cliPath);
  const res = spawnSync("node", [cliPath, ...args], {
    env: { ...process.env, ARTIFACT_DIR: artDir },
    input,
    encoding: "utf8",
  });
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

describe("subagent-artifact CLI", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = makeTmp();
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  describe("source", () => {
    it("parses as valid JavaScript (node --check)", () => {
      // Strip the shebang (node can't parse it as a file) and write to a
      // temp .mjs file, then `node --check` it.
      const body = CLI_SOURCE.replace(/^#!.*\n/, "");
      const target = join(tmp, "check.mjs");
      writeFileSync(target, body);
      const r = spawnSync("node", ["--check", target], { encoding: "utf8" });
      expect({ status: r.status, stderr: r.stderr }).toEqual({
        status: 0,
        stderr: "",
      });
    });

    it("the generated cli.mjs is 0o700", () => {
      const cliPath = join(tmp, "cli.mjs");
      writeCliScript(cliPath);
      expect(statSync(cliPath).mode & 0o777).toBe(0o700);
    });
  });

  it.each([
    ["done", "0", 2047],
    ["done", "0", 2048],
    ["error", "failed", 2048],
    ["process-exit", "23", 1365],
    ["process-exit", "23", 1366],
    ["process-exit", "23", 2048],
    ["done", "0", 4097],
  ] as const)(
    "preserves ordinary %s %s and retries after %i activity rows",
    (command, argument, count) => {
      const art = artifactPath(tmp, "0123456789abcdef");
      mkdirSync(art.dir, { recursive: true });
      const prefix = Array.from({ length: count }, (_, i) =>
        JSON.stringify({
          version: 2,
          eventId: "tool-" + i,
          turnId: "process",
          ts: i,
          type: "tool_activity",
          phase: i % 2 ? "end" : "start",
          tool: "read",
        }),
      ).join("\n");
      writeFileSync(art.statusFile, prefix + "\n");
      writeFileSync(art.outputFile, "original");
      const invoke = () => {
        const result = runCli(art.dir, [command, argument]);
        expect(result.status, result.stderr).toBe(0);
        return readEvents(art);
      };
      const first = invoke();
      const terminal = first.find((event) => event.type === "completion");
      expect(terminal).toMatchObject({
        turnId: "process",
        source: command === "process-exit" ? "process_exit" : "explicit",
        outcome: command === "done" ? "done" : "error",
      });
      if (command === "process-exit") {
        expect(first.at(-1)).toMatchObject({
          type: "process_exited",
          exitCode: 23,
        });
      }
      writeFileSync(art.outputFile, "later");
      expect(invoke().filter((event) => event.type === "completion")).toEqual([
        terminal,
      ]);
      expect(readFileSync(terminal!.output!.path, "utf8")).toBe("original");
    },
  );

  it("reads an ordinary completion beyond the stop byte budget", () => {
    const art = artifactPath(tmp, "0123456789abcdef");
    mkdirSync(art.dir, { recursive: true });
    const head = Buffer.alloc(9 * 1024 * 1024, 0x78);
    writeFileSync(art.statusFile, Buffer.concat([head, Buffer.from("\n")]));
    for (let i = 0; i < 2; i++) {
      const result = runCli(art.dir, ["done", "0"]);
      expect(result.status, result.stderr).toBe(0);
    }
    expect(
      readEvents(art).filter((event) => event.type === "completion"),
    ).toEqual([
      expect.objectContaining({ outcome: "done", turnId: "process" }),
    ]);
  });

  describe("done", () => {
    it("writes one explicit v2 completion for repeated done commands", () => {
      runCli(tmp, ["done", "0"]);
      runCli(tmp, ["done", "0"]);
      const events = readFileSync(join(tmp, "events.ndjson"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        version: 2,
        type: "completion",
        source: "explicit",
        outcome: "done",
        status: "done",
        exitCode: 0,
      });
    });

    it("writes a done event with non-zero exit code → status error", () => {
      runCli(tmp, ["done", "1"]);
      const ev = JSON.parse(
        readFileSync(join(tmp, "events.ndjson"), "utf8").trim(),
      );
      expect(ev.status).toBe("error");
      expect(ev.exitCode).toBe(1);
    });

    it("records outputError instead of snapshotting oversized output.md", () => {
      const bytes = MAX_OUTPUT_SNAPSHOT_BYTES + 1;
      writeFileSync(join(tmp, "output.md"), Buffer.alloc(bytes, 120));

      const r = runCli(tmp, ["done", "0"]);

      expect(r.status).toBe(0);
      const ev = JSON.parse(
        readFileSync(join(tmp, "events.ndjson"), "utf8").trim(),
      );
      expect(ev.output).toBeUndefined();
      expect(ev.outputError).toEqual({
        code: "output_too_large",
        bytes,
        maxBytes: MAX_OUTPUT_SNAPSHOT_BYTES,
      });
      expect(existsSync(join(tmp, "outputs", `${ev.eventId}.md`))).toBe(false);
    });

    it("diagnoses an exit while a tool is active without recording arguments", () => {
      writeFileSync(
        join(tmp, "active-turn.json"),
        JSON.stringify({
          turnId: "active-turn",
          started: true,
          activeTools: [
            {
              name: "bash",
              callId: "tool-2",
              startedAt: Date.now(),
            },
          ],
          lastTool: "bash",
          secretArguments: "Bearer do-not-persist",
        }),
      );
      const r = runCli(tmp, ["process-exit", "0"]);
      expect(r.status).toBe(0);
      const events = readFileSync(join(tmp, "events.ndjson"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "process_exited",
          status: "done",
          exitCode: 0,
          terminationReason: "active_tool",
          lastTool: "bash",
        }),
      );
      expect(JSON.stringify(events)).not.toContain("do-not-persist");
    });
  });

  describe("process-exit diagnostics", () => {
    it("uses normal_exit after an explicit completion", () => {
      expect(runCli(tmp, ["done", "0"]).status).toBe(0);
      expect(runCli(tmp, ["process-exit", "0"]).status).toBe(0);
      const events = readFileSync(join(tmp, "events.ndjson"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(events.at(-1)).toMatchObject({
        type: "process_exited",
        status: "done",
        exitCode: 0,
        terminationReason: "normal_exit",
      });
      expect(events.at(-1)).not.toHaveProperty("lastTool");
    });

    it("records a signal alongside an unexpected exit reason", () => {
      const r = runCli(tmp, ["process-exit", "143"]);
      expect(r.status).toBe(0);
      const events = readFileSync(join(tmp, "events.ndjson"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(events.at(-1)).toMatchObject({
        type: "process_exited",
        status: "error",
        exitCode: 143,
        terminationReason: "signal",
        signal: "SIGTERM",
      });
    });

    it("records nonzero exits without inventing a signal", () => {
      const r = runCli(tmp, ["process-exit", "17"]);
      expect(r.status).toBe(0);
      const event = JSON.parse(
        readFileSync(join(tmp, "events.ndjson"), "utf8")
          .trim()
          .split("\n")
          .at(-1)!,
      );
      expect(event).toMatchObject({
        type: "process_exited",
        status: "error",
        exitCode: 17,
        terminationReason: "nonzero_exit",
      });
      expect(event).not.toHaveProperty("signal");
    });

    it("ignores malformed and oversized active-turn diagnostics", () => {
      const secret = "prompt secret and raw stderr";
      writeFileSync(join(tmp, "active-turn.json"), `${secret}\n`);
      expect(runCli(tmp, ["process-exit", "0"]).status).toBe(0);
      const malformedEvents = readFileSync(join(tmp, "events.ndjson"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(malformedEvents.at(-1)).toMatchObject({
        type: "process_exited",
        terminationReason: "unknown",
      });
      expect(JSON.stringify(malformedEvents)).not.toContain(secret);

      rmSync(join(tmp, "events.ndjson"));
      writeFileSync(
        join(tmp, "active-turn.json"),
        JSON.stringify({
          turnId: "turn",
          started: true,
          lastTool: "x".repeat(20_000),
        }),
      );
      expect(runCli(tmp, ["process-exit", "0"]).status).toBe(0);
      const oversizedEvents = readFileSync(join(tmp, "events.ndjson"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(oversizedEvents.at(-1)).toMatchObject({
        type: "process_exited",
        terminationReason: "unknown",
      });
      expect(JSON.stringify(oversizedEvents)).not.toContain("x".repeat(200));
    });

    it("keeps cancellation and completion precedence over active metadata", () => {
      writeFileSync(
        join(tmp, "active-turn.json"),
        JSON.stringify({
          turnId: "active-turn",
          started: true,
          activeTools: [{ name: "bash", startedAt: Date.now() }],
          lastTool: "bash",
        }),
      );
      writeFileSync(join(tmp, ".cancelled"), "", { mode: 0o600 });
      expect(runCli(tmp, ["cancelled"]).status).toBe(0);
      expect(runCli(tmp, ["process-exit", "143"]).status).toBe(0);
      let event = JSON.parse(
        readFileSync(join(tmp, "events.ndjson"), "utf8")
          .trim()
          .split("\n")
          .at(-1)!,
      );
      expect(event).toMatchObject({
        type: "process_exited",
        status: "cancelled",
        terminationReason: "normal_exit",
        signal: "SIGTERM",
      });
      expect(event).not.toHaveProperty("lastTool");

      rmSync(join(tmp, "events.ndjson"));
      rmSync(join(tmp, ".cancelled"));
      writeFileSync(
        join(tmp, "active-turn.json"),
        JSON.stringify({
          turnId: "active-turn",
          started: true,
          activeTools: [{ name: "bash", startedAt: Date.now() }],
          lastTool: "bash",
        }),
      );
      expect(runCli(tmp, ["done", "0"]).status).toBe(0);
      expect(runCli(tmp, ["process-exit", "0"]).status).toBe(0);
      event = JSON.parse(
        readFileSync(join(tmp, "events.ndjson"), "utf8")
          .trim()
          .split("\n")
          .at(-1)!,
      );
      expect(event).toMatchObject({
        type: "process_exited",
        terminationReason: "normal_exit",
      });
      expect(event).not.toHaveProperty("lastTool");
    });
  });

  describe("completion locking", () => {
    it("serializes concurrent completion writers for one turn", async () => {
      const cliPath = join(tmp, "cli.mjs");
      writeCliScript(cliPath);
      writeFileSync(
        join(tmp, "active-turn.json"),
        JSON.stringify({ turnId: "shared-turn", startedAt: Date.now() }),
      );
      writeFileSync(join(tmp, "output.md"), "stable output");

      const commands = Array.from({ length: 16 }, (_, index) =>
        index % 3 === 0 ? ["cancelled"] : ["done", "0"],
      );
      await Promise.all(
        commands.map(
          (args) =>
            new Promise<void>((resolve, reject) => {
              const child = spawn("node", [cliPath, ...args], {
                env: { ...process.env, ARTIFACT_DIR: tmp },
              });
              child.once("error", reject);
              child.once("exit", (code) => {
                if (code === 0) resolve();
                else reject(new Error(`completion writer exited ${code}`));
              });
            }),
        ),
      );

      const events = readFileSync(join(tmp, "events.ndjson"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(
        events.filter(
          (event) =>
            event.type === "completion" && event.turnId === "shared-turn",
        ),
      ).toHaveLength(1);
      expect(existsSync(join(tmp, "outputs"))).toBe(true);
    });
  });

  describe("error", () => {
    it("writes an error event with message", () => {
      runCli(tmp, ["error", "boom"]);
      const ev = JSON.parse(
        readFileSync(join(tmp, "events.ndjson"), "utf8").trim(),
      );
      expect(ev.type).toBe("completion");
      expect(ev.outcome).toBe("error");
      expect(ev.status).toBe("error");
      expect(ev.message).toBe("boom");
    });

    it("bounds generated CLI error text", () => {
      const message = "x".repeat(MAX_EVENT_TEXT_LENGTH + 10);
      const r = runCli(tmp, ["error", message]);

      expect(r.status).toBe(0);
      const ev = JSON.parse(
        readFileSync(join(tmp, "events.ndjson"), "utf8").trim(),
      );
      expect(ev.message).toBe("x".repeat(MAX_EVENT_TEXT_LENGTH));
      expect(ev.errorMessage).toBe("x".repeat(MAX_EVENT_TEXT_LENGTH));
    });
  });

  describe("cancelled", () => {
    it("writes a cancelled event", () => {
      runCli(tmp, ["cancelled"]);
      const ev = JSON.parse(
        readFileSync(join(tmp, "events.ndjson"), "utf8").trim(),
      );
      expect(ev.type).toBe("completion");
      expect(ev.outcome).toBe("cancelled");
      expect(ev.status).toBe("cancelled");
    });
  });

  describe("errors", () => {
    it("fails when ARTIFACT_DIR is unset", () => {
      // Spawn without ARTIFACT_DIR
      const cliPath = join(tmp, "cli.mjs");
      writeCliScript(cliPath);
      const r = spawnSync("node", [cliPath, "start"], {
        env: { ...process.env, ARTIFACT_DIR: "" },
        encoding: "utf8",
      });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("ARTIFACT_DIR not set");
    });

    it("fails on unknown subcommand", () => {
      const r = runCli(tmp, ["bogus"]);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("Unknown command");
    });
  });
});

describe("platform process-exit signals", () => {
  it.each(["SIGBUS", "SIGUSR1"] as const)(
    "uses the platform number for %s",
    (signal) => {
      const tmp = makeTmp();
      try {
        const exitCode = 128 + constants.signals[signal];
        expect(runCli(tmp, ["process-exit", String(exitCode)]).status).toBe(0);
        const event = JSON.parse(
          readFileSync(join(tmp, "events.ndjson"), "utf8")
            .trim()
            .split("\n")
            .at(-1)!,
        );
        expect(event).toMatchObject({
          type: "process_exited",
          exitCode,
          signal,
        });
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(hostSignalName === undefined)(
    `preserves host-only ${hostSignalName ?? "signal"} through readEvents`,
    () => {
      const tmp = makeTmp();
      try {
        const art = artifactPath(tmp, "child");
        mkdirSync(art.dir);
        const signalName = hostSignalName!;
        const signalNumber = platformSignals[signalName];
        const exitCode = 128 + signalNumber;
        expect(runCli(art.dir, ["process-exit", String(exitCode)]).status).toBe(
          0,
        );

        const signalAliases = Object.entries(platformSignals)
          .filter(([, number]) => number === signalNumber)
          .map(([signal]) => signal);
        const event = readEvents(art).at(-1);
        expect(event).toMatchObject({
          type: "process_exited",
          exitCode,
          terminationReason: "signal",
        });
        expect(event?.type === "process_exited" ? signalAliases : []).toContain(
          event?.type === "process_exited" ? event.signal : undefined,
        );
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.each(["SIGINFO", "SIGSTKFLT"] as const)(
    "normalizes portable platform signal %s",
    (signal) => {
      const tmp = makeTmp();
      try {
        const art = artifactPath(tmp, "child");
        mkdirSync(art.dir);
        writeFileSync(
          art.statusFile,
          `${JSON.stringify({
            version: 2,
            eventId: `event-${signal}`,
            turnId: "turn",
            ts: 1,
            type: "process_exited",
            status: "error",
            exitCode: 157,
            terminationReason: "signal",
            signal,
          })}\n`,
        );

        expect(readEvents(art)).toMatchObject([
          {
            type: "process_exited",
            terminationReason: "signal",
            signal,
          },
        ]);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );
});
