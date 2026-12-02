import { execFile } from "node:child_process";
import type { DisposableKittyTarget } from "./kitty-integration-guard";

export interface KittyResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export function kittyFreeEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (key.startsWith("KITTY_")) delete env[key];
  return env;
}

export function kittyRc(
  target: DisposableKittyTarget,
  args: readonly string[],
  options: { input?: string; maxBuffer?: number } = {},
): Promise<KittyResult> {
  return new Promise((resolve) => {
    const child = execFile(
      "kitty",
      ["@", `--to=${target.server}`, "--use-password=never", ...args],
      {
        encoding: "utf8",
        timeout: 10_000,
        killSignal: "SIGKILL",
        maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
        shell: false,
        env: kittyFreeEnv(),
      },
      (error, stdout, stderr) => {
        const status = (error as { code?: unknown } | null)?.code;
        resolve({
          code: error ? (typeof status === "number" ? status : -1) : 0,
          stdout,
          stderr,
        });
      },
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(options.input ?? "");
  });
}

export async function kittyRcOk(
  target: DisposableKittyTarget,
  args: readonly string[],
  options: { input?: string; maxBuffer?: number } = {},
): Promise<string> {
  const result = await kittyRc(target, args, options);
  if (result.code !== 0)
    throw new Error(
      `kitty @ ${args[0]} exited ${result.code}: ${result.stderr.trim()}`,
    );
  return result.stdout;
}

export interface ListedWindow {
  readonly osWindowId: number;
  readonly osWindowFocused: unknown;
  readonly tabId: number;
  readonly tabActive: unknown;
  readonly id: number;
  readonly pid: unknown;
  readonly isFocused: unknown;
  readonly isActive: unknown;
  readonly title: unknown;
  readonly userVars: unknown;
}

type Json = Record<string, unknown>;

export function flattenListing(listing: unknown): ListedWindow[] {
  const windows: ListedWindow[] = [];
  for (const osWindow of listing as Json[])
    for (const tab of osWindow.tabs as Json[])
      for (const window of tab.windows as Json[])
        windows.push({
          osWindowId: osWindow.id as number,
          osWindowFocused: osWindow.is_focused,
          tabId: tab.id as number,
          tabActive: tab.is_active ?? tab.is_focused,
          id: window.id as number,
          pid: window.pid,
          isFocused: window.is_focused,
          isActive: window.is_active,
          title: window.title,
          userVars: window.user_vars,
        });
  return windows;
}

export async function listRaw(
  target: DisposableKittyTarget,
  match?: string,
): Promise<unknown> {
  const args = match === undefined ? ["ls"] : ["ls", `--match=${match}`];
  return JSON.parse(await kittyRcOk(target, args)) as unknown;
}

export async function listWindows(
  target: DisposableKittyTarget,
): Promise<ListedWindow[]> {
  return flattenListing(await listRaw(target));
}

export function effectiveFocus(window: ListedWindow): boolean | undefined {
  const flags = [window.osWindowFocused, window.tabActive, window.isFocused];
  if (flags.some((flag) => typeof flag !== "boolean")) return undefined;
  return flags.every((flag) => flag === true);
}

export function focusSnapshot(
  windows: readonly ListedWindow[],
  known?: ReadonlySet<number>,
): unknown {
  const kept = windows.filter((window) => !known || known.has(window.tabId));
  const tabs = new Map<number, ListedWindow[]>();
  for (const window of kept)
    tabs.set(window.tabId, [...(tabs.get(window.tabId) ?? []), window]);
  return {
    activeTabs: [...tabs.entries()]
      .filter(([, members]) => members[0]?.tabActive === true)
      .map(([id]) => id)
      .sort(),
    activeWindows: kept
      .filter((window) => (window.isActive ?? window.isFocused) === true)
      .map((window) => window.id)
      .sort(),
    focused: windows
      .filter((window) => effectiveFocus(window) === true)
      .map((window) => window.id)
      .sort(),
  };
}

export async function waitFor<T>(
  probe: () => Promise<T | undefined> | T | undefined,
  message: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(
    `${message}${lastError ? ` (last error: ${String(lastError)})` : ""}`,
  );
}
