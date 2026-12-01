import type {
  CompletionEvent,
  OutputHistoryEntry,
  SubagentArtifact,
  SubagentEvent,
} from "./artifact";
import {
  artifactLogPrefixIsCurrent,
  scanArtifactEventLog,
  type ArtifactEventCursor,
} from "./artifact-event-reader";
import {
  readArtifactCompletionSnapshot,
  readStagingArtifactOutput,
} from "./artifact-output-reader";
import {
  artifactReadRequest,
  createCompletionSelection,
  isMetadataReadPlan,
  planSelectedArtifactRead,
  resolveArtifactRead,
  type ArtifactReadResult,
  type ArtifactReadSource,
  type ArtifactReadValue,
} from "./artifact-read-model";
import { assertNever } from "./assert-never";

export interface ArtifactReadParams {
  readonly includeOutput?: boolean;
  readonly turnId?: string;
  readonly since?: number;
}

export interface ArtifactReadDocument {
  readonly result: ArtifactReadResult;
  readonly events: readonly SubagentEvent[];
  readonly outputHistory: readonly OutputHistoryEntry[];
}

async function readSelectedOutput(
  artifact: SubagentArtifact,
  source: ArtifactReadSource,
  event: CompletionEvent | undefined,
  scanned: ArtifactEventCursor,
): Promise<ArtifactReadValue> {
  switch (source.kind) {
    case "not_requested":
    case "unavailable":
      return { kind: "not_read" };
    case "snapshot": {
      const content = await readArtifactCompletionSnapshot(artifact, event);
      return content === null
        ? { kind: "missing" }
        : { kind: "content", content };
    }
    case "staging": {
      const value = await readStagingArtifactOutput(artifact);
      // An append may move staging to a different turn even when the parent
      // has not polled that new turn into its in-memory state.
      if (
        value.kind !== "missing" &&
        !(await artifactLogPrefixIsCurrent(artifact, scanned))
      ) {
        return { kind: "missing" };
      }
      return value;
    }
    default:
      return assertNever(source);
  }
}

export async function readArtifactDocument(
  artifact: SubagentArtifact,
  params: ArtifactReadParams,
  continueReading?: () => boolean,
): Promise<ArtifactReadDocument> {
  const request = artifactReadRequest(params);
  const selection = createCompletionSelection(
    request.kind === "turn" ? request : {},
  );
  const events: SubagentEvent[] = [];
  const outputHistory: OutputHistoryEntry[] = [];
  let unreadable = false;
  const scanned = await scanArtifactEventLog(
    artifact,
    { offset: 0 },
    ({ records, issues }) => {
      if (issues.some(({ kind }) => kind === "artifact_unreadable")) {
        unreadable = true;
        return false;
      }
      for (const { event } of records) {
        selection.observe(event);
        if (params.since === undefined || event.ts >= params.since)
          events.push(event);
        if (event.type === "completion") {
          outputHistory.push({
            turnId: event.turnId,
            eventId: event.eventId,
            ...(event.output ? { output: event.output } : {}),
            ...(event.outputError ? { outputError: event.outputError } : {}),
          });
        }
      }
    },
    { continueReading },
  );
  if (unreadable)
    throw new Error("Artifact event log could not be read safely.");
  if (continueReading?.() === false)
    throw new Error("Artifact read interrupted.");
  const plan = planSelectedArtifactRead(selection.selection, request);
  const result = isMetadataReadPlan(plan)
    ? resolveArtifactRead(plan, { kind: "not_read" })
    : resolveArtifactRead(
        plan,
        await readSelectedOutput(
          artifact,
          plan.source,
          selection.snapshotEvent,
          scanned,
        ),
      );
  return { result, events, outputHistory };
}
