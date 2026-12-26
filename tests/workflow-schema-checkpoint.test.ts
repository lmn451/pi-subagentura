import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { runWorkflow } from "../src/workflow-worker";
import { inspectCheckpoint } from "../src/workflow-checkpoint";
import { SCHEMA_RETRIES, type WorkflowAgentRunner } from "../src/workflow-core";
const checkpoint = {
  root: "",
  runId: "structured",
  sessionId: "same",
  model: "test",
};
const header = 'export const meta={name:"structured",description:"schema"};\n';
const schema = {
  type: "object",
  properties: { n: { type: "number" } },
  required: ["n"],
};
const call = (isolation = "in-process") =>
  'agent("test",{id:"a",isolation:' +
  JSON.stringify(isolation) +
  ",schema:" +
  JSON.stringify(schema) +
  "})";
const body = header + "return [await " + call() + ",budget.spent()];";
const answer = (output: string) => ({
  isError: false as const,
  output,
  usage: {
    input: 1,
    output: 3,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    turns: 1,
  },
});
const native = (value: unknown) => ({
  ...answer("not JSON"),
  workflowStructuredOutput: { called: true, value },
});
beforeEach(() => {
  checkpoint.root = mkdtempSync(join(tmpdir(), "schema-replay-"));
});
afterEach(() => rmSync(checkpoint.root, { recursive: true, force: true }));
const run = (runAgent: WorkflowAgentRunner, script = body) =>
  runWorkflow(script, { checkpoint, runAgent });
it.each(["in-process", "process"])(
  "replays the validated %s result and retry usage",
  async (mode) => {
    const runner = vi
      .fn<WorkflowAgentRunner>()
      .mockResolvedValueOnce(
        mode === "process" ? answer("not JSON") : native({ n: false }),
      )
      .mockResolvedValueOnce(
        mode === "process" ? answer('{"n":4}') : native({ n: 4 }),
      );
    const script = header + "return [await " + call(mode) + ",budget.spent()];";
    for (let i = 0; i < 2; i++)
      expect(await run(runner, script)).toMatchObject({
        result: [{ n: 4 }, 6],
        agentsSpawned: 2,
        errorCount: 0,
        usage: { output: 6, turns: 2, attempts: 2, completeness: "exact" },
      });
    expect(runner).toHaveBeenCalledTimes(2);
    expect(runner.mock.calls[1][0].prompt).toMatch(/previous response/);
  },
);
it("resumes only the remaining validation attempts after interruption", async () => {
  const runner = vi
    .fn<WorkflowAgentRunner>()
    .mockResolvedValueOnce(native({}))
    .mockRejectedValueOnce(new Error("interrupted"))
    .mockResolvedValue(native({}));
  await expect(run(runner)).rejects.toThrow("interrupted");
  expect(inspectCheckpoint(checkpoint, process.cwd())?.usage).toMatchObject({
    output: 3,
    attempts: 2,
    completeness: "lower_bound",
  });
  for (let i = 0; i < 2; i++)
    expect(await run(runner)).toMatchObject({
      result: [null, 9],
      errorCount: 1,
      usage: { output: 9, attempts: 4, completeness: "lower_bound" },
    });
  expect(runner.mock.calls[2][0].prompt).toBe(runner.mock.calls[1][0].prompt);
  expect(runner).toHaveBeenCalledTimes(SCHEMA_RETRIES + 1);
});
it("returns null once when validation is exhausted, with no extra dispatch on replay", async () => {
  const runner = vi.fn(async () => ({
    ...answer('{"n":2}'),
    workflowStructuredOutput: { called: false, value: undefined },
  }));
  for (let i = 0; i < 2; i++)
    expect(await run(runner)).toMatchObject({
      result: [null, 9],
      agentsSpawned: SCHEMA_RETRIES,
      errorCount: 1,
      usage: { attempts: SCHEMA_RETRIES, output: 9 },
    });
  expect(runner).toHaveBeenCalledTimes(SCHEMA_RETRIES);
});
it("decodes joined responses as objects, not strings, with one charge", async () => {
  const runner = vi.fn(async () => native({ n: 42 }));
  const script =
    header +
    "const f=()=>" +
    call() +
    ";return [await Promise.all([f(),f()]),await f(),budget.spent()];";
  for (let i = 0; i < 2; i++)
    expect((await run(runner, script)).result).toEqual([
      [{ n: 42 }, { n: 42 }],
      { n: 42 },
      3,
    ]);
  expect(runner).toHaveBeenCalledTimes(1);
});
it("does not reuse a response when a caller changes the schema under an ID", async () => {
  const runner = vi.fn(async () => native({ n: 1 }));
  const script =
    header +
    "await " +
    call() +
    ";return await " +
    call().replace("number", "string") +
    ";";
  await expect(run(runner, script)).rejects.toThrow(
    /replay_diverged|duplicate_operation_id/,
  );
  expect(runner).toHaveBeenCalledTimes(1);
});
it("rejects an unsupported schema before any attempt", async () => {
  const runner = vi.fn();
  await expect(
    run(runner, body.replace('"number"', '"bogus"')),
  ).rejects.toThrow(/Invalid workflow schema/);
  expect(runner).not.toHaveBeenCalled();
});

