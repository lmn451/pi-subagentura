import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  isCurrentChildArtifactOwnership,
  type ChildArtifactOwnership,
} from "./child-artifact-ownership";
import { debugLog } from "./helpers";
import { assistantModelIdentity } from "./launch-model";
import {
  MAX_ACTIVE_TOOL_ID_LENGTH,
  MAX_ACTIVE_TOOL_RECORDS,
  MAX_ACTIVE_TURN_BYTES,
  MAX_TOOL_NAME_LENGTH,
  MAX_TURN_ID_LENGTH,
  appendCompletionEvent,
  appendEvent,
  artifactPath,
  newEventId,
  writeOutput,
  type SubagentEventV2,
} from "./artifact";
import { parseJsonValue } from "./json-input";

interface ActiveTool {
  name: string;
  callId?: string;
  startedAt: number;
}

interface ActiveTurn {
  turnId: string;
  startedAt: number;
  started: boolean;
  previousUserEntryId?: string;
  activeTools?: ActiveTool[];
  lastTool?: string;
}

let latestAgentMessages: unknown[] = [];
export interface ChildModelEvidence {
  requested?: { provider: string; id: string };
  actual?: { provider: string; id: string };
  status: "verified" | "mismatch" | "unverified";
}
let childModelEvidence: ChildModelEvidence = { status: "unverified" };
function validModelIdentity(
  value: unknown,
): value is { provider: string; id: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return [candidate.provider, candidate.id].every(
    (part) =>
      typeof part === "string" &&
      part.length > 0 &&
      part.length <= 256 &&
      !/[\x00-\x1f\x7f]/.test(part),
  );
}

function parseModelEvidence(value: unknown): ChildModelEvidence | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const candidate = value as Record<string, unknown>;
  if (
    !["verified", "mismatch", "unverified"].includes(String(candidate.status))
  )
    return undefined;
  if (
    candidate.requested !== undefined &&
    !validModelIdentity(candidate.requested)
  )
    return undefined;
  if (candidate.actual !== undefined && !validModelIdentity(candidate.actual))
    return undefined;
  if (candidate.status === "unverified" && candidate.actual !== undefined)
    return undefined;
  if (candidate.status !== "unverified" && candidate.actual === undefined)
    return undefined;
  if (candidate.status === "mismatch" && candidate.requested === undefined)
    return undefined;
  return {
    status: candidate.status as ChildModelEvidence["status"],
    ...(candidate.requested === undefined
      ? {}
      : { requested: candidate.requested }),
    ...(candidate.actual === undefined ? {} : { actual: candidate.actual }),
  };
}

export function readChildModelEvidence(
  artifactDir?: string,
): ChildModelEvidence {
  if (artifactDir) {
    let fd: number | undefined;
    try {
      fd = openSync(
        join(artifactDir, "model-evidence.json"),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      const metadata = fstatSync(fd);
      if (!metadata.isFile() || metadata.size > 4096)
        return { status: "unverified" };
      const buffer = Buffer.alloc(metadata.size);
      let offset = 0;
      while (offset < metadata.size) {
        const count = readSync(
          fd,
          buffer,
          offset,
          metadata.size - offset,
          offset,
        );
        if (count <= 0) return { status: "unverified" };
        offset += count;
      }
      return (
        parseModelEvidence(parseJsonValue(buffer.toString("utf8"))) ?? {
          status: "unverified",
        }
      );
    } catch {
      return { status: "unverified" };
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          /* The bounded evidence read is already complete. */
        }
      }
    }
  }
  return parseModelEvidence(childModelEvidence) ?? { status: "unverified" };
}

function getArtifact(ownership: ChildArtifactOwnership) {
  if (!isCurrentChildArtifactOwnership(ownership)) {
    throw new Error(
      "Child protocol requires validated one-use child artifact ownership",
    );
  }
  return artifactPath(
    dirname(ownership.artifactDir),
    basename(ownership.artifactDir),
  );
}

function artifactFromEnvironment() {
  const dir = process.env.ARTIFACT_DIR;
  if (!dir) throw new Error("PI_SUBAGENTURA_CHILD requires ARTIFACT_DIR");
  return artifactPath(dirname(dir), basename(dir));
}

function activeTurnPath(art: ReturnType<typeof artifactPath>): string {
  return join(art.dir, "active-turn.json");
}

