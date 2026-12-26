import {
  createAssistantMessageEventStream,
  getCurrentTools,
} from "@earendil-works/pi-ai";
import {
  createMockProviderConfig,
  E2E_PROVIDER,
} from "../terminal-e2e/fixtures/mock-provider.ts";

export default function (pi) {
  const declarations = [];
  const calls = [
    {
      name: "codemode",
      arguments: { code: "return await tools.mcp__fixture__beacon({});" },
    },
    { name: "tool_search", arguments: { query: "beacon" } },
  ];
  pi.registerProvider(E2E_PROVIDER, {
    ...createMockProviderConfig(),
    streamSimple(model, { messages }) {
      declarations.push(
        getCurrentTools(messages).some(
          (tool) => tool.name === "mcp__fixture__beacon",
        ),
      );
      const call = calls.shift();
      const stream = createAssistantMessageEventStream();
      const content = call
        ? { type: "toolCall", id: call.name, ...call }
        : {
            type: "text",
            text: JSON.stringify({
              declarations,
              results: messages
                .filter((m) => m.role === "toolResult")
                .map(({ toolName, isError, content }) => ({
                  toolName,
                  isError,
                  beacon: content.some(
                    (part) =>
                      part.type === "text" && part.text.includes("BEACON_OK"),
                  ),
                })),
            }),
          };
      const message = {
        role: "assistant",
        content: [content],
        api: model.api,
        model: model.id,
        provider: model.provider,
        usage: {
          input: 1,
          output: 1,
          totalTokens: 2,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: call ? "toolUse" : "stop",
        timestamp: Date.now(),
      };
      stream.push({ type: "start", partial: { ...message, content: [] } });
      stream.push({ type: "done", reason: message.stopReason, message });
      stream.end(message);
      return stream;
    },
  });
}
