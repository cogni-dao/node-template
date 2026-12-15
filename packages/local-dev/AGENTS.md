# `@cogni-dao/local-dev`

Shared native local development CLI (`cogni-local-dev`) and helpers for Cogni nodes (`node-template`, `poly`, `beacon`, `red`, `toks5`).

## Boundaries

- Owns native stack composition (`stack`, `app`, `graph`, `check`, `migrate`, `verify`, `siwe-login`, `restore-hub`, `capture-auth`, `init`).
- Never writes or overwrites `.env.cogni` or existing `.env.local` files; only copies missing env files from the git common-dir primary checkout in a worktree.
- Keeps `DATABASE_MIGRATION_URL` isolated to `migrate`, and `OPENROUTER_API_KEY` isolated to the LiteLLM gateway process.
- Bundles `@cogni-dao/doltgres-admission` via `tsup` `noExternal` so the published Release tarball has no private workspace edges.
- Resolves optional node workspace tools (`viem/accounts` in `siwe-login`, `@playwright/test` in `capture-auth`) lazily at runtime so plain Node ESM tarball imports succeed without them.
