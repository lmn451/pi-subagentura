import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { spawn } from "node:child_process";

const [socketPath, logPath, fixtureArg] = process.argv.slice(2);
const loadFixture = () =>
  JSON.parse(
    fixtureArg.startsWith("@")
      ? readFileSync(fixtureArg.slice(1), "utf8")
      : fixtureArg,
  );
const initial = loadFixture();
const surfaces = [
  {
    id: initial.surfaceId,
    pane_id: initial.paneId,
    type: "terminal",
  },
];
const inputBySurface = new Map();
const childBySurface = new Map();

const server = createServer((socket) => {
  let buffered = "";
  socket.on("data", (chunk) => {
    buffered += chunk.toString("utf8");
    const newline = buffered.indexOf("\n");
    if (newline < 0) return;
    const request = JSON.parse(buffered.slice(0, newline));
    const fixture = loadFixture();
    appendFileSync(logPath, `${JSON.stringify(request)}\n`);
    let result = {};
    switch (request.method) {
      case "system.capabilities":
        result = {
          protocol: "cmux-socket",
          version: 2,
          methods: fixture.methods,
        };
        break;
      case "system.top":
        result = fixture.top;
        break;
      case "surface.list":
        result = { surfaces };
        break;
      case "surface.create":
      case "surface.split": {
        const child = {
          id: fixture.childSurfaceId,
          pane_id: fixture.childPaneId,
          type: "terminal",
          cwd: request.params.working_directory,
        };
        if (!surfaces.some((surface) => surface.id === child.id)) {
          surfaces.push(child);
        }
        result = {
          surface_id: fixture.childSurfaceId,
          workspace_id: fixture.workspaceId,
          pane_id: fixture.childPaneId,
        };
        break;
      }
      case "surface.send_text": {
        const id = request.params.surface_id;
        inputBySurface.set(
          id,
          (inputBySurface.get(id) ?? "") + request.params.text,
        );
        break;
      }
      case "surface.send_key": {
        const id = request.params.surface_id;
        if (request.params.key === "enter") {
          const command = inputBySurface.get(id) ?? "";
          inputBySurface.delete(id);
          if (fixture.executeCommands === true) {
            const surface = surfaces.find((item) => item.id === id);
            const child = spawn("/bin/bash", ["-c", command], {
              cwd: surface?.cwd ?? fixture.cwd,
              env: {
                ...process.env,
                ...fixture.childEnv,
                CMUX_SOCKET_PATH: socketPath,
                CMUX_WORKSPACE_ID: fixture.workspaceId,
                CMUX_SURFACE_ID: id,
              },
              stdio: "ignore",
            });
            childBySurface.set(id, child);
            child.once("error", () => childBySurface.delete(id));
            child.once("exit", () => childBySurface.delete(id));
          }
        }
        break;
      }
      case "surface.focus":
        break;
      case "surface.close": {
        const id = request.params.surface_id;
        const child = childBySurface.get(id);
        child?.kill("SIGTERM");
        childBySurface.delete(id);
        for (let index = surfaces.length - 1; index >= 0; index--) {
          if (surfaces[index].id === id) surfaces.splice(index, 1);
        }
        break;
      }
    }
    socket.end(`${JSON.stringify({ id: request.id, ok: true, result })}\n`);
  });
});

server.listen(socketPath, () => process.stdout.write("ready\n"));
