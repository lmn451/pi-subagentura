// Run only from a trusted caller in a disposable, trusted checkout.
// No agent-generated commands are accepted by the workflow itself.
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

export function inspectCandidate(cwd) {
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  return {
    candidate: git("rev-parse", "HEAD"),
    clean: !git("status", "--porcelain", "--untracked-files=all"),
  };
}

export async function verifyCandidate(cwd, command, argv, signal) {
  if (!command) throw new Error("A trusted verification command is required.");
  const { candidate, clean } = inspectCandidate(cwd);
  const runId = randomUUID();
  if (!clean || signal?.aborted)
    return { candidate, runId, status: "unconfirmed", exitCode: null };

  const exitCode = await new Promise((resolve) => {
    execFile(
      command,
      argv,
      {
        cwd,
        timeout: 300_000,
        maxBuffer: 8 * 1024 * 1024,
        signal,
        shell: false,
      },
      (error) =>
        resolve(
          error
            ? Number.isSafeInteger(error.code) && !error.killed
              ? error.code
              : null
            : 0,
        ),
    );
  });
  let finished = false;
  try {
    const current = inspectCandidate(cwd);
    finished =
      !signal?.aborted &&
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
