import { getEventListeners } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { withCoreInspectionSlot } from "../src/multiplexer-core-inspection-queue";

function holdSlot() {
  const gate = Promise.withResolvers<void>();
  const run = withCoreInspectionSlot(() => gate.promise);
  return { run, ...gate };
}

afterEach(() => vi.useRealTimers());

it("bounds the queue and admits oldest first when a probe fails", async () => {
  const active = [holdSlot(), holdSlot()];
  const controller = new AbortController();
  const read = vi.fn(async (id: number) => id);
  const queued = Array.from({ length: 16 }, (_, id) =>
    withCoreInspectionSlot(() => read(id), controller.signal),
  );
  const overflow = withCoreInspectionSlot(() => read(16));
  try {
    await expect(overflow).resolves.toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    active[0]!.reject(new Error("probe failed"));
    await expect(active[0]!.run).rejects.toThrow("probe failed");
    await expect(Promise.all(queued)).resolves.toEqual(
      Array.from({ length: 16 }, (_, id) => id),
    );
    expect(read.mock.calls).toEqual(
      Array.from({ length: 16 }, (_, id) => [id]),
    );
    expect(getEventListeners(controller.signal, "abort")).toEqual([]);
  } finally {
    controller.abort();
    for (const { resolve } of active) resolve();
    await Promise.allSettled([
      ...active.map(({ run }) => run),
      ...queued,
      overflow,
    ]);
  }
});

it("expires queued work without starting a read and restores queue space", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const active = [holdSlot(), holdSlot()];
  const read = vi.fn(async () => "fresh");
  const rejected = vi.fn();
  const expired = withCoreInspectionSlot(read, undefined, rejected);
  try {
    await vi.advanceTimersByTimeAsync(7_500);
    await expect(expired).resolves.toBeUndefined();
    expect(rejected).toHaveBeenCalledWith("queue_expired");
    expect(read).not.toHaveBeenCalled();
    const fresh = withCoreInspectionSlot(read);
    active[0]!.resolve();
    await expect(fresh).resolves.toBe("fresh");
    expect(read).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    for (const { resolve } of active) resolve();
    await Promise.all(active.map(({ run }) => run));
  }
});
