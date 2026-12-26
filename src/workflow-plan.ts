import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { MAX_TOTAL_AGENTS, type WorkflowMeta } from "./workflow-core";

const exact = { additionalProperties: false };
const identifier = Type.String({
  pattern: "^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$",
});
const text = Type.String({ pattern: "\\S", maxLength: 256 });
const task = Type.Object(
  {
    id: identifier,
    prompt: Type.String({ pattern: "\\S", maxLength: 65536 }),
    isolation: Type.Union([
      Type.Literal("in-process"),
      Type.Literal("process"),
    ]),
    label: Type.Optional(text),
    model: Type.Optional(text),
  },
  exact,
);
export const WorkflowPhaseSchema = Type.Object(
  {
    title: text,
    mode: Type.Union([Type.Literal("sequence"), Type.Literal("parallel")]),
    tasks: Type.Array(task, { minItems: 1, maxItems: MAX_TOTAL_AGENTS }),
  },
  exact,
);
export const WorkflowPlanSchema = Type.Object(
  {
    name: identifier,
    phases: Type.Array(WorkflowPhaseSchema, {
      minItems: 1,
      maxItems: MAX_TOTAL_AGENTS,
    }),
  },
  {
    ...exact,
    description:
      "Named plan with ordered sequence or parallel phases. Requires checkpointId. Task IDs must be unique across the plan.",
  },
);
export type WorkflowPlan = Static<typeof WorkflowPlanSchema>;
export type PlanTask = Static<typeof task>;

// Normalize property order before hashing. Never interpolate task content into code.
export function validateWorkflowPlan(value: unknown): WorkflowPlan {
  if (!Value.Check(WorkflowPlanSchema, value))
    throw new Error(
      "Invalid workflow plan. Supply a name and nonempty phases with title, mode and tasks. Each task needs id, prompt and isolation.",
    );
  const ids = new Set<string>();
  let bytes = 0;
  return {
    name: value.name,
    phases: value.phases.map(({ title, mode, tasks }) => ({
      title,
      mode,
      tasks: tasks.map(({ id, prompt, isolation, label, model }) => {
        if (ids.has(id)) throw new Error("Duplicate workflow task ID: " + id);
        ids.add(id);
        if (ids.size > MAX_TOTAL_AGENTS)
          throw new Error("Workflow plan exceeds the task limit.");
        bytes += Buffer.byteLength(prompt);
        if (bytes > 1024 * 1024)
          throw new Error("Workflow plan prompts exceed 1 MiB.");
        return {
          id,
          prompt,
          isolation,
          ...(label !== undefined ? { label } : {}),
          ...(model !== undefined ? { model } : {}),
        };
      }),
    })),
  };
}
export function planMeta(plan: WorkflowPlan): WorkflowMeta {
  return {
    name: plan.name,
    description: "Declarative workflow plan",
    phases: plan.phases.map(({ title }) => ({ title })),
  };
}

export async function schedulePlan(
  plan: WorkflowPlan,
  enter: (title: string) => void,
  run: (task: PlanTask, title: string) => Promise<string>,
) {
  const results: { id: string; output: string }[] = [];
  for (const phase of plan.phases) {
    enter(phase.title);
    const execute = async (task: PlanTask) => ({
      id: task.id,
      output: await run(task, phase.title),
    });
    if (phase.mode === "sequence") {
      for (const task of phase.tasks) results.push(await execute(task));
    } else {
      const settled = await Promise.allSettled(phase.tasks.map(execute));
      for (const item of settled) {
        if (item.status === "rejected") throw item.reason;
        results.push(item.value);
      }
    }
  }
  return results;
}
