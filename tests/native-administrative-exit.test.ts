import { afterEach, expect, it } from "vitest";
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
import {
  appendCompletionEvent,
  artifactPath,
  PENDING_CANCELLATION_WRITE_FILE,
} from "../src/artifact";
import { readArtifactDocument } from "../src/artifact-read";
import {
  CLI_SOURCE,
  runPendingStopOperation,
} from "../src/subagent-artifact-cli";

let root: string;
afterEach(() => rmSync(root, { recursive: true, force: true }));

const secondStart =
  JSON.stringify({
    version: 2,
    type: "turn_started",
    eventId: "second-start",
    turnId: "second",
    status: "running",
    ts: 1,
  }) + "\n";

function interruptedStop(prior: boolean) {
  root = mkdtempSync(join(tmpdir(), "native-late-exit-"));
  const art = artifactPath(root, "0123456789abcdef");
  mkdirSync(art.dir, { recursive: true });
  const file = (name: string) => join(art.dir, name);
  const active = (turnId: string) =>
    writeFileSync(
      file("active-turn.json"),
      JSON.stringify({ turnId, started: true }),
    );
  const attempt = randomUUID();
  const claim = file(PENDING_CANCELLATION_WRITE_FILE);
  const marker = file(".pending-launch-stop");
  const settle = () =>
    runPendingStopOperation(art.dir, "stop-settle", attempt, "confirmed");
  active("initial");
  writeFileSync(art.outputFile, "initial");
  writeFileSync(file("cli.mjs"), CLI_SOURCE);
  if (prior)
    appendCompletionEvent(art, {
      turnId: "initial",
      eventId: "existing",
      outcome: "done",
      source: "explicit",
    });
  writeFileSync(claim, attempt);
  runPendingStopOperation(art.dir, "stop-begin", attempt, undefined, {
    origin: "supervisor",
  });
  const exit = () =>
    spawnSync(process.execPath, [file("cli.mjs"), "process-exit", "23"], {
      env: { ARTIFACT_DIR: art.dir },
      encoding: "utf8",
      timeout: 5000,
    });
  return { art, active, attempt, claim, marker, settle, file, exit };
}

it.each(["then-exit", "no-exit", "same-turn-exit", "no-prior-task"])(
  "keeps interrupted administrative publication separate: prior-close-%s",
  async (order) => {
    const prior = order !== "no-prior-task";
    const { art, active, attempt, claim, marker, settle, file, exit } =
      interruptedStop(prior);
    const line = secondStart;
    appendFileSync(art.statusFile, line.slice(0, 25));
    const partial = readFileSync(art.statusFile);
    expect(settle).toThrow(/incomplete final record/);
    expect(readFileSync(art.statusFile)).toEqual(partial);
    const held = readFileSync(marker, "utf8");
    expect(JSON.parse(held)).toMatchObject({
      attemptId: attempt,
      outcome: "confirmed",
      ...(prior
        ? { priorTask: { turnId: "initial", eventId: "existing" } }
        : {}),
    });
    expect(readFileSync(claim, "utf8")).toBe(attempt);
    appendFileSync(art.statusFile, line.slice(25));
    if (order !== "same-turn-exit") active("second");
    writeFileSync(art.outputFile, "new staging");
    if (order !== "no-exit") {
      const result = exit();
      expect(result.status, result.stderr).toBe(0);
    }
    const { events } = await readArtifactDocument(art, {});
    if (order !== "no-exit")
      expect(events.filter((e) => e.type === "process_exited")).toEqual([
        expect.objectContaining({
          turnId: order === "same-turn-exit" ? "initial" : "second",
          exitCode: 23,
        }),
      ]);
    if (prior) {
      expect(events.filter((e) => e.eventId === attempt)).toEqual([]);
      expect(readFileSync(marker, "utf8")).toBe(held);
      expect(existsSync(file(`outputs/${attempt}.md`))).toBe(false);
    }
    expect(readFileSync(claim, "utf8")).toBe(attempt);
    writeFileSync(art.outputFile, "must not recapture");
    expect(settle()).toMatchObject({ ownsResult: true });
    const published = readFileSync(art.statusFile);
    expect(settle()).toMatchObject({ ownsResult: true });
    expect(readFileSync(art.statusFile)).toEqual(published);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(claim, "utf8")).toBe(attempt);
    const doc = await readArtifactDocument(art, { turnId: "initial" });
    const owned = prior ? `process-cancel-${attempt}` : "second";
    expect(doc.events.filter((e) => e.eventId === attempt)).toEqual([
      expect.objectContaining({
        turnId: owned,
        outcome: "cancelled",
        source: "parent",
        stopAttemptId: attempt,
      }),
    ]);
    if (prior) {
      expect(doc.result.output).toEqual({
        kind: "available",
        content: "initial",
      });
      expect(existsSync(file(`outputs/${attempt}.md`))).toBe(false);
    }
    if (order === "then-exit") {
      expect(
        doc.events.filter(
          (e) => e.type === "completion" && e.turnId === "second",
        ),
      ).toEqual([
        expect.objectContaining({
          source: "process_exit",
          outcome: "error",
          eventId: expect.not.stringMatching(attempt),
        }),
      ]);
      expect(
        (await readArtifactDocument(art, { turnId: "second" })).result.output,
      ).toEqual({ kind: "available", content: "new staging" });
    }
  },
);

