import { afterEach, beforeEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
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
  artifactPath,
  MAX_OUTPUT_SNAPSHOT_BYTES,
  readEvents,
  readOutputForTurnId,
} from "../src/artifact";
import { writeCliScript } from "../src/subagent-artifact-cli";
let root: string;
let art: ReturnType<typeof artifactPath>;
function command(...args: string[]) {
  return spawnSync(process.execPath, [join(art.dir, "cli.mjs"), ...args], {
    env: { ARTIFACT_DIR: art.dir },
    encoding: "utf8",
  });
}
function run(...args: string[]) {
  const result = command(...args);
  expect(result.status, result.stderr).toBe(0);
  return result.stdout ? JSON.parse(result.stdout) : undefined;
}
function terminal() {
  return readEvents(art).filter((event) => event.type === "completion");
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "retained-capture-"));
  art = artifactPath(root, "0123456789abcdef");
  mkdirSync(art.dir, { recursive: true });
  writeCliScript(join(art.dir, "cli.mjs"));
  writeFileSync(
    join(art.dir, "active-turn.json"),
    JSON.stringify({ turnId: "original-observed-turn", started: true }),
  );
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it.each(["confirmed", "rejected", "uncertain"] as const)(
  "preserves ordinary absence through %s without later staging",
  (verdict) => {
    const attempt = randomUUID();
    run("stop-begin", attempt);
    run("process-exit", "23");
    const receiptFile = join(art.dir, `.process-exit-${attempt}.json`),
      saved = readFileSync(receiptFile, "utf8"),
      receipt = JSON.parse(saved);
    expect(terminal()).toHaveLength(0);
    writeFileSync(
      join(art.dir, "output.md"),
      "later staging is not original output",
    );
    writeFileSync(
      join(art.dir, "active-turn.json"),
      JSON.stringify({ turnId: "later-turn" }),
    );
    run("process-exit", "129");
    expect(readFileSync(receiptFile, "utf8")).toBe(saved);
    run("stop-settle", attempt, verdict);
    if (verdict === "uncertain") {
      expect(terminal()).toHaveLength(0);
      expect(existsSync(join(art.dir, ".pending-launch-stop"))).toBe(true);
    } else {
      expect(terminal()).toEqual([
        expect.objectContaining({
          eventId: receipt.eventId,
          turnId: "original-observed-turn",
          outcome: verdict === "confirmed" ? "cancelled" : "error",
          exitCode: 23,
        }),
      ]);
      expect(terminal()[0]?.output).toBeUndefined();
      expect(terminal()[0]?.outputError).toBeUndefined();
      expect(existsSync(join(art.dir, ".pending-launch-stop"))).toBe(false);
      run("stop-settle", attempt, verdict);
      expect(terminal()).toHaveLength(1);
    }
    expect(readOutputForTurnId(art, "original-observed-turn")).toBeNull();
    expect(readOutputForTurnId(art, "later-turn")).toBeNull();
  },
);

it.each(["confirmed", "rejected"] as const)(
  "preserves an empty snapshot through %s",
  (verdict) => {
    writeFileSync(join(art.dir, "output.md"), "");
    const attempt = randomUUID();
    run("stop-begin", attempt);
    run("process-exit", "23");
    const original = JSON.parse(
      readFileSync(join(art.dir, `.process-exit-${attempt}.json`), "utf8"),
    );
    writeFileSync(join(art.dir, "output.md"), "later nonempty text");
    run("stop-settle", attempt, verdict);
    expect(terminal()).toHaveLength(1);
    expect(terminal()[0]?.eventId).toBe(original.eventId);
    expect(terminal()[0]?.output?.bytes).toBe(0);
    expect(readOutputForTurnId(art, "original-observed-turn")).toBe("");
  },
);

it.each(["confirmed", "rejected"] as const)(
  "preserves oversized diagnostics through %s",
  (verdict) => {
    writeFileSync(
      join(art.dir, "output.md"),
      Buffer.alloc(MAX_OUTPUT_SNAPSHOT_BYTES + 17, 65),
    );
    const attempt = randomUUID();
    run("stop-begin", attempt);
    run("process-exit", "23");
    const original = JSON.parse(
      readFileSync(join(art.dir, `.process-exit-${attempt}.json`), "utf8"),
    );
    expect(original.outputError).toMatchObject({
      code: "output_too_large",
      bytes: MAX_OUTPUT_SNAPSHOT_BYTES + 17,
      maxBytes: MAX_OUTPUT_SNAPSHOT_BYTES,
    });
    writeFileSync(join(art.dir, "output.md"), "later small staging");
    run("stop-settle", attempt, verdict);
    expect(terminal()).toHaveLength(1);
    expect(terminal()[0]?.eventId).toBe(original.eventId);
    expect(terminal()[0]?.outputError).toEqual(original.outputError);
    expect(readOutputForTurnId(art, "original-observed-turn")).toBeNull();
  },
);

