import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import {
  createSessionScope,
  registerSessionScope,
  removeSessionScope,
} from "../src/session-scope";
import * as checkpoints from "../src/workflow-checkpoint";
import { registerWorkflowTool } from "../src/workflow-tool";

const event = "pi-subagentura:workflow-status:v1";
const query = {
  version: 1,
  sessionId: "parent",
  cwd: process.cwd(),
  runId: "demo",
};
function setup() {
  const events = new EventEmitter();
  const pi = { events, registerTool: vi.fn() } as any;
  const scope = createSessionScope(pi);
  registerWorkflowTool(pi, scope);
  scope.lifecycle = "started";
  scope.cwd = query.cwd;
  scope.sessionManager = { getSessionId: () => query.sessionId };
  registerSessionScope(scope);
  const inspect = vi
    .spyOn(checkpoints, "inspectCheckpoint")
    .mockReturnValue(undefined);
  return {
    scope,
    events,
    inspect,
    emit: (request: unknown) => events.emit(event, request),
  };
}
afterEach(() => vi.restoreAllMocks());

it("answers synchronously with only the dashboard fields", () => {
  const { scope, inspect, emit } = setup();
  try {
    const flow = {
      id: "plan",
      version: "1",
      state: "waiting",
      reason: null,
      history: [{ role: "author", outcome: "ready" }],
      next: { role: "reviewer" },
      decisions: [{ action: "transfer" }],
      gate: { deadline: 100 },
    };
    inspect.mockReturnValueOnce({
      status: "running",
      result: "private",
      flow: {
        ...flow,
        owner: "private",
        history: [{ ...flow.history[0], profile: "private" }],
        next: { ...flow.next, operation: "private" },
        decisions: [{ action: "transfer", reason: "private" }],
        gate: { deadline: 100, id: "private" },
      },
    } as any);
    const request = { ...query };
    emit(request);
    expect(inspect).toHaveBeenCalledWith(
      { sessionId: query.sessionId, runId: query.runId },
      query.cwd,
    );
    expect(request).toStrictEqual({
      ...query,
      result: { status: "running", flow },
    });
    inspect.mockReturnValueOnce({ status: "done", result: "private" } as any);
    const plain = { ...query };
    emit(plain);
    expect(plain).toStrictEqual({ ...query, result: { status: "done" } });
  } finally {
    removeSessionScope(scope.id);
  }
});

it("ignores mismatched, unavailable and retired requests", () => {
  const { scope, inspect, emit } = setup();
  try {
    for (const request of [
      null,
      { ...query, version: 2 },
      { ...query, sessionId: "other" },
      { ...query, cwd: "other" },
      { ...query, runId: 42 },
    ])
      emit(request);
    expect(inspect).not.toHaveBeenCalled();
    inspect.mockImplementationOnce(() => {
      throw new Error("private");
    });
    for (const request of [{ ...query }, { ...query }]) {
      emit(request);
      expect(request).not.toHaveProperty("result");
    }
    scope.lifecycle = "shutdown";
    emit({ ...query });
    expect(inspect).toHaveBeenCalledTimes(2);
  } finally {
    removeSessionScope(scope.id);
  }
});

const messages = "pi-subagentura:workflow-messages:v1";

it("requires explicit messages consent, a receiver and the current live parent", () => {
  const { scope, events, inspect } = setup();
  const receive = vi.fn();
  const request = { ...query, messages: true, receive };
  const read = vi
    .spyOn(checkpoints, "inspectCheckpointMessages")
    .mockReturnValue(undefined);
  try {
    for (const invalid of [
      { ...query, receive },
      { ...request, messages: false },
      { ...request, receive: null },
      { ...request, cwd: "other" },
      { ...request, sessionId: "other" },
      { ...request, version: 2 },
    ])
      events.emit(messages, invalid);
    scope.lineageMode = "child";
    events.emit(messages, request);
    scope.lineageMode = "root";
    scope.workflowAdmissionClosed = true;
    events.emit(messages, request);
    scope.workflowAdmissionClosed = false;
    events.emit(event, request);
    expect(inspect).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    events.emit(messages, request);
    scope.lifecycle = "shutdown";
    events.emit(messages, request);
    expect(read).toHaveBeenCalledOnce();
    expect(receive).not.toHaveBeenCalled();
  } finally {
    removeSessionScope(scope.id);
  }
});

