// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/**
 * Module: `@cogni-dao/knowledge-base/tests/fixtures/cognition-bundle-inputs`
 * Purpose: Fixed inputs for the session bundle byte goldens.
 * Scope: Test data only. `LEGACY_*` copy the old rule text node-template's app
 *   still passes to the composer; the package itself holds none of it.
 * Invariants: The `cognition-bundle.<case>.golden.txt` goldens were captured from the
 *   pre-extraction app composer (`app/src/app/api/v1/cognition/_bundle.ts`)
 *   fed these inputs, except `no-old-text`, which is hand-written.
 * Side-effects: none
 * Links: task.0222; https://node-template.cognidao.org/knowledge/cognition-bundle-composer
 * @internal
 */

export const LEGACY_TOOLING_INVARIANTS: readonly string[] = [
  "GROUND. Never act on intuition. Ground every decision in this node's goals, their KPIs and its documented practice: guides, skills, designs and roadmaps. Before any action, read the orientation, `node-template-architect`, and every governing atom it names, in full. If no guide covers the action, write or refine that guide first, in the same work item. A deliberate deviation also refines the guide first. Each work-item edit sends `cites` for the atoms you used.",
  "FOCUS. ONE work item and ONE node per session. Work only a triaged item: scored, goal-linked, with `moves` or a recorded measurement gap. Pick from the top five by rankScore, or take the item the CEO named. Every Goal you propose serves one active node goal and names the KPI it moves. Its Done when includes that KPI's reading after release. If no KPI fits, record the gap and propose one through `metrics-expert` first. The item is your plan: claim it and keep its Done when checklist current. The item's status gates the allowed action (status table in the agent-contract). Triage new work before anything else.",
  "PROVE. Ship the smallest change that moves the KPI, the same day. Done is a PASS /validate-candidate scorecard at the exact build SHA. Then read the moved KPI on production after one metric window, against its pinned baseline (`kpi-through-delivery`). Tests are CI hygiene, never proof.",
  "Ship via PR: branch → CI green → flight to candidate → /validate-candidate → operator merge → promote. Watch each async gate with <watch-gate> below.",
];

export const LEGACY_WATCH_GATE = `<watch-gate rule="ONE blocking command; its exit code or matched value IS the verdict — no harness-specific monitor/background/notification primitive, never fire-and-forget, re-read the ground-truth signal before reporting">
  <ci-green>gh pr checks {PR} --watch --fail-fast — blocks; 0=all pass, nonzero=failed. NOT --required (omits real gates, e.g. build). Re-read after (one-shot 8=pending) — finished ≠ green.</ci-green>
  <flight-landed>poll curl -s {candidate}/version until .buildSha == PR-head SHA → then /validate-candidate. Bound it; no match = flight FAILED, report not hang. host: {node}-test.cognidao.org.</flight-landed>
  <deploy-landed>poll curl -s {target}/version until .buildSha == promoted SHA; bound, report on no-match. host: {node-}{preview,}cognidao.org.</deploy-landed>
  <truth>/version.buildSha is the only ground truth — CI and workflow "success" can lie.</truth>
</watch-gate>`;

export const LEGACY_DIRECTIVES = {
  credentials:
    "Never retry another key or host on 401/403. Check grants with GET /api/v1/agent/me; request node.flight, never self-approve.",
  orientationSeed:
    "Recall the hub, then seed one — the current-node operating map for agents (what this node is, where authority lives, what's safe, what to recall next) — and refine it as the repo changes.",
  domainRefine:
    "Refine in place over adding new: `/contribute-knowledge-to-cogni`.",
  queueAdopt: "Adopt over create.",
} as const;

export const ORIENTATION = {
  id: "fixture-node-agent-orientation",
  content: [
    "**USE WHEN:** first read of every fixture-node session.",
    "",
    "## Mission",
    "Fixture node is a golden-file subject. Edit nothing here.",
    "",
    "## Principles",
    "- Recall before write.",
  ].join("\n"),
} as const;

/** Inputs shared by every case; each case overrides what it varies. */
export const BASE_INPUT = {
  node: "4ff8eac1-4eba-4ed0-931b-b1fe4f64713d",
  name: "fixture-node",
  mission: "Hold the golden bundle steady.",
  generatedAt: "2026-06-16T19:31:02.838Z",
  origin: "https://fixture-node.cognidao.org",
  buildSha: "f52036b33ffecdf5244662e673a0d6d174c50150",
  orientation: ORIENTATION,
  goals: {
    status: "ok",
    goals: [
      {
        id: "goal-first",
        title: "Goal: first outcome",
        content: "Statement: first.\n\nKPI: one number.",
        evaluateAt: new Date("2026-12-01T00:00:00.000Z"),
      },
      {
        id: "goal-second",
        title: "Goal: second outcome",
        content: "Statement: second.",
        evaluateAt: null,
      },
    ],
  },
  skillsIndex: [
    {
      id: "node-launch-handoff",
      title: "Node launch handoff",
      entryType: "guide",
      domain: "infrastructure",
    },
    {
      id: "test-expert",
      title: "Test expert",
      entryType: "skill",
      domain: "meta",
    },
  ],
  governingIndex: [
    {
      id: "node-launch-handoff",
      domain: "infrastructure",
      entryType: "guide",
      useWhen: "launch a node",
    },
  ],
  domainPointers: [
    {
      domain: "infrastructure",
      entryCount: 7,
      description: "Runtime and deploy knowledge.",
    },
    {
      domain: "meta",
      entryCount: 3,
      description: "Pipes | and\nline breaks stay in one cell.",
    },
    { domain: "mission", entryCount: 0, description: null },
  ],
} as const;

export const GOALS_UNAVAILABLE = {
  status: "unavailable",
  reason: "goals read\ntimed out",
} as const;
