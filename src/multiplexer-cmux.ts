import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { createConnection } from "node:net";
import {
  isCmuxId,
  isMuxSocketPath,
  MUX_CAPABILITIES,
  shellEscape,
  validateMuxLaunchContext,
  type CapturePaneOptions,
  type CapturePaneResult,
  type Multiplexer,
  type MuxLaunchContext,
  type PaneActivity,
  type PaneLiveness,
  type PaneRef,
} from "./multiplexer-contracts";
import { parseJsonRecord } from "./json-input";

const SOCKET_TIMEOUT_MS = 5_000;
const RESPONSE_MAX_BYTES = 1024 * 1024;
const REQUIRED_METHODS = [
  "system.capabilities",
  "system.identify",
  "surface.create",
  "surface.split",
  "surface.list",
  "surface.close",
  "surface.focus",
  "terminal.paste",
  "surface.send_key",
];
const SOCKET_CLIENT = `
const net = require("node:net");
const chunks = [];
process.stdin.on("data", (chunk) => chunks.push(chunk));
process.stdin.on("end", () => {
  let bytes = 0;
  const response = [];
  const socket = net.createConnection({ path: process.argv[1] });
  socket.on("connect", () => socket.write(Buffer.concat(chunks)));
  socket.on("data", (chunk) => {
    const end = chunk.indexOf(10);
    const part = end < 0 ? chunk : chunk.subarray(0, end);
    bytes += part.length;
    if (bytes > ${RESPONSE_MAX_BYTES}) { socket.destroy(new Error("response too large")); return; }
    response.push(part);
    if (end >= 0) { process.stdout.write(Buffer.concat(response)); socket.destroy(); }
  });
  socket.on("error", (error) => { process.stderr.write(error.message); process.exitCode = 1; });
});
`;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cmuxSocketPath(path: unknown): string {
  if (
    !isMuxSocketPath(path) ||
    !statSync(path, { throwIfNoEntry: false })?.isSocket()
  ) {
    throw new Error("cmux local socket is unavailable");
  }
  return path;
}

