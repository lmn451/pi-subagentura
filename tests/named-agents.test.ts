import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEventBus,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  listNamedAgents,
  registerNamedAgents,
  resolveNamedAgent,
} from "../src/named-agents";

let cwd: string;
let pi: ExtensionAPI;
const trusted = () => ({ cwd, isProjectTrusted: () => true });
const event = "pi-subagentura:runtime-agent-register:v1";

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "named-agents-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", join(cwd, "user"));
  vi.stubEnv("PI_SUBAGENTURA_PROJECT_AGENTS", "1");
  pi = {
    events: createEventBus(),
    registerCommand: vi.fn(),
  } as unknown as ExtensionAPI;
  registerNamedAgents(pi);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true });
});

function file(scope: "user" | ".pi", fields: string, filename = "review.md") {
  const dir = join(cwd, scope, "agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, filename),
    "---\nname: review\ndescription: Check changes\n" +
      fields +
      "\n---\nReview carefully.",
  );
}

it("checks live project trust, reads fresh files and keeps empty tool lists", () => {
  file("user", "tools: read, grep\nmodel: provider/id\nthinkingLevel: high");
  file(".pi", "tools: []");
  expect(resolveNamedAgent(pi, { cwd }, "review")).toEqual({
    name: "review",
    description: "Check changes",
    systemPrompt: "Review carefully.",
    tools: ["read", "grep"],
    model: "provider/id",
    thinkingLevel: "high",
  });
  expect(listNamedAgents(pi, trusted())).toMatchObject([
    { name: "review", tools: [] },
  ]);
  file(".pi", "tools:\n  - ls");
  expect(resolveNamedAgent(pi, trusted(), "review").tools).toEqual(["ls"]);
  expect(
    resolveNamedAgent(pi, { cwd, isProjectTrusted: () => false }, "review")
      .tools,
  ).toEqual(["read", "grep"]);
});

it.each([
  "tool: read",
  "excludeTools: [bash]",
  "systemPrompt: bad",
  "tools: [-edit]",
  "tools: [+read]",
  "tools: ['read,bash']",
  "tools: '*'",
  "tools: [null]",
  "tools:",
  "tools: [read",
  "---bad\ntools: []",
  "<<: { tools: [] }",
  "tools: read\ntools: bash",
  "thinkingLevel: huge",
  "model: false",
])("does not fall back to a less restricted definition for %s", (fields) => {
  file("user", "");
  file(".pi", fields);
  expect(() => resolveNamedAgent(pi, trusted(), "review")).toThrow(/Invalid/);
  expect(listNamedAgents(pi, trusted())).toEqual([]);
});

it("rejects oversized files without exposing their contents", () => {
  file("user", "tools: []\n#" + "x".repeat(65536));
  expect(() => resolveNamedAgent(pi, { cwd }, "review")).toThrow(
    /^Invalid named agent: review$/,
  );
});

it("requires explicit opt-in even with live project trust", () => {
  file(".pi", "tools: []");
  vi.stubEnv("PI_SUBAGENTURA_PROJECT_AGENTS", undefined);
  expect(listNamedAgents(pi, trusted())).toEqual([]);
  expect(() => resolveNamedAgent(pi, trusted(), "review")).toThrow(
    /not found/i,
  );
});

it("does not follow file symlinks or fall back to user tools", () => {
  file("user", "");
  const dir = join(cwd, ".pi", "agents");
  mkdirSync(dir, { recursive: true });
  symlinkSync(join(cwd, "user", "agents", "review.md"), join(dir, "review.md"));
  expect(() => resolveNamedAgent(pi, trusted(), "review")).toThrow(/Invalid/);
  expect(listNamedAgents(pi, trusted())).toEqual([]);
});

it("rejects unsupported versions and runtime fields", () => {
  const definition = { description: "Test", systemPrompt: "Check" };
  for (const request of [
    { version: 2, name: "test", definition },
    { version: 1, name: "test", definition: { ...definition, tool: "read" } },
  ]) {
    pi.events.emit(event, request);
    expect(request).toMatchObject({
      result: { ok: false, error: expect.any(Error) },
    });
  }
  expect(listNamedAgents(pi, { cwd })).toEqual([]);
});

