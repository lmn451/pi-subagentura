import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";

export type RecoveryFileRead =
  | { kind: "ok"; content: string }
  | { kind: "missing" }
  | { kind: "invalid"; reason: "unreadable" | "oversized"; bytes?: number };

/** Read one bounded regular-file snapshot; never wait for a FIFO writer. */
export async function readRecoveryFile(
  path: string,
  maxBytes: number,
): Promise<RecoveryFileRead> {
  let handle: FileHandle;
  try {
    handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "missing" }
      : { kind: "invalid", reason: "unreadable" };
  }
  try {
    const metadata = await handle.stat();
    const { size } = metadata;
    if (!metadata.isFile() || !Number.isSafeInteger(size) || size < 0) {
      return { kind: "invalid", reason: "unreadable" };
    }
    if (size > maxBytes)
      return { kind: "invalid", reason: "oversized", bytes: size };
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        size - offset,
        offset,
      );
      if (bytesRead === 0) return { kind: "invalid", reason: "unreadable" };
      offset += bytesRead;
    }
    const content = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(buffer);
    return { kind: "ok", content };
  } catch {
    return { kind: "invalid", reason: "unreadable" };
  } finally {
    try {
      await handle.close();
    } catch {
      /* The descriptor is no longer used, even if close fails. */
    }
  }
}
