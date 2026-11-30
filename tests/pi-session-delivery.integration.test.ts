import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appendCompletionEvent,
  artifactPath,
  listOutputHistory,
  readEventRecords,
  writeOutput,
} from "../src/artifact";
import { __setTmuxMultiplexer } from "../src/multiplexer";
import {
  clearSessionScopes,
  getSessionScopes,
  sessionOwner,
  type SessionScope,
} from "../src/session-scope";
import { writeCliScript } from "../src/subagent-artifact-cli";
import {
  createPiSessionHarness,
  type PiSessionHarness,
  withIsolatedPiRuntime,
} from "./helpers/pi-session-harness";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  ModelRegistry,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
  registerInProcessJob,
  removeInProcessJob,
  startSubagentJob,
  type JobState,
  type SubagentResult,
} from "../src/helpers";
import { sessionLedgerPath } from "../src/completion-ledger";
import { registerInProcessSubagentTools } from "../src/tools/in-process";
import { createTestSessionScope } from "./session-scope-fixture";
import { SCHEMA_RETRIES } from "../src/workflow-core";
import { registerWorkflowTool } from "../src/workflow-tool";

import {
  clearCompletionCoordinator,
  flushCompletionManifests,
  prepareCompletionManifest,
  publishCompletion,
  registerCompletionMember,
  settleCompletionParentTurn,
} from "../src/completion-coordinator";
const repoRoot = new URL("..", import.meta.url).pathname;
const harnesses: PiSessionHarness[] = [];
const artifactRoots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const harness of harnesses.splice(0)) harness.dispose();
  for (const root of artifactRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
  clearSessionScopes();
  __setTmuxMultiplexer(undefined);
});

function childArtifact() {
  const root = mkdtempSync(join(tmpdir(), "pi-subagentura-child-session-"));
  artifactRoots.push(root);
  return artifactPath(root, "child0001");
}
function resolveHarnessScope(
  harness: PiSessionHarness,
  existingScopeIds: ReadonlySet<number>,
): SessionScope {
  const newScopes = getSessionScopes().filter(
    (candidate) => !existingScopeIds.has(candidate.id),
  );
  const scope =
    newScopes.find(
      (candidate) => candidate.sessionManager === harness.sessionManager,
    ) ?? (newScopes.length === 1 ? newScopes[0] : undefined);
  if (!scope) throw new Error("harness extension has no exact SessionScope");
  scope.lifecycle = "started";
  scope.sessionManager = harness.sessionManager;
  scope.ui = harness.session.extensionRunner.getUIContext();
  scope.isParentIdle = () => !harness.session.isStreaming;
  return scope;
}

async function setupCoordinatorHarness() {
  const existingScopeIds = new Set(getSessionScopes().map(({ id }) => id));
  const harness = await createPiSessionHarness(repoRoot);
  harnesses.push(harness);
  const scope = resolveHarnessScope(harness, existingScopeIds);
  return { harness, scope };
}

