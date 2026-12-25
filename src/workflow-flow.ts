import { createHash } from "node:crypto";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type {
  FlowRole,
  FlowTask,
  FlowEvent,
  FlowResult,
  FlowDecisionSummary,
} from "pi-subagentura/workflow";
import {
  GatePolicySchema,
  makeGate,
  validateDecision,
  validateGate,
  decisionFeedback,
  type FlowGate,
  type GateDecision,
  type GatePolicy,
} from "./workflow-flow-gate";
const exact = { additionalProperties: false };
const name = Type.String({ pattern: "^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,127}$" });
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
export function validateFlowTask(value: unknown) {
  if (!Value.Check(FlowTaskSchema, value))
    throw new Error("Invalid Flow task or unsupported assignment.");
  const {
    id,
    version,
    goal,
    acceptance,
    owner,
    maxCorrections,
    consultation: c,
    checks,
    gate,
  } = value;
  if (
    owner.assignment?.mode === "reassign" &&
    owner.assignment.instanceId === owner.assignment.onMissing
  )
    throw new Error("Reassignment requires a different instance.");
  if (c && (c.profile === owner.profile || c.role === owner.role))
    throw new Error("Flow consultation requires a distinct role and profile.");
  if (c && checks)
    throw new Error("Flow checks and consultation are mutually exclusive.");
  if (c && maxCorrections !== undefined)
    throw new Error("Flow maxCorrections conflicts with consultation.");
  const seenRoles = new Set([owner.role]);
  const seenProfiles = new Set([owner.profile]);
  if (c) {
    seenRoles.add(c.role);
    seenProfiles.add(c.profile);
  }
  for (const check of checks ?? []) {
    if (seenRoles.has(check.role) || seenProfiles.has(check.profile))
      throw new Error("Flow checks require distinct roles and profiles.");
    seenRoles.add(check.role);
    seenProfiles.add(check.profile);
  }
  if (gate) {
    validateGate(gate);
    if (
      gate.transfer &&
      (seenRoles.has(gate.transfer.role) ||
        seenProfiles.has(gate.transfer.profile))
    )
      throw new Error(
        "Flow gate transfer requires a distinct role and profile.",
      );
  }
  return {
    id,
    version,
    goal,
    acceptance,
    owner: {
      role: owner.role,
      profile: owner.profile,
      ...(owner.assignment ? { assignment: { ...owner.assignment } } : {}),
    },
    ...(maxCorrections !== undefined ? { maxCorrections } : {}),
    ...(c
      ? {
          consultation: {
            role: c.role,
            profile: c.profile,
            reason: c.reason,
            maxCorrections: c.maxCorrections,
          },
        }
      : {}),
    ...(checks
      ? {
          checks: checks.map(({ role, profile }) => ({ role, profile })),
        }
      : {}),
    ...(gate
      ? {
          gate: {
            questions: gate.questions.map((entry) => ({
              id: entry.id,
              question: entry.question,
              options: [...entry.options],
            })),
            timeoutMs: gate.timeoutMs,
            ...(gate.transfer ? { transfer: { ...gate.transfer } } : {}),
          },
        }
      : {}),
  };
}

function assertNever(value: never): never {
  throw new Error(`Unexpected Flow variant: ${String(value)}`);
}

type FlowCheckReviewer = { readonly role: string; readonly profile: string };

interface FlowCheckRoundOptions {
  readonly task: FlowTask;
  readonly reviewers: readonly FlowCheckReviewer[];
  readonly owner: FlowCheckReviewer & {
    readonly instanceId?: string;
    readonly generation: number;
  };
  readonly revision: string;
  readonly output: string;
  readonly feedback?: string | null;
  readonly firstAttempt: number;
  readonly maxCorrections?: number;
  readonly corrections?: number;
  readonly decisions?: readonly FlowDecisionSummary[];
}

type FlowCheckRoundResult =
  | { readonly status: "approved"; readonly feedback: string }
  | {
      readonly status: "changes";
      readonly feedback: string;
      readonly nextCorrections: number;
    }
  | { readonly status: "correction_limit"; readonly feedback: string }
  | {
      readonly status: "blocked";
      readonly reason: "invalid_response" | "agent_failure";
      readonly feedback: null;
    };

