// Run only from a trusted caller in a disposable, trusted checkout.
// No agent-generated commands are accepted by the workflow itself.
import { spawnSync, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

const [command, ...argv] = process.argv.slice(2);
if (!command)
  throw new Error("Usage: node verify.mjs <trusted command> [args...]");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const candidate = git("rev-parse", "HEAD");
const runId = randomUUID();
const clean = () => !git("status", "--porcelain", "--untracked-files=all");
if (!clean())
  throw new Error("Verification requires a clean disposable checkout.");
const result = spawnSync(command, argv, {
  stdio: ["ignore", 2, 2],
  timeout: 300_000,
  shell: false,
});
const finished =
  result.error === undefined &&
  Number.isSafeInteger(result.status) &&
  git("rev-parse", "HEAD") === candidate &&
  clean();
const evidence = {
  candidate,
  runId,
  status: finished ? "finished" : "unconfirmed",
  exitCode: finished ? result.status : null,
};
console.log(JSON.stringify(evidence));
if (!finished) process.exitCode = 2;
else process.exitCode = result.status;
