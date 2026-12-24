import { realpathSync } from "node:fs";
import {
  publishCompletion,
  workflowDeliveryReceipts,
} from "./completion-coordinator";
import {
  resolveLiveSessionScope,
  type SessionOwnerToken,
} from "./session-scope";
import { workflowNotices } from "./workflow-checkpoint";

/** Replay an individual terminal notification, never the workflow itself. */
export async function recoverWorkflowNotices(owner: SessionOwnerToken) {
  const scope = resolveLiveSessionScope(owner);
  const sessionId = scope?.sessionManager?.getSessionId?.();
  if (!scope?.cwd || !sessionId || scope.lineageMode === "child") return;
  const cwd = realpathSync(scope.cwd);
  const valid = () =>
    resolveLiveSessionScope(owner) === scope &&
    !scope.workflowAdmissionClosed &&
    scope.lineageMode !== "child" &&
    scope.sessionManager?.getSessionId?.() === sessionId &&
    !!scope.cwd &&
    realpathSync(scope.cwd) === cwd;
  if (!valid()) return;
  const hasReceipt = workflowDeliveryReceipts(owner);
  for await (const notice of workflowNotices(cwd, sessionId, valid)) {
    if (!valid()) return;
    const completionId = "workflow:" + notice.jobId;
    if (hasReceipt(completionId)) {
      try {
        notice.retire();
      } catch {
        /* A later session can retry removal. */
      }
      continue;
    }
    publishCompletion(
      {
        schemaVersion: 1,
        completionId,
        source: "workflow",
        sourceId: notice.jobId,
        status: notice.status,
        label: "Recovered workflow",
        policy: "each",
        references: [
          { label: "checkpoint", value: "checkpoint:" + notice.runId },
        ],
        completedAt: notice.completedAt,
      },
      owner,
    );
  }
}
