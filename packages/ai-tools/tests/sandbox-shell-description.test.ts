// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/ai-tools/tests/sandbox-shell-description`
 * Purpose: The shell tool's description names the injected credential and links the auth guide (task.0217).
 * Side-effects: none
 */

import { describe, expect, it } from "vitest";
import { sandboxShellContract } from "../src/tools/sandbox-shell";

describe("core__sandbox_shell description", () => {
  const text = sandboxShellContract.description;

  it("names the injected token and the one-repo scope", () => {
    expect(text).toContain("$GH_TOKEN");
    expect(text).toContain("one repo");
  });

  it("gives the repo lookup and the pull request route that work without gh", () => {
    expect(text).toContain("api.github.com/installation/repositories");
    expect(text).toContain("/pulls");
  });

  it("links the auth guide", () => {
    expect(text).toContain("https://node-template.cognidao.org/knowledge/node-sandbox-coding");
  });
});
