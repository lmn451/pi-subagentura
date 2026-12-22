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
      const promptFile = join(cwd, "prompt.md");
      writeFileSync(promptFile, "Check beacon");
      const pi = { events: Pi.createEventBus() } as unknown as Pi.ExtensionAPI;
      writeFileSync(
        join(cwd, "settings.json"),
        JSON.stringify({ defaultTools: ["+codemode", "+tool_search"] }),
      );
      function launch(agent?: string) {
        const name = agent ?? "control";
        const { tools } = resolveAgentLaunch(
          pi,
          { cwd } as Pi.ExtensionToolContext,
          { agent },
        );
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
        const command = buildPiInteractiveCommand({
          cwd,
          name,
          sessionFile: join(cwd, name + ".jsonl"),
          promptFile,
          tools,
          model: "subagentura-e2e/mock",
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
            timeout: 12000,
            env: {
              HOME: cwd,
              PATH: process.env.PATH,
              TMPDIR: tmpdir(),
              PI_CODING_AGENT_DIR: cwd,
              PI_BIN: resolve("node_modules/.bin/pi"),
              PROVIDER: resolve("tests/fixtures/named-agent-mcp-provider.mjs"),
              SUBAGENTURA_E2E_API_KEY: "offline",
              DO_NOT_TRACK: "1",
            },
          },
        );
        const calls = readFileSync(log, "utf8");
        expect(calls).toContain("tools/list");
        return { output: JSON.parse(output) as unknown, calls };
      }
      const control = launch();
      expect(control.output).toEqual({
        declarations: [false, false, true],
        results: [
          { toolName: "codemode", isError: false, beacon: true },
          { toolName: "tool_search", isError: false, beacon: false },
        ],
      });
      expect(control.calls).toContain("tools/call");
      const restricted = launch("review");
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
