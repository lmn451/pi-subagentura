// Run only from a trusted caller in a disposable, trusted checkout.
// No agent-generated commands are accepted by the workflow itself.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, rmdirSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

function lockPath(cwd) {
  return resolve(
    cwd,
    execFileSync(
      "git",
      ["rev-parse", "--git-path", "delivery-verification.lock"],
      { cwd, encoding: "utf8" },
    ).trim(),
  );
}

export function inspectCandidate(cwd) {
  if (process.platform === "win32")
    throw new Error("Delivery checks require POSIX process groups.");
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  return {
    candidate: git("rev-parse", "HEAD"),
    clean:
      !existsSync(lockPath(cwd)) &&
      !git("status", "--porcelain", "--untracked-files=all"),
  };
}

// The abort event is not evidence of exit. Keep the checkout locked until
// the direct child has closed and its isolated process group is gone.
function groupGone(pid) {
  try {
    process.kill(-pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

async function runCheck(cwd, command, argv, signal, lock) {
  try {
    mkdirSync(lock);
  } catch (error) {
    if (error.code === "EEXIST") return null;
    throw error;
  }
  let child;
  try {
    child = spawn(command, argv, {
      cwd,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
  } catch (error) {
    rmdirSync(lock);
    throw error;
  }
  const { pid } = child;
  let failed = false;
  const stop = () => {
    if (!pid) return;
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
    }
  };
  const closed = new Promise((resolve) => {
    child.on("error", () => {
      failed = true;
    });
    child.once("close", resolve);
  });
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  const code = await closed;
  signal.removeEventListener("abort", stop);
  if (pid && !groupGone(pid)) {
    failed = true;
    stop();
    for (let i = 0; i < 100 && !groupGone(pid); i++) await delay(20);
    if (!groupGone(pid)) return null;
  }
  rmdirSync(lock);
  return failed || signal.aborted ? null : code;
}

export async function verifyCandidate(
  cwd,
  command,
  argv,
  signal,
  timeoutMs = 300_000,
) {
  if (!command) throw new Error("A trusted verification command is required.");
  const { candidate, clean } = inspectCandidate(cwd);
  const runId = randomUUID();
  if (!clean || signal?.aborted)
    return { candidate, runId, status: "unconfirmed", exitCode: null };

  const deadline = AbortSignal.timeout(timeoutMs);
  const cancellation = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const exitCode = await runCheck(
    cwd,
    command,
    argv,
    cancellation,
    lockPath(cwd),
  );
  let finished = false;
  try {
    const current = inspectCandidate(cwd);
    finished =
      !cancellation.aborted &&
      Number.isSafeInteger(exitCode) &&
      current.candidate === candidate &&
      current.clean;
  } catch {
    // A deleted or invalid checkout cannot certify the earlier revision.
  }
  return {
    candidate,
    runId,
    status: finished ? "finished" : "unconfirmed",
    exitCode: finished ? exitCode : null,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [command, ...argv] = process.argv.slice(2);
  const evidence = await verifyCandidate(process.cwd(), command, argv);
  console.log(JSON.stringify(evidence));
  process.exitCode = evidence.status === "finished" ? evidence.exitCode : 2;
}
