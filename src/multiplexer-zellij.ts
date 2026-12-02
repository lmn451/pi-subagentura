/**
 * Zellij backend for the `Multiplexer` interface.
 *
 * Implements the eight methods defined by `Multiplexer` using the zellij v0.44
 * CLI. Verified against zellij 0.44.3.
 *
 * Pane IDs: `zellij action new-pane` prints `terminal_<n>` / `plugin_<n>` on
 * stdout, but `action list-panes --json` reports the bare integer `<n>` in its
 * `id` field, and every `--pane-id` flag accepts the bare integer too. To keep
 * one canonical form everywhere we normalize to the bare integer string the
 * moment a pane id enters our hands (`normalizePaneId`). This is what makes the
 * visible-split path's liveness probe work — without it `getPaneLiveness` would
 * compare `"terminal_5"` against `"5"` and always report dead.
 *
 * Session targeting: zellij addresses every `action` at a specific session via
 * `--session <name>`. The session a pane lives in is NOT stored on the backend
 * instance (the resolver hands out a single cached instance, so per-spawn state
 * on it would be clobbered by the next spawn). Instead `createPane` RETURNS the
 * session name; the orchestrator persists it on `InteractiveSubagentState.muxSession`
 * and threads it back into every later op as the trailing `session` argument.
 *
 * Two code paths:
 *   1. Parent process is inside a zellij session (`ZELLIJ` env var set):
 *      operations run against `ZELLIJ_SESSION_NAME`.
 *   2. Parent process is NOT inside a zellij session: a background session is
 *      created (`zellij attach --create-background <name>`) and every command
 *      targets it via `--session <name>`.
 */

import { execFile, execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type {
  CapturePaneOptions,
  CapturePaneResult,
  Multiplexer,
  PaneActivity,
  PaneLiveness,
  PaneRef,
} from "./multiplexer-contracts";
import {
  validateMuxLaunchContext,
  boundCaptureOutput,
  commandExists,
  commandExistsAsync,
  execMuxOrThrow,
  muxCommandError,
  isZellijSessionName,
  MUX_CAPABILITIES,
  PANE_LIVENESS_CACHE_MS,
  safeSegment,
  sanitizeViewerTitle,
  shellEscape,
  spawnNativeViewer,
  UnconfirmedPaneStopError,
} from "./multiplexer-contracts";
import { parseJsonValue, parseJsonRecord } from "./json-input";

/**
 * Normalize a zellij pane id to the bare-integer string form used by
 * `list-panes --json` (`id`) and accepted by every `--pane-id` flag.
 * `new-pane` emits `terminal_5` / `plugin_2`; strip that prefix so the id
 * round-trips through `getPaneLiveness` / `sendKeys` / `killPane`.
 */
function normalizePaneId(raw: string): string {
  return raw.trim().replace(/^(?:terminal_|plugin_)/, "");
}

interface ZellijPaneRow {
  readonly id: number | string;
  readonly is_plugin?: boolean;
  readonly title?: string;
  readonly exited?: boolean;
  readonly is_focused?: boolean;
  readonly is_floating?: boolean;
  readonly is_suppressed?: boolean;
  readonly tab_id?: number | string;
  readonly tab_position?: number;
  readonly tab_name?: string;
}

function isNonNegativeInteger(value: unknown): boolean {
  return (
    (typeof value === "number" && Number.isInteger(value) && value >= 0) ||
    (typeof value === "string" && /^\d+$/.test(value))
  );
}

function parsePaneListing(output: string): ZellijPaneRow[] {
  const parsed: unknown = parseJsonValue(output);
  if (!Array.isArray(parsed)) {
    throw new Error("Malformed zellij pane listing");
  }
  for (const row of parsed) {
    if (row === null || typeof row !== "object") {
      throw new Error("Malformed zellij pane listing row");
    }
    const pane = row as Record<string, unknown>;
    const validId = isNonNegativeInteger(pane.id);
    const validTabId =
      pane.tab_id === undefined || isNonNegativeInteger(pane.tab_id);
    const validTabPosition =
      pane.tab_position === undefined ||
      (typeof pane.tab_position === "number" &&
        Number.isInteger(pane.tab_position) &&
        pane.tab_position >= 0);
    if (
      !validId ||
      !validTabId ||
      !validTabPosition ||
      (pane.is_plugin !== undefined && typeof pane.is_plugin !== "boolean") ||
      (pane.title !== undefined && typeof pane.title !== "string") ||
      (pane.tab_name !== undefined && typeof pane.tab_name !== "string") ||
      (pane.exited !== undefined && typeof pane.exited !== "boolean") ||
      (pane.is_focused !== undefined && typeof pane.is_focused !== "boolean") ||
      (pane.is_floating !== undefined &&
        typeof pane.is_floating !== "boolean") ||
      (pane.is_suppressed !== undefined &&
        typeof pane.is_suppressed !== "boolean")
    ) {
      throw new Error("Malformed zellij pane listing row");
    }
  }
  return parsed as ZellijPaneRow[];
}

function uniqueTabId(panes: readonly ZellijPaneRow[]): string | undefined {
  const ids = new Set(panes.map((pane) => String(pane.tab_id)));
  return ids.size === 1 ? ids.values().next().value : undefined;
}

function freshTerminalId(
  before: ZellijPaneRow[],
  candidates: ZellijPaneRow[],
): string {
  const beforeIds = new Set(
    before
      .filter((pane) => pane.is_plugin !== true)
      .map((pane) => String(pane.id)),
  );
  const fresh = candidates.filter(
    (pane) =>
      pane.is_plugin === false &&
      pane.exited !== true &&
      !beforeIds.has(String(pane.id)),
  );
  if (fresh.length !== 1) {
    throw new Error("Failed to determine pane ID after creating pane");
  }
  return String(fresh[0].id);
}

function runLaunchCli(
  operation: string,
  args: readonly string[],
  timeout = 5_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    try {
      const child = execFile(
        "zellij",
        args,
        {
          encoding: "utf8",
          timeout,
          maxBuffer: 1024 * 1024,
          killSignal: "SIGKILL",
        },
        (error, stdout, stderr) => {
          if (error?.killed && error.signal === "SIGKILL") {
            reject(
              new Error(`[zellij] ${operation} timed out`, { cause: error }),
            );
          } else if (error) {
            reject(
              muxCommandError("zellij", operation, error, { stdout, stderr }),
            );
          } else {
            resolve(stdout);
          }
        },
      );
      child?.stdin?.end();
    } catch (error) {
      reject(muxCommandError("zellij", operation, error));
    }
  });
}

