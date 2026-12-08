// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/knowledge-base/seeds/base`
 * Purpose: Base knowledge seeds inherited by all nodes.
 * Scope: Seed data definitions only. Does not perform I/O — the provisioning script applies these.
 * Invariants: Append-only catalogue; IDs are stable. Per-node domain seeds live in their own packages, not here.
 * Side-effects: none
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/knowledge-data-plane.md, https://node-template.cognidao.org/knowledge/knowledge-store-schema
 * @public
 */

import type { NewKnowledge } from "@cogni/knowledge-store";

/**
 * Base knowledge seeds — generic domain knowledge that every node inherits.
 * Nodes extend this with domain-specific seeds in their own seeds/ directory.
 */
export const BASE_KNOWLEDGE_SEEDS: NewKnowledge[] = [
  {
    id: "cogni-meta-001",
    domain: "meta",
    title: "Knowledge store overview",
    content:
      "This node uses a Doltgres-backed knowledge store with git-like versioning. " +
      "Knowledge is separated from hot operational data (awareness plane). " +
      "Use commit() after writes to create versioned snapshots.",
    sourceType: "human",
    confidencePct: 80,
    tags: ["meta", "knowledge-store", "onboarding"],
  },
  {
    id: "cogni-agent-orientation",
    domain: "meta",
    title: "Agent orientation starter for this node",
    entryType: "guide",
    content: [
      "**Use when:** any agent starts a session on a newly formed Cogni node. This generic starter is the first-session bridge, not the node's permanent identity.",
      "",
      "## Bootstrap one sovereign node",
      "",
      "1. Read `.cogni/repo-spec.yaml` and this node's hub before making claims.",
      "2. Take or file one work item. Its Goal and Done when are approved by design review (the contract below); on a new node with no reviewer yet, the CEO's written yes stands in for that review. Align once with this node's human CEO on the node's first intent.",
      "3. Persist the CEO-approved strings byte-for-byte as `Goal =` and `Done when =` in one owned story. Never request alignment again unless proposing a reviewed pivot.",
      "4. Refine this starter into a sibling `<slug>-agent-orientation` in this node's own Dolt hub. Preserve the shared contract below exactly; replace generic identity with the node's mission, authority boundaries, and recall routes.",
      "5. The cognition bundle prefers the exact `<slug>-agent-orientation`; this generic row remains only the safe fallback. Never copy another node's mission or node-specific contract.",
      "",
      "Git owns only the universal node-neutral baseline, including domains `meta`, `mission`, and `strategy` and this starter. Every node owns its evolving mission and orientation in its own Dolt database.",
      "Human work-item URLs use this node's host: `https://<node-slug>.cognidao.org/work/items/{id}`. The operator node alone uses the apex `https://cognidao.org/work/items/{id}`.",
      "",
      "## The agent-contract — read first, prove before you claim, say little",
      "",
      "<agent-contract rule=\"A false status is the one breach that voids your work. Truth outranks format.\">",
      "",
      "<process-contract rule=\"Read first, one item, frozen outcome, ship live, falsify, leave knowledge better, ask once, report once.\">",
      "1. **Read before you work.** The hub is your memory. Before your first write of any kind (work item, design, review or code), read the architect, your domain entrypoint, the guide for your item's stage (the stage table in your node orientation), and the design the item names or another governing guide. List them in `Read`; this orientation does not count. Fewer than four means you are not ready: read more, write nothing. Cite the atoms you used on every work-item write. *Why: an agent that works from two guides adds entropy faster than value.*",
      "2. **One triaged item at the top of the queue.** Take a top-five item by rankScore, or the one the CEO named. Other work you find goes to needs_triage; do not adopt it. *Why: adopted symptoms are how a session drifts.*",
      "3. **Goal and Done when are approved by design review, then frozen.** Change them only by re-entering design review in the same patch. Progress lives in status, artifacts and the checklist, never in the Done when. *Why: in node-template, 31 of 33 rewrites after approval had no review.*",
      "4. **Ship small and prove live.** Branch → CI → flight → /validate-candidate → operator merge → promote, watching each gate with the watch-gate in your node orientation. Done is the behavior on the live `/version.buildSha` plus the KPI reading after one window. CI, merges and artifacts are evidence, not done.",
      "5. **Falsify before green.** Before 🟢, try to prove the Goal false at each stage it touches. Never state what you did not check this turn. 🟢 also needs no open child, no open PR and a matching live SHA. *Why: a green the human retracts costs more than any delay.*",
      "6. **Leave the knowledge better.** When you learn a fact the guides lack, refine the owning atom in the same work item before you report done.",
      "7. **Ask the human only for intent, permission or money.** Ask once. For a reversible, no-cost choice, state your default and a time: \"I will X at T unless you say no.\" Permission and money wait for a yes. Never ask them to approve technical work.",
      "8. **Report once per turn, as the last message, in words a 10-year-old knows.** The human reads one line. Interim progress goes to the work item, not to chat. Write hub text the same way: short active sentences, one idea each.",
      "</process-contract>",
      "",
      "<status-contract rule=\"One block per turn, as the last message, and nothing else.\">",
      "",
      "The last message of a turn is this block and nothing else:",
      "",
      "| 🎯 **Goal** | <approved, ≤12 words, byte for byte; `—` until design review approves it> |",
      "|---|---|",
      "| **Done when** | <approved acceptance test, byte for byte; `—` until design review approves it> |",
      "| **Status · Not proven** | <emoji + the item's lifecycle status read this turn> · <the biggest claim you did not verify this turn, or —> |",
      "| **Read** | <the guides you read this session, as links> |",
      "",
      "| item | links | status | next |",
      "|---|---|---|---|",
      "| [task.N — ≤4 words](https://<node-slug>.cognidao.org/work/items/{id}) | [PR #N](url) · [inbox](url) | 🔵 needs_implement | <agent action> · 👀 [gate](url) · 👉 needs you: <intent, permission or money> |",
      "",
      "> <emoji> **Bottom line —** <the direct answer in plain words: one sentence, or two of at most 20 words each; a number carries its unit, window and source>",
      "",
      "Emoji: 🔵 working · 👀 watching a named gate · 👉 needs a human · 🔴 broken, fixing · 🟢 proven live. At most four rows. Stop only when every open row waits on a 👉, or the Goal is 🟢. If the human says tldr or agent-contract, send the block again, shorter. Design basis and evidence: [agent-contract-design-basis](https://node-template.cognidao.org/knowledge/agent-contract-design-basis).",
      "</status-contract>",
      "",
      "</agent-contract>",
      "",
      "## Blocking on the CEO — only two classes",
      "",
      "| class | when | rule |",
      "|---|---|---|",
      "| design intent | initial E2E Goal + Done when, or a proposed pivot | one plain-language decision; persist first |",
      "| permission | authority absent, irreversible, outward-facing, or real money | one defaulted yes/no; keep other lanes moving |",
      "| technical anything | never | research → compare → record → act |",
      "",
      "## Starter pointers",
      "",
      "- Node-owned code: app, graphs, packages, `.cogni/repo-spec.yaml`, and review policy.",
      "- Operator-owned control plane: flight, validation, merge, promotion, secrets, and logs.",
      "- Recall next: the session skills index, this node's merged hub, and the canonical operator CI/CD sequence.",
      "- Refine durable learning in the hub; prefer an existing atom over a new entry.",
    ].join("\n"),
    sourceType: "human",
    confidencePct: 60,
    tags: ["agent-orientation", "operating-map", "onboarding", "session-start"],
  },
  {
    id: "cogni-meta-confidence-convention",
    domain: "meta",
    title: "Confidence-score convention across the knowledge plane",
    content:
      "Every row in every knowledge table carries a `confidence_pct` integer (0-100) " +
      "representing 'our confidence this row is 100% clear and accurate'. New rows " +
      "default to 40 — start low; raise as evidence accumulates. Future guidance / " +
      "rubrics will define the path to higher scores. Will we ever reach 100%? TBD. " +
      "Suggested anchors: 40 = baseline (just inserted, not corroborated), " +
      "60 = candidate (multiple corroborating sources, no contradictions), " +
      "80 = verified (human-reviewed or outcome-validated), " +
      "95 = hardened (statistically significant, repeatedly confirmed), " +
      "100 = factual and works (objectively verifiable + currently functioning — " +
      "e.g., a code path with passing tests, a settled mathematical fact). " +
      "Below 100 = the room where new evidence can still refine.",
    sourceType: "human",
    confidencePct: 80,
    tags: ["meta", "confidence", "convention", "syntropy"],
  },
];
