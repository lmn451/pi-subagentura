import { openCheckpoint } from "../src/workflow-checkpoint";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWorkflow } from "../src/workflow-worker";
const checkpoint = {
  runId: "nested",
  sessionId: "session",
  model: "m",
  root: "",
};
const header = 'export const meta={name:"test",description:"test"};\n';
const child =
  header + 'return await agent(args,{id:"work",isolation:"in-process"});';
const root =
  header +
  'const a=await workflow("saved","first",{id:"left"});const b=await workflow("saved","second",{id:"right"});return [a,b,budget.spent()];';
const answer = (output: string) => ({
  output,
  isError: false as const,
  usage: {
    input: 1,
    output: 2,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    turns: 1,
  },
});
beforeEach(() => {
  checkpoint.root = mkdtempSync(join(tmpdir(), "nested-checkpoint-"));
});
afterEach(() => rmSync(checkpoint.root, { recursive: true, force: true }));
it("pins the saved script once and scopes repeated local ids to the child call", async () => {
  const loadWorkflow = vi
    .fn()
    .mockReturnValueOnce(child)
    .mockReturnValue(header + 'return "changed";');
  const runAgent = vi
    .fn()
    .mockResolvedValueOnce(answer("A"))
    .mockRejectedValueOnce(new Error("lost"))
    .mockResolvedValueOnce(answer("B"));
  const run = () => runWorkflow(root, { checkpoint, loadWorkflow, runAgent });
  await expect(run()).rejects.toThrow("lost");
  for (let i = 0; i < 2; i++)
    expect(await run()).toMatchObject({
      result: ["A", "B", 4],
      agentsSpawned: 2,
      usage: { attempts: 3, output: 4 },
    });
  expect(loadWorkflow).toHaveBeenCalledTimes(1);
  expect(runAgent).toHaveBeenCalledTimes(3);
});
it("shares identical invocations, not another root agent with the same local id", async () => {
  const runAgent = vi.fn(async ({ prompt }: { prompt: string }) =>
    answer(prompt),
  );
  const body =
    header +
    'const f=()=>workflow("saved","nested",{id:"same"});return await Promise.all([f(),f(),agent("root",{id:"work",isolation:"in-process"})]);';
  for (let i = 0; i < 2; i++)
    expect(
      (
        await runWorkflow(body, {
          checkpoint,
          runAgent,
          loadWorkflow: () => child,
        })
      ).result,
    ).toEqual(["nested", "nested", "root"]);
  expect(runAgent).toHaveBeenCalledTimes(2);
});
it("rejects different inputs for the same nested ID", async () => {
  const body =
    header +
    'await workflow("saved",1,{id:"same"});return await workflow("saved",2,{id:"same"});';
  await expect(
    runWorkflow(body, {
      checkpoint,
      loadWorkflow: () => header + "return args;",
      runAgent: vi.fn(),
    }),
  ).rejects.toThrow(/duplicate_operation_id/);
});
it("replays parallel child completions and downstream inputs in observed order", async () => {
  const body =
    header +
    `const order=[];const calls=['slow','fast'].map(id=>workflow('saved',id,{id}).then(x=>{order.push(x);return x}));const winner=await Promise.race(calls);await Promise.all(calls);return [winner,order,await agent(order.join(','),{id:'work',isolation:'in-process'})];`;
  const runAgent = vi.fn(async ({ prompt }: { prompt: string }) => {
    if (prompt === "slow") await new Promise((r) => setTimeout(r, 70));
    return answer(prompt);
  });
  for (let i = 0; i < 2; i++)
    expect(
      (
        await runWorkflow(body, {
          checkpoint,
          runAgent,
          loadWorkflow: () => child,
          concurrency: 2,
        })
      ).result,
    ).toEqual(["fast", ["fast", "slow"], "fast,slow"]);
  expect(runAgent).toHaveBeenCalledTimes(3);
});

