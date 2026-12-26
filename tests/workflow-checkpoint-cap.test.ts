import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  appendEvent,
  appendCompletionEvent,
  artifactPath,
} from "../src/artifact";
import type { WorkflowAgentRunner } from "../src/workflow-core";
import { runWorkflow } from "../src/workflow-worker";
import { inspectCheckpoint } from "../src/workflow-checkpoint";
vi.mock("../src/workflow-core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/workflow-core")>()),
  MAX_TOTAL_AGENTS: 2,
}));
it("counts interrupted attempts and schema retries against one lifetime limit", async () => {
  const checkpoint = {
    root: mkdtempSync(join(tmpdir(), "cap-")),
    sessionId: "same",
    runId: "limit",
    model: "test",
  };
  try {
    const script =
      'export const meta={name:"limit",description:"limit"};\nreturn await agent("test",{id:"a",isolation:"in-process",schema:{type:"object"}});';
    const runAgent = vi
      .fn()
      .mockResolvedValueOnce({ output: "bad", isError: false })
      .mockRejectedValueOnce(new Error("interrupted"))
      .mockResolvedValue({ output: "{}", isError: false });
    const run = () => runWorkflow(script, { checkpoint, runAgent });
    await expect(run()).rejects.toThrow("interrupted");
    await expect(run()).rejects.toThrow("2-agent lifetime cap");
    expect(runAgent).toHaveBeenCalledTimes(2);
    expect(inspectCheckpoint(checkpoint, process.cwd())?.usage.attempts).toBe(
      2,
    );
  } finally {
    rmSync(checkpoint.root, { recursive: true, force: true });
  }
});

it.each([
  [
    "sequential",
    'for (const id of ["a","b","c"]) await agent(id,{id,isolation:"in-process"});',
  ],
  [
    "parallel",
    'await Promise.all(["a","b","c"].map(id=>agent(id,{id,isolation:"in-process"})));',
  ],
  [
    "schema retries",
    'await agent("a",{id:"a",isolation:"in-process",schema:{type:"object"}});',
  ],
])("enforces the cap inside a single claim: %s", async (_, body) => {
  const checkpoint = {
    root: mkdtempSync(join(tmpdir(), "cap-")),
    sessionId: "same",
    runId: "limit",
    model: "test",
  };
  try {
    const script =
      'export const meta={name:"limit",description:"limit"};\n' + body;
    const runAgent = vi.fn(async () => ({
      output: "bad",
      isError: false as const,
      usage: {
        input: 1,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
        turns: 1,
      },
    }));
    for (const runEpoch of [1, 2]) {
      await expect(
        runWorkflow(script, { checkpoint, runAgent, concurrency: 3 }),
      ).rejects.toThrow("2-agent lifetime cap");
      expect(runAgent).toHaveBeenCalledTimes(2);
      expect(inspectCheckpoint(checkpoint, process.cwd())).toMatchObject({
        runEpoch,
        usage: { attempts: 2 },
      });
    }
  } finally {
    rmSync(checkpoint.root, { recursive: true, force: true });
  }
});

it("adopts the second dispatch at the limit without charging a third attempt", async () => {
  const root = mkdtempSync(join(tmpdir(), "cap-"));
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", root);
  try {
    const checkpoint = {
      root,
      sessionId: "same",
      runId: "limit",
      model: "test",
    };
    const script =
      'export const meta={name:"limit",description:"limit"};\nreturn await agent("a",{id:"a",isolation:"process"});';
    const parent = join(root, "subagentura", "repo-abcdef");
    const childId = "0123456789abcdef";
    const art = artifactPath(join(parent, "artifacts"), childId);
    mkdirSync(art.dir, { recursive: true });
    const runAgent = vi
      .fn<WorkflowAgentRunner>()
      .mockRejectedValueOnce(new Error("interrupted"))
      .mockImplementationOnce(async ({ processJournal }) => {
        const nonce = processJournal!.intent({
          childId,
          artifactDir: art.dir,
          sessionFile: join(parent, "test-" + childId + ".jsonl"),
        });
        processJournal!.assigned({ mux: "tmux", paneId: "%1" });
        processJournal!.submit();
        writeFileSync(
          join(art.dir, ".workflow-started"),
          nonce + " " + process.pid + " fixture\n",
        );
        throw new Error("lost parent");
      });
    const run = () => runWorkflow(script, { checkpoint, runAgent });
    await expect(run()).rejects.toThrow("interrupted");
    await expect(run()).rejects.toThrow("lost parent");
    appendEvent(art, {
      version: 2,
      eventId: "start",
      turnId: "turn",
      ts: 1,
      type: "turn_started",
      status: "running",
    });
    appendCompletionEvent(art, {
      turnId: "turn",
      outcome: "done",
      source: "agent_settled",
      capturedOutput: "saved",
    });
    expect(await run()).toMatchObject({
      result: "saved",
      usage: { attempts: 2 },
    });
    expect(runAgent).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
