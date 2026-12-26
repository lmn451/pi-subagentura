import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  appendInteractiveState,
  loadInteractiveStates,
  PENDING_CANCELLATION_WRITE_FILE,
} from "../src/artifact";
import { registerInteractiveSubagentState } from "../src/interactive-tmux";
import { registerSessionHandlers } from "../src/session-handlers";
import { clearSessionScopes } from "../src/session-scope";
import { makeState } from "./subagent-rehydrate-helpers";
import {
  upsertOrchestratorRoutingEntry,
  loadOrchestratorRoutingMetadata,
} from "../src/orchestrator-routing";
import { TmuxMultiplexer } from "../src/multiplexer-tmux";

async function unclaimedTeardownKeepsRecovery() {
  const cwd = mkdtempSync(join(tmpdir(), "unclaimed-teardown-"));
  const handlers = new Map<string, Function>();
  const pi = {
    on: (event: string, handler: Function) => handlers.set(event, handler),
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd,
    sessionManager: { getSessionId: () => "saved", getEntries: () => [] },
  };
  clearSessionScopes();
  try {
    const scope = registerSessionHandlers(pi);
    handlers.get("session_start")!({ reason: "new" }, ctx);
    const state = makeState(cwd, "0123456789abcdef");
    const stop = vi
      .spyOn(TmuxMultiplexer.prototype, "killPane")
      .mockImplementation(() => {
        throw new Error("Unclaimed teardown must not stop a pane");
      });
    upsertOrchestratorRoutingEntry(cwd, {
      childId: state.id,
      description: "Retain unclaimed child routing",
      provenance: "user",
    });
    state.parentSessionId = "saved";
    state.recoveryStatePersisted = true;
    mkdirSync(state.artifactDir);
    const marker = join(state.artifactDir, PENDING_CANCELLATION_WRITE_FILE);
    writeFileSync(marker, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    appendInteractiveState(cwd, {
      id: state.id,
      paneId: state.paneId,
      mux: state.mux,
      windowName: state.windowName,
      sessionFile: state.sessionFile,
      artifactDir: state.artifactDir,
      parentSessionId: state.parentSessionId,
    });
    registerInteractiveSubagentState(state, scope);
    handlers.get("session_shutdown")!({ reason: "new" }, ctx);
    expect(loadInteractiveStates(cwd)?.states[state.id]).toBeDefined();
    expect(readFileSync(marker, "utf8")).toBe(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    );
    for (const nextId of ["next", "third"]) {
      const next = {
        ...ctx,
        sessionManager: { ...ctx.sessionManager, getSessionId: () => nextId },
      };
      handlers.get("session_start")!({ reason: "new" }, next);
      handlers.get("session_shutdown")!({ reason: "new" }, next);
      expect(loadInteractiveStates(cwd)?.states[state.id]).toBeDefined();
      expect(readFileSync(marker, "utf8")).toBe(
        "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      );
      expect(
        loadOrchestratorRoutingMetadata(cwd).entries.find(
          (entry) => entry.childId === state.id,
        ),
      ).toBeDefined();
    }
    expect(stop).not.toHaveBeenCalled();
  } finally {
    clearSessionScopes();
    vi.restoreAllMocks();
    rmSync(cwd, { recursive: true, force: true });
  }
}

it(
  "keeps a live pane recovery row when fresh-session teardown cannot claim its marker",
  unclaimedTeardownKeepsRecovery,
);
