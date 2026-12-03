/**
 * Tests for rehydrateInteractiveSubagents core behavior:
 * missing state, registry population, attach/focus commands,
 * idempotency, runtime cursors, alive/terminal counts, unreachable cwd.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  appendEvent,
  appendInteractiveState,
  artifactPath,
  updateInteractiveState,
  INTERACTIVE_ARTIFACT_OWNER_FILE,
} from "../src/artifact";
import type { InteractiveSubagentState } from "../src/interactive-tmux";
import {
  clearSessionScopes,
  sessionOwner,
  type SessionScope,
} from "../src/session-scope";
import { createTestSessionScope } from "./session-scope-fixture";
import { flushDeliveries } from "../src/delivery";
import { importFresh } from "./test-utils";
import { makeTmp, makeState } from "./subagent-rehydrate-helpers";
type AttachCommandBuilder = (state: { windowName?: string }) => {
  attachCommand: string;
  focusCommand: string;
};

let buildAttachCommands: AttachCommandBuilder;

describe("rehydrateInteractiveSubagents", () => {
  let cwd: string;
  let scope: SessionScope;

  beforeEach(() => {
    buildAttachCommands = (state) => ({
      attachCommand: `tmux attach -t ${state.windowName ?? "session"}`,
      focusCommand: `tmux select-window -t ${state.windowName ?? "session"}`,
    });
    cwd = makeTmp();
    vi.resetModules();
    vi.doMock("../src/multiplexer", () => ({
      getMux: () => ({
        name: "tmux",
        getPaneLiveness: () => "dead",
        getPaneLivenessAsync: async () => "dead",
        buildAttachCommands,
      }),
      NoMultiplexerAvailableError: class extends Error {},
    }));
    clearSessionScopes();
    scope = createTestSessionScope({ cwd });
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
    vi.doUnmock("../src/multiplexer");
  });

  it("returns zero recovery counts when the state file is missing", async () => {
    const mod =
      await importFresh<typeof import("../src/subagent")>("../src/subagent");
    const result = await mod.rehydrateInteractiveSubagents(
      cwd,
      undefined,
      [],
      scope,
    );
    expect(result).toEqual({
      total: 0,
      recovered: 0,
      alive: 0,
      terminal: 0,
      unknown: 0,
    });
  });

  it.each(["byte mismatch", "symlink"] as const)(
    "rejects a recovered owner marker with a %s",
    async (kind) => {
      const { rehydrateInteractiveSubagents } =
        await import("../src/rehydrate");
      const state = makeState(cwd, "abc12345");
      appendInteractiveState(cwd, {
        id: state.id,
        paneId: state.paneId,
        mux: state.mux,
        artifactDir: state.artifactDir,
        sessionFile: state.sessionFile,
        parentSessionId: "pi",
      });
      mkdirSync(state.artifactDir);
      const marker = join(state.artifactDir, INTERACTIVE_ARTIFACT_OWNER_FILE);
      if (kind === "symlink") {
        const target = join(cwd, "owner-target");
        writeFileSync(target, "pi");
        symlinkSync(target, marker);
      } else {
        writeFileSync(marker, "\uFEFFpi");
      }
      const result = await rehydrateInteractiveSubagents(cwd, "pi", [], scope);
      expect(result.total).toBe(1);
      expect(result.recovered).toBe(0);
      expect(scope.interactiveStates.has(state.id)).toBe(false);
    },
  );

  it("populates the registry from a state.json with one entry", async () => {
    const mod =
      await importFresh<typeof import("../src/subagent")>("../src/subagent");
    const state = makeState(cwd, "abc12345");
    appendInteractiveState(cwd, {
      id: state.id,
      paneId: state.paneId,
      windowName: state.windowName,
      mux: state.mux,
      artifactDir: state.artifactDir,
      sessionFile: state.sessionFile,
      completionPolicy: "group",
      completionGroupId: "review",
    });

    const result = await mod.rehydrateInteractiveSubagents(
      cwd,
      undefined,
      [],
      scope,
    );

    expect(result.total).toBe(1);
    const rehydrated = scope.interactiveStates.get("abc12345");
    expect(rehydrated).toBeDefined();
    expect(rehydrated?.paneId).toBe("%42");
    expect(rehydrated?.mux).toBe("tmux");
    expect(rehydrated?.parentSessionId).toBe("pi");
    expect(rehydrated?.completionPolicy).toBe("group");
    expect(rehydrated?.completionGroupId).toBe("review");
  });

  it("rehydrates Rex server/session identity for later backend operations", async () => {
    const mod =
      await importFresh<typeof import("../src/subagent")>("../src/subagent");
    const state = makeState(cwd, "rex-child");
    const rexSession = "session:01234567-89ab-cdef-0123-456789abcdef";
    const rexBlock = "block:01234567-89ab-cdef-0123-456789abcdef";
    const rexServer = "unix:///tmp/rex.sock";
    appendInteractiveState(cwd, {
      id: state.id,
      paneId: rexBlock,
      mux: "rex",
      muxSession: rexSession,
      muxServer: rexServer,
      artifactDir: state.artifactDir,
      sessionFile: state.sessionFile,
    });

    await mod.rehydrateInteractiveSubagents(cwd, undefined, [], scope);

    expect(scope.interactiveStates.get(state.id)).toMatchObject({
      paneId: rexBlock,
      mux: "rex",
      muxSession: rexSession,
      muxServer: rexServer,
    });
  });

  it("rehydrates parent state cwd separately from the child working cwd", async () => {
    const mod =
      await importFresh<typeof import("../src/subagent")>("../src/subagent");
    const childCwd = join(cwd, "child");
    const state = makeState(cwd, "custom-cwd");
    appendInteractiveState(cwd, {
      id: state.id,
      paneId: state.paneId,
      mux: state.mux,
      artifactDir: state.artifactDir,
      sessionFile: state.sessionFile,
      workingCwd: childCwd,
    });

    await mod.rehydrateInteractiveSubagents(cwd, undefined, [], scope);

    const rehydrated = scope.interactiveStates.get(state.id);
    expect(rehydrated?.cwd).toBe(cwd);
    expect(rehydrated?.workingCwd).toBe(childCwd);
  });

  it("rebuilds attach and focus commands on rehydrate", async () => {
    const mod =
      await importFresh<typeof import("../src/subagent")>("../src/subagent");
    const state = makeState(cwd, "abc12345");
    appendInteractiveState(cwd, {
      id: state.id,
      paneId: state.paneId,
      windowName: state.windowName,
      mux: state.mux,
      artifactDir: state.artifactDir,
      sessionFile: state.sessionFile,
    });

    await mod.rehydrateInteractiveSubagents(cwd, undefined, [], scope);

    const rehydrated = scope.interactiveStates.get("abc12345");
    expect(rehydrated?.attachCommand).toContain("tmux attach");
    expect(rehydrated?.selectPaneCommand).toContain("tmux select-window");
  });

  it("substitutes a non-command placeholder when attach rebuilding fails", async () => {
    // Rehydration must never throw, so an unresolvable pane falls back to a
    // placeholder — but it is rendered where the UI promises a copy-pasteable
    // command ("Attach: <cmd>"). The old bare "unavailable" read as one; the
    // replacement must be unmistakably not a command, for every backend.
    buildAttachCommands = () => {
      throw new Error("pane is gone");
    };
    const mod =
      await importFresh<typeof import("../src/subagent")>("../src/subagent");
    const { ATTACH_UNAVAILABLE } =
      await importFresh<typeof import("../src/rehydrate")>("../src/rehydrate");
    const state = makeState(cwd, "abc12345");
    appendInteractiveState(cwd, {
      id: state.id,
      paneId: state.paneId,
      windowName: state.windowName,
      mux: state.mux,
      artifactDir: state.artifactDir,
      sessionFile: state.sessionFile,
    });

    expect(
      (await mod.rehydrateInteractiveSubagents(cwd, undefined, [], scope))
        .total,
    ).toBe(1);

    const rehydrated = scope.interactiveStates.get("abc12345");
    expect(rehydrated?.attachCommand).toBe(ATTACH_UNAVAILABLE);
    expect(rehydrated?.selectPaneCommand).toBe(ATTACH_UNAVAILABLE);
    // A shell would run the old value as a command name; this one cannot be
    // mistaken for one.
    expect(ATTACH_UNAVAILABLE).toMatch(/^\(.*\)$/);
    expect(ATTACH_UNAVAILABLE).not.toBe("unavailable");
  });

  it("is a no-op when the registry already has the id (idempotent)", async () => {
    const mod =
      await importFresh<typeof import("../src/subagent")>("../src/subagent");
    const state = makeState(cwd, "abc12345");
    appendInteractiveState(cwd, {
      id: state.id,
      paneId: state.paneId,
      windowName: state.windowName,
      mux: state.mux,
      artifactDir: state.artifactDir,
      sessionFile: state.sessionFile,
    });

    // Pre-populate the registry with a different (older) state.
    const older: InteractiveSubagentState = { ...state, paneId: "%OLD" };
    scope.interactiveStates.set("abc12345", older);

    await mod.rehydrateInteractiveSubagents(cwd, undefined, [], scope);

    const after = scope.interactiveStates.get("abc12345");
    expect(after?.paneId).toBe("%OLD");
  });

  it("restores persisted v2 cursors on rehydrate", async () => {
    const mod =
      await importFresh<typeof import("../src/subagent")>("../src/subagent");
    const state = makeState(cwd, "abc12345");
    appendInteractiveState(cwd, {
      id: state.id,
      paneId: state.paneId,
      windowName: state.windowName,
      mux: state.mux,
      artifactDir: state.artifactDir,
      sessionFile: state.sessionFile,
    });

    await mod.rehydrateInteractiveSubagents(cwd, undefined, [], scope);

    const rehydrated = scope.interactiveStates.get("abc12345")!;
    expect(rehydrated.eventByteCursor).toBe(0);
  });

  it("rehydrates parent process cancellation as terminal without process exit", async () => {
    const mod =
      await importFresh<typeof import("../src/subagent")>("../src/subagent");
    const state = makeState(cwd, "abc12345");
    appendInteractiveState(cwd, {
      id: state.id,
      paneId: state.paneId,
      mux: state.mux,
      artifactDir: state.artifactDir,
      sessionFile: state.sessionFile,
      eventByteCursor: 10,
      pendingDeliveries: [],
      deliveryReceipts: [],
      lifecycle: {
        parentCancelled: true,
        completionTurnId: "process-cancel-id",
        completionOutcome: "cancelled",
        completionSource: "parent",
      },
    });

    const result = await mod.rehydrateInteractiveSubagents(
      cwd,
      undefined,
      [],
      scope,
    );

    expect(scope.interactiveStates.get(state.id)?.status).toBe("cancelled");
    expect(result.terminal).toBe(1);
  });

  it("restores completion status from persisted lifecycle without log replay", async () => {
    const mod =
      await importFresh<typeof import("../src/subagent")>("../src/subagent");
    const state = makeState(cwd, "abc12345");
    appendInteractiveState(cwd, {
      id: state.id,
      paneId: state.paneId,
      mux: state.mux,
      artifactDir: state.artifactDir,
      sessionFile: state.sessionFile,
      eventByteCursor: 1_000_000,
      pendingDeliveries: [],
      deliveryReceipts: [],
      lifecycle: {
        currentTurnId: "turn",
        completionTurnId: "turn",
        completionOutcome: "done",
        completionSource: "agent_settled",
      },
    });

    await mod.rehydrateInteractiveSubagents(cwd, undefined, [], scope);

    expect(scope.interactiveStates.get(state.id)?.status).toBe("exited");
    expect(scope.interactiveStates.get(state.id)?.eventByteCursor).toBe(
      1_000_000,
    );
  });

  it("counts alive vs terminal in the return value", async () => {
    const mod =
      await importFresh<typeof import("../src/subagent")>("../src/subagent");
    // Two entries: alive1 (no events, pane not alive → unknown), done1 (done event,
    // pane not alive → exited). Rehydration reports both eligible entries.
    const cwdA = cwd;
    const cwdB = cwd;
    for (const id of ["alive1", "done1"]) {
      appendInteractiveState(cwdA, {
        id,
        paneId: "%" + id,
        mux: "tmux",
        artifactDir: join(cwdB, id),
        sessionFile: "/tmp/sess.jsonl",
      });
    }
    const art1 = artifactPath(cwdB, "done1");
    appendEvent(art1, {
      version: 2,
      eventId: "start-done1",
      turnId: "turn-done1",
      ts: 1,
      type: "turn_started",
      status: "running",
    });
    appendEvent(art1, {
      version: 2,
      eventId: "completion-done1",
      turnId: "turn-done1",
      ts: 2,
      type: "completion",
      status: "done",
      outcome: "done",
      source: "agent_settled",
    });
    updateInteractiveState(cwd, "done1", (entry) => {
      entry.lifecycle = {
        completionOutcome: "done",
        completionSource: "explicit",
        completionExitCode: 0,
      };
    });

    const result = await mod.rehydrateInteractiveSubagents(
      cwdA,
      undefined,
      [],
      scope,
    );

    expect(result.total).toBe(2);
    expect(result.recovered).toBe(2);
    expect(result.alive).toBe(0);
    expect(result.terminal).toBe(1);
    expect(result.unknown).toBe(1);
    expect(scope.interactiveStates.get("alive1")?.status).toBe("unknown");
    expect(scope.interactiveStates.get("done1")?.status).toBe("exited");
  });

  it("does not throw when ctx.cwd is unreachable (best-effort recovery)", async () => {
    const mod =
      await importFresh<typeof import("../src/subagent")>("../src/subagent");
    await expect(
      mod.rehydrateInteractiveSubagents(
        "/nonexistent/path/that/does/not/exist",
        undefined,
        [],
        scope,
      ),
    ).resolves.toMatchObject({ recovered: 0 });
  });
});
