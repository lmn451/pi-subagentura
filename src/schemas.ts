import { Type } from "typebox";
import { MAX_LOCAL_SPLIT_PARTS } from "./split-dispatch";
import {
  MAX_ORCHESTRATOR_ROUTING_ALIASES,
  MAX_ORCHESTRATOR_ROUTING_ALIAS_BYTES,
  MAX_ORCHESTRATOR_ROUTING_DESCRIPTION_BYTES,
} from "./orchestrator-routing";

const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export const MAX_INTERACTIVE_CONTEXT_BYTES = 64 * 1024;

function thinkingLevelSchema(description: string) {
  // Keep the flat enum shape while retaining TypeBox's static type across Pi SDK versions.
  return Type.Unsafe<(typeof THINKING_LEVELS)[number]>({
    type: "string",
    enum: [...THINKING_LEVELS],
    description,
  });
}

const agentProfile = Type.Optional(
  Type.String({
    minLength: 1,
    maxLength: 128,
    description:
      "Named agent profile. Its instructions precede persona. Explicit model and thinkingLevel override profile defaults. Named agents require an exact registered provider/id or a unique bare ID.",
  }),
);

export const BaseParams = Type.Object(
  {
    agent: agentProfile,
    task: Type.String({ description: "Task to delegate to the sub-agent" }),
    persona: Type.Optional(
      Type.String({
        description:
          "Optional persona / system prompt (e.g. 'You are a senior TypeScript reviewer')",
      }),
    ),
    model: Type.Optional(
      Type.String({
        description:
          "Optional model override. By default, prefer the current/parent provider and model. " +
          "Honor any provider or model explicitly requested by the user. " +
          "If a requested model omits its provider, qualify it with the current/parent provider " +
          "unless the user explicitly requested another provider. " +
          "For example, 'anthropic/claude-sonnet-4-5'.",
      }),
    ),
    thinkingLevel: Type.Optional(
      thinkingLevelSchema(
        'Thinking/reasoning level. Default: from settings, else "medium". Higher levels use more tokens. Clamped to model capabilities automatically.',
      ),
    ),
    cwd: Type.Optional(
      Type.String({
        description: "Working directory (default: current cwd)",
      }),
    ),
    async: Type.Optional(
      Type.Boolean({
        description:
          "Run subagent in background. DEFAULT: true — fan-out and long-running work must not block the parent turn. Returns a jobId immediately; coordinated completion publishes a TUI-only notice and later resumes the parent with a compact retrieval reference. Pass async: false for one short, focused task whose answer you need inline; use a small number of focused async reviewers for broad work. A returned jobId is accepted background work: running or delayed is normal, not evidence of a hang. Do not cancel unfinished work merely to finalize or reclaim context; use an explicit group when a final synthesis depends on several reviewers. Yield the spawning turn to seal the group; report pending jobIds in provisional updates rather than cancelling reviewers to finalize.",
      }),
    ),
    completionPolicy: Type.Optional(
      Type.Union([Type.Literal("each"), Type.Literal("group")], {
        description:
          'Completion coordination policy for background work. "each" resumes the parent for ready independent work (coalesced while busy). "group" waits for every explicitly registered member sharing completionGroupId after the spawning parent turn settles. Defaults to "each"; sync sub-agent calls reject completionPolicy/completionGroupId.',
      }),
    ),
    completionGroupId: Type.Optional(
      Type.String({
        maxLength: 128,
        pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]*$",
        description:
          'Required with completionPolicy="group". Explicit identifier shared by related jobs. Safe 1–128 character IDs only; at most 32 members per group and 512 groups per parent session.',
      }),
    ),
    maxAge: Type.Optional(
      Type.Integer({
        minimum: 0,
        maximum: 2_147_483_647,
        description:
          "Optional TTL in milliseconds for completed job retention. Omitted or 0 keeps results indefinitely; positive values expire uncollected coordinated results only after collection and expire other completed results after the TTL.",
      }),
    ),
  },
  { additionalProperties: false },
);

export const StatusParams = Type.Object({
  jobId: Type.String({
    description:
      "Job ID returned by async subagent_with_context or subagent_isolated spawn",
  }),
});

export const ResultParams = Type.Object({
  jobId: Type.String({
    description:
      "Job ID returned by async subagent_with_context or subagent_isolated spawn",
  }),
  wait: Type.Optional(
    Type.Boolean({
      description:
        "Explicitly wait for a running job when the user asks or when a bounded final synthesis depends on that specific result. Otherwise running jobs return immediately and continue in the background. A timeout stops only this wait and does not cancel the job.",
    }),
  ),
  timeoutMs: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 300_000,
      description:
        "Maximum explicit wait in milliseconds. Defaults to 30000. A timeout does not cancel the job.",
    }),
  ),
});

export const CancelParams = Type.Object({
  jobId: Type.String({
    description:
      "Job ID returned by async subagent_with_context or subagent_isolated spawn",
  }),
});

export const SplitHandoffFields = {
  splitPlan: Type.Optional(
    Type.Array(
      Type.String({
        minLength: 1,
        maxLength: MAX_ORCHESTRATOR_ROUTING_DESCRIPTION_BYTES,
      }),
      {
        minItems: 1,
        maxItems: MAX_LOCAL_SPLIT_PARTS,
        uniqueItems: true,
        description:
          "Only for a split parent without a routing advisor. List all independent responsibilities before dispatch. Use one entry only for indivisible work.",
      },
    ),
  ),
  explicitTarget: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 256,
      description:
        "Only for a user-selected child or explicit new-child request in split mode: short exact quote of that instruction from the current user. Never quote private material.",
    }),
  ),
};

