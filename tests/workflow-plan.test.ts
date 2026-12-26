import {
  appendEvent,
  appendCompletionEvent,
  artifactPath,
} from "../src/artifact";
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  validateWorkflowPlan,
  type WorkflowPlan,
  type PlanTask,
} from "../src/workflow-plan";
import type { InteractiveSubagentState } from "../src/interactive-tmux";
import { awaitInteractiveResult, runWorkflow } from "../src/workflow-worker";
import {
  inspectCheckpoint,
  openCheckpoint,
  approvalJournal,
} from "../src/workflow-checkpoint";
import type { WorkflowAgentRunner } from "../src/workflow-core";
const checkpoint = {
  runId: "example",
  sessionId: "mine",
  model: "test",
  root: "",
};
beforeEach(() => {
  checkpoint.root = mkdtempSync(join(tmpdir(), "workflow-plan-"));
});
afterEach(() => rmSync(checkpoint.root, { recursive: true, force: true }));
const task = (id: string, isolation: PlanTask["isolation"] = "in-process") => ({
  id,
  prompt: id,
  isolation,
});
const plan: WorkflowPlan = {
  name: "review",
  phases: [
    {
      title: "Prepare",
      mode: "sequence",
      tasks: [task("first"), task("second")],
    },
    {
      title: "Inspect",
      mode: "parallel",
      tasks: [task("a"), task("b"), task("c")],
    },
    { title: "Report", mode: "sequence", tasks: [task("last")] },
  ],
};
const answer = (output: string) => ({
  isError: false as const,
  output,
  usage: {
    input: 1,
    output: 2,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    turns: 1,
  },
});
function run(runAgent: WorkflowAgentRunner, body = plan) {
  return runWorkflow("workflow-plan:v1", {
    checkpoint,
    plan: body,
    runAgent,
    concurrency: 2,
    processConcurrency: 1,
  });
}
it.each([
  {},
  { ...plan, phases: [] },
  { ...plan, script: "bad" },
  { ...plan, phases: [{ ...plan.phases[0], mode: "bad" }] },
  {
    ...plan,
    phases: [{ ...plan.phases[0], tasks: [{ ...task("a"), prompt: "  " }] }],
  },
])("refuses invalid plans before scheduling", (value) => {
  expect(() => validateWorkflowPlan(value)).toThrow("Invalid workflow plan");
});
it("rejects repeated IDs across phases before any calls or claims", async () => {
  const runAgent = vi.fn();
  await expect(
    run(runAgent, { ...plan, phases: [...plan.phases, plan.phases[0]] }),
  ).rejects.toThrow("Duplicate");
  expect(runAgent).not.toHaveBeenCalled();
  expect(inspectCheckpoint(checkpoint, process.cwd())).toBeUndefined();
});
it("keeps declaration order, observes phase boundaries and reuses completed work", async () => {
  const events: string[] = [];
  let active = 0;
  let max = 0;
  const runAgent = vi.fn<WorkflowAgentRunner>(async ({ prompt }) => {
    events.push("start:" + prompt);
    max = Math.max(max, ++active);
    if (prompt === "a") await new Promise((resolve) => setTimeout(resolve, 40));
    active--;
    events.push("end:" + prompt);
    return answer(prompt);
  });
  const result = await run(runAgent);
  expect(result.phases).toEqual(["Prepare", "Inspect", "Report"]);
  expect(max).toBe(2);
  expect(events.slice(0, 4)).toEqual([
    "start:first",
    "end:first",
    "start:second",
    "end:second",
  ]);
  expect(events.indexOf("start:last")).toBeGreaterThan(events.indexOf("end:a"));
  expect(result.result).toEqual(
    ["first", "second", "a", "b", "c", "last"].map((id) => ({
      id,
      output: id,
    })),
  );
  expect((await run(runAgent)).result).toEqual(result.result);
  expect(runAgent).toHaveBeenCalledTimes(6);
  await expect(run(runAgent, { ...plan, name: "changed" })).rejects.toThrow(
    "replay_diverged",
  );
  expect(runAgent).toHaveBeenCalledTimes(6);
});
it.each(["error", "throw"])(
  "stops queued work and drains a running sibling on %s",
  async (reason) => {
    const calls: string[] = [];
    let drained = false;
    await expect(
      run(async ({ prompt }) => {
        calls.push(prompt);
        if (prompt === "a") {
          if (reason === "throw") throw new Error("failure");
          return { ...answer(""), isError: true, errorMessage: "failure" };
        }
        if (prompt === "b") {
          await new Promise((resolve) => setTimeout(resolve, 40));
          drained = true;
        }
        return answer(prompt);
      }),
    ).rejects.toThrow("failure");
    expect(drained).toBe(true);
    const snapshot = inspectCheckpoint(checkpoint, process.cwd());
    expect(
      snapshot?.plan?.tasks.map((t) => [t.id, t.phase, t.status, t.attempts]),
    ).toEqual([
      ["first", 1, "done", 1],
      ["second", 1, "done", 1],
      ["a", 2, "failed", 1],
      ["b", 2, "done", 1],
      ["c", 2, "pending", 0],
      ["last", 3, "pending", 0],
    ]);
    expect(calls).toEqual(["first", "second", "a", "b"]);
    const retry: string[] = [];
    const result = await run(async ({ prompt }) => {
      retry.push(prompt);
      return answer(prompt);
    });
    expect(retry).toEqual(["a", "c", "last"]);
    expect(result.usage.attempts).toBe(7);
    expect(
      inspectCheckpoint(checkpoint, process.cwd())?.plan?.tasks[2],
    ).toMatchObject({ status: "done", attempts: 2 });
  },
);
it("uses separate dispatcher caps for the two isolation modes", async () => {
  let processes = 0,
    peak = 0,
    mixed = false;
  const tasks = [task("p1", "process"), task("p2", "process"), task("inline")];
  await run(
    async ({ prompt, isolation }) => {
      if (isolation === "process") {
        peak = Math.max(peak, ++processes);
        await new Promise((resolve) => setTimeout(resolve, 20));
        processes--;
      } else mixed = processes > 0;
      return answer(prompt);
    },
    { name: "mixed", phases: [{ title: "Mix", mode: "parallel", tasks }] },
  );
  expect(peak).toBe(1);
  expect(mixed).toBe(true);
});

