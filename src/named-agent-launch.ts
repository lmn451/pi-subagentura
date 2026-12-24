import type {
  ExtensionAPI,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { resolveNamedAgent, type NamedAgent } from "./named-agents";

export const CAPTURE_RESPONSE_FILE = ".capture-response";

type SpawnOptions = Pick<NamedAgent, "model" | "thinkingLevel"> & {
  agent?: string;
  persona?: string;
};

type LaunchContext = Pick<ExtensionToolContext, "cwd" | "modelRegistry"> & {
  isProjectTrusted?: () => boolean;
};
function resolveNamedModel(ctx: LaunchContext, requested: string) {
  if (!requested.trim()) throw new Error("Named agent model cannot be empty.");
  const qualified = requested.includes("/");
  const matches = ctx.modelRegistry
    .getAll()
    .filter(
      ({ provider, id }) =>
        (qualified ? provider + "/" + id : id) === requested,
    );
  if (matches.length === 1) return matches[0];
  const label = JSON.stringify(requested.slice(0, 256));
  if (!matches.length)
    throw new Error(
      `Unknown model ${label}. Use list_available_models to select an exact provider/id.`,
    );
  const candidates = matches
    .map(({ provider, id }) => provider + "/" + id)
    .sort();
  throw new Error(
    `Ambiguous model ${label}. Specify one of: ${candidates.join(", ")}.`,
  );
}

export function resolveAgentLaunch(
  pi: ExtensionAPI,
  ctx: LaunchContext,
  params: SpawnOptions,
) {
  const profile =
    params.agent === undefined
      ? undefined
      : resolveNamedAgent(pi, ctx, params.agent);
  const requested = params.model ?? profile?.model;
  const resolvedModel =
    profile && requested !== undefined
      ? resolveNamedModel(ctx, requested)
      : undefined;
  return {
    resolvedModel,
    model: resolvedModel
      ? resolvedModel.provider + "/" + resolvedModel.id
      : requested,
    thinkingLevel: params.thinkingLevel ?? profile?.thinkingLevel,
    persona: profile ? undefined : params.persona,
    systemPrompt: profile
      ? [profile.systemPrompt, params.persona].filter(Boolean).join("\n\n")
      : undefined,
    tools: profile?.tools,
  };
}

export function excludeImplicitMcp(tools: string[]): boolean {
  return tools.length > 0 && !tools.some((tool) => tool.startsWith("mcp__"));
}
