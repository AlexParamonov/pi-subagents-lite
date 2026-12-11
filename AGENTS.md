# Dev

- Use `vp`; before committing run `vp check` and `vp test run`. Node/toolchain versions are pinned in `.node-version` and package files. Install with `vp install`; regenerate, never hand-edit, lockfiles.
- Type tests with real `src/pi` types and typed fixtures; prefer `unknown` + narrowing, and use documented `any` only for reproduced limitations. Use `interface` for object shapes, `type` otherwise. Put pi-tui private casts in `test/pi-boundaries.ts`.
- Update `CHANGELOG.md` Unreleased for user-facing changes. Keep Unreleased empty at release. The `Workflow` tool is private WIP: write its changes into the commit message or an ADR instead.
- Pi source: `~/code/agentic-engineering/harnesses/pi`.