const InteractiveSpawnFields = Type.Object({
  host: Type.Optional(
    Type.String({
      pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$",
      description: "SSH alias; set absolute remote cwd.",
    }),
  ),
  ...SplitHandoffFields,
  agent: agentProfile,
  name: Type.Optional(
    Type.String({
      description:
        "Display name for the sub-agent session. Defaults to the agent profile name or a task preview.",
    }),
  ),
  task: Type.String({
    description: "Task to start in the interactive sub-agent",
  }),
  persona: Type.Optional(
    Type.String({
      description:
        "Optional persona / system prompt appended to the child Pi session",
    }),
  ),
  model: Type.Optional(
    Type.String({
      description:
        "Optional model override for the child Pi process. By default, prefer the current/parent provider and model. " +
        "Honor any provider or model explicitly requested by the user. " +
        "If a requested model omits its provider, qualify it with the current/parent provider " +
        "unless the user explicitly requested another provider. " +
        "For example, 'anthropic/claude-sonnet-4-5'.",
    }),
  ),
  thinkingLevel: Type.Optional(
    thinkingLevelSchema(
      'Thinking/reasoning level for the child Pi process. Default: from settings, else "medium". Clamped to model capabilities.',
    ),
  ),
  cwd: Type.Optional(
    Type.String({ description: "Working directory for the child Pi process" }),
  ),
  routingDescription: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: MAX_ORCHESTRATOR_ROUTING_DESCRIPTION_BYTES,
      description:
        "Initial responsibility persisted for Orchestratorv2. In split mode use the exact assessed or planned leaf description.",
    }),
  ),
  routingAliases: Type.Optional(
    Type.Array(
      Type.String({
        minLength: 1,
        maxLength: MAX_ORCHESTRATOR_ROUTING_ALIAS_BYTES,
      }),
      {
        maxItems: MAX_ORCHESTRATOR_ROUTING_ALIASES,
        description:
          "Optional exact aliases persisted with the initial Orchestratorv2 routing description. Requires routingDescription.",
      },
    ),
  ),
  background: Type.Optional(
    Type.Boolean({
      description:
        "Spawn the sub-agent in a detached named window (hidden from your mux layout) instead of a visible horizontal split. Default true. Pass background: false for a side-by-side split you can watch in real time.",
    }),
  ),
  completionPolicy: Type.Optional(
    Type.Union([Type.Literal("each"), Type.Literal("group")], {
      description:
        'Completion coordination policy for background work. "each" resumes the parent for ready independent work (coalesced while busy). "group" waits for every explicitly registered member sharing completionGroupId after the spawning parent turn settles. Defaults to "each"; sync sub-agent calls reject completionPolicy/completionGroupId.',
    }),
  ),
  completionGroupId: Type.Optional(
    Type.String({
      maxLength: 128,
      pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]*$",
      description:
        'Required with completionPolicy="group". Explicit identifier shared by related agents. Safe 1–128 character IDs only; at most 32 members per group and 512 groups per parent session.',
    }),
  ),
  mux: Type.Optional(
    Type.Union(
      [
        Type.Literal("auto"),
        Type.Literal("tmux"),
        Type.Literal("zellij"),
        Type.Literal("herdr"),
        Type.Literal("rex"),
        Type.Literal("wezterm"),
        Type.Literal("herdr-core"),
        Type.Literal("cmux"),
        Type.Literal("kitty"),
      ],
      {
        description:
          'Which multiplexer backend to use. Omit for "auto": Pi verifies the current pane, terminal, or block through live process ancestry or TTY evidence. Conflicting or unverified host context fails closed. Detached tmux is the fallback only when no host context is recognized. An explicit value overrides auto detection but retains that backend’s launch requirements.',
      },
    ),
  ),
});
Object.assign(InteractiveSpawnFields, {
  dependentRequired: { routingAliases: ["routingDescription"] },
});

const InteractiveContextMode = Type.Union([
  Type.Object(
    {
      includeContext: Type.Literal(true, {
        description:
          "Serialize the full parent conversation branch into the initial child prompt.",
      }),
    },
    { not: { required: ["context"] } },
  ),
  Type.Object({
    includeContext: Type.Literal(false, {
      description:
        "Keep the child independent unless an explicit context handoff is supplied.",
    }),
    context: Type.Optional(
      Type.String({
        maxLength: MAX_INTERACTIVE_CONTEXT_BYTES,
        description:
          "Explicit handoff/context passed directly to the initial child prompt.",
      }),
    ),
  }),
  Type.Object(
    {},
    {
      description:
        "Legacy default with neither parent-branch nor explicit context fields.",
      not: {
        anyOf: [{ required: ["includeContext"] }, { required: ["context"] }],
      },
    },
  ),
]);

const InteractiveProviderFields = Type.Object({
  ...InteractiveSpawnFields.properties,
  includeContext: Type.Optional(
    Type.Boolean({
      description:
        "Whether to serialize the parent branch. False permits an explicit context handoff; true forbids one.",
    }),
  ),
  context: Type.Optional(
    Type.String({
      maxLength: MAX_INTERACTIVE_CONTEXT_BYTES,
      description:
        "Explicit handoff/context, permitted only when includeContext is false.",
    }),
  ),
});

function exposeProviderObjectShape<T extends object>(
  validationSchema: T,
  providerShape: typeof InteractiveProviderFields,
): T {
  // The Anthropic adapter projects only these top-level keywords.
  // Keep allOf/anyOf on the returned schema so TypeBox validation stays strict.
  return {
    ...validationSchema,
    type: providerShape.type,
    properties: providerShape.properties,
    required: providerShape.required,
  };
}

export const InteractiveParams = exposeProviderObjectShape(
  Type.Intersect([InteractiveSpawnFields, InteractiveContextMode], {
    unevaluatedProperties: false,
  }),
  InteractiveProviderFields,
);
