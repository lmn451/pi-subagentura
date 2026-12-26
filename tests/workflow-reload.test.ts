import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import {
  clearSessionScopes,
  createSessionScope,
  registerSessionScope,
  sessionOwner,
} from "../src/session-scope";
import { registerWorkflowTool } from "../src/workflow-tool";
import {
  cleanupWorkflowJobsForOwner,
  workflowJobRegistry,
} from "../src/workflow-jobs";
import { resumeWorkflows } from "../src/workflow-reload";
import { inspectCheckpoint } from "../src/workflow-checkpoint";

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "workflow-reload-"));
  vi.stubEnv("HOME", cwd);
  vi.stubEnv("PI_SUBAGENTURA_WORKFLOW_RESUME", "reload");
});
afterEach(async () => {
  await Promise.allSettled(
    [...workflowJobRegistry.values()].map((job) => job.promise),
  );
  workflowJobRegistry.clear();
  clearSessionScopes();
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true });
});
function parent() {
  const tools = new Map<string, any>();
  const pi = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerMessageRenderer: vi.fn(),
    sendMessage: vi.fn(),
    on: vi.fn(),
  } as any;
  const scope = createSessionScope(pi);
  scope.lifecycle = "started";
  registerSessionScope(scope);
  registerWorkflowTool(pi, scope);
  const ctx = {
    cwd,
    sessionManager: { getSessionId: () => "same" },
    model: { provider: "test", id: "one" },
    ui: { notify: vi.fn() },
    hasUI: true,
  } as any;
  return {
    scope,
    ctx,
    launch: (params: object) =>
      tools.get("workflow").execute("test", params, undefined, undefined, ctx),
  };
}
const inspect = () =>
  inspectCheckpoint({ sessionId: "same", runId: "work" }, cwd);
async function retire(reason = "reload") {
  const old = parent();
  const args = { value: 42 };
  const response = await old.launch({
    script:
      'export const meta={name:"test",description:"d"};return args.value;',
    checkpointId: "work",
    args,
  });
  expect(response.details.status).toBe("started");
  args.value = 0;
  const job = workflowJobRegistry.get(response.details.workflowId)!;
  cleanupWorkflowJobsForOwner(
    sessionOwner(old.scope),
    "session_shutdown",
    reason,
  );
  old.scope.lifecycle = "shutdown";
  return { drained: job.promise.catch(() => {}) };
}
it.each(["reload", "resume"])(
  "hands the original inputs to exactly one new owner on %s",
  async (reason) => {
    await retire(reason);
    const { scope, ctx } = parent();
    resumeWorkflows(scope, ctx, reason);
    resumeWorkflows(scope, ctx, reason);
    await vi.waitFor(
      () =>
        expect(inspect()).toMatchObject({
          status: "done",
          result: "42",
          runEpoch: 2,
          resumeOnReload: true,
        }),
      { timeout: 4000 },
    );
    expect(workflowJobRegistry.size).toBe(1);
    expect([...workflowJobRegistry.values()][0].parentSessionOwner).toEqual(
      sessionOwner(scope),
    );
  },
);
it.each([
  "off",
  "revoked",
  "quit",
  "new",
  "fork",
  "startup",
  "wrong-session",
  "wrong-model",
  "stale-owner",
  "cancelled",
])("does not auto-run on %s", async (mode) => {
  if (mode === "off") vi.stubEnv("PI_SUBAGENTURA_WORKFLOW_RESUME", "off");
  const { drained } = await retire(mode === "quit" ? "quit" : "reload");
  await drained;
  vi.stubEnv(
    "PI_SUBAGENTURA_WORKFLOW_RESUME",
    mode === "revoked" ? "off" : "reload",
  );
  const { scope, ctx } = parent();
  if (mode === "wrong-session") ctx.sessionManager.getSessionId = () => "peer";
  if (mode === "wrong-model") ctx.model.id = "other";
  if (mode === "cancelled")
    inspectCheckpoint({ sessionId: "same", runId: "work" }, cwd, 1);
  resumeWorkflows(
    scope,
    ctx,
    ["new", "fork", "startup"].includes(mode) ? mode : "reload",
  );
  if (mode === "stale-owner") scope.generation++;
  await new Promise((resolve) => setImmediate(resolve));
  expect(workflowJobRegistry.size).toBe(0);
  expect(inspect()?.runEpoch).toBe(1);
});

it("does not queue a delayed retry after permission is revoked", async () => {
  const { drained } = await retire();
  await drained;
  const { scope, ctx } = parent();
  resumeWorkflows(scope, ctx, "reload");
  vi.stubEnv("PI_SUBAGENTURA_WORKFLOW_RESUME", "off");
  await new Promise((resolve) => setImmediate(resolve));
  expect(ctx.ui.notify).toHaveBeenCalledOnce();
  vi.stubEnv("PI_SUBAGENTURA_WORKFLOW_RESUME", "reload");
  resumeWorkflows(scope, ctx, "reload");
  await new Promise((resolve) => setImmediate(resolve));
  expect(inspect()?.runEpoch).toBe(1);
});
it("rejects expired handoffs even if the cleanup timer has not run", async () => {
  const { drained } = await retire();
  await drained;
  const { scope, ctx } = parent();
  const clock = vi
    .spyOn(performance, "now")
    .mockReturnValue(performance.now() + 31_000);
  try {
    resumeWorkflows(scope, ctx, "reload");
    await new Promise((resolve) => setImmediate(resolve));
    expect(workflowJobRegistry.size).toBe(0);
    expect(ctx.ui.notify).toHaveBeenCalledOnce();
  } finally {
    clock.mockRestore();
  }
});

it("does not take over a newer interrupted epoch", async () => {
  const { drained } = await retire();
  await drained;
  const { scope, ctx, launch } = parent();
  const renewed = await launch({
    script:
      'export const meta={name:"test",description:"d"};return args.value;',
    checkpointId: "work",
    args: { value: 42 },
    resumeEpoch: 1,
  });
  const job = workflowJobRegistry.get(renewed.details.workflowId)!;
  cleanupWorkflowJobsForOwner(sessionOwner(scope), "session_shutdown", "quit");
  await job.promise.catch(() => {});
  resumeWorkflows(scope, ctx, "reload");
  await new Promise((resolve) => setImmediate(resolve));
  expect(ctx.ui.notify).toHaveBeenCalledWith(
    expect.stringContaining("not resumed"),
    "warning",
  );
  expect(inspect()?.runEpoch).toBe(2);
  expect(workflowJobRegistry.size).toBe(0);
});
