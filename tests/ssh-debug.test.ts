import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = resolve("skills/pi-subagentura-debug/scripts/ssh-check.mjs");
let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(join(tmpdir(), "ssh-check-"));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

// Only ssh -G uses OpenSSH. Never read a user's config or run a proxy.
it.skipIf(spawnSync("ssh", ["-V"]).error !== undefined)(
  "resolves forwarded SSM, SSM ProxyCommand and tailnet aliases in batch mode",
  () => {
    const config = join(home, "config");
    fs.writeFileSync(
      config,
      `Host ssm-port
  HostName 127.0.0.1
  Port 2222
  HostKeyAlias i-0123456789abcdef0
Host ssm-proxy
  HostName i-0123456789abcdef0
  ProxyCommand aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p
Host tailnet-sshd
  Port 2222
Host tailnet-sshd tailscale-ssh
  HostName build.example.ts.net
  User builder
Host *
  User ec2-user
  StrictHostKeyChecking yes
`,
    );
    const inspect = (alias: string) => {
      const result = spawnSync(
        "ssh",
        ["-G", "-F", config, "-ToBatchMode=yes", "--", alias],
        { encoding: "utf8", timeout: 3000 },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toMatch(/^batchmode (yes|true)$/m);
      expect(result.stdout).toMatch(/^requesttty (no|false)$/m);
      expect(result.stdout).toMatch(/^stricthostkeychecking (yes|true)$/m);
      return result.stdout;
    };
    const port = inspect("ssm-port");
    expect(port).toMatch(/^hostname 127\.0\.0\.1$/m);
    expect(port).toMatch(/^port 2222$/m);
    expect(port).toMatch(/^hostkeyalias i-0123456789abcdef0$/m);
    expect(port).not.toMatch(/^proxycommand /m);
    const proxy = inspect("ssm-proxy");
    expect(proxy).toMatch(/^hostname i-0123456789abcdef0$/m);
    expect(proxy).toMatch(/^port 22$/m);
    expect(proxy).toContain(
      "proxycommand aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p",
    );
    // Same tailnet host, alternate sshd port vs. Tailscale SSH if enabled.
    const sshd = inspect("tailnet-sshd");
    expect(sshd).toMatch(/^hostname build\.example\.ts\.net$/m);
    expect(sshd).toMatch(/^port 2222$/m);
    const tailscale = inspect("tailscale-ssh");
    expect(tailscale).toMatch(/^hostname build\.example\.ts\.net$/m);
    expect(tailscale).toMatch(/^user builder$/m);
    expect(tailscale).toMatch(/^port 22$/m);
  },
);

describe("SSH prerequisite check", () => {
  const executable = (name: string, body: string) =>
    fs.writeFileSync(join(home, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], {
      encoding: "utf8",
      cwd: home,
      env: { HOME: home, PATH: home },
      timeout: 4000,
    });
  beforeEach(() => {
    fs.symlinkSync("/bin/sh", join(home, "sh"));
    fs.symlinkSync("/bin/bash", join(home, "bash"));
    fs.symlinkSync(process.execPath, join(home, "node"));
    executable("pi", 'test "$1" = --version && echo 1.12.0');
    executable("tmux", 'test "$1" = -V && echo "tmux 3.5a"');
    executable(
      "ssh",
      `printf '%s\\n' "$@" > args
while test "$1" != --; do shift || exit 1; done
test "$2" = dev && test "$#" = 3 || exit 1
exec /bin/sh -c "$3"`,
    );
  });

  it("requires explicit opt-in, one alias and an absolute single-line cwd", () => {
    for (const args of [
      ["dev", home],
      ["--probe", "-oBad", home],
      ["--probe", "user@host", home],
      ["--probe", "dev", "../relative"],
      ["--probe", "dev", "/one\ntwo"],
      ["--probe", "dev", home, "extra"],
    ]) {
      expect(run(...args).status).toBe(2);
    }
    expect(fs.existsSync(join(home, "args"))).toBe(false);
  });

  it("passes cwd only on stdin and reports versions without launching a child", () => {
    const cwd = join(home, "project ' $(exit 1)");
    fs.mkdirSync(cwd);
    const result = run("--probe", "dev", cwd);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Pi 1.12.0");
    expect(result.stdout).toContain("tmux 3.5a");
    const args = fs.readFileSync(join(home, "args"), "utf8");
    expect(args).toContain("-ToBatchMode=yes");
    expect(args).toContain("-oStrictHostKeyChecking=yes");
    expect(args).not.toContain(cwd);
  });

  it("distinguishes missing cwd and missing noninteractive PATH entries", () => {
    const missing = run("--probe", "dev", join(home, "missing"));
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("cwd");
    fs.unlinkSync(join(home, "pi"));
    const path = run("--probe", "dev", home);
    expect(path.status).toBe(1);
    expect(path.stderr).toContain("pi");
  });

  it("rejects noisy stdout and SSH errors without printing remote data", () => {
    for (const status of [0, 255]) {
      // Read the request before exiting, like the real remote probe. An early
      // exit can fail the stdin write before stdout validation runs.
      executable(
        "ssh",
        `IFS= read -r cwd || exit 1
printf '%s' "$cwd" > received
echo private; echo private >&2; exit ${status}`,
      );
      const result = run("--probe", "dev", home);
      expect(fs.readFileSync(join(home, "received"), "utf8")).toBe(home);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        status === 0 ? "Unexpected stdout" : "SSH or remote version command",
      );
      expect(result.stdout + result.stderr).not.toContain("private");
    }
  });
});
