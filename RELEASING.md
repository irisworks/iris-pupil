# Releasing `@irisworks/pupil`

Pupil is published to npm as `@irisworks/pupil` and released **every two weeks**, plus ad hoc patch
releases for fixes. Versions follow [semver](https://semver.org/): breaking CLI/config/scenario
changes bump the major (the minor while we are on 0.x), new features the minor, fixes the patch.
Result and diff JSON shapes have their own `schemaVersion` (see CLAUDE.md, "Schema compatibility");
it does not have to move with the package version.

A release is a tag. Pushing a `v*` tag runs `.github/workflows/release.yml`, which:

1. refuses the tag unless it is semver, equals `package.json`'s `version`, and has a
   `## [<version>]` section in `CHANGELOG.md` (`scripts/check-release.mjs`);
2. refuses it unless the tagged commit is the current tip of `main` and that version is not
   already on npm;
3. runs `npm ci` and `npm run check`;
4. runs `npm publish --provenance --access public`. `prepack` rebuilds, and the build embeds the
   commit so `pupil --version` shows it. A prerelease version (`-rc.1`) is published under the
   `next` dist-tag, so `npm install @irisworks/pupil` never picks it up.

The guard also refuses a changelog heading that still has the `YYYY-MM-DD` placeholder date (the
manual dry run allows it). If `main` moves after you tag, delete the tag and re-tag the new tip.

Nothing publishes on a merge or a schedule. Running the workflow by hand (Actions → Release → Run
workflow, with a tag name) is a **dry run** on `main`: every check runs, `npm publish --dry-run`
is used, nothing is published.

## One-time setup

- Create an npm automation (or granular publish) token with write access to the `@irisworks`
  scope, and store it as the repository secret **`NPM_TOKEN`** (Settings → Secrets and variables →
  Actions). The token is never written to a file.
- Required: create a GitHub environment named `npm-publish` (Settings → Environments), restrict
  its deployment tags to `v*`, add required reviewers, and store `NPM_TOKEN` there as an
  environment secret. The `publish` job uses this environment, so no one can publish without an
  approval. Also add a tag protection rule (ruleset) for `v*` so only maintainers can create them.
- Provenance needs the repository to be public (it is) and `id-token: write`, which the workflow
  sets.

## Every release (two-weekly)

1. On a branch, move the `[Unreleased]` entries in `CHANGELOG.md` under a new
   `## [X.Y.Z] - YYYY-MM-DD` heading, add an empty `[Unreleased]`, and update the compare links at
   the bottom.
2. Set `version` in `package.json` (and `package-lock.json`) with
   `npm version X.Y.Z --no-git-tag-version`.
3. Run `npm run check`, then `npm pack --dry-run` and confirm the file list is only `dist/`,
   `README.md`, `CHANGELOG.md`, `LICENSE` and `package.json`.
4. Open a PR, get it merged to `main`.
5. From the merge commit on `main`: `git tag vX.Y.Z && git push origin vX.Y.Z`.
6. Watch the Release workflow. Then verify: `npm view @irisworks/pupil@X.Y.Z` and, on a clean
   machine, `npm install -g @irisworks/pupil@X.Y.Z && pupil --version`.
7. Optionally create a GitHub release from the tag, pasting the changelog section.

A bad release is fixed forward with a patch release; avoid `npm unpublish`.

## First release: v0.4.0 (manual steps)

`package.json` still says `0.1.0` and `CHANGELOG.md` already has a `0.4.0` section with a
placeholder date. After the release-pipeline PR is merged:

1. Add the `NPM_TOKEN` secret (see above).
2. On a branch: `npm version 0.4.0 --no-git-tag-version`, replace `YYYY-MM-DD` in
   `CHANGELOG.md`, run `npm run check`, open a PR and merge it.
3. Optionally rehearse: Actions → Release → Run workflow with tag `v0.4.0`. It runs every check
   against `main` and `npm publish --dry-run`; the tag does not need to exist and nothing is published.
4. On the merge commit on `main`: `git tag v0.4.0 && git push origin v0.4.0`.
5. Verify as in step 6 above.

## Pinning a version in CI

Pin the exact version so a new release cannot change a pipeline's verdict unannounced:

```yaml
- run: npm install --global @irisworks/pupil@0.4.0
- run: pupil --version # prints e.g. 0.4.0 (commit 1a2b3c4d5e6f); keep it in the job log
- run: pupil run evals/flows --baseline --strict
```

or as a dev dependency with `npm install --save-exact --save-dev @irisworks/pupil@0.4.0` and
`npx pupil run ...` (commit `package-lock.json`). Avoid `@latest` and `^` ranges in gates. Upgrade
deliberately, one release at a time, re-baselining if the changelog says results changed.