it.each(["confirmed", "rejected", "uncertain"] as const)(
  "keeps identity and a capture diagnostic when receipt is malformed and verdict is %s",
  (verdict) => {
    writeFileSync(join(art.dir, "output.md"), "original capture");
    const attempt = randomUUID();
    run("stop-begin", attempt);
    run("process-exit", "23");
    const receiptFile = join(art.dir, `.process-exit-${attempt}.json`),
      original = JSON.parse(readFileSync(receiptFile, "utf8"));
    writeFileSync(receiptFile, "{partial receipt");
    writeFileSync(
      join(art.dir, "active-turn.json"),
      JSON.stringify({ turnId: "later-turn" }),
    );
    writeFileSync(join(art.dir, "output.md"), "do not resnapshot this");
    run("stop-settle", attempt, verdict);
    if (verdict === "uncertain") {
      expect(terminal()).toHaveLength(0);
      expect(existsSync(join(art.dir, ".pending-launch-stop"))).toBe(true);
    } else {
      expect(terminal()).toEqual([
        expect.objectContaining({
          eventId: original.eventId,
          turnId: "original-observed-turn",
          outcome: verdict === "confirmed" ? "cancelled" : "error",
        }),
      ]);
      expect(terminal()[0]?.output).toBeUndefined();
      expect(terminal()[0]?.outputError?.code).toBe("output_unavailable");
      expect(existsSync(join(art.dir, ".pending-launch-stop"))).toBe(false);
    }
    expect(readOutputForTurnId(art, "later-turn")).toBeNull();
  },
);

it.each(["confirmed", "rejected"] as const)(
  "settles %s with unusable captured bytes rather than waiting for a reply already known",
  (verdict) => {
    writeFileSync(join(art.dir, "output.md"), "original capture");
    const attempt = randomUUID();
    run("stop-begin", attempt);
    run("process-exit", "23");
    const original = JSON.parse(
      readFileSync(join(art.dir, `.process-exit-${attempt}.json`), "utf8"),
    );
    writeFileSync(original.output.path, "tampered captured bytes");
    writeFileSync(join(art.dir, "output.md"), "later staging");
    run("stop-settle", attempt, verdict);
    expect(terminal()).toEqual([
      expect.objectContaining({
        eventId: original.eventId,
        turnId: "original-observed-turn",
        outcome: verdict === "confirmed" ? "cancelled" : "error",
      }),
    ]);
    expect(terminal()[0]?.output).toBeUndefined();
    expect(terminal()[0]?.outputError?.code).toBe("output_unavailable");
    expect(readFileSync(original.output.path, "utf8")).toBe(
      "tampered captured bytes",
    );
  },
);

it("retains interrupted-capture identity before an immutable snapshot can be written", () => {
  writeFileSync(join(art.dir, "output.md"), "original capture");
  writeFileSync(join(art.dir, "outputs"), "blocks directory creation");
  const attempt = randomUUID();
  run("stop-begin", attempt);
  run("process-exit", "23");
  const saved = JSON.parse(
    readFileSync(join(art.dir, `.process-exit-${attempt}.json`), "utf8"),
  );
  rmSync(join(art.dir, "outputs"));
  writeFileSync(join(art.dir, "output.md"), "later staging");
  run("stop-settle", attempt, "confirmed");
  expect(terminal()).toEqual([
    expect.objectContaining({
      eventId: saved.eventId,
      turnId: "original-observed-turn",
      outcome: "cancelled",
    }),
  ]);
  expect(terminal()[0]?.output).toBeUndefined();
  expect(terminal()[0]?.outputError?.code).toBe("output_unavailable");
  expect(existsSync(join(art.dir, "outputs"))).toBe(false);
});
function repeatedExitAfterVerdictDoesNotRetarget(
  verdict: "confirmed" | "rejected",
) {
  const attempt = randomUUID();
  run("stop-begin", attempt);
  run("process-exit", "23");
  const receipt = JSON.parse(
    readFileSync(join(art.dir, `.process-exit-${attempt}.json`), "utf8"),
  );
  run("stop-settle", attempt, verdict);
  writeFileSync(
    join(art.dir, "active-turn.json"),
    JSON.stringify({ turnId: "later-turn" }),
  );
  writeFileSync(join(art.dir, "output.md"), "later mutable staging");
  run("process-exit", "129");
  expect(terminal()).toEqual([
    expect.objectContaining({
      eventId: receipt.eventId,
      turnId: "original-observed-turn",
      outcome: verdict === "confirmed" ? "cancelled" : "error",
    }),
  ]);
  expect(terminal()[0]?.output).toBeUndefined();
  expect(readOutputForTurnId(art, "later-turn")).toBeNull();
}

it.each(["confirmed", "rejected"] as const)(
  "does not retarget a repeated exit after %s to newer staging",
  repeatedExitAfterVerdictDoesNotRetarget,
);