export class FlowCheckRound {
  private readonly task: FlowTask;
  private readonly owner: FlowCheckReviewer;
  private readonly identity: {
    readonly instanceId?: string;
    readonly generation: number;
  };
  private readonly revision: string;
  private readonly output: string;
  private readonly feedback: string | null;
  private readonly maxCorrections?: number;
  private readonly corrections: number;
  private readonly decisions: readonly FlowDecisionSummary[];
  private readonly entries: Array<{
    readonly step: FlowEvent;
    accepted: boolean;
    outcome?: FlowEvent["outcome"];
    feedback?: string;
  }>;
  private settled?: FlowCheckRoundResult;

  constructor(options: FlowCheckRoundOptions) {
    const { task, reviewers, owner } = options;
    if (!reviewers.length)
      throw new Error("Flow check round requires at least one reviewer.");
    if (!Number.isInteger(options.firstAttempt) || options.firstAttempt < 1)
      throw new Error("Invalid Flow check attempt.");
    if (
      (options.maxCorrections !== undefined &&
        (!Number.isInteger(options.maxCorrections) ||
          options.maxCorrections < 0)) ||
      (options.corrections !== undefined &&
        (!Number.isInteger(options.corrections) || options.corrections < 0))
    )
      throw new Error("Invalid Flow check corrections.");
    const seenRoles = new Set([owner.role]);
    const seenProfiles = new Set([owner.profile]);
    const frozenReviewers = reviewers.map((reviewer) => {
      if (
        !Value.Check(name, reviewer.role) ||
        !Value.Check(name, reviewer.profile)
      )
        throw new Error("Invalid Flow check reviewer.");
      if (seenRoles.has(reviewer.role) || seenProfiles.has(reviewer.profile))
        throw new Error("Flow check round requires distinct reviewers.");
      seenRoles.add(reviewer.role);
      seenProfiles.add(reviewer.profile);
      return { role: reviewer.role, profile: reviewer.profile };
    });
    this.task = structuredClone(task);
    this.owner = { role: owner.role, profile: owner.profile };
    if (
      !Value.Check(name, this.owner.role) ||
      !Value.Check(name, this.owner.profile)
    )
      throw new Error("Invalid Flow check owner.");
    this.identity = {
      ...(owner.instanceId ? { instanceId: owner.instanceId } : {}),
      generation: owner.generation,
    };
    this.revision = options.revision;
    this.output = options.output;
    this.feedback = options.feedback ?? null;
    this.maxCorrections = options.maxCorrections;
    this.corrections = options.corrections ?? 0;
    this.decisions = options.decisions
      ? structuredClone(options.decisions)
      : [];
    this.entries = frozenReviewers.map((reviewer, index) => ({
      step: this.step(reviewer, options.firstAttempt + index),
      accepted: false,
    }));
  }

  private step(reviewer: FlowCheckReviewer, attempt: number): FlowEvent {
    return {
      operation:
        "flow:" +
        createHash("sha256")
          .update(
            JSON.stringify([
              ...(this.identity.instanceId
                ? [this.identity.instanceId, this.identity.generation]
                : []),
              this.task.id,
              this.task.version,
              reviewer.role,
              reviewer.profile,
              attempt,
              this.revision,
              this.output,
            ]),
          )
          .digest("hex"),
      attempt,
      role: reviewer.role,
      profile: reviewer.profile,
      kind: "consult",
      revision: this.revision,
      outcome: "pending",
    };
  }

  get steps(): readonly FlowEvent[] {
    return this.entries.map((entry) => ({ ...entry.step }));
  }

  get history(): readonly FlowEvent[] {
    return this.entries
      .filter((entry) => entry.accepted)
      .map((entry) => ({
        ...entry.step,
        revision: this.revision,
        outcome: entry.outcome!,
      }));
  }

  pendingSteps(): readonly FlowEvent[] {
    return this.entries
      .filter((entry) => !entry.accepted)
      .map((entry) => ({ ...entry.step }));
  }

  next(): FlowEvent | undefined {
    return this.pendingSteps()[0];
  }

  prompt(step = this.next()): string {
    const pending = this.pendingSteps().find(
      (entry) => entry.operation === step?.operation,
    );
    if (!pending) throw new Error("Invalid Flow transition.");
    return [
      "Return only a JSON object. Check the exact proposal. Echo revision and operation. verdict must be approved or changes. Include a nonempty feedback string.",
      JSON.stringify({
        task: this.task,
        step: pending,
        previous: this.output,
        feedback: this.feedback,
        ...(this.decisions.length ? { decisions: this.decisions } : {}),
      }),
    ].join("\n");
  }

