import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { createCodemodeExtension } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import registerExtension from "../src/subagent";
import {
  createPiSessionHarness,
  withIsolatedPiRuntime,
} from "./helpers/pi-session-harness";

it.each([
  ["orchestrator", "# Orchestrator System Prompt"],
  ["orchestratorv2", "# Orchestratorv2 Thin Router System Prompt"],
])("preserves first-turn tool discovery with --%s", async (flag, heading) => {
  await withIsolatedPiRuntime(async ({ cwd }) => {
    const harness = await createPiSessionHarness(cwd, {
      extensionFlags: { [flag]: true },
      includeTools: true,
      inlineExtensions: [
        registerExtension,
        createCodemodeExtension({ mode: "only" }),
      ],
    });
    try {
      harness.session.setActiveToolsByName([
        "codemode",
        "list_available_models",
      ]);
      const running = harness.session.prompt("What tools can I use?");
      await vi.waitFor(() => expect(harness.contexts).toHaveLength(1));
      harness.completeNext();
      await running;

      const { messages } = harness.contexts[0]!;
      const prompt = getCurrentSystemPrompt(messages);
      expect(prompt).toContain(heading);
      const tools = getCurrentTools(messages);
      expect(tools.map((tool) => tool.name)).toEqual(["codemode"]);
      // Before Pi 1.9 the codemode tool itself contained the discovery list.
      const discovery =
        prompt.match(/<codemode>([\s\S]*?)<\/codemode>/)?.[1] ??
        tools[0]!.description;
      expect(discovery).toContain("list_available_models");
    } finally {
      harness.dispose();
    }
  });
});
