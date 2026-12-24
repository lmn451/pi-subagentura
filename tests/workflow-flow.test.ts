import { createHash } from "node:crypto";
import { WorkflowAgentRejection } from "../src/workflow-core";
import { runWorkflow } from "../src/workflow-worker";
import type { WorkflowAgentRunner } from "../src/workflow-core";
import { vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openCheckpoint, inspectCheckpoint } from "../src/workflow-checkpoint";
import { it, expect } from "vitest";
import { FlowRun, validateFlowTask } from "../src/workflow-flow";
const task = {
  id: "refund-1",
  version: "v1",
  goal: "Refund",
  acceptance: "Balanced",
  owner: { role: "returns", profile: "merchant" },
};
const consultation = {
  role: "payments",
  profile: "accountant",
  reason: "Verify balance",
  maxCorrections: 1,
};
it("rejects unsupported assignments and self-review", () => {
  for (const bad of [
    { ...task, instance: "pinned" },
    { ...task, consultation: { ...consultation, profile: "merchant" } },
    { ...task, consultation: { ...consultation, maxCorrections: 9 } },
  ])
    expect(() => validateFlowTask(bad)).toThrow();
});
it("does not advance on an out-of-order or duplicate operation", () => {
  const run = new FlowRun(task);
  expect(() => run.accept("flow:2", null)).toThrow();
  run.accept(new FlowRun(task).next()!.operation, null);
  expect(() => run.accept(new FlowRun(task).next()!.operation, null)).toThrow();
  expect(run.result().reason).toBe("agent_failure");
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "flow-"));
  const options = { root, runId: "task", sessionId: "s", model: "test" };
  return {
    options,
    open: () =>
      openCheckpoint(options, process.cwd(), "script", undefined, 100),
    clean: () => rmSync(root, { recursive: true, force: true }),
  };
}
const opts = {
  id: new FlowRun(task).next()!.operation,
  flowProfile: "merchant",
  isolation: "in-process" as const,
};
it("binds the profile to replay, even if the prompt stays the same", async () => {
  const f = fixture();
  try {
    const job = f.open();
    const run = job.startFlow(task);
    await job.begin(run.prompt(), opts);
    job.close();
    const retry = f.open();
    retry.startFlow(task);
    try {
      expect(() =>
        retry.begin(run.prompt(), { ...opts, flowProfile: "other" }),
      ).toThrow("replay_diverged");
    } finally {
      retry.close();
    }
  } finally {
    f.clean();
  }
});
it("stops instead of repeating an interrupted effect", async () => {
  const f = fixture();
  try {
    const job = f.open();
    const run = job.startFlow(task);
    await job.begin(run.prompt(), opts);
    job.dispatch(new FlowRun(task).next()!.operation);
    job.close();
    const retry = f.open();
    retry.startFlow(task);
    try {
      expect(() => retry.begin(run.prompt(), opts)).toThrow(/Uncertain/);
    } finally {
      retry.close();
    }
    expect(inspectCheckpoint(f.options, process.cwd())).toMatchObject({
      usage: { attempts: 1 },
      flow: { state: "uncertain", owner: "returns", next: { role: "returns" } },
    });
  } finally {
    f.clean();
  }
});

