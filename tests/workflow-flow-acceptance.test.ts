import { SessionManager } from "@earendil-works/pi-coding-agent";
import { assert, expect, it, onTestFinished } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runWorkflow } from "../src/workflow-worker";
import { inspectCheckpoint } from "../src/workflow-checkpoint";
import { FlowInstances } from "../src/workflow-instances";
import type { WorkflowAgentRunner } from "../src/workflow-core";
import type { FlowTask, FlowEvent } from "pi-subagentura/workflow";
import { summarizeFlows } from "../src/workflow-flow-metrics";

const script =
  'export const meta={name:"refund",description:"flow"};\nreturn flow(args);';
const reply = (value: unknown) => ({
  isError: false as const,
  output: JSON.stringify(value),
  usage: {
    input: 1,
    output: 2,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    turns: 1,
  },
});

function parsed(prompt: string) {
  return JSON.parse(prompt.split("\n")[1]) as {
    task: FlowTask;
    step: FlowEvent;
  };
}
function answer({ task, step }: ReturnType<typeof parsed>) {
  if (step.kind === "consult") {
    const change = step.attempt === 2;
    return reply({
      operation: step.operation,
      revision: step.revision,
      verdict: change ? "changes" : "approved",
      feedback: change ? "PRIVATE_FEEDBACK" : "ok",
    });
  }
  const revision = "r" + step.attempt;
  return reply({
    operation: step.operation,
    revision,
    output: `${task.id}:${revision}`,
  });
}

const base = {
  id: "refund-acceptance",
  version: "v1",
  goal: "Refund PRIVATE_GOAL",
  acceptance: "Balanced",
  owner: { role: "returns", profile: "merchant" },
};
function pinned(id: string, instanceId?: string): FlowTask {
  const assignment = instanceId
    ? { mode: "require" as const, instanceId }
    : { mode: "create" as const };
  return { ...base, id, owner: { ...base.owner, assignment } };
}

