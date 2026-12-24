import { createHash } from "node:crypto";
import {
  readFileSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_WORKFLOW_OUTPUT_BUDGET } from "../src/workflow-core";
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
const parallel =
  header +
  `
const order=[];
const calls=['slow','fast'].map(id=>agent(id,{id,isolation:'in-process'}).then(value=>{order.push(value);return value}));
const winner=await Promise.race(calls);
const spent=budget.spent();
await Promise.all(calls);
return [winner, order, spent, budget.spent()];`;

it("replays race winners, mutation order and token deltas without dispatch", async () => {
  const runAgent = vi.fn(async ({ prompt }: { prompt: string }) => {
    if (prompt === "slow")
      await new Promise((resolve) => setTimeout(resolve, 60));
    return answer(prompt);
  });
  const run = () =>
    runWorkflow(parallel, { checkpoint, runAgent, concurrency: 2 });
  const expected = {
    result: ["fast", ["fast", "slow"], 3, 6],
    agentsSpawned: 2,
    usage: { turns: 2, output: 6 },
  };
  expect(await run()).toMatchObject(expected);
  expect(await run()).toMatchObject(expected);
  expect(runAgent).toHaveBeenCalledTimes(2);
});

it("retries only the unfinished branch after replaying the winner", async () => {
  const runAgent = vi.fn(async ({ prompt }: { prompt: string }) => {
    if (prompt === "slow") {
      await new Promise((resolve) => setTimeout(resolve, 60));
      throw new Error("interrupted");
    }
    return answer(prompt);
  });
  await expect(
    runWorkflow(parallel, { checkpoint, runAgent, concurrency: 2 }),
  ).rejects.toThrow("interrupted");
  const retry = vi.fn(async ({ prompt }: { prompt: string }) => answer(prompt));
  expect(
    (await runWorkflow(parallel, { checkpoint, runAgent: retry })).result,
  ).toEqual(["fast", ["fast", "slow"], 3, 6]);
  expect(retry).toHaveBeenCalledTimes(1);
  expect(retry.mock.calls[0][0].prompt).toBe("slow");
});

it("joins in-flight duplicates without double charging", async () => {
  const runAgent = vi.fn(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
    return answer("ok");
  });
  const script =
    header + "return await Promise.all([" + first + "," + first + "]);";
  for (let i = 0; i < 2; i++)
    expect(await runWorkflow(script, { checkpoint, runAgent })).toMatchObject({
      result: ["ok", "ok"],
      agentsSpawned: 1,
      tokensSpent: 3,
    });
  expect(runAgent).toHaveBeenCalledTimes(1);
});

it("rejects conflicting requests for the same ID", async () => {
  const runAgent = vi.fn(async () => answer("ok"));
  const script =
    header +
    "return await Promise.all([" +
    first +
    "," +
    first.replace("review", "changed") +
    "]);";
  await expect(runWorkflow(script, { checkpoint, runAgent })).rejects.toThrow(
    /duplicate_operation_id|replay_diverged/,
  );
  expect(runAgent).toHaveBeenCalledTimes(1);
});

it("holds the claim until an abort-resistant runner settles", async () => {
  const controller = new AbortController();
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runAgent = vi.fn(async () => {
    controller.abort();
    await blocked;
    return answer("late");
  });
  const run = () =>
    runWorkflow(script, { checkpoint, runAgent, signal: controller.signal });
  await expect(run()).rejects.toThrow();
  try {
    await expect(
      runWorkflow(script, {
        checkpoint,
        runAgent: async () => answer("unexpected"),
      }),
    ).rejects.toThrow("already in use");
  } finally {
    release();
  }
  await new Promise((resolve) => setImmediate(resolve));
  expect(
    (
      await runWorkflow(script, {
        checkpoint,
        runAgent: async () => answer("ok"),
      })
    ).result,
  ).toEqual(["ok", "ok", 9]);
});