  accept(operation: string, raw: string | null) {
    if (this.settled) throw new Error("Invalid Flow transition.");
    const entry = this.entries.find(
      (entry) => entry.step.operation === operation,
    );
    if (!entry || entry.accepted) throw new Error("Invalid Flow transition.");
    let value;
    try {
      value = raw && JSON.parse(raw);
    } catch {
      value = null;
    }
    const valid = (v: unknown): v is string =>
      typeof v === "string" && !!v.trim() && v.length <= 16384;
    let outcome: FlowEvent["outcome"] = "invalid";
    let feedback: string | undefined;
    if (raw === null) outcome = "failed";
    else if (
      value?.operation === operation &&
      value.revision === this.revision &&
      valid(value.feedback) &&
      (value.verdict === "approved" || value.verdict === "changes")
    ) {
      outcome = value.verdict;
      feedback = value.feedback;
    }
    entry.accepted = true;
    entry.outcome = outcome;
    entry.feedback = feedback;
    if (this.entries.every((entry) => entry.accepted)) this.settle();
  }

  result(): FlowCheckRoundResult | undefined {
    return this.settled;
  }

  private settle() {
    let invalid = false;
    let failed = false;
    const approvals: string[] = [];
    const changes: string[] = [];
    for (const entry of this.entries) {
      const outcome = entry.outcome;
      if (!outcome) throw new Error("Flow check round not settled.");
      switch (outcome) {
        case "invalid":
          invalid = true;
          break;
        case "failed":
          failed = true;
          break;
        case "approved":
          approvals.push(entry.feedback!);
          break;
        case "changes":
          changes.push(entry.feedback!);
          break;
        case "pending":
        case "missing":
        case "ready":
          throw new Error("Invalid Flow check outcome.");
        default: {
          const exhaustive: never = outcome;
          return assertNever(exhaustive);
        }
      }
    }
    if (invalid) {
      this.settled = {
        status: "blocked",
        reason: "invalid_response",
        feedback: null,
      };
    } else if (failed) {
      this.settled = {
        status: "blocked",
        reason: "agent_failure",
        feedback: null,
      };
    } else if (changes.length) {
      const feedback = changes.join("\n");
      this.settled =
        this.maxCorrections !== undefined &&
        this.corrections >= this.maxCorrections
          ? { status: "correction_limit", feedback }
          : {
              status: "changes",
              feedback,
              nextCorrections: this.corrections + 1,
            };
    } else {
      this.settled = { status: "approved", feedback: approvals.join("\n") };
    }
  }
}

// A consultation is a check, never an ownership transfer. The parent selects
// the next role. A model may propose only a verdict, not a destination.
type GateBindingSource = {
  readonly operation: string;
  readonly role: string;
  readonly profile: string;
};

