import { spawnSync } from "node:child_process";

function fail(message, code = 1) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

const [mode, host, cwd] = process.argv.slice(2);
if (
  process.argv.length !== 5 ||
  mode !== "--probe" ||
  !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(host) ||
  !cwd.startsWith("/") ||
  /[\x00-\x1f\x7f]/.test(cwd) ||
  Buffer.byteLength(cwd) > 4096
) {
  fail(
    "Usage: node ssh-check.mjs --probe TRUSTED_ALIAS /absolute/remote/cwd",
    2,
  );
}

// Keep the command fixed. Do not run version checks inside the project.
const command = `sh -c '
IFS= read -r cwd || exit 1
for name in node bash pi tmux; do
  command -v "$name" >/dev/null || { echo "missing:$name"; exit 0; }
done
(cd "$cwd") >/dev/null 2>&1 || { echo missing:cwd; exit 0; }
node --version && pi --version && tmux -V
'`;
const start = performance.now();
const result = spawnSync(
  "ssh",
  [
    "-ToBatchMode=yes",
    "-oStrictHostKeyChecking=yes",
    "-oUpdateHostKeys=no",
    "-oControlPath=none",
    "-oForwardX11=no",
    "-oForwardAgent=no",
    "-oClearAllForwardings=yes",
    "-oPermitLocalCommand=no",
    "--",
    host,
    command,
  ],
  {
    input: `${cwd}\n`,
    encoding: "utf8",
    maxBuffer: 4096,
    timeout: 15000,
    killSignal: "SIGKILL",
  },
);
const elapsed = Math.round(performance.now() - start);
if (result.error?.code === "ENOENT") fail("Local ssh not found on PATH.");
if (result.error?.code === "ETIMEDOUT") fail("SSH check timed out after 15 s.");
if (result.error || result.status !== 0)
  fail(`SSH or remote version command failed (${elapsed} ms).`);

// Never echo arbitrary remote stdout, stderr, paths or account details.
const missing = /^missing:(node|pi|tmux|bash|cwd)\n$/.exec(result.stdout);
if (missing) fail(`Unavailable remotely: ${missing[1]}.`);
const versions =
  /^v(\d+\.\d+\.\d+)\n(\d+\.\d+\.\d+)\ntmux (\d+\.\d+[a-z]?)\n$/.exec(
    result.stdout,
  );
if (!versions)
  fail("Unexpected stdout. Check shell startup and version output.");
process.stdout.write(
  `cwd accessible; Node ${versions[1]}, Pi ${versions[2]}, tmux ${versions[3]} (${elapsed} ms).\n`,
);
