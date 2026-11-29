import { Container, Text } from "@earendil-works/pi-tui";
import type {
  ExtensionAPI,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { debugLog } from "./helpers";
import { withOperationTelemetry } from "./telemetry-operations";

export const TOOL_DEFAULT_GUIDANCE =
  "Treat documented defaults as reasonable defaults. Override them only when the user explicitly asks.";

export const DELEGATION_MODEL_GUIDANCE = [
  "Before each spawn, check the conversation for an explicit user provider or model choice that applies to this child.",
  "If the user chose a model, pass it in the model field as provider/model. For an unqualified model, use the explicitly requested provider, or otherwise the current/parent provider. If the user chose only a provider, resolve a model for that provider or clarify; never use another provider. Keep the documented default only when no explicit choice applies.",
  "If the requested choice cannot be used, report the blocker and do not launch with a fallback. For an explicit choice, tell the child to check its active provider and model before starting work if it has runtime evidence, and to stop and report a mismatch.",
  "After launch, verify the effective provider and model from launch or runtime metadata, not the requested arguments or an echo of the handoff. If the launch response lacks that evidence, check the child runtime or ask the child to report its active provider and model from runtime metadata. If you cannot verify both, report the launch as unverified.",
  "If the effective provider or model differs from the request, stop the mismatched work using the documented controls, do not rely on its results, and report the mismatch. Correct the launch with the requested choice if possible. Do not silently substitute another provider or model.",
];

export function registerToolWithDefaultGuidance<
  TParams extends TSchema,
  TDetails = unknown,
  TState = unknown,
>(pi: ExtensionAPI, tool: ToolDefinition<TParams, TDetails, TState>): void {
  const executeWithTelemetry = withOperationTelemetry(
    pi,
    "tool",
    tool.name,
    tool.execute,
    2,
  );
  pi.registerTool({
    ...tool,
    description: `${tool.description}\n${TOOL_DEFAULT_GUIDANCE}`,
    execute(toolCallId, args, signal, onUpdate, ctx) {
      debugLog("info", "extension_tool_call", { toolName: tool.name, args });
      return executeWithTelemetry(toolCallId, args, signal, onUpdate, ctx);
    },
    renderCall(args, theme, context) {
      const summary =
        tool.renderCall?.(args, theme, context) ??
        new Text(theme.fg("toolTitle", theme.bold(tool.label)), 0, 0);
      if (!context?.expanded) return summary;

      let parameters: string;
      try {
        parameters = JSON.stringify(args, null, 2) ?? "{}";
      } catch {
        parameters = "[parameters unavailable]";
      }

      const component = new Container();
      component.addChild(summary);
      component.addChild(new Text(theme.fg("muted", "Parameters:"), 0, 0));
      component.addChild(new Text(theme.fg("toolOutput", parameters), 0, 0));
      return component;
    },
  });
}
