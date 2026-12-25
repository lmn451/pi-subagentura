import { it, expect } from "vitest";
import { FlowRun, validateFlowTask } from "../src/workflow-flow";
import { makeGate } from "../src/workflow-flow-gate";

const base = {
  id: "refund-1",
  version: "v1",
  goal: "Refund",
  acceptance: "Balanced",
  owner: { role: "returns", profile: "merchant" },
};
const gate = {
  questions: [
    {
      id: "approve",
      question: "Approve the refund?",
      options: ["yes", "no"],
    },
  ],
  timeoutMs: 1000,
};
const task = { ...base, gate };

function acceptWork(run: FlowRun, revision: string, output: string) {
  const step = run.next()!;
  run.accept(
    step.operation,
    JSON.stringify({ operation: step.operation, revision, output }),
  );
  return step;
}

it("validates gate transfer targets and canonicalizes the policy", () => {
  const normalized = validateFlowTask({
    ...task,
    gate: {
      ...gate,
      transfer: { role: "specialist", profile: "expert", reason: "Need help" },
    },
  });
  expect(normalized.gate).toEqual({
    ...gate,
    transfer: { role: "specialist", profile: "expert", reason: "Need help" },
  });
  for (const transfer of [
    { role: "returns", profile: "expert", reason: "x" },
    { role: "specialist", profile: "merchant", reason: "x" },
  ])
    expect(() =>
      validateFlowTask({ ...task, gate: { ...gate, transfer } }),
    ).toThrow();
  expect(() =>
    validateFlowTask({
      ...base,
      checks: [{ role: "payments", profile: "accountant" }],
      gate: {
        ...gate,
        transfer: { role: "payments", profile: "other", reason: "x" },
      },
    }),
  ).toThrow();
  for (const transfer of [
    { role: "payments", profile: "other", reason: "x" },
    { role: "other", profile: "accountant", reason: "x" },
  ])
    expect(() =>
      validateFlowTask({
        ...base,
        consultation: {
          role: "payments",
          profile: "accountant",
          reason: "Review",
          maxCorrections: 1,
        },
        gate: { ...gate, transfer },
      }),
    ).toThrow();
});

it("requires a decision at a direct gate and exposes no next or result", () => {
  const run = new FlowRun(task);
  acceptWork(run, "r1", "one");
  expect(run.gate?.id).toMatch(/^[0-9a-f]{64}$/);
  expect(run.next()).toBeUndefined();
  expect(run.pendingSteps()).toEqual([]);
  expect(() => run.result()).toThrow();
  const id = run.gate!.id;
  run.decide(id, { action: "approve", answers: [0] });
  expect(run.gate).toBeUndefined();
  expect(run.result()).toMatchObject({
    state: "done",
    reason: "accepted",
    output: "one",
    ownerGeneration: 1,
    decisions: [
      {
        gateId: id,
        action: "approve",
        answers: ["yes"],
      },
    ],
  });
  expect(run.result().history.map((event) => event.outcome)).toEqual(["ready"]);
});

it("rejects stale ids, duplicate decisions and invalid answers without mutation", () => {
  const run = new FlowRun(task);
  acceptWork(run, "r1", "one");
  const id = run.gate!.id;
  for (const [candidate, decision] of [
    ["flow:stale", { action: "approve", answers: [0] }],
    [id, { action: "approve", answers: [] }],
    [id, { action: "expired", answers: [0] }],
  ] satisfies Array<
    [string, { action: "approve" | "expired"; answers: number[] }]
  >)
    expect(() => run.decide(candidate, decision)).toThrow();
  expect(run.gate?.id).toBe(id);
  expect(() => run.result()).toThrow();
  run.decide(id, { action: "approve", answers: [0] });
  expect(() => run.decide(id, { action: "approve", answers: [0] })).toThrow();
  expect(run.decisions).toHaveLength(1);
});

