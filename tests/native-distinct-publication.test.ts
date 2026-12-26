import { afterEach, beforeEach, expect, it } from "vitest";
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
import {
  appendCompletionEvent,
  artifactPath,
  PENDING_CANCELLATION_WRITE_FILE,
} from "../src/artifact";
import { readArtifactDocument } from "../src/artifact-read";
import { readArtifactEventBatch } from "../src/artifact-event-reader";
import { runPendingStopOperation } from "../src/subagent-artifact-cli";

let root: string;
let art: ReturnType<typeof artifactPath>;
let attempt: string;
const file = (name: string) => join(art.dir, name);
const settle = () =>
  runPendingStopOperation(art.dir, "stop-settle", attempt, "confirmed");
const prior = {
  version: 2,
  turnId: "original",
  eventId: "existing",
  ts: 1,
  type: "completion",
  status: "done",
  outcome: "done",
  source: "explicit",
};
const line = (record: unknown) => JSON.stringify(record) + "\n";
const administrative = () => ({
  version: 2,
  turnId: `process-cancel-${attempt}`,
  eventId: attempt,
  ts: 2,
  type: "completion",
  status: "cancelled",
  outcome: "cancelled",
  source: "parent",
  stopAttemptId: attempt,
  stopOutcome: "confirmed",
  cancellationOrigin: "cancel_interactive_subagent",
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "native-distinct-"));
  art = artifactPath(root, "0123456789abcdef");
  mkdirSync(art.dir, { recursive: true });
  attempt = randomUUID();
  writeFileSync(
    file("active-turn.json"),
    JSON.stringify({ turnId: prior.turnId, started: true }),
  );
  writeFileSync(file(PENDING_CANCELLATION_WRITE_FILE), attempt);
  runPendingStopOperation(art.dir, "stop-begin", attempt, undefined, {
    origin: "cancel_interactive_subagent",
  });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function blocked(ledger: string) {
  writeFileSync(art.statusFile, ledger);
  for (let i = 0; i < 2; i++) {
    expect(settle).toThrow();
    expect(readFileSync(file(PENDING_CANCELLATION_WRITE_FILE), "utf8")).toBe(
      attempt,
    );
    expect(
      JSON.parse(readFileSync(file(".pending-launch-stop"), "utf8")),
    ).toMatchObject({ attemptId: attempt, outcome: "confirmed" });
    expect(readFileSync(art.statusFile, "utf8")).toBe(ledger);
  }
}

async function recovered(ledger: string, distinct: boolean) {
  writeFileSync(art.statusFile, ledger);
  expect(settle()).toMatchObject({ ownsResult: true, attemptId: attempt });
  const first = readFileSync(art.statusFile, "utf8");
  expect(first.startsWith(ledger)).toBe(true);
  expect(settle()).toMatchObject({ ownsResult: true, attemptId: attempt });
  expect(readFileSync(art.statusFile, "utf8")).toBe(first);
  expect(existsSync(file(".pending-launch-stop"))).toBe(false);
  // Only the parent removes its own claim after the helper has proved publication.
  expect(readFileSync(file(PENDING_CANCELLATION_WRITE_FILE), "utf8")).toBe(
    attempt,
  );
  const expected = [
    ...(distinct
      ? [expect.objectContaining({ eventId: prior.eventId, outcome: "done" })]
      : []),
    expect.objectContaining({
      eventId: attempt,
      turnId: distinct ? administrative().turnId : prior.turnId,
      source: "parent",
      outcome: "cancelled",
      stopAttemptId: attempt,
      stopOutcome: "confirmed",
    }),
  ];
  expect((await readArtifactDocument(art, {})).events).toEqual(expected);
  expect(
    (await readArtifactEventBatch(art, { offset: 0 })).records.map(
      (r) => r.event,
    ),
  ).toEqual(expected);
  return first;
}

it.each([true, false])(
  "publishes exactly once with earlier done=%s",
  async (distinct) => {
    await recovered(distinct ? line(prior) : "", distinct);
  },
);
it.each(["completion", "turn_started"])(
  "preserves both claims on a different turn %s collision after done",
  async (type) => {
    writeFileSync(art.outputFile, "original task output");
    appendCompletionEvent(art, {
      turnId: prior.turnId,
      eventId: prior.eventId,
      source: "explicit",
      outcome: "done",
    });
    const original = readFileSync(art.statusFile, "utf8");
    const occupied = { ...prior, eventId: attempt, type, turnId: "other" };
    blocked(original + line(occupied));
    writeFileSync(
      file("active-turn.json"),
      JSON.stringify({ turnId: "later" }),
    );
    writeFileSync(file("output.md"), "later staging");
    await recovered(original, true);
    expect(
      (await readArtifactDocument(art, { turnId: prior.turnId })).result.output,
    ).toEqual({ kind: "available", content: "original task output" });
    expect(existsSync(file(`outputs/${attempt}.md`))).toBe(false);
  },
);
it("preserves both claims without an earlier done on ID conflict", async () => {
  blocked(line({ ...prior, eventId: attempt, turnId: "other" }));
  await recovered("", false);
});
it("cannot publish an administrative result after an incomplete scan", async () => {
  blocked(line(prior) + "\n".repeat(4097));
  await recovered(line(prior), true);
});
it("reuses only an exact unambiguous administrative result after interrupted publication", async () => {
  const original = line(prior) + line(administrative());
  blocked(original + line({ ...prior, eventId: attempt, turnId: "other" }));
  blocked(
    line(prior) + line({ ...administrative(), stopAttemptId: randomUUID() }),
  );
  blocked(line(prior) + line({ ...administrative(), stopOutcome: "rejected" }));
  blocked(
    line(prior) + line({ ...administrative(), cancellationOrigin: "signal" }),
  );
  blocked(original + line(administrative()));
  blocked(line(administrative()));
  expect(await recovered(original, true)).toBe(original);
  blocked(original + line({ ...prior, eventId: attempt, turnId: "other" }));
  expect(await recovered(original, true)).toBe(original);
});
