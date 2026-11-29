import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    testAgentDirRoot: string;
  }
}

export function setup(project: TestProject) {
  const root = mkdtempSync(join(tmpdir(), "subagentura-test-run-"));
  project.provide("testAgentDirRoot", root);

  // Vitest can collect a file without running its afterAll hooks.
  return () => rmSync(root, { recursive: true, force: true });
}