const SAFE_METADATA_PATTERN = /^[A-Za-z0-9._:-]+$/;

function boundedMetadataIdentifier(
  value: unknown,
  maxLength: number,
): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLength &&
    SAFE_METADATA_PATTERN.test(value)
    ? value
    : undefined;
}

function normalizeActiveTool(value: unknown): ActiveTool | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const candidate = value as Record<string, unknown>;
  const name = boundedMetadataIdentifier(candidate.name, MAX_TOOL_NAME_LENGTH);
  const startedAt = candidate.startedAt;
  if (
    !name ||
    typeof startedAt !== "number" ||
    !Number.isSafeInteger(startedAt) ||
    startedAt < 0
  ) {
    return null;
  }
  const callId = boundedMetadataIdentifier(
    candidate.callId,
    MAX_ACTIVE_TOOL_ID_LENGTH,
  );
  return {
    name,
    ...(callId ? { callId } : {}),
    startedAt,
  };
}

function normalizeActiveTools(value: unknown): ActiveTool[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(-MAX_ACTIVE_TOOL_RECORDS)
    .map(normalizeActiveTool)
    .filter((tool): tool is ActiveTool => tool !== null);
}

function normalizeActiveTurn(value: unknown): ActiveTurn | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const candidate = value as Record<string, unknown>;
  const turnId = boundedMetadataIdentifier(
    candidate.turnId,
    MAX_TURN_ID_LENGTH,
  );
  if (!turnId) return null;
  const startedAt = candidate.startedAt;
  return {
    turnId,
    startedAt:
      typeof startedAt === "number" &&
      Number.isSafeInteger(startedAt) &&
      startedAt >= 0
        ? startedAt
        : Date.now(),
    started: candidate.started === true,
    ...(boundedMetadataIdentifier(
      candidate.previousUserEntryId,
      MAX_TURN_ID_LENGTH,
    )
      ? {
          previousUserEntryId: boundedMetadataIdentifier(
            candidate.previousUserEntryId,
            MAX_TURN_ID_LENGTH,
          ),
        }
      : {}),
    activeTools: normalizeActiveTools(candidate.activeTools),
    ...(boundedMetadataIdentifier(candidate.lastTool, MAX_TOOL_NAME_LENGTH)
      ? {
          lastTool: boundedMetadataIdentifier(
            candidate.lastTool,
            MAX_TOOL_NAME_LENGTH,
          ),
        }
      : {}),
  };
}

function writeActiveTurn(
  turn: ActiveTurn,
  art: ReturnType<typeof artifactPath>,
): void {
  const normalized = normalizeActiveTurn(turn);
  if (!normalized) return;
  const content = JSON.stringify(normalized);
  if (Buffer.byteLength(content, "utf8") > MAX_ACTIVE_TURN_BYTES) return;
  const file = activeTurnPath(art);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + ".tmp";
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, file);
}

export function readActiveTurn(
  art: ReturnType<typeof artifactPath> = artifactFromEnvironment(),
): ActiveTurn | null {
  let fd: number | undefined;
  try {
    fd = openSync(
      activeTurnPath(art),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const metadata = fstatSync(fd);
    if (!metadata.isFile() || metadata.size > MAX_ACTIVE_TURN_BYTES) {
      return null;
    }
    const buffer = Buffer.alloc(metadata.size);
    let offset = 0;
    while (offset < metadata.size) {
      const bytesRead = readSync(
        fd,
        buffer,
        offset,
        metadata.size - offset,
        offset,
      );
      if (bytesRead <= 0) return null;
      offset += bytesRead;
    }
    return normalizeActiveTurn(parseJsonValue(buffer.toString("utf8")));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* bounded diagnostic metadata is no longer usable */
      }
    }
  }
}

function latestUserEntryId(ctx: any): string | undefined {
  const entries =
    ctx.sessionManager?.getEntries?.() ??
    ctx.sessionManager?.getBranch?.() ??
    [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.type === "message" && entry.message?.role === "user") {
      return String(entry.id);
    }
  }
  return undefined;
}

function lastActiveToolIndex(
  tools: readonly ActiveTool[],
  name: string | undefined,
  callId: string | undefined,
): number {
  if (callId) {
    for (let index = tools.length - 1; index >= 0; index--) {
      if (tools[index]?.callId === callId) return index;
    }
  }
  if (name) {
    for (let index = tools.length - 1; index >= 0; index--) {
      if (tools[index]?.name === name) return index;
    }
  }
  return -1;
}

