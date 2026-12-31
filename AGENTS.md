# AGENTS.md — node-template bootstrap floor

Your contract is the agent-contract in the cognition bundle. `scripts/agent/session-cognition.sh`
fetches it from `/api/v1/cognition` at session start; it must be model-visible before normal work.
If no complete bundle loaded, run that script once from the repo root and report its output.
Until then, do not start task work, invent a format, or ask the human to waive the contract.
First setup: `POST /api/v1/agent/register`, then save `COGNI_NODE_API_KEY` in the gitignored `.env.cogni`.

Local red lines, each from an incident:
- `pnpm check`, `pnpm check:fast`, `pnpm dev` and the unfiltered `pnpm test` need the human's request this session.
- Run touched-path Biome/format and `check:markdown-refs` locally; offload `pnpm typecheck` and tests to CI on push (at most one targeted local file check only when diagnosing a red CI failure or tricky type seam — never default local `typecheck`/vitest loops).
- The git stash is shared across worktrees: never bare `git stash` or `pop`; use a WIP commit.
- Hard stage-action lock (task.0288): read live work-item status before acting. Run only actions allowed for that stage. Never skip stages or dispatch subagents ahead of status.
- Distill, never quote chat (task.0288): treat chat as pointers grounded in mission, goals, and KPIs. Never paste quotes or authority stamps into items or hub knowledge.

Subdirectory AGENTS.md files extend this floor; the closest file wins.
