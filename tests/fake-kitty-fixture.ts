import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, vi } from "vitest";
import { muxEnvironmentKeys } from "./helpers/mux-environment";

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function waitForFakeKittyShells(dir: string): Promise<void> {
  const file = join(dir, "shells.ndjson");
  if (!existsSync(file)) return;
  const pids = readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => (JSON.parse(line) as { pid: number }).pid);
  await vi.waitFor(
    () => expect(pids.filter((pid) => running(pid))).toEqual([]),
    { timeout: 10_000, interval: 25 },
  );
}

export function writeStubPi(bin: string): void {
  const pi = join(bin, "pi");
  writeFileSync(pi, "#!/bin/sh\nexit 0\n");
  chmodSync(pi, 0o755);
}

export function typedMarkerDir(text: string): string {
  const match = /^: > '(.+)\/started' && /.exec(text);
  if (!match) throw new Error(`no launch evidence in ${JSON.stringify(text)}`);
  return match[1]!;
}

export const fakeKittyPath = fileURLToPath(
  new URL("./helpers/fake-kitty.mjs", import.meta.url),
);

export function installFakeKitty(
  dir: string,
  parent = { id: 3, pid: process.pid },
) {
  const bin = join(dir, "bin");
  mkdirSync(bin);
  symlinkSync(fakeKittyPath, join(bin, "kitty"));
  const socket = join(dir, "kitty.sock");
  writeFileSync(socket, "");
  const server = "unix:" + socket;
  const statePath = join(dir, "state.json");
  function reset(pid = parent.pid) {
    const window = { id: parent.id, pid, is_active: true, user_vars: {} };
    const tab = { id: 1, is_active: true, windows: [window] };
    writeFileSync(
      statePath,
      JSON.stringify({
        to: server,
        nextWindowId: 10,
        nextTabId: 10,
        osWindows: [{ id: 1, is_focused: true, tabs: [tab] }],
      }),
    );
  }
  reset();
  for (const key of muxEnvironmentKeys) vi.stubEnv(key, undefined);
  vi.stubEnv(
    "PATH",
    [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
  );
  vi.stubEnv("FAKE_KITTY_STATE", statePath);
  vi.stubEnv("FAKE_KITTY_CALLS", join(dir, "calls.ndjson"));
  vi.stubEnv("FAKE_KITTY_OVERLAY_OUT", undefined);
  return { bin, socket, server, statePath, reset };
}

interface Call {
  argv: string[];
  stdin: string;
  start: number;
  end: number;
  hasPassword: boolean;
}

export function fakeKittyCalls(dir: string): Call[] {
  const file = join(dir, "calls.ndjson");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Call);
}
