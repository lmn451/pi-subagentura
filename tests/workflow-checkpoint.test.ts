import { execFileSync } from "node:child_process";
import {
  appendCompletionEvent,
  appendEvent,
  artifactPath,
} from "../src/artifact";
import { createHash, randomUUID } from "node:crypto";
import {
  readFileSync,
  realpathSync,
  mkdtempSync,
  existsSync,
  utimesSync,
  chmodSync,
  truncateSync,
  linkSync,
  readdirSync,
  rmSync,
  symlinkSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  WorkflowAgentRejection,
  DEFAULT_WORKFLOW_OUTPUT_BUDGET,
} from "../src/workflow-core";
import { runWorkflow } from "../src/workflow-worker";
import { inspectCheckpoint, openCheckpoint } from "../src/workflow-checkpoint";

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
  // Rewrite just the initial claim as a pre-v2 fixture, with its original hash seed.
  const [claim] = JSON.parse(readFileSync(path, "utf8").split("\n")[1]);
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

const inspect = (epoch?: number) =>
  inspectCheckpoint(checkpoint, process.cwd(), epoch);
it("reads a terminal result without claiming a run or consuming the result", async () => {
  expect(inspect()).toBeUndefined();
  await runWorkflow(script, { checkpoint, runAgent: async () => answer("ok") });
  const saved = inspect();
  expect(saved).toMatchObject({
    status: "done",
    runEpoch: 1,
    result: '["ok","ok",6]',
    usage: { attempts: 2 },
  });
  expect(inspect()).toEqual(saved);
  expect(inspect(1)).toEqual(saved);
  expect(
    inspectCheckpoint({ ...checkpoint, sessionId: "other" }, process.cwd()),
  ).toBeUndefined();
});
it("cancels only an interrupted run at the observed epoch", () => {
  const first = acquire();
  expect(inspect()?.status).toBe("running");
  expect(() => inspect(1)).toThrow("live");
  first.close();
  expect(inspect()?.status).toBe("interrupted");
  const next = acquire();
  next.close();
  expect(() => inspect(1)).toThrow("stale");
  expect(inspect(2)?.status).toBe("cancelled");
  expect(inspect()).toEqual(inspect(2));
  expect(acquire).toThrow("cancelled");
});
it("refuses damaged history on status and cancellation", () => {
  acquire().close();
  const base = join(checkpoint.root, "workflow-checkpoints");
  writeFileSync(join(base, readdirSync(base)[0], "00000001.json"), "[]");
  expect(() => inspect()).toThrow();
  expect(() => inspect(1)).toThrow();
});

it("checks the original hash after upgrading a legacy checkpoint", () => {
  acquire();
  replaceClaim((claim) => {
    delete claim.definition;
    claim.pid = 2147483647;
  });
  expect(inspect).toThrow("Legacy");
  acquire().close();
  expect(inspect()?.runEpoch).toBe(2);
});

it("persists explicit cancellation while a live runner drains", async () => {
  const controller = new AbortController();
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runAgent = vi.fn(async () => {
    controller.abort({ source: "cancel_subagent", reason: "explicit_cancel" });
    await barrier;
    return answer("late");
  });
  try {
    await expect(
      runWorkflow(script, { checkpoint, runAgent, signal: controller.signal }),
    ).rejects.toThrow();
    expect(inspect()?.status).toBe("cancelled");
  } finally {
    release();
  }
  await new Promise((resolve) => setImmediate(resolve));
  expect(inspect()).toMatchObject({
    status: "cancelled",
    usage: { output: 3, completeness: "lower_bound" },
  });
  await expect(runWorkflow(script, { checkpoint, runAgent })).rejects.toThrow(
    "cancelled",
  );
  expect(runAgent).toHaveBeenCalledTimes(1);
});
it("leaves session shutdown resumable", async () => {
  const controller = new AbortController();
  const runAgent = vi.fn(async () => {
    controller.abort({
      source: "session_shutdown",
      reason: "session_shutdown",
    });
    return answer("late");
  });
  await expect(
    runWorkflow(script, { checkpoint, runAgent, signal: controller.signal }),
  ).rejects.toThrow();
  expect(inspect()?.status).toBe("interrupted");
});

