import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export const KITTY_MIN_VERSION = "0.51.1";
export const KITTY_TEST_LISTEN_ON_ENV = "PI_SUBAGENTURA_TEST_KITTY_LISTEN_ON";
export const KITTY_TEST_WINDOW_ID_ENV = "PI_SUBAGENTURA_TEST_KITTY_WINDOW_ID";
export const KITTY_TEST_MARKER = "pi-subagentura-kitty-test.json";

declare const disposableKitty: unique symbol;

export interface DisposableKittyTarget {
  readonly server: string;
  readonly windowId: string;
  readonly socketPath: string;
  readonly directory: string;
  readonly [disposableKitty]: true;
}

export interface KittyIntegrationRequest {
  readonly server: string;
  readonly windowId: string;
}

export interface AmbientKittyAddress {
  readonly source: string;
  readonly address: string;
}

export class KittyIntegrationRefusal extends Error {
  constructor(message: string) {
    super(`[kitty integration refused] ${message}`);
    this.name = "KittyIntegrationRefusal";
  }
}

export function kittyIntegrationRequest(
  env: NodeJS.ProcessEnv,
): KittyIntegrationRequest | undefined {
  const server = env[KITTY_TEST_LISTEN_ON_ENV];
  const windowId = env[KITTY_TEST_WINDOW_ID_ENV];
  if (!server || !windowId) return undefined;
  return { server, windowId };
}

export function defaultTempRoots(): string[] {
  const roots = new Set<string>();
  for (const candidate of [tmpdir(), "/tmp", "/private/tmp"]) {
    if (existsSync(candidate)) roots.add(realpathSync(candidate));
  }
  return [...roots];
}

export function parsePsEnvironment(output: string, name: string): string[] {
  if (!/(?:^|\s)PATH=/.test(output))
    throw new KittyIntegrationRefusal(
      "ps did not report a process environment (no PATH entry)",
    );
  const pattern = new RegExp(
    `(?:^|\\s)${name}=([^\\n]*?)(?=\\s+[A-Za-z_][A-Za-z0-9_]*=|\\s*$)`,
    "gm",
  );
  return [...output.matchAll(pattern)].map((match) => {
    const value = match[1] ?? "";
    if (/\s/.test(value))
      throw new KittyIntegrationRefusal(
        `an inherited ${name} contains whitespace and cannot be compared safely`,
      );
    return value;
  });
}

