# AGENTS.md

Notes for coding agents working on this repository. To use mistai in another project, read
[llms.txt](llms.txt) and the [mistai skill](skills/mistai/SKILL.md) instead.

## Commands

```sh
npm ci                 # install; `prepare` also builds dist/
npx tsc --noEmit       # type-check (CI runs this)
npm test               # vitest; all transports are in-memory
npm run build          # styles, tsc, DOM bundle, dist checks
npm run api:list       # regenerate docs/exports.md after changing exports
npm run check:i18n     # message catalogs (build first)
npm run example:headless   # provider + consumer smoke test over an in-memory bus
```

`just check` runs type-check, tests and build. CI (`.github/workflows/release.yml`) runs
`npm ci`, `tsc --noEmit` and `npm test` on Node 24.

## Layout

- `src/` TypeScript sources. Public entry points are only the `exports` in `package.json`
  (`src/index.ts`, `preact/`, `dom/`, `llm-config.ts`, `identity/`, `service-api/`).
- `src/__tests__/` vitest tests; `fake-node.ts` is the in-memory `MistNodeLike`. Tests that need
  Node APIs (release, docs, examples) live in `scripts/*.test.mjs`.
- `docs/` reference docs shipped in the npm package. `docs/exports.md` is generated.
- `examples/` runnable scripts that import the package by name (needs `dist/`).
- `skills/` Agent Skills for people using mistai. `llms.txt` is the summary for agents.
- `scripts/` build, release (`publish.mjs`) and export-list tooling.

## Rules

- Keep the wire format compatible with mistllm-wire v1 and the shared config at `v: 1`. New
  fields are optional; old peers must keep working. Document wire changes in `docs/protocol.md`.
- After adding, removing or renaming an export, run `npm run api:list` and commit
  `docs/exports.md`; `npm test` fails if it is stale.
- Do not write the package version into headings or docs. Releases (`just publish`) commit only
  `package.json` and `package-lock.json`, so any other copy goes stale. Point to
  `npm view @tik-choco/mistai dist-tags` or the tags instead. Version-specific notes
  ("0.11.0 adds ...") are fine.
- When changing what an agent needs to know (entry points, install, verification), update
  `llms.txt`, `skills/mistai/SKILL.md` and the README together. `scripts/agent-docs.test.mjs`
  checks their links, entry points and that they ship in the package.
- README.md is the source; README.ja.md and README.zh.md are shorter translations.
- Release flow: README "Releasing (maintainers)". Only `main` publishes.
