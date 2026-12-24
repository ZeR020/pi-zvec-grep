## Summary

<!-- Briefly describe what changed and why. -->

## Type of change

- [ ] Bug fix
- [ ] Feature
- [ ] Documentation
- [ ] CI / tooling

## Verification

Report what you ran and any suites you could not run:

- [ ] `npm run check`
- [ ] `npm run integration` (if engine/index/query/storage/warm behavior changed)
- [ ] `npm run acceptance` (if install/shell/subagent behavior changed)
- [ ] Not run (explain why):

## Checklist

- [ ] Changes are scoped to this PR (no unrelated edits or live user config changes)
- [ ] Preserves local-only embeddings, project trust, configured-shell boundaries, and no host/PATH fallback
- [ ] Docs updated if tool behavior, settings, error codes, or privacy caveats changed
- [ ] No private files, `.pi/`, caches, raw benchmark runs, secrets, or machine-specific paths included
