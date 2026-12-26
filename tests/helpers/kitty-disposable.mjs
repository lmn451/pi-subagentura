#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const MARKER = "pi-subagentura-kitty-test.json";
const SOCKET = "pi-kitty-test.sock";
const MUX_MARKERS =
  /^(KITTY_.*|TMUX|TMUX_PANE|ZELLIJ.*|HERDR_.*|HC_TERMINAL_.*|WEZTERM_.*|CMUX_.*|REX_.*|TERM_PROGRAM|TERM_PROGRAM_VERSION)$/;

function say(message) {
  process.stderr.write(`${message}\n`);
}

function die(message) {
  say(`kitty-disposable: ${message}`);
  process.exit(1);
}

function shellQuote(value) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function cleanEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (MUX_MARKERS.test(key)) delete env[key];
  return env;
}

function rc(listenOn, args) {
  return execFileSync(
    "kitty",
    ["@", `--to=${listenOn}`, "--use-password=never", ...args],
    {
      encoding: "utf8",
      timeout: 5_000,
      env: cleanEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function start() {
  const root = realpathSync(tmpdir());
  const directory = realpathSync(mkdtempSync(join(root, "pi-kitty-test-")));
  const abandon = (message) => {
    rmSync(directory, { recursive: true, force: true });
    die(message);
  };
  const socket = join(directory, SOCKET);
  const listenOn = `unix:${socket}`;
  if (Buffer.byteLength(socket) > 100)
    abandon(`socket path is too long for a unix socket: ${socket}`);
  if (listenOn === process.env.KITTY_LISTEN_ON)
    abandon("refusing to reuse the ambient KITTY_LISTEN_ON");
  const markerPath = join(directory, MARKER);
  const marker = { listenOn, createdAt: new Date().toISOString() };
  writeFileSync(markerPath, JSON.stringify(marker), { mode: 0o600 });

  const child = spawn(
    "kitty",
    [
      "--single-instance=no",
      "--config=NONE",
      "-o",
      "allow_remote_control=socket-only",
      "-o",
      "scrollback_lines=40000",
      "--listen-on",
      listenOn,
      "--directory",
      directory,
      "/bin/bash",
      "--noprofile",
      "--norc",
      "-i",
    ],
    { detached: true, stdio: "ignore", env: cleanEnv() },
  );
  child.on("error", () => undefined);
  if (child.pid === undefined) abandon("could not start kitty");
  child.unref();
  writeFileSync(markerPath, JSON.stringify({ ...marker, pid: child.pid }), {
    mode: 0o600,
  });

  const stopHint = `stop it with: node tests/helpers/kitty-disposable.mjs stop ${shellQuote(directory)}`;
  let windows = [];
  let lastError;
  for (let attempt = 0; attempt < 100 && windows.length === 0; attempt++) {
    sleep(150);
    if (!existsSync(socket)) continue;
    try {
      const listing = JSON.parse(rc(listenOn, ["ls"]));
      windows = listing.flatMap((osWindow) =>
        osWindow.tabs.flatMap((tab) => tab.windows),
      );
    } catch (error) {
      lastError = error;
    }
  }
  const window = windows.find((entry) => entry.is_active) ?? windows[0];
  if (!window)
    die(
      `kitty (pid ${child.pid}) listed no window on ${listenOn} (${lastError?.message ?? "no listing"}); ${stopHint}`,
    );

  say(`Started disposable kitty pid ${child.pid} listening on ${listenOn}`);
  say("Window-id discovery used:");
  say(
    `  kitty @ --to=${shellQuote(listenOn)} --use-password=never ls  # window ${window.id}`,
  );
  say(stopHint.replace(/^s/, "S"));
  process.stdout.write(
    [
      `export PI_SUBAGENTURA_TEST_KITTY_LISTEN_ON=${shellQuote(listenOn)}`,
      `export PI_SUBAGENTURA_TEST_KITTY_WINDOW_ID=${shellQuote(String(window.id))}`,
      `export PI_SUBAGENTURA_TEST_KITTY_DIR=${shellQuote(directory)}`,
      "",
    ].join("\n"),
  );
}

function processCommand(pid) {
  try {
    return execFileSync("ps", ["-ww", "-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    if (error?.status === 1 && !String(error.stdout ?? "").trim())
      return undefined;
    die(`could not inspect pid ${pid}: ${error?.message ?? error}`);
  }
}

function stop(directoryArg) {
  if (!directoryArg) die("usage: kitty-disposable.mjs stop <directory>");
  let directory;
  try {
    directory = realpathSync(directoryArg);
  } catch {
    die(`refusing to stop: ${directoryArg} does not exist`);
  }
  if (dirname(directory) !== realpathSync(tmpdir()))
    die("refusing to stop: the directory is not a direct temp subdirectory");
  const markerPath = join(directory, MARKER);
  let marker;
  try {
    if (!lstatSync(markerPath).isFile()) throw new Error("not a file");
    marker = JSON.parse(readFileSync(markerPath, "utf8"));
  } catch {
    die(`refusing to stop: no readable ${MARKER} in ${directory}`);
  }
  if (
    typeof marker?.listenOn !== "string" ||
    dirname(marker.listenOn.slice("unix:".length)) !== directory
  )
    die("refusing to stop: the marker names another socket");
  if (Number.isSafeInteger(marker.pid) && marker.pid > 1) {
    const command = processCommand(marker.pid);
    if (command !== undefined) {
      if (!command.includes(marker.listenOn))
        die(
          `refusing to stop pid ${marker.pid}: it is not the disposable kitty`,
        );
      try {
        process.kill(marker.pid, "SIGTERM");
        say(`Sent SIGTERM to disposable kitty pid ${marker.pid}`);
      } catch (error) {
        if (error?.code !== "ESRCH") die(`could not signal: ${error.message}`);
      }
      let gone = false;
      for (let attempt = 0; attempt < 50 && !gone; attempt++) {
        gone = processCommand(marker.pid) === undefined;
        if (!gone) sleep(100);
      }
      if (!gone)
        die(
          `pid ${marker.pid} is still running after 5 s; kept ${directory}. ` +
            "Close the disposable kitty window, then run stop again.",
        );
    }
  }
  rmSync(directory, { recursive: true, force: true });
  say(`Removed ${directory}`);
}

const [command, argument] = process.argv.slice(2);
if (command === "start") start();
else if (command === "stop") stop(argument);
else die("usage: kitty-disposable.mjs start | stop <directory>");
