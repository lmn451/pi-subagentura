import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildPiInteractiveCommand } from "../../src/interactive-tmux";
export function runMcpFixture(cwd: string, name: string, tools?: string[]) {
  const promptFile = join(cwd, "prompt.md");
  writeFileSync(promptFile, "Check beacon");
  writeFileSync(
    join(cwd, "settings.json"),
    JSON.stringify({ defaultTools: ["+codemode", "+tool_search"] }),
  );
  const log = join(cwd, name + ".log");
  writeFileSync(
    join(cwd, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        fixture: {
          command: process.execPath,
          args: [resolve("tests/fixtures/named-agent-mcp-server.mjs"), log],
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

  return { output: JSON.parse(output) as unknown, calls };
}