it("resumes only the interrupted epoch selected by the caller", async () => {
  const runAgent = vi.fn(async () => answer("ok"));
  const resume = (expectedEpoch: number) =>
    runWorkflow(script, {
      checkpoint: { ...checkpoint, expectedEpoch },
      runAgent,
    });
  await expect(resume(1)).rejects.toThrow("stale");
  expect(inspect()).toBeUndefined();
  const open = () =>
    openCheckpoint(
      checkpoint,
      process.cwd(),
      script,
      undefined,
      DEFAULT_WORKFLOW_OUTPUT_BUDGET,
    );
  open().close();
  open().close();
  await expect(resume(1)).rejects.toThrow("stale");
  expect(runAgent).not.toHaveBeenCalled();
  expect((await resume(2)).result).toEqual(["ok", "ok", 6]);
  await expect(resume(3)).rejects.toThrow("terminal");
  expect(inspect()?.runEpoch).toBe(3);
  expect(runAgent).toHaveBeenCalledTimes(2);
});

it("does not cancel an unclaimed run on an already aborted signal", async () => {
  const controller = new AbortController();
  controller.abort({ source: "cancel_subagent", reason: "explicit_cancel" });
  await expect(
    runWorkflow(script, {
      checkpoint,
      signal: controller.signal,
      runAgent: vi.fn(),
    }),
  ).rejects.toThrow("aborted");
  expect(inspect()).toBeUndefined();
});
it("reports a removed working directory as unavailable on inspection", () => {
  expect(
    inspectCheckpoint(checkpoint, join(checkpoint.root, "removed")),
  ).toBeUndefined();
});

it("does not follow a checkpoint directory symlink on read or claim", () => {
  const target = join(checkpoint.root, "target");
  mkdirSync(target);
  symlinkSync(
    target,
    join(checkpoint.root, "workflow-checkpoints"),
    "junction",
  );
  expect(inspect).toThrow(/Unsafe/);
  expect(acquire).toThrow(/Unsafe/);
  expect(readdirSync(target)).toEqual([]);
});
it("reports a lost publication race without replacing the winning record", () => {
  const current = acquire();
  const base = join(checkpoint.root, "workflow-checkpoints");
  const next = join(base, readdirSync(base)[0], "00000001.json");
  writeFileSync(next, "winner");
  expect(() => current.cancel()).toThrow("changed during update");
  expect(readFileSync(next, "utf8")).toBe("winner");
});

const childBody =
  header + 'return await agent("review",{id:"child",isolation:"process"});';
const childOpts = { id: "child", isolation: "process" as const };
function interruptedChild() {
  const open = () =>
    openCheckpoint(
      checkpoint,
      process.cwd(),
      childBody,
      undefined,
      DEFAULT_WORKFLOW_OUTPUT_BUDGET,
    );
  return open();
}
it.each(["intent", "assigned"])(
  "does not relaunch a process with uncertain %s",
  async (stage) => {
    const journal = interruptedChild();
    await journal.begin("review", childOpts);
    const launch = journal.dispatch("child", true).launch!;
    launch.intent({
      childId: "0123456789abcdef",
      artifactDir: "pending",
      sessionFile: "pending",
    });
    if (stage === "assigned") launch.assigned({ paneId: "%1", mux: "tmux" });
    expect(() => launch.fallback()).toThrow("Refusing fallback");
    journal.close();
    expect(inspect()?.processes).toEqual([{ id: "child", stage, attempt: 1 }]);
    const runAgent = vi.fn();
    await expect(
      runWorkflow(childBody, { checkpoint, runAgent }),
    ).rejects.toThrow("unresolved");
    expect(runAgent).not.toHaveBeenCalled();
  },
);
it("records a safe fallback before pane intent and replays it", async () => {
  const runAgent = vi.fn(
    async ({
      processJournal,
    }: Parameters<import("../src/workflow-core").WorkflowAgentRunner>[0]) => {
      processJournal!.fallback();
      return answer("fallback");
    },
  );
  for (let i = 0; i < 2; i++)
    expect(
      (await runWorkflow(childBody, { checkpoint, runAgent })).result,
    ).toBe("fallback");
  expect(inspect()?.processes?.[0].stage).toBe("fallback");
  expect(runAgent).toHaveBeenCalledTimes(1);
});

