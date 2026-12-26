import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  linkSync,
  closeSync,
  fsyncSync,
  unlinkSync,
  fstatSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import {
  approvalJournal,
  inspectCheckpoint,
  openCheckpoint,
} from "../src/workflow-checkpoint";
import { runWorkflow } from "../src/workflow-worker";

// Inject failures at file boundaries. All other operations use the real temp filesystem.
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    writeFileSync: vi.fn(fs.writeFileSync),
    linkSync: vi.fn(fs.linkSync),
    closeSync: vi.fn(fs.closeSync),
    fsyncSync: vi.fn(fs.fsyncSync),
    unlinkSync: vi.fn(fs.unlinkSync),
  };
});
const checkpoint = {
  root: "",
  runId: "disk-test",
  sessionId: "owner",
  model: "test",
};
const cwd = process.cwd();
const open = () => openCheckpoint(checkpoint, cwd, "script", undefined, 100);
const read = () => inspectCheckpoint(checkpoint, cwd);
const failure = (code = "ENOSPC") => Object.assign(new Error(code), { code });
const task = { id: "a", isolation: "in-process" as const };
const usage = {
  input: 1,
  output: 3,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 4,
  turns: 1,
  costUsd: 0,
};
function dir() {
  const base = join(checkpoint.root, "workflow-checkpoints");
  return join(base, readdirSync(base)[0]);
}
function prefix() {
  return readdirSync(dir())
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => readFileSync(join(dir(), f), "utf8"));
}
let real: typeof import("node:fs");
beforeEach(async () => {
  real = await vi.importActual("node:fs");
  checkpoint.root = mkdtempSync(join(tmpdir(), "workflow-fault-"));
});
afterEach(() => {
  vi.resetAllMocks();
  rmSync(checkpoint.root, { recursive: true, force: true });
});
async function prepared() {
  const job = open();
  await job.begin("first", task);
  job.dispatch("a").observe(usage);
  job.commit("a", "saved", usage);
  return job;
}
it.each(["write", "sync", "link"])(
  "preserves committed records on failure before publication: %s",
  async (point) => {
    const job = await prepared();
    const before = prefix();
    if (point === "write")
      vi.mocked(writeFileSync).mockImplementationOnce((fd) => {
        real.writeFileSync(fd, "[{");
        throw failure();
      });
    if (point === "sync")
      vi.mocked(fsyncSync).mockImplementationOnce(() => {
        throw failure("EIO");
      });
    if (point === "link")
      vi.mocked(linkSync).mockImplementationOnce(() => {
        throw failure();
      });
    expect(() => job.finish("saved")).toThrow(/ENOSPC|EIO/);
    expect(prefix()).toEqual(before);
    job.close();
    expect(read()).toMatchObject({
      status: "interrupted",
      usage: { attempts: 1, output: 3 },
    });
    const retry = open();
    expect((await retry.begin("first", task))?.result.value).toBe("saved");
    retry.finish("saved");
    retry.close();
    expect(read()?.result).toBe("saved");
  },
);
it("does not let temporary cleanup hide a failed write", () => {
  const job = open();
  vi.mocked(writeFileSync).mockImplementationOnce(() => {
    throw failure();
  });
  vi.mocked(unlinkSync).mockImplementationOnce(() => {
    throw failure("EACCES");
  });
  expect(() => job.finish("no")).toThrow("ENOSPC");
  job.close();
  expect(read()?.status).toBe("interrupted");
});
it("syncs a published record even when scratch cleanup fails", () => {
  const job = open();
  const count = vi.mocked(fsyncSync).mock.calls.length;
  vi.mocked(unlinkSync).mockImplementationOnce(() => {
    throw failure("EACCES");
  });
  job.finish("published");
  expect(vi.mocked(fsyncSync).mock.calls.length - count).toBe(2);
  job.close();
  expect(read()?.result).toBe("published");
});
it("permits same-process recovery after the closed writer cannot release", async () => {
  const job = await prepared();
  const before = prefix();
  vi.mocked(linkSync).mockImplementationOnce(() => {
    throw failure();
  });
  expect(() => job.close()).toThrow("ENOSPC");
  expect(prefix()).toEqual(before);
  expect(read()?.status).toBe("interrupted");
  const retry = open();
  expect(open).toThrow("already in use");
  expect((await retry.begin("first", task))?.result.value).toBe("saved");
  retry.close();
});
it("does not strand a published claim when directory sync fails", () => {
  let linked = false;
  vi.mocked(linkSync).mockImplementationOnce((a, b) => {
    real.linkSync(a, b);
    linked = true;
  });
  vi.mocked(fsyncSync).mockImplementation((fd) => {
    if (linked && fstatSync(fd).isDirectory()) {
      linked = false;
      throw failure("EIO");
    }
    real.fsyncSync(fd);
  });
  expect(open).toThrow("EIO");
  expect(read()?.status).toBe("interrupted");
  const next = open();
  expect(next.runEpoch).toBe(2);
  expect(open).toThrow("already in use");
  next.close();
});
it("preserves observed usage and does not repeat a result after a failed directory sync", async () => {
  const job = open();
  await job.begin("first", task);
  job.dispatch("a").observe(usage);
  vi.mocked(fsyncSync)
    .mockImplementationOnce(real.fsyncSync)
    .mockImplementationOnce(() => {
      throw failure("EIO");
    });
  expect(() => job.commit("a", "saved", usage)).toThrow("EIO");
  expect(() => job.commit("a", "duplicate", usage)).toThrow();
  job.close();
  const retry = open();
  expect((await retry.begin("first", task))?.result.value).toBe("saved");
  expect(retry.usage()).toMatchObject({ attempts: 1, output: 3 });
  retry.close();
});
it("never starts an agent if the dispatch record cannot be published", async () => {
  const runner = vi.fn();
  vi.mocked(writeFileSync).mockImplementation((fd, data) => {
    if (String(data).includes('"kind":"dispatch"')) throw failure();
    real.writeFileSync(fd, data);
  });
  await expect(
    runWorkflow(
      'export const meta={name:"t",description:"test"};return await agent("work",{id:"a",isolation:"in-process"});',
      { checkpoint, runAgent: runner },
    ),
  ).rejects.toThrow("ENOSPC");
  expect(runner).not.toHaveBeenCalled();
  expect(read()?.status).toBe("interrupted");
});

