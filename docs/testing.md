---
title: "Testing with Ambient Host State"
keywords:
  [testing, isolation, environment, host-state, multiplexers, wezterm, kitty]
---

# Testing with Ambient Host State

Test processes inherit host state. Environment variables, `PATH`, the working
directory, running processes, and sockets can change which code path a test
reaches. Use this checklist when a test depends on any of them.

## Checklist

1. Identify every ambient input read by the code under test. Search for the
   relevant environment variables and other host-dependent lookups.
2. Save the original values before changing them. Preserve missing values as
   missing; do not replace them with empty strings.
3. Set the values needed by the test explicitly. Do not rely on the developer's
   terminal or CI runner having a clean environment.
4. Restore the original state in `afterEach` or `finally`, including when an
   assertion or setup step fails.
5. Exercise both polluted/inherited and clean states when they can select
   different behavior. Inject controlled marker values for the polluted case;
   explicitly unset relevant variables for the clean case.
6. Keep production safety behavior intact. If production code correctly fails
   closed when ambient context is unverified, isolate the test instead of
   weakening that behavior.
7. Establish the baseline before editing. Compare the failing case with the
   clean case, then rerun the focused test and the project's full checks after
   the fix. Report pre-existing failures separately from regressions.

For a test suite that owns a set of environment selectors, a full snapshot
preserves both present and absent values:

```ts
let originalEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  originalEnv = { ...process.env };
  for (const key of muxEnvironmentKeys) delete process.env[key];
});

afterEach(() => {
  process.env = originalEnv;
});
```

Set any selectors required by an individual case after the setup clears them.
The snapshot must be taken before cleanup, and restoration must happen after
each case.

## WezTerm example

WezTerm can pass `WEZTERM_PANE` and `WEZTERM_UNIX_SOCKET` to child processes.
Multiplexer tests must control both variables and restore the original
environment after each case. With those markers inherited, auto-selection can
recognize a WezTerm context that cannot be verified for the test process and
fail closed rather than selecting a fallback backend.

Before both selectors were included in the fixture's cleanup list, the focused
`tests/multiplexer.test.ts` run with `WEZTERM_PANE` and `WEZTERM_UNIX_SOCKET`
set had **41 passed and 5 failed**. With both explicitly unset, it had **46
passed and 0 failed**. This was test-environment leakage; runtime fail-closed
behavior was intentional and remains unchanged.

To exercise both states:

```sh
WEZTERM_PANE=10 WEZTERM_UNIX_SOCKET=/tmp/wezterm-test.sock \
  ./node_modules/.bin/vitest run tests/multiplexer.test.ts

env -u WEZTERM_PANE -u WEZTERM_UNIX_SOCKET \
  ./node_modules/.bin/vitest run tests/multiplexer.test.ts
```

## Herdr Core example: test the application launch

A multiplexer smoke test can pass while the real application fails to start.
The initial Herdr Core integration test used `/bin/sleep` and Bash's built-in
`printf`. Neither needs `PATH` to find an executable, so the test missed a
startup failure: the new terminal didn't load the parent's Zsh configuration
and couldn't find `pi` or `node` on its restricted `PATH`.

Keep the backend smoke test, but also execute the production launch command in
a child process with a controlled environment. In the regression test, the
parent's `PATH` points to test doubles for `pi` and `node`, while the child's
initial `PATH` excludes them. The test verifies that the launch wrapper uses the
parent's `PATH` and invokes both executables. It does not depend on the host's
shell startup files or installed tools.

```sh
./node_modules/.bin/vitest run tests/herdr-core-launch-path.test.ts
```

## cmux socket contract and tarball lifecycle

Run `pnpm run test:cmux` for the controlled socket tests and the `npm pack`
consumer test. The consumer loads the installed package in a fresh Pi agent
directory and uses its registered tools to launch a real child Pi with a mock
provider. It checks the first turn and a multiline follow-up in the child's
persisted session and completion artifacts. The fixture supplies TTY-based
`system.identify` replies and the surface API; it does not test a live cmux app.

Before release, also run the live test in a disposable cmux instance on macOS
with telemetry/provider credentials disabled. Verify background creation and
visible split, first-turn completion, a follow-up, exact-surface input/focus/
status/cancel, rehydrate after reload, and fail-closed behavior when the app or
socket is unavailable. Confirm that a live child is never selected through an
inherited CMUX marker alone. Record the cmux version and any unsupported
capture/activity result; do not replace this gate with the controlled fixture.

## kitty: fake binary, scrubbed markers, and a disposable instance

kitty exports `KITTY_WINDOW_ID` and `KITTY_LISTEN_ON` to every window, and the
backend drives whatever socket those markers name. A test that inherited them
could type into, focus, or close windows in the developer's own kitty, so
`tests/setup-routing-env.ts` deletes every `KITTY_*` variable from each Vitest
worker before any test runs (`KITTY_WINDOW_ID`, `KITTY_LISTEN_ON`, `KITTY_PID`,
`KITTY_PUBLIC_KEY`, `KITTY_RC_PASSWORD`, and any other `KITTY_` name). A test
that needs kitty markers sets synthetic values itself and restores them.

