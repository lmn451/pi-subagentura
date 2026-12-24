import {
  mkdtempSync,
  rmSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  linkSync,
  fsyncSync,
  unlinkSync,
  fstatSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { inspectCheckpoint, openCheckpoint } from "../src/workflow-checkpoint";
import { runWorkflow } from "../src/workflow-worker";

// Inject failures at file boundaries. All other operations use the real temp filesystem.
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    writeFileSync: vi.fn(fs.writeFileSync),
    linkSync: vi.fn(fs.linkSync),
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
