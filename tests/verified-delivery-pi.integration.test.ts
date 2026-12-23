import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as Pi from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";

it.skipIf(process.platform === "win32" || !("createToolSearchExtension" in Pi))(
  "executes the one-call example through a real Pi session with distinct named models",
  () => {
    const root = mkdtempSync(
      join(realpathSync(tmpdir()), "verified-delivery-pi-"),
    );
    const cwd = join(root, "repo");
    const agentDir = join(root, "agent");
    try {
      mkdirSync(cwd);
      mkdirSync(join(agentDir, "agents"), { recursive: true });
      const git = (...args: string[]) =>
        execFileSync("git", args, { encoding: "utf8", cwd }).trim();
      git("init", "-q");
      git("config", "user.email", "fixture@example.invalid");
      git("config", "user.name", "Fixture");
      writeFileSync(join(cwd, "value.txt"), "initial");
      git("add", "value.txt");
      git("commit", "-qm", "initial");
      for (const [name, tools] of [
        ["analyst", "read"],
        ["worker", "bash"],
        ["reviewer", "read"],
      ]) {
        writeFileSync(
          join(agentDir, "agents", name + ".md"),
          "---\nname: " +
            name +
            "\ndescription: Delivery fixture\ntools: [" +
            tools +
            "]\n---\nDELIVERY_" +
            name.toUpperCase(),
        );
      }
      const config = join(root, "config.json");
      writeFileSync(
        config,
        JSON.stringify({
          cwd,
          workerModel: "subagentura-e2e/worker",
          reviewerModel: "subagentura-e2e/reviewer",
          check: [
            process.execPath,
            "-e",
            "process.exit(require('node:fs').readFileSync('value.txt','utf8')==='green'?0:1)",
          ],
        }),
      );
      const output = execFileSync(
        resolve("node_modules/.bin/pi"),
        [
          "--offline",
          "--approve",
          "--print",
          "--model",
          "subagentura-e2e/mock",
          "-e",
          resolve("src/subagent.ts"),
          "-e",
          resolve("tests/fixtures/verified-delivery-provider.mjs"),
          "-e",
          resolve("examples/workflows/delivery/extension.mjs"),
          "--delivery-config",
          config,
          "Run verified delivery",
        ],
        {
          cwd,
          encoding: "utf8",
          timeout: 60_000,
          env: {
            HOME: root,
            PATH: process.env.PATH,
            TMPDIR: tmpdir(),
            PI_CODING_AGENT_DIR: agentDir,
            SUBAGENTURA_E2E_API_KEY: "offline",
            DO_NOT_TRACK: "1",
          },
        },
      );
      expect(readFileSync(join(cwd, "value.txt"), "utf8")).toBe("green");
      expect(JSON.parse(output)).toMatchObject({
        status: "completed",
        candidate: git("rev-parse", "HEAD"),
        verification: { exitCode: 0, status: "finished" },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  90_000,
);
