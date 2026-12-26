import { Value } from "typebox/value";
import {
  FlowTaskSchema,
  registerFlowProvider,
  type FlowRun,
} from "../../src/flow-host";
import type { FlowTask, FlowEvent, FlowResult } from "pi-subagentura/workflow";

// One deterministic wave. No external Flow extension or model required.
export function registerFixtureFlow() {
  return registerFlowProvider({
    validateFlowTask(value) {
      if (!Value.Check(FlowTaskSchema, value))
        throw new Error("Invalid fixture task");
      return value;
    },
    FlowRun: class implements FlowRun {
      generation = 1;
      proposal = null;
      visibleHistory: FlowEvent[] = [];
      output: string | null = null;
      constructor(readonly task: FlowTask) {}
      get currentOwner() {
        return this.task.owner;
      }
      pendingSteps(): FlowEvent[] {
        return [this.currentOwner, ...(this.task.checks ?? [])]
          .filter(
            ({ role }) =>
              !this.visibleHistory.some((step) => step.role === role),
          )
          .map((role) => ({
            ...role,
            operation: role.role,
            revision: "1",
            attempt: 1,
            kind: "work",
            outcome: "pending",
          }));
      }
      next() {
        return this.pendingSteps()[0];
      }
      prompt() {
        return this.task.goal;
      }
      accept(operation: string, raw: string | null) {
        const step = this.pendingSteps().find(
          (item) => item.operation === operation,
        );
        if (!step) throw new Error("Unexpected operation");
        this.visibleHistory.push({
          ...step,
          outcome: raw ? "ready" : "failed",
        });
        this.output = raw;
      }
      result(): FlowResult {
        return {
          id: this.task.id,
          version: this.task.version,
          owner: this.currentOwner.role,
          ownerGeneration: 1,
          state: this.output ? "done" : "blocked",
          reason: this.output ? "accepted" : "agent_failure",
          history: this.visibleHistory,
          output: this.output,
          feedback: null,
        };
      }
      decide() {
        throw new Error("Unexpected gate");
      }
    },
    validateDecision() {
      throw new Error("Unexpected gate");
    },
    FlowInstances: class {
      async turn(): Promise<never> {
        throw new Error("Unexpected instance");
      }
    },
    MissingInstance: Error,
    summarizeFlows() {
      throw new Error("Unexpected metrics");
    },
  });
}
