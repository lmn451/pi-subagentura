import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SubagentArtifact, SubagentEvent } from "../src/artifact";
import * as outputIO from "../src/artifact-output-reader";
import { readArtifactDocument } from "../src/artifact-read";

const fixture = vi.hoisted(() => ({ events: [] as SubagentEvent[] }));
vi.mock("../src/artifact-event-reader", () => ({
  artifactLogPrefixIsCurrent: vi.fn(async () => true),
  scanArtifactEventLog: vi.fn(async (_artifact, cursor, visit) => {
    visit({ records: fixture.events.map((event) => ({ event })), issues: [] });
    return cursor;
  }),
}));
vi.mock("../src/artifact-output-reader", () => ({
  readArtifactCompletionSnapshot: vi.fn(),
  readStagingArtifactOutput: vi.fn(),
}));

const artifact = {} as SubagentArtifact;
const start: SubagentEvent = {
  version: 2,
  eventId: "start",
  turnId: "turn",
  ts: 100,
  type: "turn_started",
  status: "running",
};
const completion: SubagentEvent = {
  version: 2,
  eventId: "done",
  turnId: "turn",
  ts: 50,
  type: "completion",
  status: "done",
  outcome: "done",
  source: "agent_settled",
};

beforeEach(() => {
  vi.clearAllMocks();
  fixture.events = [start];
  vi.mocked(outputIO.readArtifactCompletionSnapshot).mockResolvedValue(
    "snapshot",
  );
  vi.mocked(outputIO.readStagingArtifactOutput).mockResolvedValue({
    kind: "content",
    content: "staging",
  });
});

describe("artifact read IO planning", () => {
  it("does not read output for metadata requests", async () => {
    const document = await readArtifactDocument(artifact, {
      includeOutput: false,
    });
    expect(document.result.output.kind).toBe("not_requested");
    expect(outputIO.readArtifactCompletionSnapshot).not.toHaveBeenCalled();
    expect(outputIO.readStagingArtifactOutput).not.toHaveBeenCalled();
  });

  it("reads staging only for an active lifecycle", async () => {
    expect((await readArtifactDocument(artifact, {})).result.output).toEqual({
      kind: "available",
      content: "staging",
    });
    expect(outputIO.readStagingArtifactOutput).toHaveBeenCalledExactlyOnceWith(
      artifact,
    );
    expect(outputIO.readArtifactCompletionSnapshot).not.toHaveBeenCalled();
  });

  it("does not read unassociated staging output", async () => {
    fixture.events = [];
    expect((await readArtifactDocument(artifact, {})).result.output.kind).toBe(
      "pending",
    );
    expect(outputIO.readStagingArtifactOutput).not.toHaveBeenCalled();
  });

  it("selects immutable output before applying the display timestamp filter", async () => {
    fixture.events = [start, completion];
    const document = await readArtifactDocument(artifact, { since: 75 });
    expect(document.events).toEqual([start]);
    expect(document.result.status).toBe("done");
    expect(document.result.output).toEqual({
      kind: "available",
      content: "snapshot",
    });
    expect(
      outputIO.readArtifactCompletionSnapshot,
    ).toHaveBeenCalledExactlyOnceWith(artifact, completion);
    expect(outputIO.readStagingArtifactOutput).not.toHaveBeenCalled();
  });

  it("honors an explicit turn even when output is otherwise disabled", async () => {
    fixture.events = [start, completion];
    const document = await readArtifactDocument(artifact, {
      turnId: "turn",
      includeOutput: false,
    });
    expect(document.result.output.kind).toBe("available");
    expect(
      outputIO.readArtifactCompletionSnapshot,
    ).toHaveBeenCalledExactlyOnceWith(artifact, completion);
  });

  it("never falls back to staging when an immutable snapshot is missing", async () => {
    fixture.events = [start, completion];
    vi.mocked(outputIO.readArtifactCompletionSnapshot).mockResolvedValue(null);
    expect((await readArtifactDocument(artifact, {})).result.output.kind).toBe(
      "missing",
    );
    expect(outputIO.readStagingArtifactOutput).not.toHaveBeenCalled();
  });
});