it("shares a schema when object keys appear in a different order", async () => {
  const runner = vi.fn(async () => native({ n: 7 }));
  const reordered = {
    required: schema.required,
    properties: schema.properties,
    type: schema.type,
  };
  const script =
    header +
    "return await Promise.all([" +
    call() +
    "," +
    call().replace(JSON.stringify(schema), JSON.stringify(reordered)) +
    "]);";
  expect((await run(runner, script)).result).toEqual([{ n: 7 }, { n: 7 }]);
  expect(runner).toHaveBeenCalledOnce();
});
it("uses the saved child definition and returns a structured value after replay", async () => {
  const runner = vi
    .fn<WorkflowAgentRunner>()
    .mockResolvedValueOnce(native({}))
    .mockResolvedValue(native({ n: 7 }));
  const loadWorkflow = vi.fn(() => body);
  for (let i = 0; i < 2; i++)
    expect(
      (
        await runWorkflow(
          header + 'return await workflow("child",null,{id:"nested"});',
          { checkpoint, runAgent: runner, loadWorkflow },
        )
      ).result,
    ).toEqual([{ n: 7 }, 6]);
  expect(loadWorkflow).toHaveBeenCalledOnce();
  expect(runner).toHaveBeenCalledTimes(2);
});
it("charges a rejected response before the next budget check", async () => {
  const runner = vi.fn(async () => native({}));
  for (let i = 0; i < 2; i++)
    await expect(
      runWorkflow(body, { checkpoint, runAgent: runner, budgetTotal: 3 }),
    ).rejects.toThrow("budget exhausted");
  expect(runner).toHaveBeenCalledOnce();
  expect(inspectCheckpoint(checkpoint, process.cwd())?.usage).toMatchObject({
    attempts: 1,
    output: 3,
  });
});
it("replays a structured race and preserves the response order", async () => {
  const script =
    header +
    "const one=" +
    call() +
    ';const two=agent("text",{id:"b",isolation:"in-process"});const winner=await Promise.race([one,two]);return [winner,await one,await two,budget.spent()];';
  let tries = 0;
  const runner = vi.fn<WorkflowAgentRunner>(async (req) => {
    if (!req.schema) return answer("text first");
    if (!tries++) return native({});
    await new Promise((resolve) => setTimeout(resolve, 50));
    return native({ n: 1 });
  });
  for (let i = 0; i < 2; i++)
    expect((await run(runner, script)).result).toEqual([
      "text first",
      { n: 1 },
      "text first",
      9,
    ]);
  expect(runner).toHaveBeenCalledTimes(3);
});
