import { describe, expect, it } from "vitest";
import {
  GateDecisionSchema,
  GatePolicySchema,
  decisionFeedback,
  makeGate,
  validateDecision,
  validateGate,
  type GateBinding,
  type GatePolicy,
} from "../src/workflow-flow-gate";

const policy: GatePolicy = {
  questions: [
    { id: "scope", question: "Is the scope complete?", options: ["Yes", "No"] },
    {
      id: "risk",
      question: "Which risk remains?",
      options: ["None", "Low", "High"],
    },
  ],
  timeoutMs: 60_000,
  transfer: {
    role: "reviewer",
    profile: "merchant",
    reason: "Needs a second review",
  },
};

const binding: GateBinding = {
  taskId: "refund-1",
  version: "v1",
  operation: "flow:" + "a".repeat(64),
  owner: "returns",
  generation: 1,
  revision: "r1",
  output: "SECRET_OUTPUT",
};

describe("workflow flow gate", () => {
  it("makes a stable bounded gate without output", () => {
    const gate = makeGate(policy, binding);
    expect(gate.id).toMatch(/^[0-9a-f]{64}$/);
    expect(gate).toEqual({
      id: gate.id,
      policy,
      revision: binding.revision,
      generation: binding.generation,
      owner: binding.owner,
    });
    expect(JSON.stringify(gate)).not.toContain(binding.output);
    expect("output" in gate).toBe(false);
    expect(GatePolicySchema).toBeDefined();
  });

  it("binds the digest to every binding field", () => {
    const gate = makeGate(policy, binding);
    for (const [key, value] of Object.entries({
      taskId: "refund-2",
      version: "v2",
      operation: "flow:" + "b".repeat(64),
      owner: "payments",
      generation: 2,
      revision: "r2",
      output: "OTHER_OUTPUT",
    })) {
      expect(
        makeGate(policy, { ...binding, [key]: value } as unknown as GateBinding)
          .id,
      ).not.toBe(gate.id);
    }
  });

  it("keeps the digest stable under reordered object keys", () => {
    const reorderedPolicy = {
      transfer: {
        reason: policy.transfer!.reason,
        profile: policy.transfer!.profile,
        role: policy.transfer!.role,
      },
      timeoutMs: policy.timeoutMs,
      questions: policy.questions.map((entry) => ({
        options: [...entry.options],
        question: entry.question,
        id: entry.id,
      })),
    } as GatePolicy;
    const reorderedBinding = {
      output: binding.output,
      revision: binding.revision,
      generation: binding.generation,
      owner: binding.owner,
      operation: binding.operation,
      version: binding.version,
      taskId: binding.taskId,
    } as GateBinding;
    expect(makeGate(reorderedPolicy, reorderedBinding).id).toBe(
      makeGate(policy, binding).id,
    );
  });

  it("rejects malformed, unbounded, and duplicate policies", () => {
    const badPolicies: unknown[] = [
      { ...policy, extra: true },
      { ...policy, timeoutMs: 999 },
      { ...policy, timeoutMs: 30 * 24 * 60 * 60 * 1000 + 1 },
      { ...policy, timeoutMs: 60_000.5 },
      { ...policy, questions: [] },
      {
        ...policy,
        questions: Array.from({ length: 17 }, (_, index) => ({
          id: `q${index}`,
          question: `Question ${index}`,
          options: ["Yes", "No"],
        })),
      },
      {
        ...policy,
        questions: [
          {
            id: "scope",
            question: "Question",
            options: [
              "Yes",
              "No",
              "Maybe",
              "Never",
              "Always",
              "Later",
              "Soon",
              "Wait",
              "Skip",
              "Go",
              "Stop",
              "Retry",
              "Other",
              "Both",
              "Neither",
              "Unknown",
              "Extra",
            ],
          },
        ],
      },
      {
        ...policy,
        questions: [
          { id: "scope", question: "Question", options: ["Yes", "Yes"] },
        ],
      },
      {
        ...policy,
        questions: [
          { id: "scope", question: "Question", options: ["Yes", "No"] },
          { id: "scope", question: "Other", options: ["Yes", "No"] },
        ],
      },
      {
        ...policy,
        questions: [
          { id: "scope", question: "Same", options: ["Yes", "No"] },
          { id: "risk", question: "Same", options: ["Yes", "No"] },
        ],
      },
      {
        ...policy,
        questions: [
          { id: "scope", question: "Line\nbreak", options: ["Yes", "No"] },
        ],
      },
      {
        ...policy,
        questions: [
          { id: "scope", question: "Question", options: ["A\u0000B", "No"] },
        ],
      },
      {
        ...policy,
        transfer: { role: "bad role", profile: "merchant", reason: "Why" },
      },
      {
        ...policy,
        transfer: { role: "reviewer", profile: "bad\nprofile", reason: "Why" },
      },
      {
        ...policy,
        transfer: { role: "reviewer", profile: "merchant", reason: "A\u0007" },
      },
      {
        ...policy,
        transfer: {
          role: "reviewer",
          profile: "merchant",
          reason: "A".repeat(513),
        },
      },
      {
        ...policy,
        questions: [
          { id: "scope", question: "Q\u2028", options: ["Yes", "No"] },
        ],
      },
      {
        ...policy,
        questions: [
          { id: "scope", question: "Q\u2029", options: ["Yes", "No"] },
        ],
      },
      {
        ...policy,
        questions: [
          { id: "scope", question: "Q\u202E", options: ["Yes", "No"] },
        ],
      },
      {
        ...policy,
        questions: [
          { id: "scope", question: "Q\u2066", options: ["Yes", "No"] },
        ],
      },
      {
        ...policy,
        questions: [
          { id: "scope", question: "Q\u2069", options: ["Yes", "No"] },
        ],
      },
    ];
    for (const bad of badPolicies)
      expect(() => validateGate(bad as GatePolicy)).toThrow();
    expect(() =>
      makeGate({ ...policy, extra: true } as GatePolicy, binding),
    ).toThrow();
  });

  it("accepts transfer role equal to profile and allows current owner here", () => {
    expect(() =>
      validateGate({
        ...policy,
        transfer: { role: "returns", profile: "returns", reason: "Why" },
      }),
    ).not.toThrow();
    expect(() =>
      makeGate(
        {
          ...policy,
          transfer: { role: "returns", profile: "merchant", reason: "Why" },
        },
        binding,
      ),
    ).not.toThrow();
  });

  it("rejects invalid bindings", () => {
    for (const [key, value] of Object.entries({
      taskId: "",
      version: "bad version",
      operation: "op\n",
      owner: "bad owner",
      generation: 0,
      revision: "bad revision",
      output: "   ",
    })) {
      expect(() =>
        makeGate(policy, {
          ...binding,
          [key]: value,
        } as unknown as GateBinding),
      ).toThrow();
    }
  });

  it("caps the whole policy at 16384 UTF-8 bytes", () => {
    const questions = Array.from({ length: 16 }, (_, index) => ({
      id: `q${index}`,
      question: "Q".repeat(512),
      options: ["A".repeat(512), "B".repeat(512)],
    }));
    const large = { ...policy, questions };
    expect(Buffer.byteLength(JSON.stringify(large), "utf8")).toBeGreaterThan(
      16384,
    );
    expect(() => validateGate(large)).toThrow(/exceeds maximum size/);
  });

  it("validates complete, in-range decisions", () => {
    const gate = makeGate(policy, binding);
    expect(() =>
      validateDecision(gate, { action: "approve", answers: [0, 2] }),
    ).not.toThrow();
    expect(() =>
      validateDecision(gate, { action: "expired", answers: [] }),
    ).not.toThrow();
    expect(() =>
      validateDecision(gate, { action: "transfer", answers: [1, 0] }),
    ).not.toThrow();
    expect(GateDecisionSchema).toBeDefined();
  });

  it("rejects malformed, oversized, incomplete, and out-of-range answers", () => {
    const gate = makeGate(policy, binding);
    const badDecisions: unknown[] = [
      null,
      {},
      { action: "approve", answers: [0, 1], extra: true },
      { action: "unknown", answers: [0, 1] },
      { action: "approve", answers: "0,1" },
      { action: "approve", answers: [0.5, 1] },
      { action: "approve", answers: [-1, 1] },
      { action: "approve", answers: [0, "1"] },
      { action: "approve", answers: [0] },
      { action: "approve", answers: [0, 1, 2] },
      { action: "approve", answers: [0, 3] },
      { action: "approve", answers: Array(17).fill(0) },
      { action: "expired", answers: [0] },
    ];
    for (const bad of badDecisions)
      expect(() => validateDecision(gate, bad as never)).toThrow();
    try {
      validateDecision(gate, { action: "approve", answers: [0, 999] });
    } catch (error) {
      expect((error as Error).message).not.toContain("999");
    }
  });

  it("allows transfer only when the policy permits it", () => {
    const gate = makeGate(policy, binding);
    const { transfer: _transfer, ...withoutTransfer } = policy;
    const blocked = makeGate(withoutTransfer, binding);
    expect(() =>
      validateDecision(gate, { action: "transfer", answers: [0, 0] }),
    ).not.toThrow();
    expect(() =>
      validateDecision(blocked, { action: "transfer", answers: [0, 0] }),
    ).toThrow("Gate transfer is not allowed.");
    expect(() =>
      decisionFeedback(blocked, { action: "transfer", answers: [0, 0] }),
    ).toThrow("Gate transfer is not allowed.");
  });

  it("produces decision feedback without output", () => {
    const gate = makeGate(policy, binding);
    const approved = decisionFeedback(gate, {
      action: "approve",
      answers: [0, 2],
    });
    expect(approved).toContain("Gate approved.");
    expect(approved).toContain("Is the scope complete?: Yes");
    expect(approved).toContain("Which risk remains?: High");
    expect(approved).not.toContain(binding.output);
    const transferred = decisionFeedback(gate, {
      action: "transfer",
      answers: [1, 0],
    });
    expect(transferred).toContain("reviewer/merchant");
    expect(transferred).toContain("Needs a second review");
    expect(transferred).not.toContain(binding.output);
    expect(decisionFeedback(gate, { action: "expired", answers: [] })).toBe(
      "Gate expired.",
    );
  });
});
