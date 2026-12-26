import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { openCheckpoint } from "../src/workflow-checkpoint";
it("supports ordinary checkpoints without installing Flow and refuses a Flow task", () => {
  const root = mkdtempSync(join(tmpdir(), "no-flow-"));
  try {
    const journal = openCheckpoint(
      { root, runId: "task", sessionId: "s", model: "test" },
      process.cwd(),
      "script",
      undefined,
      100,
    );
    try {
      expect(() => journal.startFlow({})).toThrow("pi-subagentura-flow");
    } finally {
      journal.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