export class FlowRun {
  readonly history: FlowEvent[] = [];
  readonly decisions: FlowDecisionSummary[] = [];
  private output: string | null = null;
  private feedback: string | null = null;
  private reviewerFeedback: string | null = null;
  private reason?: FlowResult["reason"];
  private revision = "";
  private check?: FlowCheckRound;
  gate?: FlowGate;
  private gatePolicy: GatePolicy | undefined;
  private gateOwner: FlowRole | undefined;
  private gateTransfer = false;
  private gateWork: GateBindingSource = {
    operation: "",
    role: "",
    profile: "",
  };
  private corrections = 0;
  generation = 1;
  constructor(
    readonly task: FlowTask,
    readonly newId?: string,
  ) {
    const a = task.owner.assignment;
    if (
      (a?.mode === "create" || a?.mode === "prefer") !==
        (newId !== undefined) ||
      (newId &&
        (!Value.Check(instanceId, newId) ||
          (a?.mode === "prefer" && a.instanceId === newId)))
    )
      throw new Error("Invalid Flow instance binding.");
  }
  get proposal() {
    return this.gate ? this.output : null;
  }
  get currentId() {
    if (this.gateTransfer) return;
    const a = this.task.owner.assignment;
    if (a?.mode === "reassign" && this.generation === 2) return a.onMissing;
    return a && a.mode !== "create" && this.generation === 1
      ? a.instanceId
      : this.newId;
  }
  get currentOwner(): FlowRole {
    return (
      this.gateOwner ?? {
        role: this.task.owner.role,
        profile: this.task.owner.profile,
      }
    );
  }
  get visibleHistory(): readonly FlowEvent[] {
    return [...this.history, ...(this.check ? this.check.history : [])];
  }
  get instance() {
    const id = this.currentId;
    if (!id || this.check) return;
    return {
      id,
      create:
        id === this.newId && !this.history.some((e) => e.instanceId === id),
    };
  }
  private revisionUsed(revision: string): boolean {
    return (
      this.history.some((event) => event.revision === revision) ||
      !!this.check?.history.some((event) => event.revision === revision)
    );
  }
  private maxCorrections(): number {
    return (
      this.task.consultation?.maxCorrections ?? this.task.maxCorrections ?? 2
    );
  }
  private startGate() {
    if (!this.gatePolicy) return;
    this.gate = makeGate(this.gatePolicy, {
      taskId: this.task.id,
      version: this.task.version,
      operation: this.gateWork.operation,
      owner: this.currentOwner.role,
      generation: this.generation,
      revision: this.revision,
      output: this.output!,
    });
  }
  private startCheck() {
    const reviewers =
      this.task.checks ??
      (this.task.consultation ? [this.task.consultation] : []);
    if (!reviewers.length) return false;
    const consultation = this.task.consultation;
    this.check = new FlowCheckRound({
      task: this.gateTransfer
        ? { ...this.task, owner: this.currentOwner }
        : this.task,
      reviewers,
      owner: {
        ...this.currentOwner,
        ...(this.currentId ? { instanceId: this.currentId } : {}),
        generation: this.generation,
      },
      revision: this.revision,
      output: this.output!,
      feedback: this.feedback,
      firstAttempt: this.history.length + 1,
      ...(consultation
        ? { maxCorrections: consultation.maxCorrections }
        : { maxCorrections: this.task.maxCorrections ?? 2 }),
      corrections: this.corrections,
      ...(this.decisions.length ? { decisions: this.decisions } : {}),
    });
    return true;
  }
  pendingSteps(): readonly FlowEvent[] {
    if (this.reason || this.gate) return [];
    if (this.check) return this.check.pendingSteps();
    const { role, profile } = this.currentOwner;
    const attempt = this.visibleHistory.length + 1;
    return [
      {
        operation:
          "flow:" +
          createHash("sha256")
            .update(
              JSON.stringify([
                ...(this.currentId ? [this.currentId, this.generation] : []),
                this.task.id,
                this.task.version,
                role,
                profile,
                attempt,
                this.revision,
                this.output,
              ]),
            )
            .digest("hex"),
        attempt,
        ...(this.instance ? { instanceId: this.instance.id } : {}),
        role,
        profile,
        kind: "work",
        revision: this.revision,
        outcome: "pending",
      },
    ];
  }
  next(): FlowEvent | undefined {
    return this.pendingSteps()[0];
  }
  prompt(step: FlowEvent | undefined = this.next()) {
    if (this.check) return this.check.prompt(step);
    const pending = this.pendingSteps().find(
      (entry) => entry.operation === step?.operation,
    );
    if (!pending) throw new Error("Invalid Flow transition.");
    const owner = this.currentOwner;
    return [
      "Return only a JSON object. Do the work. Echo operation. Include a new revision string identifying the work and a nonempty output string.",
      JSON.stringify({
        task: this.gateTransfer ? { ...this.task, owner } : this.task,
        step: pending,
        previous: this.output,
        feedback: this.feedback,
        ...(this.reviewerFeedback
          ? { reviewerFeedback: this.reviewerFeedback }
          : {}),
        ...(this.decisions.length ? { decisions: this.decisions } : {}),
      }),
    ].join("\n");
  }
  decide(id: string, decision: GateDecision) {
    const gate = this.gate;
    if (!gate || this.reason) throw new Error("Invalid Flow transition.");
    if (gate.id !== id) throw new Error("Invalid Flow transition.");
    validateDecision(gate, decision);
    if (decision.action === "transfer" && this.gateTransfer)
      throw new Error("Gate transfer is not allowed.");
    const feedback = decisionFeedback(gate, decision);
    this.decisions.push({
      gateId: gate.id,
      action: decision.action,
      answers:
        decision.action === "expired"
          ? []
          : gate.policy.questions.map(
              (entry, index) => entry.options[decision.answers[index]!]!,
            ),
      ...(decision.action === "transfer" && gate.policy.transfer
        ? {
            role: gate.policy.transfer.role,
            profile: gate.policy.transfer.profile,
          }
        : {}),
    });
    this.gate = undefined;
    this.feedback = feedback;
    switch (decision.action) {
      case "approve":
        this.reason = "accepted";
        break;
      case "reject":
        this.reason = "human_rejected";
        break;
      case "expired":
        this.reason = "human_timeout";
        break;
      case "changes":
        if (this.corrections >= this.maxCorrections()) {
          this.reason = "correction_limit";
        } else {
          this.corrections++;
        }
        break;
      case "transfer":
        if (!gate.policy.transfer)
          throw new Error("Gate transfer is not allowed.");
        this.gateTransfer = true;
        this.generation++;
        this.gateOwner = {
          role: gate.policy.transfer.role,
          profile: gate.policy.transfer.profile,
        };
        this.gatePolicy = {
          questions: gate.policy.questions,
          timeoutMs: gate.policy.timeoutMs,
        };
        this.gateWork = { operation: "", role: "", profile: "" };
        break;
      default: {
        const exhaustive: never = decision.action;
        return assertNever(exhaustive);
      }
    }
  }
  accept(operation: string, raw: string | null, rejection?: string) {
    if (this.gate) throw new Error("Invalid Flow transition.");
    if (this.check) {
      const check = this.check;
      check.accept(operation, raw);
      const outcome = check.result();
      if (!outcome) return;
      const settledCheck = check.history;
      this.check = undefined;
      this.history.push(...settledCheck);
      switch (outcome.status) {
        case "approved":
          this.feedback = outcome.feedback;
          this.startGate();
          if (this.gate) this.reviewerFeedback = outcome.feedback;
          else this.reason = "accepted";
          break;
        case "changes":
          this.feedback = outcome.feedback;
          this.corrections = outcome.nextCorrections;
          break;
        case "correction_limit":
          this.feedback = outcome.feedback;
          this.reason = "correction_limit";
          break;
        case "blocked":
          this.feedback = outcome.feedback;
          this.reason = outcome.reason;
          break;
        default: {
          const exhaustive: never = outcome;
          return assertNever(exhaustive);
        }
      }
      return;
    }
    const step = this.next();
    if (!step || step.operation !== operation)
      throw new Error("Invalid Flow transition.");
    let value;
    try {
      value = raw && JSON.parse(raw);
    } catch {
      value = null;
    }
    const valid = (v: unknown): v is string =>
      typeof v === "string" && !!v.trim() && v.length <= 16384;
    const reviewers =
      this.task.checks ??
      (this.task.consultation ? [this.task.consultation] : []);
    let outcome: FlowEvent["outcome"] = "invalid";
    let startCheck = false;
    let startGate = false;
    if (
      raw === null &&
      rejection === missingInstanceMessage &&
      this.instance &&
      !this.instance.create
    ) {
      outcome = "missing";
      if (
        (this.task.owner.assignment?.mode === "prefer" ||
          this.task.owner.assignment?.mode === "reassign") &&
        this.generation === 1
      )
        this.generation++;
      else this.reason = "instance_missing";
    } else if (raw === null) {
      outcome = "failed";
      this.reason = "agent_failure";
    } else if (value?.operation === operation) {
      if (
        valid(value.output) &&
        Value.Check(name, value.revision) &&
        !this.revisionUsed(value.revision)
      ) {
        this.output = value.output;
        this.revision = value.revision;
        outcome = "ready";
        this.feedback = null;
        this.reviewerFeedback = null;
        this.gateWork = {
          operation: step.operation,
          role: step.role,
          profile: step.profile,
        };
        if (this.gatePolicy || this.task.gate) {
          if (!this.gatePolicy) {
            const policy = this.task.gate!;
            this.gatePolicy = {
              questions: policy.questions,
              timeoutMs: policy.timeoutMs,
              ...(policy.transfer ? { transfer: policy.transfer } : {}),
            };
          }
        }
        if (reviewers.length) startCheck = true;
        else if (this.gatePolicy) startGate = true;
        else this.reason = "accepted";
      }
    }
    if (outcome === "invalid") this.reason = "invalid_response";
    this.history.push({ ...step, revision: this.revision, outcome });
    if (startCheck) this.startCheck();
    if (startGate) this.startGate();
  }
  result(): FlowResult {
    if (!this.reason) throw new Error("Flow task is not settled.");
    return {
      id: this.task.id,
      version: this.task.version,
      owner: this.currentOwner.role,
      ownerGeneration: this.generation,
      ...(this.currentId ? { instanceId: this.currentId } : {}),
      state: this.reason === "accepted" ? "done" : "blocked",
      reason: this.reason,
      history: this.visibleHistory,
      ...(this.decisions.length ? { decisions: this.decisions } : {}),
      output: this.reason === "accepted" ? this.output : null,
      feedback: this.feedback,
    };
  }
}
