// Crash only this child, leaving the real on-disk prefix for the test parent.
import fs from "node:fs";
import { basename } from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
const [root, point, target = "result"] = process.argv.slice(2);
if (
  !root ||
  basename(root).indexOf("workflow-fault-") !== 0 ||
  fs.realpathSync(root) !== fs.realpathSync(process.env.HOME)
)
  throw new Error("Expected a private test directory");
const requireSdk = createRequire(
  import.meta.resolve("@earendil-works/pi-coding-agent"),
);
const loader = requireSdk("jiti").createJiti(import.meta.url);
// Arm on the selected segment write, not an earlier directory sync.
let armed = false;
const { writeFileSync, linkSync, fsyncSync } = fs;
fs.writeFileSync = (fd, data, ...rest) => {
  if (
    target === "run_created" &&
    typeof data === "string" &&
    data.startsWith('{"kind":"run_created"')
  )
    armed = true;
  if (armed && point === "partial") {
    writeFileSync(fd, data.slice(0, 13));
    process.exit(71);
  }
  return writeFileSync(fd, data, ...rest);
};
fs.linkSync = (from, to) => {
  if (armed && point === "before-link") process.exit(72);
  linkSync(from, to);
  if (armed && point === "after-link") process.exit(73);
};
fs.fsyncSync = (fd) => {
  fsyncSync(fd);
  if (armed && point === "after-sync" && fs.fstatSync(fd).isDirectory())
    process.exit(74);
};
syncBuiltinESMExports();
const { openCheckpoint } = await loader.import(
  "../../src/workflow-checkpoint.ts",
);
const job = openCheckpoint(
  { root, runId: "disk-test", sessionId: "owner", model: "test" },
  process.cwd(),
  "script",
  undefined,
  100,
);
const usage = {
  input: 1,
  output: 3,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 4,
  turns: 1,
  costUsd: 0,
};
for (const id of ["a", "b"]) {
  if (target === "start" && id === "a") armed = true;
  await job.begin(id === "a" ? "first" : "second", {
    id,
    isolation: "in-process",
  });
  if (target === "dispatch" && id === "a") armed = true;
  const attempt = job.dispatch(id);
  if (target === "observe" && id === "a") armed = true;
  attempt.observe(usage);
  if (id === "a") job.commit(id, "saved", usage);
}
armed = target === "result";
job.commit("b", "published", {
  ...usage,
  input: 2,
  output: 6,
  totalTokens: 8,
  turns: 2,
});
if (target === "done") {
  armed = true;
  job.finish("complete");
}
throw new Error("Did not reach the selected crash point");
