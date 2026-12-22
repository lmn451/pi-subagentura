import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Pi from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import * as interactive from "../src/interactive-tmux";
import * as worker from "../src/workflow-worker";
import { registerWorkflowTool } from "../src/workflow-tool";
import { createTestSessionScope } from "./session-scope-fixture";
import { runMcpFixture } from "./helpers/named-agent-mcp";
import { resolveAgentLaunch } from "../src/named-agent-launch";

it.skipIf(process.platform === "win32" || !("createToolSearchExtension" in Pi))(
  "blocks deferred MCP discovery and codemode calls in a named Pi launch",
  () => {
    const cwd = mkdtempSync(join(tmpdir(), "named-mcp-"));
    try {
      vi.stubEnv("PI_CODING_AGENT_DIR", cwd);
      mkdirSync(join(cwd, "agents"));
      writeFileSync(
        join(cwd, "agents/review.md"),
        "---\nname: review\ndescription: Review files\ntools: codemode, tool_search\n---\nReview files.",
      );
      const pi = { events: Pi.createEventBus() } as unknown as Pi.ExtensionAPI;
      function launch(agent?: string) {
        const name = agent ?? "control";
        const { tools } = resolveAgentLaunch(
          pi,
          { cwd } as Pi.ExtensionToolContext,
          { agent },
        );
        return runMcpFixture(cwd, name, tools);
      }
      const control = launch();
      expect(control.calls).toContain("tools/list");
      expect(control.output).toEqual({
        declarations: [false, false, true],
        results: [
          { toolName: "codemode", isError: false, beacon: true },
          { toolName: "tool_search", isError: false, beacon: false },
        ],
      });
      expect(control.calls).toContain("tools/call");
      const restricted = launch("review");
      expect(restricted.calls).toContain("tools/list");
      expect(restricted.output).toEqual({
        declarations: [false, false, false],
        results: [
          { toolName: "codemode", isError: true, beacon: false },
          { toolName: "tool_search", isError: false, beacon: false },
        ],
      });
      expect(restricted.calls).not.toContain("tools/call");
    } finally {
      vi.unstubAllEnvs();
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  30000,
);

it
  .skipIf(process.platform === "win32" || !("createToolSearchExtension" in Pi))
  .each([true, false])(
  "applies inherited workflow profile to deferred MCP (permitted: %s)",
  async (allowed) => {
    const cwd = mkdtempSync(join(tmpdir(), "workflow-mcp-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", cwd);
    try {
      mkdirSync(join(cwd, "agents"));
      writeFileSync(
        join(cwd, "agents/reviewer.md"),
        "---\nname: reviewer\ndescription: Review\ntools: codemode, tool_search" +
          (allowed ? ", mcp__fixture__beacon" : "") +
          "\n---\nReview.",
      );
      const pi = {
        registerTool: vi.fn(),
        registerCommand: vi.fn(),
        sendMessage: vi.fn(),
        sendUserMessage: vi.fn(),
      };
      registerWorkflowTool(
        pi as never,
        createTestSessionScope({ pi: pi as never }),
      );
      const workflow = pi.registerTool.mock.calls
        .map(([tool]) => tool)
        .find((tool) => tool.name === "workflow");
      const script = `export const meta = { name: "mcp", description: "d" };
        class Options {
          get agent() { return "reviewer"; }
          isolation = "process";
        }
        return await agent("Check beacon", new Options());`;
      const launch = vi
        .spyOn(interactive, "launchInteractiveSubagent")
        .mockResolvedValue({ mux: "tmux" } as never);
      let result: ReturnType<typeof runMcpFixture> | undefined;
      vi.spyOn(worker, "awaitInteractiveResult").mockImplementation(
        async () => {
          const { tools } = launch.mock.calls[0]![0];
          result = runMcpFixture(cwd, "reviewer", tools);
          return {
            output: JSON.stringify(result),
            isError: false,
            model: "subagentura-e2e/mock",
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              cost: 0,
              turns: 1,
            },
          };
        },
      );
      const response = await workflow.execute(
        "call-mcp",
        { script, async: false },
        undefined,
        vi.fn(),
        { cwd, modelRegistry: { getAll: () => [] } },
      );
      expect(launch).toHaveBeenCalledOnce();
      expect(launch.mock.calls[0]![0].tools).toBeDefined();
      expect(response.isError).not.toBe(true);
      expect(result?.calls).toContain("tools/list");
      expect(result?.calls.includes("tools/call")).toBe(allowed);
      expect(result?.output).toMatchObject({
        results: [
          { toolName: "codemode", isError: !allowed, beacon: allowed },
          { toolName: "tool_search", isError: false },
        ],
      });
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  30000,
);
