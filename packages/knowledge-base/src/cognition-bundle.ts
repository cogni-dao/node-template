// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/knowledge-base/cognition-bundle`
 * Purpose: The shared session-start bundle composer. Renders the kickstart
 *   markdown: node identity, the orientation entry in full, goals, the fixed
 *   navigation frame (operator guidance, domain table, work-item ledger).
 * Scope: Pure rendering. No I/O, no env, no container, no Drizzle. Route, hub
 *   read and node identity stay in each app.
 * Invariants:
 *   - NO_COGNITION_IN_PACKAGE: the package holds no directive. Tooling
 *     invariants, the watch gate and the four `legacyDirectives` lines are
 *     inputs; an absent or empty input omits its part and adds nothing.
 *   - NAVIGATION_ONLY: headings, endpoint paths, credential names, the domain
 *     table and the candidate host are navigation and stay here.
 *   - ORIENTATION_LOADED_IN_FULL: the current-node `<slug>-agent-orientation`
 *     entry renders in full.
 *   - GOALS_AFTER_ORIENTATION: goal text comes from `renderGoalsLines` in the
 *     consumer's `@cogni/knowledge-store`, so it follows that pin.
 *   - ROUTE_BY_DOMAIN_AND_ARCHITECT: `governingIndex` is accepted and never
 *     listed in the markdown.
 *   - ES2020: no `ErrorOptions`, `at()` or `replaceAll`.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/cognition-bundle-composer; task.0222
 * @public
 */

import { type GoalsSection, renderGoalsLines } from "@cogni/knowledge-store";
import {
  COGNITION_CREDENTIAL_NAMES,
  OPERATOR_GUIDANCE_POINTERS,
  OPERATOR_KNOWLEDGE_ORIGIN,
  OPERATOR_KNOWLEDGE_SHELVES,
} from "./cognition-navigation.js";

/** The current-node orientation entry, rendered in full as the session map. */
export interface OrientationEntry {
  readonly id: string;
  readonly content: string;
}

export interface BundleGoverningPointer {
  readonly id: string;
  readonly domain: string;
  readonly entryType: string;
  readonly useWhen: string;
}

export interface BundleSkillPointer {
  readonly id: string;
  readonly title: string;
  readonly entryType: string;
  readonly domain: string;
}

export interface BundleDomainPointer {
  readonly domain: string;
  readonly description: string | null;
  readonly entryCount: number;
}

/**
 * Old rule text the app still owns. Each slot is one directive sentence that
 * joins the end of its navigation line after one space. Absent or "" adds
 * nothing. The app deletes a slot once its orientation serves the text.
 */
export interface LegacyDirectives {
  /** Follows the credential-name line. */
  readonly credentials?: string;
  /** Follows the "no orientation yet" line. */
  readonly orientationSeed?: string;
  /** Follows the domain browse line. */
  readonly domainRefine?: string;
  /** Follows the work-queue line. */
  readonly queueAdopt?: string;
}

export interface RenderBundleInput {
  node: string;
  name: string;
  mission: string | null;
  generatedAt: string;
  origin: string;
  buildSha: string;
  /** The current node's `<slug>-agent-orientation` entry (full), or null if unseeded. */
  orientation: OrientationEntry | null;
  /** Approved goals, rendered right after the orientation. */
  goals: GoalsSection;
  skillsIndex: readonly BundleSkillPointer[];
  domainPointers: readonly BundleDomainPointer[];
  /** Accepted, never listed. */
  governingIndex?: readonly BundleGoverningPointer[];
  /** Absent or [] omits the `## Tooling invariants` heading and list. */
  toolingInvariants?: readonly string[];
  /** Absent or "" omits the watch-gate section. */
  watchGate?: string;
  legacyDirectives?: LegacyDirectives;
}

/** Join a directive after its line with one space; empty adds nothing. */
function withDirective(line: string, directive: string | undefined): string {
  return directive ? `${line} ${directive}` : line;
}

/** Make a string safe to drop into a GFM table cell (no `|`, no line breaks). */
function escapeCell(value: string | null | undefined): string {
  return (value ?? "")
    .replace(/\s*\r?\n\s*/g, " ")
    .replace(/\|/g, "\\|")
    .trim();
}

function operatorNavigationLines(credentials: string | undefined): string[] {
  const { node, operator, legacyOperator } = COGNITION_CREDENTIAL_NAMES;
  return [
    "## Operator guidance — explicit reads",
    "",
    `- Guides by intent, read with \`GET ${OPERATOR_KNOWLEDGE_ORIGIN}/api/v1/knowledge/{id}\`: ${OPERATOR_GUIDANCE_POINTERS.map((p) => `${p.intent} → \`${p.id}\``).join(" · ")}.`,
    `- Operator shelves (${OPERATOR_KNOWLEDGE_SHELVES.join(", ")}): \`GET ${OPERATOR_KNOWLEDGE_ORIGIN}/api/v1/knowledge/index?domain=<shelf>\`.`,
    withDirective(
      `- Local hub key \`${node}\`; operator reads use \`${operator}\`, else \`${legacyOperator}\`.`,
      credentials
    ),
    "",
  ];
}

