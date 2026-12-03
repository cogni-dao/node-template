# fixture-node — Cogni Session Cognition

> Hold the golden bundle steady. · 2 skills · 3 domains · loaded 2026-06-16 19:31
>
> Delivered at session start from https://fixture-node.cognidao.org/api/v1/cognition — replaces git-synced AGENTS.md sprawl. (node `4ff8eac1-4eba-4ed0-931b-b1fe4f64713d` · build `f52036b33ffecdf5244662e673a0d6d174c50150`)

## Orientation — recall this first

_No `fixture-node-agent-orientation` entry yet. Recall the hub, then seed one — the current-node operating map for agents (what this node is, where authority lives, what's safe, what to recall next) — and refine it as the repo changes._

## Goals

### Goal: first outcome

By: 2026-12-01 · `goal-first`

Statement: first.

KPI: one number.

### Goal: second outcome

By: no deadline set · `goal-second`

Statement: second.

## Tooling invariants

1. GROUND. Never act on intuition. Ground every decision in this node's goals, their KPIs and its documented practice: guides, skills, designs and roadmaps. Before any action, read the orientation, `node-template-architect`, and every governing atom it names, in full. If no guide covers the action, write or refine that guide first, in the same work item. A deliberate deviation also refines the guide first. Each work-item edit sends `cites` for the atoms you used.
2. FOCUS. ONE work item and ONE node per session. Work only a triaged item: scored, goal-linked, with `moves` or a recorded measurement gap. Pick from the top five by rankScore, or take the item the CEO named. Every Goal you propose serves one active node goal and names the KPI it moves. Its Done when includes that KPI's reading after release. If no KPI fits, record the gap and propose one through `metrics-expert` first. The item is your plan: claim it and keep its Done when checklist current. The item's status gates the allowed action (status table in the agent-contract). Triage new work before anything else.
3. PROVE. Ship the smallest change that moves the KPI, the same day. Done is a PASS /validate-candidate scorecard at the exact build SHA. Then read the moved KPI on production after one metric window, against its pinned baseline (`kpi-through-delivery`). Tests are CI hygiene, never proof.
4. Ship via PR: branch → CI green → flight to candidate → /validate-candidate → operator merge → promote. Watch each async gate with <watch-gate> below.

_Your candidate (flight + validate target): `https://fixture-node-test.cognidao.org` · Loki namespace `cogni-candidate-a`._

## Watch an async gate — CI · flight · deploy

<watch-gate rule="ONE blocking command; its exit code or matched value IS the verdict — no harness-specific monitor/background/notification primitive, never fire-and-forget, re-read the ground-truth signal before reporting">
  <ci-green>gh pr checks {PR} --watch --fail-fast — blocks; 0=all pass, nonzero=failed. NOT --required (omits real gates, e.g. build). Re-read after (one-shot 8=pending) — finished ≠ green.</ci-green>
  <flight-landed>poll curl -s {candidate}/version until .buildSha == PR-head SHA → then /validate-candidate. Bound it; no match = flight FAILED, report not hang. host: {node}-test.cognidao.org.</flight-landed>
  <deploy-landed>poll curl -s {target}/version until .buildSha == promoted SHA; bound, report on no-match. host: {node-}{preview,}cognidao.org.</deploy-landed>
  <truth>/version.buildSha is the only ground truth — CI and workflow "success" can lie.</truth>
</watch-gate>

## Operator guidance — explicit reads

- Guides by intent, read with `GET https://cognidao.org/api/v1/knowledge/{id}`: Read AI prompts, replies, tools, model errors and qualified application outcomes → `node-ai-traces-read` · Develop an agent, design an eval, change a prompt or refine behavior → `agent-evaluation-loop` · Engineer or diagnose Langfuse attribution, custody, budgets or native contracts → `langfuse-eval-expert`.
- Operator shelves (use-access, use-ship, use-operate, use-govern, method, build-agents, build-health): `GET https://cognidao.org/api/v1/knowledge/index?domain=<shelf>`.
- Local hub key `COGNI_NODE_API_KEY`; operator reads use `COGNI_OPERATOR_NODE_API_KEY`, else `COGNI_OPERATOR_API_KEY`. Never retry another key or host on 401/403. Check grants with GET /api/v1/agent/me; request node.flight, never self-approve.

## Knowledge domains — recall before you write

Browse `GET https://fixture-node.cognidao.org/api/v1/knowledge?domain=<domain>`, read bodies with `GET https://fixture-node.cognidao.org/api/v1/knowledge/{id}`. Refine in place over adding new: `/contribute-knowledge-to-cogni`.

| domain | entries | about |
| --- | --- | --- |
| `infrastructure` | 7 | Runtime and deploy knowledge. |
| `meta` | 3 | Pipes \| and line breaks stay in one cell. |
| `mission` | 0 |  |

## Work items — this node's own ledger

- Goal KPIs, live (NO_GOAL_PROGRESS in the bundle): `GET https://fixture-node.cognidao.org/api/v1/metrics/goals?history=none`.
- Top of the queue: `GET https://fixture-node.cognidao.org/api/v1/work/items?sortBy=rankScore&sortDirection=desc&limit=5&statuses=needs_triage,needs_research,needs_design,needs_design_review,needs_implement,needs_implementation_review,needs_validation,needs_merge,needs_closeout`. Adopt over create.
- File one: `POST https://fixture-node.cognidao.org/api/v1/work/items` `{type,title,summary,outcome,moves}` — `type` ∈ task|bug|story|spike|subtask; the server allocates the id and pins the KPI baseline.
- Progress: `PATCH https://fixture-node.cognidao.org/api/v1/work/items/{id}` `{"reason":"<why, at most 25 words>","cites":[{"id":"<atom>"}],"set":{...}}` — `reason` is required and lives in history; the wrapper is `set`. Schemas: `GET https://fixture-node.cognidao.org/.well-known/agent.json`.
