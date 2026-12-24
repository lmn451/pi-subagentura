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
  readFileSync,
  readdirSync,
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
};
export interface ProcessLaunchJournal {
  intent(
    paths: Pick<ProcessEvidence, "childId" | "artifactDir" | "sessionFile">,
  ): string;
  assigned(pane: Static<typeof assignment>): void;
  submit(): void;
  fallback(): void;
}
const entry = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("child_started"),
      id,
      attempt: attemptNumber,
      epoch: attemptNumber,
      nonce: Type.String(),
      turn: Type.String({ minLength: 1, maxLength: 512 }),
    },
    exact,
  ),
  Type.Object(
    {
      kind: Type.Literal("intent"),
      id,
      attempt: attemptNumber,
      child: childIntent,
    },
    exact,
  ),
  Type.Object(
    {
      kind: Type.Literal("assigned"),
      id,
      attempt: attemptNumber,
      pane: assignment,
    },
    exact,
  ),
  Type.Object(
    { kind: Type.Literal("submitted"), id, attempt: attemptNumber },
    exact,
  ),
  Type.Object(
    { kind: Type.Literal("fallback"), id, attempt: attemptNumber },
    exact,
  ),
  Type.Object(
    {
      kind: Type.Literal("done"),
      runEpoch: attemptNumber,
      result: Type.String(),
    },
    exact,
  ),
  Type.Object(
    { kind: Type.Literal("cancelled"), runEpoch: attemptNumber },
    exact,
  ),
  Type.Object({ kind: Type.Literal("join"), id }, exact),
  Type.Object(
    {
      kind: Type.Literal("claim"),
      definition: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
      runEpoch: Type.Optional(attemptNumber),
      resumeOnReload: Type.Optional(Type.Literal(true)),
      processStart: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
      pid: Type.Integer({ minimum: 1, maximum: 2147483647 }),
    },
    exact,
  ),
  Type.Object({ kind: Type.Literal("release") }, exact),
  Type.Object(
    {
      kind: Type.Literal("start"),
      tracked: Type.Optional(Type.Literal(true)),
      id,
      request: Type.String({ pattern: "^[a-f0-9]{64}$" }),
    },
    exact,
  ),
  Type.Object(
    { kind: Type.Literal("dispatch"), id, attempt: attemptNumber },
    exact,
  ),
  Type.Object(
    { kind: Type.Literal("observe"), id, attempt: attemptNumber, usage },
    exact,
  ),
  Type.Object(
    { kind: Type.Literal("failed"), id, attempt: attemptNumber },
    exact,
  ),
  Type.Object(
    {
      kind: Type.Literal("result"),
      attempt: Type.Optional(attemptNumber),
      partial: Type.Optional(Type.Boolean()),
      id: Type.Optional(id),
      value: Type.String(),
      usage,
    },
    exact,
  ),
]);
type Entry = Static<typeof entry>;
type Result = Extract<Entry, { kind: "result" }>;
type Reply = { result: Result; duplicate: boolean };
type Operation = Extract<Entry, { kind: "start" }> & {
  result?: Result;
  attempt?: number;
  active?: boolean;
  child?: ProcessEvidence;
  fallback?: boolean;
  observed?: WorkflowUsage;
  joined?: Array<(value: string) => void>;
  waiters?: Array<(reply: Reply | undefined) => void>;
};
export interface CheckpointOptions {
  runId: string;
  sessionId: string;
  model: string;
  root?: string;
  expectedEpoch?: number;
  /** Host policy, never supplied by workflow scripts. */
  resumeOnReload?: boolean;
}
const maxRecord = 4 * 1024 * 1024;
const maxHistory = 64 * 1024 * 1024;
function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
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
  ]);
  const journal = readJournal(
    options,
    cwd,
    definition,
    options.expectedEpoch === undefined,
  );
  if (!journal) throw new Error("Checkpoint epoch is stale.");
  return journal.claim(options.expectedEpoch, options.resumeOnReload);
}

