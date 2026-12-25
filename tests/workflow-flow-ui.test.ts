import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  clearSessionScopes,
  createSessionScope,
  registerSessionScope,
} from "../src/session-scope";
import { registerWorkflowTool } from "../src/workflow-tool";
import { workflowJobRegistry } from "../src/workflow-jobs";
import { inspectCheckpoint } from "../src/workflow-checkpoint";
import type { WorkflowAgentRunner } from "../src/workflow-core";

// Keep the real worker, job registry, lease and journal. Replace only provider work.
const runner = vi.hoisted(() => vi.fn<WorkflowAgentRunner>());
vi.mock("../src/workflow-worker", async (original) => {
  const worker = await original<typeof import("../src/workflow-worker")>();
  return {
    ...worker,
    startWorkflowExecution: (
      ...[script, opts]: Parameters<typeof worker.startWorkflowExecution>
    ) => worker.startWorkflowExecution(script, { ...opts, runAgent: runner }),
  };
});
let cwd: string;
afterEach(async () => {
  await Promise.allSettled(
    [...workflowJobRegistry.values()].map((job) => job.promise),
  );
  workflowJobRegistry.clear();
  clearSessionScopes();
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true });
});
function host(proposal = "private output") {
  cwd = mkdtempSync(join(tmpdir(), "flow-ui-"));
  vi.stubEnv("HOME", cwd);
  runner.mockReset().mockImplementation(async ({ prompt }) => {
    const { step } = JSON.parse(prompt.split("\n")[1]);
    return {
      isError: false,
      output: JSON.stringify({
        operation: step.operation,
        revision: "r1",
        output: proposal,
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
  const commands = new Map<string, any>(),
    tools = new Map<string, any>();
  const pi = {
    on: vi.fn(),
    registerCommand: (name: string, c: any) => commands.set(name, c),
    registerTool: (t: any) => tools.set(t.name, t),
    registerMessageRenderer: vi.fn(),
    getActiveTools: () => ["workflow"],
    sendMessage: vi.fn(),
  } as any;
  const scope = createSessionScope(pi);
  const ui = {
    notify: vi.fn(),
    custom: vi.fn(async (factory: any): Promise<boolean | undefined> => {
      let reviewed: boolean | undefined;
      const pager = factory(
        { terminal: { rows: 12 }, requestRender: vi.fn() },
        {},
        {},
        (value: boolean) => {
          reviewed = value;
        },
      );
      const lines = pager.render(80);
      expect(lines[0]).toContain("UNTRUSTED PROPOSAL");
      expect(lines[2]).toBe("| " + JSON.stringify(proposal) + " |");
      pager.handleInput("\r");
      return reviewed;
    }),
    select: vi.fn(async (_title: string, options: string[]) => options[1]),
    confirm: vi.fn(async () => true),
  };
  const ctx = {
    cwd,
    sessionManager: { getSessionId: () => "parent" },
    model: { provider: "test", id: "one" },
    ui,
    hasUI: true,
    mode: "tui",
  };
  Object.assign(scope, {
    cwd,
    ui,
    sessionManager: ctx.sessionManager,
    lifecycle: "started",
  });
  registerSessionScope(scope);
  registerWorkflowTool(pi, scope);
  const args = {
    id: "refund",
    version: "v1",
    goal: "private goal",
    acceptance: "private acceptance",
    owner: { role: "returns", profile: "merchant" },
    maxCorrections: 0,
    gate: {
      questions: [
        {
          id: "route",
          question: "private route?",
          options: ["Card", "Credit"],
        },
      ],
      timeoutMs: 60000,
      transfer: {
        role: "payments",
        profile: "accountant",
        reason: "private reason",
      },
    },
  };
  const start = (asyncMode = false) =>
    tools.get("workflow").execute(
      "id",
      {
        script:
          'export const meta={name:"refund",description:"flow"};\nreturn flow(args);',
        args,
        checkpointId: "receipt",
        async: asyncMode,
      },
      undefined,
      undefined,
      ctx,
    );
  const status = () =>
    inspectCheckpoint({ sessionId: "parent", runId: "receipt" }, cwd)!;
  const command = (raw: string) =>
    commands.get("workflow-plan").handler(raw, ctx);
  const gate = () => command("receipt 1 gate " + status().flow!.gate!.id);
  return { ctx, ui, start, scope, status, command, gate, tools };
}

it("suspends synchronously, confirms the grouped answers and transfer, and reports only aggregate metrics", async () => {
  const { ui, start, status, command, gate, tools } = host();
  const result = await start();
  expect(result.details).toMatchObject({
    status: "interrupted",
    runEpoch: 1,
    durableId: "checkpoint:receipt",
  });
  expect(ui.notify).toHaveBeenCalledWith(
    expect.stringContaining(result.details.command),
    "info",
  );
  expect(tools.has("workflow-plan")).toBe(false);
  ui.select
    .mockResolvedValueOnce("2. Credit")
    .mockResolvedValueOnce("transfer");
  await gate();
  expect(ui.custom).toHaveBeenCalledBefore(ui.select);
  expect(JSON.stringify([result, status()])).not.toContain("private output");
  expect(ui.confirm).toHaveBeenCalledWith(
    expect.stringContaining(result.details.gateId),
    expect.stringContaining("payments/accountant"),
  );
  expect(ui.confirm.mock.calls.flat().join(" ")).toContain(
    "private route?: Credit",
  );
  expect(status()).toMatchObject({
    status: "interrupted",
    flow: { decisions: [{ action: "transfer" }] },
  });
  expect(runner).toHaveBeenCalledTimes(1);
  await command("metrics receipt receipt");
  const message = ui.notify.mock.calls.at(-1)![0];
  expect(JSON.parse(message)).toMatchObject([
    { checkpoints: 1, handoffs: 1, version: "v1" },
  ]);
  expect(message).not.toMatch(/private|receipt|Credit|refund/);
  await command("metrics private-prompt");
  expect(ui.notify.mock.calls.at(-1)![0]).not.toContain("private-prompt");
});

it("shows the complete escaped bound output before questions and fails closed on dismissal", async () => {
  const proposal =
    "private output\x1b]52;c;test\x07\r\nEnter: continue\u202e\u2067" +
    "x".repeat(700) +
    "\\u202e\u009b\u200f✅end";
  const { ui, start, gate, status } = host(proposal);
  await start();
  let displayed = "";
  const done = vi.fn();
  ui.custom.mockImplementationOnce(async (factory) => {
    const pager = factory(
      { terminal: { rows: 9 }, requestRender: vi.fn() },
      {},
      {},
      done,
    );
    for (let page = 0; page < 20; page++) {
      const lines: string[] = pager.render(50);
      displayed += lines
        .slice(2, -2)
        .map((line) => line.slice(2, -2))
        .join("");
      if (lines.at(-1)?.startsWith("Enter:")) break;
      pager.handleInput("\r");
      pager.handleInput("n");
    }
    pager.handleInput("\x1b");
    return done.mock.calls[0]?.[0];
  });
  await gate();
  expect(done.mock.calls).toEqual([[false]]);
  expect(displayed).toMatch(/^[ -~]+$/);
  expect(JSON.parse(displayed)).toBe(proposal);
  ui.custom.mockResolvedValueOnce(undefined);
  await gate();
  expect(ui.select).not.toHaveBeenCalled();
  expect(ui.confirm).not.toHaveBeenCalled();
  expect(status().flow?.state).toBe("waiting");
  expect(JSON.stringify([status(), ui.notify.mock.calls])).not.toContain(
    "private output",
  );
});

it("requires an interactive parent and the exact waiting gate", async () => {
  const { ctx, ui, scope, start, gate, command, status } = host();
  await start();
  ui.notify.mockClear();
  ctx.mode = "rpc";
  await gate();
  ctx.mode = "tui";
  ctx.hasUI = false;
  await gate();
  ctx.hasUI = true;
  scope.lineageMode = "child";
  await gate();
  await command("metrics receipt");
  scope.lineageMode = "root";
  const active = vi.spyOn(scope.pi, "getActiveTools").mockReturnValue([]);
  await gate();
  active.mockRestore();
  scope.cwd = tmpdir();
  await gate();
  scope.cwd = cwd;
  ctx.sessionManager = { getSessionId: () => "other" };
  await gate();
  expect(ui.notify).not.toHaveBeenCalled();
  expect(ui.custom).not.toHaveBeenCalled();
  ctx.sessionManager = { getSessionId: () => "parent" };
  await command("receipt 2 gate " + status().flow!.gate!.id);
  await command("receipt 1 gate " + "0".repeat(64));
  expect(ui.select).not.toHaveBeenCalled();
  expect(ui.confirm).not.toHaveBeenCalled();
});

it("does not consume an unoffered answer, a cancellation or a stale confirmation", async () => {
  const { ui, scope, start, status, gate } = host();
  await start();
  ui.select.mockResolvedValueOnce("Credit");
  await gate();
  expect(ui.confirm).not.toHaveBeenCalled();
  ui.confirm.mockResolvedValueOnce(false);
  await gate();
  ui.confirm.mockImplementationOnce(async () => {
    scope.generation++;
    return true;
  });
  ui.notify.mockClear();
  await gate();
  expect(ui.confirm).toHaveBeenCalledTimes(2);
  expect(status().flow?.state).toBe("waiting");
  expect(ui.notify).not.toHaveBeenCalled();
});

it.each([false, true])(
  "notifies only the original active parent on async suspension (closed=%s)",
  async (closed) => {
    const { ui, scope, start, status } = host();
    await start(true);
    if (closed) scope.workflowAdmissionClosed = true;
    await vi.waitFor(() => expect(workflowJobRegistry.size).toBe(0));
    expect(status().flow?.state).toBe("waiting");
    expect(ui.notify).toHaveBeenCalledTimes(closed ? 0 : 1);
    if (!closed)
      expect(ui.notify).toHaveBeenCalledWith(
        expect.stringContaining(
          "/workflow-plan receipt 1 gate " + status().flow!.gate!.id,
        ),
        "info",
      );
  },
);