it("persists explicit cancellation and cannot dispatch later phases", async () => {
  const controller = new AbortController();
  const runAgent = vi.fn<WorkflowAgentRunner>(async () => {
    expect(
      inspectCheckpoint(checkpoint, process.cwd())?.plan?.tasks[0].status,
    ).toBe("running");
    controller.abort({ source: "cancel_subagent", reason: "explicit_cancel" });
    return answer("late");
  });
  await expect(
    runWorkflow("workflow-plan:v1", {
      checkpoint,
      plan,
      runAgent,
      signal: controller.signal,
    }),
  ).rejects.toThrow();
  expect(
    inspectCheckpoint(checkpoint, process.cwd())?.plan?.tasks.every(
      (t) => t.status === "cancelled",
    ),
  ).toBe(true);
  await expect(run(runAgent)).rejects.toThrow("cancelled");
  expect(runAgent).toHaveBeenCalledTimes(1);
});
it("enforces count and UTF-8 prompt limits across phases", () => {
  const many = Array.from({ length: 501 }, (_, i) => task("t" + i));
  expect(() =>
    validateWorkflowPlan({
      name: "limit",
      phases: [many, many.map((t) => task("more-" + t.id))].map((tasks) => ({
        mode: "parallel",
        title: "test",
        tasks,
      })),
    }),
  ).toThrow("task limit");
  expect(() =>
    validateWorkflowPlan({
      name: "limit",
      phases: [
        {
          mode: "sequence",
          title: "test",
          tasks: many
            .slice(0, 10)
            .map((t) => ({ ...t, prompt: "é".repeat(60000) })),
        },
      ],
    }),
  ).toThrow("1 MiB");
});

