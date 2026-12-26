import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWorkflow, type WorkflowAgentRunner } from "../src/workflow";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("trusted one-call delivery extension", () => {
  it.runIf(process.platform === "win32")(
    "refuses checks without process group support",
    async () => {
      const { inspectCandidate } = await import(
        join(process.cwd(), "examples/workflows/delivery/verify.mjs")
      );
      expect(() => inspectCandidate(process.cwd())).toThrow(
        "POSIX process groups",
      );
    },
  );
  it.skipIf(process.platform === "win32")(
    "stops the whole verification group before a late write and permits a clean retry",
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), "delivery-late-"));
      dirs.push(cwd);
      execFileSync("git", ["init", "-q"], { cwd });
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "commit",
          "--allow-empty",
          "-qm",
          "initial",
        ],
        { cwd },
      );
      const { verifyCandidate, inspectCandidate } = await import(
        join(process.cwd(), "examples/workflows/delivery/verify.mjs")
      );
      const child = `process.on('SIGTERM',()=>{});setTimeout(()=>require('node:fs').writeFileSync('late-child','bad'),1500)`;
      const parent = `process.on('SIGTERM',()=>{});require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(child)}],{stdio:'ignore'});setTimeout(()=>require('node:fs').writeFileSync('late-parent','bad'),1500)`;
      const receipt = await verifyCandidate(
        cwd,
        process.execPath,
        ["-e", parent],
        undefined,
        800,
      );
      expect(receipt.status).toBe("unconfirmed");
      await new Promise((resolve) => setTimeout(resolve, 1800));
      for (const file of ["late-parent", "late-child"])
        expect(existsSync(join(cwd, file))).toBe(false);
      expect(
        (
          await verifyCandidate(cwd, process.execPath, [
            "-e",
            "process.exit(0)",
          ])
        ).status,
      ).toBe("finished");
      mkdirSync(join(cwd, ".git", "delivery-verification.lock"));
      expect(inspectCandidate(cwd).clean).toBe(false);
      expect(
        (
          await verifyCandidate(cwd, process.execPath, [
            "-e",
            "process.exit(0)",
          ])
        ).status,
      ).toBe("unconfirmed");
    },
    15000,
  );

  it.skipIf(process.platform === "win32")(
    "does not certify a timed-out check with a successful SIGTERM handler",
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), "delivery-timeout-"));
      dirs.push(cwd);
      execFileSync("git", ["init", "-q"], { cwd });
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "commit",
          "--allow-empty",
          "-qm",
          "initial",
        ],
        { cwd },
      );
      const { verifyCandidate } = await import(
        join(process.cwd(), "examples/workflows/delivery/verify.mjs")
      );
      const receipt = await verifyCandidate(
        cwd,
        process.execPath,
        [
          "-e",
          "process.on('SIGTERM',()=>process.exit(0));setTimeout(()=>process.exit(0),2000)",
        ],
        undefined,
        1000,
      );
      expect(receipt).toMatchObject({ status: "unconfirmed", exitCode: null });
    },
  );

  it
    .skipIf(process.platform === "win32")
    .each([
      "green",
      "red",
      "fix",
      "failed-fix",
      "blocked",
      "same-model",
      "rollback",
      "changed-failing-review",
      "changed-review",
      "null-review",
    ])(
    "executes %s without a model-supplied verification receipt",
    async (scenario) => {
      const cwd = mkdtempSync(join(tmpdir(), "delivery-driver-"));
      const configDir = mkdtempSync(join(tmpdir(), "delivery-config-"));
      dirs.push(cwd, configDir);
      const configPath = join(configDir, "config.json");
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
      git("init", "-q");
      git("config", "user.name", "Fixture");
      git("config", "user.email", "fixture@example.invalid");
      const commit = (value: string) => {
        writeFileSync(join(cwd, "value"), value);
        git("add", "value");
        git("commit", "-qm", value);
      };
      commit("initial");
      writeFileSync(
        configPath,
        JSON.stringify({
          cwd,
          workerModel: "a/worker",
          reviewerModel: scenario === "same-model" ? "a/worker" : "b/reviewer",
          check: [
            process.execPath,
            "-e",
            "process.exit(require('node:fs').readFileSync('value','utf8')==='red'?1:0)",
          ],
        }),
      );
      const extension = (
        await import(
          join(process.cwd(), "examples/workflows/delivery/extension.mjs")
        )
      ).default;
      let registeredTool: any;
      let sessionStart: any;
      extension({
        registerFlag() {},
        getFlag: () => configPath,
        on: (_event: string, fn: unknown) => {
          sessionStart = fn;
        },
        registerTool: (tool: unknown) => {
          registeredTool = tool;
        },
      });
      const agentCalls: { agent?: string; model?: string }[] = [];
      const stages: any[] = [];
      let reviews = 0;
      let workers = 0;
      const runner: WorkflowAgentRunner = async ({ agent, model }) => {
        agentCalls.push({ agent, model });
        let output: unknown;
        if (agent === "analyst")
          output = {
            verdict: scenario === "blocked" ? "BLOCK" : "PROCEED",
            summary: "scope",
          };
        else if (agent === "worker") {
          workers++;
          if (workers === 2 && scenario === "rollback")
            git("switch", "--detach", "HEAD^");
          else if (workers === 1 || scenario !== "changed-failing-review")
            commit(
              scenario === "red" || (scenario === "failed-fix" && workers === 2)
                ? "red"
                : workers === 1
                  ? "green"
                  : "fixed",
            );
          output = "implemented";
        } else {
          reviews++;
          if (scenario === "null-review")
            return {
              isError: true,
              output: "",
              errorMessage: "review unavailable",
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                cost: 0,
                turns: 1,
              },
            };
          if (
            scenario === "changed-review" ||
            (scenario === "changed-failing-review" && reviews === 1)
          )
            commit("unexpected");
          output = {
            verdict:
              [
                "fix",
                "failed-fix",
                "rollback",
                "changed-failing-review",
              ].includes(scenario) && reviews === 1
                ? "FAIL"
                : "PASS",
            summary: "reviewed",
          };
        }
        return {
          isError: false,
          output: typeof output === "string" ? output : JSON.stringify(output),
          model,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            cost: 0,
            turns: 1,
          },
        };
      };
      const ctx = {
        cwd,
        isProjectTrusted: () => true,
        modelRegistry: {
          getAll: () => [
            { provider: "a", id: "worker" },
            { provider: "b", id: "reviewer" },
          ],
        },
        executeTool: async (name: string, options: any) => {
          expect(name).toBe("workflow");
          expect(options.async).toBe(false);
          stages.push(options.args);
          const result = await runWorkflow(options.script, {
            cwd,
            args: options.args,
            runAgent: runner,
          });
          return {
            isError: false,
            result: {
              details: { status: "done" },
              content: [
                {
                  type: "text",
                  text:
                    "Workflow fixture complete\n\n" +
                    JSON.stringify(result.result),
                },
              ],
            },
          };
        },
      };
      sessionStart({}, ctx);
      // Changing the file after session start must not change the user's check.
      writeFileSync(
        configPath,
        JSON.stringify({
          cwd,
          check: [process.execPath, "-e", "process.exit(0)"],
        }),
      );
      const result = (
        await registeredTool.execute(
          "call",
          { task: "fixture" },
          undefined,
          undefined,
          ctx,
        )
      ).details;
      expect(result.status).toBe(
        ["green", "fix"].includes(scenario)
          ? "completed"
          : ["red", "failed-fix"].includes(scenario)
            ? "failed"
            : "needs-human",
      );
      expect(workers).toBe(
        scenario === "same-model" || scenario === "blocked"
          ? 0
          : ["fix", "failed-fix", "rollback"].includes(scenario)
            ? 2
            : 1,
      );
      expect(reviews).toBe(
        scenario === "same-model" ||
          scenario === "blocked" ||
          scenario === "red"
          ? 0
          : scenario === "fix"
            ? 2
            : 1,
      );
      for (const call of agentCalls.filter((call) => call.agent !== "analyst"))
        expect(call.model).toBe(
          call.agent === "worker" ? "a/worker" : "b/reviewer",
        );
      if (scenario === "fix") {
        expect(stages[2].stage).toBe("fix");
        expect(stages[1].verification.candidate).not.toBe(
          stages[3].verification.candidate,
        );
        expect(stages[3].previousCandidate).toBe(
          stages[1].verification.candidate,
        );
      }
    },
    60_000,
  );
});
