import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  opendirSync,
  readSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
  getAgentDir,
  parseFrontmatter,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { registerCommandWithTelemetry } from "./telemetry-operations";

export interface NamedAgent {
  name: string;
  description: string;
  systemPrompt: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  tools?: string[];
}

type Context = Pick<ExtensionContext, "cwd"> & {
  isProjectTrusted?: () => boolean;
};

type RuntimeAgents = Pick<ReadonlyMap<string, NamedAgent>, "get" | "keys">;
const runtime = new WeakMap<ExtensionAPI, RuntimeAgents>();
const registryEvent = "pi-subagentura:runtime-agent-registry:v1";
export const RUNTIME_AGENT_REGISTER_EVENT =
  "pi-subagentura:runtime-agent-register:v1";
const MAX_AGENTS = 256;
const MAX_BYTES = 64 * 1024;
const literal = /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,127}$/;
const levels: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function identifier(value: unknown): string {
  if (typeof value !== "string" || !literal.test(value))
    throw new Error("Invalid named agent identifier");
  return value;
}

function definition(name: string, data: unknown, body?: string): NamedAgent {
  const fields = [
    "description",
    "model",
    "tools",
    "thinkingLevel",
    body === undefined ? "systemPrompt" : "name",
  ];
  if (!record(data) || Object.keys(data).some((key) => !fields.includes(key)))
    throw new Error("Invalid named agent definition");
  const { description, model, thinkingLevel } = data;
  const systemPrompt = body ?? data.systemPrompt;
  const tools =
    body !== undefined && typeof data.tools === "string"
      ? data.tools.split(",").map((tool) => tool.trim())
      : data.tools;
  if (
    typeof description !== "string" ||
    !description.trim() ||
    description.length > 1024 ||
    /[\x00-\x1f\x7f-\x9f]/.test(description)
  )
    throw new Error("Invalid named agent description");
  if (
    typeof systemPrompt !== "string" ||
    !systemPrompt.trim() ||
    systemPrompt.includes("\0") ||
    Buffer.byteLength(systemPrompt) > MAX_BYTES
  )
    throw new Error("Invalid named agent prompt");
  const agent: NamedAgent = {
    name,
    description: description.trim(),
    systemPrompt: systemPrompt.trim(),
  };
  if (model !== undefined) {
    if (
      typeof model !== "string" ||
      !/^[a-zA-Z0-9_][a-zA-Z0-9_.:/-]{0,255}$/.test(model)
    )
      throw new Error("Invalid named agent model");
    agent.model = model;
  }
  if (thinkingLevel !== undefined) {
    const level = levels.find((value) => value === thinkingLevel);
    if (!level) throw new Error("Invalid named agent thinking level");
    agent.thinkingLevel = level;
  }
  if (tools !== undefined) {
    if (!Array.isArray(tools) || tools.length > 128)
      throw new Error("Invalid named agent tools");
    agent.tools = Array.from(tools, identifier);
  }
  return agent;
}

function readProfile(path: string) {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const buffer = Buffer.allocUnsafe(MAX_BYTES + 1);
    let length = 0;
    while (length <= MAX_BYTES) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(
          buffer.subarray(0, length),
        );
        const end = text.search(/[\r\n]---/);
        if (
          !/^---[ \t]*[\r\n]/.test(text) ||
          end < 0 ||
          !/^[\r\n]---[ \t]*[\r\n]/.test(text.slice(end))
        )
          throw new Error("Invalid named agent frontmatter");
        return parseFrontmatter(text);
      }
      length += count;
    }
    throw new Error("Named agent file too large");
  } finally {
    closeSync(fd);
  }
}

function ambiguous(name: string) {
  return new Error("Ambiguous named agent: " + name);
}

