import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { registerFixtureFlow } from "./helpers/flow-fixture";
import type { WorkflowAgentRunner } from "../src/workflow-core";
import { runWorkflow } from "../src/workflow-worker";
import { readRootSnapshot, openCheckpoint } from "../src/workflow-checkpoint";
it("supports ordinary checkpoints without installing Flow and refuses a Flow task", () => {
  const root = mkdtempSync(join(tmpdir(), "no-flow-"));
  try {
    const journal = openCheckpoint(
      { root, runId: "task", sessionId: "s", model: "test" },
      process.cwd(),
      "script",
      undefined,
      100,
    );
    try {
      expect(() => journal.startFlow({})).toThrow("pi-subagentura-flow");
    } finally {
      journal.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const script =
  'export const meta = { name: "review", description: "fixture" }; return await flow(args);';
const args = {
  id: "job",
  version: "1",
  goal: "review",
  acceptance: "ok",
  owner: { role: "reviewer", profile: "workflow-reviewer" },
};

it.each([true, false])(
  "binds interactive=%s to the Flow checkpoint",
  async (interactive) => {
    const unregister = registerFixtureFlow();
    const root = mkdtempSync(join(tmpdir(), "flow-mode-"));
    const checkpoint = {
      root,
      interactive,
      runId: "task",
      sessionId: "s",
      model: "test",
    };
    const runAgent = vi
      .fn()
      .mockResolvedValue({ output: "ok", isError: false });
    try {
      const run = (mode: boolean) =>
        runWorkflow(script, {
          args,
          checkpoint: { ...checkpoint, interactive: mode },
          runAgent,
        });
      await run(interactive);
      expect(runAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          flowProfile: "workflow-reviewer",
          isolation: interactive ? "process" : "in-process",
        }),
      );
      expect(!!runAgent.mock.calls[0]![0].processJournal).toBe(interactive);
      await expect(run(!interactive)).rejects.toThrow("replay_diverged");
      await run(interactive);
      expect(runAgent).toHaveBeenCalledTimes(1);
    } finally {
      unregister();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("restores interactive mode before dispatch and refuses pinned owners", () => {
  const unregister = registerFixtureFlow();
  const root = mkdtempSync(join(tmpdir(), "flow-resume-"));
  const checkpoint = {
    root,
    interactive: true,
    runId: "task",
    sessionId: "s",
    model: "test",
  };
  try {
    const journal = openCheckpoint(
      checkpoint,
      process.cwd(),
      script,
      args,
      100,
    );
    try {
      expect(() =>
        journal.startFlow({
          ...args,
          owner: { ...args.owner, assignment: { mode: "create" } },
        }),
      ).toThrow(/pinned/i);
    } finally {
      journal.close();
    }
    expect(readRootSnapshot(checkpoint, process.cwd(), 1, args)).toMatchObject({
      interactive: true,
    });
  } finally {
    unregister();
    rmSync(root, { recursive: true, force: true });
  }
});

it("stops active and queued interactive roles on the first launch error", async () => {
  const unregister = registerFixtureFlow();
  const root = mkdtempSync(join(tmpdir(), "flow-wave-"));
  const launched: string[] = [];
  let stopped = false;
  const runAgent: WorkflowAgentRunner = async ({ label, signal }) => {
    launched.push(label!);
    if (label === "failed") throw new Error("No multiplexer available");
    await new Promise<void>((resolve) =>
      signal!.addEventListener(
        "abort",
        () => {
          stopped = true;
          resolve();
        },
        { once: true },
      ),
    );
    throw new Error("role stopped");
  };
  try {
    await expect(
      runWorkflow(script, {
        args: {
          ...args,
          checks: ["failed", "queued"].map((role) => ({
            role,
            profile: "reviewer",
          })),
        },
        checkpoint: {
          root,
          interactive: true,
          runId: "task",
          sessionId: "s",
          model: "test",
        },
        processConcurrency: 2,
        workflowTimeoutMs: 1500,
        runAgent,
      }),
    ).rejects.toThrow("No multiplexer available");
    expect(launched).toEqual(["reviewer", "failed"]);
    expect(stopped).toBe(true);
  } finally {
    unregister();
    rmSync(root, { recursive: true, force: true });
  }
});