it("blocks premature starts and refuses to finish an incomplete plan", async () => {
  const journal = openCheckpoint(
    checkpoint,
    process.cwd(),
    "workflow-plan:v1",
    plan,
    20,
    plan,
  );
  try {
    await journal.begin("first", task("first"));
    expect(() => journal.begin("second", task("second"))).toThrow(
      "replay_diverged",
    );
    expect(() => journal.finish([])).toThrow("replay_diverged");
  } finally {
    journal.close();
  }
});
it("stops before the next sequential task when the output budget is spent", async () => {
  const runAgent = vi.fn<WorkflowAgentRunner>(async ({ prompt }) =>
    answer(prompt),
  );
  await expect(
    runWorkflow("workflow-plan:v1", {
      plan,
      checkpoint,
      runAgent,
      budgetTotal: 2,
    }),
  ).rejects.toThrow("budget exhausted");
  expect(runAgent).toHaveBeenCalledTimes(1);
  expect(
    inspectCheckpoint(checkpoint, process.cwd())?.plan?.tasks[1],
  ).toMatchObject({ status: "pending", attempts: 0 });
});

function reviseCheckpoint(
  location: typeof checkpoint,
  cwd: string,
  epoch: number,
  revision: number,
  change: import("../src/workflow-checkpoint").PlanChange,
  authorized: () => boolean,
) {
  const journal = approvalJournal(
    location,
    cwd,
    { id: 1, generation: 1 },
    authorized,
  );
  return journal.decide(journal.request(epoch, revision, change), true);
}
const change = (
  action: "skip" | "block" | "unblock",
  taskId: string,
  revision = 1,
  epoch = 1,
) =>
  reviseCheckpoint(
    checkpoint,
    process.cwd(),
    epoch,
    revision,
    {
      action,
      taskId,
    },
    () => true,
  );
const restart = (
  expectedRevision: number,
  runAgent: WorkflowAgentRunner,
  body = plan,
) =>
  runWorkflow("workflow-plan:v1", {
    checkpoint: { ...checkpoint, expectedEpoch: 1, expectedRevision },
    plan: body,
    runAgent,
    concurrency: 2,
  });
async function interrupt() {
  await expect(
    run(async ({ prompt }) => {
      if (prompt === "a") throw new Error("stop");
      return answer(prompt);
    }),
  ).rejects.toThrow("stop");
}
it("blocks stale edits, attempted work and stale resumes", async () => {
  await interrupt();
  expect(() => change("skip", "first")).toThrow("pending");
  expect(() => change("skip", "a")).toThrow("pending");
  expect(() => change("block", "last", 1, 2)).toThrow("Stale");
  expect(change("block", "last")).toBe(2);
  expect(() => change("unblock", "last")).toThrow("Stale");
  const runner = vi.fn<WorkflowAgentRunner>(async ({ prompt }) =>
    answer(prompt),
  );
  await expect(run(runner)).rejects.toThrow(/revision/);
  await expect(restart(2, runner)).rejects.toThrow("blocked");
  expect(runner).not.toHaveBeenCalled();
  expect(change("unblock", "last", 2)).toBe(3);
  await expect(restart(2, runner)).rejects.toThrow(/revision/);
  await restart(3, runner);
  expect(runner.mock.calls.map(([p]) => p.prompt)).toEqual(["a", "c", "last"]);
  expect(() => change("block", "last", 3, 2)).toThrow("interrupted");
});
it("skips queued and future tasks without losing a parallel sibling on replay", async () => {
  await interrupt();
  expect(change("skip", "c")).toBe(2);
  expect(change("skip", "last", 2)).toBe(3);
  expect(() => change("unblock", "c", 3)).toThrow("pending");
  const runner = vi.fn<WorkflowAgentRunner>(async ({ prompt }) =>
    answer(prompt),
  );
  expect((await restart(3, runner)).result).toEqual(
    ["first", "second", "a", "b"].map((id) => ({ id, output: id })),
  );
  expect(runner).toHaveBeenCalledTimes(1);
  const saved = inspectCheckpoint(checkpoint, process.cwd());
  expect(saved?.plan?.tasks.slice(-2).map((t) => t.status)).toEqual([
    "skipped",
    "skipped",
  ]);
  expect(saved?.plan?.revision).toBe(3);
});
it("refuses another session or a concurrent writer", async () => {
  const active = openCheckpoint(
    checkpoint,
    process.cwd(),
    "workflow-plan:v1",
    plan,
    20,
    plan,
  );
  try {
    expect(() => change("skip", "last")).toThrow("interrupted");
    expect(() =>
      reviseCheckpoint(
        { ...checkpoint, sessionId: "other" },
        process.cwd(),
        1,
        1,
        { action: "skip", taskId: "last" },
        () => true,
      ),
    ).toThrow("not found");
  } finally {
    active.close();
  }
});