type Location = Pick<CheckpointOptions, "sessionId" | "runId" | "root">;
export function inspectCheckpoint(
  location: Location,
  cwd: string,
  cancelEpoch?: number,
) {
  return readJournal(location, cwd)?.inspect(cancelEpoch);
}
function readJournal(
  options: Location,
  cwd: string,
  definition?: string,
  create = false,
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
  const dir = join(base, digest([realCwd, sessionId, runId]));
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
  let terminal: Extract<Entry, { kind: "done" | "cancelled" }> | undefined;
  let previous = definition;
  let seed = definition;
  let legacy: { record: Entry; hash: string } | undefined;
  let bytes = 0;
  let index = 0;
  let owner: Extract<Entry, { kind: "claim" }> | undefined;
  let runEpoch = 0;
  let versioned = false;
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
  const operations: Operation[] = [];
  const calls: Operation[] = [];
  const seen = new Map<string, Operation>();
  // The physical position of a result gives both its response ordinal and
  // the number of dispatches that must precede its delivery on cold replay.
  const responses: { operation: Operation; after: number }[] = [];
  const invalid = () =>
    new Error(
      "replay_diverged: invalid checkpoint or changed workflow inputs.",
    );
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort();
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
      if (!stat.isFile() || stat.size > maxRecord || bytes > maxHistory)
        throw invalid();
      decoded = JSON.parse(readFileSync(fd, "utf8"));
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
    if (record.kind === "claim" && record.definition) {
      if (seed && record.definition !== seed) throw invalid();
      seed = record.definition;
      if (legacy) {
        if (digest([seed, legacy.record]) !== legacy.hash) throw invalid();
        legacy = undefined;
      }
    }
    if (!index && !previous) previous = seed;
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
      case "done":
      case "cancelled":
        if (
          !runEpoch ||
          record.runEpoch !== runEpoch ||
          (record.kind === "done" &&
            (!owner || operations.some((op) => !op.result)))
        )
          throw invalid();
        terminal = record;
        break;
      case "claim":
        runEpoch++;
        if (record.runEpoch !== undefined) {
          if (record.runEpoch !== runEpoch) throw invalid();
          versioned = true;
        } else if (versioned || record.processStart) throw invalid();
        resumeOnReload = record.resumeOnReload === true;
        owner = record;
        break;
      case "release":
        if (!owner) throw invalid();
        owner = undefined;
        break;
      case "start":
        if (!owner || seen.has(record.id)) throw invalid();
        operations.push(record);
        calls.push(record);
        seen.set(record.id, record);
        break;
      case "join": {
        const op = seen.get(record.id);
        if (!owner || !op || op.result) throw invalid();
        calls.push(op);
        break;
      }
      case "dispatch": {
        const op = seen.get(record.id);
        if (
          !owner ||
          !op ||
          op.result ||
          op.child ||
          record.attempt !== (op.attempt ?? 0) + 1
        )
          throw invalid();
        if (op.active && !op.child) settle(op, false);
        op.fallback = false;
        op.attempt = record.attempt;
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
        else settle(op, false);
        break;
      }
      case "result": {
        // Sequential stage-1 records referred to the last start implicitly.
        const operation = record.id === undefined ? last : seen.get(record.id);
        if (!owner || !operation || operation.result) throw invalid();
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
        operation.result = record;
        responses.push({ operation, after: calls.length });
        break;
      }
      default:
        return assertNever(record);
    }
  }
  if (legacy)
    throw new Error("Legacy checkpoint needs manual replay before inspection.");
  const running = !!owner && live(owner);
  function append(record: Entry) {
    const hash = digest([previous, record]);
    const data = JSON.stringify([record, hash]);
    const size = Buffer.byteLength(data);
    if (
      !Value.Check(entry, record) ||
      size > maxRecord ||
      bytes + size + (record.kind === "release" ? 0 : 128) > maxHistory
    )
      throw new Error("Invalid or oversized workflow checkpoint.");
    const temp = join(dir, randomUUID() + ".tmp");
    const fd = openSync(temp, "wx", 0o600);
    try {
      try {
        writeFileSync(fd, data);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      try {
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
      unlinkSync(temp);
    }
    syncDirectory(dir);
  }
  for (const op of operations) {
    if (op.active && !op.child) settle(op, false);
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
  function inspect(cancelEpoch?: number) {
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
    return {
      status: terminal?.kind ?? (running ? "running" : "interrupted"),
      runEpoch,
      usage: usage(),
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
  return { inspect, claim };
  function validateClaim(expectedEpoch?: number) {
    if (expectedEpoch !== undefined) {
      if (!runEpoch || runEpoch !== expectedEpoch)
        throw new Error("Checkpoint epoch is stale.");
      if (terminal) throw new Error("Cannot resume a terminal checkpoint.");
    }
    if (running) throw new Error("Workflow checkpoint already in use.");
    if (terminal?.kind === "cancelled")
      throw new Error("Workflow checkpoint cancelled.");
  }
  function claim(expectedEpoch?: number, allowReload = false) {
    validateClaim(expectedEpoch);
    // Linking the next immutable slot selects one winner. Every subsequent
    // record is bound to that claim by the hash chain, including release.
    if (!terminal) {
      runEpoch++;
      append({
        kind: "claim",
        definition,
        pid: process.pid,
        processStart: processStart(process.pid),
        ...(allowReload ? { resumeOnReload: true as const } : {}),
        runEpoch,
      });
    }
    const historyLength = calls.length;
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
      usage,
      cancel() {
        if (closed || terminal) return;
        append({ kind: "cancelled", runEpoch });
        terminal = { kind: "cancelled", runEpoch };
      },
      recovering(operationId: string) {
        return !!seen.get(operationId)?.child;
      },
      dispatch(operationId: string, processMode = false) {
        const op = seen.get(operationId);
        if (closed || terminal || !op || op.result) throw invalid();
        const recovery = op.child;
        if (recovery && (!processMode || !op.active || !recovery.submitted))
          throw new Error(
            "Process launch is unresolved. Refusing to launch another child.",
          );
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
          started(turn: string) {
            if (
              closed ||
              terminal ||
              !op.active ||
              op.attempt !== attempt ||
              !recovery?.submitted
            )
              throw invalid();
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
              turn,
            });
            recovery.turn = turn;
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
          fail() {
            if (op.child) return;
            if (closed || !op.active || op.attempt !== attempt) return;
            append({ kind: "failed", id: operationId, attempt });
            settle(op, false);
          },
        };
      },
      begin(
        prompt: string,
        opts: WorkflowAgentOpts,
        join?: (value: string) => void,
      ): Promise<Reply | undefined> | null {
        if (closed) throw new Error("Workflow checkpoint closed.");
        if (terminal?.kind === "cancelled")
          throw new Error("Workflow checkpoint cancelled.");
        if (
          !Value.Check(id, opts.id) ||
          (opts.isolation !== "in-process" && opts.isolation !== "process") ||
          opts.schema != null
        )
          throw new Error(
            "Checkpoint requires an explicit agent id, explicit isolation and text output.",
          );
        const request = digest([
          prompt,
          opts.phase,
          opts.label,
          opts.model,
          opts.persona,
          opts.thinkingLevel,
          opts.agentType,
          opts.isolation,
        ]);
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
              if (calls[cursor] !== operation) throw invalid();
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
          if (!operation || operation !== calls[cursor]) throw invalid();
        } else {
          if (operation || terminal) throw invalid();
          operation = { kind: "start", id: opts.id, request, tracked: true };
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
      ) {
        const op = seen.get(operationId);
        if (
          closed ||
          terminal ||
          !op?.waiters ||
          op.result ||
          !op.active ||
          !op.attempt
        )
          throw invalid();
        const result = {
          kind: "result" as const,
          id: operationId,
          attempt: op.attempt,
          partial,
          value,
          usage: { ...usage },
        };
        append(result);
        settle(op, !partial);
        op.result = result;
        deliver(op);
      },
      flushJoined(operationId: string) {
        if (closed) return;
        // Send joined replies in the same turn as the primary reply, live and cold.
        const op = seen.get(operationId);
        if (!op?.result) throw invalid();
        for (const send of op.joined ?? []) send(op.result.value);
        op.joined = undefined;
      },
      finish(result: unknown) {
        if (closed) throw new Error("Workflow checkpoint closed.");
        if (cursor !== calls.length || operations.some((op) => !op.result))
          throw invalid();
        const text =
          typeof result === "string" ? result : (JSON.stringify(result) ?? "");
        if (terminal) {
          if (terminal.kind !== "done" || terminal.result !== text)
            throw invalid();
        } else append({ kind: "done", runEpoch, result: text });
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
        if (!terminal || terminal.kind === "cancelled")
          append({ kind: "release" });
      },
    };
  }
}
