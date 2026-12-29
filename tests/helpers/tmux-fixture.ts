import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { vi } from "vitest";
import { shellEscape } from "../../src/multiplexer-contracts";

// The launcher can run its EXIT trap after tmux has closed the terminal.
// Keep the real Node CLI and its ledger, but do not give it a dying PTY.
export const cliStdio = `case "$1" in
  */cli.mjs) exec </dev/null >>"$ARTIFACT_DIR/cli.log" 2>&1 ;;
esac`;

function groupAlive(group: number): boolean {
  if (!Number.isSafeInteger(group) || group <= 1)
    throw new Error("Invalid fixture process group");
  try {
    process.kill(-group, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    // macOS can report EPERM during pane shutdown. Only ESRCH proves exit.
    if (code === "EPERM") return true;
    throw error;
  }
}

async function waitForGroups(directory: string) {
  const groups = readdirSync(directory).map(Number);
  const deadline = performance.now() + 10_000;
  while (groups.some(groupAlive)) {
    if (performance.now() >= deadline)
      throw new Error(
        `Fixture groups still live at ${directory}: ${groups.filter(groupAlive)}`,
      );
    await delay(25);
  }
}

export function installTmuxFixture(root: string, bin: string) {
  const tmux = execFileSync("/bin/sh", ["-c", "command -v tmux"], {
    encoding: "utf8",
  }).trim();
  if (!tmux.startsWith("/")) throw new Error("Expected absolute tmux path");
  const open = join(root, "launches");
  const closed = join(root, "draining");
  mkdirSync(open);
  const panes = join(root, "panes");
  mkdirSync(panes);
  const executable = (name: string, body: string) =>
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  executable("tmux", `exec ${shellEscape(tmux)} -f /dev/null "$@"`);
  executable("node", `${cliStdio}\nexec ${shellEscape(process.execPath)} "$@"`);
  executable(
    "fixture-shell",
    `: > ${shellEscape(panes)}/"$$" || exit 1
exec /bin/bash --noprofile --norc "$@"`,
  );
  // Both launch paths exec bash as the pane's group leader. Register before
  // running any launcher code, including launches cancelled before Pi starts.
  executable(
    "bash",
    `case "$1" in
  *-launch.sh) : > ${shellEscape(open)}/"$$" || exit 1 ;;
esac
exec /bin/bash "$@"`,
  );
  // --noprofile --norc still permits inherited prompt commands and Readline.
  vi.stubEnv("HOME", root);
  vi.stubEnv("HISTFILE", "/dev/null");
  vi.stubEnv("INPUTRC", "/dev/null");
  for (const key of ["PROMPT_COMMAND", "PS0", "PS1", "PS2", "PS4"])
    vi.stubEnv(key, undefined);
  vi.stubEnv("SHELL", join(bin, "fixture-shell"));
  vi.stubEnv("TMUX_TMPDIR", root);
  vi.stubEnv("XDG_CONFIG_HOME", root);
  vi.stubEnv("BASH_ENV", undefined);
  vi.stubEnv("ENV", undefined);

  return async () => {
    // Close admission atomically. A late launch either registered or fails
    // before exec. The rename also releases all the fixture's wait loops.
    renameSync(open, closed);
    await waitForGroups(closed);

    // Non-launch panes (e.g. the attach driver) may still own a server.
    // Use the original binary, not a failure-injection shim or ambient -L.
    const sockets = join(root, `tmux-${process.getuid!()}`);
    if (existsSync(sockets)) {
      for (const name of readdirSync(sockets)) {
        const socket = join(sockets, name);
        if (!lstatSync(socket).isSocket()) continue;
        const result = spawnSync(tmux, ["-S", socket, "kill-server"], {
          timeout: 3000,
          encoding: "utf8",
        });
        if (result.error) throw result.error;
        // tmux leaves its Unix socket behind when the last pane exits.
        if (
          result.status === 1 &&
          result.stderr.trim() === `no server running on ${socket}`
        )
          continue;
        if (result.status !== 0)
          throw new Error(`Failed to stop ${socket}: ${result.stderr}`);
      }
    }
    await waitForGroups(panes);
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  };
}
