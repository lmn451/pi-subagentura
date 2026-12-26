export type WorkflowJSONPrimitive = string | number | boolean | null;

export type WorkflowJSONValue =
  | WorkflowJSONPrimitive
  | { readonly [key: string]: WorkflowJSONValue }
  | readonly WorkflowJSONValue[];

export type WorkflowJSONSchemaType =
  | "object"
  | "array"
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "null";

/** Plain JSON Schema subset validated by the workflow runtime. */
export interface WorkflowJSONSchema {
  readonly type?: WorkflowJSONSchemaType | readonly WorkflowJSONSchemaType[];
  readonly enum?: readonly WorkflowJSONValue[];
  readonly properties?: Readonly<Record<string, WorkflowJSONSchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
  readonly items?: WorkflowJSONSchema;
  readonly minItems?: number;
  readonly maxItems?: number;
}

export interface WorkflowPhase {
  readonly title: string;
  readonly detail?: string;
  readonly [key: string]: WorkflowJSONValue | undefined;
}

export interface WorkflowMeta {
  readonly name: string;
  readonly description: string;
  readonly whenToUse?: string;
  readonly phases?: readonly WorkflowPhase[];
  readonly [key: string]:
    | WorkflowJSONValue
    | readonly WorkflowPhase[]
    | undefined;
}

export type WorkflowThinkingLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export interface WorkflowAgentOptions {
  /** Stable operation ID for opt-in sequential checkpoints. */
  readonly id?: string;
  readonly schema?: WorkflowJSONSchema;
  readonly label?: string;
  readonly phase?: string;
  /** Select a named profile; explicit model and thinking level override its defaults. */
  readonly agent?: string;
  readonly model?: string;
  readonly persona?: string;
  readonly isolation?: "process" | "in-process";
  /** Accepted for compatibility with callers; the workflow runtime ignores it. */
  readonly agentType?: string;
  readonly thinkingLevel?: WorkflowThinkingLevel;
}

export type WorkflowThunk<T> = () => T | PromiseLike<T>;

export type WorkflowPipelineStage<TItem, TPrevious, TResult> = (
  previous: TPrevious,
  item: TItem,
  index: number,
) => TResult | PromiseLike<TResult>;

export type WorkflowPipelineFunction = (...args: never[]) => unknown;

export type WorkflowPipelineStages<
  TItem,
  TPrevious,
  TStages extends readonly WorkflowPipelineFunction[],
> = TStages extends readonly [
  infer THead extends WorkflowPipelineFunction,
  ...infer TTail extends readonly WorkflowPipelineFunction[],
]
  ? readonly [
      (previous: TPrevious, item: TItem, index: number) => ReturnType<THead>,
      ...WorkflowPipelineStages<TItem, Awaited<ReturnType<THead>>, TTail>,
    ]
  : readonly [];

export type WorkflowPipelineResult<
  TStages extends readonly WorkflowPipelineFunction[],
> = TStages extends readonly [
  ...WorkflowPipelineFunction[],
  infer TLast extends WorkflowPipelineFunction,
]
  ? Awaited<ReturnType<TLast>>
  : never;

export interface WorkflowBudget {
  readonly total: number | null;
  spent(): number;
  remaining(): number;
}

