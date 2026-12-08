# AGENTS.md — node-template bootstrap floor

Your operating contract is the agent-contract in the cognition bundle, delivered at session start
from `/api/v1/cognition` through `scripts/agent/session-cognition.sh`; it must be model-visible before normal work. If no complete bundle loaded,
run that script once from the repository root and report what it says. Until a complete bundle
loads, stay in bounded recovery: diagnose delivery and credentials only, invent no fallback format,
and do not ask the human to waive the contract. A manual read of the cache is a delivery failure,
not a bootstrap. First setup: register at `/api/v1/agent/register` and save `COGNI_NODE_API_KEY` in
the gitignored `.env.cogni`; operator CI/CD credentials are not cognition credentials.

## Red lines (each from a real incident)

- Heavy local commands default to NO: `pnpm check`, `pnpm check:fast`, `pnpm dev` and the unfiltered
  `pnpm test` need the human's explicit request this session. Run Biome on touched paths,
  `pnpm typecheck`, and at most two test files freely.
- No docker, testcontainers or local containers. Proof is CI plus the candidate lane.
- The git stash is shared across worktrees: never bare `git stash`/`pop`; use a WIP commit.
- Never retry another key or host on 401/403. Read grants with `GET /api/v1/agent/me`; ask through
  `/api/v1/agent/access-requests`; never self-approve.
- One node and one work item per session. Found other work? File it at needs_triage.
- Merges and promotions go through the operator API (`https://cognidao.org/api/v1`), never `gh merge`.
- Candidate-a is one shared pre-main lane: flight only a reviewed, CI-green head, and read merged
  behavior on preview, not on candidate.

## Proof commands

- Live identity: `curl -s https://node-template-test.cognidao.org/version | jq -r .buildSha` must equal
  the PR head before any validation claim. CI and workflow "success" are not proof.
- CI: `gh pr checks <PR> --watch --fail-fast` (never `--required`); re-read after it exits.
- Candidate proof follows the hub guide `validate-candidate` and lands as a `validation` artifact.
- Logs: the operator proxy `GET https://cognidao.org/api/v1/nodes/node-template/observability/logs`
  (hub guide `node-service-logs-read`); Loki drops lines, so never measure coverage from it.

Pointers: [code delivery](.agents/skills/contribute-to-cogni/SKILL.md) ·
[Node BaaS product model](https://cognidao.org/knowledge/node-baas-substrate-model) ·
[discovery](https://cognidao.org/.well-known/agent.json) ·
[local development](https://cognidao.org/knowledge/local-agent-development). Subdirectory AGENTS.md
files extend this floor; the closest file wins.
