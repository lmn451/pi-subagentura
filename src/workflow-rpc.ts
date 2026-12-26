import type { ParsedWorkflowMeta } from "./workflow-script";
import type { WorkflowAgentOpts } from "./workflow-core";

export interface WorkerAgentOpts {
  /** Stable operation ID for opt-in sequential checkpoints. */
  id?: string;
  schema?: unknown;
  label?: string;
  phase?: string;
  agent?: string;
  model?: string;
  persona?: string;
  isolation?: WorkflowAgentOpts["isolation"];
  agentType?: string;
  thinkingLevel?:
    | "off"
    | "minimal"
    | "low"
    | "medium"
    | "high"
    | "xhigh"
    | "max";
}

export type WorkerRpcRequest =
  | { id: number; method: "flow"; payload: string }
  | {
      id: number;
      method: "agent";
      payload: { prompt: string; opts?: WorkerAgentOpts; scope?: string };
    }
  | {
      id: number;
      method: "loadWorkflow";
      payload: string;
      invocation?: string;
      childArgs?: unknown;
    }
  | { id: number; method: "nestedReturn"; payload: string; value: unknown };
export type WorkerRpcResponse =
  | { id: number; ok: true; value: unknown; tokensDelta: number }
  | { id: number; ok: false; error: string; tokensDelta: number };
export interface WorkerInit {
  type: "init";
  durable?: boolean;
  script: string;
  args: unknown;
  cwd: string;
  budgetTotal: number | null;
  syncTimeoutMs: number;
  maxItemsPerCall: number;
  maxWorkflowDepth: number;
}
export type ParentWorkerMessage =
  | WorkerInit
  | { type: "abort" }
  | WorkerRpcResponse;
export type WorkerParentMessage =
  | WorkerRpcRequest
  | { type: "result"; value: { meta: ParsedWorkflowMeta; result: unknown } }
  | { type: "error"; error: string; rpcId?: number }
  | {
      type: "progress";
      payload:
        | { kind: "phase"; phase: string }
        | { kind: "log"; message: string };
    };
export {
  isParentWorkerMessage,
  isWorkerParentMessage,
  nestedRequestIdentity,
} from "./workflow-rpc.mjs";
