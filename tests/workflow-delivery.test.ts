import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  symlinkSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { openCheckpoint, inspectCheckpoint } from "../src/workflow-checkpoint";
import { recoverWorkflowNotices } from "../src/workflow-delivery";
import {
  createSessionScope,
  registerSessionScope,
  clearSessionScopes,
  sessionOwner,
} from "../src/session-scope";
import {
  clearCompletionCoordinator,
  consumeCompletionSource,
  sealCompletionGroups,
  markCompletionTurnStarting,
  registerCompletionMember,
  prepareCompletionManifest,
  retireSessionScopedCompletions,
  markCompletionHumanInput,
  settleCompletionParentTurn,
} from "../src/completion-coordinator";
import { clearCompletionTurnWake } from "../src/completion-turn";
import { registerWorkflowTool } from "../src/workflow-tool";
import { workflowJobRegistry } from "../src/workflow-jobs";
let cwd: string;
const checkpoint = {
  sessionId: "parent",
  runId: "saved",
  model: "test",
  noticeJobId: "wf_1234567890",
};
const begin = (opts = checkpoint) =>
  openCheckpoint(opts, cwd, "script", undefined, 100);
const read = () => inspectCheckpoint(checkpoint, cwd);
let entries: any[];
const cleanup: Array<() => void> = [];
beforeEach(() => {
  entries = [];
  cwd = mkdtempSync(join(tmpdir(), "workflow-delivery-"));
  vi.stubEnv("HOME", cwd);
});
afterEach(() => {
  for (const stop of cleanup.splice(0)) stop();
  clearSessionScopes();
  workflowJobRegistry.clear();
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true });
});
function parent(sessionId = "parent", dir = cwd) {
  const tools = new Map<string, any>();
  const pi = {
    appendEntry: vi.fn((customType: string, data: unknown) =>
      entries.push({ type: "custom", customType, data }),
    ),
    sendMessage: vi.fn((message: any) =>
      entries.push({ type: "custom_message", ...message }),
    ),
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: vi.fn(),
    registerMessageRenderer: vi.fn(),
  } as any;
  const scope = createSessionScope(pi);
  const sessionManager = {
    getSessionId: () => sessionId,
    getSessionDir: () => dir,
    getEntries: () => entries,
  };
  Object.assign(scope, { lifecycle: "started", cwd: dir, sessionManager });
  registerSessionScope(scope);
  const owner = sessionOwner(scope);
  cleanup.push(() => {
    clearCompletionCoordinator(owner);
    clearCompletionTurnWake(pi);
  });
  const recover = () => recoverWorkflowNotices(owner);
  const manifests = () =>
    pi.sendMessage.mock.calls
      .map(([msg]: any[]) => msg)
      .filter((msg: any) => msg.customType === "subagent-manifest");
  return { pi, owner, scope, recover, manifests, tools, sessionManager };
}
it("recovers after a terminal commit without a release, job or transcript entry", async () => {
  begin().finish("private result");
  const host = parent();
  await host.recover();
  expect(host.manifests()).toHaveLength(1);
  const msg = host.manifests()[0];
  expect(msg.details.completionIds).toEqual([
    "workflow:" + checkpoint.noticeJobId,
  ]);
  expect(msg.content).toContain("checkpoint:saved");
  expect(msg.content).not.toContain("private result");
  await host.recover();
  expect(host.manifests()).toHaveLength(1);
  const next = parent();
  await next.recover();
  expect(next.manifests()).toHaveLength(0);
  expect(read()?.result).toBe("private result");
});
it("retries after dispatch with no receipt and does not repeat a model call", async () => {
  const job = begin();
  job.finish("ok");
  job.close();
  const first = parent();
  first.pi.sendMessage.mockImplementation(() => {});
  await first.recover();
  expect(first.manifests()).toHaveLength(1);
  expect(entries).toHaveLength(1);
  retireSessionScopedCompletions(first.owner);
  const second = parent();
  await second.recover();
  expect(second.manifests()).toHaveLength(1);
  expect(second.pi.appendEntry).not.toHaveBeenCalled();
  expect(workflowJobRegistry.size).toBe(0);
});
it("keeps the notice pending during human input", async () => {
  const active = begin();
  active.cancel();
  active.close();
  const host = parent();
  markCompletionHumanInput(host.owner);
  await host.recover();
  expect(host.manifests()).toHaveLength(0);
  settleCompletionParentTurn(host.owner, false);
  await new Promise((resolve) => setImmediate(resolve));
  expect(host.manifests()).toHaveLength(1);
  expect(host.manifests()[0].content).toContain("cancelled");
});
it("does not leak across owners, roots, children or retired generations", async () => {
  begin().finish("secret");
  const peer = parent("peer"),
    other = parent("parent", tmpdir()),
    child = parent(),
    stale = parent();
  child.scope.lineageMode = "child";
  const pending = stale.recover();
  stale.scope.generation++;
  await Promise.all([
    peer.recover(),
    other.recover(),
    child.recover(),
    pending,
  ]);
  expect(entries).toEqual([]);
  const live = parent();
  await live.recover();
  expect(live.manifests()).toHaveLength(1);
});
it("does not treat interrupted or inline runs as background completions", async () => {
  begin().close();
  const inline = openCheckpoint(
    { ...checkpoint, runId: "inline", noticeJobId: undefined },
    cwd,
    "script",
    undefined,
    100,
  );
  inline.finish("ok");
  inline.close();
  const host = parent();
  await host.recover();
  expect(entries).toEqual([]);
});
it("ignores a forged pointer and checks terminal evidence, not the pointer name", async () => {
  const active = begin();
  active.finish("ok");
  active.close();
  const base = join(cwd, ".pi-subagentura", "workflow-notices");
  const dir = join(base, readdirSync(base)[0]);
  writeFileSync(join(dir, "wf_5555555555.saved"), "");
  symlinkSync(
    join(dir, "wf_5555555555.saved"),
    join(dir, "wf_4444444444.saved"),
  );
  const host = parent();
  await host.recover();
  expect(host.manifests().flatMap((m: any) => m.details.completionIds)).toEqual(
    ["workflow:" + checkpoint.noticeJobId],
  );
});
it("reuses the live notification identity after the original coordinator loses publication", async () => {
  const host = parent();
  registerWorkflowTool(host.pi, host.scope);
  host.pi.appendEntry.mockImplementation(() => {
    throw new Error("disk unavailable");
  });
  const response = await host.tools.get("workflow").execute(
    "id",
    {
      script:
        'export const meta={name:"test",description:"test"};return "secret";',
      checkpointId: "saved",
    },
    undefined,
    undefined,
    {
      sessionManager: host.sessionManager,
      cwd,
      model: { provider: "test", id: "one" },
      ui: { notify: vi.fn() },
    },
  );
  const job = workflowJobRegistry.get(response.details.workflowId)!;
  await job.promise;
  clearCompletionCoordinator(host.owner);
  workflowJobRegistry.clear();
  const next = parent();
  await next.recover();
  expect(next.manifests()[0].details.completionIds).toEqual([
    "workflow:" + job.id,
  ]);
  expect(read()?.result).toBe("secret");
});

