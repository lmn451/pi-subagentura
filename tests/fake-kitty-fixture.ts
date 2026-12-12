import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, vi } from "vitest";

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