function updateActiveToolMetadata(
  art: ReturnType<typeof getArtifact>,
  active: ActiveTurn,
  phase: "start" | "end",
  event: { toolName?: string; toolCallId?: string },
  timestamp: number,
): void {
  const name = boundedMetadataIdentifier(event.toolName, MAX_TOOL_NAME_LENGTH);
  const callId = boundedMetadataIdentifier(
    event.toolCallId,
    MAX_ACTIVE_TOOL_ID_LENGTH,
  );
  const tools = [...(active.activeTools ?? [])];
  const existingIndex = lastActiveToolIndex(tools, name, callId);
  if (phase === "start") {
    if (!name) return;
    if (existingIndex >= 0) tools.splice(existingIndex, 1);
    tools.push({ name, ...(callId ? { callId } : {}), startedAt: timestamp });
    if (tools.length > MAX_ACTIVE_TOOL_RECORDS) {
      tools.splice(0, tools.length - MAX_ACTIVE_TOOL_RECORDS);
    }
  } else if (existingIndex >= 0) {
    tools.splice(existingIndex, 1);
  }
  active.activeTools = tools;
  if (phase === "start" && name) active.lastTool = name;
  writeActiveTurn(active, art);
}

function appendActivity(
  art: ReturnType<typeof getArtifact>,
  phase: "start" | "end",
  event: { toolName?: string; toolCallId?: string; isError?: boolean },
): void {
  const active = readActiveTurn(art);
  if (!active) return;
  const timestamp = Date.now();
  if (phase === "start") {
    updateActiveToolMetadata(art, active, phase, event, timestamp);
  }
  const activity: SubagentEventV2 = {
    version: 2,
    eventId: newEventId(),
    turnId: active.turnId,
    ts: timestamp,
    type: "tool_activity",
    status: "running",
    phase,
    tool: event.toolName,
    summary:
      phase === "end" && event.isError
        ? `${event.toolName ?? "tool"} failed`
        : event.toolName,
  };
  appendEvent(art, activity);
  if (phase === "end") {
    updateActiveToolMetadata(art, active, phase, event, timestamp);
  }
}

