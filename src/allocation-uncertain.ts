import { randomBytes } from "node:crypto";
import { open, rename, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { UnconfirmedPaneAllocationError } from "./multiplexer-contracts";
import { UnconfirmedRexPaneAllocationError } from "./multiplexer-rex";
import {
  hasPendingLaunchFence,
  isRetiredPendingLaunch,
} from "./pending-launch-fence";

const MAX_EVIDENCE_BYTES = 4096;

/** Preserve a route for diagnostics without granting pane authority. */
export async function persistAllocationUncertainty(
  artifactDir: string,
  attemptId: string,
  error: UnconfirmedPaneAllocationError,
): Promise<void> {
  if (
    !/^[a-f0-9]{16}$/.test(attemptId) ||
    basename(artifactDir) !== attemptId ||
    !hasPendingLaunchFence(artifactDir) ||
    isRetiredPendingLaunch(artifactDir)
  ) {
    throw new Error("Allocation uncertainty requires the active launch fence");
  }

  const evidence = {
    schemaVersion: 1,
    attemptId,
    backend: "rex",
    kind: "allocation-uncertain",
    authority: "none",
    ...(error instanceof UnconfirmedRexPaneAllocationError
      ? { candidate: error.candidate }
      : {}),
  };
  const serialized = `${JSON.stringify(evidence)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > MAX_EVIDENCE_BYTES) {
    throw new Error("Allocation uncertainty evidence exceeds size limit");
  }

  const target = join(artifactDir, "allocation-uncertain.json");
  const temporary = join(
    artifactDir,
    `.allocation-uncertain-${randomBytes(8).toString("hex")}.tmp`,
  );
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(serialized, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, target);
    const directory = await open(artifactDir, "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await rm(temporary, { force: true });
  }
}
