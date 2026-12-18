// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/deploy/canary-manifest`
 * Purpose: node-template canary facts for the selection proof (task.0278): opted in, qualified, on the probe route, proof flags off at merge.
 * Scope: Skips ONLY when .cogni/workloads/canary.yaml is absent. It does not skip when the probe flag is absent: a canary on the
 *   probe path with no flag must fail loudly here and in workload-isolation rule (v), not pass silently.
 * Invariants: At the merge head BREAK_PUBLIC and BLOCK_READS are "0". The proof commits flip one of them on purpose, and this suite
 *   is red on those commits by design (they are never the merge head).
 * Notes: The operator's workload-manifest checker at sourceSha is the validator of record, not this test.
 * Side-effects: IO (reads .cogni/workloads/canary.yaml)
 * @public
 */

import { describe, expect, it } from "vitest";
import {
  PROBE_ENABLED,
  PROBE_ROUTE,
  readRepoWorkload,
  readWorkloadFacts,
  type WorkloadFacts,
} from "./workload-manifest-facts";

export function canaryViolations(w: WorkloadFacts): string[] {
  const out: string[] = [];
  const expectEq = (what: string, got: unknown, want: unknown) => {
    if (got !== want) out.push(`${what}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
  };
  expectEq(PROBE_ENABLED, w.variables[PROBE_ENABLED], "1");
  expectEq("SELECTION_PROBE_BREAK_PUBLIC", w.variables.SELECTION_PROBE_BREAK_PUBLIC, "0");
  expectEq("SELECTION_PROBE_BLOCK_READS", w.variables.SELECTION_PROBE_BLOCK_READS, "0");
  expectEq("cogni.dev/selection", w.selection, "true");
  expectEq("cogni.dev/exclusive", w.exclusive, "false");
  expectEq("cogni.dev/version-path", w.versionPath, PROBE_ROUTE);
  if (!w.qualificationPath?.startsWith("/")) out.push("cogni.dev/qualification-path must be a path");
  const ms = Number(w.qualificationTimeoutMs);
  if (!Number.isInteger(ms) || ms < 1 || ms > 20000)
    out.push("cogni.dev/qualification-timeout-ms must be an integer in 1..20000");
  return out;
}

const good = `metadata:
  name: canary
  annotations:
    cogni.dev/exclusive: "false"
    cogni.dev/selection: "true"
    cogni.dev/qualification-path: /api/v1/deploy/qualification
    cogni.dev/qualification-timeout-ms: "15000"
    cogni.dev/version-path: /selection-probe
containers:
  app:
    image: .
    variables:
      SELECTION_PROBE_ENABLED: "1"
      SELECTION_PROBE_BREAK_PUBLIC: "0"
      SELECTION_PROBE_BLOCK_READS: "0"
`;

const canary = readRepoWorkload("canary.yaml");

describe.skipIf(canary === undefined)("node-template canary manifest (merge head)", () => {
  it("declares the selection facts and has every proof flag off", () => {
    expect(canary && canaryViolations(canary)).toEqual([]);
  });
});

describe("canary manifest rules (fixtures)", () => {
  const facts = (text: string) => readWorkloadFacts("canary.yaml", text);

  it("accepts the merge-head shape", () => {
    expect(canaryViolations(facts(good))).toEqual([]);
  });

  it("fails a canary with the probe path and no enable flag (does not skip)", () => {
    const text = good.replace('      SELECTION_PROBE_ENABLED: "1"\n', "");
    expect(canaryViolations(facts(text)).join("\n")).toMatch(/SELECTION_PROBE_ENABLED/);
  });

  it("fails on the break proof commit and on the block proof commit", () => {
    expect(canaryViolations(facts(good.replace('BREAK_PUBLIC: "0"', 'BREAK_PUBLIC: "1"'))).join("\n")).toMatch(/BREAK_PUBLIC/);
    expect(canaryViolations(facts(good.replace('BLOCK_READS: "0"', 'BLOCK_READS: "1"'))).join("\n")).toMatch(/BLOCK_READS/);
  });

  it("fails without selection, an exclusive release, a bad timeout or the default version path", () => {
    expect(canaryViolations(facts(good.replace('cogni.dev/selection: "true"', 'cogni.dev/selection: "false"'))).join("\n")).toMatch(/selection/);
    expect(canaryViolations(facts(good.replace('exclusive: "false"', 'exclusive: "true"'))).join("\n")).toMatch(/exclusive/);
    expect(canaryViolations(facts(good.replace('"15000"', '"20001"'))).join("\n")).toMatch(/timeout/);
    expect(canaryViolations(facts(good.replace("cogni.dev/version-path: /selection-probe\n", ""))).join("\n")).toMatch(/version-path/);
  });
});
