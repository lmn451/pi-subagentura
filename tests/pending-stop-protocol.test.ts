import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  renameSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendInteractiveState,
  artifactPath,
  isArtifactOutputSettled,
  loadInteractiveStates,
  readEvents,
  readOutputForTurnId,
  type PersistedLifecycleFold,
  PENDING_CANCELLATION_WRITE_FILE,
  readPendingCancellationWriteId,
  clearPendingCancellationWriteMarker,
} from "../src/artifact";
import { planArtifactRead } from "../src/artifact-read-model";
import {
  cancelInteractiveSubagentByState,
  deriveInteractiveSubagentStatusFromLifecycle,
  foldInteractiveLifecycle,
} from "../src/interactive-tmux";
import {
  writeCliScript,
  runPendingStopOperation,
} from "../src/subagent-artifact-cli";
let root: string;
let art: ReturnType<typeof artifactPath>;
const id = "0123456789abcdef";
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
function startTurn(turnId = "original-turn") {
  writeFileSync(
    join(art.dir, "active-turn.json"),
    JSON.stringify({ turnId, started: true }),
  );
}
function completions() {
  return readEvents(art).filter((event) => event.type === "completion");
}
function receipt(attempt: string) {
  return readFileSync(join(art.dir, `.process-exit-${attempt}.json`), "utf8");
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pending-stop-protocol-"));
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", root);
  art = artifactPath(root, id);
  mkdirSync(art.dir, { recursive: true });
  writeCliScript(join(art.dir, "cli.mjs"));
  startTurn();
  writeFileSync(join(art.dir, "output.md"), "original observed output");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("correlated pending-stop observations", () => {
  it.each(["confirmed", "rejected", "uncertain"] as const)(
    "retains an exit snapshot until %s verdict",
    (outcome) => {
      const attempt = randomUUID();
      run("stop-begin", attempt);
      run("process-exit", "23");
      const events = readEvents(art);
      expect(completions()).toHaveLength(0);
      expect(events).toEqual([
        expect.objectContaining({
          type: "process_exited",
          exitCode: 23,
          completionDeferred: true,
          stopAttemptId: attempt,
        }),
      ]);
      expect(isArtifactOutputSettled(events[0]!)).toBe(false);
      const plan = planArtifactRead(events, { kind: "latest" });
      expect(plan.terminalEvent).toBeNull();
      expect(plan.selection.completion).toBeUndefined();
      expect(plan.selection.artifactClosed).toBe(false);
      expect(plan.source.kind).toBe("unavailable");
      const original = receipt(attempt);
      const snapshot = JSON.parse(original);
      expect(readFileSync(snapshot.output.path, "utf8")).toBe(
        "original observed output",
      );
      writeFileSync(join(art.dir, "output.md"), "later unrelated staging");
      startTurn("later-metadata-must-not-retarget");
      const result = run("stop-settle", attempt, outcome);
      if (outcome === "uncertain") {
        expect(result.ownsResult).toBe(false);
        expect(completions()).toHaveLength(0);
        expect(readOutputForTurnId(art, "original-turn")).toBeNull();
        expect(existsSync(join(art.dir, ".pending-launch-stop"))).toBe(true);
      } else {
        expect(result.ownsResult).toBe(true);
        expect(completions()).toEqual([
          expect.objectContaining({
            eventId: snapshot.eventId,
            turnId: "original-turn",
            outcome: outcome === "confirmed" ? "cancelled" : "error",
            source: outcome === "confirmed" ? "parent" : "process_exit",
            exitCode: 23,
            stopAttemptId: attempt,
            stopOutcome: outcome,
          }),
        ]);
        expect(readOutputForTurnId(art, "original-turn")).toBe(
          "original observed output",
        );
        expect(
          readOutputForTurnId(art, "later-metadata-must-not-retarget"),
        ).toBeNull();
        expect(existsSync(join(art.dir, ".pending-launch-stop"))).toBe(false);
        run("stop-settle", attempt, outcome);
        expect(completions()).toHaveLength(1);
        expect(
          planArtifactRead(readEvents(art), { kind: "latest" }).selection
            .artifactClosed,
        ).toBe(true);
      }
      expect(existsSync(join(art.dir, ".cancelled"))).toBe(
        outcome === "confirmed",
      );
      expect(receipt(attempt)).toBe(original);
      expect(readdirSync(join(art.dir, "outputs"))).toEqual([
        `${snapshot.eventId}.md`,
      ]);
    },
  );

  it.each(["confirmed", "rejected", "uncertain"] as const)(
    "handles %s verdict before the wrapper observation",
    (outcome) => {
      const attempt = randomUUID();
      run("stop-begin", attempt);
      run("stop-settle", attempt, outcome);
      writeFileSync(
        join(art.dir, "output.md"),
        "output when process actually exits",
      );
      run("process-exit", "129");
      if (outcome === "uncertain") expect(completions()).toHaveLength(0);
      else {
        expect(completions()).toEqual([
          expect.objectContaining({
            turnId: "original-turn",
            outcome: outcome === "confirmed" ? "cancelled" : "error",
          }),
        ]);
        expect(readOutputForTurnId(art, "original-turn")).toBe(
          outcome === "confirmed"
            ? "original observed output"
            : "output when process actually exits",
        );
      }
    },
  );

  it("keeps uncertainty nonterminal through persisted lifecycle and fences foreign attempts", () => {
    const attempt = randomUUID();
    run("stop-begin", attempt);
    run("process-exit", "23");
    run("stop-settle", attempt, "uncertain");
    const lifecycle: PersistedLifecycleFold = {};
    for (const event of readEvents(art))
      foldInteractiveLifecycle(lifecycle, event);
    expect(lifecycle.pendingStopAttemptId).toBe(attempt);
    expect(lifecycle.processStatus).toBeUndefined();
    expect(
      deriveInteractiveSubagentStatusFromLifecycle(lifecycle, "dead"),
    ).toBe("running");
    appendInteractiveState(root, {
      id,
      paneId: "%101",
      mux: "tmux",
      muxSession: "fixture",
      artifactDir: art.dir,
      sessionFile: join(art.dir, "session.jsonl"),
      parentSessionId: "owner",
      lifecycle,
    });
    expect(
      loadInteractiveStates(root)?.states[id]?.lifecycle?.pendingStopAttemptId,
    ).toBe(attempt);
    expect(() =>
      cancelInteractiveSubagentByState({ artifactDir: art.dir } as never),
    ).toThrow(/correlated pane close remains fenced/);
    expect(command("stop-begin", randomUUID()).status).not.toBe(0);
    expect(command("stop-settle", randomUUID(), "confirmed").status).not.toBe(
      0,
    );
    expect(completions()).toHaveLength(0);
    expect(
      JSON.parse(readFileSync(join(art.dir, ".pending-launch-stop"), "utf8"))
        .attemptId,
    ).toBe(attempt);
    // Explicitly resolving this same attempt does not dispatch a second backend stop.
    run("stop-settle", attempt, "confirmed");
    for (const event of readEvents(art))
      foldInteractiveLifecycle(lifecycle, event);
    expect(lifecycle.pendingStopAttemptId).toBeUndefined();
    expect(
      deriveInteractiveSubagentStatusFromLifecycle(lifecycle, "dead"),
    ).toBe("cancelled");
    expect(completions()).toHaveLength(1);
  });

  it("retains only the first observation and output while a reply is outstanding", () => {
    const attempt = randomUUID();
    run("stop-begin", attempt);
    run("process-exit", "23");
    const original = receipt(attempt);
    writeFileSync(join(art.dir, "output.md"), "different later output");
    startTurn("different-later-turn");
    run("process-exit", "129");
    expect(receipt(attempt)).toBe(original);
    expect(readEvents(art)).toHaveLength(1);
    run("stop-settle", attempt, "rejected");
    expect(completions()).toEqual([
      expect.objectContaining({
        turnId: "original-turn",
        outcome: "error",
        exitCode: 23,
      }),
    ]);
    expect(readOutputForTurnId(art, "original-turn")).toBe(
      "original observed output",
    );
  });

  it.each(["done", "error"] as const)(
    "does not overwrite an authoritative explicit %s",
    (kind) => {
      run(kind, kind === "done" ? "0" : "explicit child failure");
      const previous = completions();
      const attempt = randomUUID();
      run("stop-begin", attempt);
      run("process-exit", "129");
      expect(run("stop-settle", attempt, "confirmed").ownsResult).toBe(false);
      expect(completions()).toEqual(previous);
      expect(readOutputForTurnId(art, "original-turn")).toBe(
        "original observed output",
      );
    },
  );

  it("preserves a process exit that was already final before the request", () => {
    run("process-exit", "23");
    const previous = completions();
    writeFileSync(join(art.dir, "output.md"), "later staging");
    const attempt = randomUUID();
    run("stop-begin", attempt);
    expect(run("stop-settle", attempt, "confirmed").ownsResult).toBe(false);
    expect(completions()).toEqual(previous);
    expect(readOutputForTurnId(art, "original-turn")).toBe(
      "original observed output",
    );
  });

  it("settles known cancellation without accepting altered retained output", () => {
    const attempt = randomUUID();
    run("stop-begin", attempt);
    run("process-exit", "23");
    const saved = JSON.parse(receipt(attempt));
    writeFileSync(saved.output.path, "altered immutable file");
    run("stop-settle", attempt, "confirmed");
    expect(completions()).toEqual([
      expect.objectContaining({
        outcome: "cancelled",
        outputError: expect.objectContaining({ code: "output_unavailable" }),
      }),
    ]);
    expect(completions()[0]?.output).toBeUndefined();
    expect(existsSync(join(art.dir, ".pending-launch-stop"))).toBe(false);
  });
});

function incompleteCaptureRemainsFenced() {
  const attempt = randomUUID();
  run("stop-begin", attempt);
  writeFileSync(join(art.dir, "outputs"), "not a directory");
  run("process-exit", "23");
  const saved = JSON.parse(receipt(attempt));
  run("stop-settle", attempt, "uncertain");
  expect(completions()).toHaveLength(0);
  expect(existsSync(join(art.dir, ".pending-launch-stop"))).toBe(true);
  rmSync(join(art.dir, "outputs"));
  writeFileSync(
    join(art.dir, "output.md"),
    "later staging must not replace missing capture",
  );
  run("process-exit", "129");
  run("stop-settle", attempt, "confirmed");
  expect(completions()).toEqual([
    expect.objectContaining({
      eventId: saved.eventId,
      turnId: "original-turn",
      outcome: "cancelled",
      outputError: expect.objectContaining({ code: "output_unavailable" }),
    }),
  ]);
  expect(completions()[0]?.output).toBeUndefined();
  expect(existsSync(join(art.dir, ".pending-launch-stop"))).toBe(false);
  expect(existsSync(join(art.dir, "outputs"))).toBe(false);
}
function repairedDiagnosticsCannotChangeEventIdentity() {
  const attempt = randomUUID();
  run("stop-begin", attempt);
  run("process-exit", "23");
  const saved = JSON.parse(receipt(attempt));
  saved.diagnostics = {
    type: "completion",
    turnId: "foreign",
    status: "cancelled",
    eventId: "foreign",
    terminationReason: "nonzero_exit",
  };
  writeFileSync(
    join(art.dir, `.process-exit-${attempt}.json`),
    JSON.stringify(saved),
  );
  writeFileSync(join(art.dir, "events.ndjson"), "");
  run("stop-settle", attempt, "rejected");
  const events = readEvents(art);
  expect(events).toEqual([
    expect.objectContaining({
      type: "process_exited",
      eventId: saved.factId,
      turnId: "original-turn",
      status: "error",
      completionDeferred: true,
    }),
    expect.objectContaining({
      type: "completion",
      eventId: saved.eventId,
      turnId: "original-turn",
      outcome: "error",
    }),
  ]);
  expect(readOutputForTurnId(art, "original-turn")).toBe(
    "original observed output",
  );
}

it(
  "does not recapture later staging after an interrupted observation",
  incompleteCaptureRemainsFenced,
);
it(
  "validates retained diagnostics before replaying a missing exit fact",
  repairedDiagnosticsCannotChangeEventIdentity,
);
function corruptCorrelationDoesNotAuthorizeAResult() {
  writeFileSync(
    join(art.dir, ".pending-launch-stop"),
    JSON.stringify({ version: 1, attemptId: "../foreign", outcome: "pending" }),
  );
  expect(command("process-exit", "23").status).not.toBe(0);
  expect(readEvents(art)).toHaveLength(0);
  expect(existsSync(join(art.dir, ".pending-launch-stop"))).toBe(true);
  expect(existsSync(join(art.dir, ".cancelled"))).toBe(false);
}

it(
  "does not treat malformed correlation as authority or an uncorrelated terminal exit",
  corruptCorrelationDoesNotAuthorizeAResult,
);
function repeatedBeginCannotAuthorizeRedispatch() {
  const attempt = randomUUID();
  run("stop-begin", attempt);
  const marker = readFileSync(join(art.dir, ".pending-launch-stop"), "utf8");
  expect(command("stop-begin", attempt).status).not.toBe(0);
  expect(readFileSync(join(art.dir, ".pending-launch-stop"), "utf8")).toBe(
    marker,
  );
  run("stop-settle", attempt, "uncertain");
  expect(command("stop-begin", attempt).status).not.toBe(0);
  run("stop-settle", attempt, "rejected");
  expect(command("stop-begin", attempt).status).not.toBe(0);
  expect(existsSync(join(art.dir, ".pending-launch-stop"))).toBe(false);
  expect(completions()).toHaveLength(0);
}

it(
  "never treats a repeated begin as permission to dispatch another stop",
  repeatedBeginCannotAuthorizeRedispatch,
);
function outsideObservationOutputRemainsFenced() {
  const attempt = randomUUID();
  run("stop-begin", attempt);
  run("process-exit", "23");
  const external = join(root, "peer-outputs");
  renameSync(join(art.dir, "outputs"), external);
  symlinkSync(external, join(art.dir, "outputs"), "dir");
  run("stop-settle", attempt, "confirmed");
  expect(completions()).toEqual([
    expect.objectContaining({
      outcome: "cancelled",
      outputError: expect.objectContaining({ code: "output_unavailable" }),
    }),
  ]);
  expect(completions()[0]?.output).toBeUndefined();
  expect(existsSync(join(art.dir, ".pending-launch-stop"))).toBe(false);
  const saved = JSON.parse(receipt(attempt));
  expect(readFileSync(join(external, `${saved.eventId}.md`), "utf8")).toBe(
    "original observed output",
  );
}

it(
  "finalizes known outcome without an escaped retained output reference",
  outsideObservationOutputRemainsFenced,
);
function captureNeverWritesPeerOutputs() {
  const attempt = randomUUID();
  run("stop-begin", attempt);
  const peer = join(root, "peer-outputs");
  mkdirSync(peer);
  symlinkSync(peer, join(art.dir, "outputs"), "dir");
  run("process-exit", "23");
  expect(readdirSync(peer)).toEqual([]);
  expect(completions()).toHaveLength(0);
  run("stop-settle", attempt, "confirmed");
  expect(completions()).toEqual([
    expect.objectContaining({
      outcome: "cancelled",
      outputError: expect.objectContaining({ code: "output_unavailable" }),
    }),
  ]);
  expect(readdirSync(peer)).toEqual([]);
}

it(
  "does not capture into a symlinked peer output directory",
  captureNeverWritesPeerOutputs,
);
function observedTurnDoesNotReuseEarlierCompletion() {
  run("done", "0");
  startTurn("new-observed-turn");
  writeFileSync(join(art.dir, "output.md"), "new task output");
  const attempt = randomUUID();
  run("stop-begin", attempt);
  run("process-exit", "23");
  const events = readEvents(art);
  expect(
    planArtifactRead(events, { kind: "latest" }).selection.completion,
  ).toBeUndefined();
  expect(
    planArtifactRead(events, { kind: "turn", turnId: "original-turn" })
      .selection.completion?.outcome,
  ).toBe("done");
  const lifecycle: PersistedLifecycleFold = {};
  for (const event of events) foldInteractiveLifecycle(lifecycle, event);
  expect(lifecycle.currentTurnId).toBe("new-observed-turn");
  expect(lifecycle.completionOutcome).toBeUndefined();
  expect(lifecycle.pendingStopAttemptId).toBe(attempt);
  run("stop-settle", attempt, "confirmed");
  for (const event of readEvents(art))
    foldInteractiveLifecycle(lifecycle, event);
  expect(lifecycle.pendingStopAttemptId).toBeUndefined();
  expect(lifecycle.completionOutcome).toBe("cancelled");
  expect(readOutputForTurnId(art, "original-turn")).toBe(
    "original observed output",
  );
  expect(readOutputForTurnId(art, "new-observed-turn")).toBe("new task output");
}

it(
  "keeps a newly observed turn pending rather than reusing an earlier completed turn",
  observedTurnDoesNotReuseEarlierCompletion,
);
function parentContextAndClaimIdentity(order: "reply-first" | "exit-first") {
  const attempt = randomUUID();
  const context = { origin: "session_shutdown", lifecycleReason: "fork" };
  runPendingStopOperation(art.dir, "stop-begin", attempt, undefined, context);
  writeFileSync(join(art.dir, PENDING_CANCELLATION_WRITE_FILE), attempt);
  if (order === "exit-first") run("process-exit", "23");
  run("stop-settle", attempt, "confirmed");
  if (order === "reply-first") run("process-exit", "23");
  expect(completions()).toEqual([
    expect.objectContaining({
      eventId: attempt,
      turnId: "original-turn",
      source: "parent",
      outcome: "cancelled",
      cancellationOrigin: "session_shutdown",
      cancellationLifecycleReason: "fork",
    }),
  ]);
  const lifecycle: PersistedLifecycleFold = {};
  for (const event of readEvents(art))
    foldInteractiveLifecycle(lifecycle, event);
  expect(lifecycle.parentCancellationEventId).toBe(attempt);
  expect(readPendingCancellationWriteId(art.dir)).toBe(attempt);
  expect(clearPendingCancellationWriteMarker(art.dir, attempt)).toBe(true);
  expect(readPendingCancellationWriteId(art.dir)).toBeUndefined();
}

it.each(["reply-first", "exit-first"] as const)(
  "preserves lifecycle context and exact native-claim event identity: %s",
  parentContextAndClaimIdentity,
);
function oldCancellationCannotResolveANewClaim() {
  run("cancelled");
  const prior = completions();
  const attempt = randomUUID();
  run("stop-begin", attempt);
  expect(run("stop-settle", attempt, "confirmed").ownsResult).toBe(false);
  expect(completions()).toEqual(prior);
  expect(prior[0]?.eventId).not.toBe(attempt);
}

it(
  "does not let an earlier cancelled turn satisfy a new exact native claim",
  oldCancellationCannotResolveANewClaim,
);