describe("coordinated completion delivery", () => {
  it.each([false, true])(
    "withholds artifact output until receipt recovery and preserves consumption after reload (Pi storage blocked=%s)",
    async (blockPiStorage) => {
      const root = mkdtempSync(join(tmpdir(), "pi-artifact-receipt-"));
      artifactRoots.push(root);
      const manager = SessionManager.create(root, join(root, "sessions"));
      const existingScopes = new Set(getSessionScopes().map(({ id }) => id));
      const harness = await createPiSessionHarness(root, {
        extensionRoot: repoRoot,
        includeTools: true,
        sessionManager: manager,
      });
      harnesses.push(harness);
      const scope = resolveHarnessScope(harness, existingScopes);
      const owner = sessionOwner(scope);
      const seed = harness.session.prompt(
        "Initialize artifact receipt session.",
      );
      await vi.waitFor(() => expect(harness.contexts).toHaveLength(1));
      harness.completeNext();
      await seed;
      scope.parentStreaming = true;
      const id = "abcd123400000001";
      const turnId = "artifact-receipt-turn";
      const output = "private artifact output retained for recovery";
      const art = artifactPath(root, id);
      writeOutput(art, output);
      appendCompletionEvent(art, {
        turnId,
        outcome: "done",
        source: "agent_settled",
      });
      scope.interactiveStates.set(id, {
        id,
        name: "Receipt artifact",
        task: "Retain snapshot",
        cwd: root,
        artifactDir: art.dir,
        status: "exited",
        mux: "tmux",
        paneId: "%99",
        startedAt: Date.now(),
        sessionFile: join(root, "child.jsonl"),
        launchScriptFile: join(root, "launch.sh"),
        attachCommand: "",
        selectPaneCommand: "",
      });
      publishCompletion(
        {
          schemaVersion: 1,
          completionId: `interactive:${id}:${turnId}`,
          source: "interactive",
          sourceId: id,
          turnId,
          label: "Receipt artifact",
          status: "done",
          policy: "each",
          references: [{ label: "output", value: art.dir }],
          completedAt: Date.now(),
        },
        owner,
      );
      const sessionFile = manager.getSessionFile()!;
      const receiptPath = sessionLedgerPath(
        manager.getSessionDir(),
        manager.getSessionId(),
        "subagentura-completion-consumed",
      );
      mkdirSync(receiptPath, { recursive: true });
      if (blockPiStorage) {
        renameSync(sessionFile, `${sessionFile}.retained`);
        mkdirSync(sessionFile);
      }
      const tool = harness.session.agent.state.tools.find(
        (candidate) => candidate.name === "read_subagent_artifact",
      )!;
      const read = () => tool.execute("read-artifact", { id, turnId });
      for (let attempt = 0; attempt < 3; attempt++) {
        let exposed: unknown;
        await expect(
          read().then((result) => {
            exposed = result;
          }),
        ).rejects.toThrow(/receipt.*persist|persist.*receipt/i);
        expect(exposed).toBeUndefined();
        expect(
          manager
            .getEntries()
            .filter(
              (entry) =>
                entry.type === "custom" &&
                entry.customType === "subagentura-completion-consumed",
            ),
        ).toHaveLength(0);
        clearCompletionCoordinator(owner);
        expect(prepareCompletionManifest(owner)).toBeDefined();
      }
      rmSync(receiptPath, { recursive: true });
      if (blockPiStorage) {
        rmSync(sessionFile, { recursive: true });
        renameSync(`${sessionFile}.retained`, sessionFile);
      }
      expect((await read()).details).toMatchObject({
        id,
        output,
      });
      expect(readFileSync(receiptPath, "utf8")).toContain(id);
      expect(readFileSync(sessionFile, "utf8")).toContain(
        "subagentura-completion-consumed",
      );
      clearCompletionCoordinator(owner);
      expect(prepareCompletionManifest(owner)).toBeUndefined();
      scope.sessionManager = SessionManager.open(sessionFile);
      clearCompletionCoordinator(owner);
      expect(prepareCompletionManifest(owner)).toBeUndefined();
    },
  );

  it.each([false, true])(
    "requires a durable receipt across retries and coordinator reload (Pi storage blocked=%s)",
    async (blockPiStorage) => {
      const root = mkdtempSync(join(tmpdir(), "pi-receipt-persistence-"));
      artifactRoots.push(root);
      const manager = SessionManager.create(root, join(root, "sessions"));
      const existingScopes = new Set(getSessionScopes().map(({ id }) => id));
      const harness = await createPiSessionHarness(root, {
        extensionRoot: repoRoot,
        includeTools: true,
        sessionManager: manager,
      });
      harnesses.push(harness);
      const scope = resolveHarnessScope(harness, existingScopes);
      const owner = sessionOwner(scope);
      const seed = harness.session.prompt("Initialize the persisted session.");
      await vi.waitFor(() => expect(harness.contexts).toHaveLength(1));
      harness.completeNext();
      await seed;
      scope.parentStreaming = true;
      const usage = {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
        turns: 1,
      };
      const result: SubagentResult = {
        output: "retained result",
        isError: false,
        usage,
      };
      const job: JobState = {
        id: "durable-receipt-job",
        session: harness.session,
        status: "done",
        startedAt: Date.now(),
        liveStatus: { turn: 1, output: result.output, usage },
        promise: Promise.resolve(result),
        result,
        completionPolicy: "each",
      };
      expect(registerInProcessJob(job, owner)).toBe(true);
      publishCompletion(
        {
          schemaVersion: 1,
          completionId: "job:durable-receipt-job",
          source: "in-process",
          sourceId: job.id,
          label: "Retained job",
          status: "done",
          policy: "each",
          references: [{ label: "result", value: job.id }],
          completedAt: Date.now(),
        },
        owner,
      );
      const sessionFile = manager.getSessionFile()!;
      expect(readFileSync(sessionFile, "utf8")).toContain(
        "subagentura-completion",
      );
      const receiptPath = sessionLedgerPath(
        manager.getSessionDir(),
        manager.getSessionId(),
        "subagentura-completion-consumed",
      );
      mkdirSync(receiptPath, { recursive: true });
      if (blockPiStorage) {
        renameSync(sessionFile, `${sessionFile}.retained`);
        mkdirSync(sessionFile);
      }
      const tool = harness.session.agent.state.tools.find(
        (candidate) => candidate.name === "get_subagent_result",
      )!;
      const read = () => tool.execute("read-result", { jobId: job.id });
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          await expect(read()).rejects.toThrow(/persist.*receipt/i);
          expect(job.resultRetrieved).not.toBe(true);
          expect(
            manager
              .getEntries()
              .filter(
                (entry) =>
                  entry.type === "custom" &&
                  entry.customType === "subagentura-completion-consumed",
              ),
          ).toHaveLength(0);
          clearCompletionCoordinator(owner);
          expect(prepareCompletionManifest(owner)).toBeDefined();
        }
        rmSync(receiptPath, { recursive: true });
        if (blockPiStorage) {
          rmSync(sessionFile, { recursive: true });
          renameSync(`${sessionFile}.retained`, sessionFile);
        }
        expect((await read()).content).toEqual([
          { type: "text", text: result.output },
        ]);
        expect(readFileSync(receiptPath, "utf8")).toContain(job.id);
        expect(job.resultRetrieved).toBe(true);
        clearCompletionCoordinator(owner);
        expect(prepareCompletionManifest(owner)).toBeUndefined();
      } finally {
        removeInProcessJob(job.id, owner);
      }
    },
  );

  it("keeps the durable user notice out of provider context and sends one compact manifest", async () => {
    const { harness, scope } = await setupCoordinatorHarness();
    const owner = sessionOwner(scope);
    scope.parentStreaming = true;
    publishCompletion(
      {
        schemaVersion: 1,
        completionId: "interactive:agent-a:turn-a",
        source: "interactive",
        sourceId: "agent-a",
        turnId: "turn-a",
        label: "Agent a",
        status: "done",
        policy: "each",
        references: [
          {
            label: "output",
            value: "/tmp/artifacts/a/outputs/event-a.md",
          },
          {
            label: "activity",
            value: "/tmp/artifacts/a/events.ndjson",
          },
        ],
        completedAt: 1,
      },
      owner,
    );

    const completionEntries = harness.sessionManager
      .getEntries()
      .filter(
        (entry: any) =>
          entry.type === "custom" &&
          entry.customType === "subagentura-completion",
      );
    expect(completionEntries).toHaveLength(1);
    expect(harness.contexts).toHaveLength(0);

    scope.parentStreaming = false;
    flushCompletionManifests(owner);
    await vi.waitFor(() => expect(harness.contexts).toHaveLength(1));
    const providerContext = JSON.stringify(harness.contexts[0]);
    expect(providerContext).toContain("Completed background work");
    expect(providerContext).toContain("outputs/event-a.md");
    expect(providerContext).toContain("events.ndjson");
    // Static system guidance can name the entry type without injecting a notice.
    const conversationMessages = harness.contexts[0].messages.filter(
      (message) => message.role !== "system",
    );
    expect(JSON.stringify(conversationMessages)).not.toContain(
      "subagentura-completion",
    );
    expect(providerContext).not.toContain("untrusted-subagent-output");
    harness.completeNext();
    await harness.session.waitForIdle();
  });

  it("attaches a ready manifest to human input instead of queuing another turn", async () => {
    const { harness, scope } = await setupCoordinatorHarness();
    const owner = sessionOwner(scope);
    scope.parentStreaming = true;
    publishCompletion(
      {
        schemaVersion: 1,
        completionId: "job:human-priority",
        source: "in-process",
        sourceId: "human-priority",
        label: "Job human-priority",
        status: "done",
        policy: "each",
        references: [
          {
            label: "result",
            value: 'call get_subagent_result with jobId "human-priority"',
          },
        ],
        completedAt: 2,
      },
      owner,
    );
    scope.parentStreaming = false;

    const prompt = harness.session.prompt("What changed?");
    await vi.waitFor(() => expect(harness.contexts).toHaveLength(1));
    const providerContext = JSON.stringify(harness.contexts[0]);
    expect(providerContext).toContain("What changed?");
    expect(providerContext).toContain("Job human-priority");
    expect(
      harness.sessionManager
        .getEntries()
        .filter(
          (entry: any) =>
            entry.type === "custom_message" &&
            entry.customType === "subagent-manifest",
        ),
    ).toHaveLength(1);
    harness.completeNext();
    await prompt;
  });

  it("resumes once after every sealed related member is terminal", async () => {
    const { harness, scope } = await setupCoordinatorHarness();
    const owner = sessionOwner(scope);
    scope.parentStreaming = true;
    for (const id of ["group-a", "group-b"]) {
      registerCompletionMember("in-process", id, "group", "review", owner);
      publishCompletion(
        {
          schemaVersion: 1,
          completionId: `job:${id}`,
          source: "in-process",
          sourceId: id,
          label: `Job ${id}`,
          status: id === "group-a" ? "done" : "error",
          policy: "group",
          groupId: "review",
          references: [{ label: "result", value: `retrieve ${id}` }],
          completedAt: id === "group-a" ? 1 : 2,
        },
        owner,
      );
    }

    expect(harness.contexts).toHaveLength(0);
    scope.parentStreaming = false;
    settleCompletionParentTurn(owner);

    await vi.waitFor(() => expect(harness.contexts).toHaveLength(1));
    const manifests = harness.sessionManager
      .getEntries()
      .filter(
        (entry: any) =>
          entry.type === "custom_message" &&
          entry.customType === "subagent-manifest",
      );
    expect(manifests).toHaveLength(1);
    expect((manifests[0] as any).details.completionIds).toEqual([
      "job:group-a",
      "job:group-b",
    ]);
    harness.completeNext();
    await harness.session.waitForIdle();
  });

  it("does not advertise mutable output for a v2 completion without a snapshot", async () => {
    const { harness, scope } = await setupCoordinatorHarness();
    const owner = sessionOwner(scope);
    publishCompletion(
      {
        schemaVersion: 1,
        completionId: "interactive:child0001:turn-without-output",
        source: "interactive",
        sourceId: "child0001",
        turnId: "turn-without-output",
        label: "Agent child",
        status: "cancelled",
        policy: "each",
        references: [{ label: "activity", value: "/tmp/child/events.ndjson" }],
        completedAt: 1,
      },
      owner,
    );

    const notice = harness.sessionManager
      .getEntries()
      .find(
        (entry: any) =>
          entry.type === "custom" &&
          entry.customType === "subagentura-completion",
      ) as any;
    expect(notice.data.references).toEqual([
      { label: "activity", value: "/tmp/child/events.ndjson" },
    ]);
    expect(notice.data.references).not.toContain(
      expect.objectContaining({ label: "output" }),
    );
  });
});

