import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { SessionOwnerToken } from "./session-scope";
import type { InteractiveSubagentState } from "./interactive-tmux";
import { debugLog } from "./helpers";
import { parseJsonRecord } from "./json-input";
import {
  appendParentUsage,
  parentUsageEnabled,
  modelUsageFromAssistant,
  type IdentifiedUsageSample,
} from "./parent-usage";

const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const SAFE_ENTRY_ID = /^[A-Za-z0-9._:-]{1,256}$/;
const recoveredTurn = new WeakMap<InteractiveSubagentState, string>();

/** Recover finalized calls when a child process exits before agent_settled. */
export async function recoverClosedChildUsage(
  state: InteractiveSubagentState,
  owner: SessionOwnerToken | undefined,
  turnId: string,
): Promise<boolean> {
  const parentId = state.parentSessionId ?? state.usageParentSessionId;
  if (
    !state.sessionFile ||
    recoveredTurn.get(state) === turnId ||
    !parentUsageEnabled(owner, parentId)
  )
    return true;

  let snapshot: string | undefined;
  try {
    snapshot = await readSnapshot(state.sessionFile);
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? error.code
        : undefined;
    if (code !== "ENOENT" && code !== "ELOOP" && code !== "ENOTDIR") {
      debugLog("warn", "closed_child_usage_unavailable", {
        id: state.id,
        error: String(error),
      });
      return false;
    }
  }
  let samples: IdentifiedUsageSample[] = [];
  try {
    if (snapshot !== undefined) samples = readSamples(snapshot, turnId);
  } catch {
    // A malformed closed transcript cannot establish call identity.
    debugLog("warn", "closed_child_usage_malformed", { id: state.id });
  }
  if (samples.length && !appendParentUsage(owner, parentId, state.id, samples))
    return false;
  recoveredTurn.set(state, turnId);
  return true;
}

async function readSnapshot(file: string): Promise<string | undefined> {
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_SNAPSHOT_BYTES) return undefined;
    const buffer = Buffer.allocUnsafe(stat.size);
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
    return buffer.toString("utf8", 0, offset);
  } finally {
    await handle.close();
  }
}

function readSamples(
  snapshot: string,
  turnId: string,
): IdentifiedUsageSample[] {
  // A closed process can have earlier finalized calls that never reached a
  // checkpoint (for example, after steering). First prove that this transcript
  // ends on the artifact's last user turn, then recover its original calls.
  const lines = snapshot.split("\n");
  lines.pop();
  const header = parseJsonRecord(lines.shift() ?? "null");
  if (
    header?.type !== "session" ||
    typeof header.id !== "string" ||
    !SAFE_ENTRY_ID.test(header.id)
  )
    return [];
  const samples: IdentifiedUsageSample[] = [];
  let lastUserEntryId: string | undefined;
  for (const line of lines) {
    if (!line) continue;
    const entry = parseJsonRecord(line);
    if (
      entry?.type !== "message" ||
      typeof entry.id !== "string" ||
      !SAFE_ENTRY_ID.test(entry.id)
    )
      continue;
    const message = entry.message;
    if (
      message &&
      typeof message === "object" &&
      "role" in message &&
      message.role === "user"
    ) {
      lastUserEntryId = entry.id;
    }
    const sample = modelUsageFromAssistant(message);
    if (sample) samples.push({ ...sample, callId: `${header.id}:${entry.id}` });
  }
  return lastUserEntryId === turnId ? samples : [];
}
