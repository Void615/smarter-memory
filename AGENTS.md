# Repository Guidelines

## Versioning & Release Policy (Hard Rule)

- **Version = npm package version**: `package.json` `version` is the single source of truth (`src/version.ts` reads it dynamically) and strictly tracks the published npm package version (currently `0.1.0-alpha.1`).
- **Do NOT bump version during normal iteration**: Regular feature PRs, bug fixes, refactors, and doc updates must **NOT** change `package.json` / `package-lock.json` `version` and must **NOT** publish to npm.
- **Bump version only on explicit release**: Only increment version when a maintainer explicitly initiates an npm release, following `docs/maintenance.md §5`:
  - Alpha prerelease progression: `0.1.0-alpha.1 -> 0.1.0-alpha.2 -> ...` (`npm version prerelease --preid=alpha`, publish with `--tag alpha`)
  - Graduation to stable: `0.1.0-alpha.N -> 0.1.0`
  - Post-stable SemVer: `patch` (fixes), `minor` (backward-compatible features), `major` (breaking changes)

## Development & Verification

- Keep changes minimal and run `npm test` before committing.
- **Registry-agnostic lockfile**: `.npmrc` sets `omit-lockfile-registry-resolved=true` so `package-lock.json` carries no registry `resolved` URLs; npm resolves them from each environment's configured registry. Do not commit `resolved` fields pointing at mirrors (e.g. `bnpm.byted.org` / `registry.npmmirror.com`).
- Check `docs/maintenance.md` for doc-sync mappings when changing external contracts or CLI/MCP/Hook behavior.

## Project Memory (`.smemory/`) Commit Policy

- **Commit shareable text artifacts**: `.smemory/config.yaml`, `.smemory/MEMORY.md`, `.smemory/wiki/*.md`, and optional `.smemory/PINNED.md` may be committed so collaborators can reuse project memory directly.
- **Never commit local runtime or DB files**: `.smemory/runtime/` and `.smemory/memory.db*` stay machine-local (ignored via `.gitignore`).
- **Sanitize before committing**: Remove machine-local absolute paths (use `~/` or repo-relative paths), unrelated personal global habits, and any credentials or secrets.