it.each([true, false])(
  "keeps resolved evidence after guard restoration (prior task: %s)",
  async (prior) => {
    const { art, active, attempt, claim, marker, settle, file, exit } =
      interruptedStop(prior);
    const prefix = prior ? readFileSync(art.statusFile, "utf8") : "";
    expect(settle()).toMatchObject({ ownsResult: true });
    const complete = readFileSync(art.statusFile, "utf8");
    const target = prior ? `process-cancel-${attempt}` : "initial";
    const receipt = file(`.stop-resolution-${attempt}.json`);
    const saved = readFileSync(receipt);
    writeFileSync(art.statusFile, "\n".repeat(4097));
    for (let i = 0; i < 2; i++) expect(settle).toThrow(/budget/);
    const restored = readFileSync(marker, "utf8");
    writeFileSync(art.statusFile, prefix);
    writeFileSync(art.outputFile, "new staging");
    active("second");
    // Mutable active metadata cannot by itself prove a different task.
    expect(exit().status).not.toBe(0);
    expect(readFileSync(art.statusFile, "utf8")).toBe(prefix);
    expect(readFileSync(marker, "utf8")).toBe(restored);
    appendFileSync(art.statusFile, secondStart);
    for (let i = 0; i < 2; i++) {
      const result = exit();
      expect(result.status, result.stderr).toBe(0);
      writeFileSync(art.outputFile, "later staging");
    }
    const second = await readArtifactDocument(art, { turnId: "second" });
    expect(second.events.filter((e) => e.eventId === attempt)).toEqual([]);
    expect(
      second.events.filter(
        (e) => e.type === "completion" && e.turnId === "second",
      ),
    ).toEqual([
      expect.objectContaining({ source: "process_exit", outcome: "error" }),
    ]);
    expect(second.result.output).toEqual({
      kind: "available",
      content: "new staging",
    });
    expect(JSON.parse(restored)).toMatchObject({
      attemptId: attempt,
      outcome: "confirmed",
      nativeClaim: true,
      ...(prior
        ? { priorTask: { turnId: "initial", eventId: "existing" } }
        : {}),
    });
    const withoutProof = readFileSync(art.statusFile, "utf8");
    for (const row of withoutProof.trim().split("\n")) {
      const event = JSON.parse(row);
      if (event.turnId !== "second") continue;
      expect(event).not.toHaveProperty("stopAttemptId");
      expect(event).not.toHaveProperty("stopOutcome");
      expect(event.eventId).not.toBe(attempt);
    }
    active(target);
    for (let i = 0; i < 2; i++) {
      expect(exit().status).not.toBe(0);
      expect(settle).toThrow();
      expect(readFileSync(art.statusFile, "utf8")).toBe(withoutProof);
      expect(readFileSync(marker, "utf8")).toBe(restored);
      expect(readFileSync(claim, "utf8")).toBe(attempt);
    }
    writeFileSync(art.statusFile, complete + withoutProof.slice(prefix.length));
    const diagnostic = exit();
    expect(diagnostic.status, diagnostic.stderr).toBe(0);
    const repaired = readFileSync(art.statusFile);
    for (let i = 0; i < 2; i++)
      expect(settle()).toMatchObject({ ownsResult: true });
    expect(readFileSync(art.statusFile)).toEqual(repaired);
    expect(readFileSync(receipt)).toEqual(saved);
    expect(readFileSync(claim, "utf8")).toBe(attempt);
    expect(existsSync(marker)).toBe(false);
    const initial = await readArtifactDocument(art, { turnId: "initial" });
    expect(initial.result.output).toEqual({
      kind: "available",
      content: "initial",
    });
    expect(initial.events.filter((e) => e.eventId === attempt)).toEqual([
      expect.objectContaining({
        turnId: target,
        outcome: "cancelled",
        source: "parent",
      }),
    ]);
    if (prior) expect(existsSync(file(`outputs/${attempt}.md`))).toBe(false);
  },
);