async function submitted() {
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", checkpoint.root);
  const root = join(checkpoint.root, "subagentura", "repo-abcdef");
  const childId = "0123456789abcdef";
  const art = artifactPath(join(root, "artifacts"), childId);
  mkdirSync(art.dir, { recursive: true });
  const journal = interruptedChild();
  await journal.begin("review", childOpts);
  const launch = journal.dispatch("child", true).launch!;
  const sessionFile = join(
    root,
    "2026-01-01T00-00-00-000Z-" + childId + ".jsonl",
  );
  const nonce = launch.intent({ childId, artifactDir: art.dir, sessionFile });
  launch.assigned({ mux: "tmux", paneId: "%1" });
  launch.submit();
  journal.close();
  const marker = join(art.dir, ".workflow-started");
  const start = execFileSync(
    "/bin/ps",
    ["-p", String(process.pid), "-o", "lstart="],
    { env: { LC_ALL: "C", TZ: "UTC0" }, encoding: "utf8" },
  ).trim();
  writeFileSync(marker, nonce + " " + process.pid + " " + start + "\n");
  appendEvent(art, {
    version: 2,
    eventId: "start",
    turnId: "turn",
    ts: 1,
    type: "turn_started",
    status: "running",
  });
  const complete = () =>
    appendCompletionEvent(art, {
      turnId: "turn",
      outcome: "done",
      source: "agent_settled",
      capturedOutput: "original answer",
    });
  return { art, marker, sessionFile, complete };
}
afterEach(() => vi.unstubAllEnvs());
it.each(["terminal", "live"])(
  "adopts a %s process without launching another agent",
  async (mode) => {
    const child = await submitted();
    if (mode === "terminal") child.complete();
    else setTimeout(child.complete, 180);
    const runAgent = vi.fn();
    const run = () => runWorkflow(childBody, { checkpoint, runAgent });
    expect(await run()).toMatchObject({
      result: "original answer",
      usage: { attempts: 1 },
    });
    expect((await run()).result).toBe("original answer");
    expect(runAgent).not.toHaveBeenCalled();
  },
);
it("rejects a mismatched start proof without relaunch", async () => {
  const child = await submitted();
  child.complete();
  writeFileSync(child.marker, "stale 1");
  const runAgent = vi.fn();
  await expect(
    runWorkflow(childBody, { checkpoint, runAgent }),
  ).rejects.toThrow(/identity/);
  expect(runAgent).not.toHaveBeenCalled();
});
it("rejects evidence for another turn", async () => {
  const child = await submitted();
  child.complete();
  appendEvent(child.art, {
    version: 2,
    eventId: "other",
    turnId: "other",
    ts: 3,
    type: "turn_started",
    status: "running",
  });
  await expect(
    runWorkflow(childBody, { checkpoint, runAgent: vi.fn() }),
  ).rejects.toThrow(/turn/);
});

it("bounds waiting on a reused PID and retains partial usage without another launch", async () => {
  const child = await submitted();
  const [nonce, pid] = readFileSync(child.marker, "utf8").split(" ");
  writeFileSync(child.marker, nonce + " " + pid + " different-start\n");
  writeFileSync(
    child.sessionFile,
    JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        usage: {
          input: 1,
          output: 7,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { total: 0 },
        },
      },
    }) + "\n",
  );
  const runAgent = vi.fn();
  await expect(
    runWorkflow(childBody, { checkpoint, runAgent }),
  ).rejects.toThrow(/unconfirmed/);
  expect(inspect()?.usage).toMatchObject({
    output: 7,
    attempts: 1,
    completeness: "lower_bound",
  });
  writeFileSync(child.sessionFile, "");
  child.complete();
  expect(
    (await runWorkflow(childBody, { checkpoint, runAgent })).usage,
  ).toMatchObject({ output: 7, attempts: 1 });
  expect(runAgent).not.toHaveBeenCalled();
}, 10000);