it("requires matching filenames, valid selectors and existing agents", () => {
  file("user", "");
  file("user", "tools: []", "other.md");
  expect(resolveNamedAgent(pi, { cwd }, "review").tools).toBeUndefined();
  expect(() => resolveNamedAgent(pi, { cwd }, "../other")).toThrow(/Invalid/);
  expect(() => resolveNamedAgent(pi, { cwd }, "other")).toThrow(/Invalid/);
  expect(() => resolveNamedAgent(pi, { cwd }, "missing")).toThrow(/not found/i);
});

function register(tools: string[]) {
  const request: {
    version: number;
    name: string;
    definition: object;
    result?: { ok: boolean; registration?: { dispose(): void }; error?: Error };
  } = {
    version: 1,
    name: "review",
    definition: { description: "Inspect", systemPrompt: "Check", tools },
  };
  pi.events.emit(event, request);
  return request.result;
}

it("resolves pre-trust registrations in the project copy on the same Pi bus", async () => {
  // Pi wraps the same bus in a different API for each extension load.
  vi.resetModules();
  const project = await import("../src/named-agents");
  const active = {
    ...pi,
    events: {
      on: pi.events.on.bind(pi.events),
      emit: pi.events.emit.bind(pi.events),
    },
  };
  const separate = { ...pi, events: createEventBus() };
  project.registerNamedAgents(active);
  project.registerNamedAgents(separate);

  const first = register(["read"]);
  expect(first?.ok).toBe(true);
  expect(project.resolveNamedAgent(active, { cwd }, "review").tools).toEqual([
    "read",
  ]);
  expect(project.listNamedAgents(active, { cwd })).toEqual([
    resolveNamedAgent(pi, { cwd }, "review"),
  ]);
  expect(project.listNamedAgents(separate, { cwd })).toEqual([]);
  expect(register([])?.ok).toBe(false);
  first?.registration?.dispose();
  expect(project.listNamedAgents(active, { cwd })).toEqual([]);
  expect(register([])?.ok).toBe(true);
  first?.registration?.dispose();
  expect(project.resolveNamedAgent(active, { cwd }, "review").tools).toEqual(
    [],
  );
});

it("isolates registrations, rejects duplicates and protects replacements from stale disposal", () => {
  expect(register(["+read"])).toMatchObject({
    ok: false,
    error: expect.any(Error),
  });
  const tools = ["read"];
  const first = register(tools);
  expect(first?.ok).toBe(true);
  tools.push("bash");
  expect(register([])?.ok).toBe(false);
  const other = {} as ExtensionAPI;
  registerNamedAgents(other);
  expect(listNamedAgents(other, { cwd })).toEqual([]);
  listNamedAgents(pi, { cwd })[0].tools?.push("edit");
  expect(resolveNamedAgent(pi, { cwd }, "review").tools).toEqual(["read"]);
  first?.registration?.dispose();
  expect(register([])?.ok).toBe(true);
  first?.registration?.dispose();
  expect(resolveNamedAgent(pi, { cwd }, "review").tools).toEqual([]);
  file(".pi", "");
  expect(() => resolveNamedAgent(pi, trusted(), "review")).toThrow(/Ambiguous/);
});

it("lists names and descriptions without disclosing prompts", async () => {
  file("user", "");
  const [name, command] = vi.mocked(pi.registerCommand).mock.calls[0];
  expect(name).toBe("subagentura-agents");
  const notify = vi.fn();
  await command.handler("", { cwd, ui: { notify } } as unknown as Parameters<
    typeof command.handler
  >[1]);
  expect(notify.mock.calls[0][0]).toMatch(/review.*Check changes/);
  expect(notify.mock.calls[0][0]).not.toContain("Review carefully.");
});