function directories(ctx: Context): string[] {
  const dirs = [join(getAgentDir(), "agents")];
  if (
    process.env.PI_SUBAGENTURA_PROJECT_AGENTS === "1" &&
    ctx.cwd &&
    isAbsolute(ctx.cwd) &&
    ctx.isProjectTrusted?.() === true
  ) {
    const project = join(ctx.cwd, ".pi");
    if (lstatSync(project, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error("Invalid named agent project directory");
    dirs.unshift(join(project, "agents"));
  }
  return dirs.filter((dir) => {
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory())
      throw new Error("Invalid named agent directory");
    return !!stat;
  });
}

function lookup(
  pi: ExtensionAPI,
  dirs: string[],
  name: string,
): NamedAgent | Error {
  const registered = runtime.get(pi)?.get(name);
  for (const dir of dirs) {
    const path = join(dir, name + ".md");
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) continue;
    if (registered) return ambiguous(name);
    try {
      if (!stat.isFile() || stat.size > MAX_BYTES)
        throw new Error("Expected a regular profile up to 64 KiB");
      const { frontmatter, body } = readProfile(path);
      if (frontmatter.name !== name)
        throw new Error("Profile name does not match filename");
      return definition(name, frontmatter, body);
    } catch (error) {
      return new Error("Invalid named agent: " + name, { cause: error });
    }
  }
  return registered ?? new Error("Named agent not found: " + name);
}

export function resolveNamedAgent(
  pi: ExtensionAPI,
  ctx: Context,
  name: string,
): NamedAgent {
  identifier(name);
  const agent = lookup(pi, directories(ctx), name);
  if (agent instanceof Error) throw agent;
  return agent;
}

export function listNamedAgents(pi: ExtensionAPI, ctx: Context): NamedAgent[] {
  const dirs = directories(ctx);
  const names = new Set(runtime.get(pi)?.keys());
  for (const dir of dirs) {
    const directory = opendirSync(dir);
    try {
      let count = 0;
      for (
        let entry = directory.readSync();
        entry;
        entry = directory.readSync()
      ) {
        if (!entry.name.endsWith(".md")) continue;
        if (++count > MAX_AGENTS) throw new Error("Too many named agent files");
        const name = entry.name.slice(0, -3);
        if (literal.test(name)) names.add(name);
      }
    } finally {
      directory.closeSync();
    }
  }
  return [...names]
    .sort()
    .map((name) => lookup(pi, dirs, name))
    .filter((agent): agent is NamedAgent => !(agent instanceof Error));
}

function runtimeAgents(pi: ExtensionAPI): RuntimeAgents {
  // Pi can replace the pre-trust extension with a project copy. Each gets
  // its own API and events wrapper, but both use the same synchronous bus.
  const query: { registry?: RuntimeAgents } = {};
  pi.events?.emit?.(registryEvent, query);
  if (query.registry) return query.registry;

  const agents = new Map<string, NamedAgent>();
  const registry = Object.freeze<RuntimeAgents>({
    get: (name) => structuredClone(agents.get(name)),
    keys: () => agents.keys(),
  });
  pi.events?.on?.(registryEvent, (request) => {
    if (record(request)) request.registry = registry;
  });
  pi.events?.on?.(RUNTIME_AGENT_REGISTER_EVENT, (request) => {
    if (!record(request) || request.result !== undefined) return;
    try {
      if (request.version !== 1)
        throw new Error("Invalid named agent registration version");
      const name = identifier(request.name);
      if (agents.has(name)) throw ambiguous(name);
      if (agents.size >= MAX_AGENTS) throw new Error("Too many runtime agents");
      const agent = definition(name, request.definition);
      const registration = {
        dispose() {
          if (agents.get(name) === agent) agents.delete(name);
        },
      };
      request.result = { ok: true, registration };
      agents.set(name, agent);
    } catch (error) {
      request.result = { ok: false, error };
    }
  });
  return registry;
}

export function registerNamedAgents(pi: ExtensionAPI): void {
  if (runtime.has(pi)) return;
  runtime.set(pi, runtimeAgents(pi));
  if (!pi.registerCommand) return;
  registerCommandWithTelemetry(pi, "subagentura-agents", {
    description: "List available named sub-agents",
    handler: async (_, ctx) => {
      const lines = listNamedAgents(pi, ctx).map(
        (agent) => agent.name + ": " + agent.description,
      );
      ctx.ui.notify(lines.join("\n") || "No named agents available.", "info");
    },
  });
}
