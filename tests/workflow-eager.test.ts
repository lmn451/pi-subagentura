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
    events,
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

it("reports unconfirmed routing without forcing a model-policy launch", async () => {
  const h = host("preferred");
  h.pi.getActiveTools = undefined;
  expect(await h.input(broad)).toBeUndefined();
  const policy = h.events.get("before_agent_start")(
    { prompt: broad, systemPrompt: "base" },
    h.ctx,
  );
  expect(policy.systemPrompt).toContain("base");
  expect(policy.systemPrompt).toContain("call workflow once");
  h.events.get("agent_settled")({}, h.ctx);
  h.events.get("agent_settled")({}, h.ctx);
  expect(h.ctx.ui.notify).toHaveBeenCalledTimes(1);
  expect(h.ctx.ui.notify).toHaveBeenCalledWith(
    expect.stringContaining("routing_unconfirmed"),
    "error",
  );
  expect(spawn).not.toHaveBeenCalled();
});
it.each([true, false])(
  "attributes only a matching model-policy plan: %s",
  async (matches) => {
    const h = host("always");
    h.pi.getActiveTools = undefined;
    await h.input(broad);
    const { systemPrompt } = h.events.get("before_agent_start")(
      { prompt: broad, systemPrompt: "base" },
      h.ctx,
    );
    const input = JSON.parse(systemPrompt.split("\n").at(-1));
    expect(systemPrompt).not.toContain(broad);
    input.plan.phases[0].tasks[0].prompt = matches ? broad : "changed";
    const tool = h.pi.registerTool.mock.calls
      .map(([t]: any[]) => t)
      .find((t: any) => t.name === "workflow");
    expect(
      (await tool.execute("id", input, undefined, undefined, h.ctx)).details
        .status,
    ).toBe(matches ? "started" : "error");
    if (!matches) {
      expect(spawn).not.toHaveBeenCalled();
      expect(workflowJobRegistry.size).toBe(0);
    }
    h.events.get("agent_settled")({}, h.ctx);
    expect(h.ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining(
        matches ? "routing_observed" : "routing_unconfirmed",
      ),
      matches ? "info" : "error",
    );
  },
);
it("drops policy receipts on owner change", async () => {
  const h = host("preferred");
  h.pi.getActiveTools = undefined;
  await h.input(broad);
  h.scope.generation++;
  expect(
    h.events.get("before_agent_start")(
      { prompt: broad, systemPrompt: "base" },
      h.ctx,
    ),
  ).toBeUndefined();
  h.events.get("agent_settled")({}, h.ctx);
  expect(h.ctx.ui.notify).not.toHaveBeenCalled();
});

it("does not apply a stale policy to a later prompt with identical text", async () => {
  const h = host("always");
  h.pi.getActiveTools = undefined;
  await h.input(broad);
  const before = h.events.get("before_agent_start");
  expect(before({ prompt: "Hello" }, h.ctx)).toBeUndefined();
  expect(before({ prompt: broad }, h.ctx)).toBeUndefined();
  h.events.get("agent_settled")({}, h.ctx);
  expect(h.ctx.ui.notify).not.toHaveBeenCalled();
});
it("does not turn off or preferred focused inputs into handled submissions", async () => {
  for (const mode of ["off", "preferred"]) {
    const h = host(mode);
    expect(await h.input("Fix one typo")).toBeUndefined();
    expect(h.pi.sendMessage).not.toHaveBeenCalled();
  }
});
it("returns no status when the first checkpoint directory does not exist", () => {
  expect(
    inspectCheckpoint({ sessionId: "parent", runId: "missing" }, cwd),
  ).toBeUndefined();
});

it.each(["placeholder", "sync", "script", "owner", "duplicate"])(
  "protects the current policy checkpoint from %s calls",
  async (kind) => {
    const h = host("always");
    h.pi.getActiveTools = undefined;
    await h.input(broad);
    const { systemPrompt } = h.events.get("before_agent_start")(
      { prompt: broad, systemPrompt: "base" },
      h.ctx,
    );
    const input = JSON.parse(systemPrompt.split("\n").at(-1));
    const tool = h.pi.registerTool.mock.calls
      .map(([t]: any[]) => t)
      .find((t: any) => t.name === "workflow");
    const execute = () =>
      tool.execute("id", input, undefined, undefined, h.ctx);
    if (kind !== "placeholder") input.plan.phases[0].tasks[0].prompt = broad;
    if (kind === "sync") input.async = false;
    if (kind === "script") {
      delete input.plan;
      input.script =
        'export const meta={name:"other",description:"other"};return 1;';
    }
    if (kind === "owner") h.scope.generation++;
    if (kind === "duplicate")
      expect((await execute()).details.status).toBe("started");
    const result = await execute();
    expect(result.isError).toBe(true);
    expect(result.details.error).toContain("routing_unconfirmed");
    expect(workflowJobRegistry.size).toBe(kind === "duplicate" ? 1 : 0);
    if (kind !== "duplicate")
      expect(
        inspectCheckpoint(
          { sessionId: "parent", runId: input.checkpointId },
          cwd,
        ),
      ).toBeUndefined();
  },
);