it.each(["missing", "legacy", "context", "turn"])(
  "does not reopen a resolved publication with a %s receipt conflict",
  async (damage) => {
    const { art, file, settle, attempt, marker, claim, active, exit } =
      interruptedStop(false);
    expect(settle()).toMatchObject({ ownsResult: true });
    const good = readFileSync(art.statusFile);
    const receipt = file(`.stop-resolution-${attempt}.json`);
    const bytes = readFileSync(receipt);
    rmSync(claim);
    writeFileSync(art.statusFile, "");
    expect(settle).toThrow();
    const restored = readFileSync(marker);
    const prior = JSON.parse(bytes.toString());
    if (damage === "missing") rmSync(receipt);
    else {
      if (damage === "legacy") {
        delete prior.terminal;
        delete prior.recovery;
      } else if (damage === "context") prior.recovery.attemptId = randomUUID();
      else prior.terminal.turnId = "another";
      writeFileSync(receipt, JSON.stringify(prior));
    }
    active("second");
    writeFileSync(art.statusFile, secondStart);
    expect(exit().status).not.toBe(0);
    expect(settle).toThrow();
    expect(readFileSync(art.statusFile, "utf8")).toBe(secondStart);
    expect(readFileSync(marker)).toEqual(restored);
    expect(existsSync(claim)).toBe(false);
    writeFileSync(receipt, bytes);
    writeFileSync(art.statusFile, good);
    expect(settle()).toMatchObject({ ownsResult: true });
    expect(readFileSync(art.statusFile)).toEqual(good);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(claim)).toBe(false);
  },
);

