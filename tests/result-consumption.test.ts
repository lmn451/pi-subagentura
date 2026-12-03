import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  constants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import {
  appendCompletionEvent,
  appendEvent,
  artifactPath,
  newEventId,
  writeOutput,
} from "../src/artifact";
import {
  clearCompletionCoordinator,
  prepareCompletionManifest,
  prepareCompletionRecovery,
  publishCompletion,
  type CompletionSource,
} from "../src/completion-coordinator";
import { sessionLedgerPath } from "../src/completion-ledger";
import {
  registerInProcessJob,
  type JobState,
  type SubagentResult,
} from "../src/helpers";
import type { InteractiveSubagentState } from "../src/interactive-tmux";
import {
  advanceSessionScopeGeneration,
  clearSessionScopes,
  registerSessionScope,
  sessionOwner,
  type SessionScope,
} from "../src/session-scope";
import { registerInProcessSubagentTools } from "../src/tools/in-process";
import { registerInteractiveSubagentTools } from "../src/tools/interactive";
import {
  startWorkflowJob,
  workflowJobRegistry,
  type WorkflowJobState,
} from "../src/workflow-jobs";
import { registerWorkflowTool } from "../src/workflow-tool";

const { heldReceipt } = vi.hoisted(() => ({
  heldReceipt: {
    wait: undefined as ((path: string) => Promise<void>) | undefined,
  },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    async open(...args: Parameters<typeof actual.open>) {
      const handle = await actual.open(...args);
      const wait = heldReceipt.wait;
      const [path, flags] = args;
      if (wait && typeof flags === "number" && flags & constants.O_APPEND) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => {
          await wait(String(path));
          await sync();
        };
      }
      return handle;
    },
  };
});

function expectStructuredOutput(
  toolDef: { outputSchema?: TSchema },
  result: unknown,
): Record<string, unknown> {
  const outputSchema = toolDef.outputSchema;
  expect(outputSchema).toBeDefined();
  if (!outputSchema) throw new Error("tool outputSchema is missing");
  if (
    !result ||
    typeof result !== "object" ||
    !("structuredContent" in result)
  ) {
    throw new Error("tool result has no structuredContent");
  }
  const structuredContent = result.structuredContent;
  expect(Value.Check(outputSchema, structuredContent)).toBe(true);
  return structuredContent as Record<string, unknown>;
}

