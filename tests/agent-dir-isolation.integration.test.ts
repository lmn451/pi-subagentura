import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const vitestEntry = join(projectRoot, "node_modules/vitest/vitest.mjs");

it.each(["skipped", "passed"] as const)(
  "removes temporary agent directories when all tests are %s",
  { timeout: 40_000 },
  (outcome) => {
    const root = mkdtempSync(join(tmpdir(), "agent-dir-isolation-"));
    try {
      const temp = join(root, "tmp");
      const report = join(root, "report.json");
      const unrelated = "subagentura-test-agent-unrelated";
      mkdirSync(join(temp, unrelated), { recursive: true });
      const args = [
        vitestEntry,
        "run",
        "tests/schemas.test.ts",
        "--maxWorkers=1",
        "--reporter=json",
        `--outputFile=${report}`,
      ];
      if (outcome === "skipped") args.push("-t", "(?!)");
      const result = spawnSync(process.execPath, args, {
        cwd: projectRoot,
        env: { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp },
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(0);
      const { numTotalTests, numPendingTests, numPassedTests } = JSON.parse(
        readFileSync(report, "utf8"),
      );
      expect(numTotalTests).toBeGreaterThan(0);
      expect(numPendingTests).toBe(outcome === "skipped" ? numTotalTests : 0);
      expect(numPassedTests).toBe(outcome === "passed" ? numTotalTests : 0);
      expect(readdirSync(temp)).toEqual([unrelated]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
