import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { it, expect, vi } from "vitest";
import { WorkflowAgentRejection } from "../src/workflow-core";
import type { WorkflowAgentRunner } from "../src/workflow-core";
import { runWorkflow } from "../src/workflow-worker";
import { inspectCheckpoint } from "../src/workflow-checkpoint";

const task = {
  id: "refund-1",
  version: "v1",
  goal: "Refund",
  acceptance: "Balanced",
  owner: { role: "returns", profile: "merchant" },
  checks: [
    { role: "payments", profile: "accountant" },
    { role: "risk", profile: "auditor" },
  ],
};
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
function payload(prompt: string) {
  return JSON.parse(prompt.split("\n")[1]) as {
    step: {
      operation: string;
      role: string;
      profile: string;
      kind: "work" | "consult";
      revision: string;
      attempt: number;
    };
    previous: string | null;
    feedback: string | null;
  };
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "flow-"));
  const options = { root, runId: "task", sessionId: "s", model: "test" };
  return {
    options,
    clean: () => rmSync(root, { recursive: true, force: true }),
  };
}
function gate(count: number) {
  let arrived = 0;
  let release!: () => void;
  let fail!: (error: Error) => void;
  const open = new Promise<void>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  const timer = setTimeout(
    () => fail(new Error("Checks did not dispatch concurrently.")),
    2000,
  );
  return {
    async arrive() {
      arrived++;
      if (arrived === count) {
        clearTimeout(timer);
        release();
      }
      await open;
    },
    cancel: () => clearTimeout(timer),
  };
}

it("dispatches checks concurrently, commits out of order, and replays in declaration order", async () => {
  const f = fixture();
  const both = gate(2);
  let releasePayments!: () => void;
  const paymentsReleased = new Promise<void>(
    (resolve) => (releasePayments = resolve),
  );
  const started: string[] = [];
  const completed: string[] = [];
  try {
    const runner = vi.fn<WorkflowAgentRunner>(async ({ prompt }) => {
      const { step } = payload(prompt);
      if (step.kind === "work")
        return reply({
          operation: step.operation,
          revision: "r1",
          output: "balance 1",
        });
      await both.arrive();
      if (step.role === "risk") {
        setTimeout(releasePayments, 0);
        return reply({
          operation: step.operation,
          revision: "r1",
          verdict: "approved",
          feedback: "risk ok",
        });
      }
      await paymentsReleased;
      return reply({
        operation: step.operation,
        revision: "r1",
        verdict: "approved",
        feedback: "payments ok",
      });
    });
    const first = await runWorkflow(script, {
      args: task,
      checkpoint: f.options,
      runAgent: runner,
      onProgress: (progress) => {
        if (progress.kind === "agent_start" && progress.label)
          started.push(progress.label);
        if (progress.kind === "agent_done" && progress.label)
          completed.push(progress.label);
      },
    });
    expect(first).toMatchObject({
      result: [
        {
          state: "done",
          history: [
            { role: "returns", kind: "work" },
            { role: "payments", kind: "consult", outcome: "approved" },
            { role: "risk", kind: "consult", outcome: "approved" },
          ],
        },
        6,
      ],
      usage: { attempts: 3, output: 6 },
    });
    expect(started).toEqual(["returns", "payments", "risk"]);
    expect(completed).toEqual(["returns", "risk", "payments"]);
    expect(runner).toHaveBeenCalledTimes(3);
    expect(inspectCheckpoint(f.options, process.cwd())?.flow).toMatchObject({
      state: "done",
      history: [{ role: "returns" }, { role: "payments" }, { role: "risk" }],
    });

    const replay = vi.fn<WorkflowAgentRunner>(async () => {
      throw new Error("Replay must not call the runner.");
    });
    const second = await runWorkflow(script, {
      args: task,
      checkpoint: f.options,
      runAgent: replay,
    });
    expect(second.result).toEqual(first.result);
    expect(second.usage).toMatchObject({ attempts: 3, output: 6 });
    expect(replay).not.toHaveBeenCalled();
    expect(runner).toHaveBeenCalledTimes(3);
  } finally {
    both.cancel();
    f.clean();
  }
});

it("blocks when one check fails after the other approves", async () => {
  const f = fixture();
  const both = gate(2);
  try {
    const runner = vi.fn<WorkflowAgentRunner>(async ({ prompt }) => {
      const { step } = payload(prompt);
      if (step.kind === "work")
        return reply({
          operation: step.operation,
          revision: "r1",
          output: "balance 1",
        });
      await both.arrive();
      if (step.role === "payments")
        throw new WorkflowAgentRejection("payments failed");
      return reply({
        operation: step.operation,
        revision: "r1",
        verdict: "approved",
        feedback: "risk ok",
      });
    });
    const outcome = await runWorkflow(script, {
      args: task,
      checkpoint: f.options,
      runAgent: runner,
    });
    expect(outcome.result).toMatchObject([
      { state: "blocked", reason: "agent_failure", output: null },
      expect.any(Number),
    ]);
    expect(outcome.usage.attempts).toBe(3);
    expect(runner).toHaveBeenCalledTimes(3);
    expect(inspectCheckpoint(f.options, process.cwd())?.flow).toMatchObject({
      state: "blocked",
      reason: "agent_failure",
      history: [
        { role: "returns", outcome: "ready" },
        { role: "payments", outcome: "failed" },
        { role: "risk", outcome: "approved" },
      ],
    });
  } finally {
    both.cancel();
    f.clean();
  }
});