it.each(["missing binding", "null binding", "wrong context", "wrong verdict"])(
  "requires exact resolved native evidence through both readers: %s",
  (damage) => {
    const { art, file, settle, attempt, marker, claim, exit } =
      interruptedStop(false);
    expect(settle()).toMatchObject({ ownsResult: true });
    const receipt = file(`.stop-resolution-${attempt}.json`);
    const saved = readFileSync(receipt, "utf8");
    const good = readFileSync(art.statusFile, "utf8");
    const terminal = JSON.parse(good);
    expect(terminal).toMatchObject({
      stopAttemptId: attempt,
      stopOutcome: "confirmed",
    });
    writeFileSync(art.statusFile, "\n".repeat(4097));
    expect(settle).toThrow(/budget/);
    if (damage === "missing binding") {
      delete terminal.stopAttemptId;
      delete terminal.stopOutcome;
    } else if (damage === "null binding") terminal.stopAttemptId = null;
    else {
      const prior = JSON.parse(saved);
      if (damage === "wrong context") prior.recovery.attemptId = randomUUID();
      else prior.recovery.outcome = "rejected";
      writeFileSync(receipt, JSON.stringify(prior));
    }
    const damaged = JSON.stringify(terminal) + "\n";
    writeFileSync(art.statusFile, damaged);
    expect(exit().status).not.toBe(0);
    expect(settle).toThrow();
    expect(existsSync(marker)).toBe(true);
    expect(readFileSync(claim, "utf8")).toBe(attempt);
    expect(readFileSync(art.statusFile, "utf8")).toBe(damaged);
    writeFileSync(receipt, saved);
    writeFileSync(art.statusFile, good);
    for (let i = 0; i < 2; i++)
      expect(settle()).toMatchObject({ ownsResult: true });
    expect(readFileSync(art.statusFile, "utf8")).toBe(good);
    expect(existsSync(marker)).toBe(false);
  },
);

it("accepts an originally unbound canonical parent record without adding stop fields", () => {
  const { art, settle, attempt, marker } = interruptedStop(false);
  appendCompletionEvent(art, {
    eventId: attempt,
    turnId: "initial",
    outcome: "cancelled",
    source: "parent",
  });
  const good = readFileSync(art.statusFile);
  expect(settle()).toMatchObject({ ownsResult: true });
  writeFileSync(art.statusFile, "");
  expect(settle).toThrow();
  writeFileSync(art.statusFile, good);
  expect(settle()).toMatchObject({ ownsResult: true });
  expect(readFileSync(art.statusFile)).toEqual(good);
  expect(existsSync(marker)).toBe(false);
});

it("keeps the original binding while a proven later turn exits on the intact ledger", () => {
  const { art, settle, attempt, claim, marker, active, exit } =
    interruptedStop(false);
  expect(settle()).toMatchObject({ ownsResult: true });
  const good = readFileSync(art.statusFile, "utf8");
  writeFileSync(art.statusFile, "\n".repeat(4097));
  expect(settle).toThrow(/budget/);
  writeFileSync(art.statusFile, good + secondStart);
  active("second");
  writeFileSync(art.outputFile, "second output");
  const result = exit();
  expect(result.status, result.stderr).toBe(0);
  const published = readFileSync(art.statusFile, "utf8");
  expect(published.startsWith(good + secondStart)).toBe(true);
  const rows = published
    .trim()
    .split("\n")
    .map((row) => JSON.parse(row));
  expect(rows.filter((row) => row.stopAttemptId === attempt)).toHaveLength(1);
  expect(
    rows.filter((row) => row.type === "completion" && row.turnId === "second"),
  ).toEqual([
    expect.objectContaining({ source: "process_exit", outcome: "error" }),
  ]);
  for (const row of rows.filter((row) => row.turnId === "second"))
    expect(row).not.toHaveProperty("stopAttemptId");
  for (let i = 0; i < 2; i++)
    expect(settle()).toMatchObject({ ownsResult: true });
  expect(readFileSync(art.statusFile, "utf8")).toBe(published);
  expect(readFileSync(claim, "utf8")).toBe(attempt);
  expect(existsSync(marker)).toBe(false);
});