it("bounds replay when the next historical dispatch never arrives", async () => {
  const open = () =>
    openCheckpoint(
      checkpoint,
      process.cwd(),
      parallel,
      undefined,
      DEFAULT_WORKFLOW_OUTPUT_BUDGET,
    );
  const firstRun = open();
  await firstRun.begin("slow", { id: "slow", isolation: "in-process" });
  await firstRun.begin("fast", { id: "fast", isolation: "in-process" });
  firstRun.close();
  const active = open();
  vi.useFakeTimers();
  try {
    const pending = active.begin("slow", {
      id: "slow",
      isolation: "in-process",
    });
    const rejected = expect(pending).rejects.toThrow("replay_diverged");
    await vi.advanceTimersByTimeAsync(5001);
    await rejected;
  } finally {
    active.close();
    vi.useRealTimers();
  }
});

it("preserves a dispatch made by the winning branch before a later completion", async () => {
  const body =
    header +
    `
 const order=[];
 const call=id=>agent(id,{id,isolation:'in-process'}).then(x=>{order.push(x);return x});
 const a=call('a');const b=call('b');
 const winner=await Promise.race([a,b]);
 const c=call('after-'+winner);
 await Promise.all([a,b,c]);return order;
 `;
  let release!: () => void;
  const slow = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runAgent = vi.fn(async ({ prompt }: { prompt: string }) => {
    if (prompt === "a") await slow;
    if (prompt === "after-b") setImmediate(release);
    return answer(prompt);
  });
  const run = () => runWorkflow(body, { checkpoint, runAgent, concurrency: 3 });
  expect((await run()).result).toEqual(["b", "after-b", "a"]);
  expect((await run()).result).toEqual(["b", "after-b", "a"]);
  expect(runAgent).toHaveBeenCalledTimes(3);
});

it.each(["a,a,b", "a,b,a"])(
  "keeps joined callback order for %s",
  async (ids) => {
    const body =
      header +
      `const order=[];
 await Promise.all('${ids}'.split(',').map((id,index)=>agent(id,{id,isolation:'in-process'}).then(()=>order.push(index))));
 return await agent(order.join(','),{id:'summary',isolation:'in-process'});`;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runAgent = vi.fn(async ({ prompt }: { prompt: string }) => {
      if (prompt === "b") setImmediate(release);
      await gate;
      return answer(prompt);
    });
    const run = () =>
      runWorkflow(body, { checkpoint, runAgent, concurrency: 2 });
    const original = await run();
    expect((await run()).result).toEqual(original.result);
    expect(runAgent).toHaveBeenCalledTimes(3);
  },
);

it("counts each failed attempt once and preserves the minimum through replay", async () => {
  const runAgent = vi
    .fn()
    .mockRejectedValueOnce(
      Object.assign(new Error("interrupted"), { usage: answer("").usage }),
    )
    .mockResolvedValue(answer("ok"));
  const run = () => runWorkflow(script, { checkpoint, runAgent });
  await expect(run()).rejects.toMatchObject({
    usage: { output: 3, completeness: "lower_bound", attempts: 1 },
  });
  for (let i = 0; i < 2; i++)
    expect(await run()).toMatchObject({
      result: ["ok", "ok", 9],
      tokensSpent: 9,
      usage: { output: 9, turns: 3, attempts: 3, completeness: "lower_bound" },
    });
  expect(runAgent).toHaveBeenCalledTimes(3);
});

it("reports exact totals for completed calls and no new attempts on replay", async () => {
  const runAgent = vi.fn(async () => answer("ok"));
  for (let i = 0; i < 2; i++)
    expect(
      (await runWorkflow(script, { checkpoint, runAgent })).usage,
    ).toMatchObject({ attempts: 2, completeness: "exact", output: 6 });
  expect(runAgent).toHaveBeenCalledTimes(2);
});

