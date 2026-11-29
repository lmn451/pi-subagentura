import type { Api, Model } from "@earendil-works/pi-ai";
import {
  getBuiltinModel,
  type BuiltinProvider,
} from "@earendil-works/pi-ai/providers/all";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";

interface ModelChoice {
  model?: unknown;
  inheritModel?: unknown;
}

function validIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.trim() === value &&
    !/[\x00-\x1f\x7f]/.test(value)
  );
}

export function formatModelIdentity(model: {
  provider: string;
  id: string;
}): string {
  return `${model.provider}/${model.id}`;
}

export function resolveLaunchModel(
  choice: ModelChoice,
  caller: Model<Api> | undefined,
  registry?: Pick<ModelRegistry, "find">,
): Model<Api> | undefined {
  const { model, inheritModel } = choice;
  if (model === undefined && inheritModel === undefined) return undefined;
  if (model === undefined && inheritModel === true) {
    if (
      !caller ||
      !validIdentifier(caller.provider) ||
      !validIdentifier(caller.id)
    ) {
      throw new Error(
        "Cannot inherit a model: the calling session has no model.",
      );
    }
    return caller;
  }
  if (!validIdentifier(model) || inheritModel !== undefined) {
    throw new Error(
      'Use either model: "provider/exact-id" or inheritModel: true, not both.',
    );
  }

  const separator = model.indexOf("/");
  const provider = separator < 0 ? caller?.provider : model.slice(0, separator);
  const id = model.slice(separator + 1);
  if (!validIdentifier(provider) || !validIdentifier(id)) {
    throw new Error(
      "Use an exact provider/model ID. A bare ID requires a caller provider.",
    );
  }
  const selected = registry
    ? registry.find(provider, id)
    : getBuiltinModel(provider as BuiltinProvider, id as never);
  if (selected?.provider === provider && selected.id === id) return selected;
  if (caller?.provider === provider && caller.id === id) return caller;
  throw new Error(
    `Unknown exact model ${JSON.stringify(`${provider}/${id}`)}. Use list_available_models to find a configured model.`,
  );
}

export function assistantModelIdentity(message: unknown): string | undefined {
  if (typeof message !== "object" || message === null) return undefined;
  const { role, provider, model, stopReason } = message as Record<
    string,
    unknown
  >;
  if (
    role !== "assistant" ||
    stopReason === "error" ||
    stopReason === "aborted"
  ) {
    return undefined;
  }
  if (validIdentifier(provider) && validIdentifier(model)) {
    return formatModelIdentity({ provider, id: model });
  }
  return undefined;
}
