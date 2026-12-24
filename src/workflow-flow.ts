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
  },
  exact,
);
export function validateFlowTask(value: unknown): FlowTask {
  if (!Value.Check(FlowTaskSchema, value))
    throw new Error("Invalid Flow task or unsupported assignment.");
  const { id, version, goal, acceptance, owner, consultation: c } = value;
  if (
    owner.assignment?.mode === "reassign" &&
    owner.assignment.instanceId === owner.assignment.onMissing
  )
    throw new Error("Reassignment requires a different instance.");
  if (c && (c.profile === owner.profile || c.role === owner.role))
    throw new Error("Flow consultation requires a distinct role and profile.");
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
  };
}

// A consultation is a check, never an ownership transfer. The parent selects
// the next role. A model may propose only a verdict, not a destination.
export class FlowRun {
  readonly history: FlowEvent[] = [];
  private output: string | null = null;
  private feedback: string | null = null;
  private reason?: FlowResult["reason"];
  private revision = "";
  private checking = false;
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
    if (!id || this.checking) return;
    return {
      id,
      create:
        id === this.newId && !this.history.some((e) => e.instanceId === id),
    };
  }
  next(): FlowEvent | undefined {
    if (this.reason) return;
    const { role, profile } = this.checking
      ? this.task.consultation!
      : this.task.owner;
    const attempt = this.history.length + 1;
    return {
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
      kind: this.checking ? "consult" : "work",
      revision: this.revision,
      outcome: "pending",
    };
  }
  prompt() {
    const step = this.next()!;
    return [
      "Return only a JSON object. " +
        (this.checking
          ? "Check the exact proposal. Echo revision and operation. verdict must be approved or changes. Include a nonempty feedback string."
          : "Do the work. Echo operation. Include a new revision string identifying the work and a nonempty output string."),
      JSON.stringify({
        task: this.task,
        step,
        previous: this.output,
        feedback: this.feedback,
      }),
    ].join("\n");
  }
  accept(operation: string, raw: string | null, rejection?: string) {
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
    let outcome: FlowEvent["outcome"] = "invalid";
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
        !this.checking &&
        valid(value.output) &&
        Value.Check(name, value.revision) &&
        !this.history.some((event) => event.revision === value.revision)
      ) {
        this.output = value.output;
        this.revision = value.revision;
        outcome = "ready";
        this.feedback = null;
        if (this.task.consultation) this.checking = true;
        else this.reason = "accepted";
      } else if (
        this.checking &&
        value.revision === this.revision &&
        valid(value.feedback) &&
        (value.verdict === "approved" || value.verdict === "changes")
      ) {
        this.feedback = value.feedback;
        outcome = value.verdict;
        if (outcome === "approved") this.reason = "accepted";
        else if (this.corrections >= this.task.consultation!.maxCorrections)
          this.reason = "correction_limit";
        else {
          this.corrections++;
          this.checking = false;
        }
      }
    }
    if (outcome === "invalid") this.reason = "invalid_response";
    this.history.push({ ...step, revision: this.revision, outcome });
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