interface ZellijTabRow {
  readonly position?: number;
  readonly tab_id?: number | string;
  readonly active?: boolean;
  readonly are_floating_panes_visible?: boolean;
}

function parseTabListing(output: string): ZellijTabRow[] {
  const parsed: unknown = parseJsonValue(output);
  if (!Array.isArray(parsed)) {
    throw new Error("Malformed zellij tab listing");
  }
  for (const row of parsed) {
    if (row === null || typeof row !== "object") {
      throw new Error("Malformed zellij tab listing row");
    }
    const tab = row as Record<string, unknown>;
    const validPosition =
      typeof tab.position === "number" &&
      Number.isInteger(tab.position) &&
      tab.position >= 0;
    const validId =
      tab.tab_id === undefined || isNonNegativeInteger(tab.tab_id);
    if (
      !validPosition ||
      !validId ||
      (tab.active !== undefined && typeof tab.active !== "boolean") ||
      (tab.are_floating_panes_visible !== undefined &&
        typeof tab.are_floating_panes_visible !== "boolean")
    ) {
      throw new Error("Malformed zellij tab listing row");
    }
  }
  return parsed as ZellijTabRow[];
}

function paneBelongsToTab(pane: ZellijPaneRow, tab: ZellijTabRow): boolean {
  if (pane.tab_id !== undefined && tab.tab_id !== undefined) {
    return String(pane.tab_id) === String(tab.tab_id);
  }
  return (
    pane.tab_position !== undefined &&
    tab.position !== undefined &&
    pane.tab_position === tab.position
  );
}

function isFocusedVisibleFloatingPane(
  pane: ZellijPaneRow,
  tab: ZellijTabRow,
): boolean {
  return (
    paneBelongsToTab(pane, tab) &&
    pane.is_floating === true &&
    pane.is_focused === true &&
    pane.is_suppressed !== true &&
    tab.are_floating_panes_visible !== false
  );
}

const ZELLIJ_CLIENT_HEADER = "CLIENT_ID ZELLIJ_PANE_ID RUNNING_COMMAND";

function parseClientListing(output: string): boolean {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0 || lines[0] !== ZELLIJ_CLIENT_HEADER) {
    throw new Error("Malformed zellij client listing");
  }
  return lines.length > 1;
}

class BoundedByteTail {
  readonly #storage: Buffer;
  #start = 0;
  #length = 0;
  truncated = false;

  constructor(capacity: number) {
    this.#storage = Buffer.allocUnsafe(capacity);
  }

