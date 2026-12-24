import { SessionManager } from "@earendil-works/pi-coding-agent";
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

it("continues only the selected SDK conversation within its parent", async () => {
  const pool = new FlowInstances(() => SessionManager.inMemory());
  for (const id of ["returns", "payments"])
    await pool.turn({ id, create: true }, "profile", undefined, async (s) => {
      s.appendMessage({ role: "user", content: id, timestamp: 1 });
    });
  for (const id of ["payments", "returns"])
    expect(
      await pool.turn(
        { id, create: false },
        "profile",
        undefined,
        async (s) => s.buildSessionContext().messages,
      ),
    ).toEqual([{ role: "user", content: id, timestamp: 1 }]);
  const other = new FlowInstances(() => SessionManager.inMemory());
  await expect(
    other.turn(
      { id: "returns", create: false },
      "profile",
      undefined,
      async () => 1,
    ),
  ).rejects.toThrow(MissingInstance);
});
it("retires a session even when work resolves after cancellation", async () => {
  const pool = new FlowInstances(() => ({}));
  const abort = new AbortController();
  await expect(
    pool.turn(a, "profile", abort.signal, async () => {
      abort.abort();
      return "late";
    }),
  ).rejects.toThrow();
  await expect(
    pool.turn(again, "profile", undefined, async () => 1),
  ).rejects.toThrow(MissingInstance);
});