describe("result collection during receipt storage failure", () => {
  let root: string;
  let scope: SessionScope;
  let receiptPath: string;
  let unavailable: boolean;
  let entries: SessionEntry[];
  let tools: Map<
    string,
    { outputSchema?: TSchema; execute: (...args: any[]) => Promise<any> }
  >;

  beforeEach(() => {
    clearSessionScopes();
    root = mkdtempSync(join(tmpdir(), "subagentura-result-receipt-"));
    unavailable = true;
    entries = [];
    tools = new Map();
    const pi = {
      registerTool: (tool: any) => tools.set(tool.name, tool),
      registerCommand: vi.fn(),
      on: vi.fn(),
      getFlag: () => undefined,
      appendEntry: (customType: string, data: unknown) => {
        if (unavailable && customType === "subagentura-completion-consumed") {
          throw new Error("receipt storage unavailable");
        }
        entries.push({
          type: "custom",
          id: `test-entry-${entries.length}`,
          parentId: entries.at(-1)?.id ?? null,
          timestamp: "1970-01-01T00:00:00.000Z",
          customType,
          data,
        });
      },
    } as unknown as ExtensionAPI;
    scope = registerSessionScope({
      id: 1,
      generation: 1,
      lifecycle: "started",
      parentStreaming: true,
      cwd: root,
      pi,
      sessionManager: {
        getSessionId: () => "receipt-session",
        getSessionDir: () => root,
        getEntries: () => entries,
      },
    });
    receiptPath = sessionLedgerPath(
      root,
      "receipt-session",
      "subagentura-completion-consumed",
    );
    mkdirSync(receiptPath, { recursive: true });
    registerInProcessSubagentTools(pi, scope);
    registerInteractiveSubagentTools(pi, scope);
    registerWorkflowTool(pi, scope);
  });

  afterEach(() => {
    clearCompletionCoordinator(sessionOwner(scope));
    scope.inProcessJobs.clear();
    workflowJobRegistry.clear();
    clearSessionScopes();
    rmSync(root, { recursive: true, force: true });
  });

  function publish(source: CompletionSource, sourceId: string): void {
    publishCompletion(
      {
        schemaVersion: 1,
        completionId: `completion-${sourceId}`,
        source,
        sourceId,
        ...(source === "interactive" ? { turnId: "turn-result" } : {}),
        label: "Result",
        status: "done",
        policy: "each",
        references: [{ label: "result", value: sourceId }],
        completedAt: Date.now(),
      },
      sessionOwner(scope),
    );
  }

  function restoreStorage(): void {
    rmSync(receiptPath, { recursive: true });
    unavailable = false;
  }

  async function expectDurableConsumption(): Promise<void> {
    expect(
      entries.some(
        (entry) =>
          entry.type === "custom" &&
          entry.customType === "subagentura-completion-consumed",
      ),
    ).toBe(true);
    const owner = sessionOwner(scope);
    clearCompletionCoordinator(owner);
    await prepareCompletionRecovery(owner);
    expect(prepareCompletionManifest(owner)).toBeUndefined();
  }

  it.each([false, true])(
    "withholds the in-process result until receipt sync (generation replaced=%s)",
    async (replaceGeneration) => {
      const result: SubagentResult = {
        isError: false,
        output: "retained result",
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          cost: 0,
          turns: 1,
        },
      };
      const job: JobState = {
        id: "receipt-job",
        status: "done",
        session: {} as JobState["session"],
        startedAt: Date.now(),
        liveStatus: { turn: 1, output: result.output, usage: result.usage },
        result,
        promise: Promise.resolve(result),
        completionPolicy: "each",
        cleanupAfterCollection: true,
      };
      expect(registerInProcessJob(job, sessionOwner(scope))).toBe(true);
      publish("in-process", job.id);
      const read = () =>
        tools.get("get_subagent_result")!.execute("read", { jobId: job.id });

      await expect(read()).rejects.toThrow(
        /receipt.*persist|persist.*receipt/i,
      );
      expect(job.resultRetrieved).not.toBe(true);
      expect(job.cleanupAfterCollection).toBe(true);
      expect(scope.inProcessJobs.get(job.id)).toBe(job);
      restoreStorage();
      const syncEntered = Promise.withResolvers<void>();
      const releaseSync = Promise.withResolvers<void>();
      heldReceipt.wait = async (path) => {
        if (path !== receiptPath) return;
        syncEntered.resolve();
        await releaseSync.promise;
      };
      let exposed = false;
      let heartbeats = 0;
      const heartbeat = setInterval(() => heartbeats++, 5);
      const pending = read().then((value) => {
        exposed = true;
        return value;
      });
      let concurrent: ReturnType<typeof read> | undefined;
      try {
        await Promise.race([
          syncEntered.promise,
          pending.then(() => {
            throw new Error("Result returned before receipt sync");
          }),
        ]);
        const before = heartbeats;
        await vi.waitFor(() => expect(heartbeats).toBeGreaterThan(before + 2));
        expect(exposed).toBe(false);
        expect(job.resultRetrieved).not.toBe(true);
        expect(
          entries.some(
            (entry) =>
              entry.type === "custom" &&
              entry.customType === "subagentura-completion-consumed",
          ),
        ).toBe(false);
        if (replaceGeneration) {
          clearCompletionCoordinator(sessionOwner(scope));
          advanceSessionScopeGeneration(scope.id);
        } else {
          concurrent = read();
        }
      } finally {
        heldReceipt.wait = undefined;
        clearInterval(heartbeat);
        releaseSync.resolve();
      }
      const collected = await pending;
      if (replaceGeneration) {
        expect(collected.isError).toBe(true);
        expect(collected.structuredContent).toEqual({
          status: "session_unavailable",
          jobId: job.id,
        });
        expect(collected.content[0].text).not.toContain(result.output);
        expect(job.resultRetrieved).not.toBe(true);
        expect(
          entries.some(
            (entry) =>
              entry.type === "custom" &&
              entry.customType === "subagentura-completion-consumed",
          ),
        ).toBe(false);
        return;
      }
      expect((await concurrent)?.content[0].text).toBe(result.output);
      expect(
        readFileSync(receiptPath, "utf8").trimEnd().split("\n"),
      ).toHaveLength(1);
      expect(collected.content[0].text).toBe(result.output);
      expect(
        expectStructuredOutput(tools.get("get_subagent_result")!, collected),
      ).toMatchObject({
        jobId: job.id,
        status: "done",
        output: result.output,
      });
      expect(job.resultRetrieved).toBe(true);
      await expectDurableConsumption();
    },
  );

  it.each([false, true])(
    "preserves a workflow result for retry (error=%s)",
    async (failed) => {
      const job: WorkflowJobState = startWorkflowJob(
        "receipt-workflow",
        'export const meta = { name: "receipt-workflow", description: "d" };\n' +
          (failed
            ? 'throw new Error("workflow failure");'
            : 'return "retained result";'),
        { runAgent: vi.fn() },
        undefined,
        undefined,
        sessionOwner(scope),
      );
      await job.promise.catch(() => undefined);
      job.completionPolicy = "each";
      publish("workflow", job.id);
      const read = () =>
        tools
          .get("get_workflow_result")!
          .execute("read", { workflowId: job.id });

      await expect(read()).rejects.toThrow(
        /receipt.*persist|persist.*receipt/i,
      );
      expect(job.resultRetrieved).not.toBe(true);
      expect(workflowJobRegistry.get(job.id)).toBe(job);
      restoreStorage();
      const collected = await read();
      expect(collected.content[0].text).toContain(
        failed ? "workflow failure" : "retained result",
      );
      expect(
        expectStructuredOutput(tools.get("get_workflow_result")!, collected),
      ).toMatchObject({
        workflowId: job.id,
        status: failed ? "error" : "done",
        ...(failed
          ? { error: expect.stringContaining("workflow failure") }
          : {}),
        ...(!failed ? { result: "retained result" } : {}),
      });
      expect(job.resultRetrieved).toBe(true);
      await expectDurableConsumption();
    },
  );

  it("returns a typed empty artifact list and missing-read result", async () => {
    const context = { cwd: root, ui: { setStatus: vi.fn() } };
    const statusTool = tools.get("get_interactive_subagent_status")!;
    const emptyStatus = await statusTool.execute(
      "status-empty",
      {},
      undefined,
      undefined,
      context,
    );
    expect(expectStructuredOutput(statusTool, emptyStatus)).toMatchObject({
      status: "not_found",
      count: 0,
      subagents: [],
    });
    const missingStatus = await statusTool.execute(
      "status-missing",
      { jobId: "00000000" },
      undefined,
      undefined,
      context,
    );
    expect(expectStructuredOutput(statusTool, missingStatus)).toMatchObject({
      status: "not_found",
      jobId: "00000000",
      count: 0,
      subagents: [],
    });
    expect(missingStatus.isError).toBe(true);
    const listTool = tools.get("list_subagent_artifacts")!;
    const listed = await listTool.execute(
      "list-empty",
      {},
      undefined,
      undefined,
      context,
    );
    expect(expectStructuredOutput(listTool, listed)).toMatchObject({
      status: "ok",
      count: 0,
      artifacts: [],
    });

    const readTool = tools.get("read_subagent_artifact")!;
    const missing = await readTool.execute(
      "read-missing",
      { id: "00000000" },
      undefined,
      undefined,
      context,
    );
    expect(expectStructuredOutput(readTool, missing)).toMatchObject({
      id: "00000000",
      status: "not_found",
    });
    expect(missing.isError).toBe(true);
  });

  it.each(["retained snapshot", ""])(
    "preserves an interactive snapshot for retry (%j)",
    async (snapshot) => {
      const id = "abcd123400000001";
      const art = artifactPath(root, id);
      writeOutput(art, snapshot);
      appendCompletionEvent(art, {
        turnId: "turn-result",
        outcome: "done",
        source: "agent_settled",
      });
      scope.interactiveStates.set(id, {
        id,
        name: "Result",
        task: "task",
        cwd: root,
        artifactDir: art.dir,
        status: "exited",
        mux: "tmux",
        paneId: "%99",
        startedAt: Date.now(),
        sessionFile: join(root, "session.jsonl"),
        launchScriptFile: join(root, "launch.sh"),
        attachCommand: "",
        selectPaneCommand: "",
      } satisfies InteractiveSubagentState);
      const statusTool = tools.get("get_interactive_subagent_status")!;
      const status = await statusTool.execute(
        "status-populated",
        {},
        undefined,
        undefined,
        { cwd: root, ui: { setStatus: vi.fn() } },
      );
      expect(expectStructuredOutput(statusTool, status)).toMatchObject({
        status: "ok",
        count: 1,
        subagents: [
          expect.objectContaining({
            id,
            name: "Result",
            status: "exited",
          }),
        ],
      });
      const listTool = tools.get("list_subagent_artifacts")!;
      const listed = await listTool.execute(
        "list-populated",
        {},
        undefined,
        undefined,
        { cwd: root, ui: { setStatus: vi.fn() } },
      );
      const listedData = expectStructuredOutput(listTool, listed);
      expect(listedData).toMatchObject({
        status: "ok",
        count: 1,
        artifacts: [
          expect.objectContaining({
            id,
            name: "Result",
            status: "exited",
          }),
        ],
      });
      expect(JSON.stringify(listedData)).not.toContain(art.dir);
      expect(JSON.stringify(listedData)).not.toContain("task");
      publish("interactive", id);
      const read = () =>
        tools
          .get("read_subagent_artifact")!
          .execute(
            "read",
            { id, turnId: "turn-result" },
            undefined,
            undefined,
            {
              cwd: root,
            },
          );

      await expect(read()).rejects.toThrow(
        /receipt.*persist|persist.*receipt/i,
      );
      restoreStorage();
      const collected = await read();
      expect(collected.details.output).toBe(snapshot);
      expect(
        expectStructuredOutput(tools.get("read_subagent_artifact")!, collected),
      ).toMatchObject({
        id,
        status: "done",
        outputState: snapshot.length === 0 ? "empty" : "available",
        output: snapshot,
      });
      await expectDurableConsumption();
    },
  );

  it("does not treat an unmatched turn as pending after process exit", async () => {
    const id = "abcd123400000003";
    const art = artifactPath(root, id);
    writeOutput(art, "retained output for completed turn");
    appendCompletionEvent(art, {
      turnId: "turn-result",
      outcome: "done",
      source: "agent_settled",
    });
    appendEvent(art, {
      version: 2,
      eventId: newEventId(),
      turnId: "turn-result",
      ts: Date.now(),
      type: "process_exited",
      status: "done",
      exitCode: 0,
    });
    scope.interactiveStates.set(id, {
      id,
      name: "Closed",
      task: "task",
      cwd: root,
      artifactDir: art.dir,
      status: "exited",
      mux: "tmux",
      paneId: "%101",
      startedAt: Date.now(),
      sessionFile: join(root, "session.jsonl"),
      launchScriptFile: join(root, "launch.sh"),
      attachCommand: "",
      selectPaneCommand: "",
    } satisfies InteractiveSubagentState);
    publish("interactive", id);

    const readTool = tools.get("read_subagent_artifact")!;
    const result = await readTool.execute(
      "read-unmatched-turn",
      { id, turnId: "turn-missing" },
      undefined,
      undefined,
      { cwd: root },
    );
    const structured = expectStructuredOutput(readTool, result);

    expect(structured).toMatchObject({
      id,
      status: "not_found",
      outputState: "unavailable",
      output: null,
      turnId: "turn-missing",
    });
    expect(result.details.output).toBeNull();
    expect(result.content[0].text).not.toContain(
      "retained output for completed turn",
    );
    expect(
      entries.some(
        (entry) =>
          entry.type === "custom" &&
          entry.customType === "subagentura-completion-consumed",
      ),
    ).toBe(false);
    expect(prepareCompletionManifest(sessionOwner(scope))).toBeDefined();
  });

  it("does not return mutable output without a protocol-v2 completion", async () => {
    const id = "abcd123400000002";
    const art = artifactPath(root, id);
    writeOutput(art, "stale legacy output");
    scope.interactiveStates.set(id, {
      id,
      name: "Legacy",
      task: "task",
      cwd: root,
      artifactDir: art.dir,
      status: "exited",
      mux: "tmux",
      paneId: "%100",
      startedAt: Date.now(),
      sessionFile: join(root, "session.jsonl"),
      launchScriptFile: join(root, "launch.sh"),
      attachCommand: "",
      selectPaneCommand: "",
    } satisfies InteractiveSubagentState);

    const result = await tools
      .get("read_subagent_artifact")!
      .execute("read-legacy", { id }, undefined, undefined, { cwd: root });

    expect(result.details.output).toBeNull();
  });
});
