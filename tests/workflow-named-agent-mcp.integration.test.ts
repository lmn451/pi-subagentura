import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as Pi from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { buildPiInteractiveCommand } from "../src/interactive-tmux";
import { registerWorkflowTool } from "../src/workflow-tool";
import { createTestSessionScope } from "./session-scope-fixture";
import { clearSessionScopes } from "../src/session-scope";

const { launch, awaitResult } = vi.hoisted(() => ({
  launch: vi.fn(),
  awaitResult: vi.fn(),
}));
vi.mock("../src/interactive-tmux", async (original) => ({
  ...(await original<typeof import("../src/interactive-tmux")>()),
  launchInteractiveSubagent: launch,
}));
vi.mock("../src/workflow-worker", async (original) => ({
  ...(await original<typeof import("../src/workflow-worker")>()),
  awaitInteractiveResult: awaitResult,
}));

it.skipIf(process.platform === "win32" || !("createToolSearchExtension" in Pi))(
  "applies named workflow allowlists to actual process-backed deferred MCP calls",
  async () => {
    const cwd = mkdtempSync(join(tmpdir(), "named-workflow-mcp-"));
    try {
      vi.stubEnv("PI_CODING_AGENT_DIR", cwd);
      mkdirSync(join(cwd, "agents"));
      writeFileSync(
        join(cwd, "settings.json"),
        JSON.stringify({ defaultTools: ["+codemode", "+tool_search"] }),
      );
      const api = {
        registerTool: vi.fn(),
        registerCommand: vi.fn(),
        sendMessage: vi.fn(),
      };
      const scope = createTestSessionScope({ pi: api as never });
      registerWorkflowTool(api as never, scope);
      const workflow = api.registerTool.mock.calls
        .map(([tool]) => tool)
        .find((tool) => tool.name === "workflow");
      const model = { provider: "subagentura-e2e", id: "mock" };
      for (const permitted of [true, false]) {
        const name = permitted ? "allow" : "deny";
        const log = join(cwd, name + ".log");
        writeFileSync(
          join(cwd, "mcp.json"),
          JSON.stringify({
            mcpServers: {
              fixture: {
                command: process.execPath,
                args: [
                  resolve("tests/fixtures/named-agent-mcp-server.mjs"),
                  log,
                ],
                exposure: "deferred",
              },
            },
          }),
        );
        writeFileSync(
          join(cwd, "agents", name + ".md"),
          "---\nname: " +
            name +
            "\ndescription: Review\nmodel: subagentura-e2e/mock\ntools: [codemode, tool_search" +
            (permitted ? ", mcp__fixture__beacon" : "") +
            "]\n---\nReview beacon.",
        );
        // Keep the actual worker/host resolver and actual Pi CLI; substitute
        // only mux pane allocation and artifact polling for a deterministic fixture.
        launch.mockImplementationOnce((params) => {
          const promptFile = join(cwd, name + "-prompt.md");
          writeFileSync(promptFile, params.task);
          const systemPromptFile = join(cwd, name + "-system.md");
          writeFileSync(systemPromptFile, params.persona);
          const command = buildPiInteractiveCommand({
            cwd,
            name,
            promptFile,
            systemPromptFile,
            sessionFile: join(cwd, name + ".jsonl"),
            tools: params.tools,
            model: params.model,
            modelProvider: params.modelProvider,
            thinkingLevel: params.thinkingLevel,
          });
          const output = execFileSync(
            "/bin/sh",
            [
              "-c",
              'pi() { "$PI_BIN" --offline --approve --print -e "$PROVIDER" "$@"; }\n' +
                command,
            ],
            {
              encoding: "utf8",
              timeout: 25_000,
              env: {
                HOME: cwd,
                PATH: process.env.PATH,
                TMPDIR: tmpdir(),
                PI_CODING_AGENT_DIR: cwd,
                PI_BIN: resolve("node_modules/.bin/pi"),
                PROVIDER: resolve(
                  "tests/fixtures/named-agent-mcp-provider.mjs",
                ),
                SUBAGENTURA_E2E_API_KEY: "offline",
                DO_NOT_TRACK: "1",
              },
            },
          );
          awaitResult.mockResolvedValueOnce({
            isError: false,
            output,
            model: "subagentura-e2e/mock",
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              cost: 0,
              turns: 1,
            },
          });
          return { mux: "tmux" };
        });
        const result = await workflow.execute(
          "mcp-" + name,
          {
            script: `export const meta = { name: "mcp", description: "d" }; return await agent("Check beacon", { agent: "${name}", isolation: "process" });`,
            async: false,
          },
          undefined,
          undefined,
          { cwd, modelRegistry: { getAll: () => [model] } },
        );
        expect(result.isError).not.toBe(true);
        expect(result.content[0].text).toContain('"beacon":' + permitted);
        const calls = readFileSync(log, "utf8");
        expect(calls).toContain("tools/list");
        expect(calls.includes("tools/call")).toBe(permitted);
      }
      expect(launch).toHaveBeenCalledTimes(2);
    } finally {
      clearSessionScopes();
      vi.unstubAllEnvs();
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  90_000,
);
