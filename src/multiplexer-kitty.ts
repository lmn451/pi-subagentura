import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { debugLog } from "./helpers";
import { parseJsonValue } from "./json-input";
import {
  boundCaptureOutput,
  commandExists,
  isKittyListenAddress,
  isKittyNonce,
  isKittyWindowId,
  MAX_CAPTURE_READ_BYTES,
  MUX_CAPABILITIES,
  safeSegment,
  sanitizeViewerTitle,
  shellEscape,
  UnconfirmedLaunchSubmissionError,
  UnconfirmedPaneAllocationError,
  validateMuxLaunchContext,
  type CapturePaneOptions,
  type CapturePaneResult,
  type Multiplexer,
  type MuxLaunchContext,
  type PaneActivity,
  type PaneLiveness,
  type PaneRef,
} from "./multiplexer-contracts";

export const KITTY_TIMEOUT_MS = 5_000;
export const KITTY_LS_MAX_BYTES = 4 * 1024 * 1024;
const KITTY_REPLY_MAX_BYTES = 64 * 1024;
const KITTY_USER_VAR = "pi_subagentura";
const LAUNCHED_WINDOW_ID = /^[1-9]\d*\n?$/;
const VIEWER_FILE = "snapshot";
const LAUNCH_MARKER = "started";
const POLL_MS = 25;
const VIEWER_SCRIPT = `{ rm -rf -- "$1"; cat; } < "$1/${VIEWER_FILE}"; printf "\\nPress Enter to close"; read _`;

export function sanitizeKittyPasteText(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

type KittyFailure = "timeout" | "overflow" | "failed";

class KittyCommandError extends Error {
  constructor(
    readonly operation: string,
    readonly reason: KittyFailure,
    detail: string,
  ) {
    super(`[kitty] ${operation} failed${detail ? `: ${detail}` : ""}`);
    this.name = "KittyCommandError";
  }
}

function commandError(
  operation: string,
  error: unknown,
  stderr: unknown,
): KittyCommandError {
  const failure = error as {
    code?: unknown;
    status?: unknown;
    killed?: unknown;
  } | null;
  const code = failure?.code;
  if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" || code === "ENOBUFS")
    return new KittyCommandError(operation, "overflow", "output too large");
  if (code === "ETIMEDOUT" || failure?.killed === true)
    return new KittyCommandError(operation, "timeout", "timed out");
  const status =
    typeof failure?.status === "number"
      ? failure.status
      : typeof code === "number"
        ? code
        : undefined;
  const message = String(stderr ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, 200);
  const details = [
    status === undefined ? undefined : `exit code ${status}`,
    typeof code === "string" ? code : undefined,
    message ? `stderr: ${message}` : undefined,
  ].filter((value) => value !== undefined);
  return new KittyCommandError(operation, "failed", details.join(", "));
}

function kittyArgs(server: string, args: readonly string[]): string[] {
  if (!isKittyListenAddress(server))
    throw new Error("Invalid kitty remote-control address");
  return ["@", `--to=${server}`, "--use-password=never", ...args];
}

function shellWord(value: string): string {
  return /^[A-Za-z0-9@%+=:,./_-]+$/.test(value) ? value : shellEscape(value);
}

function kittyEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.KITTY_RC_PASSWORD;
  return env;
}

interface RunOptions {
  readonly timeout: number;
  readonly maxBuffer: number;
  readonly input?: string;
}

function runKitty(
  server: string,
  args: readonly string[],
  { timeout, maxBuffer, input }: RunOptions,
): Promise<string> {
  const argv = kittyArgs(server, args);
  const operation = args[0] ?? "command";
  return new Promise((resolve, reject) => {
    const child = execFile(
      "kitty",
      argv,
      {
        encoding: "utf8",
        timeout,
        maxBuffer,
        killSignal: "SIGKILL",
        shell: false,
        env: kittyEnv(),
      },
      (error, stdout, stderr) =>
        error
          ? reject(commandError(operation, error, stderr))
          : resolve(stdout),
    );
    child.stdin?.on("error", (error) => logFailure(operation, error));
    child.stdin?.end(input ?? "");
  });
}

