import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { basename } from "node:path";
import type { MuxName } from "./multiplexer-contracts";
import { withCoreInspectionSlot } from "./multiplexer-core-inspection-queue";
import { execMuxProbeAsync } from "./multiplexer-probe-io";
export interface ProcessInspectionFailure {
  stage: "links" | "details" | "process_table" | "queue";
  reason:
    | "queue_full"
    | "queue_expired"
    | "ps_timeout"
    | "ps_failed"
    | "invalid_table"
    | "invalid_chain"
    | "chain_mismatch"
    | "deadline_elapsed";
  elapsedMs: number;
}
type ReportFailure = (failure: ProcessInspectionFailure) => void;
type ObserveCoreInspection = (record: {
  attempt: number;
  queueMs: number;
  linksMs: number;
  detailsMs: number;
  elapsedMs: number;
  stage?: ProcessInspectionFailure["stage"];
  reason?: ProcessInspectionFailure["reason"];
}) => void;
type CommandFailure = "ps_timeout" | "ps_failed";
function commandFailure(error: unknown): { reason: CommandFailure } {
  // Node reports sync timeouts with ETIMEDOUT. Its async timer kills the child.
  const timeout =
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    (error.code === "ETIMEDOUT" ||
      (error.code === null &&
        "killed" in error &&
        error.killed === true &&
        "signal" in error &&
        (error.signal === "SIGKILL" || error.signal === "SIGTERM")));
  return { reason: timeout ? "ps_timeout" : "ps_failed" };
}

export interface ProcessIdentity {
  readonly pid: number;
  readonly parentPid: number;
  readonly tty?: string;
  readonly command: string;
}

export interface ProcessContext {
  readonly pid: number;
  readonly processes: ReadonlyMap<number, ProcessIdentity>;
  /** Nearest parent first, excluding the queried process itself. */
  readonly ancestors: readonly ProcessIdentity[];
}

const MAX_PROCESS_BYTES = 1024 * 1024;
const MAX_PROCESS_RECORDS = 8192;
const MAX_ANCESTOR_LINKS = 64;
const INSPECTION_TIMEOUT_MS = 1_500;
const LAUNCH_TIMEOUT_MS = 3_000;
const LAUNCH_RETRY_TIMEOUT_MS = 5_000;
const DETAIL_FIELDS = "pid=,ppid=,tty=,comm=";
type ProcessLink = Pick<ProcessIdentity, "pid" | "parentPid">;
type InspectionScope = "all" | "ancestry";

export function normalizeProcessTty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const tty = value.startsWith("/dev/") ? value.slice(5) : value;
  if (tty.length > 128 || !/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(tty)) {
    return undefined;
  }
  return tty === "-" ? undefined : tty;
}

function parseTable<T extends ProcessLink>(
  output: string,
  parseRow: (line: string) => T | undefined,
): Map<number, T> | undefined {
  // A partial final line cannot prove that the process snapshot is complete.
  if (!output.endsWith("\n") || Buffer.byteLength(output) > MAX_PROCESS_BYTES) {
    return undefined;
  }
  const lines = output.slice(0, -1).split("\n");
  if (lines.length > MAX_PROCESS_RECORDS) return undefined;
  const processes = new Map<number, T>();
  for (const line of lines) {
    const row = parseRow(line);
    if (
      !row ||
      !Number.isSafeInteger(row.pid) ||
      !Number.isSafeInteger(row.parentPid) ||
      processes.has(row.pid)
    ) {
      return undefined;
    }
    processes.set(row.pid, row);
  }
  return processes;
}

function parseLink(line: string): ProcessLink | undefined {
  const match = /^[ \t]*(\d+)[ \t]+(\d+)$/.exec(line);
  if (match) return { pid: Number(match[1]), parentPid: Number(match[2]) };
}

function parseIdentity(line: string): ProcessIdentity | undefined {
  const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+([^\x00-\x1f\x7f]+)$/.exec(line);
  if (!match) return undefined;
  const rawTty = match[3]!;
  const tty = normalizeProcessTty(rawTty);
  const command = match[4]!.trim();
  if (!command || (!tty && !["?", "??", "-"].includes(rawTty)))
    return undefined;
  return { pid: Number(match[1]), parentPid: Number(match[2]), tty, command };
}

// Darwin ps resolves tty names by scanning devices. On hosts with many PTYs
// even a single lookup can consume the inspection deadline. Use numeric tdev
// and confirm the device node before allowing its name into ownership checks.
function parseDarwinIdentity(line: string): ProcessIdentity | undefined {
  const row = parseIdentity(line);
  if (!row || !row.tty) return row;
  const device = /^(\d{1,3})\/(\d{1,8})$/.exec(row.tty);
  if (!device) return undefined;
  const major = Number(device[1]);
  const minor = Number(device[2]);
  if (major > 255 || minor > 0xffffff) return undefined;
  const expected = major * 0x1000000 + minor;
  for (const tty of [`ttys${String(minor).padStart(3, "0")}`, "console"]) {
    try {
      const node = lstatSync(`/dev/${tty}`);
      if (node.isCharacterDevice() && node.rdev === expected)
        return { ...row, tty };
    } catch {
      // A missing or inaccessible node is not evidence of ownership.
    }
  }
  return undefined;
}