it("checks for receipts added while asynchronous discovery is pending", async () => {
  const job = begin();
  job.finish("ready");
  job.close();
  const host = parent();
  const discovery = host.recover();
  entries.push({
    type: "custom_message",
    customType: "subagent-manifest",
    details: { completionIds: ["workflow:" + checkpoint.noticeJobId] },
  });
  await discovery;
  expect(host.pi.appendEntry).not.toHaveBeenCalled();
  expect(host.manifests()).toEqual([]);
  expect(read()?.status).toBe("done");
});
it("rejects a symlinked notice directory and keeps the run resumable", async () => {
  const active = begin();
  symlinkSync(
    cwd,
    join(cwd, ".pi-subagentura", "workflow-notices"),
    "junction",
  );
  expect(() => active.finish("not committed")).toThrow(/Unsafe/);
  active.close();
  expect(read()?.status).toBe("interrupted");
  await expect(parent().recover()).rejects.toThrow("Unsafe");
  expect(entries).toEqual([]);
});
it("does not report completion after an oversized terminal write fails", async () => {
  const active = begin();
  vi.stubEnv("PI_SUBAGENTURA_CHECKPOINT_MAX_BYTES", "4096");
  expect(() => active.finish("x".repeat(5000))).toThrow("oversized");
  active.close();
  const host = parent();
  await host.recover();
  expect(entries).toEqual([]);
  expect(read()?.status).toBe("interrupted");
  const retry = begin({ ...checkpoint, noticeJobId: "wf_0987654321" });
  retry.finish("ok");
  retry.close();
  await host.recover();
  expect(host.manifests().flatMap((m: any) => m.details.completionIds)).toEqual(
    ["workflow:wf_0987654321"],
  );
});

