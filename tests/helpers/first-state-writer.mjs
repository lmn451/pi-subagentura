import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const [, , file, release, payload] = process.argv;
const lock = join(dirname(file), "subagentura-state.lock");
mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
const fd = openSync(lock, "wx", 0o600);
try {
  writeFileSync(fd, JSON.stringify({ pid: process.pid, token: "test-writer" }));
  process.stdout.write("locked\n");
  const waiter = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 5_000;
  while (!existsSync(release)) {
    if (Date.now() >= deadline)
      throw new Error("test did not release first writer");
    Atomics.wait(waiter, 0, 0, 10);
  }
  writeFileSync(`${file}.tmp`, payload, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
} finally {
  closeSync(fd);
  unlinkSync(lock);
}
