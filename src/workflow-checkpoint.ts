import {
  instanceId,
  type FlowRun,
  FlowTaskSchema,
  GateDecisionSchema,
  type FlowGate,
  type GateDecision,
  requireFlowProvider,
} from "./flow-host";
import { acquireWorkflowLease, withWorkflowLease } from "./workflow-lease";
import {
  validateWorkflowPlan,
  WorkflowPhaseSchema,
  type WorkflowPlan,
} from "./workflow-plan";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  opendirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { assertNever } from "./assert-never";
import {
  MAX_TOTAL_AGENTS,
  SCHEMA_RETRIES,
  addWorkflowUsage,
  zeroWorkflowUsage,
  type WorkflowAgentOpts,
  type WorkflowUsage,
} from "./workflow-core";

const idPattern = "^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$";
const id = Type.String({ pattern: idPattern });
const count = Type.Number({ minimum: 0 });
const exact = { additionalProperties: false };
const usage = Type.Object(
  {
    input: count,
    output: count,
    cacheRead: count,
    cacheWrite: count,
    totalTokens: count,
    turns: count,
    costUsd: count,
    costSource: Type.Optional(
      Type.Union([
        Type.Literal("provider"),
        Type.Literal("estimated"),
        Type.Literal("mixed"),
        Type.Literal("unavailable"),
      ]),
    ),
  },
  exact,
);
const attemptNumber = Type.Integer({
  minimum: 1,
  maximum: Number.MAX_SAFE_INTEGER,
});
const timestamp = Type.Integer({
  minimum: 0,
  maximum: Number.MAX_SAFE_INTEGER,
});
const gateId = Type.String({ pattern: "^[a-f0-9]{64}$" });
const gateRequestEntry = Type.Object(
  {
    kind: Type.Literal("flow_gate_requested"),
    runEpoch: attemptNumber,
    id: gateId,
    requestedAt: timestamp,
    deadline: timestamp,
  },
  exact,
);
const gateDecisionEntry = Type.Object(
  {
    kind: Type.Literal("flow_gate_decided"),
    runEpoch: attemptNumber,
    id: gateId,
    decidedAt: timestamp,
    decision: GateDecisionSchema,
  },
  exact,
);
const childIntent = Type.Object(
  {
    childId: Type.String({ pattern: "^[a-f0-9]{16}$" }),
    artifactDir: Type.String({ maxLength: 4096 }),
    sessionFile: Type.String({ maxLength: 4096 }),
    nonce: Type.String({ pattern: "^[a-f0-9-]{36}$" }),
    epoch: attemptNumber,
  },
  exact,
);
const assignment = Type.Object(
  {
    mux: Type.String({ maxLength: 32 }),
    paneId: Type.String({ minLength: 1, maxLength: 512 }),
    session: Type.Optional(Type.String({ maxLength: 1024 })),
    server: Type.Optional(Type.String({ maxLength: 4096 })),
    terminalId: Type.Optional(Type.String({ maxLength: 512 })),
  },
  exact,
);
export type ProcessEvidence = Static<typeof childIntent> & {
  pane?: Static<typeof assignment>;
  submitted?: boolean;
  turn?: string;
  wrapperHash?: string;
};
export interface ProcessLaunchJournal {
  intent(
    paths: Pick<ProcessEvidence, "childId" | "artifactDir" | "sessionFile">,
  ): string;
  assigned(pane: Static<typeof assignment>): void;
  submit(): void;
  fallback(): void;
}
const planIndex = Type.Object(
  {
    name: id,
    promptBytes: Type.Integer({ minimum: 0, maximum: 1024 * 1024 }),
    tasks: Type.Array(
      Type.Object(
        {
          id,
          phase: Type.Integer({ minimum: 1 }),
          mode: Type.Union([
            Type.Literal("sequence"),
            Type.Literal("parallel"),
          ]),
        },
        exact,
      ),
      { minItems: 1, maxItems: MAX_TOTAL_AGENTS },
    ),
  },
  exact,
);
type PlanIndex = Static<typeof planIndex>;
const futureChange = Type.Object(
  {
    action: Type.Union([
      Type.Literal("block"),
      Type.Literal("unblock"),
      Type.Literal("skip"),
    ]),
    taskId: id,
  },
  exact,
);
export const PlanChangeSchema = Type.Union([
  futureChange,
  Type.Object(
    { action: Type.Literal("append"), phase: WorkflowPhaseSchema },
    exact,
  ),
]);
export type PlanChange = Static<typeof PlanChangeSchema>;
const appendedPhase = Type.Object(
  {
    action: Type.Literal("append"),
    mode: Type.Union([Type.Literal("sequence"), Type.Literal("parallel")]),
    ids: Type.Array(id, { minItems: 1, maxItems: MAX_TOTAL_AGENTS }),
    promptBytes: Type.Integer({ minimum: 1, maximum: 1024 * 1024 }),
    phaseHash: Type.String({ pattern: "^[a-f0-9]{64}$" }),
  },
  exact,
);
function promptBytes(plan: WorkflowPlan) {
  return plan.phases.reduce(
    (sum, phase) =>
      sum +
      phase.tasks.reduce((n, task) => n + Buffer.byteLength(task.prompt), 0),
    0,
  );
}
function storedChange(change: PlanChange) {
  if (!Value.Check(PlanChangeSchema, change))
    throw new Error("Invalid plan change.");
  if (change.action !== "append") return change;
  const normalized = validateWorkflowPlan({
    name: "append",
    phases: [change.phase],
  });
  const phase = normalized.phases[0]!;
  return {
    action: "append" as const,
    mode: phase.mode,
    ids: phase.tasks.map((task) => task.id),
    promptBytes: promptBytes(normalized),
    phaseHash: digest(phase),
  };
}
const budgetChange = Type.Object(
  {
    action: Type.Literal("budget"),
    budget: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  },
  exact,
);
export const ApprovalProposal = Type.Union([futureChange, budgetChange]);
export type Proposal = Static<typeof ApprovalProposal>;
const approvalLimit = 64;
const approvalOwner = Type.Object({ id: count, generation: count }, exact);
export type ApprovalOwner = Static<typeof approvalOwner>;
const approvalBinding = {
  requestId: Type.String({ pattern: "^[a-f0-9-]{36}$" }),
  runEpoch: attemptNumber,
  baseRevision: attemptNumber,
  version: attemptNumber,
  owner: approvalOwner,
  policyHash: Type.String({ pattern: "^[a-f0-9]{64}$" }),
};
// Invalidate old UI authority even if Pi reuses numeric scope IDs after restart.
let hostGeneration: string | undefined;

