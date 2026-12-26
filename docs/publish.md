---
title: "Publishing Workflow"
keywords: [publish, release, version, tag, node, oidc, trusted publisher]
---

# Publishing

This is the release procedure for `pi-subagentura`. Prepare a reviewed release
PR, then tag the merged commit on `master`. The tag triggers
[`.github/workflows/publish.yml`](../.github/workflows/publish.yml).

## Before merge: prepare and review the release PR

From the repository root, replace the example version with the intended
release version. If dependencies are not installed, run `npm ci` before the
verification suite.

```bash
VERSION=3.4.5
git fetch origin master --tags
git switch -c "release/v$VERSION" origin/master
npm version "$VERSION" --no-git-tag-version
```

This updates `package.json` and `package-lock.json` without creating a tag.
Move the `Unreleased` entries in [CHANGELOG.md](../CHANGELOG.md) into a section
for the same version. Run the full verification suite before you commit:

```bash
npm run typecheck
npm test
npm run format:check
npm run pack:check
```

After all four commands pass, commit the three release files and open the PR:

```bash
git add package.json package-lock.json CHANGELOG.md
git commit -m "chore(release): prepare v$VERSION"
git push --set-upstream origin "release/v$VERSION"
gh pr create --base master --head "release/v$VERSION" \
  --title "chore(release): prepare v$VERSION"
```

Confirm the PR targets `master`, has an approved review (`reviewDecision` is
`APPROVED`), and passes all required checks on its latest commit. Use GitHub's
required-check list for that PR.

```bash
PR=123 # Replace with the release PR number.
gh pr view "$PR" --json baseRefName,headRefName,reviewDecision,mergeStateStatus
gh pr checks "$PR" --required --watch
```

Merge only after the approval and checks are in place:

```bash
gh pr merge "$PR" --squash --delete-branch
```

If GitHub cannot complete the merge despite that gate, an authorized repository
administrator may use the fallback below. First recheck the PR and record the
reason for the exception.

```bash
gh pr merge "$PR" --admin --squash --delete-branch
```

`--admin` bypasses branch-protection enforcement. It does not replace approval
or checks. Do not use it for convenience or with `--auto`. Do not change
repository rulesets, branch protection, workflow permissions, or secrets to get
the release through. If approval is missing or a required check fails, stop and
fix the PR.

## After merge: tag the merged commit

Tag the exact current `master` commit after the release PR merges. Do not tag the
release branch. If a check below fails, stop and see
[Failure and recovery](#failure-and-recovery).

```bash
(
  set -e
  VERSION=3.4.5 # Use the version from the release PR.
  git fetch origin master --tags
  git switch master
  git pull --ff-only origin master
  test "$(git rev-parse HEAD)" = "$(git rev-parse origin/master)"
  test "$(node -p "require('./package.json').version")" = "$VERSION"
  test -z "$(git tag --list "v$VERSION")"
  git tag -a "v$VERSION" -m "Release v$VERSION"
  git push origin "refs/tags/v$VERSION"
)
```

## After tag: monitor publishing and verify the release

A push of a `v*` tag starts the workflow. It installs dependencies, checks that
the tag matches `package.json`, and runs typecheck, tests, the published-tarball
smoke test, and `pack:check`. It then publishes to npm as `pi-subagentura` and
to GitHub Packages as `@lmn451/pi-subagentura`, in that order. The last step
creates the GitHub Release for the tag and generates its notes.

### npm trusted publishing (OIDC)

The GitHub Actions job uses `id-token: write` to get a short-lived OIDC token.
npm checks the token claims against its trusted publisher configuration. In
the [npm package settings](https://www.npmjs.com/package/pi-subagentura), go to
**Settings → Trusted Publisher**. The entry authorizes `lmn451/pi-subagentura`
with workflow filename `publish.yml`. The workflow publishes to npm with
provenance. Do not add an `NPM_TOKEN` or other publish secret. The GitHub
Packages and GitHub Release steps use the built-in GitHub Actions token.

### Verify the published artifacts

Use [GitHub Actions](https://github.com/lmn451/pi-subagentura/actions) or the CLI
to find the publish run for `v$VERSION`. Match the tag and its commit, then wait
for the run to succeed.

```bash
gh run list --workflow publish.yml --limit 10 --json databaseId,headBranch,headSha,status,conclusion
RUN_ID=123456789 # Replace with the databaseId for the tag.
gh run watch "$RUN_ID" --exit-status
```

Confirm that the exact version is present on npm and that the `latest`
dist-tag points to it. Also confirm that the GitHub Release exists for the tag.

```bash
(
  set -e
  VERSION=3.4.5 # Use the version from the release PR.
  test "$(npm view "pi-subagentura@$VERSION" version --registry=https://registry.npmjs.org)" = "$VERSION"
  test "$(npm view pi-subagentura dist-tags.latest --registry=https://registry.npmjs.org)" = "$VERSION"
  gh release view "v$VERSION"
)
```

On the npm page for that exact version
(`https://www.npmjs.com/package/pi-subagentura/v/<version>`), open the green
check mark in the **Version** field and select **View more details**. Confirm
that **Source Commit** is the tagged commit, **Build Summary** is the successful
publish run, and **Build File** is `publish.yml` in `lmn451/pi-subagentura`.
Confirm the workflow completed successfully before announcing the release.

## Failure and recovery

- **Review or checks did not pass:** Do not use `--admin`. Fix the PR and wait
  for the required gate to pass.
- **The workflow did not start:** Check that the tag starts with `v` and that
  you pushed it to the remote.
- **npm publish returns 404:** Check that the npm trusted publisher settings
  match the GitHub owner, repository, and workflow filename exactly.
- **Tag/version check failed:** Do not move the tag. Inspect the workflow and
  the local and remote versions. If the release commit must change, prepare a
  corrective PR and use a new version.
- **The tag-triggered run failed before either registry has the version:**
  Rerun it only after confirming that the tag still points to the intended
  commit and that neither npm nor GitHub Packages has the version. Otherwise,
  use a new version for any new publish.
- **A registry already has the version:** Do not rerun publishing blindly,
  force-push, or delete the tag. Package versions are immutable. Inspect the
  completed workflow steps and have an authorized maintainer recover only the
  missing later-stage artifact.
- **Version or tag collision:** Fetch tags and check registry versions before
  you choose the next available version:

  ```bash
  git fetch --tags origin
  git tag -l 'v*'
  npm view pi-subagentura versions
  ```

Never force-push or delete a published tag. If a tag exists only locally and
you aborted the release before it was pushed, delete that local tag and choose
the intended version again. If a patch is necessary for an already-published
version, increment the patch version. npm does not let you publish the same
version twice.
