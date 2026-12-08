# AGENTS.md — node-template bootstrap floor

Your contract is the agent-contract in the cognition bundle, fetched at session start from
`/api/v1/cognition` by `scripts/agent/session-cognition.sh`; it must be model-visible before normal work.
No complete bundle loaded? Run that script once from the repo root and report its output; do not work,
invent a format, or ask the human to waive the contract. First setup: `POST /api/v1/agent/register`,
then save `COGNI_NODE_API_KEY` in the gitignored `.env.cogni`.

Local red lines, each from an incident:

- `pnpm check`, `pnpm check:fast`, `pnpm dev` and the unfiltered `pnpm test` need the human's explicit
  request this session; Biome on touched paths, `pnpm typecheck` and up to two test files run freely.
- No docker, testcontainers or local containers; proof is CI plus the candidate lane.
- The git stash is shared across worktrees: never bare `git stash` or `pop`; use a WIP commit.
- Never retry another key or host on 401/403; read grants with `GET /api/v1/agent/me`.

Everything else, including how to prove, merge and write knowledge, lives in the bundle and the hub.
Subdirectory AGENTS.md files extend this floor; the closest file wins.
