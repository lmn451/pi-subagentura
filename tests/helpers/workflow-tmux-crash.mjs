// Abrupt writer exit, not a thrown exception: normal launch cleanup must not run.
import { createRequire } from "node:module";
import { realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";
const cwd = process.cwd();
if (
  !basename(cwd).startsWith("pi-subagentura-tmux-") ||
  realpathSync(homedir()) !== realpathSync(cwd) ||
  process.env.TMUX ||
  !process.env.PI_SUBAGENTURA_TMUX_SOCKET ||
  realpathSync(process.env.PATH.split(":")[0]) !== join(cwd, "bin")
)
  throw new Error("Expected a detached test socket and isolated home");
const requireSdk = createRequire(
  import.meta.resolve("@earendil-works/pi-coding-agent"),
);
const loader = requireSdk("jiti").createJiti(import.meta.url);
const { runWorkflow } = await loader.import("../../src/workflow-worker.ts");
const { launchInteractiveSubagent } = await loader.import(
  "../../src/interactive-tmux.ts",
);
const { TmuxMultiplexer } = await loader.import(
  "../../src/multiplexer-tmux.ts",
);
const { createTestSessionScope } = await loader.import(
  "../session-scope-fixture.ts",
);
const stop = (stage) => {
  if (stage === process.argv[2]) process.exit(77);
};
// Keep the actual tmux writes, including separate literal text and Enter.
const sendEnter = TmuxMultiplexer.prototype.sendEnter;
TmuxMultiplexer.prototype.sendEnter = function (...args) {
  stop("before-enter");
  sendEnter.apply(this, args);
  stop("after-enter");
};
await runWorkflow(process.argv[3], {
  cwd,
  checkpoint: {
    root: cwd,
    sessionId: "session",
    runId: "crash",
    model: "fixture",
  },
  runAgent: async ({ prompt, processJournal }) => {
    await launchInteractiveSubagent({
      name: "workflow crash",
      task: prompt,
      cwd,
      background: true,
      muxPreference: "tmux",
      sessionScope: createTestSessionScope(),
      completionOwner: "workflow",
      processJournal: {
        intent(child) {
          const nonce = processJournal.intent(child);
          writeFileSync(join(cwd, "artifact-path"), child.artifactDir);
          stop("before-pane");
          return nonce;
        },
        assigned(pane) {
          stop("after-pane");
          processJournal.assigned(pane);
          stop("after-assignment");
        },
        submit() {
          processJournal.submit();
          stop("before-send");
        },
      },
    });
    throw new Error("Missed crash point");
  },
});
