import { acquireWorkflowLease } from "./workflow-lease";
import { realpathSync } from "node:fs";
import {
  publishCompletion,
  beginWorkflowNoticeScan,
  workflowDeliveryReceipts,
} from "./completion-coordinator";
import {
  resolveLiveSessionScope,
  type SessionOwnerToken,
} from "./session-scope";
import { hasWorkflowNoticeIndex, workflowNotices } from "./workflow-checkpoint";

/** Replay checkpoint notifications, never the workflow itself. */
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
  if (!valid() || !hasWorkflowNoticeIndex(cwd, sessionId)) return;
  const lease = acquireWorkflowLease({ sessionId }, cwd);
  try {
    const hasReceipt = workflowDeliveryReceipts(owner);
    const scan = beginWorkflowNoticeScan(owner);
    if (!scan) return;
    const grouped: Array<() => void> = [];
    let complete = false;
    try {
      for await (const notice of workflowNotices(cwd, sessionId, valid)) {
        if (!valid()) return;
        lease.assertCurrent();
        const completionId = "workflow:" + notice.jobId;
        const received = hasReceipt(completionId);
        if (notice.groupId)
          scan.register(notice.groupId, notice.jobId, received);
        if (received) {
          try {
            notice.retire();
          } catch {
            /* A later session can retry removal. */
          }
          continue;
        }
        if (notice.status === "running") continue;
        const status =
          notice.status === "interrupted" ? "error" : notice.status;
        const publish = () => {
          if (hasReceipt(completionId)) {
            if (notice.groupId)
              scan.register(notice.groupId, notice.jobId, true);
            return;
          }
          lease.assertCurrent();
          publishCompletion(
            {
              schemaVersion: 1,
              completionId,
              source: "workflow",
              sourceId: notice.jobId,
              status,
              label:
                notice.status === "interrupted"
                  ? "Interrupted workflow"
                  : "Recovered workflow",
              policy: notice.groupId ? "group" : "each",
              ...(notice.groupId ? { groupId: notice.groupId } : {}),
              references: [
                { label: "checkpoint", value: "checkpoint:" + notice.runId },
              ],
              completedAt: notice.completedAt,
            },
            owner,
          );
        };
        if (notice.groupId) grouped.push(publish);
        else publish();
      }
      // Keep the barrier through publication, including reentrant flushes.
      for (const publish of grouped) {
        if (!valid()) return;
        publish();
      }
      complete = valid();
    } finally {
      scan.finish(complete);
    }
  } finally {
    lease.release();
  }
}
