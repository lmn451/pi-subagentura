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
const entry = Type.Union([
  Type.Object({ kind: Type.Literal("join"), id }, exact),
  Type.Object(
    {
      kind: Type.Literal("claim"),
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
  observed?: WorkflowUsage;
  joined?: Array<(value: string) => void>;
  waiters?: Array<(reply: Reply | undefined) => void>;
};
export interface CheckpointOptions {
  runId: string;
  sessionId: string;
  model: string;
  root?: string;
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
function live(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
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
  const { runId, sessionId, model } = options;
  if (!Value.Check(id, runId) || !sessionId || !model)
    throw new Error(
      "Checkpoint requires a valid run ID, Pi session and model.",
    );
  const root = options.root ?? join(homedir(), ".pi-subagentura");
  const base = join(root, "workflow-checkpoints");
  const dir = join(base, digest([realpathSync(cwd), sessionId, runId]));
  for (const path of [root, base, dir]) ensureDirectory(path);
  syncDirectory(root);
  syncDirectory(base);
  const definition = digest([
    1,
    script,
    args === undefined,
    args,
    budget,
    model,
  ]);
  let previous = definition;
  let bytes = 0;
  let index = 0;
  let owner: number | undefined;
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
    if (
      !Value.Check(entry, record) ||
      decoded[1] !== digest([previous, record])
    )
      throw invalid();
    previous = decoded[1];
    index++;
    const last = operations.at(-1);
    switch (record.kind) {
      case "claim":
        owner = record.pid;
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
          record.attempt !== (op.attempt ?? 0) + 1
        )
          throw invalid();
        if (op.active) settle(op, false);
        op.attempt = record.attempt;
        op.active = true;
        attempts++;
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
  if (owner && live(owner))
    throw new Error("Workflow checkpoint already in use.");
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
      linkSync(temp, join(dir, filename()));
      index++;
      previous = hash;
      bytes += size;
    } finally {
      unlinkSync(temp);
    }
    syncDirectory(dir);
  }
  for (const op of operations) {
    if (op.active) settle(op, false);
    if (!op.tracked) incomplete = true;
  }
  append({ kind: "claim", pid: process.pid });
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
    usage(): WorkflowUsage {
      let total = settled;
      let partial = incomplete;
      for (const op of operations)
        if (op.active) {
          total = addObservation(total, op.observed);
          partial = true;
        }
      return {
        ...total,
        attempts,
        completeness: partial ? "lower_bound" : "exact",
      };
    },
    dispatch(operationId: string) {
      const op = seen.get(operationId);
      if (closed || !op || op.active || op.result) throw invalid();
      const attempt = (op.attempt ?? 0) + 1;
      append({ kind: "dispatch", id: operationId, attempt });
      op.active = true;
      op.attempt = attempt;
      attempts++;
      return {
        observe(next: WorkflowUsage) {
          if (closed || !op.active || op.attempt !== attempt) return;
          if (op.observed && digest(op.observed) === digest(next)) return;
          append({ kind: "observe", id: operationId, attempt, usage: next });
          op.observed = { ...next };
        },
        fail() {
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
      if (
        !Value.Check(id, opts.id) ||
        opts.isolation !== "in-process" ||
        opts.schema != null
      )
        throw new Error(
          "Checkpoint requires an explicit agent id, in-process isolation and text output.",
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
          return Promise.resolve({ result: operation.result, duplicate: true });
        if (operation.tracked) {
          if (cursor < historyLength) {
            if (calls[cursor] !== operation) throw invalid();
          } else {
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
        if (operation) throw invalid();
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
      if (closed || !op?.waiters || op.result || !op.active || !op.attempt)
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
      // Send joined replies in the same turn as the primary reply, live and cold.
      const op = seen.get(operationId);
      if (!op?.result) throw invalid();
      for (const send of op.joined ?? []) send(op.result.value);
      op.joined = undefined;
    },
    finish() {
      if (cursor !== calls.length || operations.some((op) => !op.result))
        throw invalid();
    },
    close() {
      closed = true;
      clearTimeout(timer);
      append({ kind: "release" });
    },
  };
}