const script =
  'export const meta={name:"refund",description:"flow"};\nreturn [await flow(args),budget.spent()];';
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
function operation(n: number) {
  const role = n % 2 ? task.owner : consultation;
  const prior = n % 2 ? n - 2 : n - 1;
  return (
    "flow:" +
    createHash("sha256")
      .update(
        JSON.stringify([
          task.id,
          task.version,
          role.role,
          role.profile,
          n,
          prior > 0 ? "r" + prior : "",
          prior > 0 ? "balance " + prior : null,
        ]),
      )
      .digest("hex")
  );
}
const work = (n: number) => ({
  operation: operation(n),
  revision: "r" + n,
  output: "balance " + n,
});
const review = (n: number, verdict = "approved") => ({
  operation: operation(n),
  revision: "r" + (n - 1),
  verdict,
  feedback: "rounding",
});
it.each([false, true])(
  "runs and replays with consultation=%s",
  async (check) => {
    const f = fixture();
    try {
      const runner = vi
        .fn<WorkflowAgentRunner>()
        .mockResolvedValueOnce(reply(work(1)))
        .mockResolvedValueOnce(reply(review(2, "changes")))
        .mockResolvedValueOnce(reply(work(3)))
        .mockResolvedValueOnce(reply(review(4)));
      const args = check ? { ...task, consultation } : task;
      const count = check ? 4 : 1;
      for (let i = 0; i < 2; i++)
        expect(
          await runWorkflow(script, {
            checkpoint: f.options,
            runAgent: runner,
            args,
          }),
        ).toMatchObject({
          result: [
            {
              id: task.id,
              owner: "returns",
              state: "done",
              output: check ? "balance 3" : "balance 1",
            },
            count * 2,
          ],
          usage: { attempts: count, output: count * 2 },
        });
      expect(runner.mock.calls.map(([r]) => r.flowProfile)).toEqual(
        check
          ? ["merchant", "accountant", "merchant", "accountant"]
          : ["merchant"],
      );
      if (check) expect(runner.mock.calls[2][0].prompt).toContain("rounding");
      const summary = inspectCheckpoint(f.options, process.cwd())?.flow;
      expect(summary?.history).toHaveLength(count);
      expect(JSON.stringify(summary)).not.toContain("rounding");
    } finally {
      f.clean();
    }
  },
);
it.each([
  [{ ...review(2), revision: "obsolete" }, "invalid_response"],
  [review(2, "transfer"), "invalid_response"],
  [review(2, "changes"), "correction_limit"],
] as const)(
  "blocks invalid or exhausted reviews: %j",
  async (value, reason) => {
    const f = fixture();
    try {
      const runAgent = vi
        .fn<WorkflowAgentRunner>()
        .mockResolvedValueOnce(reply(work(1)))
        .mockResolvedValueOnce(reply(value));
      const args = {
        ...task,
        consultation: { ...consultation, maxCorrections: 0 },
      };
      expect(
        await runWorkflow(script, { checkpoint: f.options, args, runAgent }),
      ).toMatchObject({
        result: [{ state: "blocked", output: null, reason }, 4],
      });
      expect(runAgent).toHaveBeenCalledTimes(2);
    } finally {
      f.clean();
    }
  },
);
it("refuses non-durable routing and unsupported bindings before dispatch", async () => {
  const f = fixture();
  try {
    const runAgent = vi.fn();
    await expect(runWorkflow(script, { args: task, runAgent })).rejects.toThrow(
      /checkpoint/,
    );
    await expect(
      runWorkflow(script, {
        args: { ...task, instance: "unknown" },
        checkpoint: f.options,
        runAgent,
      }),
    ).rejects.toThrow(/Invalid Flow/);
    expect(runAgent).not.toHaveBeenCalled();
  } finally {
    f.clean();
  }
});

it("preserves certified rejections without interpreting the message as an approval", async () => {
  const f = fixture();
  try {
    const runAgent = vi
      .fn<WorkflowAgentRunner>()
      .mockRejectedValue(new WorkflowAgentRejection(JSON.stringify(work(1))));
    for (let i = 0; i < 2; i++)
      expect(
        await runWorkflow(script, {
          args: task,
          checkpoint: f.options,
          runAgent,
        }),
      ).toMatchObject({
        result: [
          { reason: "agent_failure", output: null, state: "blocked" },
          0,
        ],
      });
    expect(runAgent).toHaveBeenCalledOnce();
  } finally {
    f.clean();
  }
});
it("does not reopen a cancelled task on a late reply", async () => {
  const f = fixture();
  try {
    const controller = new AbortController();
    const runAgent = vi.fn<WorkflowAgentRunner>(async () => {
      controller.abort();
      return reply(work(1));
    });
    await expect(
      runWorkflow(script, {
        args: { ...task, consultation },
        checkpoint: f.options,
        signal: controller.signal,
        runAgent,
      }),
    ).rejects.toThrow();
    await expect(
      runWorkflow(script, {
        args: { ...task, consultation },
        checkpoint: f.options,
        runAgent,
      }),
    ).rejects.toThrow();
    expect(runAgent).toHaveBeenCalledOnce();
  } finally {
    f.clean();
  }
});

