# Build a Cogni node

The canonical full-app template for a community-owned AI service: auth, payments, governance,
deployment, observability, durable knowledge, and agent infrastructure included.

- [Launch your node](https://cognidao.org/nodes)
- [Explore live nodes](https://cognidao.org/explore/nodes)
- [Visit Cogni](https://cognidao.org)

## Develop locally

Use this node's [local environment example](.env.local.example) and the
[local agent development guide](https://cognidao.org/knowledge/local-agent-development).
Local orchestration lives in `@cogni-dao/local-dev` (`cogni-local-dev`).
Native prerequisites: Node 22, pnpm 9, PostgreSQL 15 (`pg_ctl`/`initdb`), `redis-server`,
`temporal` CLI, `uv`/`uvx`, and a sibling `cogni` checkout (`LOCAL_SHARED_WORKER_SOURCE`).
`DOLTGRES_URL` is optional; leave it unset to run Postgres-only local dev.

```bash
pnpm install --offline --frozen-lockfile || pnpm install --frozen-lockfile
# First time on a machine (only when .env.local and LOCAL_DATA_DIR/pg do not exist):
# pnpm dev:init --openrouter-key "$OPENROUTER_API_KEY"
pnpm dev:preflight                 # validate env fail-closed (starts nothing)
pnpm dev:stack                     # build missing packages, start native services, migrate, run app + LangGraph dev

# In a second terminal: mint a local identity, then verify the whole stack.
mkdir -p .context
umask 077
BASE=http://127.0.0.1:3200 # match APP_BASE_URL in .env.local
if [ ! -s .context/local-dev-identity.json ]; then
  curl -fsS -X POST "$BASE/api/v1/agent/register" \
    -H 'content-type: application/json' -d '{"name":"local"}' > .context/local-dev-identity.json
fi
pnpm dev:verify --identity .context/local-dev-identity.json   # → { "ok": true }
# Optional browser session cookie for Playwright/curl:
# node --env-file=.env.cogni node_modules/.bin/cogni-local-dev siwe-login "$BASE" --slug local-owner --pk-env NODE_LOCAL_OWNER_PK
```

`dev:stack` installs missing workspace deps, builds missing workspace packages once on a cold checkout (skipping rebuilds once `dist/` exists; pass `--build` to force), verifies or
starts native Postgres (refusing occupied foreign ports), launches Redis, Temporal,
`uvx litellm[proxy]`, and the compiled shared scheduler worker, applies this node's
migrations (skipping Doltgres when `DOLTGRES_URL` is unset), and runs LangGraph dev +
Next.js until Ctrl-C. It strips `DATABASE_MIGRATION_URL` and `OPENROUTER_API_KEY` from
runtime app/graph/worker processes. `pnpm langgraph:dev` starts only the graph server, and
`pnpm dev:app` runs app + graph against already-running local services. `dev:verify` skips
the `/api/v1/knowledge` body check when `DOLTGRES_URL` is unset, while deep readiness and
authenticated graph discovery still prove the stack. A green readiness check or Studio graph
listing alone does not prove a working run.

To recover an existing node's local knowledge and goals, download its authenticated
knowledge, cognition and graph snapshots as described in the guide, then run
`pnpm hub:restore:local --knowledge <knowledge.json> --cognition <cognition.json> --graph <graph.json>`.
The command checks node identity and a loopback database, creates a backup branch,
verifies restored rows and citation edges on an isolated operation branch, then
merges into clean main. It preserves other local rows and retains failure evidence.
It never copies work items or pushes a remote. A public DoltHub mirror can be stale;
verify its contents before using it as recovery data.

The standalone launcher uses the billed in-process graph runtime for real node tools;
Studio runs separately for isolated graph experiments. `next dev` hot-reloads `app/`
edits (and `transpilePackages`) directly, while `langgraphjs dev` hot-reloads
`packages/langgraph-graphs/src` for Studio; editing `packages/*` or `graphs/` source used by
the in-process app still requires rebuilding (`pnpm packages:build` or `dev:stack --build`).
Browser UI compilation is included in `dev:verify`; verify wallet sign-in and an actual chat
separately before calling development complete.

## Continue with your AI agent

Open your generated repository in Claude Code, Codex, or OpenCode and paste:

> Follow the repository instructions already loaded for this session. Discover this node's live
> contributor contract and an unclaimed work item, then propose one measurable Goal and Done when.
> After I approve them, own the work through CI, candidate validation, operator merge, and proof.

Every supported harness receives the node's cognition automatically; contributors do not install or
copy per-node prompt configuration.

[PolyForm Shield license](https://polyformproject.org/licenses/shield/1.0.0)
Proof: node-template AI opened this PR via an operator-minted push token (story.0064).

<!-- CI-only older-fork dispatch probe for task.0277. Keep this branch out of main. -->