function member(n: number, group = "batch") {
  const location = {
    ...checkpoint,
    noticeJobId: "wf_" + String(n).padStart(10, "0"),
    runId: "member-" + n,
    noticeGroupId: group,
  };
  return openCheckpoint(location, cwd, "script", undefined, 100);
}
it("rebuilds a sealed group before publishing either recovered notice", async () => {
  const a = member(1),
    b = member(2);
  a.finish("secret A");
  a.close();
  b.cancel();
  b.close();
  const host = parent();
  sealCompletionGroups(host.owner);
  await host.recover();
  const messages = host.manifests();
  expect(messages).toHaveLength(1);
  expect(messages[0].details.groups).toEqual(["batch"]);
  expect(messages[0].details.completionIds.sort()).toEqual([
    "workflow:wf_0000000001",
    "workflow:wf_0000000002",
  ]);
  expect(messages[0].content).toContain("checkpoint:member-1");
  expect(messages[0].content).toContain("cancelled");
  expect(messages[0].content).not.toContain("secret");
  expect(() =>
    registerCompletionMember("workflow", "new", "group", "batch", host.owner),
  ).toThrow("sealed");
  const next = parent();
  await next.recover();
  expect(next.manifests()).toHaveLength(0);
});
it("preserves a live group barrier and releases both results after the other member finishes", async () => {
  const a = member(1),
    b = member(2);
  a.finish("first");
  a.close();
  const host = parent();
  sealCompletionGroups(host.owner);
  await host.recover();
  expect(host.manifests()).toEqual([]);
  expect(prepareCompletionManifest(host.owner)).toBeUndefined();
  b.finish("second");
  b.close();
  await host.recover();
  expect(host.manifests()[0].details.completionIds).toHaveLength(2);
});
it("does not resend a group member with a receipt", async () => {
  for (const n of [1, 2]) {
    const job = member(n);
    job.finish("ok");
    job.close();
  }
  entries.push({
    type: "custom_message",
    customType: "subagent-manifest",
    details: { completionIds: ["workflow:wf_0000000001"] },
  });
  const host = parent();
  sealCompletionGroups(host.owner);
  await host.recover();
  expect(host.manifests()[0].details).toMatchObject({
    groups: ["batch"],
    completionIds: ["workflow:wf_0000000002"],
  });
});
it("keeps the persisted group on a real background launch and recovers the missing sibling", async () => {
  const host = parent();
  registerWorkflowTool(host.pi, host.scope);
  markCompletionTurnStarting(host.owner);
  const launch = async (id: string) =>
    host.tools.get("workflow").execute(
      "id",
      {
        script: 'export const meta={name:"test",description:"test"};return 3;',
        checkpointId: id,
        completionPolicy: "group",
        completionGroupId: "g",
      },
      undefined,
      undefined,
      {
        sessionManager: host.sessionManager,
        cwd,
        model: { provider: "test", id: "one" },
        ui: { notify: vi.fn() },
      },
    );
  const jobs = await Promise.all([launch("a"), launch("b")]);
  await Promise.all(
    jobs.map((j) => workflowJobRegistry.get(j.details.workflowId)!.promise),
  );
  expect(entries).toHaveLength(2);
  entries.pop();
  clearCompletionCoordinator(host.owner);
  workflowJobRegistry.clear();
  const next = parent();
  sealCompletionGroups(next.owner);
  const scan = next.recover();
  expect(prepareCompletionManifest(next.owner)).toBeUndefined();
  await scan;
  expect(next.manifests()).toHaveLength(1);
  expect(next.manifests()[0].details.groups).toEqual(["g"]);
  expect(next.manifests()[0].details.completionIds).toHaveLength(2);
});

