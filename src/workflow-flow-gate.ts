import { createHash } from "node:crypto";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const exact = { additionalProperties: false };
const name = Type.String({ pattern: "^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,127}$" });
const safeText = Type.String({
  minLength: 1,
  maxLength: 8192,
  pattern: "^(?=.*\\S)[^\\u0000-\\u001F\\u007F-\\u009F]+$",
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

export type GateBinding = {
  taskId: string;
  version: string;
  operation: string;
  owner: string;
  generation: number;
  revision: string;
  output: string;
};

const bindingSchema = Type.Object(
  {
    taskId: name,
    version: name,
    operation: Type.String({
      minLength: 1,
      maxLength: 8192,
      pattern: "^[^\\u0000-\\u001F\\u007F-\\u009F]+$",
    }),
    owner: name,
    generation: Type.Integer({
      minimum: 1,
      maximum: Number.MAX_SAFE_INTEGER,
    }),
    revision: name,
    output: Type.String({
      minLength: 1,
      maxLength: 16384,
      pattern: "\\S",
    }),
  },
  exact,
);

export function validateGate(policy: GatePolicy): void {
  if (!Value.Check(GatePolicySchema, policy))
    throw new Error("Invalid Flow gate policy.");
  const ids = new Set<string>();
  const questions = new Set<string>();
  for (const entry of policy.questions) {
    if (ids.has(entry.id) || questions.has(entry.question))
      throw new Error("Flow gate questions must be distinct.");
    ids.add(entry.id);
    questions.add(entry.question);
    if (new Set(entry.options).size !== entry.options.length)
      throw new Error("Flow gate options must be distinct.");
  }
  if (policy.transfer && policy.transfer.role === policy.transfer.profile)
    throw new Error("Flow gate transfer requires distinct role and profile.");
}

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

function canonicalJson(value: unknown): string {
  if (Array.isArray(value))
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function clonePolicy(policy: GatePolicy): GatePolicy {
  return {
    questions: policy.questions.map((entry) => ({
      id: entry.id,
      question: entry.question,
      options: [...entry.options],
    })),
    timeoutMs: policy.timeoutMs,
    ...(policy.transfer ? { transfer: { ...policy.transfer } } : {}),
  };
}

export function makeGate(policy: GatePolicy, binding: GateBinding): FlowGate {
  validateGate(policy);
  if (!Value.Check(bindingSchema, binding))
    throw new Error("Invalid Flow gate binding.");
  if (policy.transfer && policy.transfer.role === binding.owner)
    throw new Error("Flow gate transfer requires a distinct owner.");
  const id = createHash("sha256")
    .update(canonicalJson({ policy, binding }))
    .digest("hex");
  return {
    id,
    policy: clonePolicy(policy),
    revision: binding.revision,
    generation: binding.generation,
    owner: binding.owner,
  };
}

export function validateDecision(gate: FlowGate, decision: GateDecision): void {
  if (!Value.Check(GateDecisionSchema, decision))
    throw new Error("Invalid gate decision.");
  if (decision.action === "expired") {
    if (decision.answers.length !== 0)
      throw new Error("Expired gate decision requires no answers.");
    return;
  }
  if (decision.action === "transfer" && !gate.policy.transfer)
    throw new Error("Gate transfer is not allowed.");
  if (decision.answers.length !== gate.policy.questions.length)
    throw new Error("Gate decision requires one answer per question.");
  for (let index = 0; index < decision.answers.length; index++) {
    const answer = decision.answers[index];
    const question = gate.policy.questions[index];
    if (
      !Number.isInteger(answer) ||
      answer < 0 ||
      answer >= question.options.length
    )
      throw new Error("Gate answer is out of range.");
  }
}

export function decisionFeedback(
  gate: FlowGate,
  decision: GateDecision,
): string {
  validateDecision(gate, decision);
  if (decision.action === "expired") return "Gate expired.";
  const selections = gate.policy.questions.map(
    (entry, index) =>
      `${entry.question}: ${entry.options[decision.answers[index]]}`,
  );
  if (decision.action === "transfer") {
    const transfer = gate.policy.transfer!;
    return [
      `Gate transfer to ${transfer.role}/${transfer.profile}: ${transfer.reason}`,
      ...selections,
    ].join("\n");
  }
  const heading = {
    approve: "Gate approved.",
    reject: "Gate rejected.",
    changes: "Gate changes requested.",
  }[decision.action];
  return [heading, ...selections].join("\n");
}