/**
 * Render the kickstart bundle as GFM markdown. A SessionStart hook echoes this
 * verbatim to stdout; Claude Code and Codex both inject SessionStart stdout
 * into the model's context.
 */
export function renderBundleMarkdown(input: RenderBundleInput): string {
  const {
    node,
    name,
    mission,
    generatedAt,
    origin,
    buildSha,
    orientation,
    goals,
    skillsIndex,
    governingIndex,
    domainPointers,
    toolingInvariants = [],
    watchGate = "",
    legacyDirectives = {},
  } = input;
  // "2026-06-16 14:20" — human date, not an ISO wall of digits.
  const loadedAt = generatedAt.replace("T", " ").slice(0, 16);
  const skillCount =
    governingIndex !== undefined
      ? governingIndex.filter((r) => r.entryType === "skill").length
      : skillsIndex.length;
  const governingCount =
    governingIndex !== undefined ? governingIndex.length : skillCount;
  const skillsLabel = `${skillCount} ${skillCount === 1 ? "skill" : "skills"}`;
  const governingLabel =
    governingCount > skillCount ? `${governingCount} governing` : null;
  const subtitle = [
    mission,
    skillsLabel,
    governingLabel,
    `${domainPointers.length} domains`,
    `loaded ${loadedAt}`,
  ]
    .filter(Boolean)
    .join(" · ");

  // The node's candidate (pre-merge flight slot) — where "validated on
  // candidate" happens. operator is the primary test apex; every other node is
  // a slugged test host. Concrete so agents stop guessing the hostname.
  const candidateHost =
    name === "operator" ? "test.cognidao.org" : `${name}-test.cognidao.org`;

  const domainRows =
    domainPointers.length > 0
      ? domainPointers
          .map(
            (d) =>
              `| \`${d.domain}\` | ${d.entryCount} | ${escapeCell(d.description)} |`
          )
          .join("\n")
      : "| _(none)_ | | |";

  // The map, not just the constitution: the current-node orientation entry
  // rendered IN FULL — the bootstrap IS the orientation (no second recall).
  // Falls back to a seed line when unset so the convention surfaces even
  // before the entry exists.
  const orientationLines = orientation
    ? ["## Orientation — recall this first", "", orientation.content]
    : [
        "## Orientation — recall this first",
        "",
        `_${withDirective(`No \`${name}-agent-orientation\` entry yet.`, legacyDirectives.orientationSeed)}_`,
      ];

  const invariantLines =
    toolingInvariants.length > 0
      ? [
          "## Tooling invariants",
          "",
          toolingInvariants.map((line, i) => `${i + 1}. ${line}`).join("\n"),
          "",
        ]
      : [];

  const watchGateLines = watchGate
    ? ["## Watch an async gate — CI · flight · deploy", "", watchGate, ""]
    : [];

  return [
    `# ${name} — Cogni Session Cognition`,
    "",
    `> ${subtitle}`,
    ">",
    `> Delivered at session start from ${origin}/api/v1/cognition — replaces git-synced AGENTS.md sprawl. (node \`${node}\` · build \`${buildSha}\`)`,
    "",
    ...orientationLines,
    ...renderGoalsLines(goals),
    "",
    ...invariantLines,
    `_Your candidate (flight + validate target): \`https://${candidateHost}\` · Loki namespace \`cogni-candidate-a\`._`,
    "",
    ...watchGateLines,
    ...operatorNavigationLines(legacyDirectives.credentials),
    "## Knowledge domains — recall before you write",
    "",
    withDirective(
      `Browse \`GET ${origin}/api/v1/knowledge?domain=<domain>\`, read bodies with \`GET ${origin}/api/v1/knowledge/{id}\`.`,
      legacyDirectives.domainRefine
    ),
    "",
    "| domain | entries | about |",
    "| --- | --- | --- |",
    domainRows,
    "",
    "## Work items — this node's own ledger",
    "",
    `- Goal KPIs, live (NO_GOAL_PROGRESS in the bundle): \`GET ${origin}/api/v1/metrics/goals?history=none\`.`,
    withDirective(
      `- Top of the queue: \`GET ${origin}/api/v1/work/items?sortBy=rankScore&sortDirection=desc&limit=5&statuses=needs_triage,needs_research,needs_design,needs_design_review,needs_implement,needs_implementation_review,needs_validation,needs_merge,needs_closeout\`.`,
      legacyDirectives.queueAdopt
    ),
    `- File one: \`POST ${origin}/api/v1/work/items\` \`{type,title,summary,outcome,moves}\` — \`type\` ∈ task|bug|story|spike|subtask; the server allocates the id and pins the KPI baseline.`,
    `- Progress: \`PATCH ${origin}/api/v1/work/items/{id}\` \`{"reason":"<why, at most 25 words>","cites":[{"id":"<atom>"}],"set":{...}}\` — \`reason\` is required and lives in history; the wrapper is \`set\`. Schemas: \`GET ${origin}/.well-known/agent.json\`.`,
    "",
  ].join("\n");
}