const extra: WorkflowPlan["phases"][number] = {
  title: "More",
  mode: "parallel",
  tasks: [task("extra")],
};
it("appends only new IDs and checks the full phase before resuming", async () => {
  await interrupt();
  change("skip", "last");
  const append = (phase: typeof extra) =>
    reviseCheckpoint(
      checkpoint,
      process.cwd(),
      1,
      2,
      {
        action: "append",
        phase,
      },
      () => true,
    );
  for (const id of ["last", "first", "a", "c"])
    expect(() => append({ ...extra, tasks: [task(id)] })).toThrow(/ID/);
  expect(append(extra)).toBe(3);
  expect(() => append(extra)).toThrow("Stale");
  const runner = vi.fn<WorkflowAgentRunner>(async ({ prompt }) =>
    answer(prompt),
  );
  await expect(restart(3, runner)).rejects.toThrow("replay_diverged");
  await expect(
    restart(3, runner, {
      ...plan,
      phases: [
        ...plan.phases,
        { ...extra, tasks: [{ ...task("extra"), prompt: "changed" }] },
      ],
    }),
  ).rejects.toThrow("replay_diverged");
  expect(runner).not.toHaveBeenCalled();
  const revised = { ...plan, phases: [...plan.phases, extra] };
  const result = await restart(3, runner, revised);
  expect(result.result).toEqual(
    ["first", "second", "a", "b", "c", "extra"].map((id) => ({
      id,
      output: id,
    })),
  );
  expect(
    inspectCheckpoint(checkpoint, process.cwd())?.plan?.tasks.at(-1),
  ).toMatchObject({ id: "extra", phase: 4, status: "done" });
});

it("keeps later results when a middle queued task is skipped across multiple revisions", async () => {
  const body: WorkflowPlan = {
    name: "mixed",
    phases: [
      {
        title: "Inspect",
        mode: "parallel",
        tasks: [task("a"), task("queued"), task("p", "process")],
      },
    ],
  };
  await expect(
    runWorkflow("workflow-plan:v1", {
      checkpoint,
      plan: body,
      concurrency: 1,
      runAgent: async ({ prompt }) => {
        if (prompt === "a") throw new Error("failed");
        return answer(prompt);
      },
    }),
  ).rejects.toThrow("failed");
  expect(change("skip", "queued")).toBe(2);
  const next = { ...extra, tasks: [task("later")] };
  for (const [i, phase] of [extra, next].entries())
    reviseCheckpoint(
      checkpoint,
      process.cwd(),
      1,
      2 + i,
      {
        action: "append",
        phase,
      },
      () => true,
    );
  const runner = vi.fn<WorkflowAgentRunner>(async ({ prompt }) =>
    answer(prompt),
  );
  const revised = { ...body, phases: [...body.phases, extra, next] };
  const result = await restart(4, runner, revised);
  expect(result.result).toEqual(
    ["a", "p", "extra", "later"].map((id) => ({ id, output: id })),
  );
  expect(runner.mock.calls.map(([request]) => request.prompt)).toEqual([
    "a",
    "extra",
    "later",
  ]);
  expect(
    inspectCheckpoint(checkpoint, process.cwd())?.plan?.tasks[1].status,
  ).toBe("skipped");
});

