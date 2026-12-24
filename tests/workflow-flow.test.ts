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