it("refuses a different initial turn after a second interruption", async () => {
  const child = await submitted();
  const controller = new AbortController();
  const runAgent = vi.fn();
  const pending = runWorkflow(childBody, {
    checkpoint,
    runAgent,
    signal: controller.signal,
  });
  try {
    await vi.waitFor(
      () => expect(inspect()?.processes?.[0].stage).toBe("started"),
      { timeout: 3000 },
    );
  } finally {
    controller.abort();
    await expect(pending).rejects.toThrow();
  }
  writeFileSync(child.art.statusFile, "");
  appendEvent(child.art, {
    version: 2,
    eventId: "second",
    turnId: "different",
    ts: 3,
    type: "turn_started",
    status: "running",
  });
  await expect(
    runWorkflow(childBody, { checkpoint, runAgent }),
  ).rejects.toThrow("turn changed");
  expect(runAgent).not.toHaveBeenCalled();
});

it("merges partial child counters without charging a repeated observation twice", async () => {
  const child = await submitted();
  const original = interruptedChild();
  await original.begin("review", childOpts);
  const attempt = original.dispatch("child", true);
  const partial = {
    input: 8,
    output: 1,
    cacheRead: 4,
    cacheWrite: 0,
    turns: 1,
    costUsd: 0.1,
    costSource: "provider" as const,
    totalTokens: 13,
  };
  attempt.observe(partial);
  attempt.observe(partial);
  attempt.observe({ ...partial, costSource: "unavailable" });
  original.close();
  expect(inspect()?.usage).toMatchObject({ input: 8, output: 1, attempts: 1 });
  writeFileSync(
    child.sessionFile,
    JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        usage: {
          input: 1,
          output: 15,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { total: 0 },
        },
      },
    }) + "\n",
  );
  child.complete();
  const runAgent = vi.fn();
  const run = await runWorkflow(childBody, { checkpoint, runAgent });
  expect(run.usage).toMatchObject({
    input: 8,
    output: 15,
    cacheRead: 4,
    totalTokens: 27,
    costUsd: 0.1,
    costSource: "provider",
    attempts: 1,
    completeness: "lower_bound",
  });
  expect(inspect()?.usage).toEqual(run.usage);
  expect(runAgent).not.toHaveBeenCalled();
});
it("requires a start event before a process completion", async () => {
  const child = await submitted();
  writeFileSync(child.art.statusFile, "");
  child.complete();
  await expect(
    runWorkflow(childBody, { checkpoint, runAgent: vi.fn() }),
  ).rejects.toThrow("Mismatched process turn");
});

