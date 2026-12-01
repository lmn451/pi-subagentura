import type { InteractiveSubagentState } from "./interactive-tmux";
import type { PaneLiveness } from "./multiplexer-contracts";

function paneScope(state: InteractiveSubagentState) {
  return {
    route: JSON.stringify([
      state.mux,
      state.muxServer,
      state.muxSession,
      state.paneId,
      state.muxTerminalId,
      state.artifactDir,
    ]),
    cancellation: state.cancellationSnapshot,
    turn: state.activeTurnId,
    cursor: state.eventByteCursor,
  };
}

type PaneScope = ReturnType<typeof paneScope>;
type PaneObservation = { order: number; scope: PaneScope };
type CommittedObservation = PaneObservation & { liveness: PaneLiveness };
type PaneObservationSelection =
  | { liveness: PaneLiveness; record: () => boolean }
  | { liveness?: PaneLiveness; record?: undefined };
type PendingObservation = {
  observation: PaneObservation;
  isCurrent: () => boolean;
};

let lastIssued = 0;
// A no-op observation is still newer evidence. This watermark is deliberately
// local to the live registry row and is never written to an artifact or state file.
const committed = new WeakMap<InteractiveSubagentState, CommittedObservation>();
const pending = new WeakMap<
  InteractiveSubagentState,
  Set<PendingObservation>
>();

export function beginPaneObservation(
  state: InteractiveSubagentState,
): PaneObservation {
  return { order: ++lastIssued, scope: paneScope(state) };
}

function sameScope(a: PaneScope, b: PaneScope): boolean {
  return (
    a.route === b.route &&
    a.cancellation === b.cancellation &&
    a.turn === b.turn &&
    a.cursor === b.cursor
  );
}

// Only status reads can overlap a poll for the same owner and require a
// retirement fence. Starting one does not invalidate any completed result.
export function beginPendingPaneObservation(
  state: InteractiveSubagentState,
  isCurrent: (state: InteractiveSubagentState) => boolean,
) {
  const observation = beginPaneObservation(state);
  const entry = { observation, isCurrent: () => isCurrent(state) };
  const entries = pending.get(state) ?? new Set<PendingObservation>();
  pending.set(state, entries);
  entries.add(entry);
  return {
    observation,
    finish() {
      entries.delete(entry);
      if (entries.size === 0) pending.delete(state);
    },
  };
}

export function hasNewerPendingPaneObservation(
  state: InteractiveSubagentState,
): boolean {
  const entries = pending.get(state);
  if (!entries) return false;
  const afterOrder = committed.get(state)?.order ?? 0;
  const scope = paneScope(state);
  for (const { observation, isCurrent } of entries) {
    if (
      observation.order > afterOrder &&
      sameScope(scope, observation.scope) &&
      isCurrent()
    )
      return true;
  }
  return false;
}

export function selectPaneObservation(
  state: InteractiveSubagentState,
  observation: PaneObservation,
  liveness: PaneLiveness,
): PaneObservationSelection {
  const scope = paneScope(state);
  const previous = committed.get(state);
  if (
    !sameScope(scope, observation.scope) ||
    (previous && previous.order >= observation.order)
  ) {
    return previous && sameScope(scope, previous.scope)
      ? { liveness: previous.liveness }
      : {};
  }
  return {
    liveness,
    // Callers must retain owner/row authority and record in the same synchronous
    // projection. A poll may advance its own artifact cursor or turn in that step.
    record() {
      const nextScope = paneScope(state);
      const latest = committed.get(state);
      if (
        nextScope.route !== scope.route ||
        nextScope.cancellation !== scope.cancellation ||
        (latest && latest.order >= observation.order)
      )
        return false;
      committed.set(state, {
        order: observation.order,
        scope: nextScope,
        liveness,
      });
      return true;
    },
  };
}