it.each([1, 2])(
  "resumes after %i committed steps without repeating work",
  async (completed) => {
    const f = fixture();
    try {
      const args = { ...task, consultation };
      const job = openCheckpoint(f.options, process.cwd(), script, args, 100);
      const run = job.startFlow(args);
      for (const value of [work(1), review(2)].slice(0, completed)) {
        const step = run.next()!;
        const prompt = run.prompt();
        await job.begin(prompt, {
          ...opts,
          id: step.operation,
          label: step.role,
          flowProfile: step.profile,
        });
        const usage = {
          input: 1,
          output: 2,
          totalTokens: 3,
          cacheRead: 0,
          cacheWrite: 0,
          costUsd: 0,
          turns: 1,
        };
        job.dispatch(step.operation).observe(usage);
        const { attempts, completeness, ...totals } = job.usage();
        job.commit(step.operation, JSON.stringify(value), totals);
        run.accept(step.operation, JSON.stringify(value));
      }
      job.close();
      const before = inspectCheckpoint(f.options, process.cwd())?.flow;
      expect(before?.history).toHaveLength(completed);
      expect(before?.next?.role).toBe(completed === 1 ? "payments" : undefined);
      const runAgent = vi
        .fn<WorkflowAgentRunner>()
        .mockResolvedValue(reply(review(2)));
      expect(
        await runWorkflow(script, {
          args,
          runAgent,
          checkpoint: f.options,
          budgetTotal: 100,
        }),
      ).toMatchObject({
        result: [{ state: "done", owner: "returns" }, 4],
        usage: { attempts: 2 },
      });
      expect(runAgent).toHaveBeenCalledTimes(2 - completed);
    } finally {
      f.clean();
    }
  },
);

it("rejects a check of a different proposal even with the same revision label", () => {
  const run = new FlowRun({ ...task, consultation });
  run.accept(operation(1), JSON.stringify({ ...work(1), output: "changed" }));
  run.accept(run.next()!.operation, JSON.stringify(review(2)));
  expect(run.result().reason).toBe("invalid_response");
});
it("binds ordinary named agent identity for compatibility with #336", async () => {
  const f = fixture();
  try {
    const job = f.open();
    const options = {
      id: "same",
      isolation: "in-process" as const,
      agent: "returns",
    };
    await job.begin("prompt", options);
    job.dispatch("same");
    job.commit("same", "saved", {
      input: 1,
      output: 2,
      totalTokens: 3,
      cacheRead: 0,
      cacheWrite: 0,
      costUsd: 0,
      turns: 1,
    });
    job.close();
    const retry = f.open();
    try {
      expect(() =>
        retry.begin("prompt", { ...options, agent: "payments" }),
      ).toThrow("replay_diverged");
      expect((await retry.begin("prompt", options))?.result.value).toBe(
        "saved",
      );
    } finally {
      retry.close();
    }
  } finally {
    f.clean();
  }
});