it.each(["receipt", "guard"])(
  "uses the stronger surviving %s binding when the other reference is legacy",
  (retained) => {
    const { art, file, settle, attempt, marker, claim, active, exit } =
      interruptedStop(false);
    expect(settle()).toMatchObject({ ownsResult: true });
    const receipt = file(`.stop-resolution-${attempt}.json`);
    const good = readFileSync(art.statusFile, "utf8");
    writeFileSync(art.statusFile, "\n".repeat(4097));
    expect(settle).toThrow(/budget/);
    const damaged = retained === "receipt" ? marker : receipt;
    const copy = JSON.parse(readFileSync(damaged, "utf8"));
    delete (retained === "receipt" ? copy.resolvedTerminal : copy.terminal)
      .stopBound;
    writeFileSync(damaged, JSON.stringify(copy));
    const held = readFileSync(marker);
    const prior = readFileSync(receipt);
    const raw = JSON.parse(good);
    delete raw.stopAttemptId;
    delete raw.stopOutcome;
    for (const turn of ["initial", "second"]) {
      active(turn);
      const rows =
        JSON.stringify(raw) + "\n" + (turn === "second" ? secondStart : "");
      writeFileSync(art.statusFile, rows);
      expect(exit().status).not.toBe(0);
      expect(settle).toThrow();
      expect(readFileSync(marker)).toEqual(held);
      expect(readFileSync(receipt)).toEqual(prior);
      expect(readFileSync(claim, "utf8")).toBe(attempt);
      expect(readFileSync(art.statusFile, "utf8")).toBe(rows);
    }
    writeFileSync(art.statusFile, good);
    for (let i = 0; i < 2; i++)
      expect(settle()).toMatchObject({ ownsResult: true });
    expect(readFileSync(art.statusFile, "utf8")).toBe(good);
    expect(existsSync(marker)).toBe(false);
    expect(JSON.parse(readFileSync(receipt, "utf8")).terminal.stopBound).toBe(
      true,
    );
    writeFileSync(art.statusFile, JSON.stringify(raw) + "\n");
    expect(settle).toThrow();
    expect(existsSync(marker)).toBe(true);
    writeFileSync(art.statusFile, good);
    expect(settle()).toMatchObject({ ownsResult: true });
  },
);

it("does not invent a binding when both old references lack provenance", () => {
  const { art, file, settle, attempt, marker } = interruptedStop(false);
  appendCompletionEvent(art, {
    eventId: attempt,
    turnId: "initial",
    outcome: "cancelled",
    source: "parent",
  });
  expect(settle()).toMatchObject({ ownsResult: true });
  const receipt = file(`.stop-resolution-${attempt}.json`);
  const prior = JSON.parse(readFileSync(receipt, "utf8"));
  delete prior.terminal.stopBound;
  const saved = JSON.stringify(prior);
  writeFileSync(receipt, saved);
  const good = readFileSync(art.statusFile);
  writeFileSync(art.statusFile, "");
  expect(settle).toThrow();
  writeFileSync(art.statusFile, good);
  expect(settle()).toMatchObject({ ownsResult: true });
  expect(readFileSync(receipt, "utf8")).toBe(saved);
  expect(readFileSync(art.statusFile)).toEqual(good);
  expect(existsSync(marker)).toBe(false);
});

it.each([false, null, "true"])(
  "fences contradictory or malformed restored proof: %s",
  (binding) => {
    const { art, file, settle, attempt, marker, claim, exit } =
      interruptedStop(false);
    expect(settle()).toMatchObject({ ownsResult: true });
    const receipt = file(`.stop-resolution-${attempt}.json`);
    const good = readFileSync(art.statusFile);
    writeFileSync(art.statusFile, "");
    expect(settle).toThrow();
    const original = readFileSync(marker, "utf8");
    const saved = readFileSync(receipt, "utf8");
    const guard = JSON.parse(original);
    guard.resolvedTerminal.stopBound = binding;
    writeFileSync(marker, JSON.stringify(guard));
    writeFileSync(art.statusFile, good);
    expect(exit().status).not.toBe(0);
    expect(settle).toThrow();
    expect(readFileSync(marker, "utf8")).toBe(JSON.stringify(guard));
    expect(readFileSync(receipt, "utf8")).toBe(saved);
    expect(readFileSync(claim, "utf8")).toBe(attempt);
    expect(readFileSync(art.statusFile)).toEqual(good);
    writeFileSync(marker, original);
    expect(settle()).toMatchObject({ ownsResult: true });
  },
);
