import { expect, it } from "vitest";
import {
  summarizeFlows,
  type FlowMetricRow,
} from "../src/workflow-flow-metrics";

function row(
  id: string,
  version: string,
  flow: Partial<FlowMetricRow["flow"]> = {},
  flowId = "refund",
): FlowMetricRow {
  return {
    id,
    flow: {
      id: flowId,
      version,
      state: "done",
      history: [],
      ...flow,
    },
  };
}

function event(role: string, kind: string, outcome: string, operation: string) {
  return { role, kind, outcome, operation };
}

it("never exposes prompts, outputs, checkpoint IDs, flow IDs or reasons", () => {
  const flow = {
    id: "flow-secret-1",
    version: "refund",
    state: "done",
    reason: "reason-secret-1",
    history: [event("worker", "work", "ready", "operation-secret-1")],
    timings: [
      {
        operation: "operation-secret-1",
        role: "worker",
        queuedAt: 0,
        startedAt: 10,
        endedAt: 20,
      },
    ],
    decisions: [
      {
        action: "assign",
        requestedAt: 0,
        decidedAt: 5,
        from: "parent",
        to: "worker",
        reason: "decision-secret-1",
      },
    ],
    prompt: "prompt-secret-1",
    output: "output-secret-1",
    feedback: "feedback-secret-1",
  };
  const result = summarizeFlows([
    {
      id: "checkpoint-secret-1",
      flow: flow as FlowMetricRow["flow"],
    },
  ]);
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({
    version: "refund",
    checkpoints: 1,
    completions: 1,
    roles: [{ role: "worker", work: 1, checks: 0 }],
    decisions: [{ action: "assign", count: 1, handoffs: 1 }],
  });
  expect(JSON.stringify(result)).not.toMatch(/secret/);
  expect(Object.keys(result[0]!)).toEqual([
    "version",
    "checkpoints",
    "completions",
    "interruptions",
    "states",
    "roles",
    "work",
    "queueWait",
    "humanWait",
    "handoffs",
    "rework",
    "checks",
    "failedChecks",
    "decisions",
  ]);
});

it("omits unknown timings instead of counting them as measured", () => {
  const result = summarizeFlows([
    row("a", "waits", {
      timings: [
        { operation: "t1", role: "worker", queuedAt: 100 },
        { operation: "t2", role: "worker", queuedAt: 100, startedAt: 130 },
        {
          operation: "t3",
          role: "worker",
          queuedAt: 100,
          startedAt: 130,
          endedAt: 150,
        },
        {
          operation: "t4",
          role: "worker",
          queuedAt: 100,
          startedAt: 130,
          endedAt: 120,
        },
      ],
      decisions: [
        {
          action: "ask",
          requestedAt: 1000,
          decidedAt: 1010,
          from: "parent",
          to: "worker",
        },
        {
          action: "ask",
          requestedAt: 1000,
          decidedAt: 990,
          from: "parent",
          to: "worker",
        },
        {
          action: "ask",
          requestedAt: 1000,
          decidedAt: Number.NaN,
          from: "worker",
          to: "worker",
        },
      ],
    }),
  ]);
  expect(result[0]).toMatchObject({
    work: { totalMs: 20, measured: 1, unknown: 3 },
    queueWait: { totalMs: 90, measured: 3, unknown: 1 },
    humanWait: { totalMs: 10, measured: 1, unknown: 2 },
    roles: [
      {
        role: "worker",
        work: 0,
        checks: 0,
        workDuration: { totalMs: 20, measured: 1, unknown: 3 },
        queueDuration: { totalMs: 90, measured: 3, unknown: 1 },
      },
    ],
    decisions: [{ action: "ask", count: 3, handoffs: 2 }],
  });
});

