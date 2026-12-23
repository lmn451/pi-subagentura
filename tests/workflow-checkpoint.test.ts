import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runWorkflow } from "../src/workflow-worker";
import { openCheckpoint } from "../src/workflow-checkpoint";

const checkpoint = {
  runId: "review",
  sessionId: "session",
  model: "test/model",
  root: "",
};
const header = 'export const meta = { name: "review", description: "test" };\n';
const first = 'agent("review", {id:"one",isolation:"in-process"})';
const script =
  header +
  "const a=await " +
  first +
  '; const b=await agent(a,{id:"two",isolation:"in-process"});return [a,b,budget.spent()];';
function answer(output: string) {
  return {
    output,
    model: "test/model",
    isError: false as const,
    usage: {
      input: 1,
      output: 3,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
      turns: 1,
    },
  };
}
beforeEach(() => {
  checkpoint.root = mkdtempSync(join(tmpdir(), "workflow-checkpoint-"));
});
afterEach(() => {
  rmSync(checkpoint.root, { recursive: true, force: true });
});

it("replays committed text and usage but retries an interrupted operation", async () => {
  const runAgent = vi
    .fn()
    .mockResolvedValueOnce(answer("first"))
    .mockRejectedValueOnce(new Error("interrupted"))
    .mockResolvedValueOnce(answer("second"));
  const run = () => runWorkflow(script, { checkpoint, runAgent });
  await expect(run()).rejects.toThrow("interrupted");
  expect(await run()).toMatchObject({
    result: ["first", "second", 6],
    agentsSpawned: 2,
    usage: { output: 6, turns: 2 },
  });
  expect((await run()).result).toEqual(["first", "second", 6]);
  expect(runAgent).toHaveBeenCalledTimes(3);
});
it("does not charge twice for a duplicate operation", async () => {
  const runAgent = vi.fn(async () => answer("ok"));
  const result = await runWorkflow(
    header + "return [await " + first + ",await " + first + ",budget.spent()];",
    { checkpoint, runAgent },
  );
  expect(result.result).toEqual(["ok", "ok", 3]);
  expect(runAgent).toHaveBeenCalledTimes(1);
});
it("rejects changed inputs before dispatch and scopes results to one session", async () => {
  const runAgent = vi.fn(async () => answer("ok"));
  const run = (sessionId: string, args = 1) =>
    runWorkflow(script, {
      checkpoint: { ...checkpoint, sessionId },
      args,
      runAgent,
    });
  await run("a");
  await expect(run("a", 2)).rejects.toThrow("replay_diverged");
  expect(runAgent).toHaveBeenCalledTimes(2);
  await run("b");
  expect(runAgent).toHaveBeenCalledTimes(4);
});
it("rejects simultaneous owners and corrupted history", async () => {
  const open = () =>
    openCheckpoint(checkpoint, process.cwd(), script, undefined, 10);
  const active = open();
  expect(open).toThrow("already in use");
  active.close();
  const base = join(checkpoint.root, "workflow-checkpoints");
  writeFileSync(join(base, readdirSync(base)[0], "00000000.json"), "[]");
  expect(open).toThrow("replay_diverged");
});
it.each(['agent("a")', 'agent("a",{id:"a"})', 'workflow("child")'])(
  "rejects unsupported calls: %s",
  async (call) => {
    const runAgent = vi.fn();
    await expect(
      runWorkflow(header + "return await " + call + ";", {
        checkpoint,
        runAgent,
      }),
    ).rejects.toThrow(/checkpoint/i);
    expect(runAgent).not.toHaveBeenCalled();
  },
);
it("stops overlapping calls before a second dispatch", async () => {
  const runAgent = vi.fn(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
    return answer("ok");
  });
  await expect(
    runWorkflow(
      header + "return await Promise.all([" + first + "," + first + "]);",
      { checkpoint, runAgent },
    ),
  ).rejects.toThrow("sequential");
  expect(runAgent).toHaveBeenCalledTimes(1);
});
