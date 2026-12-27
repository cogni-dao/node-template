// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/knowledge/_components/htmlShell`
 * Purpose: Delegate sandboxed iframe `srcDoc` shell rendering for `entryType=html`
 *   knowledge entries to `@cogni/knowledge-base-ui` (`ONE_RENDERER_FOR_ALL_NODES`).
 * Scope: Thin re-export — no local token or CSS forks.
 * Links: https://node-template.cognidao.org/knowledge/knowledge-human-visuals, https://node-template.cognidao.org/work/items/story.0117
 * @internal
 */

export {
	buildHtmlShell,
	type RenderTheme,
} from "@cogni/knowledge-base-ui";
