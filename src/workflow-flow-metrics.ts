export interface FlowMetricHistoryEvent {
  readonly role: string;
  readonly kind: string;
  readonly outcome: string;
  readonly operation: string;
}

export interface FlowMetricTiming {
  readonly operation: string;
  readonly role: string;
  readonly queuedAt: number;
  readonly startedAt?: number;
  readonly endedAt?: number;
}

export interface FlowMetricDecision {
  readonly action: string;
  readonly requestedAt: number;
  readonly decidedAt: number;
  readonly from: string;
  readonly to?: string;
  readonly reason?: string;
}

export interface FlowMetricRow {
  /** Checkpoint identity. Used only to suppress duplicate rows. */
  readonly id: string;
  /** Flow payload. Free-form fields are never included in output. */
  readonly flow: {
    readonly id: string;
    readonly version: string;
    readonly state: string;
    readonly reason?: string | null;
    readonly history: readonly FlowMetricHistoryEvent[];
    readonly timings?: readonly FlowMetricTiming[];
    readonly decisions?: readonly FlowMetricDecision[];
  };
}

export interface FlowDurationMetric {
  /** Sum of known durations. Overlapping operations are added, not merged. */
  readonly totalMs: number;
  /** Number of operations with a valid measured duration. */
  readonly measured: number;
  /** Number of operations with a missing or invalid duration. */
  readonly unknown: number;
}

export interface FlowRoleMetric {
  readonly role: string;
  readonly work: number;
  readonly checks: number;
  /** Work time for this role. Parallel work sums. */
  readonly workDuration: FlowDurationMetric;
  /** Queue wait for this role. Parallel waits sum. */
  readonly queueDuration: FlowDurationMetric;
}

export interface FlowCheckMetric {
  readonly total: number;
  readonly approved: number;
  readonly changes: number;
  readonly failed: number;
  readonly invalid: number;
  readonly pending: number;
  /** Completed checks that did not approve, including changes. */
  readonly failedIncludingChanges: number;
}

export interface FlowDecisionMetric {
  readonly action: string;
  readonly count: number;
  readonly handoffs: number;
}

export interface FlowStateMetric {
  readonly state: string;
  readonly count: number;
}

export interface FlowVersionMetrics {
  readonly version: string;
  /** Unique checkpoints counted for this version. */
  readonly checkpoints: number;
  readonly completions: number;
  readonly interruptions: number;
  readonly states: readonly FlowStateMetric[];
  readonly roles: readonly FlowRoleMetric[];
  /** Work time uses endedAt - startedAt. Parallel work sums. */
  readonly work: FlowDurationMetric;
  /** Queue wait uses startedAt - queuedAt. Parallel waits sum. */
  readonly queueWait: FlowDurationMetric;
  /** Human wait uses decidedAt - requestedAt. Parallel waits sum. */
  readonly humanWait: FlowDurationMetric;
  readonly handoffs: number;
  /** Reviewer or human correction rounds followed by another work attempt. */
  readonly rework: number;
  readonly checks: FlowCheckMetric;
  /** Completed checks that did not approve, including changes. */
  readonly failedChecks: number;
  readonly decisions: readonly FlowDecisionMetric[];
}

interface MutableDuration {
  totalMs: number;
  measured: number;
  unknown: number;
}

interface MutableRole {
  work: number;
  checks: number;
  workDuration: MutableDuration;
  queueDuration: MutableDuration;
}

interface MutableDecision {
  count: number;
  handoffs: number;
}

