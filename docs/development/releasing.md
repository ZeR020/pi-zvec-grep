# Releasing Guide

Release the Pi Git package from `ZeR020/pi-zvec-grep`. The npm package name is **`@zer020/pi-zvec-grep`**. Never use the unscoped name for npm installs, badges or publication: it belongs to a different project. **Publishing a stable GitHub Release also publishes to npm.** Pull requests, branch pushes, tags alone, drafts and prereleases do not publish the package.

The first public release (`v0.1.0`) uses a **clean public start**: private development history, internal planning docs, `.pi/`, caches, raw benchmark outputs, and machine-specific paths must never be pushed to the public repository.

## Pre-publication prerequisites

Before bootstrapping or publishing:

1. **Create the public repository** `ZeR020/pi-zvec-grep` on GitHub.
   - Use `description` from `package.json` for the GitHub **About** text and `keywords` for the repository topics.
   - Verify the repository is public, issues are enabled, and the default branch is `main`.
2. **Enable GitHub private vulnerability reporting** in repository settings (**Security** → **Code security** → **Private vulnerability reporting**). This is required before publishing because [SECURITY.md](../../SECURITY.md) directs reporters there.
3. **Verify the public file allowlist** contains only intended source, tests, fixtures, skills, benchmarks, public docs, `.github/`, `package.json`, `package-lock.json`, `tsconfig.json`, `.gitignore`, `.gitattributes`, and `LICENSE` — no `.pi/`, no internal notes/plans, no secrets, no caches, and no Git database from the private checkout.
4. **Confirm metadata consistency:**
   - `package.json` and `package-lock.json` both declare version `0.1.0` and license `MIT`.
   - Root `LICENSE` matches `MIT`.
   - No placeholder text, invented release dates, broken links, or private paths appear in public files.
   - All links in `docs/releases/v0.1.0.md` are absolute and pinned to `v0.1.0` (`https://github.com/ZeR020/pi-zvec-grep/blob/v0.1.0/...`).
5. **Run local verification:** `npm run check` passes cleanly (and explicitly record any unexecuted suites such as Git install/upgrade acceptance).

## Release procedure

### 1. Bootstrap `main` (clean public start)

Start a new Git history from an empty `main` branch with a minimal baseline commit (for example, just `LICENSE`). Use a public attribution and a GitHub no-reply address. Do not push branches, commits or tags from the private development repository. For later releases, branch from the latest public `main` instead.

### 2. Open a pull request with the release candidate

Create `release/v0.1.0` from public `main` and add the curated files. Finalize the changelog entry with the agreed release date, remove pre-release wording from the README and keep any verification gaps explicit. Check that the version, tag and install command agree. Push only the release branch and open a pull request targeting `main`.

### 3. Verify checks and merge

Wait for GitHub Actions CI ([`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)) to pass on the PR:

- `npm ci`
- `npm run check`

Review the full PR diff and file list for any accidental private data, then merge into `main` and wait for the `push` CI run on `main` to pass.

### 4. Create an annotated tag on verified `main`

Record the full SHA of the `main` commit that passed CI. After approval to tag, confirm the same commit is still at the tip of `main` and that the tag does not already exist. Stop if either check fails. Run these commands in the **public** checkout:

```bash
git switch main
git pull --ff-only
git rev-parse HEAD  # Compare with the successful main run before tagging.
git tag -a v0.1.0 -m "pi-zvec-grep v0.1.0"
git push origin v0.1.0
```

### 5. Draft the GitHub Release

Create a **draft** GitHub Release for the existing `v0.1.0` tag. Use the first heading of [the release notes](../releases/v0.1.0.md) as the title and the remaining Markdown as the body.

Verify every version-pinned link resolves once the tag exists, and confirm there are no unintended release assets.

### 6. Manual approval and publish

Obtain explicit approval for both GitHub and npm before clicking **Publish release**. Confirm that the Actions secret `NPM_TOKEN` has permission to publish `@zer020/pi-zvec-grep` without an interactive prompt. Check the package contents with `npm pack --dry-run --ignore-scripts` in the public checkout.

The [publish workflow](../../.github/workflows/release.yml) accepts only a stable `vX.Y.Z` tag matching the package version on the current `main` commit. It checks that the latest push CI run for that commit passed. Only the publish step receives the npm token. It publishes with public access, provenance and lifecycle scripts disabled.

Watch the workflow to completion. GitHub can show a published release even if npm failed. In that case, check the registry first. If the version is absent, the commit is still at the tip of `main`, and the cause is resolved, rerun the failed job. Never move the tag or publish over an existing version.

Once published, the install command for users is:

```bash
pi install git:github.com/ZeR020/pi-zvec-grep@v0.1.0
```

## npm badges

After releasing a new version, verify that the registry returns that exact version and repository. Badge images and the npm website can lag behind the registry; if the package is too new, wait. Include these live links in the README. Check that monthly download data is available before including the second badge.

```md
[![npm version](https://img.shields.io/npm/v/@zer020/pi-zvec-grep?logo=npm)](https://www.npmjs.com/package/@zer020/pi-zvec-grep) [![npm downloads](https://img.shields.io/npm/dm/@zer020/pi-zvec-grep)](https://www.npmjs.com/package/@zer020/pi-zvec-grep)
```

## Post-release follow-up

- Verify that the published release points to the reviewed commit and the GitHub release page renders correctly. Never move a published tag to fix a problem; prepare a patch release instead.
- The [acceptance suite](testing.md#acceptance-suite-npm-run-acceptance) uses a disposable local Git remote, not the published repository. Record GitHub installation feedback separately.
