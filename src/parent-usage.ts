import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { debugLog } from "./helpers";
import {
  resolveLiveSessionScope,
  sessionIdForOwner,
  type SessionOwnerToken,
} from "./session-scope";

const KIND = "subagent";

export interface ModelUsageSample {
  provider: string;
  model: string;
  usage: Usage;
}

// Pi 1.8 introduces the extension method, not the underlying Usage shape.
type AppendUsage = (
  record: ModelUsageSample & { kind: string; note: string },
) => void;

function getAppender(pi: ExtensionAPI): AppendUsage | undefined {
  const { appendUsage } = pi as ExtensionAPI & { appendUsage?: AppendUsage };
  return typeof appendUsage === "function" ? appendUsage : undefined;
}

export function parentUsageEnabled(
  owner: SessionOwnerToken | undefined,
  parentSessionId: string | undefined,
): boolean {
  const scope = resolveLiveSessionScope(owner);
  return (
    !!scope &&
    !!parentSessionId &&
    sessionIdForOwner(owner) === parentSessionId &&
    !!getAppender(scope.pi)
  );
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function quantity(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function parseCost(value: unknown): Usage["cost"] | undefined {
  const { input, output, cacheRead, cacheWrite, total, totalFromProvider } =
    record(value) ?? {};
  if (
    !quantity(input) ||
    !quantity(output) ||
    !quantity(cacheRead) ||
    !quantity(cacheWrite) ||
    !quantity(total)
  )
    return undefined;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total,
    ...(typeof totalFromProvider === "boolean" ? { totalFromProvider } : {}),
  };
}

function parseUsage(value: unknown): Usage | undefined {
  const {
    input,
    output,
    cacheRead,
    cacheWrite,
    cacheWrite1h,
    reasoning,
    imageOutput,
    totalTokens,
    cost,
  } = record(value) ?? {};
  const costs = parseCost(cost);
  if (
    !quantity(input) ||
    !quantity(output) ||
    !quantity(cacheRead) ||
    !quantity(cacheWrite) ||
    !quantity(totalTokens) ||
    !costs ||
    input + output + cacheRead + cacheWrite + totalTokens + costs.total === 0
  )
    return undefined;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    cost: costs,
    ...(quantity(cacheWrite1h) ? { cacheWrite1h } : {}),
    ...(quantity(reasoning) ? { reasoning } : {}),
    ...(quantity(imageOutput) ? { imageOutput } : {}),
  };
}

export function modelUsageFromAssistant(
  message: unknown,
): ModelUsageSample | undefined {
  const sample = record(message);
  if (sample?.role !== "assistant") return undefined;
  return parseModelUsageSample(sample);
}

export function parseModelUsageSample(
  value: unknown,
): ModelUsageSample | undefined {
  const { provider, model, usage: rawUsage } = record(value) ?? {};
  if (
    typeof provider !== "string" ||
    !provider.trim() ||
    provider.length > 256 ||
    typeof model !== "string" ||
    !model.trim() ||
    model.length > 512
  )
    return undefined;
  const usage = parseUsage(rawUsage);
  return usage ? { provider, model, usage } : undefined;
}

export interface IdentifiedUsageSample extends ModelUsageSample {
  callId: string;
}

/** Credit only the exact live parent and use its native records as receipts. */
export function createParentUsageWriter(
  owner: SessionOwnerToken | undefined,
  parentSessionId: string | undefined,
  sourceId: string,
) {
  const prefix = `pi-subagentura:${sourceId}:`;
  let credited: Set<string> | undefined;
  return (samples: Iterable<IdentifiedUsageSample>): boolean => {
    const scope = resolveLiveSessionScope(owner);
    if (
      !scope ||
      !parentSessionId ||
      sessionIdForOwner(owner) !== parentSessionId
    )
      return true;
    const appendUsage = getAppender(scope.pi);
    if (!appendUsage || !scope.sessionManager?.getEntries) return true;
    try {
      credited ??= new Set(
        scope.sessionManager
          .getEntries()
          .flatMap((entry) =>
            entry.type === "usage" &&
            entry.kind === KIND &&
            entry.note?.startsWith(prefix)
              ? [entry.note]
              : [],
          ),
      );
      for (const { callId, ...sample } of samples) {
        const note = `${prefix}${callId}`;
        if (credited.has(note)) continue;
        if (sessionIdForOwner(owner) !== parentSessionId) return true;
        appendUsage.call(scope.pi, { kind: KIND, note, ...sample });
        credited.add(note);
      }
      return true;
    } catch (error) {
      credited = undefined;
      debugLog("warn", "parent_usage_append_failed", {
        sourceId,
        error: String(error),
      });
      return false;
    }
  };
}

export function appendParentUsage(
  owner: SessionOwnerToken | undefined,
  parentSessionId: string | undefined,
  sourceId: string,
  samples: Iterable<IdentifiedUsageSample>,
): boolean {
  return createParentUsageWriter(owner, parentSessionId, sourceId)(samples);
}

export function* assistantEntryUsage(
  getEntries: () => Iterable<{ type: string; id: string; message?: unknown }>,
): Iterable<IdentifiedUsageSample> {
  for (const entry of getEntries()) {
    if (entry.type !== "message") continue;
    const sample = modelUsageFromAssistant(entry.message);
    if (sample) yield { callId: entry.id, ...sample };
  }
}
