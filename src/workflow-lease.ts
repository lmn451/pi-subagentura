import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

// Use SQLite's OS lock, not a PID file that a competing process could unlink.
// No tables or workflow data live here. Never remove a lock file on release.
interface HeldLease {
  db: DatabaseSync;
  dev: bigint;
  ino: bigint;
  users: number;
}
const host = globalThis as typeof globalThis & {
  __piSubagenturaWorkflowLeases?: Map<string, HeldLease>;
};
const held = (host.__piSubagenturaWorkflowLeases ??= new Map<
  string,
  HeldLease
>());
type Owner = { sessionId: string; root?: string };
function identity(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1n || stat.size !== 0n))
    throw new Error("Unsafe workflow lease file.");
  return stat;
}
function lock(path: string): HeldLease {
  const before = identity(path);
  for (const suffix of ["-journal", "-wal", "-shm"])
    if (lstatSync(path + suffix, { throwIfNoEntry: false }))
      throw new Error("Unsafe workflow lease sidecar.");
  // Load only when durable writes are used. Legacy scripts need no database.
  const sqlite = process.getBuiltinModule("node:sqlite");
  if (!sqlite)
    throw new Error("Workflow writer leases require Node SQLite support.");
  const db = new sqlite.DatabaseSync(path);
  try {
    // A lock-only transaction must never leave a rollback journal after a crash.
    // IMMEDIATE reserves the single writer without upgrading to an exclusive
    // lock. Two simultaneous readers otherwise can both lose the upgrade.
    db.exec(
      "PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY; BEGIN IMMEDIATE",
    );
    const current = identity(path);
    if (
      !current ||
      (before && (before.dev !== current.dev || before.ino !== current.ino))
    )
      throw new Error("Workflow lease identity changed.");
    return { db, dev: current.dev, ino: current.ino, users: 0 };
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5)
      throw new Error("Workflow session is in use by another process.", {
        cause: error,
      });
    throw error;
  }
}
export function acquireWorkflowLease(owner: Owner, cwd: string) {
  if (!owner.sessionId) throw new Error("Workflow lease requires a session.");
  const root = owner.root ?? join(homedir(), ".pi-subagentura");
  const directory = join(root, "workflow-leases");
  for (const dir of [root, directory]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory())
      throw new Error("Unsafe workflow lease directory.");
  }
  const key = createHash("sha256")
    .update(JSON.stringify([realpathSync(cwd), owner.sessionId]))
    .digest("hex");
  const path = join(realpathSync(directory), key + ".lock");
  const lease = held.get(path) ?? lock(path);
  held.set(path, lease);
  lease.users++;
  let released = false;
  function assertCurrent() {
    const current = identity(path);
    if (
      released ||
      held.get(path) !== lease ||
      !current ||
      current.dev !== lease.dev ||
      current.ino !== lease.ino
    )
      throw new Error("Workflow lease identity changed.");
  }
  function release() {
    if (released) return;
    released = true;
    if (--lease.users === 0) {
      held.delete(path);
      lease.db.close();
    }
  }
  try {
    assertCurrent();
  } catch (error) {
    release();
    throw error;
  }
  return { assertCurrent, release };
}
export function withWorkflowLease<T>(
  owner: Owner,
  cwd: string,
  fn: (assertCurrent: () => void) => T,
): T {
  const lease = acquireWorkflowLease(owner, cwd);
  try {
    return fn(lease.assertCurrent);
  } finally {
    lease.release();
  }
}