it("keeps committed history readable when a lower host limit refuses the next write", async () => {
  const active = acquire();
  const opts = { id: "a", isolation: "in-process" as const };
  await active.begin("first", opts);
  active.dispatch("a");
  const sample = {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    costUsd: 0,
    turns: 1,
  };
  active.commit("a", "x".repeat(5000), sample);
  vi.stubEnv("PI_SUBAGENTURA_CHECKPOINT_MAX_BYTES", "4096");
  expect(() => active.begin("more", { ...opts, id: "b" })).toThrow("oversized");
  active.close();
  expect(inspect()).toMatchObject({ status: "interrupted", runEpoch: 1 });
  expect(acquire).toThrow("oversized");
  vi.stubEnv("PI_SUBAGENTURA_CHECKPOINT_MAX_BYTES", "bad");
  expect(acquire).toThrow("MAX_BYTES");
  vi.stubEnv("PI_SUBAGENTURA_CHECKPOINT_MAX_BYTES", "8192");
  const retry = acquire();
  expect((await retry.begin("first", opts))?.result.value).toHaveLength(5000);
  vi.stubEnv("PI_SUBAGENTURA_CHECKPOINT_MAX_BYTES", "4096");
  retry.cancel();
  retry.close();
  expect(inspect()?.status).toBe("cancelled");
});
it("only a winning writer cleans old private scratch files when the host opts in", () => {
  vi.stubEnv("PI_SUBAGENTURA_CHECKPOINT_TMP_TTL_HOURS", "0");
  const owner = acquire();
  const base = join(checkpoint.root, "workflow-checkpoints");
  const dir = join(base, readdirSync(base)[0]);
  const name = () => join(dir, ".workflow-" + randomUUID() + ".tmp");
  const stale = name(),
    fresh = name(),
    linked = name(),
    symlink = name(),
    other = join(dir, "user.tmp");
  const past = Date.now() / 1000 - 48 * 3600;
  for (const path of [stale, fresh, linked, other]) {
    writeFileSync(path, "test", { mode: 0o600 });
    if (path !== fresh) utimesSync(path, past, past);
  }
  linkSync(linked, join(dir, "linked"));
  symlinkSync(other, symlink);
  owner.close();
  acquire().close();
  expect(existsSync(stale)).toBe(true);
  vi.stubEnv("PI_SUBAGENTURA_CHECKPOINT_TMP_TTL_HOURS", "24");
  expect(inspect()?.runEpoch).toBe(2);
  expect(existsSync(stale)).toBe(true);
  const shared = name(),
    large = name();
  for (const path of [shared, large])
    writeFileSync(path, "test", { mode: 0o600 });
  chmodSync(shared, 0o644);
  truncateSync(large, 4 * 1024 * 1024 + 1);
  for (const path of [shared, large]) utimesSync(path, past, past);
  vi.stubEnv("PI_SUBAGENTURA_CHECKPOINT_MAX_BYTES", "invalid");
  expect(acquire).toThrow("MAX_BYTES");
  expect(existsSync(stale)).toBe(true);
  vi.stubEnv("PI_SUBAGENTURA_CHECKPOINT_MAX_BYTES", "8192");
  const current = acquire();
  expect(existsSync(stale)).toBe(false);
  for (const path of [fresh, linked, symlink, other, shared, large])
    expect(existsSync(path)).toBe(true);
  current.close();
  expect(inspect()?.runEpoch).toBe(3);
});

it("removes at most 32 expired scratch files per claim", () => {
  vi.stubEnv("PI_SUBAGENTURA_CHECKPOINT_TMP_TTL_HOURS", "24");
  acquire().close();
  const base = join(checkpoint.root, "workflow-checkpoints");
  const dir = join(base, readdirSync(base)[0]);
  const past = Date.now() / 1000 - 48 * 3600;
  for (let i = 0; i < 35; i++) {
    const file = join(dir, ".workflow-" + randomUUID() + ".tmp");
    writeFileSync(file, "test", { mode: 0o600 });
    utimesSync(file, past, past);
  }
  const count = () =>
    readdirSync(dir).filter((name) => name.endsWith(".tmp")).length;
  acquire().close();
  expect(count()).toBe(3);
  acquire().close();
  expect(count()).toBe(0);
  expect(inspect()?.runEpoch).toBe(3);
});

