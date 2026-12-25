import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { startSubagentJob } from "../src/helpers";
import { clearSessionScopes, sessionOwner } from "../src/session-scope";
import type { WorkflowAgentRunner } from "../src/workflow-core";
import { runWorkflow } from "../src/workflow-worker";
import { createTestSessionScope } from "./session-scope-fixture";

const createSession = vi.hoisted(() => vi.fn());
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@earendil-works/pi-coding-agent")>()),
  createAgentSession: createSession,
  ModelRuntime: { create: async () => ({}) },
}));

afterEach(() => clearSessionScopes());

function stats(output: number, cost: number) {
  return { tokens: { input: 0, output, cacheRead: 0, cacheWrite: 0 }, cost };
}

async function pinned(
  before: ReturnType<typeof stats> | undefined,
  after: ReturnType<typeof stats> | undefined,
  output: string,
  fail = false,
  turns = 1,
) {
  const messages: unknown[] = before?.tokens.output
    ? [{ role: "assistant", usage: { output: 500 } }]
    : [];
  let totals = before;
  createSession.mockResolvedValueOnce({
    session: {
      agent: { state: { messages } },
      subscribe: () => () => {},
      dispose: () => {},
      getSessionStats: () => totals,
      prompt: async () => {
        for (let i = 0; i < turns; i++) {
          messages.push({
            role: "assistant",
            content: [{ type: "text", text: i === turns - 1 ? output : "" }],
            usage: {
              output: 800 / turns,
              cost: { total: turns === 1 ? 0.25 : 0.001 },
            },
          });
        }
        totals = after;
        if (fail) throw new Error("failed");
      },
    },
  });
  const job = await startSubagentJob({
    flowSession: SessionManager.inMemory(),
    owner: sessionOwner(createTestSessionScope()),
    task: "refund",
    cwd: process.cwd(),
    contextText: null,
    persona: undefined,
    defaultModel: undefined,
    modelOverride: undefined,
    signal: undefined,
    onUpdate: undefined,
  });
  job.start();
  return job.jobPromise;
}

it.each([
  { prior: 0, turns: 1 },
  { prior: 500, turns: 1 },
  { prior: null, turns: 1 },
  { prior: 500, turns: 8 },
])(
  "charges pinned output once on replay (prior=$prior, turns=$turns)",
  async ({ prior, turns }) => {
    const root = mkdtempSync(join(tmpdir(), "flow-accounting-"));
    try {
      const checkpoint = { root, runId: "task", sessionId: "s", model: "test" };
      const args = {
        id: "refund-1",
        version: "v1",
        goal: "Refund",
        acceptance: "Balanced",
        owner: {
          role: "returns",
          profile: "merchant",
          assignment: { mode: "create" },
        },
        ...(prior === null
          ? {}
          : {
              consultation: {
                role: "payments",
                profile: "accountant",
                reason: "Verify balance",
                maxCorrections: 1,
              },
            }),
      };
      const runAgent = vi.fn<WorkflowAgentRunner>(async ({ prompt }) => {
        const operation = JSON.parse(prompt.split("\n")[1]).step.operation;
        const cost = prior ? 1 : 0;
        // Accumulate like the SDK: 300 compaction tokens add no cost.
        let terminalCost = cost;
        for (let i = 0; i < turns; i++)
          terminalCost += turns === 1 ? 0.75 : 0.001;
        if (turns === 8) expect(terminalCost).toBe(1.0079999999999991);
        return pinned(
          prior === null ? undefined : stats(prior, cost),
          stats((prior ?? 500) + 1100, terminalCost),
          JSON.stringify({ operation, revision: "r", output: "ok" }),
          false,
          turns,
        );
      });
      for (let i = 0; i < 2; i++) {
        const result = runWorkflow(
          'export const meta={name:"refund",description:"flow"};\nreturn await flow(args);',
          { args, checkpoint, runAgent, budgetTotal: 1000 },
        );
        if (prior === null) {
          await expect(result).resolves.toMatchObject({
            result: { state: "done" },
            usage: {
              attempts: 1,
              output: 800,
              costUsd: 0.25,
              completeness: "lower_bound",
            },
          });
        } else {
          await expect(result).rejects.toMatchObject({
            message: "Workflow token budget exhausted.",
            usage: {
              attempts: 1,
              output: 1100,
              turns,
              costUsd: turns === 1 ? 0.75 : 0.008,
              completeness: turns === 1 ? "exact" : "lower_bound",
            },
          });
        }
      }
      expect(runAgent.mock.calls.map(([r]) => r.flowProfile)).toEqual([
        "merchant",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it.each([
  [undefined, 800, 0.25],
  [stats(500, 1), 800, 0.25],
  [stats(499, 2), 800, 1],
  [stats(1600, NaN), 1100, 0.25],
  [stats(1600, 0.5), 1100, 0.25],
  [{ tokens: { ...stats(1600, 2).tokens, input: NaN }, cost: 2 }, 1100, 1],
] as const)(
  "retains independent deltas on failure with unusable terminal stats %j",
  async (after, output, cost) => {
    expect(await pinned(stats(500, 1), after, "", true)).toMatchObject({
      isError: true,
      usagePartial: true,
      usage: { output, cost },
    });
  },
);

it("never charges cumulative cost when only the baseline cost is invalid", async () => {
  expect(await pinned(stats(500, NaN), stats(1600, 1.75), "ok")).toMatchObject({
    usagePartial: true,
    usage: { output: 1100, cost: 0.25 },
  });
});
