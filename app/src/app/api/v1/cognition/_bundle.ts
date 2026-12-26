// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/api/v1/cognition/_bundle`
 * Purpose: Thin adapter over the shared session-bundle composer
 *   (`@cogni/knowledge-base/cognition-bundle`). Passes no rule inputs.
 * Scope: Pure function + types. No I/O, no env, no container.
 * Invariants:
 *   - NO_COGNITION_IN_CODE: rule text lives in `<slug>-agent-orientation` on the
 *     hub, never here; the input type omits the composer's rule-text slots
 *     (task.0225, cognition-rule-text-retirement).
 *   - ORIENTATION_LOADED_IN_FULL, GOALS_AFTER_ORIENTATION and
 *     ROUTE_BY_DOMAIN_AND_ARCHITECT are owned by the shared composer
 *     (story.5101, story.0044); the JSON response keeps the complete governingIndex.
 * Side-effects: none
 * @internal
 */

import {
	renderBundleMarkdown as renderSharedBundleMarkdown,
	type RenderBundleInput as SharedRenderBundleInput,
} from "@cogni/knowledge-base/cognition-bundle";

export type { OrientationEntry } from "@cogni/knowledge-base/cognition-bundle";

export type RenderBundleInput = Omit<
	SharedRenderBundleInput,
	"toolingInvariants" | "watchGate" | "legacyDirectives"
>;

const AGENT_CONTRACT_PATTERN =
	/<agent-contract(?:\s[^>]*)?>[\s\S]*\S[\s\S]*<\/agent-contract>/;

/** True when `markdown` contains a non-empty paired `<agent-contract>...</agent-contract>` block. */
export function hasAgentContract(markdown: string): boolean {
	return AGENT_CONTRACT_PATTERN.test(markdown);
}

/**
 * Render the kickstart bundle as GFM markdown. A SessionStart hook echoes this
 * verbatim to stdout; Claude Code and Codex both inject SessionStart stdout
 * into the model's context.
 */
export function renderBundleMarkdown(input: RenderBundleInput): string {
	return renderSharedBundleMarkdown(input);
}
