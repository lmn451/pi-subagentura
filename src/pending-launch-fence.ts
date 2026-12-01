import { lstatSync, rmSync } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";

const FENCE_FILE = ".pending-launch";

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

/** No recovery record may describe this pane without a durable fence. */
export async function writePendingLaunchFence(
  artifactDir: string,
  firstCreatedDir: string | undefined,
): Promise<void> {
  const file = await open(join(artifactDir, FENCE_FILE), "wx", 0o600);
  try {
    await file.sync();
  } finally {
    await file.close();
  }
  const last = firstCreatedDir
    ? dirname(resolve(firstCreatedDir))
    : resolve(artifactDir);
  for (let path = resolve(artifactDir); ; path = dirname(path)) {
    const dir = await open(path, "r");
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
    if (path === last || path === dirname(path)) return;
  }
}

/** Only the launcher may publish an acknowledged pane for recovery. */
export function clearPendingLaunchFence(artifactDir: string): void {
  rmSync(join(artifactDir, FENCE_FILE));
  // If a machine crash loses this unlink, the old fence safely denies recovery.
}

export function hasPendingLaunchFence(artifactDir?: string): boolean {
  if (!artifactDir || !isAbsolute(artifactDir)) return false;
  try {
    lstatSync(join(artifactDir, FENCE_FILE));
    return true;
  } catch (error) {
    return !missing(error);
  }
}

export async function hasPendingLaunchFenceAsync(
  artifactDir?: string,
): Promise<boolean> {
  if (!artifactDir || !isAbsolute(artifactDir)) return false;
  try {
    await lstat(join(artifactDir, FENCE_FILE));
    return true;
  } catch (error) {
    return !missing(error);
  }
}
