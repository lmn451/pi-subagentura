---
title: "JavaScript Runtime & Package Manager"
keywords: [pnpm, node, package manager, install, test, build]
---

# JavaScript Runtime & Package Manager

Use Node.js 22.23.2 or later and pnpm 12.31.0, as specified in
`package.json`. Keep npm available for release and consumer tests. Pi users
can still install the published package with `pi install npm:pi-subagentura`.

## Git worktrees

Run `pnpm run worktree:setup` in each new checkout. Worktree automation can
run `pnpm -C <path> run worktree:setup` after `git worktree add`. This runs
`pnpm install --frozen-lockfile` without changing shared Git hooks.

Keep the default pnpm store. Compare `pnpm store path` in worktrees on the
same volume. Each worktree has its own `node_modules`. Do not copy or link it
from another worktree. With a populated store, use
`pnpm install --offline --frozen-lockfile` to verify reuse.

Use `pnpm add` or `pnpm update` for dependency changes. Commit
`pnpm-lock.yaml` with the manifest. CI rejects npm lockfiles. Do not add an
install hook that requires pnpm: Pi uses npm for production installs.