/** One request per local Unix-socket connection; no cmux CLI fallback. */
function cmuxRequest(
  path: string,
  method: string,
  params: Record<string, unknown> = {},
): Record<string, unknown> {
  const id = randomUUID();
  const input = `${JSON.stringify({ id, method, params })}\n`;
  const output = execFileSync(process.execPath, ["-e", SOCKET_CLIENT, path], {
    encoding: "utf8",
    timeout: SOCKET_TIMEOUT_MS,
    maxBuffer: RESPONSE_MAX_BYTES,
    input,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return parseResponse(output, id, method);
}

async function cmuxRequestAsync(
  path: string,
  method: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const id = randomUUID();
  const input = `${JSON.stringify({ id, method, params })}\n`;
  const output = await new Promise<string>((resolve, reject) => {
    const socket = createConnection({ path });
    const deadline = setTimeout(
      () => socket.destroy(new Error("cmux socket request timed out")),
      SOCKET_TIMEOUT_MS,
    );
    const chunks: Buffer[] = [];
    let size = 0;
    socket.once("connect", () => socket.write(input));
    socket.once("error", reject);
    socket.once("close", () => {
      clearTimeout(deadline);
      reject(new Error("cmux socket closed without a complete response"));
    });
    socket.on("data", (chunk: Buffer) => {
      const end = chunk.indexOf(10);
      const part = end < 0 ? chunk : chunk.subarray(0, end);
      size += part.length;
      if (size > RESPONSE_MAX_BYTES) {
        socket.destroy(new Error("cmux socket response too large"));
        return;
      }
      chunks.push(part);
      if (end >= 0) {
        resolve(Buffer.concat(chunks).toString("utf8"));
        socket.destroy();
      }
    });
  });
  return parseResponse(output, id, method);
}

function parseResponse(
  output: string,
  id: string,
  method: string,
): Record<string, unknown> {
  const response = parseJsonRecord(output);
  if (response?.id !== id || response.ok !== true || !record(response.result)) {
    const message =
      record(response?.error) && typeof response.error.message === "string"
        ? response.error.message
        : "malformed response";
    throw new Error(`cmux ${method} failed: ${message}`);
  }
  return response.result;
}

function advertisedCapabilities(path: string): boolean {
  const result = cmuxRequest(path, "system.capabilities");
  const methods = result.methods;
  return (
    result.protocol === "cmux-socket" &&
    result.version === 2 &&
    Array.isArray(methods) &&
    REQUIRED_METHODS.every((method) => methods.includes(method))
  );
}

function controllingTTY(): string | undefined {
  try {
    const tty = execFileSync(
      "/bin/ps",
      ["-p", String(process.pid), "-o", "tty="],
      {
        encoding: "utf8",
        timeout: 1_500,
        maxBuffer: 4096,
        stdio: ["ignore", "pipe", "pipe"],
      },
    ).trim();
    return /^(?:\/dev\/)?(?:tty[A-Za-z0-9]+|pts\/\d+)$/.test(tty)
      ? tty
      : undefined;
  } catch {
    // No reliable local terminal observation.
    return undefined;
  }
}

/** CMUX_* values nominate a target; verify it using the process's OS TTY. */
export function cmuxLaunchContext(
  env: NodeJS.ProcessEnv = process.env,
): MuxLaunchContext {
  const server = cmuxSocketPath(env.CMUX_SOCKET_PATH);
  const surfaceId = env.CMUX_SURFACE_ID;
  const workspaceId = env.CMUX_WORKSPACE_ID;
  if (!isCmuxId(surfaceId) || !isCmuxId(workspaceId)) {
    throw new Error("cmux did not provide a complete surface context");
  }
  if (!advertisedCapabilities(server)) {
    throw new Error("cmux socket API v2 lacks required sub-agent capabilities");
  }
  const tty = controllingTTY();
  // Do not send marker-based claims: cmux resolves caller_tty independently
  // against its local terminal surfaces, not its env-attributed process tree.
  const caller =
    tty &&
    cmuxRequest(server, "system.identify", {
      caller_tty: tty,
    }).caller;
  if (
    !record(caller) ||
    !sameUUID(caller.surface_id, surfaceId) ||
    !sameUUID(caller.workspace_id, workspaceId) ||
    caller.surface_type !== "terminal" ||
    !isCmuxId(caller.pane_id)
  ) {
    throw new Error(
      "cmux could not verify this process belongs to its marked surface",
    );
  }
  return {
    kind: "attached",
    mux: "cmux",
    paneId: surfaceId,
    session: workspaceId,
    server,
  };
}

function sameUUID(value: unknown, id: string): boolean {
  return isCmuxId(value) && value.toLowerCase() === id.toLowerCase();
}

function listedSurfaces(
  result: Record<string, unknown>,
  workspaceId: string,
): Record<string, unknown>[] {
  const surfaces: unknown = result.surfaces;
  if (
    !sameUUID(result.workspace_id, workspaceId) ||
    !Array.isArray(surfaces) ||
    !surfaces.every(
      (row) => record(row) && isCmuxId(row.id) && typeof row.type === "string",
    )
  ) {
    throw new Error("cmux returned an invalid workspace surface list");
  }
  return surfaces;
}

function listSurfaces(path: string, workspaceId: string) {
  return listedSurfaces(
    cmuxRequest(path, "surface.list", { workspace_id: workspaceId }),
    workspaceId,
  );
}

function terminalSurface(surfaces: Record<string, unknown>[], paneId: string) {
  return surfaces.find(
    (surface) => sameUUID(surface.id, paneId) && surface.type === "terminal",
  );
}

export class CmuxMultiplexer implements Multiplexer {
  readonly name = "cmux" as const;
  readonly capabilities = MUX_CAPABILITIES[this.name];
  readonly confirmsPaneStop = true;

  isAvailable(): boolean {
    try {
      return cmuxLaunchContext().kind === "attached";
    } catch {
      return false;
    }
  }

  createPane(opts: Parameters<Multiplexer["createPane"]>[0]) {
    const { context, cwd, background } = opts;
    validateMuxLaunchContext(this.name, context);
    if (context?.kind !== "attached" || context.mux !== this.name) {
      throw new Error(
        "Start Pi inside a verified cmux terminal to use this backend",
      );
    }
    const { server } = context;
    cmuxLaunchContext({
      CMUX_SOCKET_PATH: server,
      CMUX_WORKSPACE_ID: context.session,
      CMUX_SURFACE_ID: context.paneId,
    });
    const existing = listSurfaces(server, context.session);
    const parent = terminalSurface(existing, context.paneId);
    if (!parent || !isCmuxId(parent.pane_id)) {
      throw new Error("cmux did not confirm the caller surface's pane");
    }
    const method = background ? "surface.create" : "surface.split";
    const params = background
      ? {
          workspace_id: context.session,
          pane_id: parent.pane_id,
          type: "terminal",
          focus: false,
          working_directory: cwd,
        }
      : {
          workspace_id: context.session,
          surface_id: context.paneId,
          direction: "right",
          focus: true,
          working_directory: cwd,
        };
    const created = cmuxRequest(server, method, params);
    const childId = created.surface_id;
    if (
      !isCmuxId(childId) ||
      !sameUUID(created.workspace_id, context.session) ||
      existing.some((surface) => sameUUID(surface.id, childId))
    ) {
      throw new Error(
        "cmux did not return a new surface in the requested workspace",
      );
    }
    const surfaces = listSurfaces(server, context.session);
    if (!terminalSurface(surfaces, childId)) {
      throw new Error("cmux did not verify the created child surface");
    }
    return {
      paneId: childId,
      session: context.session,
      server,
    };
  }

  getPaneLiveness(
    paneId: string,
    session?: string,
    server?: string,
  ): PaneLiveness {
    if (!isCmuxId(paneId) || !isCmuxId(session)) return "unknown";
    try {
      const surfaces = listSurfaces(cmuxSocketPath(server), session);
      return terminalSurface(surfaces, paneId) ? "alive" : "dead";
    } catch {
      return "unknown";
    }
  }

  async getPaneLivenessAsync(
    paneId: string,
    session?: string,
    server?: string,
  ): Promise<PaneLiveness> {
    if (!isCmuxId(paneId) || !isCmuxId(session) || !isMuxSocketPath(server)) {
      return "unknown";
    }
    try {
      const result = await cmuxRequestAsync(server, "surface.list", {
        workspace_id: session,
      });
      return terminalSurface(listedSurfaces(result, session), paneId)
        ? "alive"
        : "dead";
    } catch {
      return "unknown";
    }
  }

  async getPaneActivityAsync(): Promise<PaneActivity> {
    return "unknown";
  }

  sendKeys(
    paneId: string,
    text: string,
    session?: string,
    server?: string,
  ): void {
    this.requireListedSurface(paneId, session, server);
    if (text.length === 0) return;
    cmuxRequest(cmuxSocketPath(server), "terminal.paste", {
      workspace_id: session,
      surface_id: paneId,
      text,
      submit_key: "none",
    });
  }

  sendEnter(paneId: string, session?: string, server?: string): void {
    this.requireListedSurface(paneId, session, server);
    cmuxRequest(cmuxSocketPath(server), "surface.send_key", {
      workspace_id: session,
      surface_id: paneId,
      key: "enter",
    });
  }

  killPane(paneId: string, session?: string, server?: string): void {
    if (!isCmuxId(paneId) || !isCmuxId(session)) {
      throw new Error("Invalid cmux surface identity");
    }
    const path = cmuxSocketPath(server);
    if (!terminalSurface(listSurfaces(path, session), paneId)) return;
    try {
      const result = cmuxRequest(path, "surface.close", {
        workspace_id: session,
        surface_id: paneId,
        force: true,
      });
      if (
        !sameUUID(result.surface_id, paneId) ||
        !sameUUID(result.workspace_id, session)
      ) {
        throw new Error("cmux did not confirm the closed child surface");
      }
    } catch (error) {
      // Tolerate races with an independently closed surface, not a close
      // rejection that leaves the target live (or its status unproven).
      if (this.getPaneLiveness(paneId, session, server) !== "dead") throw error;
    }
  }

  async focusPane(ref: PaneRef): Promise<void> {
    this.requireListedSurface(ref.paneId, ref.session, ref.server);
    cmuxRequest(cmuxSocketPath(ref.server), "surface.focus", {
      workspace_id: ref.session,
      surface_id: ref.paneId,
    });
  }

  async capturePane(
    _ref: PaneRef,
    _opts: CapturePaneOptions,
  ): Promise<CapturePaneResult> {
    throw new Error(
      "cmux does not advertise a verified bounded terminal capture operation",
    );
  }

  async showNativeViewer(): Promise<boolean> {
    return false;
  }

  buildAttachCommands({
    paneId,
    session,
    server,
  }: {
    paneId: string;
    session?: string;
    server?: string;
  }) {
    if (!isCmuxId(paneId) || !isCmuxId(session) || !isMuxSocketPath(server)) {
      throw new Error("Invalid cmux surface identity");
    }
    const command = `cmux --socket ${shellEscape(server)} focus-panel --workspace ${shellEscape(session)} --panel ${shellEscape(paneId)}`;
    return { attachCommand: command, focusCommand: command };
  }

  private requireListedSurface(
    paneId: string,
    session?: string,
    server?: string,
  ): void {
    if (
      !isCmuxId(paneId) ||
      !isCmuxId(session) ||
      !terminalSurface(listSurfaces(cmuxSocketPath(server), session), paneId)
    ) {
      throw new Error(
        "cmux child surface is unavailable or could not be verified",
      );
    }
  }
}