it("blocks on cancellation and does not reopen on resume", async () => {
  const f = fixture();
  const both = gate(2);
  const controller = new AbortController();
  try {
    const runner = vi.fn<WorkflowAgentRunner>(async ({ prompt }) => {
      const { step } = payload(prompt);
      if (step.kind === "work")
        return reply({
          operation: step.operation,
          revision: "r1",
          output: "balance 1",
        });
      await both.arrive();
      if (step.role === "payments")
        controller.abort({
          source: "cancel_subagent",
          reason: "explicit_cancel",
        });
      return reply({
        operation: step.operation,
        revision: "r1",
        verdict: "approved",
        feedback: "ok",
      });
    });
    await expect(
      runWorkflow(script, {
        args: task,
        checkpoint: f.options,
        signal: controller.signal,
        runAgent: runner,
      }),
    ).rejects.toThrow();
    expect(inspectCheckpoint(f.options, process.cwd())?.flow).toMatchObject({
      state: "cancelled",
      reason: "cancelled",
    });
    const retry = vi.fn<WorkflowAgentRunner>(async () => {
      throw new Error("Cancelled work must not call the runner.");
    });
    await expect(
      runWorkflow(script, {
        args: task,
        checkpoint: f.options,
        runAgent: retry,
      }),
    ).rejects.toThrow(/cancelled/i);
    expect(retry).not.toHaveBeenCalled();
  } finally {
    both.cancel();
    f.clean();
  }
});

it("sends corrections to the owner and rechecks everyone", async () => {
  const f = fixture();
  try {
    const runner = vi.fn<WorkflowAgentRunner>(async ({ prompt }) => {
      const { step, previous, feedback } = payload(prompt);
      if (step.kind === "work") {
        const round = step.attempt === 1 ? 1 : 2;
        expect(previous).toBe(round === 1 ? null : "draft");
        if (round === 2) expect(feedback).toContain("rounding");
        return reply({
          operation: step.operation,
          revision: "r" + round,
          output: round === 1 ? "draft" : "fixed",
        });
      }
      const verdict =
        step.revision === "r1" && step.role === "payments"
          ? "changes"
          : "approved";
      return reply({
        operation: step.operation,
        revision: step.revision,
        verdict,
        feedback: verdict === "changes" ? "rounding" : "ok",
      });
    });
    const outcome = await runWorkflow(script, {
      args: task,
      checkpoint: f.options,
      runAgent: runner,
    });
    expect(outcome.result).toMatchObject([
      {
        state: "done",
        output: "fixed",
        history: [
          { role: "returns", kind: "work", revision: "r1" },
          {
            role: "payments",
            kind: "consult",
            revision: "r1",
            outcome: "changes",
          },
          {
            role: "risk",
            kind: "consult",
            revision: "r1",
            outcome: "approved",
          },
          { role: "returns", kind: "work", revision: "r2" },
          {
            role: "payments",
            kind: "consult",
            revision: "r2",
            outcome: "approved",
          },
          {
            role: "risk",
            kind: "consult",
            revision: "r2",
            outcome: "approved",
          },
        ],
      },
      12,
    ]);
    expect(runner).toHaveBeenCalledTimes(6);
    const checks = runner.mock.calls
      .map(([request]) => payload(request.prompt))
      .filter(({ step }) => step.kind === "consult");
    expect(
      checks
        .filter(({ step }) => step.revision === "r1")
        .map(({ step }) => step.role),
    ).toEqual(["payments", "risk"]);
    expect(
      checks
        .filter(({ step }) => step.revision === "r2")
        .map(({ step }) => step.role),
    ).toEqual(["payments", "risk"]);
  } finally {
    f.clean();
  }
});

it("stops on an interrupted reviewer after the other committed", async () => {
  const f = fixture();
  const both = gate(2);
  const controller = new AbortController();
  try {
    const runner = vi.fn<WorkflowAgentRunner>(async ({ prompt, signal }) => {
      const { step } = payload(prompt);
      if (step.kind === "work")
        return reply({
          operation: step.operation,
          revision: "r1",
          output: "balance 1",
        });
      await both.arrive();
      if (step.role === "payments") {
        setTimeout(() => controller.abort(), 0);
        return reply({
          operation: step.operation,
          revision: "r1",
          verdict: "approved",
          feedback: "payments ok",
        });
      }
      await new Promise<void>((resolve) => {
        if (signal?.aborted) resolve();
        else signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return reply({
        operation: step.operation,
        revision: "r1",
        verdict: "approved",
        feedback: "risk ok",
      });
    });
    await expect(
      runWorkflow(script, {
        args: task,
        checkpoint: f.options,
        signal: controller.signal,
        runAgent: runner,
      }),
    ).rejects.toThrow();
    expect(inspectCheckpoint(f.options, process.cwd())?.flow).toMatchObject({
      state: "uncertain",
      history: [{ role: "returns" }, { role: "payments" }],
      next: { role: "risk" },
    });
    const resume = vi.fn<WorkflowAgentRunner>(async () => {
      throw new Error("Resume must not repeat work.");
    });
    await expect(
      runWorkflow(script, {
        args: task,
        checkpoint: f.options,
        runAgent: resume,
      }),
    ).rejects.toThrow(/Uncertain/);
    expect(resume).not.toHaveBeenCalled();
    expect(runner).toHaveBeenCalledTimes(3);
  } finally {
    both.cancel();
    f.clean();
  }
});