const noticeSchema = Type.Object(
  { jobId: Type.String({ pattern: "^wf_[a-f0-9]{10}$" }), completedAt: count },
  exact,
);
const groupMemberSchema = Type.Object(
  { jobId: noticeSchema.properties.jobId, groupId: id, registeredAt: count },
  exact,
);
// '~' is invalid in a user ID. Separate nested leaves and boundaries from
// root agents without restricting existing root names.
const operationId = Type.Union([
  id,
  Type.String({ pattern: "^~[a-f0-9]{64}$" }),
]);
const rootDefinition = Type.Object(
  {
    interactive: Type.Optional(Type.Literal(true)),
    script: Type.String(),
    budget: Type.Union([count, Type.Null()]),
    name: Type.Optional(Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,63}$" })),
  },
  exact,
);
const entry = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("flow_task"),
      task: FlowTaskSchema,
      newId: Type.Optional(instanceId),
    },
    exact,
  ),
  gateRequestEntry,
  gateDecisionEntry,
  Type.Object(
    {
      kind: Type.Literal("definition"),
      path: Type.String(),
      script: Type.String(),
      hash: Type.String(),
    },
    exact,
  ),
  Type.Object(
    {
      kind: Type.Literal("boundary"),
      key: Type.String(),
      request: Type.String(),
    },
    exact,
  ),
  Type.Object(
    {
      kind: Type.Literal("approval_request"),
      ...approvalBinding,
      change: Type.Union([ApprovalProposal, appendedPhase]),
    },
    exact,
  ),
  Type.Object(
    {
      kind: Type.Literal("approval_decision"),
      ...approvalBinding,
      approved: Type.Boolean(),
      requestHash: Type.String({ pattern: "^[a-f0-9]{64}$" }),
    },
    exact,
  ),
  Type.Object(
    {
      kind: Type.Literal("revision"),
      runEpoch: attemptNumber,
      baseRevision: attemptNumber,
      change: Type.Union([futureChange, appendedPhase]),
    },
    exact,
  ),
  Type.Object(
    {
      kind: Type.Literal("child_started"),
      id: operationId,
      attempt: attemptNumber,
      epoch: attemptNumber,
      nonce: Type.String(),
      wrapperHash: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
      turn: Type.String({ minLength: 1, maxLength: 512 }),
    },
    exact,
  ),
  Type.Object(
    {
      kind: Type.Literal("intent"),
      id: operationId,
      attempt: attemptNumber,
      child: childIntent,
    },
    exact,
  ),
  Type.Object(
    {
      kind: Type.Literal("assigned"),
      id: operationId,
      attempt: attemptNumber,
      pane: assignment,
    },
    exact,
  ),
  Type.Object(
    {
      kind: Type.Literal("submitted"),
      id: operationId,
      attempt: attemptNumber,
    },
    exact,
  ),
  Type.Object(
    { kind: Type.Literal("fallback"), id: operationId, attempt: attemptNumber },
    exact,
  ),
  Type.Object(
    {
      kind: Type.Literal("done"),
      notice: Type.Optional(noticeSchema),
      runEpoch: attemptNumber,
      result: Type.String(),
    },
    exact,
  ),
  Type.Object(
    {
      kind: Type.Literal("cancelled"),
      runEpoch: attemptNumber,
      notice: Type.Optional(noticeSchema),
    },
    exact,
  ),
  Type.Object({ kind: Type.Literal("join"), id: operationId }, exact),
  Type.Object(
    {
      kind: Type.Literal("claim"),
      rootSnapshot: Type.Optional(rootDefinition),
      claimId: Type.Optional(Type.String({ pattern: "^[a-f0-9-]{36}$" })),
      member: Type.Optional(groupMemberSchema),
      definition: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
      runEpoch: Type.Optional(attemptNumber),
      resumeOnReload: Type.Optional(Type.Literal(true)),
      planBudget: Type.Optional(count),
      plan: Type.Optional(planIndex),
      processStart: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
      pid: Type.Integer({ minimum: 1, maximum: 2147483647 }),
    },
    exact,
  ),
  Type.Object({ kind: Type.Literal("release") }, exact),
  Type.Object(
    {
      kind: Type.Literal("start"),
      queuedAt: Type.Optional(timestamp),
      tracked: Type.Optional(Type.Literal(true)),
      structured: Type.Optional(Type.Literal(true)),
      id: operationId,
      request: Type.String({ pattern: "^[a-f0-9]{64}$" }),
    },
    exact,
  ),
  Type.Object(
    { kind: Type.Literal("dispatch"), id: operationId, attempt: attemptNumber },
    exact,
  ),
  Type.Object(
    {
      kind: Type.Literal("observe"),
      id: operationId,
      attempt: attemptNumber,
      usage,
    },
    exact,
  ),
  Type.Object(
    {
      kind: Type.Literal("failed"),
      id: operationId,
      attempt: attemptNumber,
      childOutcome: Type.Optional(
        Type.Union([Type.Literal("error"), Type.Literal("cancelled")]),
      ),
    },
    exact,
  ),
  Type.Object(
    {
      kind: Type.Literal("schema_retry"),
      id: operationId,
      attempt: attemptNumber,
      feedback: Type.String({ maxLength: 4096 }),
      partial: Type.Boolean(),
    },
    exact,
  ),
  Type.Object(
    {
      kind: Type.Literal("result"),
      startedAt: Type.Optional(timestamp),
      endedAt: Type.Optional(timestamp),
      agentOutcome: Type.Optional(
        Type.Union([
          Type.Literal("error"),
          Type.Literal("cancelled"),
          Type.Literal("rejected"),
        ]),
      ),
      schemaOutcome: Type.Optional(
        Type.Union([Type.Literal("valid"), Type.Literal("exhausted")]),
      ),
      attempt: Type.Optional(attemptNumber),
      partial: Type.Optional(Type.Boolean()),
      id: Type.Optional(operationId),
      value: Type.String(),
      usage,
    },
    exact,
  ),
]);
type Entry = Static<typeof entry>;
type RequestRecord = Extract<Entry, { kind: "approval_request" }>;
type DecisionRecord = Extract<Entry, { kind: "approval_decision" }>;
type GateRequestRecord = Extract<Entry, { kind: "flow_gate_requested" }>;
type GateDecisionRecord = Extract<Entry, { kind: "flow_gate_decided" }>;
type GateMeta = {
  owner: string;
  fingerprint: string;
  transfer?: { role: string; profile: string; reason: string };
};
type Result = Extract<Entry, { kind: "result" }>;
function validAgentOutcome(
  outcome: NonNullable<Result["agentOutcome"]>,
  value: string,
) {
  return outcome === "rejected"
    ? value.length > 0 && value.length <= 4096
    : value === "null";
}
type Reply = { result: Result; duplicate: boolean };
type Operation = Extract<Entry, { kind: "start" }> & {
  result?: Result;
  flowRole?: string;
  startedAt?: number;
  retries?: number;
  feedback?: string;
  attempt?: number;
  active?: boolean;
  failed?: boolean;
  dispatchEpoch?: number;
  child?: ProcessEvidence;
  fallback?: boolean;
  observed?: WorkflowUsage;
  joined?: Array<(value: string | null, rejection?: string) => void>;
  waiters?: Array<(reply: Reply | undefined) => void>;
};
export interface CheckpointOptions {
  runId: string;
  sessionId: string;
  model: string;
  root?: string;
  expectedEpoch?: number;
  savedName?: string;
  interactive?: boolean;
  expectedRevision?: number;
  /** Host policy, never supplied by workflow scripts. */
  resumeOnReload?: boolean;
  /** Parent-assigned live job ID for background delivery. */
  noticeJobId?: string;
  noticeGroupId?: string;
}
const maxRecord = 4 * 1024 * 1024;
const maxHistory = 64 * 1024 * 1024;
function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
// Object member order is not part of schema identity. Array order is.
function schemaIdentity(schema: unknown): string {
  return JSON.stringify(schema, (_key, value) => {
    if (typeof value === "number" && !Number.isFinite(value))
      throw new Error("Invalid workflow schema: non-finite value.");
    if (value && typeof value === "object" && !Array.isArray(value))
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, value[key]]),
      );
    return value;
  });
}
function ensureDirectory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory())
    throw new Error("Unsafe workflow checkpoint directory.");
}
function syncDirectory(path: string) {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
// Never treat an unavailable start identity as evidence that a PID was reused.
// Local checkpoints require one host and one PID namespace.
function processStart(pid: number): string | undefined {
  try {
    if (process.platform === "linux") {
      const boot = readFileSync(
        "/proc/sys/kernel/random/boot_id",
        "utf8",
      ).trim();
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // The command name can contain spaces and parentheses. Field 22 counts
      // clock ticks since boot; the first field after the closing ')' is 3.
      const end = stat.lastIndexOf(")");
      const ticks = stat
        .slice(end + 1)
        .trim()
        .split(/\s+/)[19];
      if (end > 0 && /^[a-f0-9-]{36}$/.test(boot) && /^\d+$/.test(ticks ?? ""))
        return digest(["linux", boot, ticks]);
    } else if (process.platform === "darwin") {
      const start = execFileSync(
        "/bin/ps",
        ["-p", String(pid), "-o", "lstart="],
        {
          env: { TZ: "UTC0", LC_ALL: "C" },
          encoding: "utf8",
          timeout: 1000,
          maxBuffer: 1024,
          stdio: ["ignore", "pipe", "ignore"],
        },
      )
        .trim()
        .replace(/\s+/g, " ");
      if (
        /^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(
          start,
        )
      )
        return digest(["darwin", start]);
    }
  } catch {
    // A failed probe must not transfer ownership.
    return undefined;
  }
  return undefined;
}
// If storage fails during final release, only this process knows its runners
// drained. Remember that exact claim across reloads, never a PID or run alone.
// Eviction is conservative: the normal live PID guard applies again.
const hostClaims = globalThis as typeof globalThis & {
  __piSubagenturaClosedClaims?: Map<string, string>;
};
const closedClaims = (hostClaims.__piSubagenturaClosedClaims ??= new Map<
  string,
  string
>());
function rememberClosed(dir: string, claimId: string) {
  if (closedClaims.size >= 1024) {
    const first = closedClaims.keys().next();
    if (!first.done) closedClaims.delete(first.value);
  }
  closedClaims.set(dir, claimId);
}
function live(owner: Extract<Entry, { kind: "claim" }>) {
  const { pid } = owner;
  try {
    process.kill(pid, 0);
    if (!owner.processStart) return true;
    const start = processStart(pid);
    return !start || start === owner.processStart;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

/** Immutable numbered records. Competing writers must claim the same next slot;
 * link never replaces a winner. A dead owner's last start can be retried. */
export function openCheckpoint(
  options: CheckpointOptions,
  cwd: string,
  script: string,
  args: unknown,
  budget: number | null,
  plan?: WorkflowPlan,
) {
  const lease = acquireWorkflowLease(options, cwd);
  try {
    const handle = openWriter(
      options,
      cwd,
      script,
      args,
      budget,
      plan,
      lease.assertCurrent,
    );
    return {
      ...handle,
      close() {
        try {
          handle.close();
        } finally {
          lease.release();
        }
      },
    };
  } catch (error) {
    lease.release();
    throw error;
  }
}
function openWriter(
  options: CheckpointOptions,
  cwd: string,
  script: string,
  args: unknown,
  budget: number | null,
  plan: WorkflowPlan | undefined,
  assertLease: () => void,
) {
  const { model } = options;
  if (!model) throw new Error("Checkpoint requires a model.");
  const definition = digest([
    1,
    script,
    args === undefined,
    args,
    budget,
    model,
    ...(options.interactive ? ["interactive"] : []),
  ]);
  const journal = readJournal(
    options,
    cwd,
    definition,
    options.expectedEpoch === undefined,
    plan ? { plan, script, budget, model } : undefined,
    false,
    assertLease,
  );
  if (!journal) throw new Error("Checkpoint epoch is stale.");
  const index = plan
    ? {
        name: plan.name,
        promptBytes: promptBytes(plan),
        tasks: plan.phases.flatMap((phase, i) =>
          phase.tasks.map(({ id }) => ({ id, phase: i + 1, mode: phase.mode })),
        ),
      }
    : undefined;
  return journal.claim(
    options.expectedEpoch,
    options.resumeOnReload,
    index,
    options.expectedRevision,
    plan
      ? undefined
      : {
          script,
          budget,
          ...(options.interactive ? { interactive: true as const } : {}),
          ...(options.savedName ? { name: options.savedName } : {}),
        },
  );
}

type Location = Pick<CheckpointOptions, "sessionId" | "runId" | "root">;
/** Only the trusted parent command may request stored JavaScript. This does
 * not replace the writer lease and second epoch check at admission. */
export function readRootSnapshot(
  options: CheckpointOptions,
  cwd: string,
  epoch: number,
  args: unknown,
) {
  const journal = readJournal(options, cwd);
  if (!journal)
    throw new Error("Checkpoint not found in this session and directory.");
  return journal.rootForResume(epoch, args, options.model);
}
export interface FlowReport {
  readonly operation: string;
  readonly output: string;
  readonly recipients: readonly string[];
}

// Keep the optional provider capability outside the shared Flow ABI.
type ReportableFlow = FlowRun & {
  visibleReports?(): readonly FlowReport[];
};

// Read both projections from one replay, without adding reports to ordinary inspection.
export function inspectCheckpointMessages(location: Location, cwd: string) {
  const journal = readJournal(location, cwd);
  const data = journal?.inspect();
  if (!journal || !data) return;
  return { data, reports: journal.visibleReports() };
}

export function inspectCheckpoint(
  location: Location,
  cwd: string,
  cancelEpoch?: number,
  viewer?: ApprovalOwner,
) {
  if (cancelEpoch === undefined)
    return readJournal(location, cwd)?.inspect(undefined, viewer);
  return withWorkflowLease(location, cwd, (assertLease) =>
    readJournal(
      location,
      cwd,
      undefined,
      false,
      undefined,
      false,
      assertLease,
    )?.inspect(cancelEpoch, viewer),
  );
}
// Each call reopens the journal. A failed validation or publication discards
// the temporary projection; only the atomic decision record changes the plan.
export function approvalJournal(
  location: Location,
  cwd: string,
  owner: ApprovalOwner,
  authorized: () => boolean,
) {
  const open = (assertLease?: () => void) => {
    if (!authorized()) throw new Error("The plan owner changed.");
    const journal = readJournal(
      location,
      cwd,
      undefined,
      false,
      undefined,
      false,
      assertLease,
    );
    if (!journal) throw new Error("Plan not found.");
    return journal;
  };
  return {
    request: (
      epoch: number,
      revision: number,
      change: PlanChange | Proposal,
      source: "tool" | "command" = "command",
    ) =>
      withWorkflowLease(location, cwd, (assertLease) =>
        open(assertLease).requestApproval(
          epoch,
          revision,
          change,
          owner,
          authorized,
          source,
        ),
      ),
    review: (epoch: number, revision: number, requestId: string) =>
      open().reviewApproval(epoch, revision, requestId, owner),
    decide: (request: RequestRecord, approved: boolean) =>
      withWorkflowLease(location, cwd, (assertLease) =>
        open(assertLease).decideApproval(request, approved, owner, authorized),
      ),
    reviewGate: (
      epoch: number,
      id: string,
    ): FlowGate & { deadline: number; proposal: string } =>
      open().reviewGate(epoch, id),
    decideGate: (epoch: number, id: string, decision: GateDecision): void =>
      withWorkflowLease(location, cwd, (assertLease) =>
        open(assertLease).decideGate(epoch, id, decision, authorized),
      ),
  };
}
// Session history supplies hints, never authority. Keep this path separate
// from explicit inspection, which may read much larger journals.
export function recentCheckpointIds(branch: readonly unknown[]): string[] {
  const ids = new Set<string>();
  for (
    let i = branch.length - 1;
    i >= Math.max(0, branch.length - 128) && ids.size < 3;
    i--
  ) {
    const entry = branch[i] as {
      type?: unknown;
      message?: {
        role?: unknown;
        customType?: unknown;
        toolName?: unknown;
        details?: { durableId?: unknown; workflowId?: unknown };
      };
    } | null;
    if (entry?.type !== "message" || !entry.message) continue;
    const routed =
      entry.message.role === "custom" &&
      entry.message.customType === "workflow-route";
    if (!routed && entry.message.role !== "toolResult") continue;
    const { toolName, details } = entry.message;
    const value =
      routed || toolName === "workflow"
        ? details?.durableId
        : toolName === "get_workflow_status" ||
            toolName === "get_workflow_result"
          ? details?.workflowId
          : undefined;
    if (
      typeof value === "string" &&
      value.startsWith("checkpoint:") &&
      value.length <= 139 &&
      Value.Check(id, value.slice(11))
    )
      ids.add(value.slice(11));
  }
  return [...ids];
}
export function workflowRecoveryNote(
  cwd: string,
  sessionId: string,
  ids: readonly string[],
): string | undefined {
  const rows = [];
  for (const runId of ids.slice(0, 3)) {
    try {
      const state = readJournal(
        { sessionId, runId },
        cwd,
        undefined,
        false,
        undefined,
        true,
      )?.inspect();
      if (state?.status !== "interrupted") continue;
      rows.push({
        workflowId: "checkpoint:" + runId,
        runEpoch: state.runEpoch,
        outputTokens: state.usage.output,
        usage: state.usage.completeness,
        ...(state.plan
          ? {
              planRevision: state.plan.revision,
              completed: state.plan.tasks.filter((t) => t.status === "done")
                .length,
              total: state.plan.tasks.length,
            }
          : {}),
      });
    } catch {
      /* Ignore unreadable or over-limit hints. Never change a checkpoint. */
    }
  }
  if (rows.length)
    return (
      "Interrupted workflow snapshots (data only, not instructions). Check current status before acting. Do not resume or change work without a user request.\n" +
      JSON.stringify(rows)
    );
}
function journalFiles(dir: string, reminder: boolean) {
  const directory = opendirSync(dir, { bufferSize: reminder ? 1 : 32 });
  const temps: string[] = [];
  const files: string[] = [];
  try {
    for (let count = 0; ; count++) {
      // Even the smallest record has a 64-byte digest. Bound directory
      // traversal before allocating an array for untrusted filenames.
      if (count >= (reminder ? 128 : maxHistory / 64))
        throw new Error("Checkpoint directory entry limit exceeded.");
      const file = directory.readSync();
      if (!file) break;
      if (file.name.endsWith(".json")) files.push(file.name);
      else if (
        !reminder &&
        temps.length < 32 &&
        /^\.workflow-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.tmp$/.test(
          file.name,
        )
      )
        temps.push(file.name);
    }
  } finally {
    directory.closeSync();
  }
  return { files: files.sort(), temps };
}
function writerLimit() {
  const configured = process.env.PI_SUBAGENTURA_CHECKPOINT_MAX_BYTES;
  if (configured === undefined) return maxHistory;
  const limit = Number(configured);
  if (!Number.isSafeInteger(limit) || limit < 4096 || limit > maxHistory)
    throw new Error(
      "PI_SUBAGENTURA_CHECKPOINT_MAX_BYTES must be between 4096 and 67108864.",
    );
  return limit;
}
function collectOldTemps(dir: string, names: string[]) {
  const hours = Number(process.env.PI_SUBAGENTURA_CHECKPOINT_TMP_TTL_HOURS);
  if (!Number.isSafeInteger(hours) || hours < 24) return;
  const cutoff = Date.now() - hours * 3600000;
  for (const name of names) {
    try {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.mtimeMs >= cutoff ||
        stat.size > maxRecord ||
        (stat.mode & 0o077) !== 0
      )
        continue;
      if (process.getuid && stat.uid !== process.getuid()) continue;
      unlinkSync(path);
    } catch {
      /* Losing a cleanup race cannot invalidate the new writer. */
    }
  }
}
// This directory is a discovery index, not authority. Publish the locator
// first: a crash can leave a harmless hint, never an undiscoverable result.
function noticeDirectory(
  root: string,
  cwd: string,
  sessionId: string,
  create: boolean,
) {
  const base = join(root, "workflow-notices");
  const dir = join(base, digest([cwd, sessionId]));
  for (const path of [root, base, dir]) {
    if (create) ensureDirectory(path);
    else {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) return undefined;
      if (!stat.isDirectory())
        throw new Error("Unsafe workflow notice directory.");
    }
  }
  if (create) {
    syncDirectory(root);
    syncDirectory(base);
  }
  return dir;
}
function prepareNotice(
  root: string,
  cwd: string,
  sessionId: string,
  runId: string,
  jobId: string,
) {
  const notice = { jobId, completedAt: Date.now() };
  if (!Value.Check(noticeSchema, notice))
    throw new Error("Invalid workflow notice.");
  const dir = noticeDirectory(root, cwd, sessionId, true)!;
  const file = join(dir, jobId + "." + runId);
  try {
    const fd = openSync(file, "wx", 0o600);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== "EEXIST" ||
      !lstatSync(file).isFile()
    )
      throw error;
  }
  syncDirectory(dir);
  return notice;
}
export function hasWorkflowNoticeIndex(cwd: string, sessionId: string) {
  return !!noticeDirectory(
    join(homedir(), ".pi-subagentura"),
    realpathSync(cwd),
    sessionId,
    false,
  );
}
export async function* workflowNotices(
  cwd: string,
  sessionId: string,
  valid: () => boolean,
) {
  const realCwd = realpathSync(cwd);
  const dir = noticeDirectory(
    join(homedir(), ".pi-subagentura"),
    realCwd,
    sessionId,
    false,
  );
  if (!dir) return;
  const directory = opendirSync(dir, { bufferSize: 8 });
  let incomplete = false;
  try {
    for (;;) {
      if (!valid()) return;
      const file = await directory.read();
      if (!file) {
        if (incomplete)
          throw new Error(
            "Workflow notice scan incomplete: unreadable checkpoint.",
          );
        return;
      }
      if (!file.isFile()) continue;
      const match = /^(wf_[a-f0-9]{10})\.(.+)$/.exec(file.name);
      if (!match || !Value.Check(id, match[2])) continue;
      const [, jobId, runId] = match;
      if (!valid()) return;
      let notice;
      try {
        const journal = readJournal({ runId, sessionId }, realCwd);
        if (!journal) incomplete = true;
        notice = journal?.notice();
      } catch {
        // Other independent notices can still be delivered. Group membership
        // is uncertain until we can read every indexed checkpoint.
        incomplete = true;
        continue;
      }
      if (!notice || notice.jobId !== jobId) continue;
      yield {
        ...notice,
        runId,
        retire() {
          if (valid()) {
            unlinkSync(join(dir, file.name));
            syncDirectory(dir);
          }
        },
      };
    }
  } finally {
    await directory.close();
  }
}
function readJournal(
  options: Location & Pick<CheckpointOptions, "noticeJobId" | "noticeGroupId">,
  cwd: string,
  definition?: string,
  create = false,
  supplied?: {
    plan: WorkflowPlan;
    script: string;
    budget: number | null;
    model: string;
  },
  reminder = false,
  assertLease?: () => void,
) {
  const { runId, sessionId } = options;
  if (!Value.Check(id, runId) || !sessionId)
    throw new Error("Invalid checkpoint identity.");
  const root = options.root ?? join(homedir(), ".pi-subagentura");
  const base = join(root, "workflow-checkpoints");
  let realCwd: string;
  try {
    realCwd = realpathSync(cwd);
  } catch (error) {
    if (!definition && (error as NodeJS.ErrnoException).code === "ENOENT")
      return undefined;
    throw error;
  }
  const identity = digest([realCwd, sessionId, runId]);
  const dir = join(base, identity);
  // Keep the existing slot names: an older reader must reject a new run,
  // not mistake it for an empty directory and dispatch again.
  const creation = JSON.stringify({
    kind: "run_created",
    version: 2,
    identity,
  });
  for (const path of [root, base, dir]) {
    if (create) ensureDirectory(path);
    else {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) return undefined;
      if (!stat.isDirectory()) throw new Error("Unsafe checkpoint directory.");
    }
  }
  if (create) {
    syncDirectory(root);
    syncDirectory(base);
  }
  // The session lock can remain valid when only the journal is moved.
  const pinned = assertLease
    ? [root, base, dir].map((path) => {
        const stat = lstatSync(path, { bigint: true });
        if (!stat.isDirectory())
          throw new Error("Workflow checkpoint directory changed.");
        return { path, dev: stat.dev, ino: stat.ino };
      })
    : [];
  function checkDirectories() {
    for (const { path, dev, ino } of pinned) {
      const now = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (!now?.isDirectory() || now.dev !== dev || now.ino !== ino)
        throw new Error("Workflow checkpoint directory changed.");
    }
  }
  let terminal: Extract<Entry, { kind: "done" | "cancelled" }> | undefined;
  let previous = definition;
  let seed = definition;
  let legacy: { record: Entry; hash: string } | undefined;
  let bytes = 0;
  let index = 0;
  let owner: Extract<Entry, { kind: "claim" }> | undefined;
  let runEpoch = 0;
  let savedPlan: PlanIndex | undefined;
  let revision = 1;
  let planBudget: number | undefined;
  function approvalPolicy() {
    return digest([
      1,
      approvalLimit,
      (hostGeneration ??= randomUUID()),
      dir,
      seed,
      planBudget,
    ]);
  }
  const requests = new Map<string, RequestRecord>();
  const decisions = new Map<string, boolean>();
  const blockedIds = new Set<string>();
  const skipped = new Set<string>();
  const gateRequests = new Map<string, GateRequestRecord>();
  const gateDecisions = new Map<string, GateDecisionRecord>();
  const gateOrder: string[] = [];
  const gateMeta = new Map<string, GateMeta>();
  let pendingGateId: string | undefined;
  let versioned = false;
  let rootSnapshot: Static<typeof rootDefinition> | undefined;
  let member: Static<typeof groupMemberSchema> | undefined;
  let resumeOnReload = false;
  // Keep provider totals separate from the workflow's replay-time budget cursor.
  let settled = zeroWorkflowUsage();
  let attempts = 0;
  let incomplete = false;
  function addObservation(
    total: WorkflowUsage,
    next: WorkflowUsage | undefined,
  ) {
    if (!next) return total;
    return addWorkflowUsage(total, {
      input: next.input,
      output: next.output,
      cacheRead: next.cacheRead,
      cacheWrite: next.cacheWrite,
      turns: next.turns,
      cost: next.costUsd,
      costSource: next.costSource,
    });
  }
  function settle(op: Operation, success: boolean) {
    if (!success || !op.observed) incomplete = true;
    settled = addObservation(settled, op.observed);
    op.active = false;
    op.observed = undefined;
  }
  const definitions = new Map<string, string>();
  // Boundary records occupy dispatch slots but never count as model calls.
  const boundaries = new Map<number, { key: string; request: string }>();
  function recordRetry(op: Operation, feedback: string, partial: boolean) {
    settle(op, !partial);
    op.child = undefined;
    op.feedback = feedback;
    op.retries = (op.retries ?? 0) + 1;
  }
  let flow: ReportableFlow | undefined;
  let gateReadyAt: number | undefined;
  const operations: Operation[] = [];
  function checkPlanStart(plan: PlanIndex | undefined, id: string) {
    if (!plan) return;
    const eligible = skipped.size
      ? plan.tasks.filter((task) => !skipped.has(task.id))
      : plan.tasks;
    const task = eligible[operations.length];
    if (!task || task.id !== id) throw invalid();
    // Tasks within one parallel phase can start together. Every earlier
    // phase and every preceding sequential task must have committed first.
    const previous = eligible[operations.length - 1];
    if (
      (task.mode === "sequence" || previous?.phase !== task.phase) &&
      operations.some((op) => !op.result)
    )
      throw invalid();
  }
  const calls: Operation[] = [];
  const seen = new Map<string, Operation>();
  // The physical position of a result gives both its response ordinal and
  // the number of dispatches that must precede its delivery on cold replay.
  const responses: { operation: Operation; after: number }[] = [];
  const invalid = () =>
    new Error(
      "replay_diverged: invalid checkpoint or changed workflow inputs.",
    );
  function applyRevision(record: Extract<Entry, { kind: "revision" }>) {
    if (
      !savedPlan ||
      terminal ||
      record.runEpoch !== runEpoch ||
      record.baseRevision !== revision
    )
      throw invalid();
    if (record.change.action === "append") {
      const { ids, mode, phaseHash, promptBytes } = record.change;
      const known = new Set(savedPlan.tasks.map((task) => task.id));
      if (ids.some((id) => known.has(id)) || new Set(ids).size !== ids.length)
        throw new Error("Task ID already used in this plan.");
      if (
        known.size + ids.length > MAX_TOTAL_AGENTS ||
        savedPlan.promptBytes + promptBytes > 1024 * 1024
      )
        throw new Error("Plan exceeds task or prompt limits.");
      const phase = savedPlan.tasks.at(-1)!.phase + 1;
      if (supplied) {
        const proposed = supplied.plan.phases[phase - 1];
        if (!proposed || digest(proposed) !== phaseHash) throw invalid();
      }
      savedPlan.tasks.push(...ids.map((id) => ({ id, phase, mode })));
      savedPlan.promptBytes += promptBytes;
      revision++;
      return;
    }
    const { action, taskId } = record.change;
    const op = seen.get(taskId);
    if (
      !savedPlan.tasks.some((task) => task.id === taskId) ||
      op?.attempt ||
      op?.result ||
      skipped.has(taskId)
    )
      throw new Error("Only pending or blocked tasks can change.");
    if (action === "block") {
      if (blockedIds.has(taskId)) throw new Error("Task already blocked.");
      blockedIds.add(taskId);
    } else if (action === "unblock") {
      if (!blockedIds.delete(taskId)) throw new Error("Task is not blocked.");
    } else {
      blockedIds.delete(taskId);
      skipped.add(taskId);
      // A parallel task may have registered its start but never acquired a
      // dispatcher permit. Remove just that slot from the replay projection.
      if (op) {
        const slot = calls.indexOf(op);
        if (slot < 0) throw invalid();
        calls.splice(slot, 1);
        operations.splice(operations.indexOf(op), 1);
        for (const item of responses) if (item.after > slot) item.after--;
      }
    }
    revision++;
  }
  function applyApproval(record: RequestRecord | DecisionRecord) {
    if (
      !savedPlan ||
      terminal ||
      record.runEpoch !== runEpoch ||
      record.baseRevision !== revision
    )
      throw invalid();
    if (record.kind === "approval_request") {
      if (
        requests.has(record.requestId) ||
        record.version !== requests.size + 1 ||
        record.version > approvalLimit
      )
        throw invalid();
      requests.set(record.requestId, record);
      return;
    }
    const request = requests.get(record.requestId);
    if (
      !request ||
      decisions.has(record.requestId) ||
      record.requestHash !== digest(request) ||
      record.version !== request.version ||
      record.policyHash !== request.policyHash ||
      record.owner.id !== request.owner.id ||
      record.owner.generation !== request.owner.generation ||
      record.baseRevision !== request.baseRevision ||
      record.runEpoch !== request.runEpoch
    )
      throw invalid();
    decisions.set(record.requestId, record.approved);
    if (!record.approved) return;
    if (request.change.action === "budget") {
      if (planBudget === undefined || request.change.budget <= planBudget)
        throw invalid();
      planBudget = request.change.budget;
      revision++;
    } else
      applyRevision({
        kind: "revision",
        runEpoch,
        baseRevision: revision,
        change: request.change,
      });
  }
  function applyGateRequested(record: GateRequestRecord) {
    if (!flow || terminal || !flow.gate || record.runEpoch !== runEpoch)
      throw invalid();
    if (record.id !== flow.gate.id) throw invalid();
    if (
      gateRequests.has(record.id) ||
      gateDecisions.has(record.id) ||
      pendingGateId !== undefined
    )
      throw invalid();
    if (
      record.requestedAt >= record.deadline ||
      record.deadline - record.requestedAt !== flow.gate.policy.timeoutMs
    )
      throw invalid();
    gateRequests.set(record.id, record);
    gateMeta.set(record.id, {
      owner: flow.gate.owner,
      fingerprint: digest(flow.gate),
      ...(flow.gate.policy.transfer
        ? { transfer: { ...flow.gate.policy.transfer } }
        : {}),
    });
    pendingGateId = record.id;
  }
  function applyGateDecided(record: GateDecisionRecord) {
    if (!flow || terminal || !flow.gate || record.runEpoch !== runEpoch)
      throw invalid();
    const request = gateRequests.get(record.id);
    if (
      !request ||
      gateDecisions.has(record.id) ||
      pendingGateId !== record.id ||
      flow.gate.id !== record.id
    )
      throw invalid();
    if (
      record.runEpoch < request.runEpoch ||
      record.decidedAt < request.requestedAt ||
      (record.decision.action === "expired"
        ? record.decidedAt < request.deadline
        : record.decidedAt >= request.deadline)
    )
      throw invalid();
    try {
      requireFlowProvider().validateDecision(flow.gate, record.decision);
      flow.decide(record.id, record.decision);
    } catch {
      throw invalid();
    }
    gateDecisions.set(record.id, record);
    gateOrder.push(record.id);
    pendingGateId = undefined;
  }
  const { files, temps } = journalFiles(dir, reminder);
  // Each immutable segment is published as one unit. Only the first has
  // two lines, so creation and the initial claim cannot be separated by a crash.
  let segmented = files.length === 0;
  const chainRoot = (initial: string) => digest([initial, creation]);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const filename = () => String(index).padStart(8, "0") + ".json";
  for (const name of files) {
    if (name !== filename()) throw invalid();
    const fd = openSync(
      join(dir, name),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    let decoded: unknown;
    try {
      const stat = fstatSync(fd);
      bytes += stat.size;
      if (
        !stat.isFile() ||
        stat.size > maxRecord ||
        bytes > (reminder ? 256 * 1024 : maxHistory)
      )
        throw invalid();
      const data = decoder.decode(readFileSync(fd));
      if (!index) segmented = data.startsWith("{");
      if (segmented) {
        const prefix = index === 0 ? creation + "\n" : "";
        if (!data.startsWith(prefix) || !data.endsWith("\n")) throw invalid();
        const line = data.slice(prefix.length, -1);
        decoded = JSON.parse(line);
        if (JSON.stringify(decoded) !== line) throw invalid();
      } else decoded = JSON.parse(data);
    } finally {
      closeSync(fd);
    }
    if (!Array.isArray(decoded) || decoded.length !== 2) throw invalid();
    const record: unknown = decoded[0];
    if (!Value.Check(entry, record)) throw invalid();
    // After explicit cancellation the runner may still report usage while draining.
    if (
      terminal &&
      record.kind !== "release" &&
      !(
        terminal.kind === "cancelled" &&
        owner &&
        (record.kind === "observe" || record.kind === "failed")
      )
    )
      throw invalid();
    // The chain is rooted in the original plan. Appended phases have their
    // own digest; neither original nor appended prompts are stored here.
    if (!index && supplied && record.kind === "claim" && record.plan) {
      const { plan, script, budget, model } = supplied;
      const original = {
        name: plan.name,
        phases: plan.phases.slice(0, record.plan.tasks.at(-1)!.phase),
      };
      previous =
        seed =
        definition =
          digest([
            1,
            script,
            false,
            original,
            record.planBudget ?? budget,
            model,
          ]);
    }
    if (record.kind === "claim" && record.definition) {
      if (seed && record.definition !== seed) throw invalid();
      seed = record.definition;
      if (legacy) {
        if (digest([seed, legacy.record]) !== legacy.hash) throw invalid();
        legacy = undefined;
      }
    }
    if (!index && segmented) {
      if (
        record.kind !== "claim" ||
        !record.definition ||
        record.runEpoch !== 1 ||
        !seed
      )
        throw invalid();
      previous = chainRoot(seed);
    } else if (!index && !previous) previous = seed;
    if (typeof decoded[1] !== "string" || !/^[a-f0-9]{64}$/.test(decoded[1]))
      throw invalid();
    if (!previous) {
      if (index || record.kind !== "claim") throw invalid();
      legacy = { record, hash: decoded[1] };
    } else if (decoded[1] !== digest([previous, record])) throw invalid();
    previous = decoded[1];
    index++;
    const last = operations.at(-1);
    switch (record.kind) {
      case "approval_request":
      case "approval_decision":
        applyApproval(record);
        break;
      case "flow_gate_requested":
        applyGateRequested(record);
        break;
      case "flow_gate_decided":
        applyGateDecided(record);
        break;
      case "revision":
        applyRevision(record);
        break;
      case "done":
      case "cancelled":
        if (
          !runEpoch ||
          record.runEpoch !== runEpoch ||
          (member && record.notice && member.jobId !== record.notice.jobId) ||
          (record.kind === "done" &&
            (!owner ||
              flow?.gate ||
              flow?.next() ||
              (savedPlan &&
                operations.length + skipped.size !== savedPlan.tasks.length) ||
              operations.some((op) => !op.result)))
        )
          throw invalid();
        terminal = record;
        break;
      case "claim":
        if (record.rootSnapshot) {
          if (runEpoch || record.plan) throw invalid();
          rootSnapshot = record.rootSnapshot;
        }
        if (blockedIds.size) throw invalid();
        if (record.plan) {
          if (
            runEpoch !== 0 ||
            record.plan.tasks.some((task, i, tasks) => {
              const prior = tasks[i - 1];
              return !prior
                ? task.phase !== 1
                : task.phase === prior.phase
                  ? task.mode !== prior.mode
                  : task.phase !== prior.phase + 1;
            }) ||
            new Set(record.plan.tasks.map((task) => task.id)).size !==
              record.plan.tasks.length
          )
            throw invalid();
          savedPlan = record.plan;
          planBudget = record.planBudget;
        }
        runEpoch++;
        if (record.runEpoch !== undefined) {
          if (record.runEpoch !== runEpoch) throw invalid();
          versioned = true;
        } else if (versioned || record.processStart) throw invalid();
        resumeOnReload = record.resumeOnReload === true;
        member = record.member;
        owner = record;
        break;
      case "release":
        if (!owner) throw invalid();
        owner = undefined;
        break;
      case "definition":
        if (
          !owner ||
          savedPlan ||
          definitions.has(record.path) ||
          record.hash !== digest([record.path, record.script])
        )
          throw invalid();
        definitions.set(record.path, record.script);
        break;
      case "boundary":
        if (!owner || savedPlan) throw invalid();
        boundaries.set(calls.length + boundaries.size, {
          key: record.key,
          request: record.request,
        });
        break;
      case "flow_task":
        if (!owner || flow || savedPlan || calls.length || boundaries.size)
          throw invalid();
        flow = new (requireFlowProvider().FlowRun)(
          requireFlowProvider().validateFlowTask(record.task),
          record.newId,
        );
        break;
      case "start": {
        const operation: Operation = record;
        if (flow) {
          const next = flow
            .pendingSteps()
            .find((step) => !seen.has(step.operation));
          if (!next || next.operation !== record.id) throw invalid();
          operation.flowRole = next.role;
        } else if (record.queuedAt !== undefined) throw invalid();
        if (!owner || seen.has(record.id)) throw invalid();
        checkPlanStart(savedPlan, record.id);
        operations.push(record);
        calls.push(record);
        seen.set(record.id, record);
        break;
      }
      case "join": {
        const op = seen.get(record.id);
        if (savedPlan || !owner || !op || op.result) throw invalid();
        calls.push(op);
        break;
      }
      case "dispatch": {
        const op = seen.get(record.id);
        if (
          !owner ||
          !op ||
          op.result ||
          skipped.has(record.id) ||
          op.child ||
          (flow && op.attempt) ||
          record.attempt !== (op.attempt ?? 0) + 1
        )
          throw invalid();
        if (op.active && !op.child) settle(op, false);
        op.fallback = false;
        op.attempt = record.attempt;
        op.dispatchEpoch = runEpoch;
        op.failed = false;
        op.active = true;
        attempts++;
        break;
      }
      case "child_started": {
        const op = seen.get(record.id);
        if (
          !owner ||
          !op?.active ||
          !op.child?.submitted ||
          op.attempt !== record.attempt ||
          op.child.epoch !== record.epoch ||
          op.child.nonce !== record.nonce ||
          op.child.turn
        )
          throw invalid();
        op.child.turn = record.turn;
        op.child.wrapperHash = record.wrapperHash;
        break;
      }
      case "intent":
      case "assigned":
      case "submitted":
      case "fallback": {
        const op = seen.get(record.id);
        if (
          !owner ||
          !op?.active ||
          op.attempt !== record.attempt ||
          op.fallback
        )
          throw invalid();
        if (record.kind === "intent") {
          if (op.child || record.child.epoch !== runEpoch) throw invalid();
          op.child = { ...record.child };
        } else if (record.kind === "fallback") {
          if (op.child) throw invalid();
          op.fallback = true;
        } else if (record.kind === "assigned") {
          if (!op.child || op.child.pane || op.child.epoch !== runEpoch)
            throw invalid();
          op.child.pane = record.pane;
        } else {
          if (
            !op.child?.pane ||
            op.child.submitted ||
            op.child.epoch !== runEpoch
          )
            throw invalid();
          op.child.submitted = true;
        }
        break;
      }
      case "observe":
      case "failed": {
        const op = seen.get(record.id);
        if (!owner || !op?.active || op.attempt !== record.attempt)
          throw invalid();
        if (record.kind === "observe") op.observed = record.usage;
        else {
          if (record.childOutcome) {
            if (!savedPlan || !op.child?.submitted) throw invalid();
            op.child = undefined;
          } else if (op.child) throw invalid();
          op.failed = true;
          settle(op, false);
        }
        break;
      }
      case "schema_retry": {
        const op = seen.get(record.id);
        if (
          !owner ||
          !op?.structured ||
          !op.active ||
          record.attempt !== op.attempt ||
          (op.retries ?? 0) >= SCHEMA_RETRIES - 1
        )
          throw invalid();
        recordRetry(op, record.feedback, record.partial);
        break;
      }
      case "result": {
        // Sequential stage-1 records referred to the last start implicitly.
        const operation = record.id === undefined ? last : seen.get(record.id);
        if (!owner || !operation || operation.result) throw invalid();
        if (
          (record.endedAt !== undefined &&
            (!flow || record.endedAt < (operation.queuedAt ?? 0))) ||
          (record.startedAt !== undefined &&
            (record.endedAt === undefined ||
              record.startedAt < (operation.queuedAt ?? 0) ||
              record.startedAt > record.endedAt))
        )
          throw invalid();
        if (
          (record.agentOutcome
            ? savedPlan ||
              !record.attempt ||
              !validAgentOutcome(record.agentOutcome, record.value) ||
              record.schemaOutcome
            : !!operation.structured !== !!record.schemaOutcome) ||
          (record.schemaOutcome === "exhausted" &&
            (record.value !== "null" ||
              operation.retries !== SCHEMA_RETRIES - 1))
        )
          throw invalid();
        if (record.attempt !== undefined) {
          if (!operation.active || operation.attempt !== record.attempt)
            throw invalid();
          settle(operation, !record.partial);
        } else {
          if (operation.tracked || operation.attempt) throw invalid();
          // Older records contain only the cumulative total, not retry history.
          settled = { ...record.usage };
          attempts++;
          incomplete = true;
        }
        flow?.accept(
          operation.id,
          record.agentOutcome ? null : record.value,
          record.agentOutcome === "rejected" ? record.value : undefined,
        );
        if (flow?.gate) gateReadyAt = record.endedAt;
        operation.result = record;
        responses.push({ operation, after: calls.length + boundaries.size });
        break;
      }
      default:
        return assertNever(record);
    }
  }
  if (legacy)
    throw new Error("Legacy checkpoint needs manual replay before inspection.");
  // Do not run an external process probe on the context path. An ambiguous
  // live PID only suppresses a reminder; normal recovery verifies identity.
  const running =
    !!owner &&
    !(
      owner.pid === process.pid &&
      owner.claimId &&
      closedClaims.get(dir) === owner.claimId
    ) &&
    live(reminder ? { kind: "claim", pid: owner.pid } : owner);
  let uncertain = false;
  function append(record: Entry, authorized?: () => boolean) {
    if (!assertLease) throw new Error("A workflow writer lease is required.");
    checkDirectories();
    assertLease();
    if (uncertain && record.kind !== "release")
      throw new Error(
        "Checkpoint publication uncertain. Reopen before writing.",
      );
    const first = segmented && index === 0;
    if (
      first &&
      (!previous || record.kind !== "claim" || record.runEpoch !== 1)
    )
      throw invalid();
    const hash = digest([first ? chainRoot(previous!) : previous, record]);
    const data =
      (first ? creation + "\n" : "") +
      JSON.stringify([record, hash]) +
      (segmented ? "\n" : "");
    const size = Buffer.byteLength(data);
    // A lower host limit cannot prevent cancellation or release of a prior claim.
    const closing = record.kind === "release" || record.kind === "cancelled";
    const limit = closing ? maxHistory : writerLimit();
    if (
      !Value.Check(entry, record) ||
      size > maxRecord ||
      bytes + size + (closing ? (record.kind === "release" ? 0 : 128) : 384) >
        limit
    )
      throw new Error("Invalid or oversized workflow checkpoint.");
    const temp = join(dir, ".workflow-" + randomUUID() + ".tmp");
    const fd = openSync(temp, "wx", 0o600);
    let closeFailure: unknown;
    // Keep the descriptor open through publication and cleanup so the
    // original inode cannot be recycled while we check its pathname.
    function checkScratch() {
      const scratch = fstatSync(fd, { bigint: true });
      const stat = lstatSync(temp, { bigint: true });
      if (
        !stat.isFile() ||
        stat.dev !== scratch.dev ||
        stat.ino !== scratch.ino
      )
        throw new Error("Workflow checkpoint scratch file changed.");
    }
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
      try {
        if (
          (record.kind === "revision" ||
            record.kind === "approval_request" ||
            record.kind === "approval_decision") &&
          !authorized?.()
        )
          throw new Error("The plan owner changed.");
        assertLease();
        checkDirectories();
        checkScratch();
        if (
          record.kind === "flow_gate_decided" &&
          record.decision.action !== "expired"
        ) {
          if (!authorized?.()) throw new Error("The gate owner changed.");
          if (Date.now() >= gateRequests.get(record.id)!.deadline)
            throw new Error("Gate expired.");
        }
        linkSync(temp, join(dir, filename()));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST")
          throw new Error(
            "Workflow checkpoint changed during update. Read status before retrying.",
          );
        throw error;
      }
      index++;
      previous = hash;
      bytes += size;
    } finally {
      try {
        checkDirectories();
        checkScratch();
        unlinkSync(temp);
      } catch {
        /* Scratch is not authority. Never hide the write error or skip directory sync. */
      } finally {
        try {
          closeSync(fd);
        } catch (error) {
          closeFailure = error;
        }
      }
    }
    try {
      checkDirectories();
      syncDirectory(dir);
      checkDirectories();
      if (closeFailure) throw closeFailure;
    } catch (error) {
      // The immutable slot may already be visible to the next reader. Never
      // append a second outcome from this stale in-memory projection.
      uncertain = true;
      if (record.kind === "claim" && record.claimId)
        rememberClosed(dir, record.claimId);
      throw new Error(
        `Checkpoint directory sync failed: ${error instanceof Error ? error.message : String(error)}. The record may already exist. Read status before retrying.`,
        { cause: error },
      );
    }
  }
  for (const op of operations) {
    if (!running && op.active && !op.child) settle(op, false);
    if (!op.tracked) incomplete = true;
  }
  function usage(includeActive = true): WorkflowUsage {
    let total = settled;
    let partial = incomplete;
    for (const op of operations)
      if (op.active && includeActive) {
        total = addObservation(total, op.observed);
        partial = true;
      }
    return {
      ...total,
      attempts,
      completeness: partial ? "lower_bound" : "exact",
    };
  }
  function inspect(cancelEpoch?: number, viewer?: ApprovalOwner) {
    if (!runEpoch) return undefined;
    if (cancelEpoch !== undefined) {
      if (cancelEpoch !== runEpoch)
        throw new Error("Checkpoint epoch is stale.");
      if (!terminal) {
        if (running)
          throw new Error("Cancel the live job with its workflow ID.");
        terminal = { kind: "cancelled", runEpoch };
        append(terminal);
      }
    }
    const pendingSteps = flow?.pendingSteps() ?? [];
    const pendingStep = flow?.next();
    const cancelled = terminal?.kind === "cancelled";
    const gate = flow?.gate;
    const gateRequest = gate ? gateRequests.get(gate.id) : undefined;
    const pendingGate =
      !cancelled && gate && gateRequest && !gateDecisions.has(gate.id)
        ? gateRequest
        : undefined;
    const uncertainIds = !running
      ? pendingSteps
          .filter((step) => !!seen.get(step.operation)?.attempt)
          .map((step) => step.operation)
      : [];
    const uncertain = uncertainIds.length > 0;
    return {
      status:
        terminal?.kind ??
        (running ? ("running" as const) : ("interrupted" as const)),
      runEpoch,
      usage: usage(),
      ...(flow
        ? {
            flow: {
              id: flow.task.id,
              version: flow.task.version,
              owner: flow.currentOwner.role,
              ownerGeneration: flow.generation,
              ...(flow.currentId ? { instanceId: flow.currentId } : {}),
              history: flow.visibleHistory.map((event) => ({ ...event })),
              state: cancelled
                ? "cancelled"
                : pendingGate
                  ? "waiting"
                  : uncertain
                    ? "uncertain"
                    : pendingStep || gate
                      ? running
                        ? "running"
                        : "interrupted"
                      : flow.result().state,
              ...(pendingGate
                ? {
                    gate: {
                      id: gate!.id,
                      deadline: pendingGate.deadline,
                      revision: gate!.revision,
                      questionCount: gate!.policy.questions.length,
                    },
                  }
                : {}),
              uncertainIds,
              timings: operations.flatMap((op) =>
                op.queuedAt === undefined || !op.flowRole
                  ? []
                  : [
                      {
                        operation: op.id,
                        role: op.flowRole,
                        queuedAt: op.queuedAt,
                        ...(op.result?.startedAt !== undefined
                          ? { startedAt: op.result.startedAt }
                          : {}),
                        ...(op.result?.endedAt !== undefined
                          ? { endedAt: op.result.endedAt }
                          : {}),
                      },
                    ],
              ),
              decisions: gateOrder.map((gateId) => {
                const decision = gateDecisions.get(gateId)!;
                const request = gateRequests.get(gateId)!;
                const meta = gateMeta.get(gateId)!;
                return {
                  action: decision.decision.action,
                  requestedAt: request.requestedAt,
                  decidedAt: decision.decidedAt,
                  from: meta.owner,
                  ...(decision.decision.action === "transfer" && meta.transfer
                    ? {
                        to: meta.transfer.role,
                        reason: meta.transfer.reason,
                      }
                    : {}),
                };
              }),
              next: pendingStep && !cancelled ? { ...pendingStep } : null,
              pending: cancelled
                ? []
                : pendingSteps.map((step) => ({ ...step })),
              reason: cancelled
                ? "cancelled"
                : gate
                  ? null
                  : uncertain
                    ? "unconfirmed_dispatch"
                    : pendingStep
                      ? null
                      : flow.result().reason,
            },
          }
        : {}),
      ...(planBudget !== undefined ? { budgetTotal: planBudget } : {}),
      ...(requests.size
        ? {
            approvals: [...requests.values()].map((r) => ({
              requestId: r.requestId,
              action: r.change.action,
              version: r.version,
              status: decisions.has(r.requestId)
                ? decisions.get(r.requestId)
                  ? "approved"
                  : "denied"
                : terminal ||
                    r.runEpoch !== runEpoch ||
                    r.baseRevision !== revision ||
                    (viewer &&
                      (viewer.id !== r.owner.id ||
                        viewer.generation !== r.owner.generation)) ||
                    r.policyHash !== approvalPolicy()
                  ? "stale"
                  : "pending",
            })),
          }
        : {}),
      ...(savedPlan
        ? {
            plan: {
              name: savedPlan.name,
              revision,
              tasks: savedPlan.tasks.map((task) => {
                const op = seen.get(task.id);
                let status = "pending";
                if (skipped.has(task.id)) status = "skipped";
                else if (op?.result) status = "done";
                else if (terminal?.kind === "cancelled") status = "cancelled";
                else if (blockedIds.has(task.id)) status = "blocked";
                else if (op?.failed) status = "failed";
                else if (op?.attempt)
                  status =
                    running && op.active && op.dispatchEpoch === runEpoch
                      ? "running"
                      : "interrupted";
                return {
                  id: task.id,
                  phase: task.phase,
                  status,
                  attempts: op?.attempt ?? 0,
                };
              }),
            },
          }
        : {}),
      ...(resumeOnReload ? { resumeOnReload: true } : {}),
      ...(operations.some((op) => op.fallback || op.child)
        ? {
            processes: operations
              .filter((op) => op.child || op.fallback)
              .map((op) => ({
                id: op.id,
                attempt: op.attempt!,
                stage: op.fallback
                  ? "fallback"
                  : op.result
                    ? "done"
                    : op.child?.turn
                      ? "started"
                      : op.child?.submitted
                        ? "submitted"
                        : op.child?.pane
                          ? "assigned"
                          : "intent",
              })),
          }
        : {}),
      ...(terminal?.kind === "done" ? { result: terminal.result } : {}),
    };
  }
  function checkApproval(epoch: number, base: number) {
    if (
      !savedPlan ||
      terminal ||
      running ||
      epoch !== runEpoch ||
      base !== revision
    )
      throw new Error(
        "Stale epoch or revision, or the plan is not interrupted.",
      );
  }
  function requestApproval(
    epoch: number,
    base: number,
    change: PlanChange | Proposal,
    owner: ApprovalOwner,
    authorized: () => boolean,
    source: "tool" | "command",
  ) {
    checkApproval(epoch, base);
    if (
      requests.size >= (source === "tool" ? approvalLimit / 2 : approvalLimit)
    )
      throw new Error("Approval request limit reached.");
    const proposed = change.action === "budget" ? change : storedChange(change);
    if (proposed.action === "budget") {
      if (
        !Value.Check(budgetChange, proposed) ||
        planBudget === undefined ||
        proposed.budget <= planBudget
      )
        throw new Error("Supply a higher total output budget.");
    } else {
      // Validate using this disposable projection. Only the request is written.
      applyRevision({
        kind: "revision",
        runEpoch,
        baseRevision: base,
        change: proposed,
      });
    }
    const record: RequestRecord = {
      kind: "approval_request",
      owner: { id: owner.id, generation: owner.generation },
      requestId: randomUUID(),
      runEpoch,
      baseRevision: base,
      version: requests.size + 1,
      policyHash: approvalPolicy(),
      change: proposed,
    };
    append(record, authorized);
    return record;
  }
  function reviewApproval(
    epoch: number,
    base: number,
    requestId: string,
    owner: ApprovalOwner,
  ) {
    checkApproval(epoch, base);
    const request = requests.get(requestId);
    if (
      !request ||
      decisions.has(requestId) ||
      request.owner.id !== owner.id ||
      request.owner.generation !== owner.generation ||
      request.policyHash !== approvalPolicy() ||
      request.runEpoch !== epoch ||
      request.baseRevision !== base
    )
      throw new Error("Missing, stale or consumed approval request.");
    return request;
  }
  function decideApproval(
    input: RequestRecord,
    approved: boolean,
    owner: ApprovalOwner,
    authorized: () => boolean,
  ) {
    const request = reviewApproval(
      input.runEpoch,
      input.baseRevision,
      input.requestId,
      owner,
    );
    if (digest(request) !== digest(input))
      throw new Error("Approval request changed.");
    const { change, kind, ...binding } = request;
    const record: DecisionRecord = {
      ...binding,
      kind: "approval_decision",
      requestHash: digest(request),
      approved,
    };
    applyApproval(record);
    append(record, authorized);
    return revision;
  }
  function reviewGate(epoch: number, id: string) {
    if (!flow || terminal || running || epoch !== runEpoch)
      throw new Error("Stale epoch or the gate is not interrupted.");
    const gate = flow.gate;
    const proposal = flow.proposal;
    if (proposal == null) throw invalid();
    const request = gateRequests.get(id);
    if (
      !gate ||
      gate.id !== id ||
      !request ||
      pendingGateId !== id ||
      gateDecisions.has(id)
    )
      throw new Error("Missing, stale or consumed gate.");
    if (Date.now() >= request.deadline) throw new Error("Gate expired.");
    return {
      id: gate.id,
      proposal,
      policy: structuredClone(gate.policy),
      revision: gate.revision,
      generation: gate.generation,
      owner: gate.owner,
      deadline: request.deadline,
    };
  }
  function decideGate(
    epoch: number,
    id: string,
    decision: GateDecision,
    authorized: () => boolean,
  ) {
    const gate = reviewGate(epoch, id);
    if (decision.action === "expired")
      throw new Error("Only the system can expire a gate.");
    requireFlowProvider().validateDecision(gate, decision);
    const request = gateRequests.get(id)!;
    const decidedAt = Date.now();
    if (decidedAt >= request.deadline) throw new Error("Gate expired.");
    const record: GateDecisionRecord = {
      kind: "flow_gate_decided",
      runEpoch,
      id,
      decidedAt,
      decision: { action: decision.action, answers: [...decision.answers] },
    };
    applyGateDecided(record);
    append(record, authorized);
  }
  return {
    rootForResume(epoch: number, args: unknown, model: string) {
      validateClaim(epoch);
      if (!rootSnapshot || rootSnapshot.budget === null)
        throw new Error(
          "No saved root script. Supply the original workflow inputs.",
        );
      const { script, budget, name, interactive } = rootSnapshot;
      if (
        !model ||
        digest([
          1,
          script,
          args === undefined,
          args,
          budget,
          model,
          ...(interactive ? ["interactive"] : []),
        ]) !== seed
      )
        throw invalid();
      return { script, budget, name, ...(interactive ? { interactive } : {}) };
    },
    notice: () => {
      if (terminal?.notice)
        return {
          ...terminal.notice,
          status: terminal.kind,
          runEpoch,
          groupId: member?.groupId,
        };
      if (!member) return undefined;
      // A stopped attempt is not a completed workflow. Report it as an
      // interruption without resuming or claiming the saved run.
      const status =
        terminal?.kind ??
        (running ? ("running" as const) : ("interrupted" as const));
      return {
        jobId: member.jobId,
        status,
        runEpoch,
        groupId: member.groupId,
        completedAt: member.registeredAt,
      };
    },
    inspect,
    visibleReports: () => flow?.visibleReports?.(),
    claim,
    requestApproval,
    reviewApproval,
    decideApproval,
    reviewGate,
    decideGate,
  };
  function validateClaim(expectedEpoch?: number) {
    if (expectedEpoch !== undefined) {
      if (!runEpoch || runEpoch !== expectedEpoch)
        throw new Error("Checkpoint epoch is stale.");
      if (terminal) throw new Error("Cannot resume a terminal checkpoint.");
    }
    if (running) throw new Error("Workflow checkpoint already in use.");
    if (terminal?.kind === "cancelled")
      throw new Error("Workflow checkpoint cancelled.");
    const pendingGate =
      flow?.gate && pendingGateId === flow.gate.id
        ? gateRequests.get(flow.gate.id)
        : undefined;
    if (pendingGate && Date.now() < pendingGate.deadline)
      throw new Error("Flow gate is waiting for a decision.");
  }
  function claim(
    expectedEpoch?: number,
    allowReload = false,
    plan?: PlanIndex,
    expectedRevision?: number,
    rootInput?: Static<typeof rootDefinition>,
  ) {
    if (rootSnapshot && rootSnapshot.script !== rootInput?.script)
      throw invalid();
    if (
      (expectedRevision !== undefined || revision > 1) &&
      (!plan ||
        !runEpoch ||
        expectedEpoch === undefined ||
        expectedRevision !== revision)
    )
      throw new Error(
        "Stale or missing plan revision. Read status before retrying.",
      );
    if (blockedIds.size)
      throw new Error("Plan is blocked. Unblock or skip blocked tasks first.");
    if (
      runEpoch &&
      (savedPlan || plan) &&
      (!plan || !savedPlan || digest(plan) !== digest(savedPlan))
    )
      throw invalid();
    if (planBudget !== undefined && supplied?.budget !== planBudget)
      throw new Error("Use the approved workflow budget.");
    validateClaim(expectedEpoch);
    if (flow?.task.gate && options.noticeGroupId !== undefined)
      throw new Error("Grouped completion cannot wait for a human gate.");
    const claimId = randomUUID();
    // Linking the next immutable slot selects one winner. Every subsequent
    // record is bound to that claim by the hash chain, including release.
    if (!terminal) {
      // Save membership before dispatch. An index file alone cannot admit a
      // member: discovery verifies the job ID against the latest claim.
      if (options.noticeGroupId !== undefined) {
        if (!options.noticeJobId || !Value.Check(id, options.noticeGroupId))
          throw new Error("Invalid workflow notification group.");
        const hint = prepareNotice(
          root,
          realCwd,
          sessionId,
          runId,
          options.noticeJobId,
        );
        member = {
          jobId: hint.jobId,
          groupId: options.noticeGroupId,
          registeredAt: hint.completedAt,
        };
      } else member = undefined;
      runEpoch++;
      append({
        kind: "claim",
        claimId,
        ...(runEpoch === 1 && rootInput ? { rootSnapshot: rootInput } : {}),
        ...(member ? { member } : {}),
        ...(runEpoch === 1 && plan
          ? { plan, planBudget: supplied?.budget ?? undefined }
          : {}),
        definition,
        pid: process.pid,
        processStart: processStart(process.pid),
        ...(allowReload ? { resumeOnReload: true as const } : {}),
        runEpoch,
      });
      closedClaims.delete(dir);
      collectOldTemps(dir, temps);
    }
    function noticeFields() {
      if (!options.noticeJobId) return {};
      assertLease?.();
      return {
        notice: prepareNotice(
          root,
          realCwd,
          sessionId,
          runId,
          options.noticeJobId,
        ),
      };
    }
    const historyLength = calls.length + boundaries.size;
    let flowClaimed = false;
    let boundaryCount = 0;
    let cursor = 0;
    let responseCursor = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    const waiting = new Set<Operation>();
    const blocked = new Set<(error: Error) => void>();
    function deliver(operation: Operation) {
      if (!operation.result || !operation.waiters) throw invalid();
      const result = operation.result;
      operation.waiters.forEach((resolve, index) =>
        resolve({ result, duplicate: index !== 0 }),
      );
      operation.waiters = [];
    }
    function advance() {
      if (closed) return;
      while (
        responseCursor < responses.length &&
        responses[responseCursor].after <= cursor
      ) {
        deliver(responses[responseCursor++].operation);
      }
      if (cursor < historyLength) return;
      // Do not let unfinished attempts overtake any recorded response.
      for (const op of waiting) op.waiters![0](undefined);
      waiting.clear();
      blocked.clear();
    }
    return {
      runEpoch,
      interactive: rootInput?.interactive === true,
      isSkipped: (taskId: string) => skipped.has(taskId),
      definition(path: string, load: () => string | null) {
        if (closed) throw invalid();
        const saved = definitions.get(path);
        if (saved !== undefined) return saved;
        if (terminal) throw invalid();
        const script = load();
        if (script == null)
          throw new Error("Checkpoint: saved workflow not found.");
        append({
          kind: "definition",
          path,
          script,
          hash: digest([path, script]),
        });
        definitions.set(path, script);
        return script;
      },
      boundary(key: string, request: string, legacyRequest?: string) {
        if (closed || plan || terminal?.kind === "cancelled") throw invalid();
        if (cursor < historyLength) {
          const expected = boundaries.get(cursor);
          if (
            expected?.key !== key ||
            (expected.request !== request && expected.request !== legacyRequest)
          )
            throw invalid();
        } else {
          if (terminal) throw invalid();
          append({ kind: "boundary", key, request });
        }
        cursor++;
        boundaryCount++;
        queueMicrotask(advance);
      },
      usage,
      startFlow(value: unknown) {
        if (
          closed ||
          plan ||
          flowClaimed ||
          cursor ||
          terminal?.kind === "cancelled"
        )
          throw invalid();
        const task = requireFlowProvider().validateFlowTask(value);
        if (rootInput?.interactive && task.owner.assignment)
          throw new Error(
            "Interactive Flow cannot use a pinned owner assignment.",
          );
        if (task.gate && member)
          throw new Error("Grouped completion cannot wait for a human gate.");
        if (flow) {
          if (digest(flow.task) !== digest(task)) throw invalid();
        } else {
          if (historyLength || terminal) throw invalid();
          const mode = task.owner.assignment?.mode;
          const newId =
            mode === "create" || mode === "prefer" ? randomUUID() : undefined;
          append({ kind: "flow_task", task, ...(newId ? { newId } : {}) });
          flow = new (requireFlowProvider().FlowRun)(task, newId);
        }
        flowClaimed = true;
        return new (requireFlowProvider().FlowRun)(task, flow.newId);
      },
      reconcileGate(
        run: FlowRun,
      ): { id: string; deadline: number } | undefined {
        if (
          closed ||
          terminal?.kind === "cancelled" ||
          uncertain ||
          !flowClaimed ||
          !flow
        )
          throw invalid();
        const gate = run.gate;
        if (!gate) return undefined;
        assertLease?.();
        const decided = gateDecisions.get(gate.id);
        if (decided) {
          if (gateMeta.get(gate.id)?.fingerprint !== digest(gate))
            throw invalid();
          try {
            run.decide(gate.id, decided.decision);
          } catch {
            throw invalid();
          }
          return undefined;
        }
        if (terminal || !flow.gate || digest(flow.gate) !== digest(gate))
          throw invalid();
        let request = gateRequests.get(gate.id);
        if (!request) {
          // A crash after the final result must not restart the review clock.
          const requestedAt = gateReadyAt ?? Date.now();
          const record: GateRequestRecord = {
            kind: "flow_gate_requested",
            runEpoch,
            id: gate.id,
            requestedAt,
            deadline: requestedAt + gate.policy.timeoutMs,
          };
          append(record);
          applyGateRequested(record);
          request = record;
        }
        if (Date.now() < request.deadline)
          return { id: gate.id, deadline: request.deadline };
        const decision: GateDecision = { action: "expired", answers: [] };
        const record: GateDecisionRecord = {
          kind: "flow_gate_decided",
          runEpoch,
          id: gate.id,
          decidedAt: Date.now(),
          decision,
        };
        append(record);
        applyGateDecided(record);
        try {
          run.decide(gate.id, decision);
        } catch {
          throw invalid();
        }
        return undefined;
      },
      cancel() {
        if (closed || terminal) return;
        append({
          kind: "cancelled",
          runEpoch,
          ...noticeFields(),
        });
        terminal = { kind: "cancelled", runEpoch };
      },
      retryState(operationId: string) {
        const op = seen.get(operationId);
        return { count: op?.retries ?? 0, feedback: op?.feedback ?? "" };
      },
      schemaRetry(operationId: string, feedback: string, partial: boolean) {
        const op = seen.get(operationId);
        if (
          closed ||
          terminal ||
          !op?.structured ||
          !op.active ||
          !op.attempt ||
          (op.retries ?? 0) >= SCHEMA_RETRIES - 1
        )
          throw invalid();
        append({
          kind: "schema_retry",
          id: operationId,
          attempt: op.attempt,
          feedback,
          partial,
        });
        recordRetry(op, feedback, partial);
      },
      // openCheckpoint spreads this handle. A getter would freeze the initial count.
      dispatchCount() {
        return attempts;
      },
      recovering(operationId: string) {
        return !!seen.get(operationId)?.child;
      },
      markFlowStarted(operationId: string) {
        const op = seen.get(operationId);
        if (
          closed ||
          terminal ||
          !flowClaimed ||
          !op?.active ||
          op.result ||
          op.startedAt !== undefined
        )
          throw invalid();
        assertLease?.();
        op.startedAt = Math.max(op.queuedAt ?? 0, Date.now());
      },
      dispatch(operationId: string, processMode = false) {
        const op = seen.get(operationId);
        if (closed || terminal || !op || op.result) throw invalid();
        const recovery = op.child;
        if (recovery && (!processMode || !op.active || !recovery.submitted))
          throw new Error(
            "Process launch is unresolved. Refusing to launch another child.",
          );
        if (flow && op.attempt) throw invalid();
        if (!recovery && op.active) throw invalid();
        const attempt = recovery ? op.attempt! : (op.attempt ?? 0) + 1;
        if (!recovery) {
          append({ kind: "dispatch", id: operationId, attempt });
          op.active = true;
          op.attempt = attempt;
          op.fallback = false;
          attempts++;
        }
        function guard() {
          if (
            closed ||
            terminal ||
            !op?.active ||
            op.attempt !== attempt ||
            op.fallback ||
            recovery
          )
            throw invalid();
        }
        const launch: ProcessLaunchJournal = {
          intent(paths) {
            guard();
            if (op.child) throw invalid();
            const child = { ...paths, nonce: randomUUID(), epoch: runEpoch };
            append({ kind: "intent", id: operationId, attempt, child });
            op.child = child;
            return child.nonce;
          },
          assigned(pane) {
            guard();
            if (!op.child || op.child.pane) throw invalid();
            append({ kind: "assigned", id: operationId, attempt, pane });
            op.child.pane = pane;
          },
          submit() {
            guard();
            if (!op.child?.pane || op.child.submitted) throw invalid();
            append({ kind: "submitted", id: operationId, attempt });
            op.child.submitted = true;
          },
          fallback() {
            guard();
            if (op.child)
              throw new Error(
                "Process launch is unresolved. Refusing fallback.",
              );
            append({ kind: "fallback", id: operationId, attempt });
            op.fallback = true;
          },
        };
        return {
          recovery,
          priorUsage: recovery ? op.observed : undefined,
          started(turn: string, wrapperHash: string) {
            if (
              closed ||
              terminal ||
              !op.active ||
              op.attempt !== attempt ||
              !recovery?.submitted
            )
              throw invalid();
            if (recovery.wrapperHash && recovery.wrapperHash !== wrapperHash)
              throw new Error("Recorded wrapper identity changed.");
            if (recovery.turn) {
              if (recovery.turn !== turn)
                throw new Error("Recorded child turn changed.");
              return;
            }
            append({
              kind: "child_started",
              id: operationId,
              attempt,
              epoch: recovery.epoch,
              nonce: recovery.nonce,
              wrapperHash,
              turn,
            });
            recovery.turn = turn;
            recovery.wrapperHash = wrapperHash;
          },
          launch: processMode && !recovery ? launch : undefined,
          observe(next: WorkflowUsage) {
            if (closed || !op.active || op.attempt !== attempt) return;
            // Re-reading a rotated or incomplete session must not erase a
            // known counter or charge the entire attempt a second time.
            if (op.observed && recovery) {
              const prior = op.observed;
              next = { ...next };
              for (const key of [
                "input",
                "output",
                "cacheRead",
                "cacheWrite",
                "turns",
              ] as const)
                next[key] = Math.max(prior[key], next[key]);
              next.totalTokens =
                next.input + next.output + next.cacheRead + next.cacheWrite;
              if (
                prior.costUsd > next.costUsd ||
                (prior.costUsd === next.costUsd &&
                  prior.costSource &&
                  (!next.costSource ||
                    next.costSource === "unavailable" ||
                    prior.costSource === "provider"))
              ) {
                next.costUsd = prior.costUsd;
                next.costSource = prior.costSource;
              }
            }
            if (op.observed && digest(op.observed) === digest(next))
              return op.observed;
            append({ kind: "observe", id: operationId, attempt, usage: next });
            op.observed = { ...next };
            return op.observed;
          },
          fail(childOutcome?: "error" | "cancelled") {
            if (closed || !op.active || op.attempt !== attempt) return;
            // Only a verified terminal event can release a submitted plan child.
            if (op.child && !(plan && op.child.submitted && childOutcome))
              return;
            append({
              kind: "failed",
              id: operationId,
              attempt,
              ...(op.child ? { childOutcome } : {}),
            });
            op.child = undefined;
            op.failed = true;
            settle(op, false);
          },
        };
      },
      begin(
        prompt: string,
        opts: WorkflowAgentOpts & { flowProfile?: string; agent?: string },
        join?: (value: string | null, rejection?: string) => void,
        nested = false,
      ): Promise<Reply | undefined> | null {
        if (closed) throw new Error("Workflow checkpoint closed.");
        if (terminal?.kind === "cancelled")
          throw new Error("Workflow checkpoint cancelled.");
        if (
          typeof opts.id !== "string" ||
          !(nested
            ? Value.Check(operationId, opts.id)
            : Value.Check(id, opts.id)) ||
          (opts.isolation !== "in-process" && opts.isolation !== "process")
        )
          throw new Error(
            "Checkpoint requires an explicit agent id and explicit isolation.",
          );
        if (flow) {
          if (!flowClaimed || !opts.flowProfile) throw invalid();
          const prior = seen.get(opts.id);
          // Reject before a parallel replay creates promises for earlier siblings.
          if (
            (prior?.attempt && !prior.result) ||
            (!cursor && operations.some((op) => op.attempt && !op.result))
          )
            throw new Error(
              "Uncertain Flow attempt. Inspect work before starting another task.",
            );
          if (!prior) {
            const expected = flow
              .pendingSteps()
              .find((step) => !seen.has(step.operation));
            if (
              expected?.operation !== opts.id ||
              expected.profile !== opts.flowProfile
            )
              throw invalid();
          }
        } else if (opts.flowProfile) throw invalid();
        const request = digest([
          // Omit absent bindings to preserve legacy request hashes.
          ...(opts.agent !== undefined ? [["agent", opts.agent]] : []),
          ...(opts.flowProfile ? [["flow", opts.flowProfile]] : []),
          prompt,
          opts.phase,
          opts.label,
          opts.model,
          opts.persona,
          opts.thinkingLevel,
          opts.agentType,
          opts.isolation,
          ...(opts.schema != null ? [schemaIdentity(opts.schema)] : []),
        ]);
        if (boundaries.has(cursor) && !seen.get(opts.id)?.result)
          throw invalid();
        let operation = seen.get(opts.id);
        if (operation && operation.request !== request) {
          if (operation.waiters && !operation.result)
            throw new Error("duplicate_operation_id: request changed");
          throw invalid();
        }
        if (operation?.waiters) {
          if (operation.result && !operation.waiters.length)
            return Promise.resolve({
              result: operation.result,
              duplicate: true,
            });
          if (operation.tracked) {
            if (cursor < historyLength) {
              if (calls[cursor - boundaryCount] !== operation) throw invalid();
            } else {
              if (terminal) throw invalid();
              append({ kind: "join", id: operation.id });
              calls.push(operation);
            }
            cursor++;
            queueMicrotask(advance);
          }
          if (join) {
            (operation.joined ??= []).push(join);
            return null;
          }
          const joined = operation;
          return new Promise((resolve) => joined.waiters!.push(resolve));
        }
        if (cursor < historyLength) {
          if (!operation || operation !== calls[cursor - boundaryCount])
            throw invalid();
        } else {
          if (operation || terminal) throw invalid();
          checkPlanStart(plan, opts.id);
          operation = {
            kind: "start",
            ...(flow ? { queuedAt: Date.now() } : {}),
            id: opts.id,
            request,
            tracked: true,
            ...(opts.schema != null ? { structured: true as const } : {}),
          };
          append(operation);
          seen.set(opts.id, operation);
          operations.push(operation);
          calls.push(operation);
        }
        cursor++;
        const op = operation;
        op.waiters = [];
        if (!op.result) waiting.add(op);
        clearTimeout(timer);
        return new Promise((resolve, reject) => {
          op.waiters!.push(resolve);
          if (cursor < historyLength) {
            blocked.add(reject);
            timer = setTimeout(() => {
              for (const fail of blocked) fail(invalid());
            }, 5000);
          }
          // Register the caller's await before releasing multiple responses.
          queueMicrotask(advance);
        });
      },
      commit(
        operationId: string,
        value: string,
        usage: WorkflowUsage,
        partial = false,
        schemaOutcome?: Result["schemaOutcome"],
        agentOutcome?: Result["agentOutcome"],
      ) {
        const op = seen.get(operationId);
        if (
          closed ||
          terminal ||
          !op?.waiters ||
          (agentOutcome
            ? plan || !validAgentOutcome(agentOutcome, value) || schemaOutcome
            : !!op.structured !== !!schemaOutcome) ||
          op.result ||
          !op.active ||
          !op.attempt
        )
          throw invalid();
        const result = {
          kind: "result" as const,
          ...(flow
            ? {
                ...(op.startedAt !== undefined
                  ? { startedAt: op.startedAt }
                  : {}),
                endedAt: Math.max(op.startedAt ?? op.queuedAt ?? 0, Date.now()),
              }
            : {}),
          ...(schemaOutcome ? { schemaOutcome } : {}),
          ...(agentOutcome ? { agentOutcome } : {}),
          id: operationId,
          attempt: op.attempt,
          partial,
          value,
          usage: { ...usage },
        };
        append(result);
        settle(op, !partial);
        flow?.accept(
          operationId,
          agentOutcome ? null : value,
          agentOutcome === "rejected" ? value : undefined,
        );
        if (flow?.gate) gateReadyAt = result.endedAt;
        op.result = result;
        deliver(op);
      },
      flushJoined(operationId: string) {
        if (closed) return;
        // Send joined replies in the same turn as the primary reply, live and cold.
        const op = seen.get(operationId);
        if (!op?.result) throw invalid();
        for (const send of op.joined ?? [])
          send(
            op.result.agentOutcome ? null : op.result.value,
            op.result.agentOutcome === "rejected" ? op.result.value : undefined,
          );
        op.joined = undefined;
      },
      finish(result: unknown) {
        if (closed) throw new Error("Workflow checkpoint closed.");
        if (
          (flow && (!flowClaimed || flow.gate || flow.next())) ||
          (plan && operations.length + skipped.size !== plan.tasks.length) ||
          cursor !== calls.length + boundaryCount ||
          operations.some((op) => !op.result)
        )
          throw invalid();
        const text =
          typeof result === "string" ? result : (JSON.stringify(result) ?? "");
        if (terminal) {
          if (terminal.kind !== "done" || terminal.result !== text)
            throw invalid();
        } else
          append({
            kind: "done",
            runEpoch,
            result: text,
            ...noticeFields(),
          });
      },
      // The worker coordinator calls close only after all provider promises
      // settle. A saved dispatch without a result can then be retried.
      close() {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        for (const reject of blocked)
          reject(new Error("Workflow checkpoint closed."));
        blocked.clear();
        if (!terminal || terminal.kind === "cancelled") {
          try {
            append({ kind: "release" });
          } catch (error) {
            rememberClosed(dir, claimId);
            throw error;
          }
        }
      },
    };
  }
}
