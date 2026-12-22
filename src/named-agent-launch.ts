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

export function resolveAgentLaunch(
  pi: ExtensionAPI,
  ctx: ExtensionToolContext,
  params: SpawnOptions,
) {
  const profile =
    params.agent === undefined
      ? undefined
      : resolveNamedAgent(pi, ctx, params.agent);
  const model = profile?.model;
  const provider =
    model && !model.includes("/") ? ctx.model?.provider : undefined;
  return {
    model: params.model ?? (provider ? `${provider}/${model}` : model),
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
