import { createHash } from "node:crypto";
import {
  lstatSync,
  rmSync,
  mkdirSync,
  opendirSync,
  writeFileSync,
} from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";

const FENCE_FILE = ".pending-launch";
const RETIRED_FILE = ".pending-launch-retired";

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function coreAllocations(cwd: string, sessionId: string) {
  const owner = createHash("sha256").update(sessionId).digest("hex");
  return join(cwd, ".pi", "subagentura-core-allocations", owner);
}

/** A lost Core allocation reply has no pane ID and cannot have a state row.
 * Index the attempt before dispatch. This is evidence, never a stop route. */
export function indexCoreAllocation(
  cwd: string,
  sessionId: string,
  id: string,
) {
  const dir = coreAllocations(cwd, sessionId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const marker = join(dir, id);
  writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
  return () => rmSync(marker, { force: true });
}

export function hasUnresolvedCoreAllocation(cwd: string, sessionId: string) {
  try {
    const dir = opendirSync(coreAllocations(cwd, sessionId), { bufferSize: 1 });
    try {
      return dir.readSync() !== null;
    } finally {
      dir.closeSync();
    }
  } catch (error) {
    return !missing(error);
  }
}

async function syncNewMarker(artifactDir: string, name: string): Promise<void> {
  const file = await open(join(artifactDir, name), "wx", 0o600);
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

async function syncDirectory(path: string): Promise<void> {
  const dir = await open(path, "r");
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

/** No recovery record may describe this pane without a durable fence. */
export async function writePendingLaunchFence(
  artifactDir: string,
  firstCreatedDir: string | undefined,
): Promise<void> {
  await syncNewMarker(artifactDir, FENCE_FILE);
  const last = firstCreatedDir
    ? dirname(resolve(firstCreatedDir))
    : resolve(artifactDir);
  for (let path = resolve(artifactDir); ; path = dirname(path)) {
    await syncDirectory(path);
    if (path === last || path === dirname(path)) return;
  }
}

/** Only known no-dispatch or a confirmed owned stop permits payload cleanup. */
export async function retirePendingLaunchFence(
  artifactDir: string,
): Promise<void> {
  await syncNewMarker(artifactDir, RETIRED_FILE);
  await syncDirectory(artifactDir);
}

export function isRetiredPendingLaunch(artifactDir?: string): boolean {
  if (!artifactDir || !isAbsolute(artifactDir)) return false;
  try {
    return (
      lstatSync(join(artifactDir, RETIRED_FILE)).isFile() &&
      lstatSync(join(artifactDir, FENCE_FILE)).isFile()
    );
  } catch {
    // An unavailable proof does not authorize payload cleanup.
    return false;
  }
}

export async function isRetiredPendingLaunchAsync(
  artifactDir?: string,
): Promise<boolean> {
  if (!artifactDir || !isAbsolute(artifactDir)) return false;
  try {
    return (
      (await lstat(join(artifactDir, RETIRED_FILE))).isFile() &&
      (await lstat(join(artifactDir, FENCE_FILE))).isFile()
    );
  } catch {
    // Missing or unreadable proof does not authorize retirement.
    return false;
  }
}

export function isPendingLaunchFenceMetadata(name: string): boolean {
  return name === FENCE_FILE || name === RETIRED_FILE;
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
