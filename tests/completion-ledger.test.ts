import { afterEach, describe, expect, it } from "vitest";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  appendLedgerLine,
  appendLedgerLineLosslessAsync,
  appendLedgerLineLossless,
  readLedgerLines,
  scanLedgerLinesAsync,
  scanLedgerLines,
  sessionLedgerPath,
} from "../src/completion-ledger";

let root: string;

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

describe("completion ledger", () => {
  it("keeps records and bytes bounded while reporting rotation", () => {
    root = mkdtempSync(join(tmpdir(), "completion-ledger-"));
    const path = sessionLedgerPath(root, "session-a", "overflow");
    const first = appendLedgerLine(path, JSON.stringify({ id: 1 }), {
      maxRecords: 2,
      maxBytes: 100,
    });
    const second = appendLedgerLine(path, JSON.stringify({ id: 2 }), {
      maxRecords: 2,
      maxBytes: 100,
    });
    const third = appendLedgerLine(path, JSON.stringify({ id: 3 }), {
      maxRecords: 2,
      maxBytes: 100,
    });

    expect(first.dropped).toBe(0);
    expect(second.dropped).toBe(0);
    expect(third.dropped).toBe(1);
    expect(readLedgerLines(path, 100).lines).toEqual([
      JSON.stringify({ id: 2 }),
      JSON.stringify({ id: 3 }),
    ]);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("appends and reads UTF-8 receipt lines with physical newlines", async () => {
    root = mkdtempSync(join(tmpdir(), "completion-ledger-async-"));
    const path = sessionLedgerPath(root, "session-async", "consumed");
    const first = JSON.stringify({ sourceId: "café 🐈" });
    const second = JSON.stringify({ sourceId: "東京" });
    await appendLedgerLineLosslessAsync(path, first);
    await appendLedgerLineLosslessAsync(path, second);

    expect(readFileSync(path)).toEqual(Buffer.from(`${first}\n${second}\n`));
    const lines: string[] = [];
    const result = await scanLedgerLinesAsync(
      path,
      4096,
      (batch) => {
        lines.push(...batch);
      },
      { maxScanBytes: 4096, maxRecords: 512 },
    );
    expect(lines).toEqual([first, second]);
    expect(result?.nextOffset).toBe(readFileSync(path).length);
  });

  it("continues bounded async scans in physical byte order", async () => {
    root = mkdtempSync(join(tmpdir(), "completion-ledger-scan-"));
    const path = sessionLedgerPath(root, "session-scan", "consumed");
    const lines = Array.from({ length: 600 }, (_, index) =>
      JSON.stringify({ sourceId: `receipt-${index}` }),
    );
    await appendLedgerLineLosslessAsync(path, lines.join("\n"));
    const batches: string[][] = [];
    const scan = await scanLedgerLinesAsync(
      path,
      1024 * 1024,
      (batch) => {
        batches.push(batch);
      },
      { maxScanBytes: 256 * 1024, maxRecords: 512 },
    );
    expect(batches.map((batch) => batch.length)).toEqual([512, 88]);
    expect(batches.flat()).toEqual(lines);
    expect(scan?.nextOffset).toBe(scan?.snapshotSize);
  });

  it("keeps physical offsets when a line spans batches or contains invalid UTF-8", async () => {
    root = mkdtempSync(join(tmpdir(), "completion-ledger-bytes-"));
    const path = join(root, "receipts.ndjson");
    const carried = JSON.stringify({ id: "東".repeat(20) });
    const complete = Buffer.concat([
      Buffer.from([0xff, 0x0a]),
      Buffer.from(`${carried}\n${"x".repeat(110)}\n{}\n`),
    ]);
    const torn = Buffer.from('{"id":"incomplete"}');
    writeFileSync(path, Buffer.concat([complete, torn]));
    const lines: string[] = [];
    const scan = await scanLedgerLinesAsync(
      path,
      96,
      (batch) => {
        lines.push(...batch);
      },
      { maxScanBytes: 16, maxRecords: 512 },
    );
    expect(lines).toEqual(["\uFFFD", carried, "{}"]);
    expect(scan?.nextOffset).toBe(complete.length);
    expect(scan?.scannedBytes).toBe(complete.length + torn.length);
  });

  it("rejects a receipt path replaced during a verified scan", async () => {
    root = mkdtempSync(join(tmpdir(), "completion-ledger-replaced-"));
    const path = join(root, "receipts.ndjson");
    writeFileSync(path, "{}\n");
    await expect(
      scanLedgerLinesAsync(
        path,
        96,
        () => {
          renameSync(path, `${path}.old`);
          writeFileSync(path, "{}\n");
        },
        { maxScanBytes: 16, maxRecords: 512 },
      ),
    ).rejects.toThrow(/changed during recovery/);
  });

  it("does not accept rows appended after the fsynced size snapshot", async () => {
    root = mkdtempSync(join(tmpdir(), "completion-ledger-snapshot-"));
    const path = join(root, "receipts.ndjson");
    writeFileSync(path, "{}\n[]\n");
    const lines: string[] = [];
    const scan = await scanLedgerLinesAsync(
      path,
      96,
      (batch) => {
        lines.push(...batch);
        if (lines.length === 1) appendFileSync(path, "null\n");
      },
      { maxScanBytes: 3, maxRecords: 1 },
    );
    expect(lines).toEqual(["{}", "[]"]);
    expect(scan?.snapshotSize).toBe(6);
    expect(statSync(path).size).toBe(11);
  });

  it("stops reading when the recovery generation is no longer current", async () => {
    root = mkdtempSync(join(tmpdir(), "completion-ledger-stale-"));
    const path = join(root, "receipts.ndjson");
    writeFileSync(path, "{}\n".repeat(600));
    const batches: string[][] = [];
    const scan = await scanLedgerLinesAsync(
      path,
      96,
      (batch) => {
        batches.push(batch);
      },
      {
        maxScanBytes: 256 * 1024,
        maxRecords: 512,
        isCurrent: () => batches.length === 0,
      },
    );
    expect(scan).toBeUndefined();
    expect(batches.map((batch) => batch.length)).toEqual([512]);
  });

  it("fails closed on a symlink ledger path", async () => {
    root = mkdtempSync(join(tmpdir(), "completion-ledger-symlink-"));
    const target = join(root, "target.ndjson");
    const path = join(root, "ledger.ndjson");
    mkdirSync(root, { recursive: true });
    symlinkSync(target, path);

    expect(() =>
      appendLedgerLine(path, JSON.stringify({ id: 1 }), {
        maxRecords: 2,
        maxBytes: 100,
      }),
    ).toThrow();
    await expect(appendLedgerLineLosslessAsync(path, "{}")).rejects.toThrow(
      /regular file/,
    );
    await expect(
      scanLedgerLinesAsync(
        path,
        96,
        () => {
          /* no valid records */
        },
        { maxScanBytes: 16, maxRecords: 512 },
      ),
    ).rejects.toThrow(/regular file/);
  });
  it("fails closed on a symlinked parent directory", async () => {
    root = mkdtempSync(join(tmpdir(), "completion-ledger-parent-symlink-"));
    const linked = join(root, "linked");
    const path = join(linked, ".pi", "ledger.ndjson");
    symlinkSync(root, linked);
    expect(() =>
      appendLedgerLine(path, JSON.stringify({ id: 1 }), {
        maxRecords: 2,
        maxBytes: 100,
      }),
    ).toThrow();
    await expect(appendLedgerLineLosslessAsync(path, "{}")).rejects.toThrow(
      /parent is not a directory/,
    );
    await expect(
      scanLedgerLinesAsync(
        path,
        96,
        () => {
          /* no valid records */
        },
        { maxScanBytes: 16, maxRecords: 512 },
      ),
    ).rejects.toThrow(/parent is not a directory/);
  });
  it("scans a fixed initial snapshot and bounds oversized multi-chunk lines", () => {
    root = mkdtempSync(join(tmpdir(), "completion-ledger-scan-"));
    const path = sessionLedgerPath(root, "session-a", "scan");
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(path, `${"x".repeat(128 * 1024)}\nfirst\nsecond\n`, {
      mode: 0o600,
    });

    const lines: string[] = [];
    scanLedgerLines(path, 1024, (line) => {
      lines.push(line);
      if (line === "first") appendLedgerLineLossless(path, "late");
    });

    expect(lines).toEqual(["first", "second"]);
    expect(readFileSync(path, "utf8")).toContain("late\n");
  });

  it("bounds total scan bytes and accepted records", () => {
    root = mkdtempSync(join(tmpdir(), "completion-ledger-scan-budget-"));
    const path = sessionLedgerPath(root, "session-a", "scan-budget");
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(
      path,
      `${Array.from({ length: 100 }, (_, index) => `line-${index}`).join("\n")}\n`,
      { mode: 0o600 },
    );

    const lines: string[] = [];
    const result = scanLedgerLines(path, 1024, (line) => lines.push(line), {
      maxScanBytes: 64,
      maxRecords: 2,
    });

    expect(lines).toEqual(["line-0", "line-1"]);
    expect(result.acceptedRecords).toBe(2);
    expect(result.scannedBytes).toBeLessThanOrEqual(64);
    expect(result.truncated).toBe(true);
  });

  it("continues dropping oversized lines across scan snapshots", () => {
    root = mkdtempSync(join(tmpdir(), "completion-ledger-scan-resume-"));
    const path = sessionLedgerPath(root, "session-a", "scan-resume");
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(path, "x".repeat(2 * 1024), { mode: 0o600 });

    const firstLines: string[] = [];
    const first = scanLedgerLines(path, 1024, (line) => firstLines.push(line));
    expect(firstLines).toEqual([]);
    expect(first.dropping).toBe(true);

    appendFileSync(path, `${JSON.stringify({ consumed: true })}\nkept\n`);
    const resumedLines: string[] = [];
    const resumed = scanLedgerLines(
      path,
      1024,
      (line) => resumedLines.push(line),
      {
        startOffset: first.nextOffset,
        dropping: first.dropping,
      },
    );
    expect(resumedLines).toEqual(["kept"]);
    expect(resumed.dropping).toBe(false);
  });

  it("repairs partial tails before byte-accurate lossless appends", () => {
    root = mkdtempSync(join(tmpdir(), "completion-ledger-lossless-"));
    const path = sessionLedgerPath(root, "session-a", "receipts");
    mkdirSync(join(root, ".pi"), { recursive: true });

    writeFileSync(path, Buffer.from('{"partial":true}', "utf8"), {
      mode: 0o600,
    });
    appendLedgerLineLossless(path, JSON.stringify({ text: "π" }));
    expect(readFileSync(path, "utf8")).toBe('{"partial":true}\n{"text":"π"}\n');

    writeFileSync(path, Buffer.from('{"newlyPartial":', "utf8"));
    appendLedgerLineLossless(path, JSON.stringify({ text: "€" }));
    expect(readFileSync(path, "utf8")).toBe('{"newlyPartial":\n{"text":"€"}\n');
  });
});