function supportedProcessPid(pid: number): boolean {
  return (
    Number.isSafeInteger(pid) &&
    pid > 0 &&
    (process.platform === "darwin" || process.platform === "linux")
  );
}

function processChain<T extends ProcessLink>(
  processes: ReadonlyMap<number, T> | undefined,
  pid: number,
): T[] | undefined {
  const chain: T[] = [];
  const seen = new Set<number>();
  while (pid !== 0) {
    const current = processes?.get(pid);
    if (!current || chain.length > MAX_ANCESTOR_LINKS || seen.has(pid)) {
      return undefined;
    }
    chain.push(current);
    seen.add(pid);
    pid = current.parentPid;
  }
  return chain;
}

interface Inspection {
  args: string[];
  timeout: number;
}

type InspectionPlan = Generator<
  Inspection,
  ProcessContext | undefined,
  string | { reason: CommandFailure }
>;
type DetailWindow = { start?: number; end?: number };

// Each attempt gets a fresh deadline shared by all reads in that attempt.
function* inspectProcesses(
  pid: number,
  scope: InspectionScope,
  report?: ReportFailure,
  launchBudgetMs?: number,
  details: DetailWindow = {},
): InspectionPlan {
  if (!supportedProcessPid(pid)) return undefined;
  const scoped = scope === "ancestry" && process.platform === "darwin";
  const start = performance.now();
  const budgetMs = launchBudgetMs ?? INSPECTION_TIMEOUT_MS;
  const deadline = start + budgetMs;
  const reject = (
    stage: ProcessInspectionFailure["stage"],
    reason: ProcessInspectionFailure["reason"],
  ) => {
    report?.({
      stage,
      reason,
      elapsedMs: Math.round(performance.now() - start),
    });
    return undefined;
  };
  if (scoped)
    return yield* inspectAncestry(pid, budgetMs, deadline, reject, details);
  const output = yield { args: ["-axo", DETAIL_FIELDS], timeout: budgetMs };
  if (typeof output !== "string") return reject("process_table", output.reason);
  const processes = parseTable(output, parseIdentity);
  if (!processes) return reject("process_table", "invalid_table");
  const chain = processChain(processes, pid);
  if (!chain) return reject("process_table", "invalid_chain");
  if (launchBudgetMs !== undefined && performance.now() >= deadline)
    return reject("process_table", "deadline_elapsed");
  return { pid, processes, ancestors: chain.slice(1) };
}

function* inspectAncestry(
  pid: number,
  budgetMs: number,
  deadline: number,
  reject: (
    stage: ProcessInspectionFailure["stage"],
    reason: ProcessInspectionFailure["reason"],
  ) => undefined,
  details: DetailWindow,
): InspectionPlan {
  const linkArgs = ["-axo", "pid=,ppid="];
  const links = yield { args: linkArgs, timeout: budgetMs };
  if (typeof links !== "string") return reject("links", links.reason);
  const table = parseTable(links, parseLink);
  if (!table) return reject("links", "invalid_table");
  const expected = processChain(table, pid);
  if (!expected || expected.at(-1)?.pid !== 1)
    return reject("links", "invalid_chain");

  // Darwin ps can be much slower for a PID list than for one PID at a time.
  const processes = new Map<number, ProcessIdentity>();
  let bytes = 0;
  details.start = performance.now();
  for (const link of expected) {
    const timeout = Math.floor(deadline - performance.now());
    if (timeout <= 0)
      return reject(processes.size ? "details" : "links", "deadline_elapsed");
    const output = yield {
      args: ["-p", String(link.pid), "-o", "pid=,ppid=,tdev=,comm="],
      timeout,
    };
    if (typeof output !== "string") return reject("details", output.reason);
    bytes += Buffer.byteLength(output);
    if (bytes > MAX_PROCESS_BYTES) return reject("details", "invalid_table");
    const rows = parseTable(output, parseDarwinIdentity);
    if (!rows) return reject("details", "invalid_table");
    const row = rows.get(link.pid);
    if (rows.size !== 1 || !row || row.parentPid !== link.parentPid)
      return reject("details", "chain_mismatch");
    processes.set(row.pid, row);
  }

  // An earlier PID could have been reparented while later details were read.
  // Recheck every edge together, ignoring unrelated process churn.
  details.end = performance.now();
  const timeout = Math.floor(deadline - details.end);
  if (timeout <= 0) return reject("details", "deadline_elapsed");
  const finalLinks = yield { args: linkArgs, timeout };
  if (typeof finalLinks !== "string") return reject("links", finalLinks.reason);
  const latest = parseTable(finalLinks, parseLink);
  if (!latest) return reject("links", "invalid_table");
  if (
    expected.some((link) => latest.get(link.pid)?.parentPid !== link.parentPid)
  )
    return reject("links", "chain_mismatch");
  if (performance.now() >= deadline) return reject("links", "deadline_elapsed");
  return { pid, processes, ancestors: [...processes.values()].slice(1) };
}

