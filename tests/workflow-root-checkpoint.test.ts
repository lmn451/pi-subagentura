import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdirSync } from "node:fs";
import {
  mkdtempSync,
  rmSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  inspectCheckpoint,
  openCheckpoint,
  readRootSnapshot,
} from "../src/workflow-checkpoint";
import { registerWorkflowTool } from "../src/workflow-tool";
import {
  clearSessionScopes,
  createSessionScope,
  registerSessionScope,
} from "../src/session-scope";
import { workflowJobRegistry } from "../src/workflow-jobs";

const saved = vi.hoisted(() => vi.fn());
vi.mock("../src/workflow-core", async (original) => ({
  ...(await original<typeof import("../src/workflow-core")>()),
  loadWorkflowScript: saved,
}));
let cwd: string;
const location = {
  sessionId: "session",
  runId: "root",
  model: JSON.stringify(["test", "one"]),
};
const script =
  'export const meta={name:"test",description:"original"};\r\n// π original\r\nreturn args.value;';
const args = { value: "private input" };
const inspect = () => inspectCheckpoint(location, cwd);
const open = () => openCheckpoint(location, cwd, script, args, 42);
const snapshot = () => readRootSnapshot(location, cwd, 1, args);
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "workflow-root-"));
  vi.stubEnv("HOME", cwd);
  saved.mockReset();
});
afterEach(async () => {
  await Promise.allSettled(
    [...workflowJobRegistry.values()].map((j) => j.promise),
  );
  workflowJobRegistry.clear();
  clearSessionScopes();
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true });
});
function host() {
  const commands = new Map<string, any>(),
    tools = new Map<string, any>();
  const pi = {
    registerTool: (t: any) => tools.set(t.name, t),
    registerCommand: (n: string, c: any) => commands.set(n, c),
    registerMessageRenderer: vi.fn(),
    on: vi.fn(),
    sendMessage: vi.fn(),
    getActiveTools: () => ["workflow"],
  } as any;
  const scope = createSessionScope(pi);
  const ctx = {
    cwd,
    model: { provider: "test", id: "one" },
    sessionManager: { getSessionId: () => location.sessionId },
    hasUI: true,
    ui: { confirm: vi.fn(async () => true), notify: vi.fn() },
  };
  Object.assign(scope, {
    lifecycle: "started",
    cwd,
    sessionManager: ctx.sessionManager,
  });
  registerSessionScope(scope);
  registerWorkflowTool(pi, scope);
  return {
    ctx,
    scope,
    pi,
    resume: (input: unknown = args) =>
      commands
        .get("workflow-plan")
        .handler("resume root 1 " + JSON.stringify(input), ctx),
    run: (params: object) =>
      tools.get("workflow").execute("id", params, undefined, undefined, ctx),
  };
}
it("stores the exact root once without publishing source or input in status", () => {
  const job = open();
  expect(snapshot).toThrow(/in use/);
  job.close();
  expect(snapshot()).toMatchObject({ script, budget: 42 });
  const serialized = JSON.stringify(inspect());
  expect(serialized).not.toContain("original");
  expect(serialized).not.toContain(args.value);
  const root = join(cwd, ".pi-subagentura", "workflow-checkpoints");
  const dir = join(root, readdirSync(root)[0]);
  open().close();
  const records = readdirSync(dir).map((file) =>
    readFileSync(join(dir, file), "utf8"),
  );
  expect(
    records.filter((record) => record.includes("π original")),
  ).toHaveLength(1);
  expect(records.join("")).not.toContain(args.value);
  expect(snapshot).toThrow(/stale/);
});
it.each(["edited", "deleted"])(
  "restores a saved root after it was %s",
  async (mode) => {
    const h = host();
    const file = join(cwd, "saved.js");
    writeFileSync(file, script);
    const core = await vi.importActual<typeof import("../src/workflow-core")>(
      "../src/workflow-core",
    );
    saved.mockImplementation((name: string) =>
      core.loadWorkflowScript(name, cwd),
    );
    const first = await h.run({
      name: "saved",
      args,
      budget: 42,
      checkpointId: "root",
    });
    const job = workflowJobRegistry.get(first.details.workflowId)!;
    job.abort.abort({ source: "session_shutdown", reason: "session_shutdown" });
    await job.promise.catch(() => {});
    workflowJobRegistry.clear();
    if (mode === "deleted") unlinkSync(file);
    else writeFileSync(file, script.replace("args.value", '"changed"'));
    expect(inspect()?.status).toBe("interrupted");
    await h.resume();
    expect(h.ctx.ui.confirm).toHaveBeenCalledOnce();
    expect(workflowJobRegistry.size).toBe(1);
    await [...workflowJobRegistry.values()][0].promise;
    expect(inspect()).toMatchObject({
      runEpoch: 2,
      status: "done",
      result: args.value,
    });
    expect(saved).toHaveBeenCalledTimes(1);
  },
);
it("rejects changed inputs, session and model without a claim", () => {
  open().close();
  expect(() => readRootSnapshot(location, cwd, 1, null)).toThrow();
  for (const changed of [{ sessionId: "peer" }, { model: "other" }])
    expect(() =>
      readRootSnapshot({ ...location, ...changed }, cwd, 1, args),
    ).toThrow();
  expect(inspect()?.runEpoch).toBe(1);
});
it.each(["decline", "owner", "epoch", "disabled"])(
  "checks %s before resuming trusted code",
  async (reason) => {
    open().close();
    const h = host();
    h.ctx.ui.confirm.mockImplementation(async () => {
      if (reason === "owner") h.scope.generation++;
      if (reason === "epoch") open().close();
      if (reason === "disabled") h.pi.getActiveTools = () => [];
      return reason !== "decline";
    });
    await h.resume();
    expect(workflowJobRegistry.size).toBe(0);
    expect(inspect()?.runEpoch).toBe(reason === "epoch" ? 2 : 1);
  },
);
it("rejects damage to the saved script before prompting", async () => {
  open().close();
  const base = join(cwd, ".pi-subagentura", "workflow-checkpoints");
  const file = join(base, readdirSync(base)[0], "00000000.json");
  writeFileSync(
    file,
    readFileSync(file, "utf8").replace("π original", "changed"),
  );
  const h = host();
  await h.resume();
  expect(h.ctx.ui.confirm).not.toHaveBeenCalled();
  expect(workflowJobRegistry.size).toBe(0);
});

