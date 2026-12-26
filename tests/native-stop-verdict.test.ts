import { afterEach, expect, it, vi } from "vitest";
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
import {
  appendInteractiveState,
  artifactPath,
  loadInteractiveStates,
} from "../src/artifact";
import { readArtifactDocument } from "../src/artifact-read";
import { readArtifactEventBatch } from "../src/artifact-event-reader";
import {
  cancelInteractiveSubagent,
  type InteractiveSubagentState,
} from "../src/interactive-tmux";
import { __setTmuxMultiplexer } from "../src/multiplexer";
import type { Multiplexer } from "../src/multiplexer-contracts";
import {
  runPendingStopOperation,
  writeCliScript,
} from "../src/subagent-artifact-cli";
let root: string;
afterEach(() => {
  __setTmuxMultiplexer(undefined);
  if (root) rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});
async function nativeVerdictRetention(kind: string) {
  root = mkdtempSync(join(tmpdir(), "native-verdict-"));
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", root);
  const id = "0123456789abcdef";
  const art = artifactPath(root, id);
  mkdirSync(art.dir, { recursive: true });
  const file = (name: string) => join(art.dir, name);
  writeCliScript(file("cli.mjs"));
  writeFileSync(
    file("active-turn.json"),
    JSON.stringify({ turnId: "native-original", started: true }),
  );
  const state: InteractiveSubagentState = {
    id,
    cwd: root,
    name: "owner",
    task: "test",
    status: "running",
    startedAt: 1,
    paneId: "%101",
    mux: "tmux",
    muxSession: "fixture",
    artifactDir: art.dir,
    sessionFile: file("session.jsonl"),
    parentSessionId: "saved-owner",
    recoveryStatePersisted: true,
    attachCommand: "attach",
    selectPaneCommand: "focus",
    launchScriptFile: file("launch.sh"),
  };
  appendInteractiveState(root, state);
  const row = loadInteractiveStates(root)?.states[id];
  let attempt = "";
  const killPane = vi.fn(() => {
    attempt = readFileSync(file(".cancellation-write-pending"), "utf8");
    if (kind === "ack-first") return;
    const child = spawnSync(
      process.execPath,
      [file("cli.mjs"), "process-exit", "23"],
      { env: { ARTIFACT_DIR: art.dir }, encoding: "utf8", timeout: 5000 },
    );
    expect(child.status, child.stderr).toBe(0);
    appendFileSync(
      art.statusFile,
      JSON.stringify({
        version: 2,
        eventId: attempt,
        turnId: "native-original",
        ts: Date.now(),
        type: "completion",
        outcome: kind === "wrong-attempt" ? "cancelled" : kind,
        source: kind === "wrong-attempt" ? "parent" : "explicit",
        ...(kind === "wrong-attempt"
          ? { stopAttemptId: randomUUID(), stopOutcome: "confirmed" }
          : {}),
      }) + "\n",
    );
  });
  __setTmuxMultiplexer({
    confirmsPaneStop: true,
    getPaneLiveness: () => "alive",
    killPane,
  } as unknown as Multiplexer);
  const cancel = () =>
    cancelInteractiveSubagent(id, "cancel_interactive_subagent", state);
  if (kind === "ack-first") {
    expect(cancel).not.toThrow();
    const good = readFileSync(art.statusFile);
    expect(existsSync(file(".cancellation-write-pending"))).toBe(false);
    writeFileSync(
      art.statusFile,
      Buffer.concat([Buffer.from("\n".repeat(4097)), good]),
    );
    expect(() =>
      runPendingStopOperation(art.dir, "stop-settle", attempt, "confirmed"),
    ).toThrow(/budget/);
    expect(
      JSON.parse(readFileSync(file(".pending-launch-stop"), "utf8"))
        .observationStarted,
    ).not.toBe(true);
    expect(cancel).toThrow(/fenced/);
    writeFileSync(art.statusFile, good);
    for (let i = 0; i < 2; i++)
      expect(
        runPendingStopOperation(art.dir, "stop-settle", attempt, "confirmed"),
      ).toMatchObject({ ownsResult: true });
    expect(readFileSync(art.statusFile)).toEqual(good);
    expect(existsSync(file(".pending-launch-stop"))).toBe(false);
    expect(
      (
        await readArtifactDocument(art, { turnId: "native-original" })
      ).events.filter((e) => e.type === "completion"),
    ).toEqual([
      expect.objectContaining({
        eventId: attempt,
        outcome: "cancelled",
        source: "parent",
      }),
    ]);
  } else {
    expect(cancel).toThrow(/verdict|correlat|attempt|terminal/);
    expect(readFileSync(file(".cancellation-write-pending"), "utf8")).toBe(
      attempt,
    );
    expect(
      JSON.parse(readFileSync(file(".pending-launch-stop"), "utf8")).attemptId,
    ).toBe(attempt);
    expect(loadInteractiveStates(root)?.states[id]).toEqual(row);
    expect(state.status).toBe("running");
    const before = readFileSync(art.statusFile);
    expect(cancel).toThrow(/fenced/);
    expect(readFileSync(art.statusFile)).toEqual(before);
    const expected = [
      expect.objectContaining({
        eventId: attempt,
        turnId: "native-original",
        outcome: kind === "wrong-attempt" ? "cancelled" : kind,
        source: kind === "wrong-attempt" ? "parent" : "explicit",
      }),
    ];
    expect(
      (
        await readArtifactDocument(art, { turnId: "native-original" })
      ).events.filter((e) => e.type === "completion"),
    ).toEqual(expected);
    expect(
      (await readArtifactEventBatch(art, { offset: 0 })).records
        .map((r) => r.event)
        .filter((e) => e.type === "completion"),
    ).toEqual(expected);
  }
  expect(killPane).toHaveBeenCalledOnce();
}
it.each(["done", "error", "wrong-attempt"])(
  "retains both native claims for an unrelated same-ID terminal: %s",
  nativeVerdictRetention,
);
it("recovers ack-first native proof after budget failure without inventing exit or redispatch", () =>
  nativeVerdictRetention("ack-first"));