it("reports work and queue durations per role", () => {
  const result = summarizeFlows([
    row("a", "v1", {
      history: [
        event("slow", "work", "ready", "op1"),
        event("fast", "work", "ready", "op2"),
      ],
      timings: [
        {
          operation: "op1",
          role: "slow",
          queuedAt: 0,
          startedAt: 10,
          endedAt: 110,
        },
        {
          operation: "op2",
          role: "fast",
          queuedAt: 0,
          startedAt: 5,
          endedAt: 15,
        },
        { operation: "op3", role: "slow", queuedAt: 20 },
      ],
    }),
  ]);
  expect(result[0]).toMatchObject({
    roles: [
      {
        role: "fast",
        work: 1,
        checks: 0,
        workDuration: { totalMs: 10, measured: 1, unknown: 0 },
        queueDuration: { totalMs: 5, measured: 1, unknown: 0 },
      },
      {
        role: "slow",
        work: 1,
        checks: 0,
        workDuration: { totalMs: 100, measured: 1, unknown: 1 },
        queueDuration: { totalMs: 10, measured: 1, unknown: 1 },
      },
    ],
  });
});

it("counts duplicate checkpoint rows once", () => {
  const result = summarizeFlows([
    row("same", "v1", { history: [event("worker", "work", "ready", "op1")] }),
    row("same", "v2", {
      state: "blocked",
      history: [event("worker", "work", "ready", "op2")],
    }),
  ]);
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({
    version: "v1",
    checkpoints: 1,
    completions: 1,
    roles: [{ role: "worker", work: 1, checks: 0 }],
  });
});

it("compares two versions of the refund flow", () => {
  const result = summarizeFlows([
    row(
      "old",
      "v1",
      { history: [event("worker", "work", "ready", "op1")] },
      "refund",
    ),
    row(
      "new",
      "v2",
      {
        state: "cancelled",
        history: [event("worker", "work", "ready", "op2")],
      },
      "refund",
    ),
  ]);
  expect(result.map((metric) => metric.version)).toEqual(["v1", "v2"]);
  expect(result[0]).toMatchObject({ completions: 1, interruptions: 0 });
  expect(result[1]).toMatchObject({ completions: 0, interruptions: 1 });
});

it("rolls up overlapping work, waits, checks and decisions safely", () => {
  const rows: FlowMetricRow[] = [
    row("a", "refund", {
      state: "done",
      history: [
        event("worker", "work", "ready", "op1"),
        event("reviewer", "consult", "changes", "op2"),
        event("reviewer", "consult", "approved", "op3"),
        event("worker", "work", "ready", "op4"),
      ],
      timings: [
        {
          operation: "op1",
          role: "worker",
          queuedAt: 0,
          startedAt: 10,
          endedAt: 110,
        },
        {
          operation: "op4",
          role: "worker",
          queuedAt: 5,
          startedAt: 50,
          endedAt: 150,
        },
      ],
      decisions: [
        {
          action: "assign",
          requestedAt: 0,
          decidedAt: 20,
          from: "parent",
          to: "worker",
        },
        {
          action: "assign",
          requestedAt: 100,
          decidedAt: 130,
          from: "worker",
          to: "parent",
        },
      ],
    }),
    row("b", "refund", {
      state: "uncertain",
      history: [
        event("worker", "work", "ready", "op5"),
        event("reviewer", "consult", "failed", "op6"),
      ],
      timings: [
        {
          operation: "op5",
          role: "worker",
          queuedAt: 200,
          startedAt: 210,
          endedAt: 240,
        },
      ],
      decisions: [
        {
          action: "assign",
          requestedAt: 0,
          decidedAt: 10,
          from: "worker",
          to: "worker",
        },
      ],
    }),
    row("c", "refund", {
      state: "blocked",
      history: [
        event("__proto__", "work", "ready", "op7"),
        event("toString", "consult", "invalid", "op8"),
      ],
      decisions: [
        {
          action: "constructor",
          requestedAt: 0,
          decidedAt: 5,
          from: "a",
          to: "b",
        },
      ],
    }),
  ];
  const before = JSON.stringify(rows);
  const result = summarizeFlows(rows);
  expect(JSON.stringify(rows)).toBe(before);
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({
    version: "refund",
    checkpoints: 3,
    completions: 1,
    interruptions: 1,
    states: [
      { state: "blocked", count: 1 },
      { state: "done", count: 1 },
      { state: "uncertain", count: 1 },
    ],
    roles: [
      {
        role: "__proto__",
        work: 1,
        checks: 0,
        workDuration: { totalMs: 0, measured: 0, unknown: 1 },
        queueDuration: { totalMs: 0, measured: 0, unknown: 1 },
      },
      {
        role: "reviewer",
        work: 0,
        checks: 3,
        workDuration: { totalMs: 0, measured: 0, unknown: 3 },
        queueDuration: { totalMs: 0, measured: 0, unknown: 3 },
      },
      {
        role: "toString",
        work: 0,
        checks: 1,
        workDuration: { totalMs: 0, measured: 0, unknown: 1 },
        queueDuration: { totalMs: 0, measured: 0, unknown: 1 },
      },
      {
        role: "worker",
        work: 3,
        checks: 0,
        workDuration: { totalMs: 230, measured: 3, unknown: 0 },
        queueDuration: { totalMs: 65, measured: 3, unknown: 0 },
      },
    ],
    // Overlapping intervals are summed: 100 + 100, 10 + 45 + 10, 20 + 30 + 10 + 5.
    work: { totalMs: 230, measured: 3, unknown: 5 },
    queueWait: { totalMs: 65, measured: 3, unknown: 5 },
    humanWait: { totalMs: 65, measured: 4, unknown: 0 },
    handoffs: 3,
    rework: 1,
    checks: {
      total: 4,
      approved: 1,
      changes: 1,
      failed: 1,
      invalid: 1,
      pending: 0,
      failedIncludingChanges: 3,
    },
    failedChecks: 3,
    decisions: [
      { action: "assign", count: 3, handoffs: 2 },
      { action: "constructor", count: 1, handoffs: 1 },
    ],
  });
  expect(({} as Record<string, unknown>).work).toBeUndefined();
});

