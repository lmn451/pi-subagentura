import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openCheckpoint } from "../src/workflow-checkpoint";
import { DEFAULT_WORKFLOW_OUTPUT_BUDGET } from "../src/workflow-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerWorkflowTool } from "../src/workflow-tool";
import {
  clearSessionScopes,
  createSessionScope,
  registerSessionScope,
  sessionOwner,
} from "../src/session-scope";
import {
  cancelWorkflowJob,
  startWorkflowJob,
  workflowJobRegistry,
} from "../src/workflow-jobs";

// Tool registration without ownership must not start or borrow a peer session.
describe("workflow registration requires session ownership", () => {
  beforeEach(() => {
    clearSessionScopes();
    workflowJobRegistry.clear();
  });

  afterEach(() => {
    for (const job of workflowJobRegistry.values()) {
      job.suppressCompletionNotification = true;
      cancelWorkflowJob(job, "explicit_cancel");
    }
    workflowJobRegistry.clear();
    clearSessionScopes();
  });

  it.each([false, true])(
    "rejects ownerless registration with async=%s while a peer is live",
    async (asyncMode) => {
      const tools = new Map<string, any>();
      const pi = {
        registerTool: vi.fn((tool: any) => tools.set(tool.name, tool)),
        registerMessageRenderer: vi.fn(),
        sendMessage: vi.fn(),
        on: vi.fn(),
      } as any;
      const peer = createSessionScope(pi);
      peer.lifecycle = "started";
      registerSessionScope(peer);
      registerWorkflowTool(pi);

      const result = await tools.get("workflow").execute(
        "ownerless-invocation",
        {
          script:
            'export const meta = { name: "ownerless", description: "ownership probe" }; return 42;',
          async: asyncMode,
        },
        undefined,
        undefined,
        { cwd: process.cwd(), ui: { notify: vi.fn() } },
      );

      expect(result.isError).toBe(true);
      expect(result.details).toEqual({
        status: "session_unavailable",
        error: expect.any(String),
      });
      expect(workflowJobRegistry.size).toBe(0);
      expect(pi.sendMessage).not.toHaveBeenCalled();
    },
  );

  it("rejects ownerless jobs before building execution options", () => {
    const buildOptions = vi.fn(() => ({
      cwd: process.cwd(),
      runAgent: async () => {
        throw new Error("Unexpected agent invocation");
      },
    }));

    expect(() =>
      startWorkflowJob(
        "ownerless-direct",
        'export const meta = { name: "ownerless", description: "ownership probe" }; return 42;',
        buildOptions,
      ),
    ).toThrow(/live session/);
    expect(buildOptions).not.toHaveBeenCalled();
    expect(workflowJobRegistry.size).toBe(0);
  });

  it.each(["stale", "shutdown"] as const)(
    "rejects a %s owner before building execution options",
    (reason) => {
      const scope = createSessionScope({} as any);
      const owner = sessionOwner(scope);
      const buildOptions = vi.fn(() => ({
        cwd: process.cwd(),
        runAgent: async () => {
          throw new Error("Unexpected agent invocation");
        },
      }));
      scope.lifecycle = "started";
      registerSessionScope(scope);
      if (reason === "stale") scope.generation++;
      else scope.lifecycle = "shutdown";

      expect(() =>
        startWorkflowJob(
          "retired-owner",
          'export const meta = { name: "retired", description: "ownership probe" }; return 42;',
          buildOptions,
          undefined,
          undefined,
          owner,
        ),
      ).toThrow(/live session/);
      expect(buildOptions).not.toHaveBeenCalled();
      expect(workflowJobRegistry.size).toBe(0);
    },
  );

  it("routes checkpoint queries, cancellation and guarded recovery without a live job", async () => {
    const root = mkdtempSync(join(tmpdir(), "checkpoint-tool-"));
    vi.stubEnv("HOME", root);
    try {
      const tools = new Map<string, any>();
      const commands = new Map<string, any>();
      const pi = {
        registerCommand: (name: string, command: any) =>
          commands.set(name, command),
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
        cwd: root,
        sessionManager: { getSessionId: () => "mine" },
        model: { provider: "test", id: "one" },
        ui: { notify: vi.fn() },
      };
      const execute = (name: string, params: object) =>
        tools.get(name).execute("id", params, undefined, undefined, ctx);
      const script =
        'export const meta={name:"test",description:"test"};return {answer:42};';
      const plan = {
        name: "validate",
        phases: [
          {
            title: "Check",
            mode: "sequence",
            tasks: [
              { id: "a", prompt: "private prompt", isolation: "in-process" },
            ],
          },
        ],
      };
      for (const params of [
        { plan },
        { plan, checkpointId: "p", script },
        { plan, checkpointId: "p", args: {} },
        { plan, checkpointId: "p", name: "other" },
      ]) {
        expect((await execute("workflow", params)).isError).toBe(true);
      }
      const refused = await execute("workflow", {
        plan,
        checkpointId: "p",
        async: false,
        budget: 0,
      });
      expect(refused.details.error).toMatch(/budget exhausted/);
      const savedPlan = await execute("get_workflow_status", {
        workflowId: "checkpoint:p",
      });
      expect(savedPlan.details.plan).toEqual({
        revision: 1,
        name: "validate",
        tasks: [{ id: "a", phase: 1, status: "pending", attempts: 0 }],
      });
      expect(JSON.stringify(savedPlan)).not.toContain("private prompt");
      scope.cwd = root;
      scope.sessionManager = ctx.sessionManager;
      const confirm = vi.fn(async () => true);
      const command = (args: string) =>
        commands
          .get("workflow-plan")
          .handler(args, { ...ctx, hasUI: true, ui: { ...ctx.ui, confirm } });
      const status = async () =>
        (await execute("get_workflow_status", { workflowId: "checkpoint:p" }))
          .details.plan;
      expect(tools.has("workflow-plan")).toBe(false);
      const proposal = {
        checkpointId: "p",
        runEpoch: 1,
        planRevision: 1,
        proposal: { action: "budget", budget: 10 },
      };
      const ask = await execute("request_workflow_approval", proposal);
      expect(ask.details.status).toBe("pending");
      expect(confirm).not.toHaveBeenCalled();
      const read = async () =>
        (await execute("get_workflow_status", { workflowId: "checkpoint:p" }))
          .details;
      expect((await read()).budgetTotal).toBe(0);
      const review = "p 1 1 review " + ask.details.requestId;
      confirm.mockResolvedValueOnce(false);
      await command(review);
      await command(review);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect((await read()).approvals[0].status).toBe("denied");
      const other = await execute("request_workflow_approval", {
        ...proposal,
        proposal: { action: "skip", taskId: "a" },
      });
      expect(other.details.status).toBe("pending");
      expect(
        (
          await execute("request_workflow_approval", {
            ...proposal,
            proposal: { action: "approve", requestId: other.details.requestId },
          })
        ).isError,
      ).toBe(true);
      confirm.mockResolvedValueOnce(false);
      await command("p 1 1 skip a");
      expect((await status()).revision).toBe(1);
      confirm.mockImplementationOnce(async () => {
        scope.generation++;
        return true;
      });
      await command("p 1 1 skip a");
      expect((await status()).revision).toBe(1);
      expect(
        (await read()).approvals.find(
          (entry: { requestId: string }) =>
            entry.requestId === other.details.requestId,
        ).status,
      ).toBe("stale");
      await command("p 1 1 review " + other.details.requestId);
      expect((await status()).revision).toBe(1);
      await command("p 1 1 block a");
      expect((await status()).tasks[0].status).toBe("blocked");
      await command("p 1 1 skip a");
      expect((await status()).revision).toBe(2);
      await command("p 1 2 unblock a");
      await command("p 1 3 skip a");
      expect((await status()).tasks[0].status).toBe("skipped");
      const extra = {
        title: "Next",
        mode: "sequence",
        tasks: [{ id: "b", prompt: "verify", isolation: "in-process" }],
      };
      await command("p 1 4 append " + JSON.stringify(extra));
      expect((await status()).revision).toBe(5);
      await command("p 1 5 skip b");
      const raised = await execute("request_workflow_approval", {
        ...proposal,
        planRevision: 6,
      });
      const approve = "p 1 6 review " + raised.details.requestId;
      await command(approve);
      await command(approve);
      expect((await read()).budgetTotal).toBe(10);
      expect((await status()).revision).toBe(7);
      const done = await execute("workflow", {
        plan: { ...plan, phases: [...plan.phases, extra] },
        checkpointId: "p",
        resumeEpoch: 1,
        planRevision: 7,
        budget: 10,
        async: false,
      });
      expect(done.details.status).toBe("done");
      const runId = "saved";
      const workflowId = "checkpoint:saved";
      const create = (id: string) =>
        openCheckpoint(
          {
            runId: id,
            sessionId: "mine",
            model: JSON.stringify(["test", "one"]),
          },
          root,
          script,
          undefined,
          DEFAULT_WORKFLOW_OUTPUT_BUDGET,
        ).close();
      create(runId);
      create("cancel");
      expect(
        (await execute("get_workflow_status", { workflowId })).details,
      ).toMatchObject({ status: "interrupted", runEpoch: 1 });
      expect(
        (
          await execute("cancel_workflow", {
            workflowId: "checkpoint:cancel",
            runEpoch: 1,
          })
        ).details.status,
      ).toBe("cancelled");
      const run = await execute("workflow", {
        script,
        async: false,
        checkpointId: runId,
        resumeEpoch: 1,
      });
      expect(run.details).toMatchObject({
        status: "done",
        durableId: workflowId,
      });
      const stale = await execute("workflow", {
        script,
        checkpointId: runId,
        resumeEpoch: 1,
      });
      expect(stale.isError).toBe(true);
      expect(stale.details.error).toMatch(/stale/);
      const size = workflowJobRegistry.size;
      const busy = openCheckpoint(
        {
          runId: "busy",
          sessionId: "mine",
          model: JSON.stringify(["test", "one"]),
        },
        root,
        script,
        undefined,
        DEFAULT_WORKFLOW_OUTPUT_BUDGET,
      );
      try {
        const conflict = await execute("workflow", {
          script,
          checkpointId: "busy",
        });
        expect(conflict.isError).toBe(true);
        expect(conflict.details.error).toMatch(/already in use/);
        expect(workflowJobRegistry.size).toBe(size);
      } finally {
        busy.close();
      }
      const failed = await execute("workflow", {
        script: script.replace(
          "return {answer:42};",
          'throw new Error("stop");',
        ),
        async: false,
        checkpointId: "failed",
      });
      expect(failed.details.durableId).toBe("checkpoint:failed");
      create("background");
      const asyncRun = await execute("workflow", {
        script,
        checkpointId: "background",
        resumeEpoch: 1,
      });
      expect(asyncRun.details).toMatchObject({
        status: "started",
        durableId: "checkpoint:background",
      });
      await workflowJobRegistry.get(asyncRun.details.workflowId)!.promise;
      expect(
        (
          await execute("get_workflow_status", {
            workflowId: asyncRun.details.durableId,
          })
        ).details,
      ).toMatchObject({ status: "done", runEpoch: 2 });
      workflowJobRegistry.clear();
      expect(
        (await execute("get_workflow_result", { workflowId }))
          .structuredContent,
      ).toMatchObject({ status: "done", runEpoch: 2, result: '{"answer":42}' });
      ctx.sessionManager.getSessionId = () => "other";
      expect(
        (await execute("get_workflow_status", { workflowId })).details.status,
      ).toBe("not_found");
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