it("reports an interrupted group attempt as an error without launching it again", async () => {
  const a = member(1),
    b = member(2);
  a.finish("ok");
  a.close();
  b.close();
  const host = parent();
  sealCompletionGroups(host.owner);
  await host.recover();
  const messages = host.manifests();
  expect(messages).toHaveLength(1);
  expect(messages[0].details.completionIds).toHaveLength(2);
  expect(messages[0].content).toContain("Interrupted workflow");
  expect(messages[0].content).toContain('"status":"error"');
  expect(
    inspectCheckpoint({ ...checkpoint, runId: "member-2" }, cwd)?.status,
  ).toBe("interrupted");
  expect(workflowJobRegistry.size).toBe(0);
});
it("ignores superseded group claims and does not mix later epochs into the old group", async () => {
  const previous = member(1);
  previous.close();
  const newer = openCheckpoint(
    {
      ...checkpoint,
      runId: "member-1",
      noticeJobId: "wf_9876543210",
      expectedEpoch: 1,
      noticeGroupId: "replacement",
    },
    cwd,
    "script",
    undefined,
    100,
  );
  newer.finish("ok");
  newer.close();
  const host = parent();
  sealCompletionGroups(host.owner);
  await host.recover();
  expect(host.manifests()[0].details).toMatchObject({
    groups: ["replacement"],
    completionIds: ["workflow:wf_9876543210"],
  });
});
it("does not hold a different group while a sibling is still active", async () => {
  const open = member(1);
  try {
    const b = member(2);
    b.finish("wait");
    b.close();
    const c = member(3, "separate");
    c.finish("ready");
    c.close();
    const host = parent();
    sealCompletionGroups(host.owner);
    await host.recover();
    expect(host.manifests()[0].details).toMatchObject({
      groups: ["separate"],
      completionIds: ["workflow:wf_0000000003"],
    });
  } finally {
    open.close();
  }
});

it("does not replay a manually collected member or hold its siblings", async () => {
  const host = parent();
  sealCompletionGroups(host.owner);
  for (const n of [1, 2]) {
    const job = member(n);
    job.finish("ok");
    job.close();
  }
  consumeCompletionSource(
    host.pi,
    { source: "workflow", sourceId: "wf_0000000001" },
    host.owner,
  );
  await host.recover();
  expect(host.manifests()[0].details.completionIds).toEqual([
    "workflow:wf_0000000002",
  ]);
  expect(
    entries.find(
      (entry) => entry.data?.completionId === "workflow:wf_0000000002",
    )?.data.groupComplete,
  ).toBe(true);
});
it("holds the barrier during reentrant flush and handles a late sibling receipt", async () => {
  const host = parent();
  sealCompletionGroups(host.owner);
  for (const n of [1, 2]) {
    const job = member(n);
    job.finish("ok");
    job.close();
  }
  let early: unknown = "not called";
  host.pi.appendEntry.mockImplementationOnce(
    (customType: string, data: any) => {
      entries.push({ type: "custom", customType, data });
      const other =
        data.sourceId === "wf_0000000001" ? "wf_0000000002" : "wf_0000000001";
      entries.push({
        type: "custom_message",
        customType: "subagent-manifest",
        details: { completionIds: ["workflow:" + other] },
      });
      early = prepareCompletionManifest(host.owner);
    },
  );
  await host.recover();
  expect(early).toBeUndefined();
  expect(host.manifests()).toHaveLength(1);
  expect(host.manifests()[0].details.completionIds).toEqual([
    entries[0].data.completionId,
  ]);
});

