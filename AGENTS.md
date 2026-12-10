# Repository Instructions

- Do not alter unrelated user changes.
- Remove deprecated paths directly instead of adding backward-compatibility layers; prefer the simplest implementation.
- Run `pnpm run check` to verify changes.
- Releases: put user-facing changes under `### [Unreleased]` in `apps/extension/CHANGELOG.md` (both languages), then run `pnpm run release <patch|minor|major>`. The script closes the sections, bumps the version, checks, tags, pushes, and waits for CI.
