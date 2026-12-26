import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
} from "@earendil-works/pi-ai";
import {
  createMockProviderConfig,
  E2E_PROVIDER,
} from "../terminal-e2e/fixtures/mock-provider.ts";

export default function (pi) {
  const base = createMockProviderConfig();
  function tool(name, args) {
    return { type: "toolCall", id: "fixture-" + name, name, arguments: args };
  }
  function text(value) {
    return { type: "text", text: value };
  }
  pi.registerProvider(E2E_PROVIDER, {
    ...base,
    models: ["mock", "worker", "reviewer"].map((id) => ({
      ...base.models[0],
      id,
      name: id,
    })),
    streamSimple(model, { messages }) {
      const prompt = getCurrentSystemPrompt(messages);
      const result = messages
        .filter((message) => message.role === "toolResult")
        .at(-1);
      let content;
      if (prompt.includes("DELIVERY_ANALYST")) {
        content = tool("structured_output", {
          value: { verdict: "PROCEED", summary: "scope" },
        });
      } else if (prompt.includes("DELIVERY_WORKER") && model.id === "worker") {
        content = result
          ? text("candidate prepared")
          : tool("bash", {
              command:
                "printf green > value.txt && git add value.txt && git commit -qm update",
            });
      } else if (
        prompt.includes("DELIVERY_REVIEWER") &&
        model.id === "reviewer"
      ) {
        content = tool("structured_output", {
          value: { verdict: "PASS", summary: "review" },
        });
      } else if (model.id === "mock" && !result) {
        content = tool("verified_delivery", { task: "change value to green" });
      } else if (model.id === "mock" && result) {
        content = text(
          result.content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("\n"),
        );
      } else {
        content = text("unexpected model");
      }
      const stream = createAssistantMessageEventStream();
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
        stopReason: content.type === "toolCall" ? "toolUse" : "stop",
        timestamp: Date.now(),
      };
      stream.push({ type: "start", partial: { ...message, content: [] } });
      stream.push({ type: "done", reason: message.stopReason, message });
      stream.end(message);
      return stream;
    },
  });
}
