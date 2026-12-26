import { afterEach, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendInteractiveState,
  artifactPath,
  loadInteractiveStates,
  MAX_EVENT_RECORD_BYTES,
} from "../src/artifact";
import { readArtifactDocument } from "../src/artifact-read";
import {
  readArtifactEventBatch,
  type ArtifactEventCursor,
} from "../src/artifact-event-reader";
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
async function nativeReaderProof(policy: "symlink" | "exact-terminal") {
  root = mkdtempSync(join(tmpdir(), "native-proof-policy-"));
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", root);
  const id = "0123456789abcdef";
  const art = artifactPath(root, id);
  mkdirSync(art.dir, { recursive: true });
  writeCliScript(join(art.dir, "cli.mjs"));
  writeFileSync(
    join(art.dir, "active-turn.json"),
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
    sessionFile: join(art.dir, "session.jsonl"),
    parentSessionId: "saved-owner",
    recoveryStatePersisted: true,
    attachCommand: "attach",
    selectPaneCommand: "focus",
    launchScriptFile: join(art.dir, "launch.sh"),
  };
  appendInteractiveState(root, state);
  const row = loadInteractiveStates(root)?.states[id];
  const claim = join(art.dir, ".cancellation-write-pending"),
    marker = join(art.dir, ".pending-launch-stop");
  let attempt = "";
  const killPane = vi.fn(() => {
    attempt = readFileSync(claim, "utf8");
    const child = spawnSync(
      process.execPath,
      [join(art.dir, "cli.mjs"), "process-exit", "23"],
      { env: { ARTIFACT_DIR: art.dir }, encoding: "utf8", timeout: 5000 },
    );
    expect(child.status, child.stderr).toBe(0);
    if (policy === "symlink") {
      renameSync(art.statusFile, join(art.dir, "retained-events"));
      symlinkSync("retained-events", art.statusFile);
    } else {
      const terminal = {
        version: 2,
        eventId: attempt,
        turnId: "native-original",
        ts: Date.now(),
        type: "completion",
        status: "cancelled",
        outcome: "cancelled",
        source: "parent",
        cancellationOrigin: "cancel_interactive_subagent",
        message: "",
      };
      const prefix = Buffer.from(JSON.stringify(terminal).slice(0, -2));
      const record = Buffer.concat([
        prefix,
        Buffer.alloc(MAX_EVENT_RECORD_BYTES - prefix.length - 2, 0xff),
        Buffer.from('"}\n'),
      ]);
      writeFileSync(
        art.statusFile,
        Buffer.concat([
          readFileSync(art.statusFile),
          record,
          Buffer.from('{"unrelated":'),
        ]),
      );
    }
  });
  __setTmuxMultiplexer({
    confirmsPaneStop: true,
    getPaneLiveness: () => "alive",
    killPane,
  } as unknown as Multiplexer);
  if (policy === "symlink") {
    expect(() =>
      cancelInteractiveSubagent(id, "cancel_interactive_subagent", state),
    ).toThrow(/could not be read safely|ELOOP/);
    expect(readFileSync(claim, "utf8")).toBe(attempt);
    expect(JSON.parse(readFileSync(marker, "utf8")).attemptId).toBe(attempt);
    expect(loadInteractiveStates(root)?.states[id]).toEqual(row);
    await expect(
      readArtifactDocument(art, { turnId: "native-original" }),
    ).rejects.toThrow(/could not be read safely/);
    const batch = await readArtifactEventBatch(art, { offset: 0 });
    expect(batch.records).toHaveLength(0);
    expect(batch.issues.map((issue) => issue.kind)).toContain(
      "artifact_unreadable",
    );
    expect(() =>
      cancelInteractiveSubagent(id, "cancel_interactive_subagent", state),
    ).toThrow(/fenced/);
  } else {
    expect(() =>
      cancelInteractiveSubagent(id, "cancel_interactive_subagent", state),
    ).not.toThrow();
    expect(existsSync(claim)).toBe(false);
    expect(existsSync(marker)).toBe(false);
    const document = await readArtifactDocument(art, {
      turnId: "native-original",
    });
    expect(
      document.events.filter((event) => event.type === "completion"),
    ).toEqual([
      expect.objectContaining({
        eventId: attempt,
        turnId: "native-original",
        outcome: "cancelled",
      }),
    ]);
    let cursor: ArtifactEventCursor = { offset: 0 };
    const completions = [];
    for (let i = 0; i < 8; i++) {
      const batch = await readArtifactEventBatch(art, cursor);
      cursor = batch.cursor;
      completions.push(
        ...batch.records.filter((record) => record.event.type === "completion"),
      );
      if (!batch.moreAvailable) break;
    }
    expect(completions).toEqual([
      expect.objectContaining({
        event: expect.objectContaining({
          eventId: attempt,
          turnId: "native-original",
        }),
      }),
    ]);
  }
  expect(killPane).toHaveBeenCalledOnce();
}
it("keeps both exact native claims when async production readers reject a local ledger symlink", () =>
  nativeReaderProof("symlink"));
it("releases native claims only for the exact async-readable terminal despite invalid UTF-8 and an unrelated tail", () =>
  nativeReaderProof("exact-terminal"));
