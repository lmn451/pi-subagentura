import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { parseJsonRecord } from "./json-input";
import {
  probeLiveMuxTargetAsync,
  type LiveMuxTarget,
} from "./multiplexer-live-probes";
import { readProcessContextAsync } from "./multiplexer-process-context";

const FILE = ".interactive-child-process.json";
const MAX_PROOF_BYTES = 256;
const MAX_PROC_STAT_BYTES = 4096;
const BOOT_ID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const BIRTH_ID_PATTERN = new RegExp(
  `^${BOOT_ID_PATTERN.source.slice(1, -1)}:[0-9]+$`,
);

/** Parse Linux /proc stat field 22, accounting for spaces and ')' in comm. */
export function parseLinuxProcessStartTicks(
  stat: string,
  expectedPid: number,
): string | undefined {
  if (Buffer.byteLength(stat, "utf8") > MAX_PROC_STAT_BYTES) return undefined;
  const prefix = `${expectedPid} (`;
  if (!stat.startsWith(prefix)) return undefined;
  const commandEnd = stat.lastIndexOf(")");
  if (commandEnd < prefix.length) return undefined;
  const fields = stat
    .slice(commandEnd + 1)
    .trim()
    .split(/\s+/);
  const startTicks = fields[19];
  return startTicks && /^\d+$/.test(startTicks) ? startTicks : undefined;
}

function readLinuxProcessBirthId(pid: number): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const startTicks = parseLinuxProcessStartTicks(stat, pid);
    const bootId = readFileSync(
      "/proc/sys/kernel/random/boot_id",
      "utf8",
    ).trim();
    return startTicks && BOOT_ID_PATTERN.test(bootId)
      ? `${bootId}:${startTicks}`
      : undefined;
  } catch {
    // Unsupported, inaccessible, or vanished processes have no usable proof.
    return undefined;
  }
}

/** Publish a Linux process-instance hint only after consuming child authority. */
export function recordInteractiveChildProcess(artifactDir: string): void {
  const birthId = readLinuxProcessBirthId(process.pid);
  if (!birthId) return;
  try {
    writeFileSync(
      join(artifactDir, FILE),
      JSON.stringify({ pid: process.pid, birthId }),
      { flag: "wx", mode: 0o600 },
    );
  } catch {
    // Missing proof limits lineage actions, not the child's startup.
  }
}

function readProcessProof(artifactDir: string) {
  const fd = openSync(
    join(artifactDir, FILE),
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      (info.mode & 0o077) !== 0 ||
      info.size > MAX_PROOF_BYTES ||
      (process.getuid && info.uid !== process.getuid())
    )
      return undefined;
    const bytes = Buffer.alloc(MAX_PROOF_BYTES + 1);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    if (count !== info.size) return undefined;
    const proof = parseJsonRecord(bytes.subarray(0, count).toString("utf8"));
    const pid = proof?.pid;
    const birthId = proof?.birthId;
    return typeof pid === "number" &&
      Number.isSafeInteger(pid) &&
      pid > 0 &&
      typeof birthId === "string" &&
      BIRTH_ID_PATTERN.test(birthId)
      ? { pid, birthId }
      : undefined;
  } finally {
    closeSync(fd);
  }
}

/** Re-read process birth immediately before a guarded supervisor mutation. */
export function isInteractiveChildProcessCurrent(artifactDir: string): boolean {
  try {
    const proof = readProcessProof(artifactDir);
    return !!proof && readLinuxProcessBirthId(proof.pid) === proof.birthId;
  } catch {
    return false;
  }
}

export async function verifyInteractiveChildPane(
  artifactDir: string,
  target: LiveMuxTarget,
): Promise<boolean> {
  // A selector without its server route is not proof of pane identity.
  if (!(target.mux === "herdr" ? target.session : target.server)) return false;
  try {
    const proof = readProcessProof(artifactDir);
    if (!proof || readLinuxProcessBirthId(proof.pid) !== proof.birthId)
      return false;
    const context = await readProcessContextAsync(proof.pid, "ancestry");
    if (
      !context ||
      (await probeLiveMuxTargetAsync(target, context)).kind !== "match"
    )
      return false;
    return readLinuxProcessBirthId(proof.pid) === proof.birthId;
  } catch {
    // Incomplete kernel or mux evidence denies the lineage action.
    return false;
  }
}
