# Changelog

Notable user-facing changes to `pi-zvec-grep`. Versions follow [Semantic Versioning](https://semver.org/).

## 0.1.0 — Unreleased

First release candidate. See [release notes](docs/releases/v0.1.0.md) for installation, compatibility and verification details.

### Added

- One `zg` tool for hybrid, keyword, vector and exact search, plus caller and callee lookups.
- Automatic local indexing and refresh for trusted projects. Exact searches, status and help do not build an index.
- An interactive `/zg` panel for search defaults, graph indexing, embedding models and confirmed storage cleanup.
- Optional warm mode for repeated indexed lookups, with a five-minute idle timeout.
- [Agent guidance](skills/pi-zvec-grep/SKILL.md) for choosing a search method and checking the results against source.

### Existing zvec-grep users

The extension uses the native file selection of `@zvec/zvec-grep@0.3.1`. The first indexed request can reset custom scan rules in a compatible local index. Read [Privacy and scope](docs/guides/privacy.md) before using a checkout shared with other `zg` clients.