it("rechecks live ownership at the atomic publication boundary", async () => {
  await interrupt();
  const authorized = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  expect(() =>
    reviseCheckpoint(
      checkpoint,
      process.cwd(),
      1,
      1,
      { action: "skip", taskId: "last" },
      authorized,
    ),
  ).toThrow("owner changed");
  expect(inspectCheckpoint(checkpoint, process.cwd())?.plan?.revision).toBe(1);
  expect(change("skip", "last")).toBe(2);
});

it.each(["error", "cancelled"] as const)(
  "retries a verified process %s only on the next plan resume",
  async (outcome) => {
    const body: WorkflowPlan = {
      name: "retry",
      phases: [
        { title: "Check", mode: "sequence", tasks: [task("check", "process")] },
      ],
    };
    vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", checkpoint.root);
    try {
      const parent = join(checkpoint.root, "subagentura", "repo-abcdef");
      const childId = "0123456789abcdef";
      const art = artifactPath(join(parent, "artifacts"), childId);
      mkdirSync(art.dir, { recursive: true });
      const runner = vi
        .fn<WorkflowAgentRunner>()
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
        })
        .mockResolvedValue(answer("fixed"));
      const inspect = () => inspectCheckpoint(checkpoint, process.cwd());
      await expect(run(runner, body)).rejects.toThrow("lost parent");
      await expect(run(runner, body)).rejects.toThrow(
        /unconfirmed|identity|exited/,
      );
      expect(runner).toHaveBeenCalledOnce();
      expect(inspect()?.usage.attempts).toBe(1);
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
        outcome,
        source: "agent_settled",
      });
      await expect(run(runner, body)).rejects.toThrow("Workflow task failed");
      expect(runner).toHaveBeenCalledOnce();
      expect(inspect()?.plan?.tasks[0].status).toBe("failed");
      for (let i = 0; i < 2; i++)
        expect(await run(runner, body)).toMatchObject({
          usage: { attempts: 2, output: 2 },
        });
      expect(runner).toHaveBeenCalledTimes(2);
      expect(inspect()?.status).toBe("done");
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it.each(["live", "recovered"])(
  "does not retry a %s child on parent cancellation intent alone",
  async (mode) => {
    const body: WorkflowPlan = {
      name: "stop",
      phases: [
        { title: "Check", mode: "sequence", tasks: [task("check", "process")] },
      ],
    };
    vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", checkpoint.root);
    try {
      const dir = join(checkpoint.root, "subagentura", "repo-abcdef");
      const childId = "0123456789abcdef";
      const art = artifactPath(join(dir, "artifacts"), childId);
      mkdirSync(art.dir, { recursive: true });
      const sessionFile = join(dir, "test-" + childId + ".jsonl");
      const runner = vi
        .fn<WorkflowAgentRunner>()
        .mockImplementationOnce(async ({ processJournal }) => {
          const nonce = processJournal!.intent({
            childId,
            artifactDir: art.dir,
            sessionFile,
          });
          processJournal!.assigned({ mux: "tmux", paneId: "%1" });
          processJournal!.submit();
          writeFileSync(
            join(art.dir, ".workflow-started"),
            nonce + " " + process.pid + " fixture\n",
          );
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
            outcome: "cancelled",
            source: "parent",
            cancellationOrigin: "workflow",
          });
          if (mode === "recovered") throw new Error("lost parent");
          return awaitInteractiveResult(
            {
              id: childId,
              artifactDir: art.dir,
              sessionFile,
            } as InteractiveSubagentState,
            undefined,
            5,
          );
        })
        .mockResolvedValue(answer("duplicate"));
      await expect(run(runner, body)).rejects.toThrow();
      for (let i = 0; i < 2; i++)
        await expect(run(runner, body)).rejects.toThrow(/unconfirmed/);
      expect(runner).toHaveBeenCalledOnce();
      expect(inspectCheckpoint(checkpoint, process.cwd())).toMatchObject({
        status: "interrupted",
        runEpoch: 3,
        usage: { attempts: 1 },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  },
  10000,
);
