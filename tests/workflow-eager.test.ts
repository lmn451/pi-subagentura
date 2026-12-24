import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearSessionScopes,
  createSessionScope,
  registerSessionScope,
} from "../src/session-scope";
import { registerWorkflowTool } from "../src/workflow-tool";
import { workflowJobRegistry } from "../src/workflow-jobs";
import {
  inspectCheckpoint,
  recentCheckpointIds,
} from "../src/workflow-checkpoint";
import { shouldRouteWorkflow } from "../src/workflow-eager";
const spawn = vi.hoisted(() => vi.fn());
vi.mock("../src/helpers", async (original) => ({
  ...(await original<typeof import("../src/helpers")>()),
  startSubagentJob: spawn,
}));
let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "workflow-route-"));
  vi.stubEnv("HOME", cwd);
  spawn.mockReset().mockRejectedValue(new Error("no provider in test"));
});
afterEach(async () => {
  await Promise.allSettled(
    [...workflowJobRegistry.values()].map((j) => j.promise),
  );
  workflowJobRegistry.clear();
  clearSessionScopes();
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true });
});
const broad = "Fix the export and add tests";
function host(mode: string) {
  const events = new Map<string, any>(),
    commands = new Map<string, any>();
  const pi = {
    on: (name: string, fn: any) => events.set(name, fn),
    registerCommand: (name: string, c: any) => commands.set(name, c),
    registerTool: vi.fn(),
    registerMessageRenderer: vi.fn(),
    getActiveTools: vi.fn(() => ["workflow"]),
    getFlag: (name: string) => (name === "workflow-eager" ? mode : undefined),
    sendMessage: vi.fn(),
  } as any;
  const scope = createSessionScope(pi);
  const ctx = {
    cwd,
    sessionManager: { getSessionId: () => "parent" },
    model: { provider: "test", id: "one" },
    ui: { notify: vi.fn() },
    hasUI: true,
    isIdle: () => true,
  } as any;
  Object.assign(scope, {
    cwd,
    sessionManager: ctx.sessionManager,
    lifecycle: "started",
  });
  registerSessionScope(scope);
  registerWorkflowTool(pi, scope);
  const input = (text: string, opts = {}) =>
    events.get("input")({ source: "interactive", text, ...opts }, ctx);
  return {
    scope,
    pi,
    ctx,
    input,
    command: (task: string) =>
      commands.get("workflow-plan").handler("create " + task, ctx),
  };
}
it.each([
  "How do I fix the build?",
  "Please create an implementation plan",
  "Fix the parser but wait until I approve",
  "Пожалуйста, напиши план",
  "Thanks!",
  "Create a plan for tests",
  "Fix it?",
  "Wait for my input",
  "/workflow-status",
  "continue",
  "Проверь статус workflow",
  "Исправь код, только план",
  "Write tests but wait for approval",
])("keeps %s on normal path", (text) => {
  expect(shouldRouteWorkflow(text, "always")).toBe(false);
});
it("distinguishes a focused request from broad work", () => {
  expect(shouldRouteWorkflow(broad, "off")).toBe(false);
  expect(shouldRouteWorkflow("Fix a typo", "preferred")).toBe(false);
  expect(shouldRouteWorkflow("Fix a typo", "always")).toBe(true);
  expect(shouldRouteWorkflow(broad, "preferred")).toBe(true);
  expect(
    shouldRouteWorkflow("Исправь ошибку и добавь тесты", "preferred"),
  ).toBe(true);
});
it("starts one real journal before dispatch and sends a recovery reference", async () => {
  const { pi, input } = host("preferred");
  let status: string | undefined;
  spawn.mockImplementationOnce(async () => {
    const job = [...workflowJobRegistry.values()][0];
    expect(job).toBeDefined();
    status = job.status;
    throw new Error("offline");
  });
  expect(await input(broad)).toEqual({ action: "handled" });
  const message = pi.sendMessage.mock.calls.find(
    ([m]: any[]) => m.customType === "workflow-route",
  )[0];
  const [runId] = recentCheckpointIds([
    { type: "message", message: { ...message, role: "custom" } },
  ]);
  expect(runId).toMatch(/^request-/);
  expect(
    inspectCheckpoint({ runId, sessionId: "parent" }, cwd)?.plan?.tasks[0].id,
  ).toBe("request");
  await vi.waitFor(() => expect(status).toBe("running"));
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(spawn.mock.calls[0][0].task).toContain(broad);
});
it("allows explicit creation when automatic routing is off", async () => {
  const h = host("off");
  expect(await h.input(broad)).toBeUndefined();
  await h.command(broad);
  expect(workflowJobRegistry.size).toBe(1);
});
it("does not launch from other input sources, children, busy sessions or attachments", async () => {
  const h = host("always");
  await h.input(broad, { source: "extension" });
  await h.input(broad, { images: [{}] });
  h.ctx.isIdle = () => false;
  await h.input(broad);
  h.scope.lineageMode = "child";
  h.ctx.isIdle = () => true;
  await h.input(broad);
  expect(spawn).not.toHaveBeenCalled();
  expect(workflowJobRegistry.size).toBe(0);
});
it("does not send an eligible task down a second path on failure", async () => {
  const h = host("always");
  h.pi.getActiveTools = () => [];
  expect(await h.input(broad)).toEqual({ action: "handled" });
  expect(h.ctx.ui.notify).toHaveBeenCalledWith(
    expect.stringMatching(/disabled.*workflow-plan create/),
    "error",
  );
  expect(spawn).not.toHaveBeenCalled();
});
it("avoids routing while a job belongs to the same parent", async () => {
  const h = host("always");
  let unlock!: () => void;
  const barrier = new Promise<void>((resolve) => {
    unlock = resolve;
  });
  spawn.mockImplementationOnce(async () => {
    await barrier;
    throw new Error("stop");
  });
  try {
    await h.input(broad);
    expect(await h.input("Update docs")).toBeUndefined();
    expect(spawn).toHaveBeenCalledTimes(1);
  } finally {
    unlock();
  }
});

it("does not deliver an old receipt into a replacement session", async () => {
  const h = host("always");
  const pending = h.input(broad);
  h.scope.generation++;
  await pending;
  expect(h.pi.sendMessage).not.toHaveBeenCalledWith(
    expect.objectContaining({ customType: "workflow-route" }),
  );
});
it("fails closed when workflow access cannot be verified", async () => {
  const h = host("always");
  h.pi.getActiveTools = undefined;
  await h.command(broad);
  expect(spawn).not.toHaveBeenCalled();
  expect(h.ctx.ui.notify).toHaveBeenCalledWith(
    expect.stringContaining("disabled"),
    "error",
  );
});

it("reports an invalid mode without running the normal model or a workflow", async () => {
  const h = host("typo");
  expect(await h.input(broad)).toEqual({ action: "handled" });
  expect(h.ctx.ui.notify).toHaveBeenCalledWith(
    expect.stringContaining("Invalid --workflow-eager"),
    "error",
  );
  expect(spawn).not.toHaveBeenCalled();
});
