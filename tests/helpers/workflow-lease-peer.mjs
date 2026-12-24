// Separate process: an in-memory mutex alone must not pass these checks.
import { createRequire } from "node:module";
import { basename } from "node:path";
import { realpathSync } from "node:fs";
const [root, action, sessionId, runId] = process.argv.slice(2);
if (
  !basename(root).startsWith("workflow-lease-") ||
  realpathSync(root) !== realpathSync(process.env.HOME)
)
  throw new Error("Expected private test home");
const requireSdk = createRequire(
  import.meta.resolve("@earendil-works/pi-coding-agent"),
);
const loader = requireSdk("jiti").createJiti(import.meta.url);
const { openCheckpoint, inspectCheckpoint, approvalJournal } =
  await loader.import("../../src/workflow-checkpoint.ts");
const options = { sessionId, runId, root, model: "test" };
try {
  if (action === "cancel") inspectCheckpoint(options, process.cwd(), 1);
  else if (action === "approve")
    approvalJournal(
      options,
      process.cwd(),
      { id: 1, generation: 1 },
      () => true,
    ).request(1, 1, { action: "budget", budget: 200 });
  else if (action === "read")
    console.log(inspectCheckpoint(options, process.cwd())?.status);
  else {
    const handle = openCheckpoint(
      options,
      process.cwd(),
      "script",
      undefined,
      100,
    );
    if (action === "exit") process.exit(77);
    handle.close();
  }
} catch (error) {
  if (!String(error.message).includes("another process")) throw error;
  process.exitCode = 73;
}
