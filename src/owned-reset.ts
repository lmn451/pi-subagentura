import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  watch,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  INTERACTIVE_ARTIFACT_OWNER_FILE,
  loadInteractiveStates,
  loadInteractiveStatesResult,
  readPendingCancellationWriteId,
  removeInteractiveState,
} from "./artifact";
import {
  isCurrentChildArtifactOwnership,
  type ChildArtifactOwnership,
} from "./child-artifact-ownership";
import { debugLog } from "./helpers";
import {
  beginOwnedReset,
  finishOwnedReset,
  getInteractivePaneLivenessAsync,
  removeInteractiveSubagentState,
  sameInteractiveAttempt,
  type InteractiveSubagentState,
} from "./interactive-tmux";
import { parseJsonRecord } from "./json-input";
import {
  hasPendingLaunchFence,
  hasUnresolvedCoreAllocation,
} from "./pending-launch-fence";
import {
  resolveLiveSessionScope,
  sessionOwner,
  type SessionScope,
} from "./session-scope";

const OWNER = ".reset-owner";
const REQUEST = ".reset-request";
const REPLY = ".reset-reply";
const TIMEOUT = 15_000;

function read(dir: string, name: string) {
  let fd: number | undefined;
  try {
    fd = openSync(
      join(dir, name),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      info.size > 4096 ||
      (info.mode & 0o077) !== 0 ||
      (process.getuid && info.uid !== process.getuid())
    )
      throw new Error("Unsafe reset file");
    const bytes = Buffer.alloc(4097);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== info.size)
      throw new Error("Incomplete reset file");
    return bytes.toString("utf8", 0, info.size);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function record(dir: string, name: string) {
  return parseJsonRecord(read(dir, name) ?? "{}");
}

function publish(dir: string, name: string, value: object) {
  const tmp = join(dir, `${name}-${randomUUID()}`);
  writeFileSync(tmp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
  renameSync(tmp, join(dir, name));
}

function ownsClaim(dir: string, attempt: string) {
  const stop = record(dir, ".pending-launch-stop");
  return (
    readPendingCancellationWriteId(dir) === attempt &&
    stop?.version === 1 &&
    stop.nativeClaim === true &&
    stop.attemptId === attempt &&
    stop.outcome === "pending" &&
    stop.cancellationOrigin === "session_shutdown" &&
    stop.cancellationLifecycleReason === "new"
  );
}

function gone(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function matchesSession(dir: string, sessionFile: string) {
  return (
    basename(sessionFile).endsWith(`-${basename(dir)}.jsonl`) &&
    realpathSync(dirname(sessionFile)) === dirname(dirname(realpathSync(dir)))
  );
}

/** A dead owner can leave live out-of-process children. Check its own index
 * only to veto retirement; its rows never give this caller stop authority. */
export function mayHaveOwnedChildren(state: InteractiveSubagentState): boolean {
  if (state.mux !== "herdr-core") return false;
  const owner = record(state.artifactDir, OWNER);
  const cwd = state.workingCwd;
  if (
    !cwd ||
    typeof owner?.sessionId !== "string" ||
    !owner.sessionId ||
    owner.session !== basename(state.sessionFile)
  )
    return true;
  const index = loadInteractiveStatesResult(cwd);
  return (
    index.kind === "invalid" ||
    hasUnresolvedCoreAllocation(cwd, owner.sessionId) ||
    (index.kind === "valid" &&
      Object.values(index.payload.states).some(
        (row) => row.parentSessionId === owner.sessionId,
      ))
  );
}

/** Stop only through the child that consumed this launch's one-use credential.
 * The mux route and PID are observations, never targets for a signal. */
export async function resetOwnedChild(
  state: InteractiveSubagentState,
  sessionId: string | undefined,
  assertCurrent: () => void = () => {},
) {
  const dir = state.artifactDir;
  if (
    state.retiredByPoller &&
    state.parentSessionId === sessionId &&
    !mayHaveOwnedChildren(state) &&
    (await getInteractivePaneLivenessAsync(state)) === "dead"
  )
    return;
  const assertOwned = () => {
    assertCurrent();
    if (
      !sessionId ||
      state.parentSessionId !== sessionId ||
      !state.recoveryStatePersisted ||
      hasPendingLaunchFence(dir) ||
      read(dir, INTERACTIVE_ARTIFACT_OWNER_FILE) !== sessionId ||
      !sameInteractiveAttempt(
        state,
        loadInteractiveStates(state.cwd)?.states[state.id],
      )
    )
      throw new Error("Interactive reset ownership changed");
  };
  assertOwned();
  if (!matchesSession(dir, state.sessionFile))
    throw new Error("Interactive reset session changed");
  // A mux acknowledgement can precede the child's extension startup.
  const startDeadline = performance.now() + 5_000;
  while (read(dir, OWNER) === undefined && performance.now() < startDeadline)
    await delay(100);
  const owner = record(dir, OWNER);
  const pid = owner?.pid;
  if (
    typeof pid !== "number" ||
    !Number.isSafeInteger(pid) ||
    pid < 1 ||
    typeof owner?.generation !== "string" ||
    owner.session !== basename(state.sessionFile)
  )
    throw new Error("No matching reset owner");
  const previous = readPendingCancellationWriteId(dir);
  const oldRequest = record(dir, REQUEST);
  if (
    previous !== undefined &&
    (!previous || !ownsClaim(dir, previous) || oldRequest?.attempt !== previous)
  )
    throw new Error("Unrelated stop remains fenced");
  const live = await getInteractivePaneLivenessAsync(state);
  assertOwned();
  if (
    record(dir, OWNER)?.generation !== owner.generation ||
    live === "unknown" ||
    (!previous && (live === "dead" || gone(pid)))
  )
    throw new Error("Interactive reset pane unavailable");
  const attempt = previous ?? beginOwnedReset(state);
  const generation = owner.generation;
  const request = { attempt, generation, request: randomUUID() };
  const sent = record(dir, REPLY);
  if (
    sent?.attempt !== attempt ||
    sent.generation !== generation ||
    sent.drained !== true
  ) {
    if (live !== "alive" || gone(pid))
      throw new Error("Interactive reset owner unavailable");
    publish(dir, REQUEST, request);
  }
  const deadline = performance.now() + TIMEOUT;
  do {
    const reply = record(dir, REPLY);
    if (reply?.attempt === attempt && reply.generation === generation) {
      if (reply.drained === false && reply.request === request.request)
        throw new Error("Nested reset incomplete");
      if (
        reply.drained === true &&
        gone(pid) &&
        (await getInteractivePaneLivenessAsync(state)) === "dead"
      ) {
        assertOwned();
        if (
          record(dir, OWNER)?.generation !== generation ||
          !ownsClaim(dir, attempt)
        )
          throw new Error("Interactive reset claim changed");
        finishOwnedReset(state, attempt);
        if (
          !removeInteractiveState(state.cwd, state.id, (entry) =>
            sameInteractiveAttempt(state, entry),
          )
        )
          throw new Error("Interactive reset state changed");
        return;
      }
    }
    await delay(75);
  } while (performance.now() < deadline);
  throw new Error("Interactive reset exit not confirmed");
}

export function unresolvedLaunches(cwd?: string, sessionId?: string) {
  if (!cwd || !sessionId) return false;
  if (hasUnresolvedCoreAllocation(cwd, sessionId)) return true;
  const index = loadInteractiveStatesResult(cwd);
  return (
    index.kind === "invalid" ||
    (index.kind === "valid" &&
      Object.values(index.payload.states).some(
        (row) =>
          row.parentSessionId === sessionId &&
          row.mux === "herdr-core" &&
          hasPendingLaunchFence(row.artifactDir),
      ))
  );
}

export async function settleLaunches(scope: SessionScope) {
  const cwd = scope.cwd;
  const sessionId = scope.sessionManager?.getSessionId?.();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("Interactive launch rollback timed out")),
      TIMEOUT,
    );
  });
  const outcomes = await Promise.race([
    Promise.all(scope.launching ?? []),
    timeout,
  ]).finally(() => clearTimeout(timer));
  if (outcomes.includes(false) || unresolvedLaunches(cwd, sessionId))
    throw new Error("Interactive launch rollback not confirmed");
}

