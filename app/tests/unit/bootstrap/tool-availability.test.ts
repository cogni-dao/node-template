// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/tool-availability`
 * Purpose: The node tells the in-process provider that web search is usable only with NODE_TAVILY_API_KEY (story.0095).
 * Scope: The availability function only; withholding and its event are proven in the package provider tests.
 * Invariants: WEB_SEARCH_NEEDS_NODE_KEY, NO_SECRET_IN_REASON
 * Side-effects: none
 * Links: https://node-template.cognidao.org/work/items/story.0095
 */

import { WEB_SEARCH_NAME } from "@cogni/ai-tools";
import { describe, expect, it } from "vitest";
import { createNodeToolAvailability } from "@/bootstrap/ai/tool-availability";

describe("node tool availability", () => {
  it("withholds web search with no key, naming only the reason", () => {
    const availability = createNodeToolAvailability(() => ({}));
    expect(availability(WEB_SEARCH_NAME)).toEqual({ available: false, reason: "no_key" });
  });

  it("offers web search once the key is set, read on every call", () => {
    let key: string | undefined;
    const availability = createNodeToolAvailability(() => ({ NODE_TAVILY_API_KEY: key }));
    expect(availability(WEB_SEARCH_NAME).available).toBe(false);
    key = "synthetic-node-credential";
    expect(availability(WEB_SEARCH_NAME)).toEqual({ available: true });
  });

  it("uses the fake adapter in test mode, so web search stays available there", () => {
    const availability = createNodeToolAvailability(() => ({ isTestMode: true }));
    expect(availability(WEB_SEARCH_NAME)).toEqual({ available: true });
  });

  it("never affects another tool", () => {
    const availability = createNodeToolAvailability(() => ({}));
    expect(availability("core__get_current_time")).toEqual({ available: true });
    expect(availability("core__sandbox_shell")).toEqual({ available: true });
  });
});
