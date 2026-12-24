// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/repo-spec/tests/merge-gate`
 * Purpose: Verify merge_gate schema defaults, strictness, and the repo's committed config files.
 * Scope: Schema unit tests and read-only validation of .cogni/repo-spec.yaml and .cogni/service-links.yaml.
 * Side-effects: filesystem reads of .cogni/ config files
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { mergeGateSpecSchema, parseRepoSpec, parseServiceLinksFile } from "../src/index.js";
import { buildTestRepoSpec } from "../src/testing.js";

const REPO_ROOT = resolve(__dirname, "../../..");

describe("mergeGateSpecSchema", () => {
  it("applies strict defaults when empty object is provided", () => {
    expect(mergeGateSpecSchema.parse({})).toEqual({
      mode: "strict",
      require_candidate_release: true,
      allow_owner_waiver: true,
    });
  });

  it.each(["strict", "advisory", "off"] as const)("accepts mode %s", (mode) => {
    expect(
      mergeGateSpecSchema.parse({
        mode,
        require_candidate_release: false,
        allow_owner_waiver: false,
      })
    ).toEqual({
      mode,
      require_candidate_release: false,
      allow_owner_waiver: false,
    });
  });

  it("rejects unknown mode and unknown keys (.strict())", () => {
    expect(() => mergeGateSpecSchema.parse({ mode: "warn" })).toThrow();
    expect(() => mergeGateSpecSchema.parse({ extra: true })).toThrow();
  });

  it("keeps merge_gate optional on repoSpecSchema and parses committed .cogni/repo-spec.yaml", () => {
    expect(buildTestRepoSpec().merge_gate).toBeUndefined();
    const specText = readFileSync(resolve(REPO_ROOT, ".cogni/repo-spec.yaml"), "utf8");
    const parsed = parseRepoSpec(specText);
    expect(parsed.merge_gate).toEqual({
      mode: "advisory",
      require_candidate_release: true,
      allow_owner_waiver: true,
    });
  });

  it("parses committed .cogni/service-links.yaml trusted homes for candidate-a and production", () => {
    const linksText = readFileSync(resolve(REPO_ROOT, ".cogni/service-links.yaml"), "utf8");
    const candidate = parseServiceLinksFile(linksText, "candidate-a");
    expect(candidate.status).toBe("ok");
    expect(candidate.trustedHomes).toEqual([
      {
        issuer: "https://toks5-test.cognidao.org",
        jwks_uri: "https://toks5-test.cognidao.org/.well-known/jwks.json",
        services: ["node-ai"],
      },
      {
        issuer: "https://test.cognidao.org",
        jwks_uri: "https://test.cognidao.org/.well-known/jwks.json",
        services: ["git-review", "merge-gate"],
      },
    ]);

    const production = parseServiceLinksFile(linksText, "production");
    expect(production.status).toBe("ok");
    expect(production.trustedHomes).toEqual([
      {
        issuer: "https://cognidao.org",
        jwks_uri: "https://cognidao.org/.well-known/jwks.json",
        services: ["git-review", "merge-gate"],
      },
    ]);
  });
});