it("consumes maxCorrections on gate changes and returns feedback with the proposal", () => {
  const run = new FlowRun({ ...task, maxCorrections: 1 });
  acceptWork(run, "r1", "one");
  const firstId = run.gate!.id;
  run.decide(firstId, { action: "changes", answers: [1] });
  expect(() => run.result()).toThrow();
  const next = run.next()!;
  expect(next.kind).toBe("work");
  const prompt = JSON.parse(run.prompt().split("\n")[1]);
  expect(prompt.previous).toBe("one");
  expect(prompt.feedback).toContain("Gate changes requested.");
  expect(prompt.feedback).toContain("Approve the refund?: no");
  expect(prompt.decisions).toEqual([
    { gateId: firstId, action: "changes", answers: ["no"] },
  ]);
  acceptWork(run, "r2", "two");
  expect(run.gate!.id).not.toBe(firstId);
  run.decide(run.gate!.id, { action: "changes", answers: [0] });
  expect(run.result()).toMatchObject({
    state: "blocked",
    reason: "correction_limit",
    output: null,
  });
});

it("blocks a proposal that reuses the previous revision", () => {
  const run = new FlowRun(task);
  acceptWork(run, "r1", "one");
  run.decide(run.gate!.id, { action: "changes", answers: [1] });
  acceptWork(run, "r1", "changed");
  expect(run.result()).toMatchObject({
    state: "blocked",
    reason: "invalid_response",
  });
});

it("transfers once to a fresh specialist and rejects late old owner replies", () => {
  const policy = {
    ...gate,
    transfer: { role: "specialist", profile: "expert", reason: "Need review" },
  };
  const old = "00000000-0000-4000-8000-000000000001";
  const run = new FlowRun(
    validateFlowTask({
      ...base,
      gate: policy,
      owner: {
        ...base.owner,
        assignment: { mode: "require", instanceId: old },
      },
    }),
  );
  const oldStep = acceptWork(run, "r1", "one");
  const id = run.gate!.id;
  run.decide(id, { action: "transfer", answers: [0] });
  expect(run.generation).toBe(2);
  expect(run.currentOwner).toEqual({ role: "specialist", profile: "expert" });
  expect(run.currentId).toBeUndefined();
  expect(run.instance).toBeUndefined();
  expect(() =>
    run.accept(
      oldStep.operation,
      JSON.stringify({
        operation: oldStep.operation,
        revision: "r2",
        output: "late",
      }),
    ),
  ).toThrow();
  const next = run.next()!;
  expect(next.role).toBe("specialist");
  expect(next.profile).toBe("expert");
  expect(next).not.toHaveProperty("instanceId");
  const prompt = JSON.parse(run.prompt().split("\n")[1]);
  expect(prompt.previous).toBe("one");
  expect(prompt.feedback).toContain("Gate transfer to specialist/expert");
  expect(prompt.feedback).toContain("Need review");
  run.accept(
    next.operation,
    JSON.stringify({
      operation: next.operation,
      revision: "r2",
      output: "two",
    }),
  );
  expect(run.gate).toBeDefined();
  expect(run.gate!.policy.transfer).toBeUndefined();
  expect(run.gate!.generation).toBe(2);
  expect(() =>
    run.decide(run.gate!.id, { action: "transfer", answers: [0] }),
  ).toThrow();
  run.decide(run.gate!.id, { action: "approve", answers: [0] });
  expect(run.result()).toMatchObject({
    state: "done",
    reason: "accepted",
    owner: "specialist",
    ownerGeneration: 2,
    output: "two",
    decisions: [
      {
        gateId: id,
        action: "transfer",
        answers: ["yes"],
        role: "specialist",
        profile: "expert",
      },
      { action: "approve", answers: ["yes"] },
    ],
  });
});