const crashPoints = [
  ["partial", 71, false],
  ["before-link", 72, false],
  ["after-link", 73, true],
  ["after-sync", 74, true],
] as const;
function crashAt(point: string, code: number, target: string) {
  const file = fileURLToPath(
    new URL("./helpers/workflow-storage-crash.mjs", import.meta.url),
  );
  const child = spawnSync(
    process.execPath,
    [file, checkpoint.root, point, target],
    {
      env: {
        ...process.env,
        HOME: checkpoint.root,
        USERPROFILE: checkpoint.root,
      },
      encoding: "utf8",
      timeout: 15000,
    },
  );
  expect(child.status, child.error?.message ?? child.stderr).toBe(code);
}
for (const target of [
  "run_created",
  "start",
  "dispatch",
  "observe",
  "done",
] as const) {
  it.each(crashPoints)(
    "reopens " + target + " after writer exit at %s",
    async (point, code, published) => {
      crashAt(point, code, target);
      const interrupted =
        target === "observe" || (target === "dispatch" && published);
      const previousOutput = target === "observe" && published ? 3 : 0;
      const before = prefix();
      if (target === "run_created" && !published) {
        expect(before).toEqual([]);
        expect(read()).toBeUndefined();
      } else
        expect(read()).toMatchObject({
          status: target === "done" && published ? "done" : "interrupted",
          usage: {
            attempts: target === "done" ? 2 : interrupted ? 1 : 0,
            output: target === "done" ? 6 : previousOutput,
          },
        });
      const job = open();
      try {
        if (target === "done") {
          expect((await job.begin("first", task))?.result.value).toBe("saved");
          expect(
            (await job.begin("second", { ...task, id: "b" }))?.result.value,
          ).toBe("published");
        } else {
          expect(await job.begin("first", task)).toBeUndefined();
          job.dispatch("a").observe(usage);
          job.commit("a", "saved", {
            ...usage,
            output: 3 + previousOutput,
            totalTokens: 4 + previousOutput,
          });
        }
        job.finish("complete");
      } finally {
        job.close();
      }
      expect(read()).toMatchObject({
        status: "done",
        result: "complete",
        usage: {
          attempts: target === "done" || interrupted ? 2 : 1,
          output: target === "done" ? 6 : 3 + previousOutput,
          completeness: interrupted ? "lower_bound" : "exact",
        },
      });
      const after = prefix();
      expect(after.slice(0, before.length)).toEqual(before);
      expect(
        after.filter((line) => line.startsWith('{"kind":"run_created"')),
      ).toHaveLength(1);
      if (target === "done" && published) expect(after).toEqual(before);
    },
    20000,
  );
}
it.each(crashPoints)(
  "reopens after writer exit at %s",
  async (point, code, published) => {
    crashAt(point, code, "result");
    const before = prefix();
    expect(read()).toMatchObject({
      status: "interrupted",
      usage: {
        attempts: 2,
        output: 6,
        completeness: published ? "exact" : "lower_bound",
      },
    });
    const retry = open();
    expect((await retry.begin("first", task))?.result.value).toBe("saved");
    const second = await retry.begin("second", { ...task, id: "b" });
    if (published) expect(second?.result.value).toBe("published");
    else {
      expect(second).toBeUndefined();
      retry.dispatch("b").observe(usage);
      retry.commit("b", "repeated", {
        ...usage,
        input: 3,
        output: 9,
        totalTokens: 12,
        turns: 3,
      });
    }
    retry.finish("ok");
    retry.close();
    expect(prefix().slice(0, before.length)).toEqual(before);
    expect(read()).toMatchObject({
      status: "done",
      usage: { output: published ? 6 : 9, attempts: published ? 2 : 3 },
    });
  },
  20000,
);
function pendingDecision() {
  const plan = {
    name: "demo",
    phases: [
      {
        mode: "sequence" as const,
        title: "Work",
        tasks: [{ id: "a", prompt: "first", isolation: "in-process" as const }],
      },
    ],
  };
  openCheckpoint(checkpoint, cwd, "workflow-plan:v1", plan, 100, plan).close();
  const approvals = approvalJournal(
    checkpoint,
    cwd,
    { id: 1, generation: 1 },
    () => true,
  );
  const request = approvals.request(1, 1, { action: "budget", budget: 200 });
  return { request, approvals };
}
it("does not consume a human approval when its publication runs out of space", () => {
  const { request, approvals } = pendingDecision();
  const before = prefix();
  vi.mocked(linkSync).mockImplementationOnce(() => {
    throw failure();
  });
  expect(() => approvals.decide(request, true)).toThrow("ENOSPC");
  expect(prefix()).toEqual(before);
  expect(read()).toMatchObject({
    budgetTotal: 100,
    plan: { revision: 1 },
    approvals: [{ status: "pending" }],
  });
  expect(approvals.decide(request, true)).toBe(2);
  expect(read()?.budgetTotal).toBe(200);
  expect(() => approvals.decide(request, true)).toThrow();
});

