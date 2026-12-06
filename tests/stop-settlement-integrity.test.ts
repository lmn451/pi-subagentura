import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { artifactPath, readEvents } from "../src/artifact";
import {
  CLI_SOURCE,
  runPendingStopOperation,
} from "../src/subagent-artifact-cli";
let root: string;
let art: ReturnType<typeof artifactPath>;
let attempt: string;
function cli(...args: string[]) {
  const result = spawnSync(
    process.execPath,
    [join(art.dir, "cli.mjs"), ...args],
    { env: { ARTIFACT_DIR: art.dir }, encoding: "utf8" },
  );
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout ? JSON.parse(result.stdout) : undefined;
}
function settle(mode: string) {
  return mode === "helper"
    ? cli("stop-settle", attempt, "confirmed")
    : runPendingStopOperation(art.dir, "stop-settle", attempt, "confirmed");
}
function file(name: string) {
  return join(art.dir, name);
}
function receipt() {
  return file(`.process-exit-${attempt}.json`);
}
function marker() {
  return file(".pending-launch-stop");
}
function terminal() {
  return readEvents(art).filter((event) => event.type === "completion");
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "stop-integrity-"));
  art = artifactPath(root, "0123456789abcdef");
  mkdirSync(art.dir, { recursive: true });
  writeFileSync(file("cli.mjs"), CLI_SOURCE);
  writeFileSync(
    file("active-turn.json"),
    JSON.stringify({ turnId: "original-turn", started: true }),
  );
  writeFileSync(file("output.md"), "original output");
  attempt = randomUUID();
  cli("stop-begin", attempt);
  cli("process-exit", "23");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