it("gates after all checks and binds to the last ready work operation", () => {
  const checked = {
    ...task,
    checks: [
      { role: "payments", profile: "accountant" },
      { role: "risk", profile: "auditor" },
    ],
    gate: {
      ...gate,
      transfer: { role: "specialist", profile: "expert", reason: "Escalate" },
    },
  };
  const run = new FlowRun(checked);
  const workStep = acceptWork(run, "r1", "one");
  const [first, second] = run.pendingSteps();
  for (const step of [second!, first!]) {
    run.accept(
      step.operation,
      JSON.stringify({
        operation: step.operation,
        revision: "r1",
        verdict: "approved",
        feedback: `${step.role} evidence`,
      }),
    );
    if (step === second) {
      expect(run.proposal).toBeNull();
      expect(run.gate).toBeUndefined();
    }
  }
  expect(run.gate!.id).toBe(
    makeGate(checked.gate, {
      taskId: checked.id,
      version: checked.version,
      operation: workStep.operation,
      owner: "returns",
      generation: 1,
      revision: "r1",
      output: "one",
    }).id,
  );
  expect(run.proposal).toBe("one");
  run.decide(run.gate!.id, { action: "transfer", answers: [0] });
  expect(run.proposal).toBeNull();
  const handoff = JSON.parse(run.prompt().split("\n")[1]);
  expect(handoff.reviewerFeedback).toBe("payments evidence\nrisk evidence");
  expect(handoff.feedback).toContain("Gate transfer to specialist/expert");
  expect(handoff.feedback).not.toContain("evidence");
  acceptWork(run, "r2", "two");
  const fresh = run.pendingSteps();
  expect(fresh).toHaveLength(2);
  for (const step of fresh)
    run.accept(
      step.operation,
      JSON.stringify({
        operation: step.operation,
        revision: "r2",
        verdict: "approved",
        feedback: "ok",
      }),
    );
  expect(run.gate).toBeDefined();
  expect(run.gate!.generation).toBe(2);
  expect(run.gate!.owner).toBe("specialist");
  expect(run.gate!.revision).toBe("r2");
  expect(run.gate!.policy.transfer).toBeUndefined();
  expect(run.proposal).toBe("two");
  run.decide(run.gate!.id, { action: "changes", answers: [1] });
  const correction = JSON.parse(run.prompt().split("\n")[1]);
  expect(correction.previous).toBe("two");
  expect(correction.reviewerFeedback).toBe("ok\nok");
  expect(correction.feedback).toContain("Gate changes requested.");
});

it("blocks rejected and expired gates", () => {
  const rejected = new FlowRun(task);
  acceptWork(rejected, "r1", "one");
  rejected.decide(rejected.gate!.id, { action: "reject", answers: [1] });
  expect(rejected.result()).toMatchObject({
    state: "blocked",
    reason: "human_rejected",
    output: null,
  });

  const expired = new FlowRun(task);
  acceptWork(expired, "r1", "one");
  const expiredId = expired.gate!.id;
  expired.decide(expiredId, { action: "expired", answers: [] });
  expect(expired.result()).toMatchObject({
    state: "blocked",
    reason: "human_timeout",
    output: null,
    decisions: [{ gateId: expiredId, action: "expired", answers: [] }],
  });
});

it("exposes an incomplete check round in visibleHistory before it settles", () => {
  const checked = {
    ...base,
    checks: [
      { role: "payments", profile: "accountant" },
      { role: "risk", profile: "auditor" },
    ],
  };
  const run = new FlowRun(checked);
  acceptWork(run, "r1", "one");
  expect(run.visibleHistory.map((event) => event.outcome)).toEqual(["ready"]);
  const [first, second] = run.pendingSteps();
  expect(run.pendingSteps()).toHaveLength(2);
  run.accept(
    first!.operation,
    JSON.stringify({
      operation: first!.operation,
      revision: "r1",
      verdict: "approved",
      feedback: "ok",
    }),
  );
  expect(run.visibleHistory).toHaveLength(2);
  expect(run.visibleHistory.map((event) => event.outcome)).toEqual([
    "ready",
    "approved",
  ]);
  expect(run.visibleHistory.at(-1)).toEqual({
    ...first,
    revision: "r1",
    outcome: "approved",
  });
  expect(run.pendingSteps()).toHaveLength(1);
  expect(run.pendingSteps()[0]!.outcome).toBe("pending");
  run.accept(
    second!.operation,
    JSON.stringify({
      operation: second!.operation,
      revision: "r1",
      verdict: "approved",
      feedback: "ok",
    }),
  );
  expect(run.result().history.map((event) => event.outcome)).toEqual([
    "ready",
    "approved",
    "approved",
  ]);
});
