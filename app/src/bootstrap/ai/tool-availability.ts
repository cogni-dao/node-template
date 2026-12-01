// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/ai/tool-availability`
 * Purpose: Tell the in-process provider which tools cannot work on this node right now, so it withholds them instead of offering a tool that always fails.
 * Scope: Wiring only. The provider owns withholding and the `agent_tool.withheld` event; this file only answers "is this tool usable here".
 * Invariants:
 *   - WEB_SEARCH_NEEDS_NODE_KEY: `core__web_search` is available only when `NODE_TAVILY_API_KEY` is set (APP_ENV=test uses the fake adapter, so it is available there)
 *   - NO_SECRET_IN_REASON: the reason is a fixed word (`no_key`), never the key or its length
 * Side-effects: none (reads env per call)
 * Links: https://node-template.cognidao.org/work/items/story.0095
 * @internal
 */

import { WEB_SEARCH_NAME } from "@cogni/ai-tools";
import type { ToolAvailability } from "@cogni/langgraph-graphs/inproc";

/** The slice of the server env this answer reads. */
export interface ToolAvailabilityEnv {
  readonly NODE_TAVILY_API_KEY?: string | undefined;
  readonly isTestMode?: boolean | undefined;
}

/** `readEnv` is called on every run, so a key set after start is seen without a restart of this module. */
export function createNodeToolAvailability(
  readEnv: () => ToolAvailabilityEnv,
): (toolId: string) => ToolAvailability {
  return (toolId) => {
    if (toolId !== WEB_SEARCH_NAME) return { available: true };
    const env = readEnv();
    return env.isTestMode || env.NODE_TAVILY_API_KEY
      ? { available: true }
      : { available: false, reason: "no_key" };
  };
}
