import { createHash, randomUUID } from "node:crypto";
import { MAX_MANIFEST_RECORDS } from "./completion-contracts";
import type { InteractiveSubagentState } from "./interactive-tmux";
import type { SessionScope } from "./session-scope";

export const SPLIT_REQUEST_UNVERIFIED =
  "Cannot verify one current user request for split planning. Retrieve and report the results, but do not dispatch. Ask the user which work to continue and whether a specific recipient is required.";

interface Origin {
  id: string;
  calls: number;
  ownerConstraint?: string;
  parts: Map<string, string>;
}

// A new planning turn shares only the originating request's constraints and
// budget. Neither decisions nor recipient probes survive a wake.
export interface SplitRequest {
  origin: Origin;
}

interface Wake {
  latestUserId?: string;
  request?: SplitRequest;
}

interface Handoff {
  runtime: WeakRef<InteractiveSubagentState>;
  origin: Origin;
  accepted: boolean;
}

interface RequestState {
  generation: number;
  human?: SplitRequest;
  wake?: Wake;
  pending: Map<string, Handoff>;
  deliveries: Map<string, Handoff>;
}

// The process-wide artifact poller can run in a different Pi module graph.
const globals = globalThis as typeof globalThis & {
  __piSubagenturaSplitRequests?: WeakMap<SessionScope, RequestState>;
};
const requests = (globals.__piSubagenturaSplitRequests ??= new WeakMap<
  SessionScope,
  RequestState
>());

function stateFor(scope: SessionScope): RequestState {
  let state = requests.get(scope);
  if (state?.generation !== scope.generation) {
    state = {
      generation: scope.generation,
      pending: new Map(),
      deliveries: new Map(),
    };
    requests.set(scope, state);
  }
  return state;
}

function userEntry(entry: unknown): entry is { id: unknown } {
  return (
    !!entry &&
    typeof entry === "object" &&
    "type" in entry &&
    entry.type === "message" &&
    "message" in entry &&
    !!entry.message &&
    typeof entry.message === "object" &&
    "role" in entry.message &&
    entry.message.role === "user"
  );
}

function latestUserId(branch: readonly unknown[]) {
  const entry = branch.findLast(userEntry);
  if (typeof entry?.id === "string" && entry.id) return entry.id;
}

export function latestSplitRequest(
  scope: SessionScope,
  branch: readonly unknown[],
) {
  const state = stateFor(scope);
  const id = latestUserId(branch);
  if (!id) return;
  const wake = state.wake;
  if (wake) {
    const onBranch = (id: string) =>
      branch.some((entry) => userEntry(entry) && entry.id === id);
    if (!wake.latestUserId || !onBranch(wake.latestUserId)) return;
    if (wake.latestUserId === id) {
      return wake.request && onBranch(wake.request.origin.id)
        ? wake.request
        : undefined;
    }
    // Pi can persist steering input without another before_agent_start.
    state.wake = undefined;
  }
  if (state.human?.origin.id !== id)
    state.human = { origin: { id, calls: 0, parts: new Map() } };
  return state.human;
}

function remember(map: Map<string, Handoff>, key: string, handoff: Handoff) {
  map.set(key, handoff);
  if (map.size > MAX_MANIFEST_RECORDS) {
    const first = map.keys().next();
    if (!first.done) map.delete(first.value);
  }
}

// Nonce makes identical sends distinct. Compare the complete payload, not a
// model-visible suffix that could survive edits or merged steering messages.
export function splitHandoffDigest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

export function splitHandoffOrigin(scope: SessionScope, request: SplitRequest) {
  const state = stateFor(scope);
  let digest: string | undefined;
  let handoff: Handoff | undefined;
  return {
    prepare(prompt: string, paste = false) {
      const text = `${prompt}\n\n[pi-split-handoff:${randomUUID()}]`;
      // Match Pi's submitted text without expanding the bounded mux payload.
      const submitted = paste
        ? text.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").trim()
        : text;
      digest = splitHandoffDigest(submitted);
      return text;
    },
    reserve(child: InteractiveSubagentState) {
      if (!digest) return;
      handoff = {
        runtime: new WeakRef(child),
        origin: request.origin,
        accepted: false,
      };
      remember(state.pending, digest, handoff);
    },
    settle(sent: boolean) {
      // SSH can mirror a turn before the send acknowledgement arrives.
      if (!handoff || !digest) return;
      if (sent) handoff.accepted = true;
      else state.pending.delete(digest);
    },
  };
}

export function bindSplitTurn(
  scope: SessionScope,
  child: InteractiveSubagentState,
  digest: string,
  deliveryId: string,
) {
  const state = stateFor(scope);
  const handoff = state.pending.get(digest);
  if (handoff?.runtime.deref() !== child) return;
  state.pending.delete(digest);
  remember(state.deliveries, deliveryId, handoff);
}

export function startSplitTurn(
  scope: SessionScope,
  branch?: readonly unknown[],
  completionIds?: readonly string[],
) {
  const state = stateFor(scope);
  if (!branch) {
    state.wake = undefined;
    return;
  }
  const wake: Wake = { latestUserId: latestUserId(branch) };
  state.wake = wake;
  if (!completionIds?.length) return;
  let origin: Origin | undefined;
  for (const id of completionIds) {
    const next = state.deliveries.get(id);
    if (!next?.accepted || (origin && origin !== next.origin)) return;
    origin = next.origin;
  }
  if (origin) wake.request = { origin };
}
