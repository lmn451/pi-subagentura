import { execFileSync } from "node:child_process";

// Distinguish the non-login shell probe from tmux's own -c <cwd> option.
export function isCommandProbe(args: readonly string[]): boolean {
  return args[0] === "-c" && (args[1] ?? "").startsWith("command -v");
}

// Keep integration skip decisions independent of production availability checks.
export function muxInstalled(binary: "herdr" | "zellij"): boolean {
  try {
    execFileSync("/bin/sh", ["-c", 'command -v "$1"', "sh", binary], {
      stdio: "ignore",
      timeout: 5000,
    });
    return true;
  } catch {
    return false;
  }
}

// A successful CLI call does not imply that the pane has produced output.
// Only undefined means "not ready"; false can be a valid observed value.
export async function waitForMuxValue<T>(
  probe: () => Promise<T | undefined> | T | undefined,
  message: string,
  timeoutMs = 15_000,
  intervalMs = 150,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(
    `${message}${lastError ? ` (last error: ${String(lastError)})` : ""}`,
  );
}

export async function waitForMuxCondition(
  predicate: () => boolean | Promise<boolean>,
  message: string,
  timeoutMs = 20_000,
): Promise<void> {
  await waitForMuxValue(
    async () => (await predicate()) || undefined,
    message,
    timeoutMs,
    200,
  );
}
