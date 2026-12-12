import { spawn } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [socketPath, logPath, fixtureArg] = process.argv.slice(2);
const fixture = JSON.parse(
  fixtureArg.startsWith("@")
    ? readFileSync(fixtureArg.slice(1), "utf8")
    : fixtureArg,
);
const root = dirname(socketPath);
const surfaces = [
  { id: fixture.surfaceId, pane_id: fixture.paneId, type: "terminal" },
];
const inputBySurface = new Map();
const terminals = new Map();
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const terminalFile = (id, extension) => join(root, `${id}.${extension}`);
let shuttingDown = false;

function terminalMetadata(id, field) {
  try {
    return readFileSync(terminalFile(id, field), "utf8").trim();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  }
}

function startTerminal(surface, command, env) {
  const id = surface.id;
  // script allocates its own process group for the slave PTY. Record that
  // exact leader before starting Pi so fixture teardown can reap its writers.
  const bootstrap = `printf '%s\\n' "$$" > ${quote(terminalFile(id, "pid"))}; /usr/bin/tty > ${quote(terminalFile(id, "tty"))}; ${command}`;
  const args =
    process.platform === "darwin"
      ? ["-q", "/dev/null", "/bin/sh", "-c", bootstrap]
      : ["-q", "-c", `exec /bin/sh -c ${quote(bootstrap)}`, "/dev/null"];
  // BSD script rejects socketpair stdin; cat supplies an ordinary pipe.
  const bridge = `/bin/cat | /usr/bin/script ${args.map(quote).join(" ")}`;
  const log = openSync(terminalFile(id, "log"), "w", 0o600);
  let child;
  try {
    child = spawn("/bin/sh", ["-c", bridge], {
      cwd: surface.cwd ?? fixture.cwd,
      env: { ...env, CMUX_SURFACE_ID: id },
      stdio: ["pipe", log, log],
    });
  } finally {
    closeSync(log);
  }
  const terminal = { process: child, closed: false, close: undefined };
  terminal.close = new Promise((resolve) => {
    child.once("error", (error) =>
      appendFileSync(terminalFile(id, "log"), error.message),
    );
    child.once("close", () => {
      terminal.closed = true;
      resolve();
    });
  });
  child.stdin.on("error", (error) => {
    if (error.code !== "EPIPE" && error.code !== "ERR_STREAM_DESTROYED")
      throw error;
  });
  terminals.set(id, terminal);
}

