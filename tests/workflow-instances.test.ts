import { expect, it, vi } from "vitest";
import { FlowInstances, MissingInstance } from "../src/workflow-instances";
const a = { id: "a", create: true },
  again = { ...a, create: false };
it("serializes same-instance tasks across a cancelled waiter without blocking other instances", async () => {
  const pool = new FlowInstances(() => new Array<string>());
  const abort = new AbortController();
  let finish!: () => void;
  const gate = new Promise<void>((r) => {
    finish = r;
  });
  const active = pool.turn(a, "role", undefined, async (s) => {
    await gate;
    s.push("one");
  });
  const skipped = pool.turn(again, "role", abort.signal, async (s) =>
    s.push("skip"),
  );
  const work = vi.fn(async (s: string[]) => [...s, "two"]);
  const next = pool.turn(again, "role", undefined, work);
  abort.abort();
  await expect(skipped).rejects.toThrow();
  expect(
    await pool.turn({ ...a, id: "b" }, "role", undefined, async (s) => s),
  ).toEqual([]);
  expect(work).not.toHaveBeenCalled();
  finish();
  await active;
  expect(await next).toEqual(["one", "two"]);
});
it("rejects mismatched bindings and invalidates queued turns on failure", async () => {
  const pool = new FlowInstances(() => ({}));
  await pool.turn(a, "role", undefined, async () => 1);
  await expect(
    pool.turn(again, "other", undefined, async () => 1),
  ).rejects.toThrow(/changed/);
  const failed = pool.turn(again, "role", undefined, async () => {
    throw new Error("failed");
  });
  const queued = pool.turn(again, "role", undefined, async () => 1);
  await expect(failed).rejects.toThrow("failed");
  await expect(queued).rejects.toThrow(MissingInstance);
});
