# pi-zvec-grep

[![npm version](https://img.shields.io/npm/v/%40zer020%2Fpi-zvec-grep?logo=npm)](https://www.npmjs.com/package/@zer020/pi-zvec-grep) [![npm downloads](https://img.shields.io/npm/dm/%40zer020%2Fpi-zvec-grep)](https://www.npmjs.com/package/@zer020/pi-zvec-grep) [![Pi package](https://img.shields.io/badge/Pi-package-7656d6)](https://link.pi.dev/packages) [![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Find code by what it does, then trace which functions call it. This extension gives [Pi](https://pi.dev/) a `zg` search tool backed by [zvec-grep](https://github.com/zvec-ai/zvec-grep). It builds a local index on demand, not when Pi starts.

[Quick start](#quick-start) · [Usage](docs/guides/usage.md) · [Settings](docs/guides/settings.md) · [Privacy](docs/guides/privacy.md) · [Release notes](docs/releases/v0.1.0.md)

## Quick start

**Requirements:** Node.js 24 or later, Git, and Pi on Linux or WSL2. The extension includes `@zvec/zvec-grep@0.3.1` as a dependency. You don't need a global `zg` installation.

### 1. Install from GitHub
### 1. Install the package

With npm (the published package may need a few minutes to appear):

```sh
pi install npm:@zer020/pi-zvec-grep@0.1.0
```

Or install the tagged release from GitHub:

```sh
pi install git:github.com/ZeR020/pi-zvec-grep@v0.1.0
```

The unscoped `pi-zvec-grep` on npm belongs to a different project.

Start a new Pi session in a project you trust. Open `/zg` to inspect settings and storage without building an index.

> [!IMPORTANT]
> **Check the project before searching.** Embeddings run locally, but Pi may send returned paths and snippets to your model provider. The engine can include nested repositories and sensitive files. It can also reset custom scan rules on an existing local index. Read [Privacy and scope](docs/guides/privacy.md) before using a shared index or a sensitive checkout.

### 2. Ask Pi a question

> Use `zg` to find where we check session expiration. Which functions call that check? Show me the relevant lines.

Pi can search for the concept, follow callers, and read the matching files. The first indexed request builds `.zvec-grep/` in the project and may download a local embedding model. Later requests reuse the index and check for changes, including branch switches.

### 3. Choose the right search

| What you know | What to use | Needs an index? |
| --- | --- | --- |
| A filename, literal or regular expression | Pi's `read` or `grep`, or `zg` → `exact` | No |
| The behavior, but not its name | `search` with hybrid, keyword or vector queries | Yes |
| A function name and you want to trace a call | `callers` or `callees` | Yes |
| You want to inspect the index or tool options | `status` or `help` | No |

`zg` is the tool Pi calls. **`/zg` is the command you type** to change defaults, manage the index, or confirm cleanup. See [Usage](docs/guides/usage.md) for prompts, filters and tool calls.

## Repeated searches

Direct mode is the default. For frequent searches, open **`/zg` → Performance → Warm mode**. This keeps a local search process available between indexed requests and stops it after five idle minutes. Active use measured about **360–508 MiB** of server memory. Exact searches stay direct.

In a small TypeScript benchmark, repeated lookups including freshness checks took a median of **191 ms warm** versus **2,103 ms direct**. These are lookup times, not complete Pi responses. See [Benchmarks](bench/README.md) for the sample size, setup and limits.

## Compatibility

- Developed against Pi 1.10.0. Source-based smoke tests covered Pi 1.10.0 and 1.11.0 on WSL2. Native Windows and macOS have not been validated.
- Configured model caches need `flock`; cache cleanup also requires `/proc/self/fd`. Warm mode needs Bash 4+ and local loopback access.
- Git installation and upgrade tests were not run for this candidate. See [Testing](docs/development/testing.md) for what each check covers.

## Documentation

| Guide | What you'll find |
| --- | --- |
| [Usage](docs/guides/usage.md) | Search examples, call graphs, result limits and subagents |
| [Settings](docs/guides/settings.md) | Project overrides, local models, warm mode and cleanup |
| [Privacy and scope](docs/guides/privacy.md) | Trust, file selection, model providers and existing indexes |
| [Troubleshooting](docs/guides/troubleshooting.md) | Error codes, shell configuration and recovery |
| [Benchmarks](bench/README.md) | Reproducible comparisons and measured trade-offs |

**Project:** [Changelog](CHANGELOG.md) · [v0.1.0 release notes](docs/releases/v0.1.0.md) · [Security policy](SECURITY.md) · [MIT license](LICENSE)

**Development:** [Contributing](CONTRIBUTING.md) · [Testing](docs/development/testing.md) · [Release process](docs/development/releasing.md)