it("rejects a terminal checkpoint without a second launch", async () => {
  const job = open();
  job.finish("done");
  job.close();
  const h = host();
  await h.resume();
  expect(h.ctx.ui.confirm).not.toHaveBeenCalled();
  expect(workflowJobRegistry.size).toBe(0);
  expect(inspect()?.result).toBe("done");
});
it("keeps the epoch unchanged if the first claim exceeds the host limit", () => {
  vi.stubEnv("PI_SUBAGENTURA_CHECKPOINT_MAX_BYTES", "4096");
  expect(() =>
    openCheckpoint(location, cwd, script + " ".repeat(4096), args, 42),
  ).toThrow(/oversized/);
  expect(inspect()).toBeUndefined();
  const job = open();
  expect(job.runEpoch).toBe(1);
  job.close();
});

function rootWriter() {
  const fixture = fileURLToPath(
    new URL("./helpers/workflow-root-crash.mjs", import.meta.url),
  );
  return (step: string) =>
    spawnSync(process.execPath, [fixture, step], {
      cwd,
      env: { ...process.env, HOME: cwd, USERPROFILE: cwd },
      encoding: "utf8",
      timeout: 15000,
    });
}

it("replays a race winner across writer exit and retries only the unfinished branches", () => {
  const dir = join(cwd, ".pi-subagentura", "workflows");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "original.js");
  writeFileSync(
    file,
    `export const meta={name:"race",description:"test"};
 const order=[];
 const calls=['slow','fast'].map(id=>agent(id,{id,isolation:'in-process'}).then(value=>{order.push(id);return value}));
 const winner=await Promise.race(calls);
 const spent=budget.spent();
 const last=await agent('race:'+winner+':'+spent+':'+order.join(','),{id:'last',isolation:'in-process'});
 await Promise.all(calls);
 return [winner,order,spent,last,budget.spent()];`,
  );
  const call = rootWriter();
  const first = call("start");
  expect(first.status, first.error?.message ?? first.stderr).toBe(77);
  expect(inspect()).toMatchObject({
    status: "interrupted",
    runEpoch: 1,
    usage: { attempts: 3, output: 2, completeness: "lower_bound" },
  });
  unlinkSync(file);
  const next = call("resume");
  expect(next.status, next.error?.message ?? next.stderr).toBe(0);
  const replay = JSON.parse(next.stdout);
  expect(replay.calls.sort()).toEqual(["race:cached:2:fast", "slow"]);
  expect(replay).toMatchObject({
    output: ["cached", ["fast", "slow"], 2, "complete", 6],
    attempts: 5,
    tokens: 6,
  });
  expect(inspect()).toMatchObject({
    status: "done",
    runEpoch: 2,
    usage: { attempts: 5, output: 6, completeness: "lower_bound" },
  });
}, 35000);

it("replays a committed child after a writer exits and both saved files disappear", () => {
  const dir = join(cwd, ".pi-subagentura", "workflows");
  mkdirSync(dir, { recursive: true });
  const header = 'export const meta={name:"saved",description:"test"};\n';
  const rootFile = join(dir, "original.js"),
    childFile = join(dir, "child.js");
  writeFileSync(
    rootFile,
    header +
      'const prior=await workflow("child",args,{id:"nested"});return await agent("finish:"+prior,{id:"last",isolation:"in-process"});',
  );
  writeFileSync(
    childFile,
    header +
      'return await agent(args.value,{id:"first",isolation:"in-process"});',
  );
  const call = rootWriter();
  const first = call("start");
  expect(first.status, first.error?.message ?? first.stderr).toBe(77);
  expect(inspect()).toMatchObject({
    status: "interrupted",
    runEpoch: 1,
    usage: { attempts: 2, output: 2 },
  });
  unlinkSync(rootFile);
  unlinkSync(childFile);
  const next = call("resume");
  expect(next.status, next.error?.message ?? next.stderr).toBe(0);
  expect(JSON.parse(next.stdout)).toEqual({
    calls: ["finish:cached"],
    output: "complete",
    attempts: 3,
    tokens: 4,
  });
  expect(inspect()).toMatchObject({
    status: "done",
    runEpoch: 2,
    result: "complete",
  });
  expect(readdirSync(dir)).toEqual([]);
}, 35000);

it("refuses changed inputs in both the command and the writer admission check", async () => {
  open().close();
  const h = host();
  const changed = { value: "changed" };
  await h.resume(changed);
  expect(h.ctx.ui.confirm).not.toHaveBeenCalled();
  expect(workflowJobRegistry.size).toBe(0);
  for (const [input, budget] of [
    [changed, 42],
    [args, 43],
  ] as const) {
    expect(() =>
      openCheckpoint(
        { ...location, expectedEpoch: 1 },
        cwd,
        script,
        input,
        budget,
      ),
    ).toThrow("replay_diverged");
  }
  expect(inspect()?.runEpoch).toBe(1);
});
