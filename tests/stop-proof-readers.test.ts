import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  artifactPath,
  MAX_EVENT_RECORD_BYTES,
  readEvents,
} from "../src/artifact";
import { readArtifactDocument } from "../src/artifact-read";
import {
  CLI_SOURCE,
  runPendingStopOperation,
} from "../src/subagent-artifact-cli";
const nativeIdentity = true;
const io = vi.hoisted(() => ({
  path: "",
  whole: 0,
  bytes: 0,
  largest: 0,
  descriptors: new Set<number>(),
}));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      const fd = Reflect.apply(actual.openSync, actual, args);
      if (String(args[0]) === io.path) io.descriptors.add(fd);
      return fd;
    },
    closeSync: (fd: number) => {
      io.descriptors.delete(fd);
      return actual.closeSync(fd);
    },
    readSync: (...args: Parameters<typeof actual.readSync>) => {
      const count = Reflect.apply(actual.readSync, actual, args);
      if (io.descriptors.has(args[0])) {
        io.bytes += count;
        io.largest = Math.max(io.largest, count);
      }
      return count;
    },
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      if (String(args[0]) === io.path) io.whole++;
      return Reflect.apply(actual.readFileSync, actual, args);
    },
  };
});
let root: string;
let art: ReturnType<typeof artifactPath>;
let attempt: string;
const path = (name: string) => join(art.dir, name);
function cli(...args: string[]) {
  const r = spawnSync(process.execPath, [path("cli.mjs"), ...args], {
    env: { ARTIFACT_DIR: art.dir },
    encoding: "utf8",
    timeout: 5000,
  });
  if (r.status !== 0) throw new Error(r.stderr || String(r.error));
  return r.stdout ? JSON.parse(r.stdout) : undefined;
}
function settle(mode: string) {
  return mode === "helper"
    ? cli("stop-settle", attempt, "confirmed")
    : runPendingStopOperation(art.dir, "stop-settle", attempt, "confirmed");
}
function observe(output?: string) {
  if (output !== undefined) fs.writeFileSync(path("output.md"), output);
  cli("process-exit", "23");
  return JSON.parse(
    fs.readFileSync(path(`.process-exit-${attempt}.json`), "utf8"),
  );
}
function loseJournal(legacy: boolean) {
  const marker = JSON.parse(
    fs.readFileSync(path(".pending-launch-stop"), "utf8"),
  );
  delete marker.observationIdentity;
  fs.writeFileSync(path(".pending-launch-stop"), JSON.stringify(marker));
  if (legacy) {
    const events = fs
      .readFileSync(art.statusFile, "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => {
        const event = JSON.parse(line);
        delete event.completionEventId;
        return JSON.stringify(event);
      });
    fs.writeFileSync(art.statusFile, events.join("\n") + "\n");
  }
}
function assertPending() {
  expect(
    JSON.parse(fs.readFileSync(path(".pending-launch-stop"), "utf8")).attemptId,
  ).toBe(attempt);
  expect(readEvents(art).filter((e) => e.type === "completion")).toHaveLength(
    0,
  );
}
async function assertPublicIdentity(eventId: string) {
  const document = await readArtifactDocument(art, { turnId: "original-turn" });
  expect(document.events.filter((e) => e.type === "completion")).toEqual([
    expect.objectContaining({ eventId, turnId: "original-turn" }),
  ]);
}
beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), "stop-proof-readers-"));
  art = artifactPath(root, "0123456789abcdef");
  fs.mkdirSync(art.dir, { recursive: true });
  fs.writeFileSync(path("cli.mjs"), CLI_SOURCE);
  fs.writeFileSync(
    path("active-turn.json"),
    JSON.stringify({ turnId: "original-turn", started: true }),
  );
  attempt = randomUUID();
  cli("stop-begin", attempt);
  io.path = "";
  io.whole = 0;
  io.bytes = 0;
  io.largest = 0;
  io.descriptors.clear();
});
afterEach(() => {
  io.path = "";
  fs.rmSync(root, { recursive: true, force: true });
});
describe.each(["helper", "parent"])("production proof readers: %s", (mode) => {
  it.each([undefined, "captured original"])(
    "does not claim unprovable intact legacy identity (%s)",
    async (output) => {
      const saved = observe(output);
      loseJournal(true);
      const receipt = { ...saved, version: 1 };
      delete receipt.captureState;
      fs.writeFileSync(
        path(`.process-exit-${attempt}.json`),
        JSON.stringify(receipt),
      );
      if (nativeIdentity) {
        expect(settle(mode)).toMatchObject({ ownsResult: true });
        await assertPublicIdentity(attempt);
      } else {
        expect(() => settle(mode)).toThrow(
          /independent|prov.*identity|identity.*prov/,
        );
        assertPending();
      }
    },
  );
  it.each([undefined, "captured original"])(
    "rejects identity-only corruption in legacy receipt (%s)",
    (output) => {
      const saved = observe(output);
      loseJournal(true);
      fs.writeFileSync(
        path(`.process-exit-${attempt}.json`),
        JSON.stringify({ ...saved, version: 1, eventId: randomUUID() }),
      );
      for (let i = 0; i < 2; i++) {
        expect(() => settle(mode)).toThrow();
        assertPending();
      }
    },
  );
  it("rejects no-output v2 identity-only corruption after journal loss", () => {
    const saved = observe();
    loseJournal(false);
    fs.writeFileSync(
      path(`.process-exit-${attempt}.json`),
      JSON.stringify({ ...saved, eventId: randomUUID() }),
    );
    expect(() => settle(mode)).toThrow();
    assertPending();
  });
  it("uses an independently bound new exit fact after journal loss", async () => {
    const saved = observe();
    loseJournal(false);
    expect(settle(mode)).toMatchObject({ ownsResult: true });
    await assertPublicIdentity(saved.eventId);
  });
  it("keeps readable exact terminal with an unrelated partial tail on first and repeat settlement", async () => {
    const saved = observe();
    expect(settle(mode)).toMatchObject({ ownsResult: true });
    fs.rmSync(path(`.stop-resolution-${attempt}.json`));
    fs.writeFileSync(
      path(".pending-launch-stop"),
      JSON.stringify({
        version: 1,
        attemptId: attempt,
        outcome: "confirmed",
        observationStarted: true,
        observationIdentity: saved,
      }),
    );
    fs.appendFileSync(art.statusFile, '{"unrelated":');
    const bytes = fs.readFileSync(art.statusFile);
    expect(settle(mode)).toMatchObject({ ownsResult: true });
    expect(settle(mode)).toMatchObject({ ownsResult: true });
    expect(fs.readFileSync(art.statusFile)).toEqual(bytes);
    await assertPublicIdentity(saved.eventId);
  });
  it("counts physical record bytes before decoding invalid UTF-8", async () => {
    const saved = observe();
    settle(mode);
    const bytes = fs.readFileSync(art.statusFile);
    const start = bytes.lastIndexOf(0x0a, bytes.length - 2) + 1;
    const terminal = JSON.parse(
      bytes.subarray(start, bytes.length - 1).toString(),
    );
    const prefix = Buffer.from(
      JSON.stringify({ ...terminal, message: "" }).slice(0, -2),
    );
    const record = Buffer.concat([
      prefix,
      Buffer.alloc(MAX_EVENT_RECORD_BYTES - prefix.length - 2, 0xff),
      Buffer.from('"}\n'),
    ]);
    expect(record.length).toBe(MAX_EVENT_RECORD_BYTES + 1);
    fs.writeFileSync(
      art.statusFile,
      Buffer.concat([bytes.subarray(0, start), record]),
    );
    await assertPublicIdentity(saved.eventId);
    expect(settle(mode)).toMatchObject({ ownsResult: true });
    expect(fs.existsSync(path(".pending-launch-stop"))).toBe(false);
  });
  it("keeps publication fenced when a byte budget cannot prove absence", () => {
    fs.writeFileSync(
      art.statusFile,
      Buffer.alloc(9 * MAX_EVENT_RECORD_BYTES, 0x78),
    );
    expect(() => settle(mode)).toThrow(/budget.*exhaust|exhaust.*budget/);
    expect(fs.existsSync(path(".pending-launch-stop"))).toBe(true);
    expect(fs.existsSync(path(`.stop-resolution-${attempt}.json`))).toBe(false);
  });
  it("charges malformed physical records to the proof work budget", () => {
    fs.writeFileSync(art.statusFile, "bad\n".repeat(4097));
    expect(() => settle(mode)).toThrow(/budget.*exhaust|exhaust.*budget/);
    expect(fs.existsSync(path(".pending-launch-stop"))).toBe(true);
    expect(fs.existsSync(path(`.stop-resolution-${attempt}.json`))).toBe(false);
  });
});
it("streams bounded proof reads and stops at exact terminal before a giant unrelated tail", () => {
  observe();
  settle("parent");
  fs.appendFileSync(
    art.statusFile,
    Buffer.alloc(16 * MAX_EVENT_RECORD_BYTES, 0x78),
  );
  io.path = art.statusFile;
  expect(settle("parent")).toMatchObject({ ownsResult: true });
  expect(io.whole).toBe(0);
  expect(io.bytes).toBeLessThanOrEqual(128 * 1024);
  expect(io.largest).toBeLessThanOrEqual(64 * 1024);
});
async function repeatBudgetRetainsFence(mode: string) {
  const saved = observe();
  settle(mode);
  const bytes = fs.readFileSync(art.statusFile);
  fs.writeFileSync(
    art.statusFile,
    Buffer.concat([Buffer.from("bad\n".repeat(4097)), bytes]),
  );
  const damaged = fs.readFileSync(art.statusFile);
  expect(() => settle(mode)).toThrow(/budget.*exhaust|exhaust.*budget/);
  expect(
    JSON.parse(fs.readFileSync(path(".pending-launch-stop"), "utf8")).attemptId,
  ).toBe(attempt);
  expect(fs.readFileSync(art.statusFile)).toEqual(damaged);
  fs.writeFileSync(art.statusFile, bytes); // Explicit repair, not another backend dispatch.
  expect(settle(mode)).toMatchObject({ ownsResult: true });
  await assertPublicIdentity(saved.eventId);
}
function resolutionCannotInventOriginalIdentity(mode: string) {
  const saved = observe();
  settle(mode);
  const wrong = randomUUID();
  const receiptPath = path(`.stop-resolution-${attempt}.json`);
  const prior = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
  delete prior.recovery.observationIdentity;
  prior.terminal.eventId = wrong;
  fs.writeFileSync(receiptPath, JSON.stringify(prior));
  const raw = fs
    .readFileSync(art.statusFile, "utf8")
    .split("\n")
    .map((line) => {
      if (!line) return line;
      const event = JSON.parse(line);
      if (event.type === "completion") event.eventId = wrong;
      return JSON.stringify(event);
    })
    .join("\n");
  fs.writeFileSync(art.statusFile, raw);
  const bytes = fs.readFileSync(art.statusFile);
  expect(wrong).not.toBe(saved.eventId);
  expect(() => settle(mode)).toThrow(/identity|attempt|original/);
  expect(
    JSON.parse(fs.readFileSync(path(".pending-launch-stop"), "utf8")).attemptId,
  ).toBe(attempt);
  expect(fs.readFileSync(art.statusFile)).toEqual(bytes);
}
it.each(["helper", "parent"])(
  "restores the exact fence on repeat proof budget exhaustion: %s",
  repeatBudgetRetainsFence,
);
it.each(["helper", "parent"])(
  "does not use a prior resolution as invented exit identity: %s",
  resolutionCannotInventOriginalIdentity,
);
async function ledgerSymlinkPolicyMatchesProduction(mode: string) {
  const saved = observe();
  fs.renameSync(art.statusFile, path("same-artifact-ledger"));
  fs.symlinkSync("same-artifact-ledger", art.statusFile);
  if (nativeIdentity) {
    expect(() => settle(mode)).toThrow(/could not be read safely|ELOOP/);
    expect(
      JSON.parse(fs.readFileSync(path(".pending-launch-stop"), "utf8"))
        .attemptId,
    ).toBe(attempt);
    await expect(
      readArtifactDocument(art, { turnId: "original-turn" }),
    ).rejects.toThrow(/could not be read safely/);
  } else {
    expect(settle(mode)).toMatchObject({ ownsResult: true });
    await assertPublicIdentity(saved.eventId);
  }
}
async function oldResolutionDoesNotSupplyMissingLegacyProof(mode: string) {
  const saved = observe();
  settle(mode);
  const resolutionPath = path(`.stop-resolution-${attempt}.json`);
  const prior = JSON.parse(fs.readFileSync(resolutionPath, "utf8"));
  delete prior.recovery.observationIdentity;
  fs.writeFileSync(resolutionPath, JSON.stringify(prior));
  const events = fs
    .readFileSync(art.statusFile, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => {
      const event = JSON.parse(line);
      delete event.completionEventId;
      return JSON.stringify(event);
    });
  fs.writeFileSync(art.statusFile, events.join("\n") + "\n");
  if (nativeIdentity) {
    expect(settle(mode)).toMatchObject({ ownsResult: true });
    await assertPublicIdentity(attempt);
  } else {
    expect(() => settle(mode)).toThrow(/independently prove/);
    expect(
      JSON.parse(fs.readFileSync(path(".pending-launch-stop"), "utf8"))
        .attemptId,
    ).toBe(attempt);
    await assertPublicIdentity(saved.eventId); // Readable bytes alone are not original-ID proof.
  }
}
it.each(["helper", "parent"])(
  "matches branch production descriptor policy, not another branch policy: %s",
  ledgerSymlinkPolicyMatchesProduction,
);
it.each(["helper", "parent"])(
  "rejects unprovable old resolution without inventing completion identity: %s",
  oldResolutionDoesNotSupplyMissingLegacyProof,
);
function conflictingFactCannotStandInForOriginalExit(mode: string) {
  const saved = observe();
  fs.writeFileSync(
    art.statusFile,
    JSON.stringify({
      version: 2,
      eventId: saved.factId,
      turnId: "unrelated-peer",
      ts: saved.ts,
      type: "completion",
      outcome: "done",
      source: "explicit",
    }) + "\n",
  );
  const bytes = fs.readFileSync(art.statusFile);
  expect(() => settle(mode)).toThrow(/identity|fact|conflict/);
  expect(
    JSON.parse(fs.readFileSync(path(".pending-launch-stop"), "utf8")).attemptId,
  ).toBe(attempt);
  expect(fs.readFileSync(art.statusFile)).toEqual(bytes);
  expect(
    readEvents(art).filter(
      (event) =>
        event.type === "completion" && event.turnId === "original-turn",
    ),
  ).toHaveLength(0);
}
it.each(["helper", "parent"])(
  "never accepts a conflicting event as the original durable exit fact: %s",
  conflictingFactCannotStandInForOriginalExit,
);
async function authoritativeCompletionIsNotNewClaimOwnership(mode: string) {
  const saved = observe();
  cli("cancelled");
  const authoritative = readEvents(art).find(
    (event) => event.type === "completion",
  );
  expect(authoritative?.eventId).not.toBe(saved.eventId);
  expect(settle(mode)).toMatchObject({ ownsResult: false });
  expect(settle(mode)).toMatchObject({ ownsResult: false });
  await assertPublicIdentity(authoritative!.eventId!);
}
it.each(["helper", "parent"])(
  "preserves an authoritative terminal without falsely owning its different ID: %s",
  authoritativeCompletionIsNotNewClaimOwnership,
);
function physicalBudgetBoundsIoWithoutDecodingOversize() {
  fs.writeFileSync(
    art.statusFile,
    Buffer.alloc(9 * MAX_EVENT_RECORD_BYTES, 0x78),
  );
  io.path = art.statusFile;
  const decode = vi.spyOn(Buffer.prototype, "toString");
  try {
    expect(() => settle("parent")).toThrow(/budget.*exhaust|exhaust.*budget/);
    expect(io.whole).toBe(0);
    expect(io.bytes).toBeLessThanOrEqual(8 * MAX_EVENT_RECORD_BYTES);
    expect(io.largest).toBeLessThanOrEqual(64 * 1024);
    expect(io.bytes).toBeGreaterThan(0);
    expect(
      decode.mock.contexts.every(
        (buffer) => buffer.byteLength <= MAX_EVENT_RECORD_BYTES,
      ),
    ).toBe(true);
  } finally {
    decode.mockRestore();
  }
  expect(
    JSON.parse(fs.readFileSync(path(".pending-launch-stop"), "utf8")).attemptId,
  ).toBe(attempt);
  expect(fs.existsSync(path(`.stop-resolution-${attempt}.json`))).toBe(false);
}
async function oversizedPhysicalRecordIsNeverDecoded() {
  observe();
  settle("parent");
  const bytes = fs.readFileSync(art.statusFile);
  const start = bytes.lastIndexOf(0x0a, bytes.length - 2) + 1;
  const terminal = JSON.parse(
    bytes.subarray(start, bytes.length - 1).toString(),
  );
  const prefix = Buffer.from(
    JSON.stringify({ ...terminal, message: "" }).slice(0, -2),
  );
  const record = Buffer.concat([
    prefix,
    Buffer.alloc(MAX_EVENT_RECORD_BYTES - prefix.length - 1, 0xff),
    Buffer.from('"}\n'),
  ]);
  expect(record.length).toBe(MAX_EVENT_RECORD_BYTES + 2);
  fs.writeFileSync(
    art.statusFile,
    Buffer.concat([bytes.subarray(0, start), record]),
  );
  const decode = vi.spyOn(Buffer.prototype, "toString");
  try {
    expect(() => settle("parent")).toThrow(/not readable/);
    expect(
      decode.mock.contexts.every(
        (buffer) => buffer.byteLength <= MAX_EVENT_RECORD_BYTES,
      ),
    ).toBe(true);
  } finally {
    decode.mockRestore();
  }
  const document = await readArtifactDocument(art, { turnId: "original-turn" });
  expect(
    document.events.filter((event) => event.type === "completion"),
  ).toHaveLength(0);
  expect(fs.existsSync(path(".pending-launch-stop"))).toBe(true);
}
it(
  "bounds physical proof I/O and skips oversized bytes before decoding",
  physicalBudgetBoundsIoWithoutDecodingOversize,
);
it(
  "aligns oversized physical-record rejection with the actual document reader",
  oversizedPhysicalRecordIsNeverDecoded,
);
async function reservedCompletionIdCannotCollideWithAnotherRecord(
  mode: string,
  kind: string,
) {
  const saved = observe();
  const collision = {
    version: 2,
    eventId: saved.eventId,
    turnId: "different-turn",
    ts: saved.ts,
    type: kind,
    ...(kind === "completion"
      ? { outcome: "done", source: "explicit" }
      : kind === "tool_activity"
        ? { phase: "start", tool: "read" }
        : {}),
  };
  fs.appendFileSync(art.statusFile, JSON.stringify(collision) + "\n");
  const bytes = fs.readFileSync(art.statusFile);
  expect(() => settle(mode)).toThrow(/identity|already|conflict/);
  expect(fs.readFileSync(art.statusFile)).toEqual(bytes);
  expect(
    JSON.parse(fs.readFileSync(path(".pending-launch-stop"), "utf8")).attemptId,
  ).toBe(attempt);
  const document = await readArtifactDocument(art, { turnId: "original-turn" });
  expect(
    document.events.filter(
      (event) =>
        event.type === "completion" && event.turnId === "original-turn",
    ),
  ).toHaveLength(0);
}
it.each([
  ["helper", "completion"],
  ["helper", "turn_started"],
  ["helper", "tool_activity"],
  ["parent", "completion"],
  ["parent", "turn_started"],
  ["parent", "tool_activity"],
])(
  "never duplicates a reserved completion ID across another readable record: %s/%s",
  reservedCompletionIdCannotCollideWithAnotherRecord,
);