it("reassigns only on explicit preference and rejects late replies from the old instance", () => {
  const old = "00000000-0000-4000-8000-000000000001",
    fresh = "00000000-0000-4000-8000-000000000002";
  for (const mode of ["require", "prefer"] as const) {
    const run = new FlowRun(
      validateFlowTask({
        ...task,
        owner: { ...task.owner, assignment: { mode, instanceId: old } },
      }),
      mode === "prefer" ? fresh : undefined,
    );
    const op = run.next()!.operation;
    run.accept(op, null, "Flow instance missing before launch.");
    if (mode === "require") {
      expect(run.result().reason).toBe("instance_missing");
      continue;
    }
    expect(run.instance).toEqual({ id: fresh, create: true });
    for (let i = 0; i < 2; i++) expect(() => run.accept(op, "late")).toThrow();
    const operation = run.next()!.operation;
    run.accept(
      operation,
      JSON.stringify({ operation, output: "ok", revision: "r" }),
    );
    expect(run.result()).toMatchObject({
      ownerGeneration: 2,
      instanceId: fresh,
      state: "done",
    });
  }
});

it.each(["prefer", "require", "create"])(
  "replays %s assignment without a second dispatch",
  async (mode) => {
    const f = fixture();
    try {
      const old = "00000000-0000-4000-8000-000000000001";
      const args = {
        ...task,
        owner: {
          ...task.owner,
          assignment: mode === "create" ? { mode } : { mode, instanceId: old },
        },
      };
      const runner = vi.fn<WorkflowAgentRunner>(
        async ({ flowInstance, prompt }) => {
          if (flowInstance?.id === old)
            throw new WorkflowAgentRejection(
              "Flow instance missing before launch.",
            );
          expect(flowInstance?.create).toBe(true);
          return reply({
            operation: JSON.parse(prompt.split("\n")[1]).step.operation,
            output: "ok",
            revision: "r",
          });
        },
      );
      for (let i = 0; i < 2; i++)
        expect(
          await runWorkflow(script, {
            args,
            checkpoint: f.options,
            runAgent: runner,
          }),
        ).toMatchObject({
          result: [
            {
              state: mode === "require" ? "blocked" : "done",
              ownerGeneration: mode === "prefer" ? 2 : 1,
            },
            mode === "require" ? 0 : 2,
          ],
        });
      expect(runner).toHaveBeenCalledTimes(mode === "prefer" ? 2 : 1);
      expect(inspectCheckpoint(f.options, process.cwd())?.flow).toMatchObject({
        instanceId: runner.mock.calls.at(-1)![0].flowInstance!.id,
      });
    } finally {
      f.clean();
    }
  },
);

it("routes corrections to the selected instance and restores the saved proposal on explicit reassignment", async () => {
  const f = fixture();
  try {
    const instanceId = "00000000-0000-4000-8000-000000000001",
      onMissing = "00000000-0000-4000-8000-000000000002";
    const args = {
      ...task,
      consultation,
      owner: {
        ...task.owner,
        assignment: { mode: "reassign", instanceId, onMissing },
      },
    };
    const runner = vi.fn<WorkflowAgentRunner>(
      async ({ flowInstance, prompt }) => {
        const { step, previous, feedback } = JSON.parse(prompt.split("\n")[1]);
        const { operation, attempt, revision } = step;
        if (step.kind === "consult") {
          expect(flowInstance).toBeUndefined();
          return reply({
            operation,
            revision,
            verdict: attempt === 2 ? "changes" : "approved",
            feedback: "rounding",
          });
        }
        expect(flowInstance).toEqual({
          id: attempt < 4 ? instanceId : onMissing,
          create: false,
        });
        if (attempt === 3)
          throw new WorkflowAgentRejection(
            "Flow instance missing before launch.",
          );
        if (attempt === 4) {
          expect(previous).toBe("proposal");
          expect(feedback).toBe("rounding");
        }
        return reply({
          operation,
          revision: "r" + attempt,
          output: attempt === 1 ? "proposal" : "fixed",
        });
      },
    );
    for (let i = 0; i < 2; i++)
      expect(
        await runWorkflow(script, {
          args,
          checkpoint: f.options,
          runAgent: runner,
        }),
      ).toMatchObject({
        result: [
          { ownerGeneration: 2, instanceId: onMissing, output: "fixed" },
          8,
        ],
      });
    expect(runner).toHaveBeenCalledTimes(5);
  } finally {
    f.clean();
  }
});
