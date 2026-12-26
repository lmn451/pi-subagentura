import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import {
  approvalJournal,
  inspectCheckpoint,
  openCheckpoint,
} from "../src/workflow-checkpoint";
import { runWorkflow } from "../src/workflow-worker";
import type { WorkflowPlan } from "../src/workflow-plan";
const checkpoint = {
  sessionId: "session",
  model: "test",
  runId: "run",
  root: "",
};
const plan: WorkflowPlan = {
  name: "check",
  phases: [
    {
      title: "first",
      mode: "sequence",
      tasks: ["a", "b"].map((id) => ({
        id,
        prompt: id,
        isolation: "in-process",
      })),
    },
  ],
};
const cwd = process.cwd();
const open = () =>
  openCheckpoint(checkpoint, cwd, "workflow-plan:v1", plan, 2, plan);
const api = (generation = 1, authorized = () => true) =>
  approvalJournal(checkpoint, cwd, { id: 1, generation }, authorized);
const status = () => inspectCheckpoint(checkpoint, cwd);
beforeEach(() => {
  checkpoint.root = mkdtempSync(join(tmpdir(), "workflow-approval-"));
  open().close();
});
afterEach(() => rmSync(checkpoint.root, { recursive: true, force: true }));
it("atomically consumes a request and changes the plan only once", () => {
  const request = api().request(1, 1, { action: "skip", taskId: "b" });
  expect(status()?.plan?.tasks[1].status).toBe("pending");
  expect(api().review(1, 1, request.requestId)).toEqual(request);
  expect(() => api(2).decide(request, true)).toThrow(/stale/);
  expect(() => api().decide({ ...request, version: 99 }, true)).toThrow(
    /changed/,
  );
  expect(() =>
    api().decide({ ...request, policyHash: "0".repeat(64) }, true),
  ).toThrow(/changed/);
  expect(api().decide(request, true)).toBe(2);
  expect(() => api().decide(request, true)).toThrow();
  expect(status()?.plan?.tasks[1].status).toBe("skipped");
  expect(status()?.approvals?.[0].status).toBe("approved");
});
it("keeps a refusal final without changing the budget or revision", () => {
  const req = api().request(1, 1, { action: "budget", budget: 5 });
  expect(api().decide(req, false)).toBe(1);
  expect(() => api().decide(req, true)).toThrow(/consumed/);
  expect(status()).toMatchObject({
    budgetTotal: 2,
    approvals: [{ status: "denied" }],
  });
});
it("rejects stale requests, changed owners and stale claims", () => {
  const first = api().request(1, 1, { action: "budget", budget: 9 });
  const second = api().request(1, 1, { action: "block", taskId: "a" });
  expect(() =>
    api(1, vi.fn().mockReturnValueOnce(true).mockReturnValue(false)).decide(
      first,
      true,
    ),
  ).toThrow(/owner/);
  expect(status()?.approvals?.[0].status).toBe("pending");
  api().decide(second, true);
  expect(() => api().decide(first, true)).toThrow();
  expect(status()?.approvals?.[0].status).toBe("stale");
});
it("invalidates pending requests after a new run epoch", () => {
  const req = api().request(1, 1, { action: "budget", budget: 9 });
  open().close();
  expect(() => api().decide(req, true)).toThrow();
  expect(status()?.budgetTotal).toBe(2);
});
it("reuses charged work after an approved budget increase", async () => {
  const runner = vi.fn(async ({ prompt }: { prompt: string }) => ({
    output: prompt,
    isError: false as const,
    usage: {
      input: 1,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
      turns: 1,
      cost: 0,
    },
  }));
  const run = (
    budgetTotal: number,
    expectedEpoch: number,
    expectedRevision: number,
  ) =>
    runWorkflow("workflow-plan:v1", {
      plan,
      checkpoint: { ...checkpoint, expectedEpoch, expectedRevision },
      budgetTotal,
      runAgent: runner,
    });
  await expect(run(2, 1, 1)).rejects.toThrow(/budget exhausted/);
  expect(runner).toHaveBeenCalledTimes(1);
  await expect(run(6, 2, 1)).rejects.toThrow(/approved workflow budget/);
  const req = api().request(2, 1, { action: "budget", budget: 6 });
  api().decide(req, true);
  await expect(run(2, 2, 2)).rejects.toThrow(/approved workflow budget/);
  expect(await run(6, 2, 2)).toMatchObject({
    tokensSpent: 4,
    usage: { attempts: 2 },
  });
  expect(runner).toHaveBeenCalledTimes(2);
  expect(status()).toMatchObject({ status: "done", budgetTotal: 6 });
});

it("reserves capacity for human decisions when tool requests reach their quota", () => {
  const journal = api();
  for (let i = 0; i < 32; i++)
    journal.request(1, 1, { action: "budget", budget: 3 + i }, "tool");
  expect(() =>
    journal.request(1, 1, { action: "budget", budget: 35 }, "tool"),
  ).toThrow(/limit/);
  const request = journal.request(1, 1, { action: "budget", budget: 35 });
  expect(journal.decide(request, true)).toBe(2);
  expect(status()?.budgetTotal).toBe(35);
}, 15000);
it("allows a retry after losing authorization at the publication boundary", () => {
  const proposal = api().request(1, 1, { action: "budget", budget: 8 });
  const authorized = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  expect(() => api(1, authorized).decide(proposal, true)).toThrow(
    "owner changed",
  );
  expect(status()?.budgetTotal).toBe(2);
  expect(status()?.approvals?.[0].status).toBe("pending");
  expect(api().decide(proposal, true)).toBe(2);
  expect(status()?.budgetTotal).toBe(8);
});
it("does not approve a changed proposal, wrong session or cancelled run", () => {
  const request = api().request(1, 1, { action: "budget", budget: 4 });
  expect(() =>
    api().decide(
      { ...request, change: { action: "budget", budget: 400 } },
      true,
    ),
  ).toThrow(/changed/);
  expect(() =>
    approvalJournal(
      { ...checkpoint, sessionId: "other" },
      cwd,
      { id: 1, generation: 1 },
      () => true,
    ).decide(request, true),
  ).toThrow("not found");
  inspectCheckpoint(checkpoint, cwd, 1);
  expect(() => api().decide(request, true)).toThrow();
  expect(status()?.budgetTotal).toBe(2);
});