it("returns only accepted reports for the matching operation, directly to the receiver", () => {
  const { scope, events } = setup();
  const receive = vi.fn();
  const request = { ...query, messages: true, receive };
  const history = [
    "failed",
    "ready",
    "changes",
    "invalid",
    "ready",
    "ready",
    "ready",
  ].map((outcome, i) => ({
    role: i === 2 ? "nt-critic" : "nt-planner",
    outcome,
    operation: "op" + i,
    revision: "r1",
  }));
  const flow = {
    id: query.runId,
    version: "next-tick-v1",
    history,
    state: "blocked",
    reason: "correction_limit",
    next: null,
    decisions: [],
  };
  const accepted = {
    operation: "op1",
    output: "Plan",
    recipients: ["nt-critic"],
  };
  const changes = { operation: "op2", output: "Revise", recipients: [] };
  const reports = [
    { ...accepted, trace: "private" },
    changes,
    ...[0, 3, 99].map((i) => ({ ...accepted, operation: "op" + i })),
    { ...accepted, operation: "op4", output: "<think>private</think>" },
    { ...accepted, operation: "op5", output: "ghp_" + "a".repeat(36) },
    { ...accepted, operation: "op6", recipients: ["not-a-role"] },
  ];
  try {
    const read = vi
      .spyOn(checkpoints, "inspectCheckpointMessages")
      .mockReturnValue({
        data: { status: "done", flow, result: "private" },
        reports,
      } as any);
    events.emit(messages, request);
    expect(read).toHaveBeenCalledWith(
      { sessionId: query.sessionId, runId: query.runId },
      query.cwd,
    );
    expect(receive.mock.calls).toStrictEqual([
      [{ status: "done", flow, reports: [accepted, changes] }],
    ]);
    expect(request).toStrictEqual({ ...query, messages: true, receive });
  } finally {
    removeSessionScope(scope.id);
  }
});

const v1Roles = [
  "nt-planner",
  "nt-architect",
  "nt-critic",
  "nt-implementer",
  "nt-reviewer",
  "nt-refuter",
  "nt-simplifier",
];
const v2Roles = [...v1Roles, "nt-analyst", "nt-team-lead"];

it.each([
  { version: "next-tick-v1", ready: v1Roles, changes: ["nt-critic"] },
  {
    version: "next-tick-v2",
    ready: v2Roles,
    changes: ["nt-critic", "nt-refuter", "nt-analyst", "nt-team-lead"],
  },
  { version: "next-tick-v3", ready: [], changes: [] },
])("filters message reports for $version", ({ version, ready, changes }) => {
  const { scope, events } = setup();
  const receive = vi.fn();
  const roles = [...v2Roles, "gate", "nt-unknown"];
  const history = ["ready", "changes"].flatMap((outcome) =>
    roles.map((role) => ({ role, outcome, operation: `${outcome}:${role}` })),
  );
  const reports = history.map(({ operation }) => ({
    operation,
    output: "Report",
    recipients: ["gate"],
  }));
  const recipients = [...ready, "gate"];
  for (const [operation, targets] of Object.entries({
    limit: recipients,
    excessive: [...recipients, "gate"],
    newRoles: ["nt-analyst", "nt-team-lead"],
    invalid: ["nt-unknown"],
    sensitive: [],
  })) {
    history.push({ role: "nt-planner", outcome: "ready", operation });
    reports.push({
      operation,
      output: operation === "sensitive" ? "<think>private</think>" : "Report",
      recipients: targets,
    });
  }
  try {
    vi.spyOn(checkpoints, "inspectCheckpointMessages").mockReturnValue({
      data: { status: "done", flow: { version, history, decisions: [] } },
      reports,
    } as any);
    events.emit(messages, { ...query, messages: true, receive });
    expect(receive).toHaveBeenCalledOnce();
    const expected = [
      ...ready.map((role) => `ready:${role}`),
      ...changes.map((role) => `changes:${role}`),
    ];
    if (ready.length) expected.push("limit");
    if (version === "next-tick-v2") expected.push("newRoles");
    expect(receive.mock.calls[0][0].reports).toStrictEqual(
      reports.filter(({ operation }) => expected.includes(operation)),
    );
  } finally {
    removeSessionScope(scope.id);
  }
});
