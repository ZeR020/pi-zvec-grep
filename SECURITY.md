# Security Policy

## Reporting a vulnerability

Do **not** report vulnerabilities in public issues or pull requests. [Report a vulnerability privately on GitHub](https://github.com/ZeR020/pi-zvec-grep/security/advisories/new). If private reporting is unavailable, open a public issue asking the maintainer to enable it **without sharing any details of the vulnerability**.

Include:

- Extension version (for example `v0.1.0`), Pi version, Node version, and OS/WSL details
- Whether direct or warm mode was enabled and relevant configured-shell details (redacted)
- Clear reproduction steps or a minimal proof of concept (never include real secrets or private source code)

## Supported versions

Security fixes target the latest published release. Please include the exact tag or commit you tested, especially if you're running a development build.

## Security model and known limits

Review [docs/guides/privacy.md](docs/guides/privacy.md) before indexing sensitive repositories. Key boundaries:

- **Local embeddings only:** remote embedding endpoints, credentials, or remote-configured indexes fail closed without sending network requests.
- **Model provider exposure:** returned code snippets and file paths enter Pi conversation context and may be transmitted to your configured Pi model provider.
- **Native `@zvec/zvec-grep@0.3.1` file selection:** the pinned engine owns default file selection. Nested Git repositories can be included, local `.git/info/exclude` is not honored during indexing the same way as Git, and there is no extra exclusion guarantee for `.env`, keys, or other sensitive files.
- **Project trust and shell boundaries:** operations require project trust and configured-shell coverage, enforce physical root containment with symlink-escape rejection, and never fall back to a host or `PATH` `zg` binary.
- **Warm mode isolation:** when explicitly enabled, warm mode binds only to an ephemeral `127.0.0.1` loopback listener with a private `0700` `ZVEC_GREP_HOME` and `0600` Bearer token file inside the configured shell. It never discovers or stops unrelated daemons.
- **Manual cleanup only:** project index and model cache deletion require explicit interactive confirmation and ownership checks in `/zg`.
