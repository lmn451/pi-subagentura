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