CI does not run kitty: `pnpm test` covers the backend through a fake `kitty`
executable, and the real-kitty suite below is opt-in.

### Fake-binary contract

`tests/multiplexer-kitty.test.ts` puts `tests/helpers/fake-kitty.mjs` on
`PATH` as `kitty`. The fake never opens a socket; its state is the JSON file
named by `FAKE_KITTY_STATE`, and every call is appended to `calls.ndjson`
beside it. It rejects calls without the state's exact `--to` address or
without `--use-password=never`, and implements the subset the backend uses:

- `ls` (optionally `--match`): OS windows with `id` and `is_focused`, tabs with
  `id`, `is_active`, and `is_focused`, and windows with `id`, `pid`,
  `is_focused`, `is_active`, and `user_vars`. A filtered listing keeps only
  matching windows and drops empty tabs and OS windows; no match exits 1.
- Focus as kitty reports it: the state holds the OS window's focus, each OS
  window's active tab, and each tab's active window. A window is listed as
  focused when it is its tab's active window and its OS window is focused,
  even when that tab is in the background. A per-entry `ls` override lists
  malformed or missing flags.
- `launch`: records the argv, adds a tab (`--type=tab`) or a window in the
  matched tab, stores `--var` values in `user_vars`, and prints the new id.
  With `--keep-focus` a new tab stays inactive while its window is that tab's
  active window, and a new window in the parent's tab does not become active.
