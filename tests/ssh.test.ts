import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { createTestSessionScope } from "./session-scope-fixture";
import { rehydrateInteractiveSubagents } from "../src/rehydrate";
import { registerInteractiveSubagentTools } from "../src/tools/interactive";
import { commandExists } from "../src/multiplexer-contracts";
import {
  getInteractivePaneLiveness,
  getInteractivePaneLivenessAsync,
  getInteractivePaneLivenessDiagnosticAsync,
} from "../src/interactive-tmux";

it.skipIf(!commandExists("tmux"))("recovers SSH", async () => {
  const cwd = fs.mkdtempSync(tmpdir() + "/ssh'");
  const file = (name: string, text: string) =>
    fs.writeFileSync(`${cwd}/${name}`, "#!/bin/sh\n" + text, { mode: 0o700 });
  const scope = createTestSessionScope({
    sessionManager: { getSessionId: () => "p" },
  });
  const tools = new Map();
  scope.pi.registerTool = (t) => tools.set(t.name, t);
  registerInteractiveSubagentTools(scope.pi, scope);
  const run = (t: string, p: object) =>
    tools.get(t).execute(t, p, null, null, {
      ...scope,
      cwd,
      hasUI: true,
      ui: { confirm: async () => true },
    });
  const launch = (host: string) =>
    run("subagent_interactive", { host, cwd, task: "' $(false)" });
  try {
    vi.stubEnv("HOME", cwd);
    vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", cwd);
    vi.stubEnv("PATH", cwd + ":" + process.env.PATH);
    file("ssh", 'test "$3" = dev || exit 255; sh -c "$4"; exit 255');
    file(
      "pi",
      'echo ok > "$ARTIFACT_DIR/output.md"; "$ARTIFACT_DIR/cli.mjs" done 0; sleep 12',
    );
    expect((await launch("-x")).isError).toBe(true);
    expect((await launch("dev")).isError).toBe(true);
    scope.interactiveStates.clear();
    rehydrateInteractiveSubagents(cwd, "p", [], scope);
    const [s] = scope.interactiveStates.values();
    expect(s.attachCommand).toBe(
      `ssh -t -- dev tmux -L pi-${s.id} attach -t pi-${s.id}`,
    );
    expect(await getInteractivePaneLivenessDiagnosticAsync(s)).toEqual({
      liveness: "unknown",
    });
    file("ssh", 'exec sh -c "$4"');
    const marker = `${cwd}/.pi/ssh/${s.id}/.parent-session-id`;
    fs.writeFileSync(marker, "peer");
    expect(await getInteractivePaneLivenessAsync(s)).toBe("unknown");
    fs.writeFileSync(marker, "p");
    expect(await getInteractivePaneLivenessAsync(s)).toBe("alive");
    expect(getInteractivePaneLiveness(s)).toBe("alive");
    const sent = await run("send_interactive_subagent_message", {
      id: s.id,
      message: "'",
    });
    expect(sent.details.status).toBe("sent");
    file("ssh", 'sh -c "$4"; exit 255');
    await expect(
      run("cancel_interactive_subagent", { jobId: s.id }),
    ).rejects.toThrow(/SSH/);
    file("ssh", 'exec sh -c "$4"');
    expect(await getInteractivePaneLivenessAsync(s)).toBe("dead");
    expect(fs.readdirSync(s.artifactDir + "/outputs")).toHaveLength(1);
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
