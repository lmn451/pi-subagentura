import { fork, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { it, expect, beforeEach, afterEach } from "vitest";
import { openCheckpoint, inspectCheckpoint } from "../src/workflow-checkpoint";
const cwd = process.cwd();
let root: string;
const options = (runId: string, sessionId = "owner") => ({
  root,
  runId,
  sessionId,
  model: "test",
});
const open = (id: string) =>
  openCheckpoint(options(id), cwd, "script", undefined, 100);
const peer = (action: string, runId: string, sessionId = "owner") => {
  const child = spawnSync(
    process.execPath,
    [
      fileURLToPath(
        new URL("./helpers/workflow-lease-peer.mjs", import.meta.url),
      ),
      root,
      action,
      sessionId,
      runId,
    ],
    { env: { ...process.env, HOME: root }, encoding: "utf8", timeout: 10000 },
  );
  if (child.error || ![0, 73, 77].includes(child.status ?? -1))
    throw child.error ?? new Error(child.stderr);
  return child;
};
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "workflow-lease-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
it("holds one lease across concurrent local jobs until the last close", () => {
  const first = open("first"),
    second = open("second");
  try {
    expect(peer("write", "other").status).toBe(73);
    expect(peer("read", "first").stdout.trim()).toBe("running");
    expect(peer("write", "other", "independent").status).toBe(0);
    expect(() => open("first")).toThrow("already in use");
    first.close();
    first.close();
    expect(peer("write", "other").status).toBe(73);
  } finally {
    first.close();
    second.close();
  }
  expect(peer("write", "other").status).toBe(0);
}, 60000);
it("blocks foreign cancellation and plan changes but does not block inspection", () => {
  open("saved").close();
  const plan = {
    name: "check",
    phases: [
      {
        title: "Work",
        mode: "sequence" as const,
        tasks: [{ id: "a", prompt: "run", isolation: "in-process" as const }],
      },
    ],
  };
  openCheckpoint(
    options("plan"),
    cwd,
    "workflow-plan:v1",
    plan,
    100,
    plan,
  ).close();
  const lock = open("active");
  try {
    expect(peer("cancel", "saved").status).toBe(73);
    expect(peer("approve", "plan").status).toBe(73);
    expect(inspectCheckpoint(options("saved"), cwd)?.status).toBe(
      "interrupted",
    );
    expect(inspectCheckpoint(options("plan"), cwd)?.approvals).toBeUndefined();
  } finally {
    lock.close();
  }
  expect(peer("cancel", "saved").status).toBe(0);
}, 40000);
it("recovers when a writer exits and releases after failed admission", () => {
  expect(peer("exit", "abandoned").status).toBe(77);
  const recovered = open("abandoned");
  expect(recovered.runEpoch).toBe(2);
  recovered.close();
  expect(() =>
    openCheckpoint(options("abandoned"), cwd, "different", undefined, 100),
  ).toThrow(/replay_diverged/);
  expect(peer("write", "next").status).toBe(0);
}, 30000);

function leasePath() {
  const dir = join(root, "workflow-leases");
  return join(dir, readdirSync(dir)[0]);
}
it("refuses symlinked locks and sidecars without following them", () => {
  open("first").close();
  const path = leasePath();
  const other = join(root, "other");
  mkdirSync(other);
  symlinkSync(other, path + "-journal", "junction");
  expect(() => open("next")).toThrow(/sidecar/);
  expect(readdirSync(other)).toEqual([]);
  renameSync(path, join(root, "original"));
  symlinkSync(other, path, "junction");
  expect(() => open("next")).toThrow(/Unsafe/);
});
it("fences a writer if its lock file is replaced", () => {
  const writer = open("first");
  const path = leasePath();
  renameSync(path, join(root, "original"));
  writeFileSync(path, "");
  expect(() => writer.finish("not published")).toThrow("identity changed");
  expect(() => writer.close()).toThrow("identity changed");
  expect(inspectCheckpoint(options("first"), cwd)?.result).toBeUndefined();
});
it("treats different working directories as separate owner namespaces", () => {
  const local = open("first");
  const other = join(root, "other");
  mkdirSync(other);
  try {
    const second = openCheckpoint(
      options("first"),
      other,
      "other",
      undefined,
      100,
    );
    second.close();
    expect(readdirSync(join(root, "workflow-leases"))).toHaveLength(2);
  } finally {
    local.close();
  }
});

function reply(child: ChildProcess) {
  return new Promise<unknown>((resolve, reject) => {
    const failed = (code: number | null) => {
      child.off("message", received);
      reject(new Error("Peer exited before replying: " + code));
    };
    const received = (value: unknown) => {
      child.off("exit", failed);
      resolve(value);
    };
    child.once("exit", failed);
    child.once("message", received);
  });
}
it.each([true, false])(
  "admits only one simultaneous recovery, same run: %s",
  async (same) => {
    const ids = ["first", same ? "first" : "second"];
    for (const runId of new Set(ids)) open(runId).close();
    const fixture = fileURLToPath(
      new URL("./helpers/workflow-lease-peer.mjs", import.meta.url),
    );
    const children = ids.map((runId) =>
      fork(fixture, [root, "contend", "owner", runId], {
        env: { ...process.env, HOME: root },
        execArgv: [],
        silent: true,
        timeout: 20000,
      }),
    );
    const exits = children.map((child) => once(child, "exit"));
    try {
      expect(await Promise.all(children.map(reply))).toEqual([
        "ready",
        "ready",
      ]);
      const responses = children.map(reply);
      for (const child of children) child.send("start");
      const outcomes = await Promise.all(responses);
      expect([...outcomes].sort()).toEqual(["busy", "claimed"]);
      const winner = ids[outcomes.indexOf("claimed")];
      expect(inspectCheckpoint(options(winner), cwd)).toMatchObject({
        runEpoch: 2,
        status: "running",
      });
      if (!same)
        expect(
          inspectCheckpoint(options(ids[outcomes.indexOf("busy")]), cwd)
            ?.runEpoch,
        ).toBe(1);
      expect(() => open("third")).toThrow("another process");
    } finally {
      for (const child of children) if (child.connected) child.send("release");
      expect(await Promise.all(exits)).toEqual([
        [0, null],
        [0, null],
      ]);
    }
    const next = open("third");
    next.close();
  },
  30000,
);

it.each(["directory", "link", "parent link"] as const)(
  "does not redirect a live checkpoint writer through a replacement %s",
  (kind) => {
    const job = open("first");
    const base = join(root, "workflow-checkpoints");
    const dir = join(base, readdirSync(base)[0]);
    const target = kind === "parent link" ? base : dir;
    const displaced = join(root, "displaced");
    renameSync(target, displaced);
    const replacement = join(root, "replacement");
    mkdirSync(replacement);
    if (kind === "directory") mkdirSync(target);
    else
      symlinkSync(
        kind === "parent link" ? displaced : replacement,
        target,
        "junction",
      );
    try {
      expect(() =>
        job.begin("work", { id: "step", isolation: "in-process" }),
      ).toThrow(/directory changed/);
      expect(readdirSync(kind === "directory" ? target : replacement)).toEqual(
        [],
      );
      expect(readdirSync(kind === "parent link" ? dir : displaced)).toEqual([
        "00000000.json",
      ]);
    } finally {
      rmSync(target, { recursive: true, force: true });
      renameSync(displaced, target);
      job.close();
    }
    expect(inspectCheckpoint(options("first"), cwd)?.status).toBe(
      "interrupted",
    );
  },
);
