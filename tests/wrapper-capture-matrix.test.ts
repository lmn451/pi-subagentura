import { afterEach, beforeEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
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
import { writeLaunchScript } from "../src/interactive-tmux";
import { shellEscape } from "../src/multiplexer-contracts";
import { runPendingStopOperation } from "../src/subagent-artifact-cli";
type Verdict = "confirmed" | "rejected" | "uncertain";
type Capture =
  | "missing"
  | "empty"
  | "oversized"
  | "capture-error"
  | "malformed";
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "wrapper-capture-matrix-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
async function actualWrapperCapture({
  order,
  verdict,
  capture,
}: {
  order: "reply-first" | "exit-first";
  verdict: Verdict;
  capture: Capture;
}) {
  const art = artifactPath(root, "0123456789abcdef");
  mkdirSync(art.dir);
  const ready = join(root, "ready"),
    release = join(root, "release"),
    worker = join(root, "worker.mjs"),
    script = join(art.dir, "launch.sh");
  writeFileSync(
    worker,
    'import {existsSync,writeFileSync} from "node:fs";const [ready,release]=process.argv.slice(2);writeFileSync(ready,"ready");const tick=setInterval(()=>{if(existsSync(release)){clearInterval(tick);process.exit(23)}},5);',
  );
  writeFileSync(
    join(art.dir, "active-turn.json"),
    JSON.stringify({ turnId: "actual-original-turn", started: true }),
  );
  if (capture === "empty") writeFileSync(art.outputFile, "");
  else if (capture === "oversized")
    writeFileSync(
      art.outputFile,
      Buffer.alloc(MAX_OUTPUT_SNAPSHOT_BYTES + 17, 65),
    );
  else if (capture === "malformed" || capture === "capture-error")
    writeFileSync(art.outputFile, "original capture");
  if (capture === "capture-error")
    writeFileSync(join(art.dir, "outputs"), "not a directory");
  writeLaunchScript(
    script,
    [process.execPath, worker, ready, release].map(shellEscape).join(" "),
    art.dir,
  );
  const wrapper = spawn("/bin/bash", [script], {
    stdio: "ignore",
    detached: true,
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    wrapper.once("error", reject);
    wrapper.once("exit", resolve);
  });
  const wait = async (test: () => boolean) => {
    const start = Date.now();
    while (!test()) {
      if (Date.now() - start > 5000) throw new Error("wrapper never ready");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  try {
    await wait(() => existsSync(ready));
    const attempt = randomUUID();
    runPendingStopOperation(art.dir, "stop-begin", attempt);
    let identity: { eventId: string; turnId: string } | undefined;
    if (order === "exit-first") {
      writeFileSync(
        release,
        "independent worker exit observed while reply held",
      );
      expect(await exited).toBe(23);
      expect(
        readEvents(art).filter((event) => event.type === "completion"),
      ).toHaveLength(0);
      const saved = JSON.parse(
        readFileSync(join(art.dir, `.process-exit-${attempt}.json`), "utf8"),
      );
      identity = saved;
      if (capture === "malformed")
        writeFileSync(
          join(art.dir, `.process-exit-${attempt}.json`),
          "{broken receipt",
        );
      writeFileSync(
        art.outputFile,
        "later staging must not replace observed output",
      );
      writeFileSync(
        join(art.dir, "active-turn.json"),
        JSON.stringify({ turnId: "later-metadata" }),
      );
    }
    // The verdict is injected at the administrative API boundary; this is a real
    // wrapper/capture test, not a claim that this test itself proves physical cause.
    runPendingStopOperation(art.dir, "stop-settle", attempt, verdict);
    if (order === "reply-first") {
      writeFileSync(release, "reply already observed");
      expect(await exited).toBe(23);
    }
    const completion = readEvents(art).filter(
      (event) => event.type === "completion",
    );
    if (verdict === "uncertain") {
      expect(completion).toHaveLength(0);
      expect(existsSync(join(art.dir, ".pending-launch-stop"))).toBe(true);
    } else {
      expect(completion).toEqual([
        expect.objectContaining({
          turnId: "actual-original-turn",
          outcome: verdict === "confirmed" ? "cancelled" : "error",
        }),
      ]);
      if (identity) expect(completion[0]?.eventId).toBe(identity.eventId);
      expect(existsSync(join(art.dir, ".pending-launch-stop"))).toBe(false);
      if (capture === "missing") {
        expect(completion[0]?.output).toBeUndefined();
        expect(completion[0]?.outputError).toBeUndefined();
      } else if (capture === "empty") {
        expect(completion[0]?.output?.bytes).toBe(0);
        expect(readOutputForTurnId(art, "actual-original-turn")).toBe("");
      } else if (capture === "oversized")
        expect(completion[0]?.outputError).toEqual({
          code: "output_too_large",
          bytes: MAX_OUTPUT_SNAPSHOT_BYTES + 17,
          maxBytes: MAX_OUTPUT_SNAPSHOT_BYTES,
        });
      else {
        expect(completion[0]?.output).toBeUndefined();
        expect(completion[0]?.outputError?.code).toBe("output_unavailable");
      }
      writeFileSync(art.outputFile, "another later mutable output");
      if (capture !== "empty")
        expect(readOutputForTurnId(art, "actual-original-turn")).toBeNull();
      runPendingStopOperation(art.dir, "stop-settle", attempt, verdict);
      expect(
        readEvents(art).filter((event) => event.type === "completion"),
      ).toEqual(completion);
    }
    expect(readOutputForTurnId(art, "later-metadata")).toBeNull();
  } finally {
    try {
      writeFileSync(release, "cleanup");
    } catch {
      /* Test timeout may already have removed its private directory. */
    }
    if (wrapper.exitCode === null && wrapper.pid) {
      try {
        process.kill(-wrapper.pid, "SIGTERM");
      } catch {
        /* Already gone. */
      }
    }
    await Promise.race([
      exited.catch(() => null),
      new Promise((resolve) => setTimeout(resolve, 1000)),
    ]);
  }
}
const cases: Parameters<typeof actualWrapperCapture>[0][] = (
  ["reply-first", "exit-first"] as const
).flatMap((order) =>
  (["confirmed", "rejected", "uncertain"] as const).flatMap((verdict) =>
    (["missing", "empty", "oversized", "capture-error"] as const).map(
      (capture) => ({ order, verdict, capture }),
    ),
  ),
);
cases.push(
  ...(["confirmed", "rejected", "uncertain"] as const).map((verdict) => ({
    order: "exit-first" as const,
    verdict,
    capture: "malformed" as const,
  })),
);
it.each(cases)(
  "actual wrapper capture: $order / $verdict / $capture",
  actualWrapperCapture,
  15000,
);