function fixture(
  hooks: {
    onQueued?: (id: string) => void;
    onStart?: (id: string) => Promise<void>;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "flow-acceptance-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const sessions: SessionManager[] = [];
  const newSession = () => {
    const session = SessionManager.inMemory();
    sessions.push(session);
    return session;
  };
  const pool = new FlowInstances(newSession);
  const runAgent: WorkflowAgentRunner = async (req) => {
    const input = parsed(req.prompt);
    const id = input.task.id;
    const turn = async (session: SessionManager) => {
      req.onFlowStart?.();
      session.appendMessage({
        role: "user",
        content: id,
        timestamp: Date.now(),
      });
      await hooks.onStart?.(id);
      return answer(input);
    };
    if (!req.flowInstance) return turn(newSession());
    const queued = pool.turn(
      req.flowInstance,
      req.flowProfile ?? "",
      req.signal,
      turn,
    );
    hooks.onQueued?.(id);
    return queued;
  };
  async function run(args: FlowTask, runId = args.id) {
    const checkpoint = { root, runId, sessionId: "s", model: "test" };
    const { result } = await runWorkflow(script, {
      checkpoint,
      runAgent,
      args,
    });
    const state = inspectCheckpoint(checkpoint, process.cwd());
    expect(state?.status).toBe("done");
    const flow = state?.flow;
    assert.isDefined(flow);
    expect(flow).toMatchObject({
      id: args.id,
      version: args.version,
      state: "done",
    });
    expect(result).toMatchObject({
      id: args.id,
      version: args.version,
      state: "done",
      output: args.id + (args.checks ? ":r3" : ":r1"),
      ...(flow.instanceId ? { instanceId: flow.instanceId } : {}),
    });
    expect(flow.timings.map((t) => t.operation)).toEqual(
      flow.history.map((e) => e.operation),
    );
    const timings = flow.timings.map((t) => {
      const { queuedAt, startedAt, endedAt } = t;
      assert.isDefined(startedAt);
      assert.isDefined(endedAt);
      expect(queuedAt).toBeLessThanOrEqual(startedAt);
      expect(startedAt).toBeLessThanOrEqual(endedAt);
      return { ...t, startedAt, endedAt };
    });
    expect(JSON.stringify(flow)).not.toContain("PRIVATE_GOAL");
    return { ...flow, timings };
  }
  const conversations = () =>
    sessions.map((session) =>
      session.buildSessionContext().messages.map((message) => {
        assert(message.role === "user");
        return message.content;
      }),
    );
  return { run, conversations };
}

it("queues pinned follow-ups FIFO while fresh tasks run independently in the same runtime", async () => {
  const started = Promise.withResolvers<void>();
  const queued = Promise.withResolvers<void>();
  const lastQueued = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { run, conversations } = fixture({
    onQueued(id) {
      if (id === "follow-a2") queued.resolve();
      if (id === "follow-a3") lastQueued.resolve();
    },
    async onStart(id) {
      if (id === "follow-a1") {
        started.resolve();
        await release.promise;
      }
    },
  });
  const a = await run(pinned("create-a"));
  assert.isDefined(a.instanceId);
  const first = run(pinned("follow-a1", a.instanceId));
  await Promise.race([started.promise, first]);
  const second = run(pinned("follow-a2", a.instanceId));
  const pending = [first, second];
  let fresh;
  try {
    await Promise.race([queued.promise, second]);
    const third = run(pinned("follow-a3", a.instanceId));
    pending.push(third);
    await Promise.race([lastQueued.promise, third]);
    // Independent work holds the queue open for a measurable interval without a sleep.
    fresh = await run({ ...base, id: "fresh" });
    expect(fresh.instanceId).toBeUndefined();
    expect(conversations()).toEqual([["create-a", "follow-a1"], ["fresh"]]);
  } finally {
    release.resolve();
    await Promise.allSettled(pending);
  }
  const [a1, a2, a3] = await Promise.all(pending);
  const wait = a2.timings[0];
  expect(wait.queuedAt).toBeLessThanOrEqual(fresh.timings[0].queuedAt);
  expect(wait.startedAt).toBeGreaterThanOrEqual(fresh.timings[0].endedAt);
  expect(wait.startedAt).toBeGreaterThan(wait.queuedAt);
  expect(a1.timings[0].endedAt - a1.timings[0].startedAt).toBeGreaterThan(0);
  const [metric] = summarizeFlows([{ id: a2.id, flow: a2 }]);
  expect(metric.queueWait).toEqual({
    totalMs: wait.startedAt - wait.queuedAt,
    measured: 1,
    unknown: 0,
  });
  expect(metric.work).toEqual({
    totalMs: wait.endedAt - wait.startedAt,
    measured: 1,
    unknown: 0,
  });
  const b = await run(pinned("create-b"));
  assert.isDefined(b.instanceId);
  expect(b.instanceId).not.toBe(a.instanceId);
  const b1 = await run(pinned("follow-b1", b.instanceId));
  const b2 = await run(pinned("follow-b2", b.instanceId));
  expect(conversations()).toEqual([
    ["create-a", "follow-a1", "follow-a2", "follow-a3"],
    ["fresh"],
    ["create-b", "follow-b1", "follow-b2"],
  ]);
  for (const group of [[a, a1, a2, a3], [b, b1, b2], [fresh]]) {
    for (const flow of group) {
      expect(flow.instanceId).toBe(group[0].instanceId);
      expect(flow.history).toMatchObject([
        { role: "returns", attempt: 1, outcome: "ready" },
      ]);
      expect(flow.timings).toMatchObject([{ role: "returns" }]);
    }
  }
}, 30000);

it("compares refund v1 and v2 reviewer routing metrics without leaking prompts", async () => {
  const { run } = fixture();
  const rows = [];
  for (const [version, role, profile] of [
    ["v1", "payments", "accountant"],
    ["v2", "risk", "auditor"],
  ]) {
    const id = "refund-" + version;
    const flow = await run(
      { ...pinned(base.id), version, checks: [{ role, profile }] },
      id,
    );
    expect(flow.history).toMatchObject([
      { role: "returns", outcome: "ready" },
      { role, profile, outcome: "changes" },
      { role: "returns", outcome: "ready" },
      { role, profile, outcome: "approved" },
    ]);
    rows.push({ id, flow, role });
  }
  const summary = summarizeFlows(rows);
  expect(summary.map((metric) => metric.version)).toEqual(["v1", "v2"]);
  expect(rows[0].flow.timings[1].operation).not.toBe(
    rows[1].flow.timings[1].operation,
  );
  for (const [index, { flow, role }] of rows.entries()) {
    const metric = summary[index];
    expect(metric).toMatchObject({
      checkpoints: 1,
      completions: 1,
      rework: 1,
      checks: {
        total: 2,
        approved: 1,
        changes: 1,
        failed: 0,
        invalid: 0,
        pending: 0,
        failedIncludingChanges: 1,
      },
    });
    const timings = flow.timings.filter((timing) => timing.role === role);
    expect(timings).toHaveLength(2);
    for (const timing of timings) expect(timing.operation).toMatch(/^flow:/);
    const workMs = timings.reduce(
      (sum, timing) => sum + timing.endedAt - timing.startedAt,
      0,
    );
    const queueMs = timings.reduce(
      (sum, timing) => sum + timing.startedAt - timing.queuedAt,
      0,
    );
    expect(metric.roles.find((entry) => entry.role === role)).toMatchObject({
      role,
      work: 0,
      checks: 2,
      workDuration: {
        totalMs: workMs,
        measured: timings.length,
        unknown: 0,
      },
      queueDuration: {
        totalMs: queueMs,
        measured: timings.length,
        unknown: 0,
      },
    });
  }
  const text = JSON.stringify([rows, summary]);
  expect(text).not.toContain("PRIVATE_GOAL");
  expect(text).not.toContain("PRIVATE_FEEDBACK");
  expect(text).not.toContain("refund-acceptance:r3");
}, 30000);