describe("child protocol lifecycle integration", () => {
  it.each([
    ["subagent_with_context", false, "explicit"],
    ["subagent_with_context", true, "inherit"],
    ["subagent_with_context", false, "omitted"],
    ["subagent_with_context", true, "omitted"],
    ["subagent_isolated", false, "inherit"],
    ["subagent_isolated", true, "explicit"],
    ["subagent_isolated", false, "omitted"],
    ["subagent_isolated", true, "omitted"],
    ["subagent_with_context", true, "sdk-default"],
    ["subagent_isolated", false, "sdk-default"],
  ] as const)(
    "%s selects the model and thinking level (async=%s, choice=%s)",
    async (toolName, runAsync, choiceMode) => {
      const { harness } = await setupCoordinatorHarness();
      const api = {
        registerTool: vi.fn(),
        sendMessage: vi.fn(),
        sendUserMessage: vi.fn(),
      };
      const scope = createTestSessionScope({ pi: api as never });
      scope.sessionManager = harness.sessionManager;
      scope.ui = harness.session.extensionRunner.getUIContext();
      scope.isParentIdle = () => !harness.session.isStreaming;
      registerInProcessSubagentTools(api as never, scope);
      const definitions = api.registerTool.mock.calls.map(([tool]) => tool);
      const spawn = definitions.find((tool) => tool.name === toolName);
      const getResult = definitions.find(
        (tool) => tool.name === "get_subagent_result",
      );
      if (!spawn || !getResult)
        throw new Error("in-process tools not registered");

      const parentTurn = harness.session.prompt("Parent context for child.");
      await vi.waitFor(() => expect(harness.contexts).toHaveLength(1));
      harness.completeNext("parent ready");
      await parentTurn;

      await withIsolatedPiRuntime(async ({ agentDir, cwd }) => {
        const context = {
          cwd,
          model: harness.session.model,
          modelRegistry: new ModelRegistry(harness.session.modelRuntime),
          sessionManager: harness.sessionManager,
          ui: harness.session.extensionRunner.getUIContext(),
        };
        const priorChildRequests = harness.contexts.length;
        for (const choice of [
          { model: "" },
          { inheritModel: false },
          { model: "subagentura-faux/faux-model", inheritModel: true },
          { model: "subagentura-faux/unknown" },
        ]) {
          const rejected = await spawn.execute(
            "invalid-choice",
            { task: "Never launch this child.", async: runAsync, ...choice },
            undefined,
            undefined,
            context as never,
          );
          expect(rejected.details).toMatchObject({ status: "error" });
          expect(rejected.content[0]?.text).toMatch(/model/i);
          expect(harness.contexts).toHaveLength(priorChildRequests);
        }
        const noCallerModel = await spawn.execute(
          "no-caller-model",
          {
            task: "Never launch this child.",
            async: runAsync,
            inheritModel: true,
          },
          undefined,
          undefined,
          { ...context, model: undefined } as never,
        );
        expect(noCallerModel.details).toMatchObject({ status: "error" });
        expect(noCallerModel.content[0]?.text).toContain(
          "calling session has no model",
        );
        expect(harness.contexts).toHaveLength(priorChildRequests);

        const parentModel = "subagentura-faux/faux-model";
        const overrideModel = "subagentura-faux/namespace/child-model";
        const sdkDefault = choiceMode === "sdk-default";
        const expectedModel =
          choiceMode === "explicit" || sdkDefault ? overrideModel : parentModel;
        const requestedModel =
          choiceMode === "omitted" || sdkDefault ? undefined : expectedModel;
        if (sdkDefault) {
          writeFileSync(
            join(agentDir, "settings.json"),
            JSON.stringify({
              defaultProvider: "subagentura-faux",
              defaultModel: "namespace/child-model",
            }),
          );
          vi.spyOn(ModelRuntime, "create").mockResolvedValueOnce(
            harness.session.modelRuntime,
          );
        }
        expect(harness.requestedModels[0]).toBe(parentModel);
        const launchedPromise = spawn.execute(
          `thinking-${toolName}-${runAsync}`,
          {
            task: "Return the child provider response.",
            async: runAsync,
            thinkingLevel: "high",
            ...(choiceMode === "explicit"
              ? { model: overrideModel }
              : choiceMode === "inherit"
                ? { inheritModel: true }
                : {}),
          },
          undefined,
          undefined,
          {
            ...context,
            model: sdkDefault ? undefined : context.model,
          } as never,
        );

        const childExecution = async () => {
          await vi.waitFor(() =>
            expect(harness.contexts).toHaveLength(priorChildRequests + 1),
          );
          harness.completeNext("child completed at high thinking level");
        };

        if (runAsync) {
          const launched = await launchedPromise;
          const jobId = (launched.details as { jobId?: string }).jobId;
          expect(jobId).toEqual(expect.any(String));
          const pendingResult = getResult.execute(
            "thinking-result",
            { jobId, wait: true },
            undefined,
            undefined,
            context as never,
          );
          await childExecution();
          const result = await pendingResult;
          expect(result.details).toMatchObject({
            status: "done",
            thinkingLevel: "high",
            model: expectedModel,
          });
          expect(result.details?.requestedModel).toBe(requestedModel);
          expect(result.content[0]?.text).toContain(
            "child completed at high thinking level",
          );
        } else {
          await childExecution();
          const launched = await launchedPromise;
          expect(launched.details).toMatchObject({
            status: "done",
            thinkingLevel: "high",
            model: expectedModel,
          });
          expect(launched.details?.requestedModel).toBe(requestedModel);
          expect(launched.content[0]?.text).toContain(
            "child completed at high thinking level",
          );
        }
        expect(JSON.stringify(harness.contexts.at(-1)?.messages)).toContain(
          "Return the child provider response.",
        );
        expect(harness.thinkingLevels.at(-1)).toBe("high");
        expect(harness.requestedModels).toEqual([parentModel, expectedModel]);
      });
    },
  );

  it("preserves the selected workflow model through actual provider retries", async () => {
    const { harness } = await setupCoordinatorHarness();
    const api = {
      registerTool: vi.fn(),
      sendMessage: vi.fn(),
      sendUserMessage: vi.fn(),
    };
    const scope = createTestSessionScope({ pi: api as never });
    scope.sessionManager = harness.sessionManager;
    scope.ui = harness.session.extensionRunner.getUIContext();
    scope.isParentIdle = () => !harness.session.isStreaming;
    registerWorkflowTool(api as never, scope);
    const run = api.registerTool.mock.calls
      .map(([tool]) => tool)
      .find((tool) => tool.name === "workflow");
    const parentModel = "subagentura-faux/faux-model";
    const childModel = "subagentura-faux/namespace/child-model";
    await withIsolatedPiRuntime(async ({ cwd }) => {
      const result = run.execute(
        "workflow-model-retries",
        {
          async: false,
          script: `
            export const meta = { name: "model-retries", description: "Verify exact model through retries" };
            await agent("Return a valid structured result.", {
              model: ${JSON.stringify(childModel)},
              isolation: "in-process",
              schema: { type: "object" },
            });
            await agent("Use the caller model with an explicit pin.", {
              inheritModel: true,
              isolation: "in-process",
            });
            return await agent("Use the legacy default.", {
              label: "legacy in-process agent",
              isolation: "in-process",
            });`,
        },
        undefined,
        undefined,
        {
          cwd,
          model: harness.session.model,
          modelRegistry: new ModelRegistry(harness.session.modelRuntime),
          sessionManager: harness.sessionManager,
          ui: harness.session.extensionRunner.getUIContext(),
        },
      );
      const earlyResult = result.then((settled: { content: unknown }) => {
        if (harness.requestedModels.length < SCHEMA_RETRIES + 2)
          throw new Error(
            `Workflow stopped early: ${JSON.stringify(settled.content)}`,
          );
      });
      for (let i = 0; i < SCHEMA_RETRIES; i++) {
        await Promise.race([
          earlyResult,
          vi.waitFor(() => expect(harness.requestedModels).toHaveLength(i + 1)),
        ]);
        harness.completeNext("No structured output tool call.");
      }
      for (const [index, response] of [
        "Inherited workflow result.",
        "Omitted-model workflow result.",
      ].entries()) {
        await Promise.race([
          earlyResult,
          vi.waitFor(() =>
            expect(harness.requestedModels).toHaveLength(
              SCHEMA_RETRIES + index + 1,
            ),
          ),
        ]);
        harness.completeNext(response);
      }
      expect(harness.requestedModels).toEqual([
        ...Array<string>(SCHEMA_RETRIES).fill(childModel),
        parentModel,
        parentModel,
      ]);
      expect((await result).content[0].text).toContain(
        "Omitted-model workflow result.",
      );
    });
  });

  it("copies a registered provider into a child ModelRuntime", async () => {
    const { harness, scope } = await setupCoordinatorHarness();
    await withIsolatedPiRuntime(async ({ cwd }) => {
      const prepared = await startSubagentJob({
        task: "child provider request",
        persona: undefined,
        selectedModel: harness.session.model!,
        cwd,
        contextText: "inherited-parent-context",
        signal: undefined,
        onUpdate: undefined,
        parentModelRegistry: new ModelRegistry(harness.session.modelRuntime),
        owner: sessionOwner(scope),
      });

      expect(prepared.start()).toBe(true);
      await vi.waitFor(() => expect(harness.contexts).toHaveLength(1));
      const childContext = JSON.stringify(harness.contexts[0]?.messages);
      expect(childContext).toContain("inherited-parent-context");
      expect(childContext).toContain("child provider request");
      harness.completeNext("child provider response");
      await expect(prepared.jobPromise).resolves.toMatchObject({
        output: "child provider response",
        isError: false,
      });
    });
  });

  it("preserves empty child output separately from literal '(no output)'", async () => {
    const { harness, scope } = await setupCoordinatorHarness();
    await withIsolatedPiRuntime(async ({ cwd }) => {
      const start = (task: string) =>
        startSubagentJob({
          task,
          persona: undefined,
          selectedModel: harness.session.model!,
          cwd,
          contextText: null,
          signal: undefined,
          onUpdate: undefined,
          parentModelRegistry: new ModelRegistry(harness.session.modelRuntime),
          owner: sessionOwner(scope),
        });

      const empty = await start("produce no text");
      expect(empty.start()).toBe(true);
      await vi.waitFor(() => expect(harness.contexts).toHaveLength(1));
      harness.completeNext("");
      await expect(empty.jobPromise).resolves.toMatchObject({ output: "" });

      const literal = await start("produce the literal sentinel text");
      expect(literal.start()).toBe(true);
      await vi.waitFor(() => expect(harness.contexts).toHaveLength(2));
      harness.completeNext("(no output)");
      await expect(literal.jobPromise).resolves.toMatchObject({
        output: "(no output)",
      });
    });
  });

  it("uses persisted user entry ids for first and second turns", async () => {
    const art = childArtifact();
    const harness = await createPiSessionHarness(repoRoot, {
      childArtifactDir: art.dir,
    });
    harnesses.push(harness);

    const first = harness.session.prompt("first turn");
    await vi.waitFor(() => expect(harness.contexts).toHaveLength(1));
    harness.completeNext("first done");
    await first;
    await harness.session.waitForIdle();
    const second = harness.session.prompt("second turn");
    await vi.waitFor(() => expect(harness.contexts).toHaveLength(2));
    harness.completeNext("second done");
    await second;
    await harness.session.waitForIdle();

    const userIds = harness.sessionManager
      .getEntries()
      .filter(
        (entry: any) =>
          entry.type === "message" && entry.message?.role === "user",
      )
      .map((entry: any) => entry.id);
    const events = readEventRecords(art).map(({ event }) => event);
    expect(
      events
        .filter((event) => event.type === "turn_started")
        .map((event: any) => event.turnId),
    ).toEqual(userIds);
    expect(
      events
        .filter((event) => event.type === "completion")
        .map((event: any) => event.turnId),
    ).toEqual(userIds);
  });

  it("gives a mid-run steering message its own completion snapshot", async () => {
    const art = childArtifact();
    const harness = await createPiSessionHarness(repoRoot, {
      childArtifactDir: art.dir,
    });
    harnesses.push(harness);
    const cli = join(art.dir, "cli.mjs");

    const run = harness.session.prompt("initial turn");
    await vi.waitFor(() => expect(harness.contexts).toHaveLength(1));
    writeCliScript(cli);
    await harness.session.prompt("mid-run follow-up", {
      streamingBehavior: "steer",
    });
    writeOutput(art, "initial output");
    expect(
      spawnSync(process.execPath, [cli, "done", "0"], {
        env: { ...process.env, ARTIFACT_DIR: art.dir },
      }).status,
    ).toBe(0);

    harness.completeNext("initial assistant response");
    await vi.waitFor(() => expect(harness.contexts).toHaveLength(2));
    writeOutput(art, "follow-up output");
    expect(
      spawnSync(process.execPath, [cli, "done", "0"], {
        env: { ...process.env, ARTIFACT_DIR: art.dir },
      }).status,
    ).toBe(0);
    harness.completeNext("follow-up assistant response");
    await run;
    await harness.session.waitForIdle();

    const userIds = harness.sessionManager
      .getEntries()
      .filter(
        (entry: any) =>
          entry.type === "message" && entry.message?.role === "user",
      )
      .map((entry: any) => entry.id);
    const events = readEventRecords(art).map(({ event }) => event);
    expect(
      events
        .filter((event) => event.type === "turn_started")
        .map((event: any) => event.turnId),
    ).toEqual(userIds);
    expect(
      events
        .filter((event) => event.type === "completion")
        .map((event: any) => event.turnId),
    ).toEqual(userIds);
    expect(
      listOutputHistory(art).map((entry) =>
        entry.output ? readFileSync(entry.output.path, "utf8") : null,
      ),
    ).toEqual(["initial output", "follow-up output"]);
  });

  it("retry success ignores the intermediate error completion", async () => {
    const art = childArtifact();
    const harness = await createPiSessionHarness(repoRoot, {
      childArtifactDir: art.dir,
      retrySettings: {
        enabled: true,
        maxRetries: 1,
        baseDelayMs: 0,
        maxAgentDelayMs: 0,
      },
    });
    harnesses.push(harness);

    const prompt = harness.session.prompt("retry then succeed");
    await vi.waitFor(() => expect(harness.contexts).toHaveLength(1));
    harness.failNext();
    await vi.waitFor(() => expect(harness.contexts).toHaveLength(2));
    harness.completeNext("recovered");
    await prompt;
    await harness.session.waitForIdle();

    const completions = readEventRecords(art)
      .map(({ event }) => event)
      .filter((event) => event.type === "completion") as any[];
    expect(completions).toEqual([
      expect.objectContaining({
        outcome: "done",
        source: "agent_settled",
      }),
    ]);
  });

  it("retry exhaustion records only the final error", async () => {
    const art = childArtifact();
    const harness = await createPiSessionHarness(repoRoot, {
      childArtifactDir: art.dir,
      retrySettings: {
        enabled: true,
        maxRetries: 1,
        baseDelayMs: 0,
        maxAgentDelayMs: 0,
      },
    });
    harnesses.push(harness);

    const prompt = harness.session.prompt("retry then fail");
    await vi.waitFor(() => expect(harness.contexts).toHaveLength(1));
    harness.failNext("rate limit, please retry your request: first");
    await vi.waitFor(() => expect(harness.contexts).toHaveLength(2));
    harness.failNext("rate limit, please retry your request: final");
    await prompt;
    await harness.session.waitForIdle();

    const completions = readEventRecords(art)
      .map(({ event }) => event)
      .filter((event) => event.type === "completion") as any[];
    expect(completions).toEqual([
      expect.objectContaining({
        outcome: "error",
        source: "agent_settled",
        errorMessage: expect.stringContaining("final"),
      }),
    ]);
  });

  it("deduplicates explicit CLI completion against agent_settled", async () => {
    const art = childArtifact();
    const harness = await createPiSessionHarness(repoRoot, {
      childArtifactDir: art.dir,
    });
    harnesses.push(harness);
    const prompt = harness.session.prompt("explicit completion");
    await vi.waitFor(() => expect(harness.contexts).toHaveLength(1));
    await vi.waitFor(() =>
      expect(
        JSON.parse(readFileSync(join(art.dir, "active-turn.json"), "utf8"))
          .started,
      ).toBe(true),
    );
    writeOutput(art, "explicit result");
    const cli = join(art.dir, "cli.mjs");
    writeCliScript(cli);
    expect(
      spawnSync("node", [cli, "done", "0"], {
        env: { ...process.env, ARTIFACT_DIR: art.dir },
      }).status,
    ).toBe(0);
    harness.completeNext("settled result");
    await prompt;
    await harness.session.waitForIdle();

    const completions = readEventRecords(art)
      .map(({ event }) => event)
      .filter((event) => event.type === "completion") as any[];
    expect(completions).toEqual([
      expect.objectContaining({ outcome: "done", source: "explicit" }),
    ]);
  });

  it("resets output.md at turn start so an empty turn cannot inherit stale output", async () => {
    const art = childArtifact();
    writeOutput(art, "stale output from the previous turn");
    const harness = await createPiSessionHarness(repoRoot, {
      childArtifactDir: art.dir,
    });
    harnesses.push(harness);

    const prompt = harness.session.prompt("produce no artifact output");
    await vi.waitFor(() => expect(harness.contexts).toHaveLength(1));
    expect(readFileSync(art.outputFile, "utf8")).toBe("");
    harness.completeNext("provider answer only");
    await prompt;
    await harness.session.waitForIdle();

    const completion = readEventRecords(art)
      .map(({ event }) => event)
      .find((event) => event.type === "completion") as any;
    expect(completion.output.bytes).toBe(0);
    expect(readFileSync(completion.output.path, "utf8")).toBe("");
  });
});
