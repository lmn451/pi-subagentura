// Run only as a test child. Exit before the owner can release its claims,
// publish a completion or flush any queued microtasks.
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename } from "node:path";

if (
  !basename(process.cwd()).startsWith("workflow-delivery-") ||
  realpathSync(homedir()) !== realpathSync(process.cwd())
)
  throw new Error("Expected an isolated test home");
const requireSdk = createRequire(
  import.meta.resolve("@earendil-works/pi-coding-agent"),
);
const loader = requireSdk("jiti").createJiti(import.meta.url);
const { openCheckpoint } = await loader.import(
  "../../src/workflow-checkpoint.ts",
);
const claim = (index) =>
  openCheckpoint(
    {
      sessionId: "parent",
      model: "test",
      runId: "member-" + index,
      noticeGroupId: "batch",
      noticeJobId: "wf_" + String(index).padStart(10, "0"),
    },
    process.cwd(),
    "script",
    undefined,
    100,
  );
const done = claim(1);
const cancelled = claim(2);
claim(3);
done.finish("saved before exit");
cancelled.cancel();
process.exit(77);
