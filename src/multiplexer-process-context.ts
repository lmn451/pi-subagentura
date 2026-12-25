import { execFileSync } from "node:child_process";
import { basename } from "node:path";
import type { MuxName } from "./multiplexer-contracts";
import { withCoreInspectionSlot } from "./multiplexer-core-inspection-queue";
import { execMuxProbeAsync } from "./multiplexer-probe-io";
export interface ProcessInspectionFailure {
  stage: "links" | "details" | "process_table";
  reason:
    | "ps_timeout"
    | "ps_failed"
    | "invalid_table"
    | "invalid_chain"
    | "chain_mismatch"
    | "deadline_elapsed";
  elapsedMs: number;
}
type ReportFailure = (failure: ProcessInspectionFailure) => void;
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

// Each attempt gets a fresh deadline shared by all reads in that attempt.
function* inspectProcesses(
  pid: number,
  scope: InspectionScope,
  report?: ReportFailure,
  launchBudgetMs?: number,
): Generator<
  Inspection,
  ProcessContext | undefined,
  string | { reason: CommandFailure }
> {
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
  let expected: ProcessLink[] | undefined;
  let args = ["-axo", DETAIL_FIELDS];
  let timeout = budgetMs;
  if (scoped) {
    const links = yield { args: ["-axo", "pid=,ppid="], timeout };
    if (typeof links !== "string") return reject("links", links.reason);
    const table = parseTable(links, parseLink);
    if (!table) return reject("links", "invalid_table");
    expected = processChain(table, pid);
    if (!expected || expected.at(-1)?.pid !== 1)
      return reject("links", "invalid_chain");
    args = [
      "-p",
      expected.map((row) => row.pid).join(","),
      "-o",
      DETAIL_FIELDS,
    ];
    timeout = Math.floor(deadline - performance.now());
    if (timeout <= 0) return reject("links", "deadline_elapsed");
  }
  const detailStage = scoped ? "details" : "process_table";
  const details = yield { args, timeout };
  if (typeof details !== "string") return reject(detailStage, details.reason);
  const processes = parseTable(details, parseIdentity);
  const chain = processChain(processes, pid);
  if (!processes) return reject(detailStage, "invalid_table");
  if (!chain) return reject(detailStage, "invalid_chain");
  if (
    expected &&
    (processes.size !== expected.length ||
      chain.length !== expected.length ||
      chain.some((row, index) => row.pid !== expected[index]!.pid))
  )
    return reject(detailStage, "chain_mismatch");
  if (
    (expected || launchBudgetMs !== undefined) &&
    performance.now() >= deadline
  )
    return reject(detailStage, "deadline_elapsed");
  return { pid, processes, ancestors: chain.slice(1) };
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
): Promise<ProcessContext | undefined> {
  const scoped = scope === "ancestry" && process.platform === "darwin";
  const attempt = (launchBudgetMs?: number, onFailure = report) =>
    inspectProcessesAsync(
      inspectProcesses(pid, scope, onFailure, launchBudgetMs),
      scoped,
      signal,
    );
  const inspect = async () => {
    if (purpose === "advisory") return attempt();
    // Restart from scratch on a command timeout, not on rejected evidence.
    let timedOut = false;
    const context = await attempt(LAUNCH_TIMEOUT_MS, (failure) => {
      if (failure.reason === "ps_timeout") timedOut = true;
      else report?.(failure);
    });
    return timedOut && !signal?.aborted
      ? attempt(LAUNCH_RETRY_TIMEOUT_MS)
      : context;
  };
  return scoped ? withCoreInspectionSlot(inspect, signal) : inspect();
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