function signalGroup(pid, signal) {
  if (!pid || !/^\d+$/.test(pid) || Number(pid) <= 1) return false;
  try {
    return process.kill(-Number(pid), signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
    return false;
  }
}

async function stopTerminal(id) {
  const terminal = terminals.get(id);
  if (!terminal) return;
  if (!terminal.closed) {
    terminal.process.stdin.write("\x04");
    await Promise.race([terminal.close, delay(500, undefined, { ref: false })]);
  }
  if (!terminal.closed) {
    const group = terminalMetadata(id, "pid");
    signalGroup(group, "SIGTERM");
    terminal.process.stdin.end();
    await Promise.race([
      terminal.close,
      delay(1_000, undefined, { ref: false }),
    ]);
    if (!terminal.closed) {
      if (group) signalGroup(group, "SIGKILL");
      else terminal.process.kill("SIGKILL");
    }
    await terminal.close;
  }
  terminals.delete(id);
}

function resultForCaller(params) {
  const tty =
    fixture.parentTTY ??
    terminalMetadata(fixture.surfaceId, "tty")?.replace(/^\/dev\//, "");
  return {
    caller:
      tty && params.caller_tty === tty
        ? {
            surface_id: fixture.surfaceId,
            workspace_id: fixture.workspaceId,
            pane_id: fixture.paneId,
            surface_type: "terminal",
          }
        : null,
  };
}

let createdSurfaceLists = 0;

async function listSurfaces() {
  const result = { workspace_id: fixture.workspaceId, surfaces };
  if (!surfaces.some(({ id }) => id === fixture.childSurfaceId)) return result;
  createdSurfaceLists++;
  if (createdSurfaceLists <= (fixture.hideChildForLists ?? 0)) {
    return {
      ...result,
      surfaces: surfaces.filter(({ id }) => id !== fixture.childSurfaceId),
    };
  }
  if (fixture.createdSurfaceListDelayMs)
    await delay(fixture.createdSurfaceListDelayMs);
  switch (fixture.createdSurfaceListFault) {
    case "type":
      return {
        ...result,
        surfaces: surfaces.map((row) =>
          row.id === fixture.childSurfaceId ? { ...row, type: "browser" } : row,
        ),
      };
    case "workspace":
      return { ...result, workspace_id: fixture.childSurfaceId };
    case "malformed":
      return { ...result, surfaces: [...surfaces, { id: "invalid" }] };
    case "rpc":
      throw new Error("surface list rejected");
    default:
      return result;
  }
}

function allocateSurface(params) {
  const surface = {
    id: fixture.childSurfaceId,
    pane_id: fixture.childPaneId,
    type: "terminal",
    cwd: params.working_directory,
  };
  if (!surfaces.some(({ id }) => id === surface.id)) surfaces.push(surface);
  return {
    surface_id: surface.id,
    workspace_id: fixture.workspaceId,
    pane_id: surface.pane_id,
  };
}

function writeInput(method, { surface_id: id, text }) {
  const terminal = terminals.get(id);
  if (terminal) {
    // Model Ghostty paste vs. keystrokes at the real Pi terminal boundary.
    const input =
      method === "terminal.paste"
        ? `\x1b[200~${text}\x1b[201~`
        : text.replaceAll("\n", "\r");
    terminal.process.stdin.write(input);
  } else {
    inputBySurface.set(id, (inputBySurface.get(id) ?? "") + text);
  }
}

function sendKey({ surface_id: id, key }) {
  if (key !== "enter") return;
  const terminal = terminals.get(id);
  const surface = surfaces.find((item) => item.id === id);
  if (terminal) {
    terminal.process.stdin.write("\r");
  } else if (surface && fixture.executeCommands) {
    const command = inputBySurface.get(id);
    if (!command)
      throw new Error("No command was staged for the child terminal");
    inputBySurface.delete(id);
    startTerminal(surface, command, { ...process.env, ...fixture.childEnv });
  }
}

async function handle({ method, params }) {
  if (shuttingDown) throw new Error("cmux fixture is stopping");
  switch (method) {
    case "system.capabilities":
      return { protocol: "cmux-socket", version: 2, methods: fixture.methods };
    case "system.identify":
      return resultForCaller(params);
    case "system.top":
      return fixture.top;
    case "surface.list":
      if (params.workspace_id !== fixture.workspaceId)
        throw new Error("workspace not found");
      if (fixture.surfaceListDelayMs) await delay(fixture.surfaceListDelayMs);
      return listSurfaces();
    case "surface.create":
    case "surface.split":
      return allocateSurface(params);
    case "surface.send_text":
    case "terminal.paste":
      writeInput(method, params);
      return {};
    case "surface.send_key": {
      sendKey(params);
      const moved = surfaces.find(({ id }) => id === params.surface_id);
      if (fixture.moveAfterEnter && moved) {
        surfaces.splice(surfaces.indexOf(moved), 1);
        writeFileSync(
          join(root, "moved-surface"),
          JSON.stringify({ workspace_id: fixture.moveAfterEnter, ...moved }),
        );
      }
      return {};
    }
    case "surface.focus":
      return {};
    case "surface.close": {
      const pendingAck = fixture.failPendingReplyOnClose;
      if (
        typeof pendingAck === "string" &&
        !existsSync(join(root, `release-${pendingAck}`))
      ) {
        writeFileSync(join(root, `fail-${pendingAck}`), "");
      }
      if (!params.force || fixture.rejectClose)
        throw new Error("terminal close rejected");
      const id = params.surface_id;
      await stopTerminal(id);
      const index = surfaces.findIndex((item) => item.id === id);
      if (index !== -1) surfaces.splice(index, 1);
      return { workspace_id: fixture.workspaceId, surface_id: id };
    }
    default:
      throw new Error(`Unsupported cmux fixture method ${method}`);
  }
}

const requestCounts = new Map();
async function waitForReplyGate(method) {
  const count = (requestCounts.get(method) ?? 0) + 1;
  requestCounts.set(method, count);
  const gate = `${method}:${count}`;
  if (!fixture.replyGates?.includes(gate)) return undefined;
  const deadline = performance.now() + 1_000;
  const released = join(root, `release-${gate}`);
  const failed = join(root, `fail-${gate}`);
  while (!existsSync(released) && !existsSync(failed)) {
    if (performance.now() >= deadline)
      throw new Error(`Parent timer did not release ${gate}`);
    await delay(5);
  }
  if (existsSync(failed) || fixture.failReplies?.includes(gate)) {
    const error = new Error(
      fixture.pendingAckCloseError ??
        "cmux surface closed before acknowledgement",
    );
    error.replyGate = gate;
    throw error;
  }
  return gate;
}

const server = createServer((socket) => {
  let buffered = "";
  socket.setEncoding("utf8");
  const onData = async (chunk) => {
    buffered += chunk;
    const newline = buffered.indexOf("\n");
    if (newline < 0) return;
    socket.off("data", onData);
    const request = JSON.parse(buffered.slice(0, newline));
    appendFileSync(logPath, `${JSON.stringify(request)}\n`);
    if (fixture.dropBeforeHandle?.includes(request.method)) {
      socket.end();
      return;
    }
    try {
      const result = await handle(request);
      if (fixture.dropReplies?.includes(request.method)) {
        socket.end();
        return;
      }
      const gate = await waitForReplyGate(request.method);
      socket.end(`${JSON.stringify({ id: request.id, ok: true, result })}\n`);
      if (gate) writeFileSync(join(root, `replied-${gate}`), "");
    } catch (error) {
      socket.end(
        `${JSON.stringify({ id: request.id, ok: false, error: { message: error.message } })}\n`,
      );
      if (typeof error.replyGate === "string")
        writeFileSync(join(root, `replied-error-${error.replyGate}`), "");
    }
  };
  socket.on("error", (error) => {
    if (error.code === "EPIPE" || error.code === "ECONNRESET") return;
    throw error;
  });
  socket.on("data", onData);
});

server.listen(socketPath, () => {
  if (fixture.parentCommand)
    startTerminal(surfaces[0], fixture.parentCommand, process.env);
  process.stdout.write("ready\n");
});

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close();
  await Promise.all([...terminals.keys()].map(stopTerminal));
}

process.once("SIGTERM", () => void shutdown());
process.once("SIGINT", () => void shutdown());
