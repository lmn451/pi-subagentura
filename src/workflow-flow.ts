import { createHash } from "node:crypto";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { FlowTask, FlowEvent, FlowResult } from "pi-subagentura/workflow";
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
  for (const check of checks ?? []) {
    if (seenRoles.has(check.role) || seenProfiles.has(check.profile))
      throw new Error("Flow checks require distinct roles and profiles.");
    seenRoles.add(check.role);
    seenProfiles.add(check.profile);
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
export class FlowRun {
  readonly history: FlowEvent[] = [];
  private output: string | null = null;
  private feedback: string | null = null;
  private reason?: FlowResult["reason"];
  private revision = "";
  private check?: FlowCheckRound;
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
  get currentId() {
    const a = this.task.owner.assignment;
    if (a?.mode === "reassign" && this.generation === 2) return a.onMissing;
    return a && a.mode !== "create" && this.generation === 1
      ? a.instanceId
      : this.newId;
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
  pendingSteps(): readonly FlowEvent[] {
    if (this.reason) return [];
    if (this.check) return this.check.pendingSteps();
    const { role, profile } = this.task.owner;
    const attempt = this.history.length + 1;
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
    return [
      "Return only a JSON object. Do the work. Echo operation. Include a new revision string identifying the work and a nonempty output string.",
      JSON.stringify({
        task: this.task,
        step: pending,
        previous: this.output,
        feedback: this.feedback,
      }),
    ].join("\n");
  }
  accept(operation: string, raw: string | null, rejection?: string) {
    if (this.check) {
      const check = this.check;
      check.accept(operation, raw);
      const outcome = check.result();
      if (!outcome) return;
      this.history.push(...check.history);
      this.check = undefined;
      switch (outcome.status) {
        case "approved":
          this.feedback = outcome.feedback;
          this.reason = "accepted";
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
        !this.history.some((event) => event.revision === value.revision)
      ) {
        this.output = value.output;
        this.revision = value.revision;
        outcome = "ready";
        this.feedback = null;
        if (reviewers.length) startCheck = true;
        else this.reason = "accepted";
      }
    }
    if (outcome === "invalid") this.reason = "invalid_response";
    this.history.push({ ...step, revision: this.revision, outcome });
    if (startCheck) {
      const consultation = this.task.consultation;
      this.check = new FlowCheckRound({
        task: this.task,
        reviewers,
        owner: {
          role: this.task.owner.role,
          profile: this.task.owner.profile,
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
      });
    }
  }
  result(): FlowResult {
    if (!this.reason) throw new Error("Flow task is not settled.");
    return {
      id: this.task.id,
      version: this.task.version,
      owner: this.task.owner.role,
      ownerGeneration: this.generation,
      ...(this.currentId ? { instanceId: this.currentId } : {}),
      state: this.reason === "accepted" ? "done" : "blocked",
      reason: this.reason,
      history: this.history,
      output: this.reason === "accepted" ? this.output : null,
      feedback: this.feedback,
    };
  }
}