/** Only a live child can act on its own direct registry. Never walk lineage or
 * turn another session's persisted selectors into cancellation authority. */
export function registerOwnedReset(
  pi: ExtensionAPI,
  scope: SessionScope,
  ownership: ChildArtifactOwnership,
) {
  const dir = ownership.artifactDir;
  let close: (() => void) | undefined;
  pi.on("session_shutdown", () => close?.());
  pi.on("session_start", (event, ctx) => {
    close?.();
    if (event.reason === "new" || event.reason === "fork") return;
    const session = ctx.sessionManager?.getSessionFile?.();
    if (
      !session ||
      !isCurrentChildArtifactOwnership(ownership) ||
      !matchesSession(dir, session)
    )
      return;
    const owner = sessionOwner(scope);
    const generation = randomUUID();
    let handled: string | undefined;
    let busy = false;
    let closed = false;
    const assertCurrent = () => {
      if (
        closed ||
        resolveLiveSessionScope(owner) !== scope ||
        !isCurrentChildArtifactOwnership(ownership) ||
        record(dir, OWNER)?.generation !== generation
      )
        throw new Error("Reset generation changed");
    };
    const handle = async () => {
      if (closed || busy) return;
      const request = record(dir, REQUEST);
      const attempt = request?.attempt;
      if (
        request?.generation !== generation ||
        typeof request.request !== "string" ||
        request.request === handled ||
        typeof attempt !== "string" ||
        !ownsClaim(dir, attempt)
      )
        return;
      handled = request.request;
      assertCurrent();
      busy = true;
      scope.drainingChildren = true;
      try {
        await settleLaunches(scope);
        assertCurrent();
        const sessionId = ctx.sessionManager.getSessionId();
        const stops = await Promise.allSettled(
          [...scope.interactiveStates.values()].map(async (state) => {
            await resetOwnedChild(state, sessionId, () => {
              assertCurrent();
              if (
                !ownsClaim(dir, attempt) ||
                scope.interactiveStates.get(state.id) !== state
              )
                throw new Error("Nested reset ownership changed");
            });
            removeInteractiveSubagentState(state);
          }),
        );
        assertCurrent();
        const index = loadInteractiveStatesResult(ctx.cwd);
        if (
          stops.some((stop) => stop.status === "rejected") ||
          index.kind === "invalid" ||
          (index.kind === "valid" &&
            Object.values(index.payload.states).some(
              (row) => row.parentSessionId === sessionId,
            ))
        )
          throw new Error("Unresolved owned child");
        if (!ownsClaim(dir, attempt)) throw new Error("Reset claim changed");
        publish(dir, REPLY, {
          attempt,
          generation,
          request: request.request,
          drained: true,
        });
        ctx.abort();
        ctx.shutdown();
      } catch (error) {
        busy = false;
        if (!closed)
          publish(dir, REPLY, {
            attempt,
            generation,
            request: request.request,
            drained: false,
          });
        throw error;
      }
    };
    const watcher = watch(dir, { persistent: false }, (_event, name) => {
      if (name === REQUEST || name === null)
        void handle().catch(() => debugLog("warn", "owned_reset_incomplete"));
    });
    close = () => {
      closed = true;
      watcher.close();
    };
    watcher.on("error", () => {
      watcher.close();
      debugLog("warn", "owned_reset_watch_failed");
    });
    publish(dir, OWNER, {
      generation,
      pid: process.pid,
      session: basename(session),
      sessionId: ctx.sessionManager.getSessionId(),
    });
  });
}
