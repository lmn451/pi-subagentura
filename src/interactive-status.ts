import { assertNever } from "./assert-never";
import { debugLog } from "./helpers";
import {
  deriveInteractiveSubagentStatusFromLifecycle,
  getInteractivePaneLivenessAsync,
  type InteractiveSubagentState,
} from "./interactive-tmux";
import { getMux, type Multiplexer, type PaneLiveness } from "./multiplexer";

type IsCurrent = (state: InteractiveSubagentState) => boolean;
type ProbeGroup = { mux: Multiplexer; states: InteractiveSubagentState[] };
const MAX_CONCURRENT_STATUS_PROBES = 4;
const latestProbe = new WeakMap<InteractiveSubagentState, object>();

function canRefresh(state: InteractiveSubagentState): boolean {
  return (
    state.status === "running" ||
    state.status === "idle" ||
    state.status === "unknown"
  );
}

function snapshotRouteKey(state: InteractiveSubagentState): string | undefined {
  const { mux, muxServer, muxSession } = state;
  switch (mux) {
    case "tmux":
    case "wezterm":
      return muxServer ? JSON.stringify([mux, muxServer]) : undefined;
    case "zellij":
      return muxSession ? JSON.stringify([mux, muxSession]) : undefined;
    case "rex":
    case "cmux":
      return muxServer && muxSession
        ? JSON.stringify([mux, muxServer, muxSession])
        : undefined;
    case "herdr":
    case "herdr-core":
      return undefined;
    default:
      return assertNever(mux);
  }
}

function groupProbes(
  states: readonly InteractiveSubagentState[],
): ProbeGroup[] {
  const groups = new Map<string | number, ProbeGroup>();
  for (const [index, state] of states.entries()) {
    if (!canRefresh(state)) continue;
    const mux = getMux({ preference: state.mux });
    // Legacy implicit routes and pane-specific backends must not share a listing.
    const route = mux.getPaneLivenessSnapshotAsync
      ? snapshotRouteKey(state)
      : undefined;
    const key = route ?? index;
    const group = groups.get(key);
    if (group) group.states.push(state);
    else groups.set(key, { mux, states: [state] });
  }
  return [...groups.values()];
}

async function readLiveness(
  mux: Multiplexer,
  states: InteractiveSubagentState[],
): Promise<PaneLiveness[]> {
  const first = states[0];
  if (!first) return [];
  try {
    if (!mux.getPaneLivenessSnapshotAsync) {
      return [await getInteractivePaneLivenessAsync(first)];
    }
    const classify = await mux.getPaneLivenessSnapshotAsync(
      first.muxSession,
      first.muxServer,
    );
    return states.map((state) => classify(state.paneId));
  } catch (error) {
    debugLog("warn", "interactive_status_probe_failed", {
      mux: first.mux,
      error: String(error),
    });
    return [];
  }
}

async function refreshGroup(
  group: ProbeGroup,
  isCurrent: IsCurrent,
): Promise<void> {
  const observations = group.states
    .filter((state) => isCurrent(state) && canRefresh(state))
    .map((state) => {
      const probe = {
        state,
        status: state.status,
        cursor: state.eventByteCursor,
        turn: state.activeTurnId,
      };
      latestProbe.set(state, probe);
      return probe;
    });
  if (!observations.length) return;
  const liveness = await readLiveness(
    group.mux,
    observations.map(({ state }) => state),
  );
  for (const [index, probe] of observations.entries()) {
    const { state } = probe;
    // Do not overwrite newer status observations or a turn advanced by the poller.
    if (
      !isCurrent(state) ||
      latestProbe.get(state) !== probe ||
      state.status !== probe.status ||
      state.eventByteCursor !== probe.cursor ||
      state.activeTurnId !== probe.turn
    )
      continue;
    const next = deriveInteractiveSubagentStatusFromLifecycle(
      state.lifecycle ?? {},
      liveness[index] ?? "unknown",
    );
    if (next === state.status) continue;
    state.status = next;
    const exitCode =
      state.lifecycle?.processExitCode ?? state.lifecycle?.completionExitCode;
    if (next === "exited" && exitCode !== undefined) state.exitCode = exitCode;
  }
}

export async function refreshInteractiveStatus(
  states: readonly InteractiveSubagentState[],
  isCurrent: IsCurrent,
): Promise<void> {
  const groups = groupProbes(states).values();
  const count = Math.min(MAX_CONCURRENT_STATUS_PROBES, states.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      for (const group of groups) await refreshGroup(group, isCurrent);
    }),
  );
}
