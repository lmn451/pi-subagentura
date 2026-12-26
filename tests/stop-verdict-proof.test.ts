import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { join } from "node:path";
import { tmpdir } from "node:os";
import { artifactPath, MAX_EVENT_RECORD_BYTES } from "../src/artifact";
import { readArtifactDocument } from "../src/artifact-read";
import {
  CLI_SOURCE,
  runPendingStopOperation,
} from "../src/subagent-artifact-cli";
const readbackFault = vi.hoisted(() => ({
  file: "",
  armed: false,
  enabled: false,
  fds: new Set<number>(),
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      const fd = Reflect.apply(fs.openSync, fs, args);
      if (String(args[0]) === readbackFault.file) readbackFault.fds.add(fd);
      return fd;
    },
    closeSync: (fd: number) => {
      readbackFault.fds.delete(fd);
      return fs.closeSync(fd);
    },
    appendFileSync: (...args: Parameters<typeof fs.appendFileSync>) => {
      const result = Reflect.apply(fs.appendFileSync, fs, args);
      if (
        readbackFault.enabled &&
        String(args[0]) === readbackFault.file &&
        JSON.parse(String(args[1])).type === "completion"
      ) {
        readbackFault.enabled = false;
        readbackFault.armed = true;
      }
      return result;
    },
    readSync: (...args: Parameters<typeof fs.readSync>) => {
      if (readbackFault.armed && readbackFault.fds.has(args[0])) {
        readbackFault.armed = false;
        throw Object.assign(
          new Error("injected positioned readback I/O failure"),
          { code: "EIO" },
        );
      }
      return Reflect.apply(fs.readSync, fs, args);
    },
  };
});
const native = true;
let root: string;
let art: ReturnType<typeof artifactPath>;
let attempt: string;
const file = (name: string) => join(art.dir, name);
function cli(...args: string[]) {
  const r = spawnSync(process.execPath, [file("cli.mjs"), ...args], {
    env: { ARTIFACT_DIR: art.dir },
    encoding: "utf8",
    timeout: 5000,
  });
  if (r.status !== 0) throw new Error(r.stderr || String(r.error));
  return r.stdout ? JSON.parse(r.stdout) : undefined;
}
function settle(
  mode: string,
  outcome: "confirmed" | "rejected" | "uncertain" = "confirmed",
) {
  return mode === "helper"
    ? cli("stop-settle", attempt, outcome)
    : runPendingStopOperation(art.dir, "stop-settle", attempt, outcome);
}
function observe() {
  cli("process-exit", "23");
  return JSON.parse(
    readFileSync(file(`.process-exit-${attempt}.json`), "utf8"),
  );
}
async function terminals() {
  return (
    await readArtifactDocument(art, { turnId: "original-turn" })
  ).events.filter((e) => e.type === "completion");
}
function changeFact(value: string) {
  const lines = readFileSync(art.statusFile, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => {
      const event = JSON.parse(line);
      if (event.type === "process_exited") {
        if (value === "absent") delete event.completionEventId;
        else
          event.completionEventId =
            value === "null"
              ? null
              : value === "invalid"
                ? "bad"
                : randomUUID();
      }
      return JSON.stringify(event);
    });
  writeFileSync(art.statusFile, lines.join("\n") + "\n");
}
function filler(count: number, size = 0) {
  return Array.from(
    { length: count },
    (_, i) =>
      JSON.stringify({
        version: 2,
        eventId: "activity-" + i,
        turnId: "original-turn",
        ts: i,
        type: "tool_activity",
        phase: "start",
        tool: "read",
        message: "x".repeat(size),
      }) + "\n",
  ).join("");
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "stop-verdict-"));
  art = artifactPath(root, "0123456789abcdef");
  mkdirSync(art.dir, { recursive: true });
  writeFileSync(file("cli.mjs"), CLI_SOURCE);
  writeFileSync(
    file("active-turn.json"),
    JSON.stringify({ turnId: "original-turn", started: true }),
  );
  attempt = randomUUID();
  cli("stop-begin", attempt);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