export function readProcessContext(
  pid = process.pid,
  scope: InspectionScope = "all",
  report?: ReportFailure,
): ProcessContext | undefined {
  const plan = inspectProcesses(pid, scope, report);
  let step = plan.next();
  try {
    while (!step.done) {
      const { args, timeout } = step.value;
      step = plan.next(
        execFileSync("ps", args, {
          encoding: "utf8",
          timeout,
          maxBuffer: MAX_PROCESS_BYTES,
          stdio: ["ignore", "pipe", "ignore"],
          shell: false,
        }),
      );
    }
    return step.value;
  } catch (error) {
    plan.next(commandFailure(error));
    return undefined;
  }
}

export async function readProcessContextAsync(
  pid = process.pid,
  scope: InspectionScope = "all",
  signal?: AbortSignal,
  report?: ReportFailure,
  purpose: "advisory" | "launch" = "advisory",
  observe?: ObserveCoreInspection,
): Promise<ProcessContext | undefined> {
  const scoped = scope === "ancestry" && process.platform === "darwin";
  const queuedAt = performance.now();
  const inspect = async () => {
    const queueMs = Math.round(performance.now() - queuedAt);
    for (let attempt = 1; attempt <= 2; attempt++) {
      const budget =
        purpose === "advisory"
          ? undefined
          : attempt === 1
            ? LAUNCH_TIMEOUT_MS
            : LAUNCH_RETRY_TIMEOUT_MS;
      const start = performance.now();
      const details: DetailWindow = {};
      let failure: ProcessInspectionFailure | undefined;
      const plan = inspectProcesses(
        pid,
        scope,
        (value) => {
          failure = value;
        },
        budget,
        details,
      );
      const context = await inspectProcessesAsync(plan, scoped, signal);
      if (signal?.aborted) return undefined;
      if (scoped && observe) {
        const end = performance.now();
        const detailTime =
          details.start === undefined
            ? 0
            : (details.end ?? end) - details.start;
        observe({
          attempt,
          queueMs: attempt === 1 ? queueMs : 0,
          elapsedMs: Math.round(end - start),
          linksMs: Math.round(end - start - detailTime),
          detailsMs: Math.round(detailTime),
          ...failure,
        });
      }
      // Restart from scratch on a launch command timeout, never rejected evidence.
      if (
        purpose === "launch" &&
        attempt === 1 &&
        failure?.reason === "ps_timeout"
      )
        continue;
      if (failure) report?.(failure);
      return context;
    }
  };
  if (!scoped) return inspect();
  return withCoreInspectionSlot(inspect, signal, (reason) => {
    const failure = { stage: "queue", reason, elapsedMs: 0 } as const;
    report?.(failure);
    observe?.({
      ...failure,
      attempt: 0,
      queueMs: Math.round(performance.now() - queuedAt),
      linksMs: 0,
      detailsMs: 0,
    });
  });
}

async function inspectProcessesAsync(
  plan: ReturnType<typeof inspectProcesses>,
  scoped: boolean,
  signal?: AbortSignal,
): Promise<ProcessContext | undefined> {
  let step = plan.next();
  try {
    while (!step.done) {
      const { args, timeout } = step.value;
      const output = await execMuxProbeAsync(
        "ps",
        args,
        {
          timeout,
          maxBuffer: MAX_PROCESS_BYTES,
          // A timed-out command must not keep a shared slot occupied.
          ...(scoped ? { killSignal: "SIGKILL" } : {}),
        },
        signal,
      );
      signal?.throwIfAborted();
      step = plan.next(output);
    }
    return step.value;
  } catch (error) {
    if (signal?.aborted) return undefined;
    plan.next(commandFailure(error));
    return undefined;
  }
}

export function closestMuxAncestor(
  context: ProcessContext,
): { mux: MuxName; pid: number } | undefined {
  for (const ancestor of context.ancestors) {
    const command = basename(ancestor.command);
    let mux: MuxName | undefined;
    if (command === "tmux" || command === "tmux: server") mux = "tmux";
    else if (command === "zellij") mux = "zellij";
    else if (command === "herdr") mux = "herdr";
    else if (command === "herdr-core" || command === "hc") mux = "herdr-core";
    else if (command === "rex" || command === "Rex") mux = "rex";
    if (mux) return { mux, pid: ancestor.pid };
  }
  return undefined;
}