it("does not publish a partial group after a journal read failure and can retry", async () => {
  const first = member(1);
  first.finish("first");
  first.close();
  const base = join(cwd, ".pi-subagentura", "workflow-checkpoints");
  const [initial] = readdirSync(base);
  const second = member(2);
  second.finish("second");
  second.close();
  const path = join(
    base,
    readdirSync(base).find((name) => name !== initial)!,
    "00000001.json",
  );
  const saved = readFileSync(path);
  entries.push({
    type: "custom",
    customType: "subagentura-completion",
    data: {
      schemaVersion: 1,
      source: "workflow",
      sourceId: "wf_0000000001",
      completionId: "workflow:wf_0000000001",
      label: "first",
      policy: "group",
      groupId: "batch",
      ownerSessionId: "parent",
      status: "done",
      references: [{ label: "checkpoint", value: "checkpoint:member-1" }],
    },
  });
  writeFileSync(path, "invalid");
  const host = parent();
  sealCompletionGroups(host.owner);
  await expect(host.recover()).rejects.toThrow("incomplete");
  expect(host.manifests()).toHaveLength(0);
  expect(prepareCompletionManifest(host.owner)).toBeUndefined();
  // A clean scan of another group cannot establish the missing membership.
  const directory = join(cwd, ".pi-subagentura", "workflow-notices");
  const previous = join(cwd, "offline-index");
  renameSync(directory, previous);
  const other = member(3, "independent");
  other.finish("ok");
  other.close();
  await host.recover();
  expect(host.manifests()[0].details.groups).toEqual(["independent"]);
  renameSync(directory, join(cwd, "new-index"));
  renameSync(previous, directory);
  writeFileSync(path, saved);
  settleCompletionParentTurn(host.owner, false);
  await host.recover();
  expect(host.manifests()).toHaveLength(2);
  expect(host.manifests()[1].details.completionIds).toHaveLength(2);
});

it("recovers one group after a separate writer exits without publishing or releasing claims", async () => {
  const fixture = fileURLToPath(
    new URL("./helpers/workflow-delivery-crash.mjs", import.meta.url),
  );
  const child = spawnSync(process.execPath, [fixture], {
    cwd,
    env: { ...process.env, HOME: cwd, USERPROFILE: cwd },
    encoding: "utf8",
    timeout: 15000,
  });
  expect(child.status, child.error?.message ?? child.stderr).toBe(77);
  const host = parent();
  sealCompletionGroups(host.owner);
  await host.recover();
  expect(host.manifests()).toHaveLength(1);
  const message = host.manifests()[0];
  expect(message.details.groups).toEqual(["batch"]);
  expect(message.details.completionIds.sort()).toEqual([
    "workflow:wf_0000000001",
    "workflow:wf_0000000002",
    "workflow:wf_0000000003",
  ]);
  expect(message.content).not.toContain("saved before exit");
  const result = (n: number) =>
    inspectCheckpoint({ sessionId: "parent", runId: "member-" + n }, cwd);
  expect(result(1)).toMatchObject({
    status: "done",
    result: "saved before exit",
  });
  expect(result(2)?.status).toBe("cancelled");
  expect(result(3)?.status).toBe("interrupted");
  const next = parent();
  await next.recover();
  expect(next.manifests()).toEqual([]);
  expect(workflowJobRegistry.size).toBe(0);
}, 25000);
