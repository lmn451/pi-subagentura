import { afterEach, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import {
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
  readEvents,
  appendCompletionEvent,
} from "../src/artifact";
import {
  cancelInteractiveSubagent,
  type InteractiveSubagentState,
} from "../src/interactive-tmux";
import { __setTmuxMultiplexer } from "../src/multiplexer";
import type { Multiplexer } from "../src/multiplexer-contracts";
import { writeCliScript } from "../src/subagent-artifact-cli";
let root: string;
afterEach(() => {
  __setTmuxMultiplexer(undefined);
  if (root) rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});
it("retains the exact native claim and recovery row when accepted close publication is interrupted", () => {
  root = mkdtempSync(join(tmpdir(), "native-stop-integrity-"));
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", root);
  const id = "0123456789abcdef";
  const art = artifactPath(root, id);
  mkdirSync(art.dir, { recursive: true });
  writeCliScript(join(art.dir, "cli.mjs"));
  writeFileSync(
    join(art.dir, "active-turn.json"),
    JSON.stringify({ turnId: "native-original", started: true }),
  );
  writeFileSync(join(art.dir, "output.md"), "native original output");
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
    sessionFile: join(art.dir, "session.jsonl"),
    parentSessionId: "saved-owner",
    recoveryStatePersisted: true,
    attachCommand: "attach",
    selectPaneCommand: "focus",
    launchScriptFile: join(art.dir, "launch.sh"),
  };
  appendInteractiveState(root, state);
  const row = loadInteractiveStates(root)?.states[id];
  const killPane = vi.fn(() => {
    const result = spawnSync(
      process.execPath,
      [join(art.dir, "cli.mjs"), "process-exit", "23"],
      { env: { ARTIFACT_DIR: art.dir }, encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    writeFileSync(
      art.statusFile,
      readFileSync(art.statusFile, "utf8") + '{"type":"completion","turnId":',
    );
  });
  __setTmuxMultiplexer({
    confirmsPaneStop: true,
    getPaneLiveness: () => "alive",
    killPane,
  } as unknown as Multiplexer);
  expect(() =>
    cancelInteractiveSubagent(id, "cancel_interactive_subagent", state),
  ).toThrow(/incomplete/);
  const pending = JSON.parse(
    readFileSync(join(art.dir, ".pending-launch-stop"), "utf8"),
  );
  const claim = readFileSync(
    join(art.dir, ".cancellation-write-pending"),
    "utf8",
  );
  expect(claim).toBe(pending.attemptId);
  expect(existsSync(join(art.dir, `.stop-resolution-${claim}.json`))).toBe(
    false,
  );
  expect(
    readEvents(art).filter((event) => event.type === "completion"),
  ).toHaveLength(0);
  expect(loadInteractiveStates(root)?.states[id]).toEqual(row);
  expect(() =>
    cancelInteractiveSubagent(id, "cancel_interactive_subagent", state),
  ).toThrow(/fenced/);
  expect(killPane).toHaveBeenCalledOnce();
  expect(
    readFileSync(join(art.dir, ".cancellation-write-pending"), "utf8"),
  ).toBe(claim);
  expect(loadInteractiveStates(root)?.states[id]).toEqual(row);
});
function nativeClaimRetainsPriorCompletion() {
  root = mkdtempSync(join(tmpdir(), "native-stop-integrity-"));
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", root);
  const id = "0123456789abcdef";
  const art = artifactPath(root, id);
  mkdirSync(art.dir, { recursive: true });
  writeCliScript(join(art.dir, "cli.mjs"));
  writeFileSync(
    join(art.dir, "active-turn.json"),
    JSON.stringify({ turnId: "native-original", started: true }),
  );
  writeFileSync(join(art.dir, "output.md"), "native original output");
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
    sessionFile: join(art.dir, "session.jsonl"),
    parentSessionId: "saved-owner",
    recoveryStatePersisted: true,
    attachCommand: "attach",
    selectPaneCommand: "focus",
    launchScriptFile: join(art.dir, "launch.sh"),
  };
  appendInteractiveState(root, state);
  appendCompletionEvent(art, {
    turnId: "native-original",
    outcome: "done",
    source: "explicit",
    eventId: "prior-completion",
  });
  const row = loadInteractiveStates(root)?.states[id];
  const killPane = vi.fn(() => {
    const result = spawnSync(
      process.execPath,
      [join(art.dir, "cli.mjs"), "process-exit", "23"],
      { env: { ARTIFACT_DIR: art.dir }, encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    writeFileSync(
      art.statusFile,
      readFileSync(art.statusFile, "utf8") + '{"type":"completion","turnId":',
    );
  });
  __setTmuxMultiplexer({
    confirmsPaneStop: true,
    getPaneLiveness: () => "alive",
    killPane,
  } as unknown as Multiplexer);
  expect(() =>
    cancelInteractiveSubagent(id, "cancel_interactive_subagent", state),
  ).toThrow(/incomplete|not readable/);
  const pending = JSON.parse(
    readFileSync(join(art.dir, ".pending-launch-stop"), "utf8"),
  );
  const claim = readFileSync(
    join(art.dir, ".cancellation-write-pending"),
    "utf8",
  );
  expect(claim).toBe(pending.attemptId);
  expect(existsSync(join(art.dir, `.stop-resolution-${claim}.json`))).toBe(
    false,
  );
  expect(
    readEvents(art).filter((event) => event.type === "completion"),
  ).toEqual([
    expect.objectContaining({ eventId: "prior-completion", outcome: "done" }),
  ]);
  expect(loadInteractiveStates(root)?.states[id]).toEqual(row);
  expect(() =>
    cancelInteractiveSubagent(id, "cancel_interactive_subagent", state),
  ).toThrow(/fenced/);
  expect(killPane).toHaveBeenCalledOnce();
  expect(
    readFileSync(join(art.dir, ".cancellation-write-pending"), "utf8"),
  ).toBe(claim);
  expect(loadInteractiveStates(root)?.states[id]).toEqual(row);
}
it(
  "retains the exact native claim for a distinct later stop across an interrupted ledger",
  nativeClaimRetainsPriorCompletion,
);
