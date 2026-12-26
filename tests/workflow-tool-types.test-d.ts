import type {
  WorkflowCancelDetails,
  WorkflowDetails,
  WorkflowResultResponse,
} from "../src/workflow-tool";

declare const launch: WorkflowDetails;
if (launch.status === "started") {
  const id: string = launch.workflowId;
  const checkpoint: string | undefined = launch.durableId;
  // @ts-expect-error A background launch is not a completed run.
  launch.phases;
}

declare const result: WorkflowResultResponse;
if (result.details.status === "wait_cancelled") {
  const id: string = result.details.workflowId;
  // @ts-expect-error Cancelling a wait does not return a job summary.
  result.details.cancelledCount;
}
if (result.details.status === "interrupted") {
  const epoch: number = result.details.runEpoch;
  // @ts-expect-error An interrupted checkpoint is not a live job.
  result.details.presentationStatus;
}

type WorkflowOutput = WorkflowResultResponse["structuredContent"];
// @ts-expect-error Structured results must include a workflow ID.
const incomplete: WorkflowOutput = { status: "done" };
// @ts-expect-error Launch statuses are not structured result statuses.
const wrongStatus: WorkflowOutput = { status: "started", workflowId: "wf_1" };

// @ts-expect-error A live cancellation must include the snapshot receipt list.
const missingSnapshots: WorkflowCancelDetails = {
  status: "cancelled",
  workflowId: "wf_1",
  cancelled: true,
};
