#!/usr/bin/env node
import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const start = Date.now();
const statePath = process.env.FAKE_KITTY_STATE;
if (!statePath) fail("FAKE_KITTY_STATE is not set", 2);
const callsPath =
  process.env.FAKE_KITTY_CALLS ?? join(dirname(statePath), "calls.ndjson");
const shellsPath = join(dirname(statePath), "shells.ndjson");
const state = JSON.parse(readFileSync(statePath, "utf8"));
const argv = process.argv.slice(2);
let stdin = "";

function fail(message, code = 1) {
  if (statePath) log();
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function save() {
  const temporary = `${statePath}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(state, null, 2));
  renameSync(temporary, statePath);
}

function log() {
  appendFileSync(
    callsPath,
    `${JSON.stringify({
      argv,
      stdin,
      start,
      end: Date.now(),
      hasPassword: "KITTY_RC_PASSWORD" in process.env,
    })}\n`,
  );
}

function parseOptions(args) {
  const options = new Map();
  const positional = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") {
      positional.push(...args.slice(index + 1));
      break;
    }
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const key = eq < 0 ? arg.slice(2) : arg.slice(2, eq);
    const value = eq < 0 ? true : arg.slice(eq + 1);
    options.set(key, [...(options.get(key) ?? []), value]);
  }
  const one = (key) => options.get(key)?.at(-1);
  return { options, one, positional };
}

function* locations() {
  for (const osWindow of state.osWindows)
    for (const tab of osWindow.tabs)
      for (const window of tab.windows) yield { osWindow, tab, window };
}

function matches(expression, { tab, window }) {
  return expression.split(" and ").every((term) => {
    const colon = term.indexOf(":");
    const field = term.slice(0, colon);
    const value = term.slice(colon + 1);
    if (field === "id") return String(window.id) === value;
    if (field === "window_id")
      return tab.windows.some((entry) => String(entry.id) === value);
    if (field === "var") {
      const eq = value.indexOf("=");
      return window.user_vars?.[value.slice(0, eq)] === value.slice(eq + 1);
    }
    fail(`unsupported match field ${field}`, 2);
  });
}

function matching(expression) {
  return [...locations()].filter((location) => matches(expression, location));
}

function takeFault(sub) {
  const faults = state.faults ?? [];
  const index = faults.findIndex(
    (fault) => fault.sub === sub && (!fault.when || argv.includes(fault.when)),
  );
  if (index < 0) return undefined;
  const fault = faults[index];
  if (fault.times !== undefined && --fault.times <= 0) faults.splice(index, 1);
  save();
  return fault;
}

function windowJson(window, osFocused) {
  const {
    received: _received,
    ls: _ls,
    shell: _shell,
    pending: _pending,
    ...rest
  } = window;
  const active = window.is_active === true;
  return withOverrides(
    {
      ...rest,
      is_focused: active && osFocused,
      is_active: active,
      env: { SECRET_ENV_MARKER: "fake-kitty-environment" },
    },
    window.ls,
  );
}

function withOverrides(entry, overrides) {
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (value === null) delete entry[key];
    else entry[key] = value;
  }
  return entry;
}

function ls(one) {
  const match = one("match");
  const selected = match === undefined ? [...locations()] : matching(match);
  if (match !== undefined && selected.length === 0) fail("No matching windows");
  const output = state.osWindows
    .map((osWindow) => {
      const osFocused = osWindow.is_focused === true;
      return withOverrides(
        {
          id: osWindow.id,
          is_focused: osFocused,
          is_active: osWindow.is_active ?? osFocused,
          tabs: osWindow.tabs
            .map((tab) =>
              withOverrides(
                {
                  id: tab.id,
                  is_focused: tab.is_active === true && osFocused,
                  is_active: tab.is_active === true,
                  windows: tab.windows
                    .filter((window) =>
                      selected.some((location) => location.window === window),
                    )
                    .map((window) => windowJson(window, osFocused)),
                },
                tab.ls,
              ),
            )
            .filter((tab) => match === undefined || tab.windows.length > 0),
        },
        osWindow.ls,
      );
    })
    .filter((osWindow) => match === undefined || osWindow.tabs.length > 0);
  return JSON.stringify(output);
}

function activate(osWindow, tab, window) {
  for (const entry of tab.windows) entry.is_active = entry === window;
  for (const entry of osWindow.tabs) entry.is_active = entry === tab;
}

function repairActive() {
  for (const osWindow of state.osWindows) {
    for (const tab of osWindow.tabs)
      if (!tab.windows.some((window) => window.is_active === true))
        tab.windows.at(-1).is_active = true;
    const last = osWindow.tabs.at(-1);
    if (last && !osWindow.tabs.some((tab) => tab.is_active === true))
      last.is_active = true;
  }
}

function launch(one, options, positional, fault) {
  const parent = matching(one("match") ?? "")[0];
  if (!parent) fail("No matching tabs");
  const vars = {};
  for (const entry of options.get("var") ?? []) {
    const eq = entry.indexOf("=");
    vars[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  const window = {
    id: state.nextWindowId++,
    pid: 5000 + state.nextWindowId,
    is_active: false,
    title: one("title") ?? "",
    cwd: one("cwd") ?? "",
    cmdline: positional,
    user_vars: vars,
    received: [],
  };
  const type = one("type") ?? "window";
  if (type !== "overlay" && positional.includes("-i")) window.shell = true;
  const newTab = (type === "tab") !== Boolean(fault?.wrongTab);
  let tab = parent.tab;
  if (newTab) {
    window.is_active = true;
    tab = {
      id: state.nextTabId++,
      is_active: false,
      title: one("tab-title") ?? "",
      windows: [window],
    };
    parent.osWindow.tabs.push(tab);
  } else {
    parent.tab.windows.push(window);
  }
  if (one("keep-focus") !== true) activate(parent.osWindow, tab, window);
  if (type === "overlay" && !fault?.skipProgram && positional.length > 0)
    spawn(positional[0], positional.slice(1), {
      detached: true,
      stdio: [
        "ignore",
        process.env.FAKE_KITTY_OVERLAY_OUT
          ? openSync(process.env.FAKE_KITTY_OVERLAY_OUT, "w")
          : "ignore",
        "ignore",
      ],
    }).unref();
  return `${window.id}\n`;
}

function runLine(window, line) {
  const child = spawn("/bin/bash", ["-c", line], {
    cwd: window.cwd || process.cwd(),
    detached: true,
    stdio: "ignore",
  });
  appendFileSync(shellsPath, `${JSON.stringify({ pid: child.pid, line })}\n`);
  child.unref();
}

function command(sub, one, options, positional, fault) {
  switch (sub) {
    case "ls":
      return ls(one);
    case "launch":
      return launch(one, options, positional, fault);
    case "send-text": {
      if (fault?.drop) return "";
      for (const { window } of matching(one("match") ?? "")) {
        window.received.push({
          text: stdin,
          bracketedPaste: one("bracketed-paste") ?? "disable",
        });
        if (window.shell) window.pending = (window.pending ?? "") + stdin;
      }
      return "";
    }
    case "send-key": {
      if (fault?.closeBeforeDelivery)
        command("close-window", one, options, [], undefined);
      if (fault?.drop) return "";
      for (const { window } of matching(one("match") ?? "")) {
        window.received.push({ keys: positional });
        if (window.shell && positional.includes("enter")) {
          runLine(window, window.pending ?? "");
          window.pending = "";
        }
      }
      return "";
    }
    case "get-text": {
      const [target] = matching(one("match") ?? "");
      if (!target) fail("No matching windows");
      const text = state.text?.[String(target.window.id)] ?? {};
      return text[one("extent") ?? "screen"] ?? text.all ?? "";
    }
    case "focus-window": {
      const targets = matching(one("match") ?? "");
      if (targets.length === 0) fail("No matching windows");
      const [{ osWindow, tab, window }] = targets;
      activate(osWindow, tab, window);
      for (const entry of state.osWindows)
        entry.is_focused = entry === osWindow;
      return "";
    }
    case "close-window": {
      const targets = matching(one("match") ?? "");
      if (targets.length === 0 && one("ignore-no-match") !== true)
        fail("No matching windows");
      if (fault?.keep) return "";
      for (const { tab, window } of targets)
        tab.windows.splice(tab.windows.indexOf(window), 1);
      for (const osWindow of state.osWindows)
        osWindow.tabs = osWindow.tabs.filter((tab) => tab.windows.length > 0);
      repairActive();
      return "";
    }
    default:
      fail(`unsupported subcommand ${sub}`, 2);
  }
}

async function main() {
  if (argv[0] !== "@") fail("expected the remote-control @ form", 2);
  let index = 1;
  const globals = [];
  while (argv[index]?.startsWith("--")) globals.push(argv[index++]);
  if (!globals.includes(`--to=${state.to}`))
    fail("Failed to connect to the expected --to address");
  if (state.to.startsWith("unix:/") && !existsSync(state.to.slice(5)))
    fail(`Failed to connect to ${state.to}`);
  if (!globals.includes("--use-password=never"))
    fail("password negotiation must be disabled", 2);
  const sub = argv[index];
  const { options, one, positional } = parseOptions(argv.slice(index + 1));
  if (one("stdin") === true) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    stdin = Buffer.concat(chunks).toString("utf8");
  }
  const fault = takeFault(sub);
  const pause = () =>
    new Promise((resolve) => setTimeout(resolve, fault?.delayMs ?? 0));
  if (!fault?.afterEffect) await pause();
  if (fault?.exitCode !== undefined) {
    fail(fault.stderr ?? "fault injected", fault.exitCode);
  }
  let output = command(sub, one, options, positional, fault);
  save();
  if (fault?.stdout !== undefined) output = fault.stdout;
  if (fault?.oversizeBytes !== undefined)
    output = "x".repeat(fault.oversizeBytes);
  log();
  if (fault?.afterEffect) await pause();
  process.stdout.write(output);
}

await main();
