# Contributing

Thanks for contributing to `pi-subagentura`.

## Local development

Use Node.js 22.23.2 or newer and pnpm 12.31.0. See [worktree setup](docs/bun.md).

```bash
pnpm install --frozen-lockfile
pnpm run hooks:install
pnpm run typecheck
pnpm test
pnpm run pack:check
```

Vitest discovery is limited to the root `tests/**/*.test.ts` tree, so nested
repositories and worktrees are not collected as tests.

`pnpm run typecheck` also runs an incremental strict-core check. The dependency-light
identifier and usage modules and the public workflow declarations enable
`noUncheckedIndexedAccess` and `exactOptionalPropertyTypes` in
`tsconfig.core.json`; compile-only negative contracts live under `typechecks/`
and in the public workflow declaration tests. Expand that scope only after
fixing the newly included modules, rather than weakening their checks or
enabling both flags across unrelated SDK integration code in one change.

`tsconfig.worker.json` separately checks the JavaScript worker and RPC decoder
with `allowJs` and `checkJs`. Keep that check in `pnpm run typecheck`: a
hand-maintained declaration describes a JavaScript module's exports but does
not check its implementation.

## CI workflow and merge gates

Pull requests are validated by the `pull_request` workflow trigger; branch pushes
run automatically only for `master`. A newer commit cancels only the superseded
run for the same pull request. Scheduled and manual runs retain the deeper
random-order and mutation checks.

The `Protect master` repository ruleset must require these stable CI check names:

- `Minimum Node 22.23.2`
- `Test (Pi 1.2.0)`
- `Test (Pi latest)`

The separate minimum-Node check makes runtime support visible rather than hiding
it inside the Pi SDK matrix. `Test (Pi 1.2.0)` tests the minimum supported Pi
SDK, 1.2.0; development dependencies pin Pi SDK 1.4.0, and `Test (Pi latest)`
tests the latest published SDK. Keep all three check names synchronized with
the repository ruleset.

### Real Herdr integration coverage

Both Pi SDK matrix legs run Herdr on GitHub-hosted Ubuntu. CI downloads the
pinned Herdr 0.9.0 Linux binary, verifies its SHA-256, and runs:

```bash
pnpm run test:herdr:headless
```

With Herdr installed, the same command works locally on Linux or macOS; it
does not require an existing Herdr pane. The harness starts a headless server
in a temporary named session with isolated configuration, state, and sockets.
It creates a real managed pane and runs `pnpm run test:herdr` there. Before
Vitest starts, it checks the binary, all three injected `HERDR_*` markers, and
the live pane. A successful run must report at least 14 passed tests, with no
skips, todos, or failures. Adding more tests does not require changing that
minimum.

Startup, test execution, and shutdown are bounded. The harness stops its server
on completion or interruption; it never targets a developer's existing Herdr
session. Failures retain the temporary directory printed in the output. Set
`SUBAGENTURA_HERDR_DIAGNOSTICS` to copy logs and the Vitest JSON report to a
chosen directory; CI uploads these as `herdr-<Pi version>` artifacts. If the
test pane or socket disappears, the job fails. Rerun the command or CI job to
create a fresh server; there is no persistent runner to recover or keep online.

This coverage is part of the existing required `Test (Pi ...)` checks for PRs
and master, rather than a manual self-hosted job. Fork PRs use disposable
GitHub-hosted runners. It is not a separate tag-publish gate. When upgrading
Herdr, update both the version and checksum in `.github/workflows/ci.yml` and
verify both SDK legs. The current suite covers the multiplexer contract;
full child Pi launch, completion, and rehydration remain a separate coverage
extension.

## Property and mutation testing

Property tests run as part of `pnpm test`; use the focused command while
developing them:

```bash
pnpm run test:property
```

The suite defaults to 100 runs with fixed seed `424242`. This keeps routine
runs deterministic and bounded. Override `FC_NUM_RUNS` (maximum 10,000) or
`FC_SEED` when exploring. When fast-check reports a failing seed and path,
replay only the named property so the path is not applied to unrelated
properties:

```bash
FC_SEED=123 FC_PATH="0:1:0" pnpm run test:property -t "property name"
```

The standard test suite can also run with files and tests shuffled. CI runs this
extra pass only on scheduled and manual workflows. The focused script uses a
fixed seed so failures replay exactly:

```bash
pnpm run test:random
```

Explore another order by omitting the seed, and replay a reported order by
passing it explicitly:

```bash
pnpm test --sequence.shuffle
pnpm test --sequence.shuffle --sequence.seed=123
```

The Stryker pilot is non-gating and can be run locally:

```bash
pnpm run mutation:pilot
```

It mutates only `src/completion-presentation.ts` and runs that module's direct
unit and property tests. The pilot excludes integration, process, multiplexer,
and TUI suites and has no breaking score threshold. CI runs it only on scheduled
and manual workflows, with `continue-on-error` on the pinned SDK leg, so mutation
results never gate a pull request. Local configuration or test-runner failures
still return a non-zero exit code.

For model resolution behavior, see [architecture §5.2](architecture.md#52-context-and-model-selection).

## Guidelines

- Keep changes focused and minimal
- Follow existing code style
- Add or update tests when behavior changes
- Use conventional commits when preparing commits

## Release flow

See [Publishing](./docs/publish.md) for the full release procedure, from the
reviewed release PR to tagging, verification, and recovery.

## Reporting issues

Please include:

- what you expected
- what happened instead
- Pi version
- package version
- reproduction steps
