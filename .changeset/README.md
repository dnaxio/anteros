# Changesets

Every user-visible change to a published package (`@anteros/core`, `@anteros/sdk`,
`@anteros/cli`, `@anteros/duckdb`, `@anteros/gateway`, `@anteros/reco`) comes with a
changeset — a small Markdown file describing the change and the bump it asks for.

```bash
bun run changeset        # answer the prompts → .changeset/<name>.md
```

```md
---
"@anteros/core": minor
---

Migrations: `define.Migration`, `_migrations_`, CLI `anteros migrate`.
```

- `patch` → a fix, no visible API change
- `minor` → a new capability, backwards compatible
- `major` → a breaking change

`bun run version` (in a release PR) consumes the changesets, bumps the `package.json`
versions and updates the internal dependencies. `bun run release` publishes them
(`scripts/release.ts` — also run by `.github/workflows/release.yml` on a `v*` tag).

The human-readable changelog lives in the docs:
[`docd/content/docs/08.changelog/01.changelog.md`](../docd/content/docs/08.changelog/01.changelog.md) —
`changelog: false` in `config.json` because changesets would otherwise write a
`CHANGELOG.md` per package. Add the entry there in the same PR.
