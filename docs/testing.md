---
title: "Testing with Ambient Host State"
keywords: [testing, isolation, environment, host-state, multiplexers, wezterm]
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

## cmux socket contract and tarball first turn

Run `npm run test:cmux` for the controlled cmux socket contract tests and the
production `npm pack` consumer test. The consumer installs the tarball, loads its
registered tool in a fresh Pi agent directory, launches a real child Pi with a
mock provider, and checks that the same turn records a successful completion
and the expected response in the child's persisted session. A controlled Unix
socket fixture supplies `system.top` process ownership and exact surface APIs;
it is not evidence of compatibility with a live cmux app.

Before release, also run the live test in a disposable cmux instance on macOS
with telemetry/provider credentials disabled. Verify background creation and
visible split, first-turn completion, a follow-up, exact-surface input/focus/
status/cancel, rehydrate after reload, and fail-closed behavior when the app or
socket is unavailable. Confirm that a live child is never selected through an
inherited CMUX marker alone. Record the cmux version and any unsupported
capture/activity result; do not replace this gate with the controlled fixture.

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

For Herdr Core, `npm run test:herdr-core` checks first-turn completion with
a real Pi child and a mock provider. It copies the checkout into a temporary
package directory to simulate installation. It does not test the npm tarball.

## Verification

Run the focused suite, followed by the standard repository checks:

```sh
./node_modules/.bin/vitest run tests/multiplexer.test.ts
npm run typecheck
npm test
npm run format:check
npm run pack:check
```
