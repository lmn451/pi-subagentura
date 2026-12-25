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
import {
  FlowCheckRound,
  FlowRun,
  validateFlowTask,
} from "../src/workflow-flow";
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

const secondReviewer = {
  role: "risk",
  profile: "auditor",
};
const multiReviewers = [consultation, secondReviewer];
const owner = {
  role: task.owner.role,
  profile: task.owner.profile,
  instanceId: "00000000-0000-4000-8000-000000000001",
  generation: 2,
};
type MultiRoundOptions = ConstructorParameters<typeof FlowCheckRound>[0];
function multiRound(overrides: Partial<MultiRoundOptions> = {}) {
  return new FlowCheckRound({
    task: { ...task, consultation },
    reviewers: multiReviewers,
    owner,
    revision: "r1",
    output: "balance 1",
    feedback: null,
    firstAttempt: 2,
    maxCorrections: 1,
    ...overrides,
  });
}
function roundReply(
  step: { operation: string },
  verdict: string,
  feedback: string,
) {
  return JSON.stringify({
    operation: step.operation,
    revision: "r1",
    verdict,
    feedback,
  });
}
it("derives frozen ordered reviewer operations and attempts in declaration order", () => {
  const reviewers = [{ ...consultation }, { ...secondReviewer }];
  const round = multiRound({ reviewers });
  reviewers[0].role = "mutated";
  const steps = round.steps;
  expect(steps.map((step) => [step.role, step.profile, step.attempt])).toEqual([
    ["payments", "accountant", 2],
    ["risk", "auditor", 3],
  ]);
  expect(steps[0].operation).toBe(
    "flow:" +
      createHash("sha256")
        .update(
          JSON.stringify([
            owner.instanceId,
            owner.generation,
            task.id,
            task.version,
            consultation.role,
            consultation.profile,
            2,
            "r1",
            "balance 1",
          ]),
        )
        .digest("hex"),
  );
  for (const step of steps) expect(step).not.toHaveProperty("instanceId");
  expect(() =>
    multiRound({
      reviewers: [consultation, { ...secondReviewer, role: "payments" }],
    }),
  ).toThrow();
  expect(() =>
    multiRound({
      reviewers: [consultation, { ...secondReviewer, profile: "accountant" }],
    }),
  ).toThrow();
  expect(() => multiRound({ reviewers: [] })).toThrow();
});
it.each([false, true])(
  "records identical history, feedback and outcome for completion order reversed=%s",
  (reversed) => {
    const round = multiRound();
    const [first, second] = round.steps;
    expect(round.prompt()).toContain(JSON.stringify(first));
    const entries = [
      [first, roundReply(first, "approved", "first ok")],
      [second, roundReply(second, "approved", "second ok")],
    ] as const;
    const ordered = reversed ? [...entries].reverse() : entries;
    for (const [index, [step, raw]] of ordered.entries()) {
      round.accept(step.operation, raw);
      if (index === 0) expect(round.result()).toBeUndefined();
      else
        expect(round.result()).toEqual({
          status: "approved",
          feedback: "first ok\nsecond ok",
        });
    }
    expect(round.result()).toEqual({
      status: "approved",
      feedback: "first ok\nsecond ok",
    });
    expect(round.history).toEqual([
      {
        ...first,
        revision: "r1",
        outcome: "approved",
      },
      {
        ...second,
        revision: "r1",
        outcome: "approved",
      },
    ]);
  },
);
it("waits for all reviewers and aggregates mixed verdicts in declaration order", () => {
  const round = multiRound();
  const [first, second] = round.steps;
  round.accept(second.operation, roundReply(second, "changes", "second fix"));
  expect(round.result()).toBeUndefined();
  expect(() => round.accept(second.operation, "late")).toThrow();
  expect(() => round.accept("flow:unknown", "late")).toThrow();
  expect(round.history.map((event) => event.outcome)).toEqual(["changes"]);
  round.accept(first.operation, roundReply(first, "approved", "first ok"));
  expect(round.result()).toEqual({
    status: "changes",
    feedback: "second fix",
    nextCorrections: 1,
  });
});
it("charges one correction for two change requests at the limit", () => {
  const round = multiRound({ maxCorrections: 1, corrections: 0 });
  const [first, second] = round.steps;
  round.accept(first.operation, roundReply(first, "changes", "first fix"));
  round.accept(second.operation, roundReply(second, "changes", "second fix"));
  expect(round.result()).toEqual({
    status: "changes",
    feedback: "first fix\nsecond fix",
    nextCorrections: 1,
  });
  const limited = multiRound({ maxCorrections: 1, corrections: 1 });
  const [limitedFirst, limitedSecond] = limited.steps;
  limited.accept(
    limitedFirst.operation,
    roundReply(limitedFirst, "changes", "first fix"),
  );
  limited.accept(
    limitedSecond.operation,
    roundReply(limitedSecond, "changes", "second fix"),
  );
  expect(limited.result()).toEqual({
    status: "correction_limit",
    feedback: "first fix\nsecond fix",
  });
});
it("rejects stale, duplicate and late replies without mutation", () => {
  const round = multiRound();
  const [first, second] = round.steps;
  const before = round.history;
  const changedOutput =
    "flow:" +
    createHash("sha256")
      .update(
        JSON.stringify([
          owner.instanceId,
          owner.generation,
          task.id,
          task.version,
          consultation.role,
          consultation.profile,
          2,
          "r1",
          "changed output",
        ]),
      )
      .digest("hex");
  expect(changedOutput).not.toBe(first.operation);
  for (const bad of [
    () => round.accept("flow:unknown", roundReply(first, "approved", "x")),
    () =>
      round.accept(
        changedOutput,
        roundReply({ operation: changedOutput }, "approved", "x"),
      ),
  ])
    expect(bad).toThrow();
  expect(round.history).toEqual(before);
  expect(round.next()).toEqual(first);
  round.accept(first.operation, roundReply(first, "approved", "ok"));
  expect(() => round.accept(first.operation, "duplicate")).toThrow();
  round.accept(second.operation, roundReply(second, "approved", "ok"));
  expect(round.result()?.status).toBe("approved");
  expect(() => round.accept(first.operation, "late")).toThrow();
  expect(() => round.accept(second.operation, "late")).toThrow();
  expect(round.history).toHaveLength(2);
});
it("blocks malformed revisions inside current operations after sibling settles", () => {
  for (const index of [0, 1]) {
    const round = multiRound();
    const [first, second] = round.steps;
    const target = index === 0 ? first : second;
    const sibling = index === 0 ? second : first;
    round.accept(
      target.operation,
      JSON.stringify({
        operation: target.operation,
        revision: "stale",
        verdict: "approved",
        feedback: "x",
      }),
    );
    expect(round.result()).toBeUndefined();
    round.accept(sibling.operation, roundReply(sibling, "approved", "ok"));
    expect(round.result()).toEqual({
      status: "blocked",
      reason: "invalid_response",
      feedback: null,
    });
  }
});
it("blocks malformed and failed reviews", () => {
  const round = multiRound();
  const [first, second] = round.steps;
  round.accept(second.operation, "{");
  round.accept(first.operation, roundReply(first, "approved", "ok"));
  expect(round.result()).toEqual({
    status: "blocked",
    reason: "invalid_response",
    feedback: null,
  });
  const failed = multiRound();
  const [failedFirst, failedSecond] = failed.steps;
  failed.accept(failedFirst.operation, null);
  failed.accept(
    failedSecond.operation,
    roundReply(failedSecond, "approved", "ok"),
  );
  expect(failed.result()).toEqual({
    status: "blocked",
    reason: "agent_failure",
    feedback: null,
  });
  for (const raw of [
    JSON.stringify({
      operation: first.operation,
      revision: "wrong",
      verdict: "approved",
      feedback: "ok",
    }),
    JSON.stringify({
      operation: first.operation,
      revision: "r1",
      verdict: "changes",
      feedback: "   ",
    }),
  ]) {
    const changed = multiRound();
    changed.accept(changed.steps[0].operation, raw);
    changed.accept(
      changed.steps[1].operation,
      roundReply(changed.steps[1], "approved", "ok"),
    );
    expect(changed.result()).toEqual({
      status: "blocked",
      reason: "invalid_response",
      feedback: null,
    });
  }
});
it("requires all checks again after a new proposal", () => {
  const run = new FlowRun({ ...task, consultation });
  const workOp = run.next()!;
  run.accept(
    workOp.operation,
    JSON.stringify({
      operation: workOp.operation,
      revision: "r1",
      output: "one",
    }),
  );
  const firstCheck = run.next()!;
  run.accept(
    firstCheck.operation,
    JSON.stringify({
      operation: firstCheck.operation,
      revision: "r1",
      verdict: "changes",
      feedback: "fix",
    }),
  );
  expect(() => run.result()).toThrow();
  const nextWork = run.next()!;
  run.accept(
    nextWork.operation,
    JSON.stringify({
      operation: nextWork.operation,
      revision: "r2",
      output: "two",
    }),
  );
  const secondCheck = run.next()!;
  expect(secondCheck.revision).toBe("r2");
  expect(secondCheck.attempt).toBe(4);
  run.accept(
    secondCheck.operation,
    JSON.stringify({
      operation: secondCheck.operation,
      revision: "r2",
      verdict: "approved",
      feedback: "ok",
    }),
  );
  expect(run.result()).toMatchObject({ state: "done", output: "two" });
});
const checks = [
  { role: "payments", profile: "accountant" },
  { role: "risk", profile: "auditor" },
];
const checkedTask = { ...task, checks };
function acceptWork(run: FlowRun, revision: string, output: string) {
  const step = run.next()!;
  run.accept(
    step.operation,
    JSON.stringify({ operation: step.operation, revision, output }),
  );
}
function acceptCheck(
  run: FlowRun,
  step: { operation: string },
  revision: string,
  verdict = "approved",
  feedback = "ok",
) {
  run.accept(
    step.operation,
    JSON.stringify({
      operation: step.operation,
      revision,
      verdict,
      feedback,
    }),
  );
}
it("validates distinct checks, limits, and consultation exclusivity", () => {
  expect(validateFlowTask(checkedTask).checks).toEqual(checks);
  for (const bad of [
    { ...task, checks: [] },
    {
      ...task,
      checks: Array.from({ length: 5 }, (_, i) => ({
        role: "r" + i,
        profile: "p" + i,
      })),
    },
    {
      ...task,
      checks: [checks[0], { ...checks[1], role: "payments" }],
    },
    {
      ...task,
      checks: [checks[0], { ...checks[1], profile: "accountant" }],
    },
    {
      ...task,
      checks: [{ role: task.owner.role, profile: "other" }],
    },
    {
      ...task,
      checks: [{ role: "other", profile: task.owner.profile }],
    },
    { ...checkedTask, consultation },
    { ...task, consultation, maxCorrections: 1 },
    { ...checkedTask, maxCorrections: 9 },
    { ...task, checks: [{ ...checks[0], reason: "extra" }] },
  ])
    expect(() => validateFlowTask(bad)).toThrow();
});
it.each([false, true])(
  "accepts reversed partial and full check replies with independent history",
  (reversed) => {
    const run = new FlowRun(checkedTask);
    acceptWork(run, "r1", "one");
    const pending = run.pendingSteps();
    expect(pending).toHaveLength(2);
    expect(run.next()).toEqual(pending[0]);
    expect(run.prompt(pending[1]!)).toContain(JSON.stringify(pending[1]));
    const replies = [
      [pending[0]!, "first ok"],
      [pending[1]!, "second ok"],
    ] as const;
    const ordered = reversed ? [...replies].reverse() : replies;
    acceptCheck(run, ordered[0][0], "r1", "approved", ordered[0][1]);
    expect(run.pendingSteps()).toHaveLength(1);
    expect(run.next()!.operation).not.toBe(ordered[0][0].operation);
    expect(() => run.accept(ordered[0][0].operation, "late")).toThrow();
    expect(() => run.prompt(ordered[0][0])).toThrow();
    acceptCheck(run, ordered[1][0], "r1", "approved", ordered[1][1]);
    expect(run.result()).toMatchObject({ state: "done", output: "one" });
    expect(run.history.map((event) => event.outcome)).toEqual([
      "ready",
      "approved",
      "approved",
    ]);
    expect(run.history.map((event) => event.role)).toEqual([
      "returns",
      "payments",
      "risk",
    ]);
  },
);
it("blocks a failed reviewer and ignores late sibling replies", () => {
  const run = new FlowRun(checkedTask);
  acceptWork(run, "r1", "one");
  const [first, second] = run.pendingSteps();
  run.accept(second!.operation, null);
  expect(run.pendingSteps()).toEqual([first]);
  acceptCheck(run, first!, "r1");
  expect(run.result()).toMatchObject({
    state: "blocked",
    reason: "agent_failure",
  });
  expect(run.pendingSteps()).toEqual([]);
  expect(() => run.accept(second!.operation, null)).toThrow();
});
it("rechecks every reviewer after a correction and preserves owner generation", () => {
  const old = "00000000-0000-4000-8000-000000000001";
  const fresh = "00000000-0000-4000-8000-000000000002";
  const run = new FlowRun(
    validateFlowTask({
      ...checkedTask,
      owner: {
        ...task.owner,
        assignment: { mode: "prefer", instanceId: old },
      },
    }),
    fresh,
  );
  const missing = run.next()!;
  run.accept(missing.operation, null, "Flow instance missing before launch.");
  expect(run.generation).toBe(2);
  expect(run.pendingSteps()[0].instanceId).toBe(fresh);
  acceptWork(run, "r1", "one");
  const firstRound = run.pendingSteps();
  expect(firstRound).toHaveLength(2);
  expect(firstRound.map((step) => step.instanceId)).toEqual([
    undefined,
    undefined,
  ]);
  acceptCheck(run, firstRound[0]!, "r1", "changes", "fix one");
  expect(run.pendingSteps()).toEqual([firstRound[1]]);
  acceptCheck(run, firstRound[1]!, "r1", "approved");
  expect(run.next()!.kind).toBe("work");
  expect(run.next()!.instanceId).toBe(fresh);
  acceptWork(run, "r2", "two");
  const secondRound = run.pendingSteps();
  expect(secondRound).toHaveLength(2);
  expect(secondRound.map((step) => step.revision)).toEqual(["r2", "r2"]);
  expect(secondRound[0].attempt).toBe(6);
  expect(secondRound[1].attempt).toBe(7);
  for (const step of secondRound) acceptCheck(run, step, "r2");
  expect(run.result()).toMatchObject({
    state: "done",
    output: "two",
    ownerGeneration: 2,
    instanceId: fresh,
  });
});
it("stops checks at maxCorrections of 0", () => {
  const run = new FlowRun({ ...checkedTask, maxCorrections: 0 });
  acceptWork(run, "r1", "one");
  const [first, second] = run.pendingSteps();
  acceptCheck(run, first!, "r1", "changes", "fix one");
  acceptCheck(run, second!, "r1");
  expect(run.result()).toMatchObject({
    state: "blocked",
    reason: "correction_limit",
    output: null,
  });
  expect(run.pendingSteps()).toEqual([]);
});
it("does not reopen a cancelled checked task on a late reply", async () => {
  const f = fixture();
  try {
    const controller = new AbortController();
    const runAgent = vi.fn<WorkflowAgentRunner>(async ({ prompt }) => {
      const { step } = JSON.parse(prompt.split("\n")[1]);
      if (step.kind === "work")
        return reply({
          operation: step.operation,
          revision: "r1",
          output: "one",
        });
      controller.abort();
      return reply({
        operation: step.operation,
        revision: "r1",
        verdict: "approved",
        feedback: "ok",
      });
    });
    await expect(
      runWorkflow(script, {
        args: checkedTask,
        checkpoint: f.options,
        signal: controller.signal,
        runAgent,
      }),
    ).rejects.toThrow();
    await expect(
      runWorkflow(script, {
        args: checkedTask,
        checkpoint: f.options,
        runAgent,
      }),
    ).rejects.toThrow();
    expect(runAgent).toHaveBeenCalledTimes(2);
  } finally {
    f.clean();
  }
});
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