export function registerChildProtocol(
  pi: ExtensionAPI,
  ownership: ChildArtifactOwnership,
): void {
  const art = getArtifact(ownership);
  pi.registerFlag("subagentura-pin-model", {
    description: "Verify the requested model before the first child prompt",
    type: "boolean",
    default: false,
  });
  const expectedModel = process.env.PI_SUBAGENTURA_EXPECTED_MODEL;
  const separator = expectedModel?.indexOf("/") ?? -1;
  const requested =
    expectedModel && separator > 0
      ? {
          provider: expectedModel.slice(0, separator),
          id: expectedModel.slice(separator + 1),
        }
      : undefined;
  const hasModelPin = (): boolean =>
    pi.getFlag("subagentura-pin-model") === true;
  const persistModelEvidence = (): void => {
    const path = join(art.dir, "model-evidence.json");
    const temporary = `${path}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(childModelEvidence), {
        mode: 0o600,
      });
      renameSync(temporary, path);
    } catch {
      /* Evidence remains unverified if the child cannot persist it. */
    }
  };
  const abortWrongModel = (reason: string): never => {
    try {
      appendCompletionEvent(art, {
        turnId: "process",
        outcome: "error",
        source: "explicit",
        exitCode: 1,
        message: reason,
        errorMessage: reason,
      });
    } finally {
      // Pi logs hook exceptions and continues. Even failed reporting must stop launch.
      process.exit(1);
    }
  };
  const verifyModel = (
    model: unknown,
    registry: { find: (provider: string, id: string) => unknown } | undefined,
  ): void => {
    if (!hasModelPin()) return;
    if (!validModelIdentity(requested)) {
      childModelEvidence = { status: "unverified" };
      persistModelEvidence();
      return abortWrongModel(
        "Pinned child launch is missing a valid requested model identity.",
      );
    }
    const selected = model as { provider?: unknown; id?: unknown } | undefined;
    let registeredExactly: boolean;
    try {
      const registered = registry?.find(requested.provider, requested.id) as
        | { provider?: unknown; id?: unknown }
        | undefined;
      registeredExactly =
        registered?.provider === requested.provider &&
        registered.id === requested.id;
    } catch {
      return abortWrongModel(
        "Cannot verify the requested child model in the registry.",
      );
    }
    if (!registeredExactly) {
      childModelEvidence = { requested, status: "unverified" };
      persistModelEvidence();
      return abortWrongModel(
        `Requested child model ${expectedModel} is not exactly registered.`,
      );
    }
    if (
      typeof selected?.provider !== "string" ||
      typeof selected.id !== "string"
    ) {
      childModelEvidence = { requested, status: "unverified" };
      persistModelEvidence();
      return abortWrongModel(
        "Cannot verify the selected child model at startup.",
      );
    }
    const matches =
      requested.provider === selected.provider && requested.id === selected.id;
    childModelEvidence = { requested, status: "unverified" };
    persistModelEvidence();
    if (!matches)
      return abortWrongModel(
        `Selected child model ${selected.provider}/${selected.id} does not match requested ${expectedModel}.`,
      );
  };
  let startupAgentStarted = false;
  let firstTurnModelChecked = false;
  let deferredBind: ReturnType<typeof setTimeout> | undefined;
  const cancelDeferredBind = () => {
    clearTimeout(deferredBind);
    deferredBind = undefined;
  };

  pi.on("session_shutdown", cancelDeferredBind);
  pi.on("session_start", (event, ctx) => {
    if (event.reason === "startup") verifyModel(ctx.model, ctx.modelRegistry);
    const model = ctx.model;
    if (event.reason !== "startup" || !model) return;
    void ctx.modelRegistry
      .getApiKeyAndHeaders(model)
      .then((auth) => {
        if (startupAgentStarted) return;
        const registry = ctx.modelRegistry as typeof ctx.modelRegistry & {
          getRegisteredNativeProvider?: (provider: string) => unknown;
        };
        const isNativeProvider = Boolean(
          registry.getRegisteredNativeProvider?.(model.provider),
        );
        // Legacy fallbacks can expose undefined auth fields, so require
        // actual request config before trusting a stale auth-status snapshot.
        const requestAuth = auth as typeof auth & {
          baseUrl?: string;
        };
        const hasResolvedRequestConfig =
          auth.ok &&
          Boolean(
            auth.apiKey ||
            requestAuth.baseUrl ||
            Object.keys(auth.headers ?? {}).length ||
            Object.keys(auth.env ?? {}).length,
          );
        const missingLegacyAuth =
          !isNativeProvider &&
          typeof registry.hasConfiguredAuth === "function" &&
          !registry.hasConfiguredAuth(model) &&
          !hasResolvedRequestConfig;
        if (auth.ok && !missingLegacyAuth) return;
        if (!auth.ok) {
          const missingAuthError =
            missingLegacyAuth ||
            /\bno\s+(?:api key|credentials?)\s+(?:found|configured|set|provided|available|present)\b/i.test(
              auth.error,
            ) ||
            /\b(?:missing|required)\s+(?:api key|credentials?|authentication|auth)\b/i.test(
              auth.error,
            ) ||
            /\b(?:api key|credentials?)(?:\s+(?:is|are|was|were))?\s+(?:missing|not found|not configured|not provided|not set|unset|required)\b/i.test(
              auth.error,
            ) ||
            /\b(?:authentication|auth)(?:\s+(?:is|are|was|were))?\s+(?:missing|not configured|not provided|required)\b/i.test(
              auth.error,
            ) ||
            /\bno\s+(?:authentication|auth)\s+(?:configured|available|provided|set)\b/i.test(
              auth.error,
            );
          if (!missingAuthError) {
            debugLog("warn", "child_startup_auth_resolution_unavailable");
            return;
          }
        }
        const message = "Selected model has no configured authentication.";
        appendCompletionEvent(art, {
          turnId: "process",
          outcome: "error",
          source: "explicit",
          exitCode: 1,
          message,
          errorMessage: message,
        });
      })
      .catch(() => {
        debugLog("warn", "child_startup_auth_check_failed");
      });
  });
  const startPersistedTurn = (
    turnId: string,
    timestamp: number,
    previousUserEntryId?: string,
  ): ActiveTurn => {
    const turn: ActiveTurn = {
      turnId,
      startedAt: timestamp,
      started: true,
      previousUserEntryId,
    };
    latestAgentMessages = [];
    writeOutput(art, "");
    writeActiveTurn(turn, art);
    appendEvent(art, {
      version: 2,
      eventId: newEventId(),
      turnId: turn.turnId,
      ts: turn.startedAt,
      type: "turn_started",
      status: "running",
    });
    return turn;
  };
  const bindPersistedTurn = (
    ctx: any,
    timestamp: number,
  ): ActiveTurn | null => {
    const active = readActiveTurn(art);
    if (!active) return null;
    const persistedId = latestUserEntryId(ctx);
    if (active.started) {
      if (!persistedId || persistedId === active.turnId) return active;
      // Pi handles Enter during streaming as a steering message inside the
      // existing agent run, so it emits no before_agent_start. The persisted
      // user entry is the authoritative boundary for that new child turn.
      return startPersistedTurn(persistedId, timestamp, active.turnId);
    }
    if (!persistedId || persistedId === active.previousUserEntryId) {
      return active;
    }
    return startPersistedTurn(
      persistedId,
      timestamp,
      active.previousUserEntryId,
    );
  };
  pi.on("before_agent_start", (_event, ctx) => {
    cancelDeferredBind();
    startupAgentStarted = true;
    const turn: ActiveTurn = {
      turnId: `turn-${newEventId()}`,
      startedAt: Date.now(),
      started: false,
      previousUserEntryId: latestUserEntryId(ctx),
    };
    latestAgentMessages = [];
    writeOutput(art, "");
    writeActiveTurn(turn, art);
  });

  pi.on("turn_start", (event, ctx) => {
    cancelDeferredBind();
    if (!firstTurnModelChecked) {
      verifyModel(ctx.model, ctx.modelRegistry);
      firstTurnModelChecked = true;
    }
    bindPersistedTurn(ctx, event.timestamp);
    deferredBind = setTimeout(() => {
      deferredBind = undefined;
      bindPersistedTurn(ctx, event.timestamp);
    }, 0);
    deferredBind.unref();
  });
  // The first turn_start can precede persistence of the user message.
  // before_provider_request is the earliest guaranteed pre-model fallback.
  pi.on("before_provider_request", (_event, ctx) => {
    bindPersistedTurn(ctx, Date.now());
  });

  pi.on("tool_execution_start", (event, ctx) => {
    bindPersistedTurn(ctx, Date.now());
    appendActivity(art, "start", event);
  });
  pi.on("tool_execution_end", (event, ctx) => {
    bindPersistedTurn(ctx, Date.now());
    appendActivity(art, "end", event);
  });
  pi.on("agent_end", (event, ctx) => {
    bindPersistedTurn(ctx, Date.now());
    latestAgentMessages = [...event.messages];
    const identity = [...event.messages]
      .reverse()
      .map(assistantModelIdentity)
      .find(Boolean);
    if (identity) {
      const separator = identity.indexOf("/");
      const expected = hasModelPin() ? requested : undefined;
      childModelEvidence = {
        ...(expected === undefined ? {} : { requested: expected }),
        actual: {
          provider: identity.slice(0, separator),
          id: identity.slice(separator + 1),
        },
        status:
          expected && identity !== expectedModel ? "mismatch" : "verified",
      };
      persistModelEvidence();
    }
  });
  pi.on("agent_settled", (_event, ctx) => {
    // Print mode can invalidate ctx before the deferred bind gets to run.
    cancelDeferredBind();
    const active = bindPersistedTurn(ctx, Date.now());
    if (!active) return;
    const assistant = [...latestAgentMessages]
      .reverse()
      .find((message: any) => message?.role === "assistant") as any;
    const stopReason = assistant?.stopReason;
    const errorMessage =
      typeof assistant?.errorMessage === "string"
        ? assistant.errorMessage
        : undefined;
    const failed =
      Boolean(errorMessage) ||
      assistant?.stopReason === "error" ||
      assistant?.stopReason === "aborted";
    appendCompletionEvent(art, {
      turnId: active.turnId,
      outcome: failed ? "error" : "done",
      source: "agent_settled",
      exitCode: failed ? 1 : 0,
      errorMessage,
      message: errorMessage,
      agentStopReason:
        stopReason === "error" || stopReason === "aborted"
          ? stopReason
          : undefined,
    });
    const settled = readActiveTurn(art);
    if (settled?.turnId === active.turnId) {
      settled.activeTools = [];
      writeActiveTurn(settled, art);
    }
  });
}
