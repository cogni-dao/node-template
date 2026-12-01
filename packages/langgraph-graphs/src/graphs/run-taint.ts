// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/langgraph-graphs/graphs/run-taint`
 * Purpose: The one per-run flag that says the run has seen untrusted web text, and the rule that sets it at run start.
 * Scope: State and a pure history check. Enforcement lives with the guards that read it (the provider's shell recheck, the coordinator's schedule guard).
 * Invariants:
 *   - ONE_TAINT_PER_RUN: the provider creates one `RunTaint` per run and shares it with the run's hooks; no guard builds its own per call
 *   - REFUSAL_ENDS_THE_RUN: a guard that refuses a tool because of the taint calls `refuse(tool)`; the provider turns it into a terminal denial with reason `web_tainted`, so the run ends with one fixed message that names the cause
 *   - TAINT_NEVER_CLEARS: once marked, a run stays tainted to its end
 *   - SEARCHES_ARE_CAPPED_PER_RUN: `MAX_WEB_SEARCHES_PER_RUN` bounds the searches one run may make; the counter lives with the run's taint so it cannot reset mid-run
 *   - TAINT_FROM_ASSISTANT_CALL: replayed `tool` messages carry only `toolCallId`, so history taint resolves from an assistant `toolCalls` entry named `core__web_search`, never from a tool message
 * Side-effects: none
 * Links: https://node-template.cognidao.org/work/items/story.0095
 * @public
 */

import { WEB_SEARCH_NAME } from "@cogni/ai-tools";

/** The tool whose results taint a run. */
export const TAINTING_TOOL_NAME = WEB_SEARCH_NAME;

/**
 * Most searches one run may make. A search returns only short snippets, so a model that cannot confirm a fact from them
 * searches again; unbounded, one chat ran 36 model calls over 185 seconds (candidate-a, 2026-12-01) and the edge dropped it.
 */
export const MAX_WEB_SEARCHES_PER_RUN = 6;

export class RunTaint {
  private marked: boolean;
  private searches = 0;
  private refusalListener: ((tool: string) => void) | undefined;

  constructor(tainted = false) {
    this.marked = tainted;
  }

  get tainted(): boolean {
    return this.marked;
  }

  /** The provider listens here; one listener per run. */
  onRefusal(listener: (tool: string) => void): void {
    this.refusalListener = listener;
  }

  /** A guard refused `tool` because the run is tainted. */
  refuse(tool: string): void {
    this.refusalListener?.(tool);
  }

  /** Count one search attempt; true while the run is still within `MAX_WEB_SEARCHES_PER_RUN`. */
  takeSearch(): boolean {
    this.searches += 1;
    return this.searches <= MAX_WEB_SEARCHES_PER_RUN;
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