it.each(["error", "cancelled"] as const)(
  "replays a returned %s once for joined and repeated callers",
  async (outcome) => {
    const runAgent = vi.fn(async () => ({
      ...answer("private"),
      ...(outcome === "cancelled"
        ? { cancelled: true as const }
        : {
            model: undefined,
            isError: true as const,
            errorMessage: "private",
          }),
    }));
    const body =
      header +
      "const f=()=>" +
      first +
      "; return [await Promise.all([f(),f()]),await f(),budget.spent()];";
    for (let i = 0; i < 2; i++)
      expect(await runWorkflow(body, { checkpoint, runAgent })).toMatchObject({
        result: [[null, null], null, 3],
        agentsSpawned: 1,
        errorCount: outcome === "error" ? 1 : 0,
        ...(outcome === "cancelled" ? { cancelledCount: 1 } : {}),
        usage: { output: 3, attempts: 1 },
      });
    expect(runAgent).toHaveBeenCalledOnce();
  },
);
it("does not retry a returned error as invalid structured output after restart", async () => {
  const body =
    header +
    'const value=await agent("test",{id:"test",isolation:"in-process",schema:{type:"object"}});return [value,await ' +
    first +
    ",budget.spent()];";
  const runAgent = vi
    .fn()
    .mockResolvedValueOnce({ ...answer(""), isError: true })
    .mockRejectedValueOnce(new Error("interrupted"))
    .mockResolvedValue(answer("ok"));
  const run = () => runWorkflow(body, { checkpoint, runAgent });
  await expect(run()).rejects.toThrow("interrupted");
  for (let i = 0; i < 2; i++)
    expect(await run()).toMatchObject({
      result: [null, "ok", 6],
      errorCount: 1,
      usage: { attempts: 3 },
    });
  expect(runAgent).toHaveBeenCalledTimes(3);
});
it.each(["error", "cancelled"] as const)(
  "adopts a verified %s completion without a relaunch",
  async (outcome) => {
    const { art } = await submitted();
    appendCompletionEvent(art, {
      turnId: "turn",
      outcome,
      source: "agent_settled",
    });
    const runAgent = vi.fn();
    for (let i = 0; i < 2; i++)
      expect(
        await runWorkflow(childBody, { checkpoint, runAgent }),
      ).toMatchObject({
        result: null,
        errorCount: outcome === "error" ? 1 : 0,
        ...(outcome === "cancelled" ? { cancelledCount: 1 } : {}),
        usage: { attempts: 1 },
      });
    expect(runAgent).not.toHaveBeenCalled();
  },
);

it("replays a settled rejection to joined and repeated callers with one charge", async () => {
  const body =
    header +
    "const f=()=>" +
    first +
    ".catch(e=>e.message);return [await Promise.all([f(),f()]),await f(),budget.spent()];";
  const runAgent = vi.fn(async () => {
    throw new WorkflowAgentRejection("denied", answer("").usage);
  });
  for (let i = 0; i < 2; i++)
    expect(await runWorkflow(body, { checkpoint, runAgent })).toMatchObject({
      result: [["denied", "denied"], "denied", 3],
      errorCount: 1,
      agentsSpawned: 1,
      usage: { attempts: 1, output: 3, completeness: "exact" },
    });
  expect(runAgent).toHaveBeenCalledOnce();
});
it("keeps an uncaught terminal rejection across resume, but retries an interruption", async () => {
  const body = header + "return await " + first + ";";
  const runAgent = vi
    .fn()
    .mockRejectedValueOnce(new Error("interrupted"))
    .mockRejectedValueOnce(new WorkflowAgentRejection("terminal"));
  const run = () => runWorkflow(body, { checkpoint, runAgent });
  await expect(run()).rejects.toThrow("interrupted");
  for (let i = 0; i < 2; i++) await expect(run()).rejects.toThrow("terminal");
  expect(runAgent).toHaveBeenCalledTimes(2);
  expect(inspect()?.usage).toMatchObject({
    attempts: 2,
    completeness: "lower_bound",
  });
});
it("preserves rejection order across a schema race and a later interruption", async () => {
  const body =
    header +
    'const a=agent("schema",{id:"schema",isolation:"in-process",schema:{type:"object"}}).catch(e=>e.message);const b=' +
    first +
    ';const winner=await Promise.race([a,b]);await Promise.all([a,b]);return [winner,await agent("after",{id:"after",isolation:"in-process"}),budget.spent()];';
  let interrupted = false;
  const runAgent = vi.fn(async ({ prompt }: { prompt: string }) => {
    if (prompt.startsWith("schema"))
      throw new WorkflowAgentRejection("invalid", answer("").usage);
    if (prompt === "after" && !interrupted) {
      interrupted = true;
      throw new Error("lost");
    }
    return answer(prompt);
  });
  const run = () => runWorkflow(body, { checkpoint, runAgent });
  await expect(run()).rejects.toThrow("lost");
  for (let i = 0; i < 2; i++)
    expect(await run()).toMatchObject({
      result: ["invalid", "after", 9],
      errorCount: 1,
      usage: { attempts: 4 },
    });
  expect(runAgent).toHaveBeenCalledTimes(4);
});

