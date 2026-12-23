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
import type { WorkflowAgentOpts, WorkflowUsage } from "./workflow-core";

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
const entry = Type.Union([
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
      id,
      request: Type.String({ pattern: "^[a-f0-9]{64}$" }),
    },
    exact,
  ),
  Type.Object(
    {
      kind: Type.Literal("result"),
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
  const operations: Operation[] = [];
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
        seen.set(record.id, record);
        break;
      case "result": {
        // Sequential stage-1 records referred to the last start implicitly.
        const operation = record.id === undefined ? last : seen.get(record.id);
        if (!owner || !operation || operation.result) throw invalid();
        operation.result = record;
        responses.push({ operation, after: operations.length });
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
  append({ kind: "claim", pid: process.pid });
  const historyLength = operations.length;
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
    begin(prompt: string, opts: WorkflowAgentOpts): Promise<Reply | undefined> {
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
        const joined = operation;
        return new Promise((resolve) => joined.waiters!.push(resolve));
      }
      if (cursor < historyLength) {
        if (!operation || operation !== operations[cursor]) throw invalid();
      } else {
        if (operation) throw invalid();
        operation = { kind: "start", id: opts.id, request };
        append(operation);
        seen.set(opts.id, operation);
        operations.push(operation);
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
    commit(operationId: string, value: string, usage: WorkflowUsage) {
      const op = seen.get(operationId);
      if (closed || !op?.waiters || op.result) throw invalid();
      const result = {
        kind: "result" as const,
        id: operationId,
        value,
        usage: { ...usage },
      };
      append(result);
      op.result = result;
      deliver(op);
    },
    finish() {
      if (cursor !== operations.length || operations.some((op) => !op.result))
        throw invalid();
    },
    close() {
      closed = true;
      clearTimeout(timer);
      append({ kind: "release" });
    },
  };
}
