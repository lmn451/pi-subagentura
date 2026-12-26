import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import {
  MAX_OUTPUT_SNAPSHOT_BYTES,
  type CompletionEvent,
  type SubagentArtifact,
} from "./artifact";
import { ARTIFACT_READ_FLAGS } from "./artifact-event-reader";
import type { ArtifactReadValue } from "./artifact-read-model";

const unavailable = {
  kind: "error",
  error: {
    code: "output_unavailable",
    message: "Output could not be read safely",
  },
} as const satisfies ArtifactReadValue;

function tooLarge(bytes: number): ArtifactReadValue {
  return {
    kind: "error",
    error: {
      code: "output_too_large",
      bytes,
      maxBytes: MAX_OUTPUT_SNAPSHOT_BYTES,
    },
  };
}

function sameStagingFile(before: Stats, after: Stats): boolean {
  return (
    after.isFile() &&
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.mtimeMs === after.mtimeMs
  );
}

function unavailableOutput(error: unknown): ArtifactReadValue {
  return (error as NodeJS.ErrnoException).code === "ENOENT"
    ? { kind: "missing" }
    : unavailable;
}

async function readOutputFile(
  path: string,
  expected?: { bytes: number; sha256: string },
  staging?: Stats,
): Promise<ArtifactReadValue> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, ARTIFACT_READ_FLAGS);
    const stat = await handle.stat();
    if (!stat.isFile() || !Number.isSafeInteger(stat.size) || stat.size < 0) {
      return unavailable;
    }
    if (staging && !sameStagingFile(staging, stat)) return { kind: "missing" };
    if (stat.size > MAX_OUTPUT_SNAPSHOT_BYTES) return tooLarge(stat.size);
    if (expected && stat.size !== expected.bytes) return unavailable;
    // Probe one extra byte for growth without increasing the accepted cap.
    const buffer = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        buffer.length - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_OUTPUT_SNAPSHOT_BYTES) return tooLarge(offset);
    if (offset > stat.size) return unavailable;
    const content = buffer.subarray(0, offset);
    if (
      expected &&
      (offset !== expected.bytes ||
        createHash("sha256").update(content).digest("hex") !==
          expected.sha256.toLowerCase())
    ) {
      return unavailable;
    }
    // Do not return a detached descriptor after an atomic staging reset.
    if (staging && !sameStagingFile(stat, await lstat(path))) {
      return { kind: "missing" };
    }
    return { kind: "content", content: content.toString("utf8") };
  } catch (error) {
    return unavailableOutput(error);
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // A close failure does not invalidate already verified content.
      }
    }
  }
}

export async function readStagingArtifactOutput(
  artifact: SubagentArtifact,
): Promise<ArtifactReadValue> {
  try {
    const staging = await lstat(artifact.outputFile);
    if (!staging.isFile()) return unavailable;
    return readOutputFile(artifact.outputFile, undefined, staging);
  } catch (error) {
    return unavailableOutput(error);
  }
}

/** Read only the immutable file named by this exact selected event. */
export async function readArtifactCompletionSnapshot(
  artifact: SubagentArtifact,
  event: CompletionEvent | undefined,
): Promise<string | null> {
  const expected = event?.output;
  if (
    !event ||
    !expected ||
    !/^[A-Za-z0-9._:-]+$/.test(event.eventId) ||
    expected.bytes > MAX_OUTPUT_SNAPSHOT_BYTES
  )
    return null;
  const basename = `${event.eventId}.md`;
  const path = join(artifact.dir, "outputs", basename);
  if (expected.path !== path) return null;
  try {
    const root = await realpath(artifact.dir);
    // Do not follow redirects at either the output directory or final file.
    if ((await realpath(path)) !== join(root, "outputs", basename)) return null;
    const result = await readOutputFile(path, expected);
    return result.kind === "content" ? result.content : null;
  } catch {
    // Missing or unsafe immutable snapshots are unavailable, never staging.
    return null;
  }
}
