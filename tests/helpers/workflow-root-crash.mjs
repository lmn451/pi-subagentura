// Run in an isolated test home. The first writer exits after one committed
// result. A new process resumes unfinished work using snapshots.
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import { basename } from "node:path";
import { homedir } from "node:os";
if (
  !basename(process.cwd()).startsWith("workflow-root-") ||
  realpathSync(homedir()) !== realpathSync(process.cwd())
)
  throw new Error("Expected an isolated test home");
const requireSdk = createRequire(
  import.meta.resolve("@earendil-works/pi-coding-agent"),
);
const loader = requireSdk("jiti").createJiti(import.meta.url);
const { loadWorkflowScript } = await loader.import(
  "../../src/workflow-core.ts",
);
const { runWorkflow } = await loader.import("../../src/workflow-worker.ts");
const { readRootSnapshot } = await loader.import(
  "../../src/workflow-checkpoint.ts",
);
const location = {
  sessionId: "session",
  runId: "root",
  model: JSON.stringify(["test", "one"]),
};
const args = { value: "private input" };
const first = process.argv[2] === "start";
const input = first
  ? { script: loadWorkflowScript("original"), budget: 42 }
  : readRootSnapshot(location, process.cwd(), 1, args);
const calls = [];
const result = await runWorkflow(input.script, {
  checkpoint: {
    ...location,
    ...(first ? { savedName: "original" } : { expectedEpoch: 1 }),
  },
  args,
  concurrency: 3,
  budgetTotal: input.budget,
  loadWorkflow: (name) => {
    if (!first) throw new Error("Unexpected child file read");
    return loadWorkflowScript(name);
  },
  runAgent: async ({ prompt }) => {
    calls.push(prompt);
    // Hold the slow branch until the writer exits; no timing assumption.
    if (first && prompt === "slow") return new Promise(() => {});
    // The exit code proves the original worker saw this order and budget too.
    const finish =
      prompt === "finish:cached" || prompt === "race:cached:2:fast";
    if (first && finish) process.exit(77);
    if (first && prompt.startsWith("race:"))
      throw new Error("Unexpected race state");
    if (!first && !finish && prompt !== "slow")
      throw new Error("Repeated completed call");
    return {
      output: first ? "cached" : "complete",
      isError: false,
      usage: {
        input: 1,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
        turns: 1,
      },
    };
  },
});
console.log(
  JSON.stringify({
    calls,
    output: result.result,
    attempts: result.usage.attempts,
    tokens: result.tokensSpent,
  }),
);