describe.each(["helper", "parent"])(
  "exact terminal integrity through %s",
  (mode) => {
    it("fails closed on an interrupted ledger and settles once after explicit repair", () => {
      appendFileSync(art.statusFile, '{"type":"completion","turnId":');
      const bytes = readFileSync(art.statusFile);
      for (let i = 0; i < 2; i++) {
        expect(() => settle(mode)).toThrow();
        expect(existsSync(marker())).toBe(true);
        expect(existsSync(file(`.stop-resolution-${attempt}.json`))).toBe(
          false,
        );
        expect(terminal()).toHaveLength(0);
        expect(readFileSync(art.statusFile)).toEqual(bytes);
      }
      appendFileSync(art.statusFile, "\n"); // Explicit operator repair commits the discard boundary, preserving every byte.
      expect(settle(mode)).toMatchObject({ ownsResult: true });
      expect(settle(mode)).toMatchObject({ ownsResult: true });
      expect(terminal()).toEqual([
        expect.objectContaining({
          eventId: JSON.parse(readFileSync(receipt(), "utf8")).eventId,
          turnId: "original-turn",
        }),
      ]);
      expect(
        readEvents(art).filter((event) => event.type === "process_exited"),
      ).toHaveLength(1);
    });
    it.each(["missing", "partial", "invalid", "oversized"])(
      "does not trust a resolution after its terminal becomes %s",
      (damage) => {
        const observed = JSON.parse(readFileSync(receipt(), "utf8"));
        expect(settle(mode)).toMatchObject({ ownsResult: true });
        const lines = readFileSync(art.statusFile, "utf8")
          .trimEnd()
          .split("\n");
        const completed = JSON.parse(lines.pop()!);
        const prefix = lines.join("\n") + "\n";
        const tail =
          damage === "missing"
            ? ""
            : damage === "partial"
              ? JSON.stringify(completed)
              : JSON.stringify({
                  ...completed,
                  ...(damage === "invalid"
                    ? { ts: -1 }
                    : { message: "x".repeat(1024 * 1024 + 1) }),
                }) + "\n";
        writeFileSync(art.statusFile, prefix + tail);
        writeFileSync(
          file("active-turn.json"),
          JSON.stringify({ turnId: "later-turn" }),
        );
        writeFileSync(file("output.md"), "later staging");
        const bytes = readFileSync(art.statusFile);
        for (let i = 0; i < 2; i++) {
          expect(() => settle(mode)).toThrow();
          expect(existsSync(marker())).toBe(true);
          expect(terminal()).toHaveLength(0);
          expect(readFileSync(art.statusFile)).toEqual(bytes);
          expect(readFileSync(observed.output.path, "utf8")).toBe(
            "original output",
          );
          expect(() => cli("stop-begin", randomUUID())).toThrow();
        }
      },
    );
    it.each([
      "intact",
      "wrong-turn",
      "wrong-fact",
      "wrong-attempt",
      "no-fact",
      "duplicate-fact",
      "wrong-output-id",
    ])(
      "checks unanchored legacy receipt against durable exit: %s",
      (damage) => {
        const pending = JSON.parse(readFileSync(marker(), "utf8"));
        delete pending.observationIdentity;
        writeFileSync(marker(), JSON.stringify(pending));
        const saved = JSON.parse(readFileSync(receipt(), "utf8"));
        const legacy = { ...saved, version: 1 };
        delete legacy.captureState;
        if (damage === "wrong-turn") {
          legacy.turnId = "wrong-turn";
          legacy.eventId = randomUUID();
        }
        if (damage === "wrong-fact") legacy.factId = randomUUID();
        if (damage === "wrong-attempt") legacy.attemptId = randomUUID();
        if (damage === "wrong-output-id") legacy.eventId = randomUUID();
        writeFileSync(receipt(), JSON.stringify(legacy));
        const log = readFileSync(art.statusFile);
        if (damage === "no-fact") writeFileSync(art.statusFile, "");
        if (damage === "duplicate-fact") appendFileSync(art.statusFile, log);
        writeFileSync(
          file("active-turn.json"),
          JSON.stringify({ turnId: "later-turn" }),
        );
        writeFileSync(file("output.md"), "later staging");
        if (damage === "intact") {
          expect(settle(mode)).toMatchObject({ ownsResult: true });
          expect(settle(mode)).toMatchObject({ ownsResult: true });
          expect(terminal()).toEqual([
            expect.objectContaining({
              eventId: saved.eventId,
              turnId: "original-turn",
            }),
          ]);
        } else {
          for (let i = 0; i < 2; i++) {
            expect(() => settle(mode)).toThrow();
            expect(existsSync(marker())).toBe(true);
            expect(terminal()).toHaveLength(0);
          }
        }
      },
    );
    it("uses intact journal identity rather than a contradictory receipt", () => {
      const saved = JSON.parse(readFileSync(receipt(), "utf8"));
      writeFileSync(
        receipt(),
        JSON.stringify({
          ...saved,
          eventId: randomUUID(),
          turnId: "wrong-turn",
        }),
      );
      expect(settle(mode)).toMatchObject({ ownsResult: true });
      expect(settle(mode)).toMatchObject({ ownsResult: true });
      expect(terminal()).toEqual([
        expect.objectContaining({
          eventId: saved.eventId,
          turnId: "original-turn",
          outputError: {
            code: "output_unavailable",
            message: expect.any(String),
          },
        }),
      ]);
    });
  },
);
function missingLegacyIdentityCannotRetarget(mode: string) {
  const pending = JSON.parse(readFileSync(marker(), "utf8"));
  delete pending.observationIdentity;
  delete pending.observationStarted;
  writeFileSync(marker(), JSON.stringify(pending));
  rmSync(receipt());
  writeFileSync(
    file("active-turn.json"),
    JSON.stringify({ turnId: "later-turn" }),
  );
  for (let i = 0; i < 2; i++) {
    expect(() => settle(mode)).toThrow();
    expect(existsSync(marker())).toBe(true);
    expect(terminal()).toHaveLength(0);
  }
}
it.each(["helper", "parent"])(
  "fences a legacy exit fact with no surviving identity: %s",
  missingLegacyIdentityCannotRetarget,
);
function priorTerminalCannotReleaseLaterClaim(mode: string) {
  rmSync(marker());
  rmSync(receipt());
  rmSync(art.statusFile);
  cli("done", "0");
  const prior = terminal();
  cli("stop-begin", attempt);
  appendFileSync(art.statusFile, '{"type":"completion","turnId":');
  const bytes = readFileSync(art.statusFile);
  for (let i = 0; i < 2; i++) {
    expect(() => settle(mode)).toThrow(/incomplete/);
    expect(existsSync(marker())).toBe(true);
    expect(terminal()).toEqual(prior);
    expect(readFileSync(art.statusFile)).toEqual(bytes);
    expect(existsSync(file(`.stop-resolution-${attempt}.json`))).toBe(false);
  }
}
it.each(["helper", "parent"])(
  "keeps a later claim fenced despite a readable prior terminal: %s",
  priorTerminalCannotReleaseLaterClaim,
);
