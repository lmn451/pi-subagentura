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
        cwd: root,
        sessionManager: { getSessionId: () => "mine" },
        model: { provider: "test", id: "one" },
        ui: { notify: vi.fn() },
      };
      const execute = (name: string, params: object) =>
        tools.get(name).execute("id", params, undefined, undefined, ctx);
      const script =
        'export const meta={name:"test",description:"test"};return {answer:42};';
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