it.each([true, false])(
  "reports an uncertain sync and reads the linked decision only once (approved=%s)",
  (approved) => {
    const { request, approvals } = pendingDecision();
    const before = prefix();
    vi.mocked(fsyncSync)
      .mockImplementationOnce(real.fsyncSync)
      .mockImplementationOnce((fd) => {
        expect(fstatSync(fd).isDirectory()).toBe(true);
        throw failure("EIO");
      });
    expect(() => approvals.decide(request, approved)).toThrow(
      /EIO.*Read status/,
    );
    const after = prefix();
    expect(after.slice(0, -1)).toEqual(before);
    expect(read()).toMatchObject({
      budgetTotal: approved ? 200 : 100,
      plan: { revision: approved ? 2 : 1 },
      approvals: [{ status: approved ? "approved" : "denied" }],
    });
    expect(() => approvals.decide(request, !approved)).toThrow();
    expect(prefix()).toEqual(after);
  },
);

it("blocks the first dispatch until the creation directory sync succeeds", async () => {
  const script =
    'export const meta={name:"test",description:"sync"};\nreturn await agent("test",{id:"a",isolation:"in-process"});';
  const runAgent = vi.fn(async () => ({
    isError: false as const,
    output: "saved",
    usage: {
      input: 1,
      output: 3,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
      turns: 1,
    },
  }));
  const run = () => runWorkflow(script, { checkpoint, runAgent });
  let armed = false;
  vi.mocked(linkSync).mockImplementationOnce((from, to) => {
    real.linkSync(from, to);
    armed = true;
  });
  vi.mocked(fsyncSync).mockImplementation((fd) => {
    if (armed && fstatSync(fd).isDirectory()) {
      armed = false;
      throw failure("EIO");
    }
    real.fsyncSync(fd);
  });
  await expect(run()).rejects.toThrow("EIO");
  expect(runAgent).not.toHaveBeenCalled();
  const published = prefix();
  expect(published).toHaveLength(1);
  expect(published[0]).toContain('"kind":"run_created"');
  expect((await run()).result).toBe("saved");
  expect(prefix()[0]).toEqual(published[0]);
  expect(runAgent).toHaveBeenCalledOnce();
});

