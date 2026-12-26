import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { artifactPath } from "../src/artifact";
import { readArtifactDocument } from "../src/artifact-read";
import { runPendingStopOperation } from "../src/subagent-artifact-cli";

let root: string;
afterEach(() => rmSync(root, { recursive: true, force: true }));

// Captured producer formats. Only d9f25e71 recorded captureState. Neither
// recorded terminal/recovery in the resolution or a completion ID in the fact.
function legacy(
  producer: string,
  outcome: "confirmed" | "rejected",
  observed = true,
) {
  root = mkdtempSync(join(tmpdir(), "native-legacy-"));
  const art = artifactPath(root, "0123456789abcdef");
  mkdirSync(join(art.dir, "outputs"), { recursive: true });
  const attemptId = randomUUID();
  const marker = join(art.dir, ".pending-launch-stop");
  const receipt = join(art.dir, `.process-exit-${attemptId}.json`);
  const resolution = join(art.dir, `.stop-resolution-${attemptId}.json`);
  const capture =
    producer === "d9f25e71" && observed ? { captureState: "captured" } : {};
  const prior = {
    version: 1,
    attemptId,
    outcome,
    ownsResult: true,
    ...capture,
  };
  writeFileSync(resolution, JSON.stringify(prior));
  const output = {
    path: join(art.dir, "outputs", attemptId + ".md"),
    bytes: 8,
    sha256: "0682c5f2076f099c34cfdd15a9e063849ed437a49677e6fcc5b4198c76575be5",
  };
  writeFileSync(output.path, "original");
  const identity = { turnId: "turn1", ts: 42, exitCode: 23 };
  const diagnostics = { terminationReason: "active_turn" };
  const saved = {
    version: producer === "3bd46499" ? 1 : 2,
    attemptId,
    eventId: attemptId,
    factId: randomUUID(),
    ...identity,
    output,
    diagnostics,
    ...capture,
  };
  if (observed) writeFileSync(receipt, JSON.stringify(saved));
  const fact = {
    version: 2,
    eventId: saved.factId,
    ...identity,
    type: "process_exited",
    status: "error",
    ...diagnostics,
    completionDeferred: true,
    stopAttemptId: attemptId,
  };
  const status = outcome === "confirmed" ? "cancelled" : "error";
  const terminal = {
    version: 2,
    eventId: attemptId,
    turnId: identity.turnId,
    ts: 43,
    type: "completion",
    status,
    outcome: status,
    source: outcome === "confirmed" ? "parent" : "process_exit",
    output,
    ...(outcome === "confirmed"
      ? { cancellationOrigin: "supervisor_descendant" }
      : {}),
    ...(observed
      ? {
          exitCode: 23,
          message:
            outcome === "confirmed"
              ? "correlated supervisor close confirmed"
              : "process exited; supervisor close refused",
        }
      : {}),
    stopAttemptId: attemptId,
    stopOutcome: outcome,
  };
  const ledger = (...rows: unknown[]) =>
    writeFileSync(
      art.statusFile,
      rows.map((r) => JSON.stringify(r) + "\n").join(""),
    );
  ledger(...(observed ? [fact] : []), terminal);
  const original = readFileSync(art.statusFile);
  const replay = () =>
    runPendingStopOperation(art.dir, "stop-settle", attemptId, outcome);
  const recover = async () => {
    writeFileSync(art.statusFile, original);
    if (observed) writeFileSync(receipt, JSON.stringify(saved));
    for (let i = 0; i < 2; i++)
      expect(replay()).toMatchObject({ attemptId, outcome, ownsResult: true });
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(art.statusFile)).toEqual(original);
    expect(readFileSync(resolution, "utf8")).toBe(JSON.stringify(prior));
    const { events } = await readArtifactDocument(art, {
      turnId: identity.turnId,
    });
    expect(events.filter((e) => e.type === "completion")).toEqual([
      expect.objectContaining({
        eventId: attemptId,
        turnId: identity.turnId,
        outcome: status,
        source: terminal.source,
      }),
    ]);
  };
  const blocked = () => {
    const damaged = readFileSync(art.statusFile);
    for (let i = 0; i < 2; i++) {
      expect(replay).toThrow();
      const guard = JSON.parse(readFileSync(marker, "utf8"));
      expect(guard).toMatchObject({ attemptId, outcome });
      expect(guard.observationStarted === true).toBe(observed);
      expect(readFileSync(art.statusFile)).toEqual(damaged);
    }
  };
  return { art, receipt, saved, ledger, fact, terminal, blocked, recover };
}

describe.each(["3bd46499", "d9f25e71"])("native legacy %s", (producer) => {
  it.each(["confirmed", "rejected"] as const)(
    "replays an intact exit-first %s",
    (outcome) => legacy(producer, outcome).recover(),
  );
  it.each([true, false])(
    "remembers the actual exit observation through an incomplete scan: %s",
    async (observed) => {
      const f = legacy(producer, "confirmed", observed);
      writeFileSync(f.art.statusFile, "\n".repeat(4097));
      f.blocked();
      await f.recover();
    },
  );
  it.each([
    "terminal-turn",
    "conflicting-id",
    "invalid-id",
    "missing-fact",
    "duplicate-fact",
    "missing-receipt",
    "factId",
    "turnId",
    "ts",
    "exitCode",
    "attemptId",
  ])("requires original evidence on retry: %s", async (damage) => {
    const f = legacy(producer, "confirmed");
    const { ledger, fact, terminal } = f;
    if (damage === "terminal-turn")
      ledger(fact, { ...terminal, turnId: "other" });
    else if (damage === "conflicting-id" || damage === "invalid-id")
      ledger(
        {
          ...fact,
          completionEventId: damage === "invalid-id" ? null : randomUUID(),
        },
        terminal,
      );
    else if (damage === "missing-fact") ledger(terminal);
    else if (damage === "duplicate-fact") ledger(fact, fact, terminal);
    else if (damage === "missing-receipt") rmSync(f.receipt);
    else
      writeFileSync(
        f.receipt,
        JSON.stringify({
          ...f.saved,
          [damage]:
            damage === "ts" || damage === "exitCode" ? 99 : randomUUID(),
        }),
      );
    f.blocked();
    await f.recover();
  });
});
