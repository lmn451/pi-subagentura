import { afterEach, describe, expect, it, vi } from "vitest";
import { waitForMuxCondition, waitForMuxValue } from "./helpers/mux-cli";

describe("mux CLI polling", () => {
  afterEach(() => vi.useRealTimers());

  it("accepts false as an observed value but retries a false condition", async () => {
    vi.useFakeTimers();
    await expect(waitForMuxValue(() => false, "focus")).resolves.toBe(false);
    const probe = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const ready = waitForMuxCondition(probe, "pane");
    await vi.advanceTimersByTimeAsync(200);
    await ready;
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("keeps the last CLI failure when a later poll returns no result", async () => {
    vi.useFakeTimers();
    const probe = vi.fn().mockRejectedValueOnce(new Error("socket closed"));
    const failure = expect(
      waitForMuxValue(probe, "capture", 300),
    ).rejects.toThrow("capture (last error: Error: socket closed)");
    await vi.advanceTimersByTimeAsync(300);
    await failure;
    expect(probe).toHaveBeenCalledTimes(2);
  });
});