it("keeps the last live observation once across an interrupted dispatch", async () => {
  const open = () =>
    openCheckpoint(
      checkpoint,
      process.cwd(),
      script,
      undefined,
      DEFAULT_WORKFLOW_OUTPUT_BUDGET,
    );
  const original = open();
  const opts = { id: "one", isolation: "in-process" as const };
  await original.begin("review", opts);
  const active = original.dispatch("one");
  const usage = {
    input: 1,
    output: 1,
    totalTokens: 2,
    cacheRead: 0,
    cacheWrite: 0,
    costUsd: 0,
    turns: 1,
  };
  active.observe(usage);
  active.observe({ ...usage, output: 2, totalTokens: 3 });
  original.close();
  const runAgent = vi.fn(async () => answer("ok"));
  for (let i = 0; i < 2; i++)
    expect(await runWorkflow(script, { checkpoint, runAgent })).toMatchObject({
      usage: { output: 8, turns: 3, attempts: 3, completeness: "lower_bound" },
      tokensSpent: 8,
    });
  expect(runAgent).toHaveBeenCalledTimes(2);
});

it("does not dispatch a retry when the failed attempt used the budget", async () => {
  const runAgent = vi
    .fn()
    .mockRejectedValue(
      Object.assign(new Error("interrupted"), { usage: answer("").usage }),
    );
  const run = () =>
    runWorkflow(script, { checkpoint, runAgent, budgetTotal: 3 });
  await expect(run()).rejects.toThrow("interrupted");
  await expect(run()).rejects.toThrow("budget exhausted");
  expect(runAgent).toHaveBeenCalledTimes(1);
});

function acquire() {
  return openCheckpoint(checkpoint, process.cwd(), script, undefined, 10);
}
function replaceClaim(change: (claim: Record<string, unknown>) => void) {
  const base = join(checkpoint.root, "workflow-checkpoints");
  const path = join(base, readdirSync(base)[0], "00000000.json");
  const [claim] = JSON.parse(readFileSync(path, "utf8"));
  change(claim);
  const hash = (value: unknown) =>
    createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const definition = hash([1, script, true, undefined, 10, checkpoint.model]);
  writeFileSync(path, JSON.stringify([claim, hash([definition, claim])]));
}

it("fences closed handles and advances the epoch on every claim", async () => {
  const old = acquire();
  expect(old.runEpoch).toBe(1);
  const opts = { id: "one", isolation: "in-process" as const };
  await old.begin("review", opts);
  const attempt = old.dispatch("one");
  old.close();
  expect(() => old.begin("later", { ...opts, id: "later" })).toThrow("closed");
  const current = acquire();
  expect(current.runEpoch).toBe(2);
  old.close();
  attempt.fail();
  expect(acquire).toThrow("already in use");
  current.close();
  const third = acquire();
  expect(third.runEpoch).toBe(3);
  third.close();
});

it.runIf(["darwin", "linux"].includes(process.platform))(
  "recovers when a live PID has a different start identity",
  () => {
    acquire();
    replaceClaim((claim) => {
      expect(claim.processStart).toMatch(/^[a-f0-9]{64}$/);
      claim.processStart = "0".repeat(64);
    });
    const current = acquire();
    expect(current.runEpoch).toBe(2);
    expect(acquire).toThrow("already in use");
    current.close();
  },
);

it("does not reclaim a live PID from a legacy checkpoint", () => {
  acquire();
  replaceClaim((claim) => {
    delete claim.processStart;
    delete claim.runEpoch;
  });
  expect(acquire).toThrow("already in use");
});

it("rejects an epoch gap even with a valid record hash", () => {
  acquire();
  replaceClaim((claim) => {
    claim.runEpoch = 2;
  });
  expect(acquire).toThrow("replay_diverged");
});

it("settles pending replay when the checkpoint closes", async () => {
  const opts = { id: "first", isolation: "in-process" as const };
  const old = acquire();
  await old.begin("one", opts);
  await old.begin("two", { ...opts, id: "second" });
  old.close();
  const current = acquire();
  const pending = current.begin("one", opts);
  current.close();
  await expect(pending).rejects.toThrow("closed");
  const next = acquire();
  expect(next.runEpoch).toBe(3);
  next.close();
});
