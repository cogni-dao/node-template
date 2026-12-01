# fixture-node — Cogni Session Cognition

> Hold the golden bundle steady. · 2 skills · 3 domains · loaded 2026-06-16 19:31
>
> Delivered at session start from https://fixture-node.cognidao.org/api/v1/cognition — replaces git-synced AGENTS.md sprawl. (node `4ff8eac1-4eba-4ed0-931b-b1fe4f64713d` · build `f52036b33ffecdf5244662e673a0d6d174c50150`)

## Orientation — recall this first

**USE WHEN:** first read of every fixture-node session.

## Mission
Fixture node is a golden-file subject. Edit nothing here.

## Principles
- Recall before write.

## Goals

### Goal: first outcome

By: 2026-12-01 · `goal-first`

Statement: first.

KPI: one number.

### Goal: second outcome

By: no deadline set · `goal-second`

Statement: second.

_Your candidate (flight + validate target): `https://fixture-node-test.cognidao.org` · Loki namespace `cogni-candidate-a`._

## Operator guidance — explicit reads

- Guides by intent, read with `GET https://cognidao.org/api/v1/knowledge/{id}`: Read AI prompts, replies, tools, model errors and qualified application outcomes → `node-ai-traces-read` · Develop an agent, design an eval, change a prompt or refine behavior → `agent-evaluation-loop` · Engineer or diagnose Langfuse attribution, custody, budgets or native contracts → `langfuse-eval-expert`.
- Operator shelves (use-access, use-ship, use-operate, use-govern, method, build-agents, build-health): `GET https://cognidao.org/api/v1/knowledge/index?domain=<shelf>`.
- Local hub key `COGNI_NODE_API_KEY`; operator reads use `COGNI_OPERATOR_NODE_API_KEY`, else `COGNI_OPERATOR_API_KEY`.

## Knowledge domains — recall before you write

Browse `GET https://fixture-node.cognidao.org/api/v1/knowledge?domain=<domain>`, read bodies with `GET https://fixture-node.cognidao.org/api/v1/knowledge/{id}`.

| domain | entries | about |
| --- | --- | --- |
| `infrastructure` | 7 | Runtime and deploy knowledge. |
| `meta` | 3 | Pipes \| and line breaks stay in one cell. |
| `mission` | 0 |  |

## Work items — this node's own ledger

- Goal KPIs, live (NO_GOAL_PROGRESS in the bundle): `GET https://fixture-node.cognidao.org/api/v1/metrics/goals?history=none`.
- Top of the queue: `GET https://fixture-node.cognidao.org/api/v1/work/items?sortBy=rankScore&sortDirection=desc&limit=5&statuses=needs_triage,needs_research,needs_design,needs_design_review,needs_implement,needs_implementation_review,needs_validation,needs_merge,needs_closeout`.
- File one: `POST https://fixture-node.cognidao.org/api/v1/work/items` `{type,title,summary,outcome,moves}` — `type` ∈ task|bug|story|spike|subtask; the server allocates the id and pins the KPI baseline.
- Progress: `PATCH https://fixture-node.cognidao.org/api/v1/work/items/{id}` `{"reason":"<why, at most 25 words>","cites":[{"id":"<atom>"}],"set":{...}}` — `reason` is required and lives in history; the wrapper is `set`. Schemas: `GET https://fixture-node.cognidao.org/.well-known/agent.json`.