function initialEnvironment(pid: number, name: string): string[] {
  if (process.platform === "linux") {
    const entries = readFileSync(`/proc/${pid}/environ`, "latin1").split("\0");
    if (!entries.some((entry) => entry.startsWith("PATH=")))
      throw new KittyIntegrationRefusal(
        `/proc/${pid}/environ has no PATH entry`,
      );
    return entries
      .filter((entry) => entry.startsWith(`${name}=`))
      .map((entry) => entry.slice(name.length + 1));
  }
  if (process.platform === "darwin") {
    const output = execFileSync(
      "ps",
      ["-wwE", "-p", String(pid), "-o", "command="],
      { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe"] },
    );
    return parsePsEnvironment(output, name);
  }
  throw new KittyIntegrationRefusal(
    `cannot read inherited environments on ${process.platform}`,
  );
}

export function ambientKittyAddresses(
  env: NodeJS.ProcessEnv = process.env,
  pids: readonly number[] = [process.pid, process.ppid],
): AmbientKittyAddress[] {
  const found: AmbientKittyAddress[] = [];
  if (env.KITTY_LISTEN_ON)
    found.push({
      source: "in the ambient environment",
      address: env.KITTY_LISTEN_ON,
    });
  for (const pid of pids) {
    let values: string[];
    try {
      values = initialEnvironment(pid, "KITTY_LISTEN_ON");
    } catch (error) {
      if (error instanceof KittyIntegrationRefusal) throw error;
      throw new KittyIntegrationRefusal(
        `cannot read the inherited environment of process ${pid}`,
      );
    }
    const source =
      pid === process.pid
        ? "inherited by this process"
        : `inherited by process ${pid}`;
    for (const address of values) if (address) found.push({ source, address });
  }
  return found;
}

function canonicalSocket(path: string): string | undefined {
  const directory = dirname(path);
  if (!existsSync(directory)) return undefined;
  return join(realpathSync(directory), basename(path));
}

function sameFile(left: string, right: string): boolean {
  const a = statSync(left, { throwIfNoEntry: false });
  const b = statSync(right, { throwIfNoEntry: false });
  return (
    a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino
  );
}

function isOwnedPrivate(path: string): boolean {
  const stats = lstatSync(path);
  const uid = process.getuid?.();
  return (uid === undefined || stats.uid === uid) && (stats.mode & 0o022) === 0;
}

export function assertDisposableKittyTarget(
  request: KittyIntegrationRequest,
  ambient: readonly AmbientKittyAddress[],
  tempRoots: readonly string[] = defaultTempRoots(),
): DisposableKittyTarget {
  const { server, windowId } = request;
  if (!/^[1-9]\d{0,9}$/.test(windowId))
    throw new KittyIntegrationRefusal(
      `${KITTY_TEST_WINDOW_ID_ENV} must be a kitty window id`,
    );
  if (!server.startsWith("unix:/") || /[\0\n]/.test(server))
    throw new KittyIntegrationRefusal(
      `${KITTY_TEST_LISTEN_ON_ENV} must be a unix:/absolute socket path`,
    );
  const socketPath = server.slice("unix:".length);
  if (resolve(socketPath) !== socketPath)
    throw new KittyIntegrationRefusal("the socket path must be normalized");

  const canonicalTest = canonicalSocket(socketPath);
  for (const { source, address } of ambient) {
    const ambientPath = address.startsWith("unix:/")
      ? address.slice("unix:".length)
      : undefined;
    const matches =
      address === server ||
      (ambientPath !== undefined &&
        ((canonicalTest !== undefined &&
          canonicalSocket(ambientPath) === canonicalTest) ||
          sameFile(ambientPath, socketPath)));
    if (matches)
      throw new KittyIntegrationRefusal(
        `the test socket matches the KITTY_LISTEN_ON ${source}; use a disposable kitty`,
      );
  }

  let directory: string;
  try {
    directory = realpathSync(dirname(socketPath));
  } catch {
    throw new KittyIntegrationRefusal("the socket directory does not exist");
  }
  if (!tempRoots.some((root) => dirname(directory) === root))
    throw new KittyIntegrationRefusal(
      "the socket must be in a dedicated subdirectory of a temporary directory",
    );
  if (!isOwnedPrivate(directory))
    throw new KittyIntegrationRefusal(
      "the socket directory must be owned by this user and not group/world writable",
    );

  const markerPath = join(directory, KITTY_TEST_MARKER);
  let marker: unknown;
  try {
    if (!lstatSync(markerPath).isFile() || !isOwnedPrivate(markerPath))
      throw new Error("not a private regular file");
    marker = JSON.parse(readFileSync(markerPath, "utf8"));
  } catch {
    throw new KittyIntegrationRefusal(
      `missing or unreadable ${KITTY_TEST_MARKER}; start kitty with tests/helpers/kitty-disposable.mjs`,
    );
  }
  if (
    marker === null ||
    typeof marker !== "object" ||
    (marker as { listenOn?: unknown }).listenOn !== server
  )
    throw new KittyIntegrationRefusal(
      `${KITTY_TEST_MARKER} does not name this socket`,
    );

  const canonical = join(directory, basename(socketPath));
  if (!existsSync(canonical) || !lstatSync(canonical).isSocket())
    throw new KittyIntegrationRefusal(
      "no socket is listening at the test address; is the disposable kitty running?",
    );
  return {
    server,
    windowId,
    socketPath: canonical,
    directory,
  } as DisposableKittyTarget;
}

export function compareKittyVersions(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

export function parseKittyVersion(output: string): string | undefined {
  return /^kitty (\d+\.\d+\.\d+)\b/.exec(output.trim())?.[1];
}
