import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { runWorkflow } from "../src/workflow-worker";
import { inspectCheckpoint } from "../src/workflow-checkpoint";
vi.mock("../src/workflow-core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/workflow-core")>()),
  MAX_TOTAL_AGENTS: 2,
}));
it("counts interrupted attempts and schema retries against one lifetime limit", async () => {
  const checkpoint = {
    root: mkdtempSync(join(tmpdir(), "cap-")),
    sessionId: "same",
    runId: "limit",
    model: "test",
  };
  try {
    const script =
      'export const meta={name:"limit",description:"limit"};\nreturn await agent("test",{id:"a",isolation:"in-process",schema:{type:"object"}});';
    const runAgent = vi
      .fn()
      .mockResolvedValueOnce({ output: "bad", isError: false })
      .mockRejectedValueOnce(new Error("interrupted"))
      .mockResolvedValue({ output: "{}", isError: false });
    const run = () => runWorkflow(script, { checkpoint, runAgent });
    await expect(run()).rejects.toThrow("interrupted");
    await expect(run()).rejects.toThrow("2-agent lifetime cap");
    expect(runAgent).toHaveBeenCalledTimes(2);
    expect(inspectCheckpoint(checkpoint, process.cwd())?.usage.attempts).toBe(
      2,
    );
  } finally {
    rmSync(checkpoint.root, { recursive: true, force: true });
  }
});