it("replays joined child calls and unawaited child work without charging again", async () => {
  const script =
    header +
    'const f=()=>agent("job",{id:"local",isolation:"in-process"});return await Promise.all([f(),f()]);';
  const body = header + 'workflow("saved",null,{id:"left"});return "done";';
  const runAgent = vi.fn(async () => answer("yes"));
  for (let i = 0; i < 2; i++)
    expect(
      await runWorkflow(body, {
        checkpoint,
        loadWorkflow: () => script,
        runAgent,
      }),
    ).toMatchObject({
      result: "done",
      agentsSpawned: 1,
      usage: { attempts: 1 },
    });
  expect(runAgent).toHaveBeenCalledTimes(1);
});
it("rejects invalid child IDs and non-JSON input before loading", async () => {
  const loadWorkflow = vi.fn(() => child);
  for (const args of ['null,{id:"bad/id"}', '{v:NaN},{id:"ok"}']) {
    await expect(
      runWorkflow(header + 'return await workflow("saved",' + args + ");", {
        checkpoint: {
          ...checkpoint,
          runId: args.startsWith("null") ? "one" : "two",
        },
        runAgent: vi.fn(),
        loadWorkflow,
      }),
    ).rejects.toThrow(/Checkpoint/);
  }
  expect(loadWorkflow).not.toHaveBeenCalled();
});

it("checks entry identity even when path and arguments match", () => {
  const open = () =>
    openCheckpoint(checkpoint, process.cwd(), root, undefined, 100);
  const first = open();
  first.boundary("enter:left", "same-request");
  first.close();
  const next = open();
  try {
    expect(() => next.boundary("enter:right", "same-request")).toThrow(
      "replay_diverged",
    );
  } finally {
    next.close();
  }
});
it("keeps agent slots aligned around a child that issues no calls", async () => {
  const script =
    header +
    'const x=await workflow("saved",{a:1},{id:"one"});return await agent(String(x.a),{id:"after",isolation:"in-process"});';
  const runAgent = vi.fn(async () => answer("ok"));
  const loadWorkflow = vi.fn(() => header + "return args;");
  for (let i = 0; i < 2; i++)
    expect(
      (await runWorkflow(script, { checkpoint, runAgent, loadWorkflow }))
        .result,
    ).toBe("ok");
  expect(runAgent).toHaveBeenCalledTimes(1);
  expect(loadWorkflow).toHaveBeenCalledTimes(1);
});

it("joins equivalent nested objects without changing the first child input order", async () => {
  const body =
    header +
    'const f=(args)=>workflow("saved",args,{id:"one"});return await Promise.all([f({z:[{b:2,a:1}],a:0}),f({a:0,z:[{a:1,b:2}]})]);';
  const runAgent = vi.fn(async ({ prompt }: { prompt: string }) =>
    answer(prompt),
  );
  const loadWorkflow = vi.fn(
    () =>
      header +
      'return await agent(JSON.stringify(args),{id:"work",isolation:"in-process"});',
  );
  const original = '{"z":[{"b":2,"a":1}],"a":0}';
  for (let i = 0; i < 2; i++)
    expect(
      (await runWorkflow(body, { checkpoint, runAgent, loadWorkflow })).result,
    ).toEqual([original, original]);
  expect(runAgent).toHaveBeenCalledOnce();
  expect(loadWorkflow).toHaveBeenCalledOnce();
});
it("does not collapse reordered nested arrays", async () => {
  const body =
    header +
    'await workflow("saved",[1,2],{id:"one"});return await workflow("saved",[2,1],{id:"one"});';
  await expect(
    runWorkflow(body, {
      checkpoint,
      runAgent: vi.fn(),
      loadWorkflow: () => header + "return args;",
    }),
  ).rejects.toThrow(/duplicate_operation_id/);
});

it("accepts the original input digest only for the matching historical boundary", () => {
  const open = () =>
    openCheckpoint(checkpoint, process.cwd(), root, undefined, 100);
  const first = open();
  first.boundary("enter:left", "original");
  first.close();
  const next = open();
  try {
    expect(() => next.boundary("enter:right", "sorted", "original")).toThrow(
      "replay_diverged",
    );
    expect(() => next.boundary("enter:left", "sorted", "different")).toThrow(
      "replay_diverged",
    );
    next.boundary("enter:left", "sorted", "original");
  } finally {
    next.close();
  }
});