it("does not commit a late rejection after the parent aborts", async () => {
  const controller = new AbortController();
  const body = header + "return await " + first + ".catch(e=>e.message);";
  const runAgent = vi
    .fn()
    .mockImplementationOnce(async () => {
      controller.abort(new Error("shutdown"));
      throw new WorkflowAgentRejection("late");
    })
    .mockResolvedValue(answer("new"));
  await expect(
    runWorkflow(body, { checkpoint, runAgent, signal: controller.signal }),
  ).rejects.toThrow();
  expect((await runWorkflow(body, { checkpoint, runAgent })).result).toBe(
    "new",
  );
  expect(runAgent).toHaveBeenCalledTimes(2);
});
it("keeps only the bounded public rejection message on replay", async () => {
  const body = header + "return await " + first + ".catch(e=>e.message);";
  const runAgent = vi.fn(async () => {
    throw new WorkflowAgentRejection("x".repeat(4096) + "suffix");
  });
  for (let i = 0; i < 2; i++)
    expect(await runWorkflow(body, { checkpoint, runAgent })).toMatchObject({
      result: "x".repeat(4096),
      usage: { attempts: 1, completeness: "lower_bound" },
    });
  expect(runAgent).toHaveBeenCalledOnce();
});

it("publishes a single run_created and the first claim before any model work", async () => {
  const base = join(checkpoint.root, "workflow-checkpoints");
  const lines = () => {
    const dir = join(base, readdirSync(base)[0]);
    return readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .flatMap((f) => {
        const data = readFileSync(join(dir, f), "utf8");
        expect(data.endsWith("\n")).toBe(true);
        return data
          .slice(0, -1)
          .split("\n")
          .map((line) => JSON.parse(line));
      });
  };
  const runner = vi.fn(async () => {
    const records = lines();
    expect(records[0]).toMatchObject({
      kind: "run_created",
      version: 2,
      identity: readdirSync(base)[0],
    });
    expect(records.slice(1, 4).map(([event]) => event.kind)).toEqual([
      "claim",
      "start",
      "dispatch",
    ]);
    return answer("saved");
  });
  const run = () =>
    runWorkflow(header + "return await " + first + ";", {
      checkpoint,
      runAgent: runner,
    });
  expect((await run()).result).toBe("saved");
  expect((await run()).result).toBe("saved");
  expect(lines().filter((r) => r.kind === "run_created")).toHaveLength(1);
  expect(runner).toHaveBeenCalledOnce();
});
it.each(["version", "identity", "missing header", "truncated", "extra line"])(
  "fails closed for damaged run creation: %s",
  (damage) => {
    acquire().close();
    const base = join(checkpoint.root, "workflow-checkpoints");
    const file = join(base, readdirSync(base)[0], "00000000.json");
    const raw = readFileSync(file, "utf8");
    const [line, claim] = raw.split("\n");
    const header = JSON.parse(line);
    const data =
      damage === "missing header"
        ? claim + "\n"
        : damage === "truncated"
          ? raw.slice(0, -1)
          : damage === "extra line"
            ? raw + "{}\n"
            : JSON.stringify({ ...header, [damage]: "changed" }) +
              "\n" +
              claim +
              "\n";
    writeFileSync(file, data);
    expect(inspect).toThrow();
    expect(acquire).toThrow();
    expect(readFileSync(file, "utf8")).toBe(data);
  },
);

