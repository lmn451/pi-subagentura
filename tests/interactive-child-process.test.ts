import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  isInteractiveChildProcessCurrent,
  parseLinuxProcessStartTicks,
  recordInteractiveChildProcess,
  verifyInteractiveChildPane,
} from "../src/interactive-child-process";
import { probeLiveMuxTargetAsync } from "../src/multiplexer-live-probes";

vi.mock("../src/multiplexer-live-probes", () => ({
  probeLiveMuxTargetAsync: vi.fn(),
}));

const target = {
  mux: "tmux",
  paneId: "%42",
  server: "/fixture.sock",
  session: "fixture",
} as const;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "child-process-proof-"));
  vi.resetAllMocks();
});

afterEach(() => rmSync(dir, { force: true, recursive: true }));

it("fails closed without process-birth evidence", async () => {
  expect(await verifyInteractiveChildPane(dir, target)).toBe(false);
  expect(probeLiveMuxTargetAsync).not.toHaveBeenCalled();
});

it.skipIf(process.platform !== "darwin")(
  "does not publish process proof on Darwin without an authoritative reader",
  async () => {
    recordInteractiveChildProcess(dir);
    expect(existsSync(join(dir, ".interactive-child-process.json"))).toBe(
      false,
    );
    expect(await verifyInteractiveChildPane(dir, target)).toBe(false);
    expect(probeLiveMuxTargetAsync).not.toHaveBeenCalled();
  },
);

it.skipIf(process.platform !== "linux")(
  "requires fresh backend ownership of the process which claimed this attempt",
  async () => {
    recordInteractiveChildProcess(dir);
    const probe = vi.mocked(probeLiveMuxTargetAsync);
    probe.mockResolvedValueOnce({ kind: "match", target, distance: 0 });
    expect(await verifyInteractiveChildPane(dir, target)).toBe(true);
    expect(probe).toHaveBeenCalledExactlyOnceWith(
      target,
      expect.objectContaining({ pid: process.pid }),
    );

    probe.mockResolvedValueOnce({ kind: "mismatch" });
    expect(await verifyInteractiveChildPane(dir, target)).toBe(false);
  },
);

it.skipIf(process.platform !== "linux")(
  "rejects a same-second PID replacement at the final identity recheck",
  async () => {
    recordInteractiveChildProcess(dir);
    const proofPath = join(dir, ".interactive-child-process.json");
    const original = JSON.parse(readFileSync(proofPath, "utf8")) as {
      pid: number;
      birthId: string;
    };
    const probe = vi.mocked(probeLiveMuxTargetAsync);
    probe.mockResolvedValueOnce({ kind: "match", target, distance: 0 });
    expect(await verifyInteractiveChildPane(dir, target)).toBe(true);
    expect(isInteractiveChildProcessCurrent(dir)).toBe(true);

    const [bootId, startTicks] = original.birthId.split(":");
    expect(bootId).toBeDefined();
    expect(startTicks).toBeDefined();
    const replacementTicks = (BigInt(startTicks!) + 1n).toString();
    writeFileSync(
      proofPath,
      JSON.stringify({
        pid: original.pid,
        start: "Tue Dec  2 19:00:00 2026",
        birthId: `${bootId}:${replacementTicks}`,
      }),
      { mode: 0o600 },
    );

    expect(isInteractiveChildProcessCurrent(dir)).toBe(false);
    expect(await verifyInteractiveChildPane(dir, target)).toBe(false);
    expect(probe).toHaveBeenCalledOnce();
  },
);

it("distinguishes process births within the same coarse start second", () => {
  const coarseStart = "Tue Dec  2 19:00:00 2026";
  const statFor = (ticks: string) => {
    const fields = ["S", ...Array.from({ length: 18 }, () => "0"), ticks];
    return `4200 (pi (child)) ${fields.join(" ")}\n`;
  };
  const first = parseLinuxProcessStartTicks(statFor("73001"), 4200);
  const second = parseLinuxProcessStartTicks(statFor("73002"), 4200);

  expect(coarseStart).toBe("Tue Dec  2 19:00:00 2026");
  expect(first).toBe("73001");
  expect(second).toBe("73002");
  expect(first).not.toBe(second);
});

it("does not probe a selector without a verified server route", async () => {
  recordInteractiveChildProcess(dir);
  expect(
    await verifyInteractiveChildPane(dir, { ...target, server: undefined }),
  ).toBe(false);
  expect(probeLiveMuxTargetAsync).not.toHaveBeenCalled();
});
