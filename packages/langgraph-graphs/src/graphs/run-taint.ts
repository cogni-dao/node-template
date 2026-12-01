// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/langgraph-graphs/graphs/run-taint`
 * Purpose: The one per-run flag that says the run has seen untrusted web text, and the rule that sets it at run start.
 * Scope: State and a pure history check. Enforcement lives with the guards that read it (the provider's shell recheck, the coordinator's schedule guard).
 * Invariants:
 *   - ONE_TAINT_PER_RUN: the provider creates one `RunTaint` per run and shares it with the run's hooks; no guard builds its own per call
 *   - TAINT_NEVER_CLEARS: once marked, a run stays tainted to its end
 *   - TAINT_FROM_ASSISTANT_CALL: replayed `tool` messages carry only `toolCallId`, so history taint resolves from an assistant `toolCalls` entry named `core__web_search`, never from a tool message
 * Side-effects: none
 * Links: https://node-template.cognidao.org/work/items/story.0095
 * @public
 */

import { WEB_SEARCH_NAME } from "@cogni/ai-tools";

/** The tool whose results taint a run. */
export const TAINTING_TOOL_NAME = WEB_SEARCH_NAME;

export class RunTaint {
  private marked: boolean;

  constructor(tainted = false) {
    this.marked = tainted;
  }

  get tainted(): boolean {
    return this.marked;
  }

  /** The run called the tainting tool (or its input history shows an earlier call). */
  mark(): void {
    this.marked = true;
  }
}

/** True when an assistant message in the input history holds a call to the tainting tool. */
export function historyHoldsWebSearch(
  messages: readonly {
    readonly role: string;
    readonly toolCalls?: readonly { readonly name: string }[] | undefined;
  }[],
): boolean {
  return messages.some(
    (message) =>
      message.role === "assistant" &&
      (message.toolCalls ?? []).some((call) => call.name === TAINTING_TOOL_NAME),
  );
}