interface Accumulator {
  checkpoints: number;
  completions: number;
  interruptions: number;
  states: Map<string, number>;
  roles: Map<string, MutableRole>;
  work: MutableDuration;
  queueWait: MutableDuration;
  humanWait: MutableDuration;
  handoffs: number;
  rework: number;
  checks: {
    total: number;
    approved: number;
    changes: number;
    failed: number;
    invalid: number;
    pending: number;
  };
  decisions: Map<string, MutableDecision>;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function duration(metric: MutableDuration, start: unknown, end: unknown): void {
  if (finite(start) && finite(end) && end >= start) {
    metric.totalMs += end - start;
    metric.measured += 1;
    return;
  }
  metric.unknown += 1;
}

function createAccumulator(): Accumulator {
  return {
    checkpoints: 0,
    completions: 0,
    interruptions: 0,
    states: new Map(),
    roles: new Map(),
    work: { totalMs: 0, measured: 0, unknown: 0 },
    queueWait: { totalMs: 0, measured: 0, unknown: 0 },
    humanWait: { totalMs: 0, measured: 0, unknown: 0 },
    handoffs: 0,
    rework: 0,
    checks: {
      total: 0,
      approved: 0,
      changes: 0,
      failed: 0,
      invalid: 0,
      pending: 0,
    },
    decisions: new Map(),
  };
}

function increment(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function roleMetric(accumulator: Accumulator, role: string): MutableRole {
  let metric = accumulator.roles.get(role);
  if (!metric) {
    metric = {
      work: 0,
      checks: 0,
      workDuration: { totalMs: 0, measured: 0, unknown: 0 },
      queueDuration: { totalMs: 0, measured: 0, unknown: 0 },
    };
    accumulator.roles.set(role, metric);
  }
  return metric;
}

function sortedCounts(map: Map<string, number>): FlowStateMetric[] {
  return [...map.entries()]
    .sort(([a], [b]) => compareText(a, b))
    .map(([state, count]) => ({ state, count }));
}

function freezeDuration(metric: MutableDuration): FlowDurationMetric {
  return {
    totalMs: metric.totalMs,
    measured: metric.measured,
    unknown: metric.unknown,
  };
}

/**
 * Aggregate flow checkpoint rows by flow version.
 *
 * Duplicate checkpoint IDs count once (the first row wins). Output is a
 * deterministic array sorted by version and never includes prompts, outputs,
 * checkpoint IDs, flow IDs or free-form reason strings. All durations use
 * elapsed time; overlapping parallel work and waits are summed, not merged.
 * Missing or invalid timestamps increase `unknown` and add no duration.
 *
 * The input is never mutated.
 */
export function summarizeFlows(
  rows: readonly FlowMetricRow[],
): FlowVersionMetrics[] {
  const seen = new Set<string>();
  const versions = new Map<string, Accumulator>();

  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    const flow = row.flow;
    let accumulator = versions.get(flow.version);
    if (!accumulator) {
      accumulator = createAccumulator();
      versions.set(flow.version, accumulator);
    }
    accumulator.checkpoints += 1;
    increment(accumulator.states, flow.state);
    if (flow.state === "done") accumulator.completions += 1;
    if (
      flow.state === "interrupted" ||
      flow.state === "uncertain" ||
      flow.state === "cancelled"
    )
      accumulator.interruptions += 1;

    const timed = new Set(flow.timings?.map((timing) => timing.operation));
    let previousWork: FlowMetricHistoryEvent | undefined;
    let reviewerChanges = false;
    let gateIndex = 0;
    for (const event of flow.history) {
      const role = roleMetric(accumulator, event.role);
      if (!timed.has(event.operation)) {
        // Legacy checkpoints may have history but no timing records.
        accumulator.work.unknown += 1;
        accumulator.queueWait.unknown += 1;
        role.workDuration.unknown += 1;
        role.queueDuration.unknown += 1;
      }
      if (event.kind === "work") {
        role.work += 1;
        // Only a subsequent attempt confirms a fallback or correction. A
        // missing pinned instance can be replaced without changing roles.
        if (previousWork?.outcome === "missing") {
          accumulator.handoffs += 1;
        } else if (reviewerChanges) {
          accumulator.rework += 1;
        } else if (previousWork?.outcome === "ready") {
          // Gates follow approved checks only. Consume decisions in order,
          // including transfers, which are counted separately below.
          if (flow.decisions?.[gateIndex++]?.action === "changes")
            accumulator.rework += 1;
        }
        previousWork = event;
        reviewerChanges = false;
      } else if (event.kind === "consult") {
        role.checks += 1;
        accumulator.checks.total += 1;
        switch (event.outcome) {
          case "approved":
            accumulator.checks.approved += 1;
            break;
          case "changes":
            reviewerChanges = true;
            accumulator.checks.changes += 1;
            break;
          case "failed":
            accumulator.checks.failed += 1;
            break;
          case "invalid":
            accumulator.checks.invalid += 1;
            break;
          case "pending":
            accumulator.checks.pending += 1;
            break;
          default:
            break;
        }
      }
    }

    for (const timing of flow.timings ?? []) {
      duration(accumulator.work, timing.startedAt, timing.endedAt);
      duration(accumulator.queueWait, timing.queuedAt, timing.startedAt);
      const role = roleMetric(accumulator, timing.role);
      duration(role.workDuration, timing.startedAt, timing.endedAt);
      duration(role.queueDuration, timing.queuedAt, timing.startedAt);
    }

    for (const decision of flow.decisions ?? []) {
      duration(accumulator.humanWait, decision.requestedAt, decision.decidedAt);
      let metric = accumulator.decisions.get(decision.action);
      if (!metric) {
        metric = { count: 0, handoffs: 0 };
        accumulator.decisions.set(decision.action, metric);
      }
      metric.count += 1;
      if (
        decision.action !== "changes" &&
        typeof decision.to === "string" &&
        decision.to !== "" &&
        decision.to !== decision.from
      ) {
        metric.handoffs += 1;
        accumulator.handoffs += 1;
      }
    }
  }

  return [...versions.entries()]
    .sort(([a], [b]) => compareText(a, b))
    .map(([version, accumulator]) => {
      const failedChecks =
        accumulator.checks.changes +
        accumulator.checks.failed +
        accumulator.checks.invalid;
      return {
        version,
        checkpoints: accumulator.checkpoints,
        completions: accumulator.completions,
        interruptions: accumulator.interruptions,
        states: sortedCounts(accumulator.states),
        roles: [...accumulator.roles.entries()]
          .sort(([a], [b]) => compareText(a, b))
          .map(([role, metric]) => ({
            role,
            work: metric.work,
            checks: metric.checks,
            workDuration: freezeDuration(metric.workDuration),
            queueDuration: freezeDuration(metric.queueDuration),
          })),
        work: freezeDuration(accumulator.work),
        queueWait: freezeDuration(accumulator.queueWait),
        humanWait: freezeDuration(accumulator.humanWait),
        handoffs: accumulator.handoffs,
        rework: accumulator.rework,
        checks: {
          ...accumulator.checks,
          failedIncludingChanges: failedChecks,
        },
        failedChecks,
        decisions: [...accumulator.decisions.entries()]
          .sort(([a], [b]) => compareText(a, b))
          .map(([action, metric]) => ({
            action,
            count: metric.count,
            handoffs: metric.handoffs,
          })),
      };
    });
}