- `send-text --stdin`, `send-key`, `get-text --extent`, `focus-window` (which
  activates the window's tab and focuses its OS window), and
  `close-window --ignore-no-match`. Like kitty, `send-text` and `send-key`
  exit 0 when no window matches.
- A shell in each window launched with `-i`: on `send-key enter`, the text
  sent since the last Enter runs detached under `/bin/bash -c` in the window's
  cwd, and its pid is appended to `shells.ndjson` so tests can wait for it.
- Match expressions `id:N`, `window_id:N`, `var:k=v`, joined with `and`.
- Fault injection per subcommand: delay (before or after the effect), exit
  code with stderr, replacement or oversize stdout, wrong-tab placement, a
  close that leaves the window open, and a send that exits 0 without
  delivering anything.

The real-kitty suite checks this contract: real `ls` output must carry the OS
window's `is_focused`, the tab's `is_active`, and the window's `id`, `pid`,
`is_focused`, and `user_vars` with the same types as the fake, filtered
listings must contain only the matched window, and an unmatched `ls` must fail
while `close-window --ignore-no-match`, `send-text`, and `send-key` succeed.

### Real-kitty suite

`tests/kitty.integration.test.ts` is excluded from `pnpm test`, `test:unit`,
and `coverage:check`, and runs only with `pnpm run test:kitty`. It skips unless
both `PI_SUBAGENTURA_TEST_KITTY_LISTEN_ON` and
`PI_SUBAGENTURA_TEST_KITTY_WINDOW_ID` are set. The backend is tested with
kitty **0.51.1**, the release whose remote-control flags it was verified
against (`launch --keep-focus --next-to --var`, `send-text --stdin
--bracketed-paste`, `get-text --extent`, `close-window --ignore-no-match`,
`--use-password=never`). The runtime does not check kitty versions; only this
opt-in suite fails on a `kitty --version` older than the tested release. The
auto-ownership test also requires kitty auto-detection (`mux: "auto"`
selecting kitty from verified `KITTY_WINDOW_ID`/`KITTY_LISTEN_ON` markers),
which is part of the backend.

Before any kitty command, `tests/helpers/kitty-integration-guard.ts` fails the
suite (it does not skip) when:

- the address is not a `unix:/absolute` socket path (`unix:@`, `tcp:`, and
  `fd:` are refused) or the path is not normalized;
- the address matches `KITTY_LISTEN_ON` from the current environment or from
  the exec-time environment of the test worker or its parent (read from
  `/proc/<pid>/environ` on Linux or `ps -E` on macOS, because test setup has
  already scrubbed `process.env`), compared verbatim, by canonical path, and
  by inode;
- an inherited environment cannot be proven read (no `PATH` entry; macOS `ps`
  exits 0 but omits environments it will not expose) or an inherited
  `KITTY_LISTEN_ON` contains whitespace, which `ps` output cannot delimit;
- the socket directory is not a direct child of a temporary directory, is not
  owned by the current user, or is group/world writable;
- the directory lacks `pi-subagentura-kitty-test.json` naming exactly this
  address (written by the start helper); or
- nothing is listening at the socket.

The conventional `unix:/tmp/…` addresses (for example `listen_on
unix:/tmp/mykitty` in `kitty.conf`) are directly in `/tmp`, so the
direct-child rule refuses them too. Every command the suite sends uses
`--to=<verified address>` and an environment without `KITTY_*` variables.

Procedure (macOS or Linux, from any shell, including one inside kitty):

```sh
eval "$(node tests/helpers/kitty-disposable.mjs start)"
pnpm run test:kitty
node tests/helpers/kitty-disposable.mjs stop "$PI_SUBAGENTURA_TEST_KITTY_DIR"
unset PI_SUBAGENTURA_TEST_KITTY_LISTEN_ON PI_SUBAGENTURA_TEST_KITTY_WINDOW_ID PI_SUBAGENTURA_TEST_KITTY_DIR
```

`start` creates a private directory under the system temp directory, writes
the marker, and launches
`kitty --single-instance=no --config=NONE -o allow_remote_control=socket-only
-o scrollback_lines=40000 --listen-on unix:<dir>/pi-kitty-test.sock
/bin/bash --noprofile --norc -i` with every `KITTY_*` and multiplexer marker
removed from its environment. The initial program keeps the user's shell
startup files (for example, one that starts tmux) out of the instance. It then
lists the new instance through that socket only, prints the discovery command
and window id on stderr, and prints `export` lines on stdout. `--config=NONE`
keeps the user's `kitty.conf` (startup sessions, `listen_on`, mappings) out
of the run; the larger scrollback lets the capture test exceed the 1 MiB read
ceiling. If kitty cannot be spawned, `start` removes the directory. `stop`
signals only the recorded pid, and only while its command line still names
the marker's socket. It removes the directory only after `ps` confirms the
pid is gone (waiting up to 5 s) and otherwise keeps it and says so. If `stop`
refuses, close the disposable OS window by hand and run `stop` again.

The suite verifies background tab placement in the parent's OS window and
visible window placement in the parent's tab, both with focus unchanged;
exact delivery of text that starts with `-`, contains backslashes, and spans
lines, through both `send-text --stdin` paths plus Enter; bounded capture and
the `--extent=screen` fallback after scrollback overflow; activity from
effective focus (the OS window is focused, the tab is active, and the window
is focused, since kitty lists a background tab's active window as focused);
focus; the overlay viewer; nonce mismatch as `unknown` (and a kill with
a stale nonce leaving the window open); a kill confirmed by a listing; and
auto ownership from `tests/helpers/kitty-ownership-probe.mjs` running inside a
disposable window, including refusal of a marker that names another window.
The focus test raises the disposable OS window and gives it keyboard focus:
**do not type while `pnpm run test:kitty` runs**, or keystrokes can land in the
disposable kitty and disturb the send and capture assertions.

### Live checklist

Run before a release that changes the kitty backend, in a disposable instance
with telemetry and provider credentials disabled. Record the kitty version.

1. `pnpm run test:kitty` passes against the disposable instance.
2. In a shell inside the disposable kitty, start Pi from this checkout with
   `mux: "auto"` and confirm it selects kitty. With `TMUX` also exported in
   that shell, confirm auto selection fails closed instead of guessing.
3. Launch a background child and a visible child; confirm the tab and the
   split appear beside the parent and keyboard focus stays in the parent.
4. Send a multiline follow-up; confirm the child receives it intact.
5. Open the supervisor; check status, capture, focus, the native overlay
   viewer, and cancel. Confirm cancel closes only that child.
6. Reload Pi; confirm rehydration finds the same windows by id and nonce.
7. Close a child window by hand; confirm Pi reports it dead, not unknown.
8. Delete the disposable kitty's socket file; confirm its children report
   unknown and cancellation is refused while the child keeps running.
9. Restart with a password-only `remote_control_password` and no
   `allow_remote_control`; confirm launch fails with a clear error.

## Verify the installed package through the first child turn

When a change affects interactive launch or packaging, run the production
launch path with the package installed from `npm pack` in a scratch consumer.
Use a temporary Pi agent directory, project, and multiplexer session. Use a
mock provider so the test needs no live account or model. Confirm that Pi
loads the installed package, not the source checkout or a second copy.

Call the registered `subagent_interactive` tool. Verify that the terminal
opens, the child starts its first turn, and that same turn records a
successful `completion` with the expected output. Check the output through the
parent tool if the change affects delivery. Terminal allocation, a visible Pi
UI, or a checkout-only test does not prove the installed package works.

For Herdr Core, `pnpm run test:herdr-core` checks a first turn with a real Pi
child and a mock provider. A separate test installs the npm tarball in a
private profile. It runs `/new` in a disposable Core session, checks that both
levels of child terminals and Pi processes exit, and verifies that an
unrelated terminal stays live.

## Verification

Run the focused suite, followed by the standard repository checks:

```sh
./node_modules/.bin/vitest run tests/multiplexer.test.ts
pnpm run typecheck
pnpm test
pnpm run format:check
pnpm run pack:check
```