describe.each(["helper", "parent"])(
  "expected verdict/attempt through %s",
  (mode) => {
    it.each([
      ["confirmed", "rejected"],
      ["rejected", "confirmed"],
      ["confirmed", "uncertain"],
      ["rejected", "uncertain"],
    ] as const)(
      "keeps the %s marker immutable before a receipt on %s retry",
      async (known, conflict) => {
        const marker = file(".pending-launch-stop");
        const receipt = file(`.stop-resolution-${attempt}.json`);
        const other = mode === "helper" ? "parent" : "helper";
        mkdirSync(art.statusFile);
        expect(() => settle(mode, known)).toThrow(/EISDIR/);
        rmSync(art.statusFile, { recursive: true });
        const bytes = readFileSync(marker);
        expect(JSON.parse(bytes.toString()).outcome).toBe(known);
        expect(() => settle(other, conflict)).toThrow(/immutable/);
        expect(readFileSync(marker)).toEqual(bytes);
        expect(existsSync(receipt)).toBe(false);
        expect(existsSync(file(".cancelled"))).toBe(known === "confirmed");
        expect(existsSync(art.statusFile)).toBe(false);
        expect(settle(other, known)).toMatchObject({ outcome: known });
        expect(existsSync(marker)).toBe(false);
        expect(await terminals()).toHaveLength(known === "confirmed" ? 1 : 0);
      },
    );
    it("keeps confirmation after proof fails on an unchanged ledger", () => {
      const prefix = filler(1366);
      writeFileSync(art.statusFile, prefix);
      expect(() => settle(mode)).toThrow(/budget/);
      const marker = file(".pending-launch-stop");
      const bytes = readFileSync(marker);
      expect(() => settle(mode, "rejected")).toThrow(/immutable/);
      expect(readFileSync(marker)).toEqual(bytes);
      expect(readFileSync(art.statusFile, "utf8")).toBe(prefix);
      expect(existsSync(file(`.stop-resolution-${attempt}.json`))).toBe(false);
    });
    it("does not let an older uncertain receipt override a known marker", () => {
      settle(mode, "uncertain");
      mkdirSync(art.statusFile);
      expect(() => settle(mode, "rejected")).toThrow(/EISDIR/);
      rmSync(art.statusFile, { recursive: true });
      expect(() => settle(mode)).toThrow(/immutable/);
      expect(settle(mode, "rejected")).toMatchObject({ outcome: "rejected" });
    });
    it.each(["done", "error", "wrong-attempt", "wrong-verdict"])(
      "does not own a reserved same-turn authoritative terminal: %s",
      async (damage) => {
        const saved = observe();
        const source =
          damage === "done" || damage === "error"
            ? "explicit"
            : native
              ? "parent"
              : "process_exit";
        const outcome =
          damage === "done" || damage === "error" ? damage : "cancelled";
        appendFileSync(
          art.statusFile,
          JSON.stringify({
            version: 2,
            eventId: saved.eventId,
            turnId: "original-turn",
            ts: saved.ts + 1,
            type: "completion",
            outcome,
            source,
            ...(damage.startsWith("wrong-")
              ? {
                  stopAttemptId:
                    damage === "wrong-attempt" ? randomUUID() : attempt,
                  stopOutcome:
                    damage === "wrong-verdict" ? "rejected" : "confirmed",
                }
              : {}),
          }) + "\n",
        );
        const bytes = readFileSync(art.statusFile);
        for (let i = 0; i < 2; i++) {
          expect(() => settle(mode)).toThrow(
            /verdict|correlat|attempt|terminal/,
          );
          expect(existsSync(file(".pending-launch-stop"))).toBe(true);
        }
        expect(readFileSync(art.statusFile)).toEqual(bytes);
        expect(await terminals()).toEqual([
          expect.objectContaining({ eventId: saved.eventId, outcome, source }),
        ]);
      },
    );
    it("revalidates expected correlation instead of a copied prior tuple", async () => {
      const saved = observe();
      settle(mode);
      const path = file(`.stop-resolution-${attempt}.json`);
      const prior = JSON.parse(readFileSync(path, "utf8"));
      prior.terminal.outcome = "done";
      prior.terminal.source = "explicit";
      writeFileSync(path, JSON.stringify(prior));
      const lines = readFileSync(art.statusFile, "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => {
          const e = JSON.parse(line);
          if (e.type === "completion") {
            e.outcome = "done";
            e.source = "explicit";
            delete e.stopAttemptId;
            delete e.stopOutcome;
          }
          return JSON.stringify(e);
        });
      writeFileSync(art.statusFile, lines.join("\n") + "\n");
      const bytes = readFileSync(art.statusFile);
      expect(() => settle(mode)).toThrow(/verdict|correlat|attempt|terminal/);
      expect(existsSync(file(".pending-launch-stop"))).toBe(true);
      expect(readFileSync(art.statusFile)).toEqual(bytes);
      expect(await terminals()).toEqual([
        expect.objectContaining({
          eventId: saved.eventId,
          outcome: "done",
          source: "explicit",
        }),
      ]);
    });
    it("recovers ack-first without inventing an exit observation after a failed repeat", async () => {
      expect(settle(mode)).toMatchObject({ ownsResult: true });
      const good = readFileSync(art.statusFile);
      writeFileSync(
        art.statusFile,
        Buffer.concat([Buffer.from("\n".repeat(4097)), good]),
      );
      expect(() => settle(mode)).toThrow(/budget/);
      const restored = JSON.parse(
        readFileSync(file(".pending-launch-stop"), "utf8"),
      );
      expect(restored.observationStarted).not.toBe(true);
      writeFileSync(art.statusFile, good);
      expect(settle(mode)).toMatchObject({ ownsResult: true });
      expect(settle(mode)).toMatchObject({ ownsResult: true });
      expect(readFileSync(art.statusFile)).toEqual(good);
      expect(await terminals()).toHaveLength(1);
    });
    it.each(["record", "byte"])(
      "proves the formerly post-append-exhausting %s fixture within reserved capacity",
      async (kind) => {
        writeFileSync(
          art.statusFile,
          filler(
            kind === "record" ? 1100 : 3,
            kind === "record" ? 0 : (MAX_EVENT_RECORD_BYTES * 3) / 4,
          ),
        );
        expect(settle(mode)).toMatchObject({ ownsResult: true });
        expect(await terminals()).toHaveLength(1);
        expect(settle(mode)).toMatchObject({ ownsResult: true });
        expect(await terminals()).toHaveLength(1);
      },
    );
    it.each(["record", "byte"])(
      "does not publish when %s readback reservation cannot fit",
      async (kind) => {
        if (kind === "record") {
          observe();
          appendFileSync(art.statusFile, filler(2046));
        } else {
          writeFileSync(
            art.statusFile,
            filler(3, Math.floor(MAX_EVENT_RECORD_BYTES * 0.8)),
          );
          writeFileSync(
            file("output.md"),
            "must not be captured before reservation",
          );
        }
        const bytes = readFileSync(art.statusFile);
        expect(() => settle(mode)).toThrow(/budget/);
        expect(await terminals()).toHaveLength(0);
        expect(readFileSync(art.statusFile)).toEqual(bytes);
        expect(existsSync(file(".pending-launch-stop"))).toBe(true);
        expect(existsSync(file(`.stop-resolution-${attempt}.json`))).toBe(
          false,
        );
        expect(existsSync(file("outputs"))).toBe(false);
      },
    );
    it.each(["absent", "different", "invalid", "null"])(
      "handles no-journal first/repeat fact presence consistently: %s",
      async (value) => {
        observe();
        const markerPath = file(".pending-launch-stop");
        const marker = JSON.parse(readFileSync(markerPath, "utf8"));
        delete marker.observationIdentity;
        writeFileSync(markerPath, JSON.stringify(marker));
        changeFact(value);
        if (native && value === "absent") {
          expect(settle(mode)).toMatchObject({ ownsResult: true });
          expect(settle(mode)).toMatchObject({ ownsResult: true });
          expect(await terminals()).toHaveLength(1);
        } else {
          expect(() => settle(mode)).toThrow();
          expect(existsSync(markerPath)).toBe(true);
          expect(await terminals()).toHaveLength(0);
        }
      },
    );
    it.each(["absent", "different", "invalid", "null"])(
      "does not ignore contradictory present ID on no-journal repeat: %s",
      async (value) => {
        observe();
        settle(mode);
        const resolution = file(`.stop-resolution-${attempt}.json`);
        const prior = JSON.parse(readFileSync(resolution, "utf8"));
        delete prior.recovery.observationIdentity;
        writeFileSync(resolution, JSON.stringify(prior));
        changeFact(value);
        const bytes = readFileSync(art.statusFile);
        if (native && value === "absent")
          expect(settle(mode)).toMatchObject({ ownsResult: true });
        else {
          expect(() => settle(mode)).toThrow(/identity|conflict|independent/);
          expect(existsSync(file(".pending-launch-stop"))).toBe(true);
        }
        expect(readFileSync(art.statusFile)).toEqual(bytes);
        expect(await terminals()).toHaveLength(1);
      },
    );
  },
);
async function appendedButUnprovedIsNotBudgetExhaustion() {
  readbackFault.file = art.statusFile;
  readbackFault.enabled = true;
  try {
    expect(() => settle("parent")).toThrow(/append occurred but proof failed/);
    expect(existsSync(file(".pending-launch-stop"))).toBe(true);
    expect(existsSync(file(`.stop-resolution-${attempt}.json`))).toBe(false);
    expect(await terminals()).toHaveLength(1); // I/O failure after append is not budget exhaustion.
    const bytes = readFileSync(art.statusFile);
    expect(settle("parent")).toMatchObject({ ownsResult: true });
    expect(settle("parent")).toMatchObject({ ownsResult: true });
    expect(await terminals()).toHaveLength(1);
    expect(readFileSync(art.statusFile)).toEqual(bytes);
  } finally {
    readbackFault.file = "";
    readbackFault.enabled = false;
    readbackFault.armed = false;
    readbackFault.fds.clear();
  }
}
it(
  "distinguishes appended but I/O-unproved terminal from budget exhaustion and never duplicates it",
  appendedButUnprovedIsNotBudgetExhaustion,
);