  append(chunk: Buffer | string): void {
    const input = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const capacity = this.#storage.length;
    if (input.length === 0) return;
    if (capacity === 0) {
      this.truncated = true;
      return;
    }
    if (input.length >= capacity) {
      this.truncated ||= this.#length > 0 || input.length > capacity;
      input.copy(this.#storage, 0, input.length - capacity);
      this.#start = 0;
      this.#length = capacity;
      return;
    }
    const overflow = Math.max(0, this.#length + input.length - capacity);
    if (overflow > 0) {
      this.#start = (this.#start + overflow) % capacity;
      this.#length -= overflow;
      this.truncated = true;
    }
    const writeAt = (this.#start + this.#length) % capacity;
    const firstLength = Math.min(input.length, capacity - writeAt);
    input.copy(this.#storage, writeAt, 0, firstLength);
    if (firstLength < input.length) {
      input.copy(this.#storage, 0, firstLength);
    }
    this.#length += input.length;
  }

  toBuffer(): Buffer {
    if (this.#length === 0) return Buffer.alloc(0);
    if (this.#start + this.#length <= this.#storage.length) {
      return Buffer.from(
        this.#storage.subarray(this.#start, this.#start + this.#length),
      );
    }
    const first = this.#storage.subarray(this.#start);
    return Buffer.concat([
      first,
      this.#storage.subarray(0, this.#length - first.length),
    ]);
  }
}

interface ZellijPaneListingProbe {
  cachedAt?: number;
  panes?: readonly ZellijPaneRow[];
  inFlight?: Promise<readonly ZellijPaneRow[] | undefined>;
}

export class ZellijMultiplexer implements Multiplexer {
  readonly name = "zellij" as const;
  readonly capabilities = MUX_CAPABILITIES.zellij;
  private readonly paneListingProbes = new Map<
    string,
    ZellijPaneListingProbe
  >();

  /** Binary availability only; auto selection requires verified pane ownership. */
  isAvailable(): boolean {
    return commandExists("zellij");
  }

  /**
   * Build the `--session <name>` argv prefix, or `[]` when no session is
   * known (operate on the current/attached session).
   */
  private sessionFlag(session?: string): string[] {
    return session ? ["--session", session] : [];
  }

  /**
   * Create a pane for the child process.
   *
   * When the parent is in zellij (the common case):
   *   - background: true  → `new-tab -n <name>` in the current session
   *   - background: false → `new-pane --direction right`
   *
   * When the parent is NOT in zellij (the relaxed spawn path), creates a
   * brand-new detached session named `pi-subagent-<id>` first, then creates
   * the pane/tab inside it.
   *
   * Returns the session the pane lives in so the caller can address it later.
   */
  async createPane(
    opts: Parameters<Multiplexer["createPane"]>[0],
  ): Promise<PaneRef> {
    validateMuxLaunchContext(this.name, opts.context);
    const attached = opts.context
      ? opts.context.kind === "attached"
      : !!process.env.ZELLIJ;
    const id = opts.id ?? randomBytes(8).toString("hex");
    const session = attached
      ? opts.context?.kind === "attached"
        ? opts.context.session
        : process.env.ZELLIJ_SESSION_NAME
      : `pi-subagent-${id}`;
    if (!isZellijSessionName(session)) {
      throw new Error("No valid Zellij session is available for this launch");
    }
    if (!(await commandExistsAsync("zellij", process.env))) {
      throw new Error(
        "zellij is not available. Install zellij or set PATH to include it.",
      );
    }
    opts.assertCurrent?.();
    if (!attached) {
      try {
        await runLaunchCli(
          "attach --create-background",
          ["attach", "--create-background", session],
          10_000,
        );
      } catch (error) {
        await this.deleteLaunchSession(session);
        throw error;
      }
    }
    try {
      opts.assertCurrent?.();
      const before = await this.listLaunchPanes(
        session,
        !attached,
        opts.assertCurrent,
      );
      opts.assertCurrent?.();
      // A detached session cannot materialize a visible split.
      const ref =
        opts.background || !attached
          ? await this.createLaunchTab(session, opts, before, attached)
          : await this.createLaunchSplit(session, opts, before);
      if (!attached) this.launchContainers.set(ref, { kind: "detached" });
      return ref;
    } catch (error) {
      if (!attached) await this.deleteLaunchSession(session);
      throw error;
    }
  }

  // Cleanup can act on a launch-owned container only through the exact
  // returned reference, never by inferring ownership from a session name.
  private readonly launchContainers = new WeakMap<
    PaneRef,
    { kind: "detached" } | { kind: "tab"; id: string }
  >();

  private async createLaunchTab(
    session: string,
    opts: Parameters<Multiplexer["createPane"]>[0],
    before: ZellijPaneRow[],
    attached: boolean,
  ): Promise<PaneRef> {
    const name = opts.windowName ?? safeSegment(opts.name);
    // Some Zellij clients exit on an unblock message before printing the
    // new-tab ID. Give attached allocations an independent, unique marker.
    const windowName = attached
      ? `${name}-${randomBytes(8).toString("hex")}`
      : name;
    const previousPosition = attached
      ? await this.currentTabPosition(session)
      : undefined;
    opts.assertCurrent?.();
    const priorTabs = new Set(before.map((pane) => String(pane.tab_id)));
    const readNewTab = () =>
      this.listNewTabPanes(session, windowName, priorTabs);
    const reply = await this.launchAction(
      session,
      "new-tab",
      ["--name", windowName],
      10_000,
    ).catch(async (error: unknown) => {
      if (attached) {
        // The request may have created the unique tab without an acknowledgement.
        const fresh = await readNewTab().catch((queryError: unknown) => {
          throw new UnconfirmedPaneStopError(
            `Zellij tab allocation ${windowName} stop unconfirmed`,
            queryError,
          );
        });
        const id = uniqueTabId(fresh);
        if (id === undefined) {
          if (error instanceof Error && error.message.includes("timed out")) {
            throw new UnconfirmedPaneStopError(
              `Zellij tab allocation ${windowName} stop unconfirmed`,
              error,
            );
          }
          throw error;
        }
        await this.closeLaunchTab(session, id);
      }
      throw error;
    });
    if (previousPosition !== undefined) {
      await this.launchAction(
        session,
        "go-to-tab",
        [String(previousPosition)],
        3_000,
      ).catch(() => {
        /* Restoring focus is best-effort. */
      });
    }
    const replyId = reply.trim();
    let tabId = /^\d+$/.test(replyId) ? replyId : undefined;
    try {
      if (tabId !== undefined && priorTabs.has(tabId)) {
        tabId = undefined;
        throw new Error("Zellij new-tab returned a pre-existing tab ID");
      }
      const tabPanes = await readNewTab();
      const observedId = uniqueTabId(tabPanes);
      if (observedId === undefined)
        throw new Error("Failed to determine pane ID after creating pane");
      const contradictory = tabId !== undefined && observedId !== tabId;
      tabId = observedId;
      if (contradictory)
        throw new Error(
          "Zellij new-tab acknowledgement does not match the new tab",
        );
      const ref = {
        paneId: freshTerminalId(before, tabPanes),
        windowName,
        session,
      };
      if (attached) this.launchContainers.set(ref, { kind: "tab", id: tabId });
      return ref;
    } catch (error) {
      if (attached) {
        if (tabId === undefined) {
          const fresh = await readNewTab().catch((queryError: unknown) => {
            throw new UnconfirmedPaneStopError(
              `Zellij tab allocation ${windowName} stop unconfirmed`,
              queryError,
            );
          });
          tabId = uniqueTabId(fresh);
        }
        if (tabId === undefined) {
          throw new UnconfirmedPaneStopError(
            `Zellij tab allocation ${windowName} stop unconfirmed`,
            error,
          );
        }
        await this.closeLaunchTab(session, tabId);
      }
      throw error;
    }
  }

  private async listNewTabPanes(
    session: string,
    name: string,
    priorTabs: ReadonlySet<string>,
  ): Promise<ZellijPaneRow[]> {
    const deadline = performance.now() + 1_000;
    for (;;) {
      const panes = (await this.listLaunchPanes(session)).filter(
        (pane) =>
          pane.tab_id !== undefined &&
          pane.tab_name === name &&
          !priorTabs.has(String(pane.tab_id)),
      );
      const remaining = deadline - performance.now();
      if (panes.some((pane) => pane.is_plugin === false) || remaining <= 0)
        return panes;
      // An accepted tab request can precede publication of its terminal.
      await delay(Math.min(50, remaining));
    }
  }

  private async createLaunchSplit(
    session: string,
    opts: Parameters<Multiplexer["createPane"]>[0],
    before: ZellijPaneRow[],
  ): Promise<PaneRef> {
    // new-pane splits the focused pane. Correlate by a unique pane title,
    // not its CLI counter or the first pane in a diff (another launch can
    // create a pane in the same session while we await the verification).
    const title = `pi-subagent-${randomBytes(8).toString("hex")}`;
    const resolveSplit = async () => {
      const after = await this.listLaunchPanes(session);
      return {
        paneId: freshTerminalId(
          before,
          after.filter((pane) => pane.title === title),
        ),
        session,
      };
    };
    opts.assertCurrent?.();
    try {
      await this.launchAction(
        session,
        "new-pane",
        ["--direction", "right", "--name", title],
        10_000,
      );
      return await resolveSplit();
    } catch (error) {
      // The request may have reached Zellij even without a usable reply.
      // Recover only by reading and matching the unique title; never allocate again.
      try {
        await this.closeLaunchPane(await resolveSplit());
      } catch {
        /* Without a verified new pane, there is nothing safe to close. */
      }
      throw error;
    }
  }

  private async currentTabPosition(
    session: string,
  ): Promise<number | undefined> {
    const output = await this.launchAction(
      session,
      "current-tab-info",
      ["--json"],
      3_000,
    ).catch(() => ""); // An unavailable position only prevents focus restoration.
    try {
      const parsed = parseJsonRecord(output);
      if (typeof parsed?.position === "number") return parsed.position;
    } catch {
      // Older builds can emit a text response.
    }
    const match = output.match(/^position:\s*(\d+)/m);
    return match ? parseInt(match[1], 10) : undefined;
  }

  private async listLaunchPanes(
    session: string,
    waitForReady = false,
    assertCurrent?: () => void,
  ): Promise<ZellijPaneRow[]> {
    // Never use the liveness cache here. A freshly detached server may not
    // accept commands yet; retry only the read, never the allocation.
    const deadline = performance.now() + 5_000;
    for (;;) {
      assertCurrent?.();
      const timeout = Math.max(1, Math.ceil(deadline - performance.now()));
      let output: string | undefined;
      try {
        output = await this.launchAction(
          session,
          "list-panes",
          ["--tab", "--state", "--json"],
          timeout,
        );
      } catch (error) {
        if (!waitForReady || performance.now() >= deadline) throw error;
      }
      if (output?.trim()) {
        const panes = parsePaneListing(output);
        if (!waitForReady || panes.length > 0) return panes;
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0)
        throw new Error("Zellij did not return a ready pane listing");
      await delay(Math.min(50, remaining));
    }
  }

  private launchAction(
    session: string,
    operation: string,
    args: readonly string[] = [],
    timeout?: number,
  ): Promise<string> {
    return runLaunchCli(
      operation,
      [...this.sessionFlag(session), "action", operation, ...args],
      timeout,
    );
  }

  private async closeLaunchTab(session: string, id: string): Promise<void> {
    try {
      await this.launchAction(session, "close-tab", ["--tab-id", id]);
    } catch (error) {
      if (!(await this.confirmLaunchTargetAbsent(session, id))) {
        throw new UnconfirmedPaneStopError(
          `Zellij tab ${id} stop unconfirmed`,
          error,
        );
      }
    }
  }
  private async deleteLaunchSession(session: string): Promise<void> {
    try {
      await runLaunchCli("delete-session", [
        "delete-session",
        session,
        "--force",
      ]);
    } catch (error) {
      if (!(await this.confirmLaunchTargetAbsent(session))) {
        throw new UnconfirmedPaneStopError(
          `Zellij session ${session} stop unconfirmed`,
          error,
        );
      }
    }
  }
  private async confirmLaunchTargetAbsent(
    session: string,
    tabId?: string,
  ): Promise<boolean> {
    try {
      const sessions = await runLaunchCli("list-sessions", [
        "list-sessions",
        "--no-formatting",
      ]);
      const rows = sessions.split("\n").filter((line) => line.length > 0);
      if (rows.length === 0) return false;
      const parsedRows = rows.map((line) =>
        /^(\S+) \[(?:Created \d+(?:ms|s|m|h|d) ago|EXITED)\]$/.exec(line),
      );
      if (parsedRows.some((match) => match === null)) return false;
      const sessionRow = parsedRows.find(
        (match) => match?.[1] === session,
      )?.[0];
      if (!sessionRow || sessionRow.endsWith("[EXITED]")) return true;
      if (tabId === undefined) return false;
      const panes = await this.listLaunchPanes(session);
      if (panes.some((pane) => pane.tab_id === undefined)) return false;
      return !panes.some((pane) => String(pane.tab_id) === tabId);
    } catch {
      return false;
    }
  }

  private async confirmLaunchPaneAbsent(
    session: string,
    paneId: string,
  ): Promise<boolean> {
    try {
      const panes = await this.listLaunchPanes(session);
      return !panes.some(
        (pane) => !pane.is_plugin && String(pane.id) === paneId,
      );
    } catch {
      return false;
    }
  }

  /**
   * Match a `list-panes --json` row against a pane id we hold.
   *
   * Plugin panes MUST be excluded, not merely deprioritized: zellij numbers
   * `terminal_N` and `plugin_N` in SEPARATE namespaces, and `normalizePaneId`
   * strips the prefix, so the two collapse onto the same integer. Verified
   * against zellij 0.44.3 — a fresh session lists a `zellij:link` plugin pane
   * with `id: 0` alongside the shell's terminal pane, also `id: 0`. Matching on
   * the bare integer therefore reported a closed sub-agent pane as still alive
   * (the plugin pane kept answering for it), which would make the artifact
   * poller believe a finished child was running forever. Our pane is always a
   * terminal pane: `createPane` only ever selects `!is_plugin`.
   */
  private paneRowMatches(pane: ZellijPaneRow, target: string): boolean {
    return (
      !pane.is_plugin && String(pane.id) === target && pane.exited !== true
    );
  }

  /**
   * Probe pane liveness from a complete backend pane listing. Backend and parse
   * failures are `unknown`, distinct from a successful listing without the pane.
   */
  getPaneLiveness(paneId: string, session?: string): PaneLiveness {
    const target = normalizePaneId(paneId);
    if (!/^\d+$/.test(target)) return "unknown";
    try {
      const output = execFileSync(
        "zellij",
        [...this.sessionFlag(session), "action", "list-panes", "--json"],
        { encoding: "utf8", timeout: 5000 },
      );
      return parsePaneListing(output).some((pane) =>
        this.paneRowMatches(pane, target),
      )
        ? "alive"
        : "dead";
    } catch {
      return "unknown";
    }
  }

  private listPanesAsync(
    session?: string,
  ): Promise<readonly ZellijPaneRow[] | undefined> {
    const key = session ?? "";
    const probe = this.paneListingProbes.get(key) ?? {};
    this.paneListingProbes.set(key, probe);
    if (
      probe.cachedAt !== undefined &&
      Date.now() - probe.cachedAt < PANE_LIVENESS_CACHE_MS
    ) {
      return Promise.resolve(probe.panes);
    }
    if (probe.inFlight) return probe.inFlight;
    const request = new Promise<readonly ZellijPaneRow[] | undefined>(
      (resolve) => {
        try {
          execFile(
            "zellij",
            [...this.sessionFlag(session), "action", "list-panes", "--json"],
            { encoding: "utf8", timeout: 5000 },
            (error, stdout) => {
              if (error) {
                resolve(undefined);
                return;
              }
              try {
                resolve(parsePaneListing(stdout));
              } catch {
                resolve(undefined);
              }
            },
          );
        } catch {
          resolve(undefined);
        }
      },
    );
    probe.inFlight = request;
    void request.then((panes) => {
      probe.cachedAt = Date.now();
      probe.panes = panes;
      if (probe.inFlight === request) probe.inFlight = undefined;
    });
    return request;
  }

  async getPaneLivenessAsync(
    paneId: string,
    session?: string,
  ): Promise<PaneLiveness> {
    const target = normalizePaneId(paneId);
    if (!/^\d+$/.test(target)) return "unknown";
    const panes = await this.listPanesAsync(session);
    if (!panes) return "unknown";
    return panes.some((pane) => this.paneRowMatches(pane, target))
      ? "alive"
      : "dead";
  }

  private runActionAsync(
    session: string | undefined,
    args: readonly string[],
  ): Promise<string | undefined> {
    return new Promise((resolve) => {
      try {
        execFile(
          "zellij",
          [...this.sessionFlag(session), "action", ...args],
          { encoding: "utf8", timeout: 5000 },
          (error, stdout) => {
            resolve(error ? undefined : stdout);
          },
        );
      } catch {
        resolve(undefined);
      }
    });
  }

  /**
   * Probe whether a pane is focused in the user's attached zellij client.
   * A detached session has no listed clients and is therefore inactive.
   */
  async getPaneActivityAsync(
    paneId: string,
    session?: string,
  ): Promise<PaneActivity> {
    const target = normalizePaneId(paneId);
    if (!/^\d+$/.test(target)) return "unknown";

    const [clientsOutput, tabsOutput, panesOutput] = await Promise.all([
      this.runActionAsync(session, ["list-clients"]),
      this.runActionAsync(session, ["list-tabs", "--json"]),
      this.runActionAsync(session, [
        "list-panes",
        "--all",
        "--state",
        "--tab",
        "--json",
      ]),
    ]);
    if (
      clientsOutput === undefined ||
      tabsOutput === undefined ||
      panesOutput === undefined
    ) {
      return "unknown";
    }

    let attached: boolean;
    let tabs: ZellijTabRow[];
    let panes: ZellijPaneRow[];
    try {
      attached = parseClientListing(clientsOutput);
      tabs = parseTabListing(tabsOutput);
      panes = parsePaneListing(panesOutput);
    } catch {
      return "unknown";
    }
    if (!attached) return "inactive";

    const pane = panes.find(
      (candidate) => !candidate.is_plugin && String(candidate.id) === target,
    );
    if (!pane || pane.exited === true) return "inactive";
    if (
      pane.is_focused === undefined ||
      pane.is_floating === undefined ||
      pane.is_suppressed === undefined ||
      (pane.tab_id === undefined && pane.tab_position === undefined)
    ) {
      return "unknown";
    }

    const tab = tabs.find((candidate) => paneBelongsToTab(pane, candidate));
    if (!tab || tab.active === undefined) return "unknown";
    if (tab.active !== true || pane.is_suppressed) return "inactive";
    if (!pane.is_focused) return "inactive";
    if (
      pane.is_floating !== true &&
      panes.some((candidate) => isFocusedVisibleFloatingPane(candidate, tab))
    ) {
      return "inactive";
    }
    return "active";
  }

  async sendLaunchCommand(
    paneId: string,
    text: string,
    _server: string | undefined,
    assertCurrent: () => void,
    session?: string,
  ): Promise<void> {
    if (!isZellijSessionName(session) || !/^\d+$/.test(paneId)) {
      throw new Error("Invalid Zellij launch pane address");
    }
    const target = ["--pane-id", paneId, "--"];
    assertCurrent();
    await this.launchAction(session, "write-chars", [...target, text]);
    assertCurrent();
    await this.launchAction(session, "write", [...target, "13"]);
  }

  async closeLaunchPane(ref: PaneRef): Promise<void> {
    if (!isZellijSessionName(ref.session) || !/^\d+$/.test(ref.paneId)) {
      throw new UnconfirmedPaneStopError("Zellij invalid exact pane reference");
    }
    const container = this.launchContainers.get(ref);
    try {
      if (container?.kind === "detached") {
        await this.deleteLaunchSession(ref.session);
      } else if (container?.kind === "tab") {
        await this.closeLaunchTab(ref.session, container.id);
      } else {
        try {
          await this.launchAction(ref.session, "close-pane", [
            "--pane-id",
            ref.paneId,
          ]);
        } catch (error) {
          if (!(await this.confirmLaunchPaneAbsent(ref.session, ref.paneId))) {
            throw new UnconfirmedPaneStopError(
              `Zellij pane ${ref.paneId} stop unconfirmed`,
              error,
            );
          }
        }
      }
      this.launchContainers.delete(ref);
    } catch (error) {
      throw new UnconfirmedPaneStopError(
        `Zellij session ${ref.session} stop unconfirmed`,
        error,
      );
    }
  }

  /**
   * Send literal text to the pane's shell input buffer, character by
   * character. Does NOT submit (no Enter).
   */
  sendKeys(paneId: string, text: string, session?: string): void {
    execMuxOrThrow(
      "zellij",
      "write-chars",
      "zellij",
      [
        ...this.sessionFlag(session),
        "action",
        "write-chars",
        "--pane-id",
        normalizePaneId(paneId),
        // `--` terminates flag parsing. Follow-up text is user/model controlled;
        // starting it with `-` otherwise fails the whole command (zellij's own
        // error even suggests the fix: "use `-- -n`").
        "--",
        text,
      ],
      { encoding: "utf8", timeout: 5000 },
    );
  }

  /**
   * Send a single Enter / Return key to the pane (decimal 13 = Enter key).
   */
  sendEnter(paneId: string, session?: string): void {
    execMuxOrThrow(
      "zellij",
      "write 13",
      "zellij",
      [
        ...this.sessionFlag(session),
        "action",
        "write",
        "--pane-id",
        normalizePaneId(paneId),
        // Symmetric with sendKeys; `13` needs no protection itself, but the
        // terminator keeps the two write paths shaped identically.
        "--",
        "13",
      ],
      { encoding: "utf8", timeout: 5000 },
    );
  }

  /**
   * Kill the pane. Best-effort — no throw on already-dead panes.
   */
  killPane(paneId: string, session?: string): void {
    try {
      execFileSync(
        "zellij",
        [
          ...this.sessionFlag(session),
          "action",
          "close-pane",
          "--pane-id",
          normalizePaneId(paneId),
        ],
        { stdio: "ignore", timeout: 5000 },
      );
    } catch {
      // Best effort — pane may already be dead.
    }
  }

  focusPane(ref: PaneRef): Promise<void> {
    return new Promise((resolve, reject) => {
      const focusArgs = ref.windowName
        ? [
            ...this.sessionFlag(ref.session),
            "action",
            "go-to-tab-name",
            ref.windowName,
          ]
        : [
            ...this.sessionFlag(ref.session),
            "action",
            "focus-pane-id",
            normalizePaneId(ref.paneId),
          ];
      execFile("zellij", focusArgs, { timeout: 5000 }, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  /**
   * Capture bounded pane output via streaming `action dump-screen --full`.
   *
   * Zellij has no server-side line bound, so stdout is consumed as raw bytes
   * into a tail ring sized from `maxBytes`. The full dump is never accumulated,
   * and UTF-8 decoding happens only after the process closes and a leading
   * partial code point has been skipped.
   */
  capturePane(
    ref: PaneRef,
    opts: CapturePaneOptions,
  ): Promise<CapturePaneResult> {
    return new Promise((resolve, reject) => {
      const maxBytes = Number.isFinite(opts.maxBytes)
        ? Math.max(0, Math.floor(opts.maxBytes))
        : 0;
      const stdoutTail = new BoundedByteTail(maxBytes);
      const stderrTail = new BoundedByteTail(8192);
      let settled = false;
      let forceKillTimer: NodeJS.Timeout | undefined;
      let child: ChildProcess;
      try {
        child = spawn(
          "zellij",
          [
            ...this.sessionFlag(ref.session),
            "action",
            "dump-screen",
            "--full",
            "--pane-id",
            normalizePaneId(ref.paneId),
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
      } catch (error) {
        reject(error);
        return;
      }

      child.stdout?.on("data", (chunk: Buffer | string) => {
        stdoutTail.append(chunk);
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        stderrTail.append(chunk);
      });

      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill("SIGTERM");
        forceKillTimer = setTimeout(() => child.kill("SIGKILL"), 1000);
        forceKillTimer.unref();
        reject(new Error("[zellij] dump-screen timed out"));
      }, 5000);
      timeout.unref();

      child.once("error", (error) => {
        clearTimeout(timeout);
        if (settled) return;
        settled = true;
        reject(error);
      });
      child.once("close", (code, signal) => {
        clearTimeout(timeout);
        clearTimeout(forceKillTimer);
        if (settled) return;
        settled = true;
        if (code !== 0) {
          const stderr = stderrTail.toBuffer().toString("utf8").trim();
          const detail = stderr ? `: ${stderr}` : signal ? ` (${signal})` : "";
          reject(new Error(`[zellij] dump-screen failed${detail}`));
          return;
        }

        const raw = stdoutTail.toBuffer();
        let utf8Start = 0;
        while (utf8Start < raw.length && (raw[utf8Start]! & 0xc0) === 0x80) {
          utf8Start++;
        }
        const bounded = boundCaptureOutput(
          raw.subarray(utf8Start).toString("utf8"),
          opts,
        );
        resolve({
          output: bounded.output,
          truncated: stdoutTail.truncated || utf8Start > 0 || bounded.truncated,
        });
      });
    });
  }

  /**
   * Whether a client is attached to `session`.
   *
   * Deliberately resolves `undefined` — "cannot determine" — for any session
   * that is still alive. zellij's `list-sessions` reports creation age and an
   * `EXITED` marker but says nothing about attachment: a background session
   * nobody has ever attached to prints exactly the same line as an attached one
   * (verified against 0.44.3 — `zellij attach --create-background <n>` then
   * `list-sessions --no-formatting` yields `<n> [Created 1s ago]`, with no
   * marker to test). Guessing here would make the supervisor warn "not attached"
   * at random, which is worse than staying quiet, so the consumer's
   * feature-detection path is left to no-op on this backend.
   *
   * A session that is gone or `EXITED` is the one case we can answer: it
   * definitively has no attached client, so that resolves `false`.
   */
  hasAttachedClientAsync(session?: string): Promise<boolean | undefined> {
    if (!session) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      try {
        execFile(
          "zellij",
          ["list-sessions", "--no-formatting"],
          { encoding: "utf8", timeout: 5000 },
          (error, stdout) => {
            if (error) {
              resolve(undefined);
              return;
            }
            const line = stdout
              .split("\n")
              .find((row) => row.trim().startsWith(`${session} `));
            // Absent or explicitly exited ⇒ certainly unattached.
            if (!line || line.includes("EXITED")) {
              resolve(false);
              return;
            }
            resolve(undefined);
          },
        );
      } catch {
        resolve(undefined);
      }
    });
  }

  /**
   * Open the bounded supervisor content in a floating zellij pane.
   *
   * Kept behaviourally identical to the tmux twin: spawn asynchronously, resolve
   * `true` once the overlay survives the spawn grace window, resolve `false`
   * when zellij rejects the request. Previously this was a synchronous
   * fire-and-forget that returned `true` unconditionally while the tmux twin
   * blocked the event loop — same interface, opposite behaviour.
   *
   * `--name` is not a format context in zellij (verified: a `#(...)` pane name
   * executes nothing), but it is still untrusted text in an argv slot: a name
   * beginning with `-` makes zellij's clap parser reject the whole command
   * (`Found argument '-r' which wasn't expected`). `sanitizeViewerTitle` handles
   * that along with the tmux format hazard, so both backends sanitize alike.
   */
  showNativeViewer(title: string, content: string): Promise<boolean> {
    if (!process.env.ZELLIJ) return Promise.resolve(false);
    const command = `printf '%s\\n' ${shellEscape(content)}; printf '\\nPress Enter to close'; read _`;
    return spawnNativeViewer("zellij", [
      ...this.sessionFlag(process.env.ZELLIJ_SESSION_NAME),
      "action",
      "new-pane",
      "--floating",
      "--name",
      sanitizeViewerTitle(title),
      "--blocking",
      "--close-on-exit",
      "--",
      "sh",
      "-lc",
      command,
    ]);
  }

  /**
   * Build the user-facing commands to attach to (or focus) the child's pane.
   *
   * Two forms:
   *   - `attachCommand`: works from a plain shell — attaches to the zellij
   *     session.
   *   - `focusCommand`: works from inside the same zellij session — goes to
   *     the tab (background mode) or focuses the pane by id (split mode).
   *
   * Session name comes from the `session` returned by `createPane` (threaded
   * through by the caller), falling back to `ZELLIJ_SESSION_NAME` for an
   * in-session spawn.
   */
  buildAttachCommands(opts: {
    paneId: string;
    windowName?: string;
    session?: string;
  }): {
    attachCommand: string;
    focusCommand: string;
  } {
    const sessionName = opts.session || process.env.ZELLIJ_SESSION_NAME || "";
    const escapedSession = shellEscape(sessionName);

    if (opts.windowName) {
      // Background mode: pane lives in a named tab.
      return {
        attachCommand: `zellij attach ${escapedSession}`,
        focusCommand: `zellij action go-to-tab-name ${shellEscape(opts.windowName)}`,
      };
    }

    // Visible split: focus by pane id. The zellij action is `focus-pane-id`
    // (there is no `focus-pane`), and it takes the bare pane id as a
    // positional argument. No `\;` chaining — that's tmux-only syntax.
    return {
      attachCommand: `zellij attach ${escapedSession}`,
      focusCommand: `zellij action focus-pane-id ${shellEscape(normalizePaneId(opts.paneId))}`,
    };
  }
}
