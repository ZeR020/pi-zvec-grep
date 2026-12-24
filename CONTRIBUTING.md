# Contributing

Thanks for helping improve `pi-zvec-grep`.

## Prerequisites

- Linux or WSL2
- Node.js `>=24.0.0`
- npm (uses `package-lock.json` with `npm ci`)
- `git` (for acceptance tests)
- `flock` (for configured model-cache coordination) and `/proc/self/fd` (for cleanup tests)

## Local setup

```bash
npm ci
```

To test the extension interactively in Pi without installing it globally:

```bash
pi -e .
```

## Verification before opening a PR

Run the required check suite:

```bash
npm run check
```

See [docs/development/testing.md](docs/development/testing.md) for what `npm run check`, `npm run integration`, and `npm run acceptance` cover, including why integration and acceptance suites run separately from CI.

## Guidelines

- **Keep changes scoped.** Avoid unrelated edits, new runtime dependencies, or changes to user configuration files.
- **Preserve safety and privacy boundaries.** Do not add host/PATH fallbacks, remote embedding endpoints, unattended deletions, or unverified claims about native `@zvec/zvec-grep@0.3.1` file selection.
- **Update docs when behavior changes.** Keep `README.md`, `docs/guides/*`, and `CHANGELOG.md` aligned with actual source code and tool schemas.
- **Do not commit private data.** Never commit `.pi/`, local caches, raw benchmark outputs, credentials, or machine-specific paths.
- **License.** Contributions are licensed under the [MIT License](LICENSE).

## Pull requests

Fill out the pull request checklist, report which test suites you ran (and which you could not run), and note any changes to user-facing defaults, error codes, or privacy disclosures. For security issues, follow [SECURITY.md](SECURITY.md) instead of opening a public issue or PR.
