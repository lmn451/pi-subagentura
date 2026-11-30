import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import {
  isMuxSocketPath,
  MUX_CAPABILITIES,
  shellEscape,
  validateMuxLaunchContext,
  safeSegment,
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
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUIRED_METHODS = [
  "system.capabilities",
  "system.top",
  "surface.create",
  "surface.split",
  "surface.list",
  "surface.close",
  "surface.focus",
  "surface.send_text",
  "surface.send_key",
];
const SOCKET_CLIENT = `
const net = require("node:net");
let input = "";
process.stdin.on("data", (chunk) => { input += chunk.toString("utf8"); });
process.stdin.on("end", () => {
  let data = "";
  const socket = net.createConnection({ path: process.argv[1] });
  socket.setTimeout(4500, () => socket.destroy(new Error("timeout")));
  socket.on("connect", () => socket.write(input));
  socket.on("data", (chunk) => {
    data += chunk.toString("utf8");
    if (data.length > 1048576) { socket.destroy(new Error("response too large")); return; }
    const end = data.indexOf("\\n");
    if (end >= 0) { process.stdout.write(data.slice(0, end)); socket.destroy(); }
  });
  socket.on("error", (error) => { process.stderr.write(error.message); process.exitCode = 1; });
});
`;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cmuxSocketPath(value: unknown = process.env.CMUX_SOCKET_PATH): string {
  const path = value ?? "/tmp/cmux.sock";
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
    maxBuffer: 1024 * 1024,
    input,
    stdio: ["pipe", "pipe", "pipe"],
  });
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

function processTreeContains(value: unknown, pid: number): boolean {
  if (Array.isArray(value))
    return value.some((item) => processTreeContains(item, pid));
  if (!record(value)) return false;
  if (value.pid === pid) return true;
  return Object.values(value).some((child) => processTreeContains(child, pid));
}

function findOwnedSurface(
  value: unknown,
  surfaceId: string,
  workspaceId: string,
  pid: number,
  insideWorkspace = false,
): Record<string, unknown> | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findOwnedSurface(
        item,
        surfaceId,
        workspaceId,
        pid,
        insideWorkspace,
      );
      if (found) return found;
    }
    return undefined;
  }
  if (!record(value)) return undefined;
  const workspaceNode =
    value.id === workspaceId &&
    (Array.isArray(value.panes) || Array.isArray(value.surfaces));
  const isInWorkspace =
    insideWorkspace || value.workspace_id === workspaceId || workspaceNode;
  const surfaceMatches =
    value.surface_id === surfaceId || value.id === surfaceId;
  if (
    surfaceMatches &&
    isInWorkspace &&
    processTreeContains(value.processes, pid)
  ) {
    return value;
  }
  for (const child of Object.values(value)) {
    const found = findOwnedSurface(
      child,
      surfaceId,
      workspaceId,
      pid,
      isInWorkspace,
    );
    if (found) return found;
  }
  return undefined;
}

