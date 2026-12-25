import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { approvalJournal, inspectCheckpoint } from "../src/workflow-checkpoint";
import { FlowSuspended, type WorkflowAgentRunner } from "../src/workflow-core";
import { runWorkflow } from "../src/workflow-worker";

const script =
  'export const meta={name:"refund",description:"flow"};\nreturn flow(args);';
const questions = [
  { id: "route", question: "Route?", options: ["Card", "Credit"] },
  { id: "notify", question: "Notify?", options: ["Email", "SMS"] },
];
const approve = { action: "approve" as const, answers: [1, 0] };

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "flow-human-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const checkpoint = {
    root,
    sessionId: "session",
    runId: "refund",
    model: "test",
  };
  const args = {
    id: "refund",
    version: "v1",
    goal: "Refund",
    acceptance: "Balanced",
    owner: { role: "returns", profile: "merchant" },
    maxCorrections: 0,
    gate: {
      questions,
      timeoutMs: 60000,
      transfer: { role: "payments", profile: "accountant", reason: "Audit" },
    },
  };
  const runAgent = vi.fn<WorkflowAgentRunner>(async ({ prompt }) => {
    const { step } = JSON.parse(prompt.split("\n")[1]);
    return {
      isError: false,
      output: JSON.stringify({
        operation: step.operation,
        revision: "r" + step.attempt,
        output: step.role,
      }),
      usage: {
        input: 1,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
        turns: 1,
      },
    };
  });
  const cwd = process.cwd();
  const status = () => inspectCheckpoint(checkpoint, cwd)!;
  const journal = (authorized = () => true) =>
    approvalJournal(checkpoint, cwd, { id: 1, generation: 1 }, authorized);
  const resume = () => runWorkflow(script, { args, checkpoint, runAgent });
  async function wait(revision = "r1") {
    await expect(resume()).rejects.toBeInstanceOf(FlowSuspended);
    const { runEpoch, flow, status: state } = status();
    expect(state).toBe("interrupted");
    expect(flow).toMatchObject({
      state: "waiting",
      gate: { revision, questionCount: 2 },
    });
    return { epoch: runEpoch, ...flow!.gate! };
  }
  const cancel = (epoch: number) => inspectCheckpoint(checkpoint, cwd, epoch);
  return { resume, wait, journal, status, runAgent, cancel, checkpoint };
}

it("leaves another root runnable while waiting and replays grouped approval without redispatch", async () => {
  const { wait, resume, journal, status, runAgent, checkpoint } = fixture();
  const { epoch, id, deadline } = await wait();
  const other = await runWorkflow(
    'export const meta={name:"other",description:"other"};\nreturn "ready";',
    {
      checkpoint: { ...checkpoint, runId: "other" },
      runAgent,
    },
  );
  expect(other.result).toBe("ready");
  expect(status().flow?.gate).toMatchObject({ id, deadline });
  expect(journal().reviewGate(epoch, id)).toMatchObject({
    policy: { questions },
    deadline,
  });
  journal().decideGate(epoch, id, approve);
  const first = await resume();
  expect(first.result).toMatchObject({
    state: "done",
    output: "returns",
    decisions: [
      { gateId: id, action: "approve", answers: ["Credit", "Email"] },
    ],
  });
  expect((await resume()).result).toEqual(first.result);
  expect(runAgent).toHaveBeenCalledTimes(1);
});

it("refuses stale, invalid and unauthorized decisions without consuming the gate", async () => {
  const { wait, journal } = fixture();
  const { epoch, id } = await wait();
  expect(() => journal().decideGate(epoch + 1, id, approve)).toThrow(/stale/i);
  expect(() => journal().decideGate(epoch, "0".repeat(64), approve)).toThrow(
    /stale/i,
  );
  for (const answers of [[1], [0, 2]])
    expect(() =>
      journal().decideGate(epoch, id, { ...approve, answers }),
    ).toThrow(/answer/i);
  expect(() => journal(() => false).decideGate(epoch, id, approve)).toThrow(
    /owner/i,
  );
  journal().decideGate(epoch, id, approve);
  expect(() => journal().decideGate(epoch, id, approve)).toThrow();
});

it.each([
  ["reject", "human_rejected"],
  ["changes", "correction_limit"],
] as const)(
  "blocks on %s without another owner call",
  async (action, reason) => {
    const { wait, journal, resume, runAgent } = fixture();
    const { epoch, id } = await wait();
    journal().decideGate(epoch, id, { action, answers: [0, 1] });
    expect((await resume()).result).toMatchObject({
      state: "blocked",
      reason,
      output: null,
    });
    expect(runAgent).toHaveBeenCalledTimes(1);
  },
);

it("requires a fresh decision on the transferred owner's revision", async () => {
  const { wait, journal, resume, runAgent } = fixture();
  const first = await wait();
  journal().decideGate(first.epoch, first.id, {
    action: "transfer",
    answers: [1, 0],
  });
  const { epoch, id } = await wait("r2");
  expect(id).not.toBe(first.id);
  expect(journal().reviewGate(epoch, id)).toMatchObject({
    owner: "payments",
    generation: 2,
  });
  expect(() => journal().decideGate(epoch, first.id, approve)).toThrow();
  journal().decideGate(epoch, id, approve);
  expect((await resume()).result).toMatchObject({
    state: "done",
    ownerGeneration: 2,
    output: "payments",
    decisions: [{ action: "transfer" }, { action: "approve" }],
  });
  expect(runAgent).toHaveBeenCalledTimes(2);
});

it("refuses late approval and expires the gate on resume", async () => {
  const { wait, journal, resume, runAgent } = fixture();
  const { epoch, id, deadline } = await wait();
  const clock = vi.spyOn(Date, "now").mockReturnValue(deadline + 1);
  try {
    expect(() => journal().decideGate(epoch, id, approve)).toThrow(/expired/i);
    expect((await resume()).result).toMatchObject({
      state: "blocked",
      reason: "human_timeout",
      decisions: [{ action: "expired" }],
    });
  } finally {
    clock.mockRestore();
  }
  expect(runAgent).toHaveBeenCalledTimes(1);
});

it("does not revive a cancelled gate on approval or restart", async () => {
  const { wait, journal, cancel, resume, status, runAgent } = fixture();
  const { epoch, id } = await wait();
  cancel(epoch);
  expect(() => journal().decideGate(epoch, id, approve)).toThrow();
  await expect(resume()).rejects.toThrow(/cancelled/i);
  expect(status()).toMatchObject({
    status: "cancelled",
    flow: { state: "cancelled" },
  });
  expect(runAgent).toHaveBeenCalledTimes(1);
});
