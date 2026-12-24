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
  run.accept("flow:1", null);
  expect(() => run.accept("flow:1", null)).toThrow();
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
  id: "flow:1",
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
    job.dispatch("flow:1");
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
      flow: { owner: "returns", next: { role: "returns" } },
    });
  } finally {
    f.clean();
  }
});