it("leaves a replacement directory untouched when the journal moves during scratch sync", () => {
  const job = open();
  const original = dir();
  const moved = join(checkpoint.root, "moved");
  let scratch = "";
  vi.mocked(fsyncSync).mockImplementationOnce((fd) => {
    real.fsyncSync(fd);
    scratch = readdirSync(original).find((f) => f.endsWith(".tmp"))!;
    real.renameSync(original, moved);
    real.mkdirSync(original);
    real.writeFileSync(join(original, scratch), "unrelated");
  });
  try {
    expect(() => job.begin("first", task)).toThrow("directory changed");
    expect(readFileSync(join(original, scratch), "utf8")).toBe("unrelated");
    expect(readdirSync(original)).toEqual([scratch]);
  } finally {
    if (scratch) {
      rmSync(original, { recursive: true, force: true });
      real.renameSync(moved, original);
    }
    job.close();
  }
  expect(read()?.status).toBe("interrupted");
});

it("does not publish or unlink a substituted scratch file", () => {
  const job = open();
  let scratch = "";
  const before = prefix();
  vi.mocked(fsyncSync).mockImplementationOnce((fd) => {
    real.fsyncSync(fd);
    scratch = join(
      dir(),
      readdirSync(dir()).find((name) => name.endsWith(".tmp"))!,
    );
    real.renameSync(scratch, join(checkpoint.root, "displaced"));
    real.writeFileSync(scratch, "not the journal");
  });
  try {
    expect(() => job.begin("first", task)).toThrow(/scratch file changed/);
    expect(readFileSync(scratch, "utf8")).toBe("not the journal");
    expect(prefix()).toEqual(before);
  } finally {
    job.close();
  }
});

it.each(["move", "close error"])(
  "recovers an uncertain result after post-link %s without publishing it twice",
  async (mode) => {
    const job = open();
    await job.begin("first", task);
    job.dispatch("a").observe(usage);
    const original = dir();
    const moved = join(checkpoint.root, "moved");
    let synced = false;
    if (mode === "move")
      vi.mocked(linkSync).mockImplementationOnce((from, to) => {
        real.linkSync(from, to);
        real.renameSync(original, moved);
        real.mkdirSync(original);
      });
    else {
      vi.mocked(closeSync).mockImplementationOnce((fd) => {
        real.closeSync(fd);
        throw failure("EIO");
      });
      vi.mocked(fsyncSync).mockImplementation((fd) => {
        if (fstatSync(fd).isDirectory()) synced = true;
        real.fsyncSync(fd);
      });
    }
    try {
      expect(() => job.commit("a", "saved", usage)).toThrow(
        /may already exist/,
      );
      if (mode === "move") {
        expect(readdirSync(original)).toEqual([]);
        rmSync(original, { recursive: true });
        real.renameSync(moved, original);
      } else expect(synced).toBe(true);
      const before = prefix();
      expect(() => job.commit("a", "duplicate", usage)).toThrow();
      expect(prefix()).toEqual(before);
    } finally {
      job.close();
    }
    const retry = open();
    try {
      expect((await retry.begin("first", task))?.result.value).toBe("saved");
      expect(retry.usage()).toMatchObject({ attempts: 1, output: 3 });
    } finally {
      retry.close();
    }
  },
);

it.each(["approve", "deny", "cancel"] as const)(
  "reconciles a published %s after directory replacement without consuming the decision twice",
  (action) => {
    const { request, approvals } = pendingDecision();
    const before = prefix();
    const original = dir();
    const moved = join(checkpoint.root, "moved");
    const decide = () =>
      action === "cancel"
        ? inspectCheckpoint(checkpoint, cwd, 1)
        : approvals.decide(request, action === "approve");
    vi.mocked(linkSync).mockImplementationOnce((from, to) => {
      real.linkSync(from, to);
      real.renameSync(original, moved);
      real.mkdirSync(original);
    });
    expect(decide).toThrow(/directory changed.*Read status/);
    expect(readdirSync(original)).toEqual([]);
    rmSync(original, { recursive: true });
    real.renameSync(moved, original);
    const after = prefix();
    expect(after).toHaveLength(before.length + 1);
    expect(after.slice(0, -1)).toEqual(before);
    if (action === "cancel") {
      expect(read()?.status).toBe("cancelled");
      expect(() => approvals.decide(request, true)).toThrow();
    } else {
      expect(read()).toMatchObject({
        budgetTotal: action === "approve" ? 200 : 100,
        plan: { revision: action === "approve" ? 2 : 1 },
        approvals: [{ status: action === "approve" ? "approved" : "denied" }],
      });
      expect(() => approvals.decide(request, action !== "approve")).toThrow();
    }
    expect(prefix()).toEqual(after);
  },
);
