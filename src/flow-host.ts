import { Type, type Static } from "typebox";
import type {
  FlowRole,
  FlowEvent,
  FlowTask,
  FlowResult,
} from "pi-subagentura/workflow";
export { abortableWait } from "./abortable-wait";
const exact = { additionalProperties: false };
const name = Type.String({ pattern: "^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,127}$" });
const safeText = Type.String({
  minLength: 1,
  maxLength: 512,
  pattern:
    "^(?=.*\\S)[^\\u0000-\\u001F\\u007F-\\u009F\\u2028\\u2029\\u202A-\\u202E\\u2066-\\u2069]+$",
});

const MAX_QUESTIONS = 16;
const MAX_OPTIONS = 16;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 30 * 24 * 60 * 60 * 1000;

export const GatePolicySchema = Type.Object(
  {
    questions: Type.Array(
      Type.Object(
        {
          id: name,
          question: safeText,
          options: Type.Array(safeText, {
            minItems: 2,
            maxItems: MAX_OPTIONS,
          }),
        },
        exact,
      ),
      { minItems: 1, maxItems: MAX_QUESTIONS },
    ),
    timeoutMs: Type.Integer({
      minimum: MIN_TIMEOUT_MS,
      maximum: MAX_TIMEOUT_MS,
    }),
    transfer: Type.Optional(
      Type.Object(
        {
          role: name,
          profile: name,
          reason: safeText,
        },
        exact,
      ),
    ),
  },
  exact,
);
export type GatePolicy = Static<typeof GatePolicySchema>;

export type FlowGate = {
  id: string;
  policy: GatePolicy;
  revision: string;
  generation: number;
  owner: string;
};

export type GateDecision = {
  action: "approve" | "reject" | "changes" | "transfer" | "expired";
  answers: number[];
};

export const GateDecisionSchema = Type.Object(
  {
    action: Type.Union([
      Type.Literal("approve"),
      Type.Literal("reject"),
      Type.Literal("changes"),
      Type.Literal("transfer"),
      Type.Literal("expired"),
    ]),
    answers: Type.Array(Type.Integer({ minimum: 0 }), {
      maxItems: MAX_QUESTIONS,
    }),
  },
  exact,
);

const text = Type.String({ pattern: "\\S", maxLength: 8192 });
const role = { role: name, profile: name };
export const instanceId = Type.String({
  pattern:
    "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
});
export const missingInstanceMessage = "Flow instance missing before launch.";
export const FlowTaskSchema = Type.Object(
  {
    id: name,
    version: name,
    goal: text,
    acceptance: text,
    owner: Type.Object(
      {
        ...role,
        assignment: Type.Optional(
          Type.Union([
            Type.Object({ mode: Type.Literal("create") }, exact),
            Type.Object(
              {
                mode: Type.Literal("reassign"),
                instanceId,
                onMissing: instanceId,
              },
              exact,
            ),
            Type.Object(
              {
                mode: Type.Union([
                  Type.Literal("require"),
                  Type.Literal("prefer"),
                ]),
                instanceId,
              },
              exact,
            ),
          ]),
        ),
      },
      exact,
    ),
    maxCorrections: Type.Optional(Type.Integer({ minimum: 0, maximum: 8 })),
    consultation: Type.Optional(
      Type.Object(
        {
          ...role,
          reason: text,
          maxCorrections: Type.Integer({ minimum: 0, maximum: 8 }),
        },
        exact,
      ),
    ),
    checks: Type.Optional(
      Type.Array(Type.Object({ ...role }, exact), {
        minItems: 1,
        maxItems: 4,
      }),
    ),
    gate: Type.Optional(GatePolicySchema),
  },
  exact,
);
export interface InstanceRequest {
  id: string;
  create: boolean;
}
export interface FlowMetricHistoryEvent {
  readonly role: string;
  readonly kind: string;
  readonly outcome: string;
  readonly operation: string;
}

export interface FlowMetricTiming {
  readonly operation: string;
  readonly role: string;
  readonly queuedAt: number;
  readonly startedAt?: number;
  readonly endedAt?: number;
}

export interface FlowMetricDecision {
  readonly action: string;
  readonly requestedAt: number;
  readonly decidedAt: number;
  readonly from: string;
  readonly to?: string;
  readonly reason?: string;
}

export interface FlowMetricRow {
  /** Checkpoint identity. Used only to suppress duplicate rows. */
  readonly id: string;
  /** Flow payload. Free-form fields are never included in output. */
  readonly flow: {
    readonly id: string;
    readonly version: string;
    readonly state: string;
    readonly reason?: string | null;
    readonly history: readonly FlowMetricHistoryEvent[];
    readonly timings?: readonly FlowMetricTiming[];
    readonly decisions?: readonly FlowMetricDecision[];
  };
}

export interface FlowInstances<T> {
  turn<R>(
    request: InstanceRequest,
    binding: string,
    signal: AbortSignal | undefined,
    work: (session: T) => Promise<R>,
  ): Promise<R>;
}
export interface FlowReport {
  readonly operation: string;
  readonly output: string;
  readonly recipients: readonly string[];
}
export interface FlowRun {
  /** Only accepted, display-safe reports and confirmed recipients, never raw packets. */
  visibleReports?(): readonly FlowReport[];
  readonly task: FlowTask;
  readonly newId?: string;
  readonly gate?: FlowGate;
  readonly generation: number;
  readonly proposal: string | null;
  readonly currentOwner: FlowRole;
  readonly currentId?: string;
  readonly instance?: InstanceRequest;
  readonly visibleHistory: readonly FlowEvent[];
  pendingSteps(): readonly FlowEvent[];
  next(): FlowEvent | undefined;
  prompt(step?: FlowEvent): string;
  decide(id: string, decision: GateDecision): void;
  accept(operation: string, raw: string | null, rejection?: string): void;
  result(): FlowResult;
}
export interface FlowProvider {
  FlowRun: new (task: FlowTask, newId?: string) => FlowRun;
  validateFlowTask(value: unknown): Static<typeof FlowTaskSchema>;
  validateDecision(gate: FlowGate, decision: GateDecision): void;
  FlowInstances: new <T>(create: () => T) => FlowInstances<T>;
  MissingInstance: new () => Error;
  summarizeFlows(rows: FlowMetricRow[]): unknown;
}
// Pi can load the host and its peer through different module caches.
const key = Symbol.for("pi-subagentura.flow.provider.v1");
const registry = globalThis as typeof globalThis & {
  [key]?: Map<symbol, FlowProvider>;
};
export function registerFlowProvider(provider: FlowProvider) {
  const providers = (registry[key] ??= new Map());
  const token = Symbol();
  providers.set(token, provider);
  return () => {
    providers.delete(token);
  };
}
export function requireFlowProvider(): FlowProvider {
  const provider = registry[key]?.values().next().value;
  if (!provider)
    throw new Error("Flow requires the pi-subagentura-flow extension.");
  return provider;
}