function runKittySync(
  server: string,
  args: readonly string[],
  { timeout, maxBuffer, input }: RunOptions,
): string {
  const argv = kittyArgs(server, args);
  try {
    return execFileSync("kitty", argv, {
      encoding: "utf8",
      timeout,
      maxBuffer,
      killSignal: "SIGKILL",
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      env: kittyEnv(),
      input: input ?? "",
    });
  } catch (error) {
    const stderr = (error as { stderr?: unknown } | null)?.stderr;
    throw commandError(args[0] ?? "command", error, stderr);
  }
}

interface KittyWindow {
  readonly id: number;
  readonly tabId: number;
  readonly osWindowId: number;
  readonly osWindowFocused?: boolean;
  readonly tabActive?: boolean;
  readonly isFocused?: boolean;
  readonly nonce?: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function positiveId(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function malformedListing(): Error {
  return new Error("kitty returned a malformed window listing");
}

function flag(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function tabActiveFlag(tab: Record<string, unknown>): boolean | undefined {
  return "is_active" in tab ? flag(tab.is_active) : flag(tab.is_focused);
}

interface KittyContainerFlags {
  readonly osWindowId: number;
  readonly osWindowFocused: boolean | undefined;
  readonly tabId: number;
  readonly tabActive: boolean | undefined;
}

function parseWindow(
  raw: unknown,
  container: KittyContainerFlags,
): KittyWindow {
  if (!record(raw) || !positiveId(raw.id)) throw malformedListing();
  const vars = record(raw.user_vars) ? raw.user_vars : {};
  const nonce = vars[KITTY_USER_VAR];
  const { osWindowId, osWindowFocused, tabId, tabActive } = container;
  return {
    id: raw.id,
    osWindowId,
    tabId,
    ...(osWindowFocused === undefined ? {} : { osWindowFocused }),
    ...(tabActive === undefined ? {} : { tabActive }),
    ...(typeof raw.is_focused === "boolean"
      ? { isFocused: raw.is_focused }
      : {}),
    ...(typeof nonce === "string" ? { nonce } : {}),
  };
}

function parseKittyWindows(output: string): KittyWindow[] {
  let value: unknown;
  try {
    value = parseJsonValue(output);
  } catch {
    throw malformedListing();
  }
  if (!Array.isArray(value)) throw malformedListing();
  const windows: KittyWindow[] = [];
  for (const osWindow of value) {
    if (
      !record(osWindow) ||
      !positiveId(osWindow.id) ||
      !Array.isArray(osWindow.tabs)
    )
      throw malformedListing();
    for (const tab of osWindow.tabs) {
      if (!record(tab) || !positiveId(tab.id) || !Array.isArray(tab.windows))
        throw malformedListing();
      const container = {
        osWindowId: osWindow.id,
        osWindowFocused: flag(osWindow.is_focused),
        tabId: tab.id,
        tabActive: tabActiveFlag(tab),
      };
      for (const window of tab.windows)
        windows.push(parseWindow(window, container));
    }
  }
  return windows;
}

function windowActivity(window: KittyWindow): PaneActivity {
  const flags = [window.osWindowFocused, window.tabActive, window.isFocused];
  if (flags.some((value) => value === undefined)) return "unknown";
  return flags.every((value) => value === true) ? "active" : "inactive";
}

interface KittyTarget {
  readonly id: string;
  readonly nonce?: string;
  readonly server: string;
}

function kittyTarget(
  paneId: string,
  session: string | undefined,
  server: string | undefined,
): KittyTarget | undefined {
  if (
    !isKittyWindowId(paneId) ||
    !isKittyListenAddress(server) ||
    (session !== undefined && !isKittyNonce(session))
  )
    return undefined;
  return { id: paneId, server, ...(session ? { nonce: session } : {}) };
}

function requireChild(
  paneId: string,
  session: string | undefined,
  server: string | undefined,
): KittyTarget {
  const target = kittyTarget(paneId, session, server);
  if (!target?.nonce) throw new Error("Invalid kitty window identity");
  return target;
}

function windowMatch({ id, nonce }: KittyTarget): string {
  return nonce === undefined
    ? `id:${id}`
    : `id:${id} and var:${KITTY_USER_VAR}=${nonce}`;
}

function findWindow(
  windows: readonly KittyWindow[],
  id: string,
): KittyWindow | "duplicate" | undefined {
  const matches = windows.filter((window) => String(window.id) === id);
  return matches.length > 1 ? "duplicate" : matches[0];
}

function listedLiveness(
  windows: readonly KittyWindow[],
  target: KittyTarget,
): PaneLiveness {
  const window = findWindow(windows, target.id);
  if (window === "duplicate") return "unknown";
  if (!window) return "dead";
  return target.nonce === undefined || window.nonce === target.nonce
    ? "alive"
    : "unknown";
}

function isMissingFile(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "ENOENT";
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}

function logFailure(operation: string, error: unknown): void {
  debugLog("warn", "kitty_command_failed", {
    operation,
    reason: error instanceof KittyCommandError ? error.reason : "error",
  });
}

function requireListed(output: string, target: KittyTarget): void {
  if (listedLiveness(parseKittyWindows(output), target) !== "alive")
    throw new Error("kitty child window is unavailable");
}

function launchArgs(opts: {
  parent: string;
  nonce: string;
  title: string;
  cwd: string;
  background: boolean;
}): string[] {
  const placement = opts.background
    ? ["--type=tab", "--keep-focus"]
    : ["--type=window", "--keep-focus"];
  return [
    "launch",
    ...placement,
    `--match=window_id:${opts.parent}`,
    `--next-to=id:${opts.parent}`,
    ...(opts.background ? [`--tab-title=${opts.title}`] : []),
    `--title=${opts.title}`,
    `--cwd=${opts.cwd}`,
    `--var=${KITTY_USER_VAR}=${opts.nonce}`,
    "--",
    "/bin/bash",
    "--noprofile",
    "--norc",
    "-i",
  ];
}

function verifyPlacement(
  windows: readonly KittyWindow[],
  parentId: string,
  childId: string,
  nonce: string,
  background: boolean,
): void {
  const parent = findWindow(windows, parentId);
  const child = findWindow(windows, childId);
  if (
    childId === parentId ||
    !parent ||
    parent === "duplicate" ||
    !child ||
    child === "duplicate"
  )
    throw new Error("kitty did not list exactly one new child window");
  if (child.nonce !== nonce)
    throw new Error("kitty child window does not carry its launch nonce");
  const placed = background
    ? child.osWindowId === parent.osWindowId && child.tabId !== parent.tabId
    : child.tabId === parent.tabId;
  if (!placed)
    throw new Error("kitty placed the child window outside the parent's tab");
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function kittyLaunchContext(
  env: NodeJS.ProcessEnv = process.env,
): MuxLaunchContext {
  const { KITTY_WINDOW_ID: paneId, KITTY_LISTEN_ON: server } = env;
  if (!isKittyWindowId(paneId) || !isKittyListenAddress(server))
    throw new Error(
      "kitty requires KITTY_WINDOW_ID and a unix: KITTY_LISTEN_ON; enable allow_remote_control and listen_on",
    );
  return { kind: "attached", mux: "kitty", paneId, server };
}

export class KittyMultiplexer implements Multiplexer {
  readonly name = "kitty" as const;
  readonly capabilities = MUX_CAPABILITIES[this.name];
  readonly confirmsPaneStop = true;

  constructor(private readonly timeoutMs = KITTY_TIMEOUT_MS) {}

  isAvailable(): boolean {
    const { KITTY_WINDOW_ID: id, KITTY_LISTEN_ON: server } = process.env;
    if (!isKittyWindowId(id) || !isKittyListenAddress(server)) return false;
    return (
      commandExists("kitty") &&
      this.getPaneLiveness(id, undefined, server) === "alive"
    );
  }

  async createPane(
    opts: Parameters<Multiplexer["createPane"]>[0],
  ): Promise<PaneRef> {
    const { context, cwd, background } = opts;
    validateMuxLaunchContext(this.name, context);
    if (context?.kind !== "attached" || context.mux !== this.name)
      throw new Error(
        "Start Pi inside a kitty window with remote control to use this backend",
      );
    if (!isAbsolute(cwd) || /[\0\n]/.test(cwd))
      throw new Error("kitty requires an absolute working directory");
    const { paneId: parent, server } = context;
    const nonce = randomBytes(8).toString("hex");
    const title = safeSegment(opts.windowName ?? opts.name);
    try {
      const output = await this.run(
        server,
        launchArgs({ parent, nonce, title, cwd, background }),
        KITTY_REPLY_MAX_BYTES,
      );
      if (!LAUNCHED_WINDOW_ID.test(output) || !isKittyWindowId(output.trim()))
        throw new Error("kitty did not return a new window id");
      const child = output.trim();
      const listing = await this.run(server, ["ls"], KITTY_LS_MAX_BYTES);
      verifyPlacement(
        parseKittyWindows(listing),
        parent,
        child,
        nonce,
        background,
      );
      return {
        paneId: child,
        session: nonce,
        server,
        ...(background ? { windowName: title } : {}),
      };
    } catch (error) {
      await this.closeByNonce(server, nonce);
      throw new UnconfirmedPaneAllocationError(
        error instanceof Error ? error.message : String(error),
        { cause: error },
      );
    }
  }

  getPaneLiveness(
    paneId: string,
    session?: string,
    server?: string,
  ): PaneLiveness {
    const target = kittyTarget(paneId, session, server);
    return target ? this.livenessWithin(target, this.timeoutMs) : "unknown";
  }

  async getPaneLivenessAsync(
    paneId: string,
    session?: string,
    server?: string,
  ): Promise<PaneLiveness> {
    const target = kittyTarget(paneId, session, server);
    if (!target) return "unknown";
    try {
      const output = await this.run(target.server, ["ls"], KITTY_LS_MAX_BYTES);
      return listedLiveness(parseKittyWindows(output), target);
    } catch (error) {
      logFailure("ls", error);
      return "unknown";
    }
  }

  async getPaneActivityAsync(
    paneId: string,
    session?: string,
    server?: string,
  ): Promise<PaneActivity> {
    const target = kittyTarget(paneId, session, server);
    if (!target) return "unknown";
    try {
      const output = await this.run(target.server, ["ls"], KITTY_LS_MAX_BYTES);
      const window = findWindow(parseKittyWindows(output), target.id);
      if (!window || window === "duplicate") return "unknown";
      if (target.nonce !== undefined && window.nonce !== target.nonce)
        return "unknown";
      return windowActivity(window);
    } catch (error) {
      logFailure("ls", error);
      return "unknown";
    }
  }

  sendKeys(
    paneId: string,
    text: string,
    session?: string,
    server?: string,
  ): void {
    const target = requireChild(paneId, session, server);
    this.confirmListedSync(target);
    const input = sanitizeKittyPasteText(text);
    if (input.length === 0) return;
    runKittySync(
      target.server,
      [
        "send-text",
        `--match=${windowMatch(target)}`,
        "--stdin",
        "--bracketed-paste=auto",
      ],
      { timeout: this.timeoutMs, maxBuffer: KITTY_REPLY_MAX_BYTES, input },
    );
  }

  sendEnter(paneId: string, session?: string, server?: string): void {
    const target = requireChild(paneId, session, server);
    try {
      runKittySync(
        target.server,
        ["send-key", `--match=${windowMatch(target)}`, "enter"],
        { timeout: this.timeoutMs, maxBuffer: KITTY_REPLY_MAX_BYTES },
      );
      // kitty exits successfully even if the target vanished before Enter.
      this.confirmListedSync(target);
    } catch (cause) {
      throw new Error(
        "kitty follow-up delivery unconfirmed after Enter; check the child before retrying",
        { cause },
      );
    }
  }

  async sendLaunchCommand(
    paneId: string,
    text: string,
    server: string | undefined,
    assertCurrent: () => void,
    session?: string,
  ): Promise<void> {
    const target = requireChild(paneId, session, server);
    const command = sanitizeKittyPasteText(text);
    if (command.includes("\n"))
      throw new Error("kitty launch commands must be a single line");
    const match = `--match=${windowMatch(target)}`;
    requireListed(
      await this.run(target.server, ["ls", match], KITTY_LS_MAX_BYTES),
      target,
    );
    const evidence = await mkdtemp(join(tmpdir(), "pi-kitty-launch-"));
    try {
      assertCurrent();
      const marker = shellEscape(join(evidence, LAUNCH_MARKER));
      await this.run(
        target.server,
        ["send-text", match, "--stdin"],
        KITTY_REPLY_MAX_BYTES,
        `: > ${marker} && ${command}`,
      );
      assertCurrent();
      let submitError: unknown;
      try {
        await this.run(
          target.server,
          ["send-key", match, "enter"],
          KITTY_REPLY_MAX_BYTES,
        );
      } catch (error) {
        logFailure("send-key", error);
        submitError = error;
      }
      let started: boolean;
      try {
        started = await this.launchStarted(evidence);
      } catch (error) {
        throw new UnconfirmedLaunchSubmissionError(
          "kitty could not confirm whether the child started",
          { cause: error },
        );
      }
      if (!started)
        throw new Error(
          submitError instanceof Error
            ? `kitty child did not start: ${submitError.message}`
            : "kitty child did not start",
          { cause: submitError },
        );
    } finally {
      await rm(evidence, { recursive: true, force: true }).catch(
        (error: unknown) => logFailure("launch cleanup", error),
      );
    }
  }

  killPane(paneId: string, session?: string, server?: string): void {
    const target = requireChild(paneId, session, server);
    const deadline = performance.now() + this.timeoutMs;
    const remaining = () =>
      Math.max(1, Math.floor(deadline - performance.now()));
    let closeError: unknown;
    try {
      runKittySync(
        target.server,
        ["close-window", `--match=${windowMatch(target)}`, "--ignore-no-match"],
        { timeout: remaining(), maxBuffer: KITTY_REPLY_MAX_BYTES },
      );
    } catch (error) {
      closeError = error;
    }
    for (;;) {
      const liveness = this.livenessWithin(target, remaining());
      if (liveness === "dead") return;
      if (liveness === "unknown" || performance.now() + 50 >= deadline) break;
      sleepSync(50);
    }
    throw closeError instanceof Error
      ? closeError
      : new Error("[kitty] close-window was not confirmed by a window listing");
  }

  async focusPane(ref: PaneRef): Promise<void> {
    const target = requireChild(ref.paneId, ref.session, ref.server);
    await this.run(
      target.server,
      ["focus-window", `--match=${windowMatch(target)}`],
      KITTY_REPLY_MAX_BYTES,
    );
  }

  async capturePane(
    ref: PaneRef,
    opts: CapturePaneOptions,
  ): Promise<CapturePaneResult> {
    const target = requireChild(ref.paneId, ref.session, ref.server);
    const match = `--match=${windowMatch(target)}`;
    let output: string;
    let truncated = false;
    try {
      output = await this.run(
        target.server,
        ["get-text", match, "--extent=all"],
        MAX_CAPTURE_READ_BYTES,
      );
    } catch (error) {
      if (!(error instanceof KittyCommandError) || error.reason !== "overflow")
        throw error;
      output = await this.run(
        target.server,
        ["get-text", match, "--extent=screen"],
        MAX_CAPTURE_READ_BYTES,
      );
      truncated = true;
    }
    const bounded = boundCaptureOutput(output.trimEnd(), opts);
    return {
      output: bounded.output,
      truncated: bounded.truncated || truncated,
    };
  }

  async showNativeViewer(title: string, content: string): Promise<boolean> {
    const { KITTY_WINDOW_ID: self, KITTY_LISTEN_ON: server } = process.env;
    if (!isKittyWindowId(self) || !isKittyListenAddress(server)) return false;
    let directory: string | undefined;
    let overlay: string | undefined;
    try {
      directory = await mkdtemp(join(tmpdir(), "pi-kitty-viewer-"));
      await writeFile(
        join(directory, VIEWER_FILE),
        sanitizeKittyPasteText(content),
        { mode: 0o600, flag: "wx" },
      );
      const output = await this.run(
        server,
        [
          "launch",
          "--type=overlay",
          `--match=window_id:${self}`,
          `--next-to=id:${self}`,
          `--title=${sanitizeViewerTitle(title)}`,
          "--",
          "/bin/sh",
          "-c",
          VIEWER_SCRIPT,
          "sh",
          directory,
        ],
        KITTY_REPLY_MAX_BYTES,
      );
      if (!LAUNCHED_WINDOW_ID.test(output)) return false;
      overlay = output.trim();
      if (await this.viewerConsumed(directory)) return true;
      await this.closeWindow(server, `id:${overlay}`);
      return false;
    } catch (error) {
      logFailure("launch", error);
      if (overlay !== undefined)
        await this.closeWindow(server, `id:${overlay}`);
      return false;
    } finally {
      if (directory !== undefined)
        await rm(directory, { recursive: true, force: true }).catch(
          (error: unknown) => logFailure("viewer cleanup", error),
        );
    }
  }

  buildAttachCommands({
    paneId,
    session,
    server,
  }: {
    paneId: string;
    session?: string;
    server?: string;
  }): { attachCommand: string; focusCommand: string } {
    const target = requireChild(paneId, session, server);
    const command = [
      "kitty",
      ...kittyArgs(target.server, [
        "focus-window",
        `--match=${windowMatch(target)}`,
      ]),
    ]
      .map(shellWord)
      .join(" ");
    return { attachCommand: command, focusCommand: command };
  }

  private run(
    server: string,
    args: readonly string[],
    maxBuffer: number,
    input?: string,
  ): Promise<string> {
    return runKitty(server, args, {
      timeout: this.timeoutMs,
      maxBuffer,
      ...(input === undefined ? {} : { input }),
    });
  }

  private confirmListedSync(target: KittyTarget): void {
    const output = runKittySync(
      target.server,
      ["ls", `--match=${windowMatch(target)}`],
      { timeout: this.timeoutMs, maxBuffer: KITTY_LS_MAX_BYTES },
    );
    requireListed(output, target);
  }

  private livenessWithin(target: KittyTarget, timeout: number): PaneLiveness {
    try {
      const output = runKittySync(target.server, ["ls"], {
        timeout,
        maxBuffer: KITTY_LS_MAX_BYTES,
      });
      return listedLiveness(parseKittyWindows(output), target);
    } catch (error) {
      logFailure("ls", error);
      return "unknown";
    }
  }

  private async launchStarted(evidence: string): Promise<boolean> {
    const deadline = performance.now() + this.timeoutMs;
    while (!(await exists(join(evidence, LAUNCH_MARKER)))) {
      if (performance.now() >= deadline) {
        const fenced = `${evidence}.fenced`;
        await rename(evidence, fenced);
        try {
          return await exists(join(fenced, LAUNCH_MARKER));
        } finally {
          await rm(fenced, { recursive: true, force: true }).catch(
            (error: unknown) => logFailure("launch cleanup", error),
          );
        }
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    return true;
  }

  private async viewerConsumed(directory: string): Promise<boolean> {
    const deadline = performance.now() + this.timeoutMs;
    while (await exists(directory)) {
      if (performance.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    return true;
  }

  private async closeByNonce(server: string, nonce: string): Promise<void> {
    await this.closeWindow(server, `var:${KITTY_USER_VAR}=${nonce}`);
  }

  private async closeWindow(server: string, match: string): Promise<void> {
    try {
      await this.run(
        server,
        ["close-window", `--match=${match}`, "--ignore-no-match"],
        KITTY_REPLY_MAX_BYTES,
      );
    } catch (error) {
      logFailure("close-window", error);
    }
  }
}
