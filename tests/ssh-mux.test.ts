import { expect, it } from "vitest";
import { remoteMux, remotePane, remoteTarget } from "../src/ssh-mux";

const id = "abcdef0123456789";
it("keeps legacy SSH pane identities for the default backend", () => {
  for (const preference of [undefined, "auto", "tmux"]) {
    expect(remotePane("dev", id, remoteMux(preference))).toBe(`ssh:dev:${id}`);
  }
  expect(remoteTarget(`ssh:dev:${id}`).mux).toBe("tmux");
});
it("rejects unsupported remote backends and malformed identities", () => {
  expect(() => remoteMux("kitty")).toThrow();
  for (const pane of [
    `ssh:dev:other:${id}`,
    `ssh:dev:zellij:${id}:extra`,
    `ssh:-bad:zellij:${id}`,
  ])
    expect(() => remoteTarget(pane)).toThrow();
});
