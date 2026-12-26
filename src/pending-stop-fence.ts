import { lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export function hasPendingStopFence(artifactDir?: string): boolean {
  if (!artifactDir || !isAbsolute(artifactDir)) return false;
  try {
    lstatSync(join(artifactDir, ".pending-launch-stop"));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}