export interface FlowRole {
  readonly role: string;
  readonly profile: string;
}
export interface GatePolicy {
  readonly questions: {
    readonly id: string;
    readonly question: string;
    readonly options: string[];
  }[];
  readonly timeoutMs: number;
  readonly transfer?: FlowRole & { readonly reason: string };
}
export type GateDecision = {
  readonly action: "approve" | "reject" | "changes" | "transfer" | "expired";
  readonly answers: number[];
};
export interface FlowGate {
  readonly id: string;
  readonly policy: GatePolicy;
  readonly revision: string;
  readonly generation: number;
  readonly owner: string;
}
export interface FlowDecisionSummary {
  readonly gateId: string;
  readonly action: GateDecision["action"];
  readonly answers: string[];
  readonly role?: string;
  readonly profile?: string;
}
export interface FlowTask {
  readonly id: string;
  readonly version: string;
  readonly goal: string;
  readonly acceptance: string;
  readonly owner: FlowRole & {
    readonly assignment?:
      | { mode: "create" }
      | { mode: "reassign"; instanceId: string; onMissing: string }
      | { mode: "require" | "prefer"; instanceId: string };
  };
  readonly maxCorrections?: number;
  readonly consultation?: FlowRole & {
    readonly reason: string;
    readonly maxCorrections: number;
  };
  readonly checks?: readonly FlowRole[];
  readonly gate?: GatePolicy;
}
export interface FlowEvent {
  readonly operation: string;
  readonly instanceId?: string;
  readonly role: string;
  readonly profile: string;
  readonly revision: string;
  readonly attempt: number;
  readonly kind: "work" | "consult";
  readonly outcome:
    | "pending"
    | "missing"
    | "ready"
    | "approved"
    | "changes"
    | "failed"
    | "invalid";
}
export interface FlowResult {
  readonly id: string;
  readonly version: string;
  readonly owner: string;
  readonly ownerGeneration: number;
  readonly instanceId?: string;
  readonly state: "done" | "blocked";
  readonly reason:
    | "accepted"
    | "correction_limit"
    | "invalid_response"
    | "instance_missing"
    | "agent_failure"
    | "human_rejected"
    | "human_timeout";
  readonly history: readonly FlowEvent[];
  readonly decisions?: readonly FlowDecisionSummary[];
  readonly output: string | null;
  readonly feedback: string | null;
}
declare global {
  /** One task in a checkpointed root script. */
  function flow(task: FlowTask): Promise<FlowResult>;
  function agent(
    prompt: string,
    options?: WorkflowAgentOptions & { readonly schema?: undefined },
  ): Promise<string | null>;
  function agent<T extends WorkflowJSONValue = WorkflowJSONValue>(
    prompt: string,
    options: WorkflowAgentOptions & { readonly schema: WorkflowJSONSchema },
  ): Promise<T | null>;

  function parallel<T>(
    thunks: readonly WorkflowThunk<T>[],
  ): Promise<Array<Awaited<T> | null>>;

  function pipeline<TItem>(
    items: readonly TItem[],
  ): Promise<Array<Awaited<TItem> | null>>;
  function pipeline<TItem, TResult>(
    items: readonly TItem[],
    stage: WorkflowPipelineStage<TItem, TItem, TResult>,
  ): Promise<Array<Awaited<TResult> | null>>;
  function pipeline<TItem, TResult1, TResult2>(
    items: readonly TItem[],
    stage1: WorkflowPipelineStage<TItem, TItem, TResult1>,
    stage2: WorkflowPipelineStage<TItem, Awaited<TResult1>, TResult2>,
  ): Promise<Array<Awaited<TResult2> | null>>;
  function pipeline<TItem, TResult1, TResult2, TResult3>(
    items: readonly TItem[],
    stage1: WorkflowPipelineStage<TItem, TItem, TResult1>,
    stage2: WorkflowPipelineStage<TItem, Awaited<TResult1>, TResult2>,
    stage3: WorkflowPipelineStage<TItem, Awaited<TResult2>, TResult3>,
  ): Promise<Array<Awaited<TResult3> | null>>;
  // Contextual overloads keep inline callbacks ergonomic. The variadic overload
  // below also validates longer, explicitly typed stage tuples.
  function pipeline<TItem, TResult1, TResult2, TResult3, TResult4>(
    items: readonly TItem[],
    stage1: WorkflowPipelineStage<TItem, TItem, TResult1>,
    stage2: WorkflowPipelineStage<TItem, Awaited<TResult1>, TResult2>,
    stage3: WorkflowPipelineStage<TItem, Awaited<TResult2>, TResult3>,
    stage4: WorkflowPipelineStage<TItem, Awaited<TResult3>, TResult4>,
  ): Promise<Array<Awaited<TResult4> | null>>;
  function pipeline<TItem, TResult1, TResult2, TResult3, TResult4, TResult5>(
    items: readonly TItem[],
    stage1: WorkflowPipelineStage<TItem, TItem, TResult1>,
    stage2: WorkflowPipelineStage<TItem, Awaited<TResult1>, TResult2>,
    stage3: WorkflowPipelineStage<TItem, Awaited<TResult2>, TResult3>,
    stage4: WorkflowPipelineStage<TItem, Awaited<TResult3>, TResult4>,
    stage5: WorkflowPipelineStage<TItem, Awaited<TResult4>, TResult5>,
  ): Promise<Array<Awaited<TResult5> | null>>;
  function pipeline<
    TItem,
    TResult1,
    TResult2,
    TResult3,
    TResult4,
    TResult5,
    TResult6,
  >(
    items: readonly TItem[],
    stage1: WorkflowPipelineStage<TItem, TItem, TResult1>,
    stage2: WorkflowPipelineStage<TItem, Awaited<TResult1>, TResult2>,
    stage3: WorkflowPipelineStage<TItem, Awaited<TResult2>, TResult3>,
    stage4: WorkflowPipelineStage<TItem, Awaited<TResult3>, TResult4>,
    stage5: WorkflowPipelineStage<TItem, Awaited<TResult4>, TResult5>,
    stage6: WorkflowPipelineStage<TItem, Awaited<TResult5>, TResult6>,
  ): Promise<Array<Awaited<TResult6> | null>>;
  function pipeline<
    TItem,
    const TStages extends readonly WorkflowPipelineFunction[],
  >(
    items: readonly TItem[],
    ...stages: TStages & WorkflowPipelineStages<TItem, TItem, TStages>
  ): Promise<Array<WorkflowPipelineResult<TStages> | null>>;

  function workflow(
    name: string,
    childArgs?: WorkflowJSONValue,
    options?: { readonly id: string },
  ): Promise<unknown>;
  function phase(title: string): void;
  function log(message: unknown): void;

  const args: WorkflowJSONValue | undefined;
  const cwd: string;
  const budget: WorkflowBudget;
}
