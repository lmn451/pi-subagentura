import type {
  ExtensionUIContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import type { Component, OverlayHandle, TUI } from "@earendil-works/pi-tui";
import { Key, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { promises as fs, type promises as fsTypes } from "node:fs";
import { join } from "node:path";
import type { JobState } from "./helpers";
import type { InteractiveSubagentState } from "./interactive-tmux";
import type { SessionOwnerToken } from "./session-scope";
import type { WorkflowJobState } from "./workflow-jobs";
import {
  formatWorkflowUsage,
  formatWorkflowUsageFields,
  formatWorkflowUsageLegend,
  presentWorkflowUsage,
} from "./workflow-core";
import {
  RESPONSIVE_FLOW_GAP,
  RESPONSIVE_FLOW_MIN_COLUMN_WIDTH,
  responsiveFlowColumnCount,
  responsiveFlowColumnWidths,
  responsiveFlowMinimumWidth,
} from "./rendering";
import { parseJsonRecord } from "./json-input";
import { assertNever } from "./assert-never";

export const INTERACTIVE_SUPERVISOR_SHORTCUT = "ctrl+alt+a";
const DEFAULT_REFRESH_INTERVAL_MS = 1_000;
const DETAIL_OUTPUT_MAX_BYTES = 4 * 1024;
const DETAIL_EVENTS_MAX_BYTES = 8 * 1024;
const DETAIL_PREVIEW_MAX_CHARS = 512;
const DETAIL_EVENT_COUNT = 3;
const DETAIL_WORKFLOW_AGENT_COUNT = 20;
export const INTERACTIVE_SUPERVISOR_MIN_COLUMN_WIDTH =
  RESPONSIVE_FLOW_MIN_COLUMN_WIDTH;
const SUPERVISOR_GRID_PREFIX = "│ ";
const SUPERVISOR_GRID_GAP = RESPONSIVE_FLOW_GAP;
const SUPERVISOR_GRID_OPTIONS = {
  prefix: SUPERVISOR_GRID_PREFIX,
  gap: SUPERVISOR_GRID_GAP,
  minColumnWidth: INTERACTIVE_SUPERVISOR_MIN_COLUMN_WIDTH,
};

export function interactiveSupervisorMinimumGridWidth(columns: number): number {
  return responsiveFlowMinimumWidth(columns, SUPERVISOR_GRID_OPTIONS);
}

export function interactiveSupervisorColumnCount(
  width: number,
  itemCount: number,
): number {
  return responsiveFlowColumnCount(width, itemCount, SUPERVISOR_GRID_OPTIONS);
}

export type InteractiveSupervisorAction = { kind: "close" };
type SupervisorDone = (action: InteractiveSupervisorAction) => void;
// Keep the exact lifecycle owner beside each callback so peer shutdown cannot
// close another session's overlay.
const activeDoneHandles = new Map<
  SupervisorDone,
  SessionOwnerToken | undefined
>();

interface SupervisorItemBase {
  depth: number;
  actionable: boolean;
}

/** Bounded artifact preview for an expanded row, read off the render path. */
export interface SupervisorArtifactDetails {
  lifecycle: string;
  events: string;
  output: string;
}

export interface InteractiveSupervisorOrigin {
  source: "registry" | "lineage";
  rootId?: string;
  ownerSessionId?: string;
  parentAgentId?: string;
}

export interface InteractiveSupervisorItem extends SupervisorItemBase {
  kind?: "interactive";
  state: InteractiveSubagentState;
  pendingLaunch?: boolean;
  origin?: InteractiveSupervisorOrigin;
}

export interface InProcessSupervisorItem extends SupervisorItemBase {
  kind: "in-process";
  job: JobState;
}

export interface WorkflowSupervisorItem extends SupervisorItemBase {
  kind: "workflow";
  job: WorkflowJobState;
}

export type AsyncSupervisorItem =
  | InteractiveSupervisorItem
  | InProcessSupervisorItem
  | WorkflowSupervisorItem;

export interface InteractiveSupervisorOptions {
  done: SupervisorDone;
  requestRender?: () => void;
  notify?: (message: string, level?: "info" | "warning" | "error") => void;
  cancel?: (id: string) => unknown;
  cancelObserved?: (state: InteractiveSubagentState) => unknown;
  cancelInProcess?: (job: JobState) => boolean;
  cancelWorkflow?: (job: WorkflowJobState) => boolean;
  focus?: (state: InteractiveSubagentState) => void | Promise<void>;
  view?: (state: InteractiveSubagentState) => void | Promise<void>;
  nativeView?: (state: InteractiveSubagentState) => void | Promise<void>;
  cancelSubtree?: (state: InteractiveSubagentState) => void | Promise<void>;
  /**
   * Whether a mux client is attached to the target's session. `undefined` means
   * the backend cannot tell. Focus is server-side state, so a "successful" focus
   * with no client attached is a silent no-op the user must be warned about.
   */
  hasAttachedClient?: (
    state: InteractiveSubagentState,
  ) => Promise<boolean | undefined> | boolean | undefined;
  /** Warning/status lines rendered under the list (hidden nodes, refresh failures). */
  status?: () => string[];
  /** Effective overlay height; absent means the safe height is unknown. */
  availableHeight?: () => number | undefined;
  refreshIntervalMs?: number;
  now?: () => number;
  items?: () => AsyncSupervisorItem[];
  refresh?: () => void | Promise<void>;
}

export class InteractiveSupervisorComponent {
  private selectedIndex = 0;
  // Match vertical movement to the layout the user last saw. Before the first
  // render, and whenever the list falls back to one column, movement is linear.
  private renderedColumns = 1;
  private selectedKey?: string;
  private expanded = new Set<string>();
  private cachedWidth?: number;
  private cachedHeight?: number;
  private cachedLines?: string[];
  private readonly timer?: ReturnType<typeof setInterval>;
  private disposed = false;
  private refreshing = false;
  /**
   * Artifact previews for expanded rows, filled by the async refresh. render()
   * must never touch the filesystem: its cache is invalidated on every refresh
   * tick, so a sync read there ran ~10 blocking syscalls per expanded row per
   * second on the TUI thread.
   */
  private artifactDetails = new Map<string, SupervisorArtifactDetails>();

  constructor(private readonly opts: InteractiveSupervisorOptions) {
    const refreshIntervalMs =
      opts.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS;
    if (refreshIntervalMs > 0 && opts.requestRender) {
      this.timer = setInterval(() => void this.refresh(), refreshIntervalMs);
      this.timer.unref?.();
    }
  }

  render(width: number): string[] {
    const availableHeight = normalizeAvailableHeight(
      this.opts.availableHeight?.(),
    );
    if (
      this.cachedLines &&
      this.cachedWidth === width &&
      this.cachedHeight === availableHeight
    ) {
      return this.cachedLines;
    }
    const items = this.items();
    const now = this.now();
    const status = (this.opts.status?.() ?? []).map((line) =>
      trunc(`│ ${compactText(line)}`, width),
    );
    const helpLines =
      width >= 68
        ? [
            "│ ↑↓/jk select · enter/→ details · ← collapse",
            "│ x cancel item · X cancel subtree · r refresh · q/esc close",
            "│ Interactive: v snapshot · n native viewer · f focus · a attach",
            "│ Expand for return keys · registry=live · lineage=persisted",
          ]
        : [
            "│ All: ↑↓/jk select · enter/→ details · ← collapse",
            "│ All: x cancel item · r refresh · q/esc close",
            "│ Interactive: v snapshot · n native viewer · f focus",
            "│ Interactive: a show attach cmd · X cancel subtree",
            "│ Focus: expand first to see native return keys",
            "│ Sources: registry=live · lineage=persisted",
          ];
    const lines = [
      trunc("┌ Async Subagents", width),
      ...helpLines.map((line) => trunc(line, width)),
    ];

    if (items.length === 0) {
      this.renderedColumns = 1;
      lines.push(trunc("│ No async subagents.", width));
    } else {
      const fixedHeight = lines.length + status.length + 1;
      lines.push(
        ...this.renderItems(items, width, availableHeight, fixedHeight, now),
      );
    }

    lines.push(...status);
    lines.push(trunc(`└${"─".repeat(Math.max(0, width - 2))}┘`, width));
    this.cachedWidth = width;
    this.cachedHeight = availableHeight;
    this.cachedLines = lines;
    return lines;
  }

  private renderItems(
    items: AsyncSupervisorItem[],
    width: number,
    availableHeight: number | undefined,
    fixedHeight: number,
    now: number,
  ): string[] {
    const columns = interactiveSupervisorColumnCount(width, items.length);
    if (columns > 1 && availableHeight !== undefined) {
      const grid = this.renderGridItems(items, width, columns, now);
      if (fixedHeight + grid.length <= availableHeight) {
        this.renderedColumns = columns;
        return grid;
      }
    }
    this.renderedColumns = 1;
    return this.renderLinearItems(items, width, now);
  }

  private renderLinearItems(
    items: AsyncSupervisorItem[],
    width: number,
    now: number,
  ): string[] {
    const lines: string[] = [];
    items.forEach((item, index) => {
      const itemKey = supervisorItemKey(item);
      lines.push(trunc(`│ ${this.summary(item, index, now)}`, width));
      if (this.expanded.has(itemKey)) {
        lines.push(
          ...formatAsyncDetails(item, width, this.artifactDetails.get(itemKey)),
        );
      }
    });
    return lines;
  }

  private renderGridItems(
    items: AsyncSupervisorItem[],
    width: number,
    columns: number,
    now: number,
  ): string[] {
    const columnWidths = supervisorGridColumnWidths(width, columns);
    const lines: string[] = [];
    for (let start = 0; start < items.length; start += columns) {
      const cells = columnWidths.map((cellWidth, offset) => {
        const item = items[start + offset];
        const summary = item ? this.summary(item, start + offset, now) : "";
        return truncateToWidth(summary, cellWidth, "…", true);
      });
      lines.push(
        trunc(
          `${SUPERVISOR_GRID_PREFIX}${cells.join(SUPERVISOR_GRID_GAP)}`,
          width,
        ),
      );
      // Details retain the original full width instead of becoming unreadable
      // inside a summary cell. Multiple expansions follow row-major item order.
      for (let offset = 0; offset < columns; offset++) {
        const item = items[start + offset];
        if (!item) continue;
        const itemKey = supervisorItemKey(item);
        if (!this.expanded.has(itemKey)) continue;
        lines.push(
          ...formatAsyncDetails(item, width, this.artifactDetails.get(itemKey)),
        );
      }
    }
    return lines;
  }

  private summary(
    item: AsyncSupervisorItem,
    index: number,
    now: number,
  ): string {
    const itemKey = supervisorItemKey(item);
    const marker = index === this.selectedIndex ? "▶" : "○";
    const disclosure = this.expanded.has(itemKey) ? "▾" : "▸";
    return `${"  ".repeat(item.depth)}${marker} ${disclosure} ${formatAsyncSupervisorSummary(item, now)}`;
  }

  handleInput(data: string): void {
    if (
      matchesKey(data, Key.escape) ||
      matchesKey(data, "q") ||
      matchesKey(data, Key.ctrlAlt("a"))
    ) {
      this.opts.done({ kind: "close" });
      return;
    }

    const items = this.items();
    if (matchesKey(data, Key.up) || matchesKey(data, "k")) {
      this.selectIndex(items, this.moveSelectionIndex(items.length, -1));
      this.changed();
      return;
    }
    if (matchesKey(data, Key.down) || matchesKey(data, "j")) {
      this.selectIndex(items, this.moveSelectionIndex(items.length, 1));
      this.changed();
      return;
    }
    if (matchesKey(data, "r")) {
      void this.refresh();
      return;
    }

    const selectedItem = items[this.selectedIndex];
    if (!selectedItem) return;
    const itemKey = supervisorItemKey(selectedItem);
    if (matchesKey(data, Key.enter) || matchesKey(data, Key.right)) {
      this.toggle(itemKey);
      return;
    }
    if (matchesKey(data, Key.left)) {
      this.expanded.delete(itemKey);
      this.changed();
      return;
    }
    if (matchesKey(data, "x")) {
      this.cancelItem(selectedItem);
      return;
    }
    if (matchesKey(data, "a")) {
      const state = this.interactiveStateForAction(selectedItem, "attach");
      if (state) {
        this.opts.notify?.(
          `Attach command for ${state.name}:\n${state.attachCommand}`,
          "info",
        );
      }
      return;
    }
    if (matchesKey(data, "v")) {
      const state = this.interactiveStateForAction(selectedItem, "view");
      if (state) void this.runAction("view", state, this.opts.view);
      return;
    }
    if (matchesKey(data, "n")) {
      const state = this.interactiveStateForAction(selectedItem, "native view");
      if (state)
        void this.runAction("open native view", state, this.opts.nativeView);
      return;
    }
    if (matchesKey(data, "f")) {
      const state = this.interactiveStateForAction(selectedItem, "focus");
      if (state) void this.focusItem(state);
      return;
    }
    if (matchesKey(data, Key.shift("x"))) {
      this.cancelInteractiveSubtree(selectedItem);
    }
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedHeight = undefined;
    this.cachedLines = undefined;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer) clearInterval(this.timer);
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private items(): AsyncSupervisorItem[] {
    const items = (this.opts.items?.() ?? []).filter(supervisorItemIsActive);
    const stableIndex = this.selectedKey
      ? items.findIndex((item) => supervisorItemKey(item) === this.selectedKey)
      : -1;
    this.selectedIndex =
      stableIndex >= 0
        ? stableIndex
        : clampIndex(this.selectedIndex, items.length);
    this.selectedKey = items[this.selectedIndex]
      ? supervisorItemKey(items[this.selectedIndex])
      : undefined;
    return items;
  }

  private selectIndex(items: AsyncSupervisorItem[], index: number): void {
    this.selectedIndex = clampIndex(index, items.length);
    this.selectedKey = items[this.selectedIndex]
      ? supervisorItemKey(items[this.selectedIndex])
      : undefined;
  }

  private moveSelectionIndex(length: number, delta: -1 | 1): number {
    if (this.renderedColumns <= 1) return this.selectedIndex + delta;
    return moveGridIndex(
      this.selectedIndex,
      length,
      this.renderedColumns,
      delta,
    );
  }

  private toggle(id: string): void {
    const expanding = !this.expanded.has(id);
    if (expanding) this.expanded.add(id);
    else {
      this.expanded.delete(id);
      this.artifactDetails.delete(id);
    }
    // Repaint the row shape immediately; the artifact previews it needs are read
    // asynchronously and land on a later tick as "loading…" resolves.
    this.changed();
    if (expanding) void this.refresh();
  }

  private cancelItem(item: AsyncSupervisorItem): void {
    let cancelled: boolean | "exited" | Promise<boolean | "exited">;
    let label: string;
    switch (item.kind) {
      case "in-process":
        cancelled = this.opts.cancelInProcess?.(item.job) ?? false;
        label = item.job.id;
        break;
      case "workflow":
        cancelled = this.opts.cancelWorkflow?.(item.job) ?? false;
        label = item.job.name;
        break;
      case undefined:
      case "interactive": {
        const result = this.opts.cancelObserved
          ? this.opts.cancelObserved(item.state)
          : this.opts.cancel?.(item.state.id);
        const outcome = (value: unknown) =>
          value === item.state && item.state.status === "exited"
            ? ("exited" as const)
            : Boolean(value);
        cancelled =
          result instanceof Promise ? result.then(outcome) : outcome(result);
        label = item.state.name;
        break;
      }
      default:
        return assertNever(item);
    }
    if (cancelled instanceof Promise) {
      void cancelled
        .then((success) => this.reportCancellation(label, success))
        .catch((error: unknown) => {
          const message =
            error instanceof Error ? error.message : String(error);
          this.opts.notify?.(`Could not cancel: ${message}`, "error");
          this.changed();
        });
      return;
    }
    this.reportCancellation(label, cancelled);
  }

  private reportCancellation(
    label: string,
    cancelled: boolean | "exited",
  ): void {
    if (cancelled === "exited") {
      this.opts.notify?.(`${label} already exited.`, "info");
      this.changed();
      return;
    }
    this.opts.notify?.(
      cancelled ? `Cancelled ${label}.` : `${label} is no longer running.`,
      cancelled ? "warning" : "error",
    );
    this.changed();
  }

  private cancelInteractiveSubtree(item: AsyncSupervisorItem): void {
    const state = interactiveState(item);
    if (!state) {
      this.opts.notify?.(
        "Subtree cancellation is only available for interactive agents.",
        "info",
      );
      return;
    }
    void this.runAction("cancel subtree", state, this.opts.cancelSubtree);
  }

  private interactiveStateForAction(
    item: AsyncSupervisorItem,
    action: string,
  ): InteractiveSubagentState | undefined {
    const state = interactiveState(item);
    if (!state) {
      this.opts.notify?.(
        `${action} is only available for interactive agents.`,
        "info",
      );
    } else if (!item.actionable) {
      this.opts.notify?.("Pending launch pane is unverified.", "warning");
      return undefined;
    }
    return state;
  }

  private changed(): void {
    if (this.disposed) return;
    this.invalidate();
    this.opts.requestRender?.();
  }

  private async refresh(): Promise<void> {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      // Avoid `await undefined` — that yields a microtask and breaks the
      // no-refresh path, which previously called changed() synchronously.
      if (this.opts.refresh) await this.opts.refresh();
      if (this.expanded.size > 0) await this.loadArtifactDetails();
    } finally {
      this.refreshing = false;
      this.changed();
    }
  }

  /** Read the artifact previews for expanded interactive rows, off the render path. */
  private async loadArtifactDetails(): Promise<void> {
    const wanted = new Map<string, InteractiveSubagentState>();
    for (const item of this.items()) {
      const key = supervisorItemKey(item);
      if (!this.expanded.has(key)) continue;
      const state = interactiveState(item);
      if (state) wanted.set(key, state);
    }
    for (const key of [...this.artifactDetails.keys()]) {
      if (!wanted.has(key)) this.artifactDetails.delete(key);
    }
    const loaded = await Promise.all(
      [...wanted].map(
        async ([key, state]) =>
          [key, await readArtifactDetails(state)] as const,
      ),
    );
    for (const [key, details] of loaded) {
      this.artifactDetails.set(key, details);
    }
  }

  /**
   * Focus the pane, then tell the user when the focus landed on a session no
   * client is attached to — otherwise `f` looks like a silent no-op.
   */
  private async focusItem(state: InteractiveSubagentState): Promise<void> {
    if (!this.opts.focus) {
      this.opts.notify?.("focus is not available in this session.", "info");
      return;
    }
    try {
      await this.opts.focus(state);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.opts.notify?.(`Unable to focus: ${message}`, "error");
      return;
    } finally {
      this.changed();
    }
    let attached: boolean | undefined;
    try {
      attached = await this.opts.hasAttachedClient?.(state);
    } catch {
      attached = undefined;
    }
    if (attached === false) {
      this.opts.notify?.(
        `Focused ${compactText(state.name)}, but no client is attached to its mux session — attach with:\n${state.attachCommand}`,
        "warning",
      );
    }
  }

  private async runAction(
    label: string,
    state: InteractiveSubagentState,
    action?: (state: InteractiveSubagentState) => void | Promise<void>,
  ): Promise<void> {
    if (!action) {
      this.opts.notify?.(`${label} is not available in this session.`, "info");
      return;
    }
    try {
      await action(state);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.opts.notify?.(`Unable to ${label}: ${message}`, "error");
    } finally {
      this.changed();
    }
  }
}

interface SupervisorTui {
  requestRender?: () => void;
  showOverlay?: TUI["showOverlay"];
  terminal?: Pick<TUI["terminal"], "rows">;
}

function ditherBackdropLine(width: number, row: number): string {
  const safeWidth = Math.max(0, width);
  const offset = row % 2 === 0 ? 0 : 2;
  return Array.from({ length: safeWidth }, (_, column) =>
    (column + offset) % 4 === 0 ? "░" : " ",
  ).join("");
}

class InteractiveSupervisorBackdrop implements Component {
  private cachedWidth?: number;
  private cachedRows?: number;
  private cachedLines?: string[];

  constructor(
    private readonly rows: () => number,
    private readonly paint: (text: string) => string,
  ) {}

  render(width: number): string[] {
    const rows = Math.max(1, this.rows());
    if (
      this.cachedLines &&
      this.cachedWidth === width &&
      this.cachedRows === rows
    ) {
      return this.cachedLines;
    }
    const lines = Array.from({ length: rows }, (_, row) =>
      this.paint(ditherBackdropLine(width, row)),
    );
    this.cachedWidth = width;
    this.cachedRows = rows;
    this.cachedLines = lines;
    return lines;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedRows = undefined;
    this.cachedLines = undefined;
  }
}

function showSupervisorBackdrop(
  tui: SupervisorTui,
  theme: Theme | undefined,
): OverlayHandle | undefined {
  const backdrop = new InteractiveSupervisorBackdrop(
    () => Math.max(1, tui.terminal?.rows ?? 1),
    (text) => {
      const foreground =
        typeof theme?.fg === "function" ? theme.fg("dim", text) : text;
      return typeof theme?.bg === "function"
        ? theme.bg("customMessageBg", foreground)
        : foreground;
    },
  );
  if (typeof tui.showOverlay !== "function") return undefined;
  return tui.showOverlay(backdrop, {
    anchor: "center",
    width: "100%",
    maxHeight: "100%",
    nonCapturing: true,
  });
}

export async function showInteractiveSupervisor(
  ui: ExtensionUIContext,
  options: Omit<
    InteractiveSupervisorOptions,
    "done" | "requestRender" | "notify"
  > = {},
  owner?: SessionOwnerToken,
): Promise<InteractiveSupervisorAction> {
  const custom = (ui as ExtensionUIContext & { custom?: Function }).custom;
  let component: InteractiveSupervisorComponent | undefined;
  let backdrop: OverlayHandle | undefined;
  let registeredDone: SupervisorDone | undefined;
  if (typeof custom !== "function") {
    ui.notify(
      "The async subagent supervisor is only available in Pi TUI sessions. Use the status and cancellation tools in this mode.",
      "info",
    );
    return { kind: "close" };
  }

  try {
    return await custom.call(
      ui,
      (
        tui: SupervisorTui,
        theme: Theme | undefined,
        _kb: unknown,
        done: SupervisorDone,
      ) => {
        registeredDone = done;
        activeDoneHandles.set(done, owner);
        backdrop = showSupervisorBackdrop(tui, theme);
        component = new InteractiveSupervisorComponent({
          ...options,
          done,
          requestRender: () => tui.requestRender?.(),
          notify: (message, level) => ui.notify(message, level),
          availableHeight: () => supervisorOverlayHeight(tui.terminal?.rows),
        });
        return component;
      },
      {
        overlay: true,
        overlayOptions: {
          width: "90%",
          minWidth: 60,
          maxHeight: "85%",
        },
      },
    );
  } finally {
    if (registeredDone) activeDoneHandles.delete(registeredDone);
    component?.dispose();
    backdrop?.hide();
  }
}

/** Close overlays owned by one exact lifecycle. Missing ownership fails closed. */
export function closeActiveInteractiveSupervisor(
  owner?: SessionOwnerToken,
): void {
  if (!owner) return;
  for (const [done, overlayOwner] of [...activeDoneHandles]) {
    if (
      overlayOwner?.id !== owner.id ||
      overlayOwner.generation !== owner.generation
    ) {
      continue;
    }
    activeDoneHandles.delete(done);
    done({ kind: "close" });
  }
}

export function formatSupervisorSummary(
  state: InteractiveSubagentState,
  now: number,
): string {
  const icon = statusIcon(state.status);
  const elapsed = formatElapsed(now - state.startedAt);
  const activity = compactText(
    state.lastToolSummary ?? state.lastToolName ?? "no activity yet",
  );
  return `${icon} ${state.status} ${compactText(state.name)} (${state.id.slice(0, 8)}) · ${state.mux} · ${elapsed} · ${activity}`;
}

/** Order by start time, tolerating a non-finite startedAt so the sort stays total. */
export function compareByStartedAt(
  left: { startedAt: number; id: string },
  right: { startedAt: number; id: string },
): number {
  const delta = finiteOrZero(left.startedAt) - finiteOrZero(right.startedAt);
  return delta === 0 ? left.id.localeCompare(right.id) : delta;
}

function finiteOrZero(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

function supervisorItemKey(item: AsyncSupervisorItem): string {
  switch (item.kind) {
    case "in-process":
    case "workflow":
      return `${item.kind}:${item.job.id}`;
    case undefined:
    case "interactive":
      return `interactive:${item.state.id}`;
    default:
      return assertNever(item);
  }
}

function interactiveState(
  item: AsyncSupervisorItem,
): InteractiveSubagentState | undefined {
  switch (item.kind) {
    case "in-process":
    case "workflow":
      return undefined;
    case undefined:
    case "interactive":
      return item.state;
    default:
      return assertNever(item);
  }
}

// A fenced launch is visible for reconciliation, not for pane operations.
function supervisorItemIsActive(item: AsyncSupervisorItem): boolean {
  switch (item.kind) {
    case "in-process":
    case "workflow":
      return item.actionable && item.job.status === "running";
    case undefined:
    case "interactive":
      return (
        item.pendingLaunch === true ||
        (item.actionable &&
          (item.state.status === "running" ||
            item.state.status === "idle" ||
            item.state.status === "unknown"))
      );
    default:
      return assertNever(item);
  }
}

function formatAsyncSupervisorSummary(
  item: AsyncSupervisorItem,
  now: number,
): string {
  switch (item.kind) {
    case "in-process": {
      const job = item.job;
      const elapsed = formatElapsed(Math.max(0, now - job.startedAt));
      const activity = job.liveStatus.activeTool
        ? `tool: ${job.liveStatus.activeTool.name}`
        : `turn ${job.liveStatus.turn}`;
      return `[in-process] ${statusIcon(job.status)} ${job.status} ${job.id} · ${elapsed} · ${activity}`;
    }
    case "workflow": {
      const job = item.job;
      const elapsed = formatElapsed(Math.max(0, now - job.startedAt));
      const phase = job.snapshot.currentPhase
        ? ` · phase: ${job.snapshot.currentPhase}`
        : "";
      // A blocking sync workflow is holding the parent turn open — worth telling
      // apart from a background one before the user reaches for the cancel key.
      const label = job.executionMode === "sync" ? "workflow:sync" : "workflow";
      return `[${label}] ${statusIcon(job.status)} ${job.status} ${job.name} (${job.id}) · ${elapsed} · ${job.snapshot.agentsSpawned} agents · ${job.snapshot.runningCount ?? 0} running${phase}`;
    }
    case undefined:
    case "interactive": {
      const source = item.origin?.source ?? "registry";
      if (item.pendingLaunch)
        return `[${source}] pending launch · ${compactText(item.state.name)} · pane unverified`;
      return `[${source}] ${formatSupervisorSummary(item.state, now)}`;
    }
    default:
      return assertNever(item);
  }
}

function formatAsyncDetails(
  item: AsyncSupervisorItem,
  width: number,
  artifact: SupervisorArtifactDetails | undefined,
): string[] {
  switch (item.kind) {
    case "in-process":
      return formatInProcessDetails(item.job, width);
    case "workflow":
      return formatWorkflowDetails(item.job, width);
    case undefined:
    case "interactive":
      return formatInteractiveDetails(item, width, artifact);
    default:
      return assertNever(item);
  }
}

function formatInProcessDetails(job: JobState, width: number): string[] {
  const activeTool = job.liveStatus.activeTool?.name ?? "none";
  const fields = [
    `Job: ${job.id}`,
    `Model: ${job.modelLabel ?? "default"}`,
    `cwd: ${job.cwd ?? "unknown"}`,
    `Turn: ${job.liveStatus.turn}`,
    `Active tool: ${activeTool}`,
    `Usage: ${job.liveStatus.usage.input} input · ${job.liveStatus.usage.output} output`,
    `Output preview: ${compactText(job.liveStatus.output) || "none yet"}`,
  ];
  return fields.map((field) => trunc(`│     ${field}`, width));
}

function formatWorkflowDetails(job: WorkflowJobState, width: number): string[] {
  const snapshot = job.snapshot;
  const allRecords = snapshot.agentRecords ?? [];
  const records = allRecords.slice(-DETAIL_WORKFLOW_AGENT_COUNT);
  const omitted =
    (snapshot.agentRecordsOmitted ?? 0) +
    Math.max(0, allRecords.length - records.length);
  const usage = presentWorkflowUsage(snapshot.usage);
  const usageFields = usage
    ? formatWorkflowUsageFields(usage, {
        ascii: true,
        outputBudget: snapshot.budgetTotal,
      }).map((field) => `Usage: ${field}`)
    : [];
  const liveUsage = presentWorkflowUsage(snapshot.liveUsage);
  const fields = [
    `Workflow: ${job.name} (${job.id})`,
    `Phase: ${snapshot.currentPhase ?? "none"}`,
    `Agents: ${snapshot.agentsSpawned} total · ${snapshot.runningCount ?? 0} running`,
    `Errors: ${snapshot.errorCount}`,
    ...usageFields,
    ...(usage ? [formatWorkflowUsageLegend(true)] : []),
    `Last activity: ${snapshot.lastMessage ?? "none yet"}`,
    ...(liveUsage
      ? [`Live usage: ${formatWorkflowUsage(liveUsage, { ascii: true })}`]
      : []),
  ];
  if (omitted > 0) fields.push(`… ${omitted} older agent records omitted`);
  for (const record of records) {
    const label = record.label ?? "agent";
    const model = record.model ? ` @${record.model}` : "";
    const phase = record.phase ? ` (${record.phase})` : "";
    const recordUsage = presentWorkflowUsage(record.usage);
    fields.push(
      `Agent: ${statusIcon(record.status)} ${record.status} ${label} #${record.agentId}${model}${phase}${
        recordUsage
          ? ` — ${formatWorkflowUsage(recordUsage, { ascii: true })}`
          : ""
      }`,
    );
  }
  return fields.map((field) => trunc(`│     ${field}`, width));
}

function formatInteractiveDetails(
  item: InteractiveSupervisorItem,
  width: number,
  artifact: SupervisorArtifactDetails | undefined,
): string[] {
  const state = item.state;
  // Every interpolated value is compacted: a multi-line task prompt (the common
  // case) would otherwise emit a literal newline inside one row and break the
  // box drawing, since trunc bounds by length only.
  const fields = [
    `Origin: ${formatInteractiveOrigin(item)}`,
    `Task: ${compactText(state.task)}`,
    `Model: ${compactText(state.model ?? "default")}`,
    `Pane: ${compactText(`${state.mux}:${state.paneId}${state.muxSession ? ` session=${state.muxSession}` : ""}`)}`,
    `State cwd: ${compactText(state.cwd)}`,
    `Working cwd: ${compactText(state.workingCwd ?? "unknown")}`,
    `Artifact: ${compactText(state.artifactDir)}`,
    `Pi session: ${compactText(state.sessionFile)}`,
    `Lifecycle: ${artifact?.lifecycle ?? "loading…"}`,
    `Recent events: ${artifact?.events ?? "loading…"}`,
    `Output preview: ${artifact?.output ?? "loading…"}`,
  ];
  if (item.pendingLaunch) {
    fields.push("Pane operations unavailable until launch is verified.");
  } else {
    if (!(state.mux === "tmux" && process.env.TMUX)) {
      fields.push(`Attach: ${compactText(state.attachCommand)}`);
    }
    fields.push(`Focus: ${compactText(state.selectPaneCommand)}`);
    fields.push(`Return: ${focusReturnHint(state)}`);
  }
  return fields.map((field) => trunc(`│     ${field}`, width));
}

function formatInteractiveOrigin(item: InteractiveSupervisorItem): string {
  const origin = item.origin;
  const source =
    origin?.source === "lineage" ? "persisted lineage" : "live registry";
  const owner =
    origin?.ownerSessionId ?? item.state.parentSessionId ?? "unknown";
  const details = [source, `owner=${compactText(owner)}`];
  if (origin?.rootId) details.push(`root=${compactText(origin.rootId)}`);
  if (origin?.parentAgentId)
    details.push(`parent=${compactText(origin.parentAgentId)}`);
  return details.join(" · ");
}

function focusReturnHint(state: InteractiveSubagentState): string {
  switch (state.mux) {
    case "tmux":
      return state.windowName
        ? "tmux prefix + l (last window)"
        : "tmux prefix + ; (last pane)";
    case "herdr":
      return "Herdr native pane focus; use the terminal attach command above";
    case "herdr-core":
      return "Ctrl+\\ to detach from the Herdr Core terminal";
    case "rex":
      return "Rex block focus; use the terminal focus command above";
    case "cmux":
      return "cmux surface focus; use the terminal focus command above";
    case "kitty":
      return "kitty window focus; use the terminal focus command above";
    case "wezterm":
      return "WezTerm pane focus; use the terminal focus command above";
    case "zellij":
      return state.windowName
        ? "Ctrl+t, then Tab (last tab)"
        : "Ctrl+p, then p (previous pane)";
    default:
      return assertNever(state.mux);
  }
}

async function readArtifactDetails(
  state: InteractiveSubagentState,
): Promise<SupervisorArtifactDetails> {
  const lifecycle = state.lifecycle
    ? compactText(
        [
          state.lifecycle.currentTurnId &&
            `turn=${state.lifecycle.currentTurnId}`,
          state.lifecycle.completionOutcome &&
            `completion=${state.lifecycle.completionOutcome}`,
          state.lifecycle.processStatus &&
            `process=${state.lifecycle.processStatus}`,
          state.lifecycle.parentCancelled && "parent-cancelled",
        ]
          .filter(Boolean)
          .join(" · "),
      ) || "active"
    : "not folded yet";
  // Sentinel artifactDir means no real on-disk artifact root — do not
  // join/read relative to the parent's cwd (e.g. ./unknown/events.ndjson).
  if (state.artifactDir === "unknown") {
    return { lifecycle, events: "none yet", output: "none yet" };
  }
  const [eventsTail, outputTail] = await Promise.all([
    readBoundedFileTail(
      join(state.artifactDir, "events.ndjson"),
      DETAIL_EVENTS_MAX_BYTES,
    ),
    readBoundedFileTail(
      join(state.artifactDir, "output.md"),
      DETAIL_OUTPUT_MAX_BYTES,
    ),
  ]);
  const events = summarizeRecentEvents(eventsTail);
  const output = compactText(outputTail);
  return {
    lifecycle,
    events: events || "none yet",
    output: output || "none yet",
  };
}

async function readBoundedFileTail(
  filePath: string,
  maxBytes: number,
): Promise<string> {
  let handle: fsTypes.FileHandle | undefined;
  try {
    // lstat, not stat: a symlink here is not a file we agreed to read.
    if (!(await fs.lstat(filePath)).isFile()) return "";
    handle = await fs.open(filePath, "r");
    // Size from the open handle, so the read offset cannot refer to a
    // different file than the one that was measured.
    const size = (await handle.stat()).size;
    const bytes = Math.min(size, maxBytes);
    if (bytes <= 0) return "";
    const buffer = Buffer.alloc(bytes);
    // Honour the short-read count: a file truncated between stat and read
    // would otherwise leave zero padding in the buffer and silently corrupt
    // the NDJSON parse.
    const { bytesRead } = await handle.read(buffer, 0, bytes, size - bytes);
    const filled = buffer.subarray(0, Math.max(0, bytesRead));
    // Drop leading UTF-8 continuation bytes so a mid-sequence cut does
    // not decode as U+FFFD.
    let start = 0;
    while (start < filled.length && (filled[start]! & 0xc0) === 0x80) {
      start++;
    }
    return filled.subarray(start).toString("utf8");
  } catch {
    return "";
  } finally {
    await handle?.close().catch(() => {});
  }
}

function summarizeRecentEvents(content: string): string {
  const summaries: string[] = [];
  for (const line of content.trim().split("\n")) {
    try {
      const event = parseJsonRecord(line);
      if (typeof event?.type !== "string") continue;
      const detail =
        typeof event.outcome === "string"
          ? event.outcome
          : typeof event.name === "string"
            ? event.name
            : undefined;
      summaries.push(detail ? `${event.type}(${detail})` : event.type);
    } catch {
      /* A bounded tail may begin in the middle of an event record. */
    }
  }
  return summaries.slice(-DETAIL_EVENT_COUNT).join(" → ");
}

function compactText(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, DETAIL_PREVIEW_MAX_CHARS);
}

function statusIcon(status: string): string {
  switch (status) {
    case "running":
      return "→";
    case "idle":
      return "●";
    case "cancelled":
      return "⊘";
    case "done":
    case "exited":
      return "✓";
    case "error":
      return "✗";
    case "unknown":
    default:
      return "?";
  }
}

function formatElapsed(milliseconds: number): string {
  // A manifest with an unparseable startedAt reaches here as NaN, which used to
  // render as the literal "NaNs".
  if (!Number.isFinite(milliseconds)) return "?";
  const seconds = Math.floor(Math.max(0, milliseconds) / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h`;
}

function clampIndex(index: number, length: number): number {
  return Math.min(Math.max(0, index), Math.max(0, length - 1));
}

function moveGridIndex(
  index: number,
  length: number,
  columns: number,
  delta: -1 | 1,
): number {
  const count = Math.max(0, Math.floor(length));
  const columnCount = Math.max(1, Math.min(Math.floor(columns), count));
  if (count <= 1 || columnCount <= 1) {
    return clampIndex(index + delta, count);
  }
  const rowCount = Math.ceil(count / columnCount);
  const remainder = count % columnCount;
  const currentIndex = clampIndex(index, count);
  const column = currentIndex % columnCount;
  const row = Math.floor(currentIndex / columnCount);
  const fullColumns = remainder === 0 ? column : Math.min(column, remainder);
  const shortColumns = remainder === 0 ? 0 : Math.max(0, column - remainder);
  const currentRank =
    fullColumns * rowCount + shortColumns * (rowCount - 1) + row;
  const targetRank = clampIndex(currentRank + delta, count);
  if (remainder === 0) {
    const targetColumn = Math.floor(targetRank / rowCount);
    const targetRow = targetRank % rowCount;
    return targetRow * columnCount + targetColumn;
  }
  const fullRank = remainder * rowCount;
  if (targetRank < fullRank) {
    const targetColumn = Math.floor(targetRank / rowCount);
    const targetRow = targetRank % rowCount;
    return targetRow * columnCount + targetColumn;
  }
  const shortRowCount = rowCount - 1;
  const remainingRank = targetRank - fullRank;
  const targetColumn = remainder + Math.floor(remainingRank / shortRowCount);
  const targetRow = remainingRank % shortRowCount;
  return targetRow * columnCount + targetColumn;
}

function supervisorGridColumnWidths(width: number, columns: number): number[] {
  return responsiveFlowColumnWidths(width, columns, SUPERVISOR_GRID_OPTIONS);
}

function normalizeAvailableHeight(
  availableHeight: number | undefined,
): number | undefined {
  if (availableHeight === undefined || !Number.isFinite(availableHeight)) {
    return undefined;
  }
  return Math.max(1, Math.floor(availableHeight));
}

function supervisorOverlayHeight(rows: number | undefined): number | undefined {
  if (rows === undefined || !Number.isFinite(rows)) return undefined;
  return Math.max(1, Math.floor(rows * 0.85));
}

function trunc(text: string, width: number): string {
  return truncateToWidth(text, width, "…");
}