it("binds a copied run to its original session before any replay", () => {
  acquire().close();
  const base = join(checkpoint.root, "workflow-checkpoints");
  const source = join(base, readdirSync(base)[0]);
  const other = { ...checkpoint, sessionId: "different" };
  const target = join(
    base,
    createHash("sha256")
      .update(
        JSON.stringify([
          realpathSync(process.cwd()),
          other.sessionId,
          other.runId,
        ]),
      )
      .digest("hex"),
  );
  mkdirSync(target);
  for (const file of readdirSync(source))
    writeFileSync(join(target, file), readFileSync(join(source, file)));
  expect(() => inspectCheckpoint(other, process.cwd())).toThrow(
    "replay_diverged",
  );
  expect(inspect()?.status).toBe("interrupted");
});
it("rejects a truncated final segment even when its JSON and digest are intact", () => {
  acquire().close();
  const base = join(checkpoint.root, "workflow-checkpoints");
  const file = join(base, readdirSync(base)[0], "00000001.json");
  const data = readFileSync(file, "utf8");
  expect(data.endsWith("\n")).toBe(true);
  writeFileSync(file, data.slice(0, -1));
  expect(inspect).toThrow("replay_diverged");
  expect(acquire).toThrow("replay_diverged");
  expect(readFileSync(file, "utf8")).toBe(data.slice(0, -1));
});

it("replays a pre-v2 committed run without rewriting the legacy slots", async () => {
  const runAgent = vi.fn(async () => answer("cached"));
  const run = () =>
    runWorkflow(header + "return await " + first + ";", {
      checkpoint,
      runAgent,
    });
  await run();
  const base = join(checkpoint.root, "workflow-checkpoints");
  const dir = join(base, readdirSync(base)[0]);
  // Reconstruct the original one-line format and chain rooted in the definition.
  let previous: string | undefined;
  const slots = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => join(dir, name));
  const original = slots.map((file) => {
    const [record] = JSON.parse(
      readFileSync(file, "utf8").trimEnd().split("\n").at(-1)!,
    );
    previous = createHash("sha256")
      .update(JSON.stringify([previous ?? record.definition, record]))
      .digest("hex");
    const data = JSON.stringify([record, previous]);
    writeFileSync(file, data);
    return data;
  });
  expect((await run()).result).toBe("cached");
  expect(runAgent).toHaveBeenCalledOnce();
  expect(slots.map((file) => readFileSync(file, "utf8"))).toEqual(original);
});

it.each(["pid", "start time"])(
  "rejects a changed wrapper %s after a second interruption",
  async (field) => {
    const child = await submitted();
    const controller = new AbortController();
    const runAgent = vi.fn();
    const pending = runWorkflow(childBody, {
      checkpoint,
      runAgent,
      signal: controller.signal,
    });
    try {
      await vi.waitFor(
        () => expect(inspect()?.processes?.[0].stage).toBe("started"),
        { timeout: 3000 },
      );
    } finally {
      controller.abort();
      await expect(pending).rejects.toThrow();
    }
    const original = readFileSync(child.marker, "utf8");
    const [nonce, pid, ...start] = original.trim().split(" ");
    writeFileSync(
      child.marker,
      field === "pid"
        ? [nonce, Number(pid) + 1, ...start].join(" ") + "\n"
        : nonce + " " + pid + " changed\n",
    );
    child.complete();
    const run = () => runWorkflow(childBody, { checkpoint, runAgent });
    await expect(run()).rejects.toThrow(/identity/);
    expect(inspect()?.status).toBe("interrupted");
    writeFileSync(child.marker, original);
    expect((await run()).result).toBe("original answer");
    expect(runAgent).not.toHaveBeenCalled();
  },
);

it.each(["truncated", "multiple lines", "oversized", "symlink"])(
  "rejects %s launch evidence even with a valid completion",
  async (mode) => {
    const child = await submitted();
    const original = readFileSync(child.marker, "utf8");
    child.complete();
    if (mode === "symlink") {
      const other = child.marker + "-other";
      writeFileSync(other, original);
      rmSync(child.marker);
      symlinkSync(other, child.marker);
    } else
      writeFileSync(
        child.marker,
        mode === "truncated"
          ? original.trimEnd()
          : mode === "multiple lines"
            ? original + "second\n"
            : original.trimEnd() + " ".repeat(129) + "\n",
      );
    const runAgent = vi.fn();
    await expect(
      runWorkflow(childBody, { checkpoint, runAgent }),
    ).rejects.toThrow(/identity/);
    expect(runAgent).not.toHaveBeenCalled();
  },
);
