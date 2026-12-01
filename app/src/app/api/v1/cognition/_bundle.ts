// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/api/v1/cognition/_bundle`
 * Purpose: Thin adapter over the shared session-bundle composer
 *   (`@cogni/knowledge-base/cognition-bundle`). Owns this node's legacy rule
 *   text — the tooling invariants, the watch gate and four directive lines —
 *   and binds it into the composer as inputs.
 * Scope: Pure functions + legacy rule-text constants. No I/O, no env, no container.
 * Invariants:
 *   - IRREDUCIBLE_INVARIANTS_ALWAYS_PRESENT: the constant is the one piece of
 *     cognition that must render even when the hub is empty/unreachable.
 *   - NO_COGNITION_IN_CODE: the rule text here is legacy. Move it into
 *     `<slug>-agent-orientation`, then delete it; the shared composer needs no
 *     release for that (task.0222, cognition-bundle-composer).
 *   - ORIENTATION_LOADED_IN_FULL, GOALS_AFTER_ORIENTATION and
 *     ROUTE_BY_DOMAIN_AND_ARCHITECT are owned by the shared composer
 *     (story.5101, story.0044); the JSON response keeps the complete governingIndex.
 * Side-effects: none
 * @internal
 */

import {
	type RenderBundleInput as SharedRenderBundleInput,
	renderBundleMarkdown as renderSharedBundleMarkdown,
} from "@cogni/knowledge-base/cognition-bundle";

export type { OrientationEntry } from "@cogni/knowledge-base/cognition-bundle";

/**
 * The irreducible session contract. This is the ONLY cognition that is
 * code-owned rather than hub-delivered: it must survive an empty or unreachable
 * hub so every session still bootstraps. Everything expandable (skills, guides,
 * domain expertise) is delivered live from the knowledge hub on top of this.
 */
export const SESSION_BOOTSTRAP_INVARIANTS: readonly string[] = [
	"GROUND. Never act on intuition. Ground every decision in this node's goals, their KPIs and its documented practice: guides, skills, designs and roadmaps. Before any action, read the orientation, `node-template-architect`, and every governing atom it names, in full. If no guide covers the action, write or refine that guide first, in the same work item. A deliberate deviation also refines the guide first. Each work-item edit sends `cites` for the atoms you used.",
	"FOCUS. ONE work item and ONE node per session. Work only a triaged item: scored, goal-linked, with `moves` or a recorded measurement gap. Pick from the top five by rankScore, or take the item the CEO named. Every Goal you propose serves one active node goal and names the KPI it moves. Its Done when includes that KPI's reading after release. If no KPI fits, record the gap and propose one through `metrics-expert` first. The item is your plan: claim it and keep its Done when checklist current. The item's status gates the allowed action (status table in the agent-contract). Triage new work before anything else.",
	"PROVE. Ship the smallest change that moves the KPI, the same day. Done is a PASS /validate-candidate scorecard at the exact build SHA. Then read the moved KPI on production after one metric window, against its pinned baseline (`kpi-through-delivery`). Tests are CI hygiene, never proof.",
	"Ship via PR: branch → CI green → flight to candidate → /validate-candidate → operator merge → promote. Watch each async gate with <watch-gate> below.",
];

/**
 * How to watch an async CI/CD gate — the ONE portable technique, tagged for
 * machine parse + recall. Code-owned (survives an empty hub) and XML-structured
 * so any harness (Claude, Codex, OpenAI, plain shell) extracts the exact command
 * without prose parsing. Deliberately terse: five tagged atoms, no run-on prose.
 */
export const SESSION_WATCH_GATE = `<watch-gate rule="ONE blocking command; its exit code or matched value IS the verdict — no harness-specific monitor/background/notification primitive, never fire-and-forget, re-read the ground-truth signal before reporting">
  <ci-green>gh pr checks {PR} --watch --fail-fast — blocks; 0=all pass, nonzero=failed. NOT --required (omits real gates, e.g. build). Re-read after (one-shot 8=pending) — finished ≠ green.</ci-green>
  <flight-landed>poll curl -s {candidate}/version until .buildSha == PR-head SHA → then /validate-candidate. Bound it; no match = flight FAILED, report not hang. host: {node}-test.cognidao.org.</flight-landed>
  <deploy-landed>poll curl -s {target}/version until .buildSha == promoted SHA; bound, report on no-match. host: {node-}{preview,}cognidao.org.</deploy-landed>
  <truth>/version.buildSha is the only ground truth — CI and workflow "success" can lie.</truth>
</watch-gate>`;

/**
 * The four frame sentences that carry directives. Each joins the end of its
 * navigation line in the shared composer; the app deletes a slot once its
 * orientation serves the text.
 */
const LEGACY_DIRECTIVES = {
	credentials:
		"Never retry another key or host on 401/403. Check grants with GET /api/v1/agent/me; request node.flight, never self-approve.",
	orientationSeed:
		"Recall the hub, then seed one — the current-node operating map for agents (what this node is, where authority lives, what's safe, what to recall next) — and refine it as the repo changes.",
	domainRefine:
		"Refine in place over adding new: `/contribute-knowledge-to-cogni`.",
	queueAdopt: "Adopt over create.",
} as const;

export type RenderBundleInput = Omit<
	SharedRenderBundleInput,
	"toolingInvariants" | "watchGate" | "legacyDirectives"
> & {
	/** Defaults to `SESSION_BOOTSTRAP_INVARIANTS`. */
	toolingInvariants?: readonly string[];
};

/**
 * Render the kickstart bundle as GFM markdown. A SessionStart hook echoes this
 * verbatim to stdout; Claude Code and Codex both inject SessionStart stdout
 * into the model's context.
 */
export function renderBundleMarkdown(input: RenderBundleInput): string {
	return renderSharedBundleMarkdown({
		...input,
		toolingInvariants: input.toolingInvariants ?? SESSION_BOOTSTRAP_INVARIANTS,
		watchGate: SESSION_WATCH_GATE,
		legacyDirectives: LEGACY_DIRECTIVES,
	});
}