it("counts a replacement only after the backup attempts work, even in the same role", () => {
  const missing = event("owner", "work", "missing", "first");
  const backup = event("owner", "work", "ready", "backup");
  const [before, after] = summarizeFlows([
    row("before", "v1", { state: "interrupted", history: [missing] }),
    row("after", "v2", { history: [missing, backup] }),
  ]);
  expect(before).toMatchObject({ handoffs: 0, rework: 0 });
  expect(after).toMatchObject({ handoffs: 1, rework: 0 });
});

it("counts one retry per parallel changes round and none at the correction limit", () => {
  const [metric] = summarizeFlows([
    row("a", "v1", {
      state: "blocked",
      reason: "correction_limit",
      history: [
        event("owner", "work", "ready", "first"),
        event("review", "consult", "changes", "a"),
        event("audit", "consult", "changes", "b"),
        event("owner", "work", "ready", "retry"),
        event("review", "consult", "changes", "c"),
      ],
    }),
  ]);
  expect(metric).toMatchObject({
    rework: 1,
    handoffs: 0,
    checks: { changes: 3 },
  });
});

it("matches human changes to retries without treating a transfer as rework", () => {
  const first = event("owner", "work", "ready", "first");
  const transferred = event("backup", "work", "ready", "second");
  const retry = event("backup", "work", "ready", "third");
  const decisions = [
    {
      action: "transfer",
      from: "owner",
      to: "backup",
      requestedAt: 0,
      decidedAt: 1,
    },
    { action: "changes", from: "backup", requestedAt: 2, decidedAt: 3 },
  ];
  const [limit, corrected] = summarizeFlows([
    row("a", "v1", {
      state: "blocked",
      reason: "correction_limit",
      history: [first, transferred],
      decisions,
    }),
    row("b", "v2", { history: [first, transferred, retry], decisions }),
  ]);
  expect(limit).toMatchObject({ handoffs: 1, rework: 0 });
  expect(corrected).toMatchObject({ handoffs: 1, rework: 1 });
});

it("counts legacy operations without timings as unknown per role and overall", () => {
  const [metric] = summarizeFlows([
    row("legacy", "v1", { history: [event("owner", "work", "ready", "op")] }),
  ]);
  const unknown = { totalMs: 0, measured: 0, unknown: 1 };
  expect(metric).toMatchObject({
    work: unknown,
    queueWait: unknown,
    roles: [{ role: "owner", workDuration: unknown, queueDuration: unknown }],
  });
});