/** CMUX_* values only nominate a target; system.top must bind this PID to it. */
export function cmuxLaunchContext(
  env: NodeJS.ProcessEnv = process.env,
  pid = process.pid,
): MuxLaunchContext {
  const server = cmuxSocketPath(env.CMUX_SOCKET_PATH);
  const surfaceId = env.CMUX_SURFACE_ID;
  const workspaceId = env.CMUX_WORKSPACE_ID;
  if (
    typeof surfaceId !== "string" ||
    !UUID.test(surfaceId) ||
    typeof workspaceId !== "string" ||
    !UUID.test(workspaceId)
  ) {
    throw new Error("cmux did not provide a complete surface context");
  }
  if (!advertisedCapabilities(server)) {
    throw new Error("cmux socket API v2 lacks required sub-agent capabilities");
  }
  const topology = cmuxRequest(server, "system.top", {
    workspace_id: workspaceId,
    include_processes: true,
  });
  const surface = findOwnedSurface(topology, surfaceId, workspaceId, pid);
  if (
    !surface ||
    typeof surface.pane_id !== "string" ||
    !UUID.test(surface.pane_id)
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

function isSurfaceId(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

function isWorkspaceId(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

function listedSurfaces(
  path: string,
  workspaceId: string,
): Record<string, unknown>[] {
  const result = cmuxRequest(path, "surface.list", {
    workspace_id: workspaceId,
  });
  if (!Array.isArray(result.surfaces) || !result.surfaces.every(record)) {
    throw new Error("cmux returned an invalid surface list");
  }
  return result.surfaces;
}

function containsSurface(value: unknown, surfaceId: string): boolean {
  if (Array.isArray(value)) {
    return value.some((item) => containsSurface(item, surfaceId));
  }
  if (!record(value)) return false;
  if (value.surface_id === surfaceId) return true;
  if (
    value.id === surfaceId &&
    (value.type === "terminal" || value.type === "browser")
  ) {
    return true;
  }
  return Object.values(value).some((item) => containsSurface(item, surfaceId));
}

export class CmuxMultiplexer implements Multiplexer {
  readonly name = "cmux" as const;
  readonly capabilities = MUX_CAPABILITIES[this.name];

  isAvailable(): boolean {
    try {
      return cmuxLaunchContext().kind === "attached";
    } catch {
      return false;
    }
  }

  createPane(opts: Parameters<Multiplexer["createPane"]>[0]) {
    const { context, name, cwd, background } = opts;
    validateMuxLaunchContext(this.name, context);
    if (
      context?.kind !== "attached" ||
      context.mux !== this.name ||
      !isWorkspaceId(context.session) ||
      !isSurfaceId(context.paneId)
    ) {
      throw new Error(
        "Start Pi inside a verified cmux terminal to use this backend",
      );
    }
    const server = cmuxSocketPath(context.server);
    const current = cmuxLaunchContext({
      CMUX_SOCKET_PATH: server,
      CMUX_WORKSPACE_ID: context.session,
      CMUX_SURFACE_ID: context.paneId,
    });
    if (
      current.kind !== "attached" ||
      current.session !== context.session ||
      current.paneId !== context.paneId
    ) {
      throw new Error("cmux caller identity changed before surface creation");
    }
    const parent = listedSurfaces(server, context.session).find(
      (surface) => surface.id === context.paneId,
    );
    if (
      !parent ||
      typeof parent.pane_id !== "string" ||
      !UUID.test(parent.pane_id)
    ) {
      throw new Error("cmux did not confirm the caller surface's pane");
    }
    const surfaceName = safeSegment(name).slice(0, 80);
    const method = background ? "surface.create" : "surface.split";
    const params = background
      ? {
          workspace_id: context.session,
          pane_id: parent.pane_id,
          type: "terminal",
          focus: false,
          working_directory: cwd,
          name: surfaceName,
        }
      : {
          workspace_id: context.session,
          surface_id: context.paneId,
          direction: "right",
          focus: true,
          working_directory: cwd,
          name: surfaceName,
        };
    const created = cmuxRequest(server, method, params);
    const childId = created.surface_id ?? created.id;
    if (
      !isSurfaceId(childId) ||
      (created.workspace_id !== undefined &&
        created.workspace_id !== context.session)
    ) {
      throw new Error(
        "cmux did not return a new surface in the requested workspace",
      );
    }
    const surfaces = listedSurfaces(server, context.session);
    const verifiedChild = surfaces.find((surface) => surface.id === childId);
    if (
      !verifiedChild ||
      (verifiedChild.pane_id !== undefined &&
        !UUID.test(String(verifiedChild.pane_id)))
    ) {
      throw new Error("cmux did not verify the created child surface");
    }
    return {
      paneId: childId,
      windowName: surfaceName,
      session: context.session,
      server,
    };
  }

  getPaneLiveness(
    paneId: string,
    session?: string,
    server?: string,
  ): PaneLiveness {
    if (!isSurfaceId(paneId) || !isWorkspaceId(session)) return "unknown";
    try {
      const path = cmuxSocketPath(server);
      if (
        listedSurfaces(path, session).some((surface) => surface.id === paneId)
      ) {
        return "unknown";
      }
      const topology = cmuxRequest(path, "system.top", {
        all_windows: true,
        include_processes: false,
      });
      if (!Array.isArray(topology.windows)) return "unknown";
      return containsSurface(topology.windows, paneId) ? "unknown" : "dead";
    } catch {
      return "unknown";
    }
  }

  async getPaneLivenessAsync(
    paneId: string,
    session?: string,
    server?: string,
  ): Promise<PaneLiveness> {
    return this.getPaneLiveness(paneId, session, server);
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
    cmuxRequest(cmuxSocketPath(server), "surface.send_text", {
      workspace_id: session,
      surface_id: paneId,
      text,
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
    try {
      this.requireListedSurface(paneId, session, server);
      cmuxRequest(cmuxSocketPath(server), "surface.close", {
        workspace_id: session,
        surface_id: paneId,
      });
    } catch {
      // Closing is best-effort and never falls back to the focused surface.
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
    if (
      !isSurfaceId(paneId) ||
      !isWorkspaceId(session) ||
      !isMuxSocketPath(server)
    ) {
      throw new Error("Invalid cmux surface identity");
    }
    const command = `cmux focus-panel --workspace ${shellEscape(session)} --panel ${shellEscape(paneId)}`;
    return { attachCommand: command, focusCommand: command };
  }

  private requireListedSurface(
    paneId: string,
    session?: string,
    server?: string,
  ): void {
    if (
      !isSurfaceId(paneId) ||
      !isWorkspaceId(session) ||
      !listedSurfaces(cmuxSocketPath(server), session).some(
        (surface) => surface.id === paneId,
      )
    ) {
      throw new Error(
        "cmux child surface is unavailable or could not be verified",
      );
    }
  }
}
