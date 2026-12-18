// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/deploy/workload-isolation`
 * Purpose: Fork-safe guard (task.0278): the selection probe and break hooks are on only for a workload that is the probe canary.
 * Scope: Holds in every node that keeps this file. Asserts no workload file exists, no name except `canary` for the probe, and
 *   keys everything on the probe flag and the probe version path, never on a workload called `app`.
 * Invariants:
 *   (i)   a workload that sets any SELECTION_PROBE_* variable to "1" is named `canary` AND declares version-path = the probe route;
 *   (ii)  no workload on a non-probe version path sets any SELECTION_PROBE_* variable to "1";
 *   (iii) BREAK_PUBLIC and BLOCK_READS are "1" only where ENABLED is "1" in the same file;
 *   (iv)  only a workload named `canary` declares version-path = the probe route;
 *   (v)   a workload whose version-path is the probe route sets SELECTION_PROBE_ENABLED "1" (else its readiness 404s on candidate-a, loud only at deploy).
 * Notes: A fork that wants a differently named probe workload edits (i) and (iv) in its own copy. The workload parser is NOT the
 *   operator's; the operator's checker at sourceSha is the validator of record.
 * Side-effects: IO (reads .cogni/workloads)
 * @public
 */

import { describe, expect, it } from "vitest";
import {
  PROBE_ENABLED,
  PROBE_ROUTE,
  readRepoWorkloads,
  readWorkloadFacts,
  type WorkloadFacts,
} from "./workload-manifest-facts";

const PROBE_NAME = "canary";
const probeVars = (w: WorkloadFacts) =>
  Object.entries(w.variables).filter(([k]) => k.startsWith("SELECTION_PROBE_"));

export function isolationViolations(workloads: readonly WorkloadFacts[]): string[] {
  const out: string[] = [];
  for (const w of workloads) {
    const on = probeVars(w).filter(([, v]) => v === "1");
    const onProbePath = w.versionPath === PROBE_ROUTE;
    if (on.length > 0 && w.name !== PROBE_NAME)
      out.push(`(i) ${w.file}: workload "${w.name}" sets ${on.map(([k]) => k).join(", ")} but is not named "${PROBE_NAME}". A fork with a differently named probe workload edits rules (i) and (iv) in its own copy.`);
    if (on.length > 0 && !onProbePath)
      out.push(`(i)/(ii) ${w.file}: sets ${on.map(([k]) => k).join(", ")} but its cogni.dev/version-path is ${w.versionPath ?? "(default /version)"}, not ${PROBE_ROUTE}`);
    if (w.variables[PROBE_ENABLED] !== "1") {
      for (const key of ["SELECTION_PROBE_BREAK_PUBLIC", "SELECTION_PROBE_BLOCK_READS"])
        if (w.variables[key] === "1")
          out.push(`(iii) ${w.file}: ${key} is "1" without ${PROBE_ENABLED} "1"`);
    }
    if (onProbePath && w.name !== PROBE_NAME)
      out.push(`(iv) ${w.file}: workload "${w.name}" declares version-path ${PROBE_ROUTE}; only "${PROBE_NAME}" may. A fork with a differently named probe workload edits rules (i) and (iv) in its own copy.`);
    if (onProbePath && w.variables[PROBE_ENABLED] !== "1")
      out.push(`(v) ${w.file}: version-path is ${PROBE_ROUTE} but ${PROBE_ENABLED} is not "1"; the probe route would 404 and the release would fail readiness`);
  }
  return out;
}

const fixture = (name: string, annotations: string, variables = "") =>
  readWorkloadFacts(
    `${name}.yaml`,
    `metadata:\n  name: ${name}\n  annotations:\n${annotations}\ncontainers:\n  app:\n    image: .\n${variables}`,
  );
const vars = (...pairs: string[]) => `    variables:\n${pairs.map((p) => `      ${p}`).join("\n")}\n`;
const SEL = '    cogni.dev/selection: "true"';

describe("workload isolation of the selection probe (this repo)", () => {
  it("has no violation in the workload files present", () => {
    expect(isolationViolations(readRepoWorkloads())).toEqual([]);
  });
});

describe("workload isolation rules (fixtures, fork layouts)", () => {
  it("passes with zero workload files", () => {
    expect(isolationViolations([])).toEqual([]);
  });

  it("passes the node-template canary shape", () => {
    const canary = fixture("canary", `${SEL}\n    cogni.dev/version-path: ${PROBE_ROUTE}`, vars('SELECTION_PROBE_ENABLED: "1"', 'SELECTION_PROBE_BREAK_PUBLIC: "0"', 'SELECTION_PROBE_BLOCK_READS: "0"'));
    expect(isolationViolations([canary])).toEqual([]);
  });

  it("passes a fork whose own workload (any name) opted in with no probe flag or path", () => {
    expect(isolationViolations([fixture("app", SEL), fixture("poly", SEL)])).toEqual([]);
  });

  it("(i)/(ii): a probe flag on an opted-in app fails", () => {
    const app = fixture("app", SEL, vars('SELECTION_PROBE_ENABLED: "1"'));
    expect(isolationViolations([app]).join("\n")).toMatch(/not named "canary"/);
    expect(isolationViolations([app]).join("\n")).toMatch(/not \/selection-probe/);
  });

  it("(i): a probe flag on a canary that keeps the default /version path fails", () => {
    const canary = fixture("canary", SEL, vars('SELECTION_PROBE_ENABLED: "1"'));
    expect(isolationViolations([canary]).join("\n")).toMatch(/not \/selection-probe/);
  });

  it("(iii): a break flag without the enable flag fails", () => {
    const w = fixture("canary", `    cogni.dev/version-path: ${PROBE_ROUTE}`, vars('SELECTION_PROBE_ENABLED: "0"', 'SELECTION_PROBE_BREAK_PUBLIC: "1"'));
    expect(isolationViolations([w]).join("\n")).toMatch(/\(iii\)/);
  });

  it("(iv): the probe version path on a workload not named canary fails", () => {
    const w = fixture("app", `    cogni.dev/version-path: ${PROBE_ROUTE}`, vars('SELECTION_PROBE_ENABLED: "1"'));
    expect(isolationViolations([w]).join("\n")).toMatch(/\(iv\)/);
  });

  it("(v): a canary with the probe path and no flag fails", () => {
    const w = fixture("canary", `${SEL}\n    cogni.dev/version-path: ${PROBE_ROUTE}`);
    expect(isolationViolations([w]).join("\n")).toMatch(/\(v\)/);
  });

  it("(v): a canary with the probe path and the flag set to 0 fails", () => {
    const w = fixture("canary", `    cogni.dev/version-path: ${PROBE_ROUTE}`, vars('SELECTION_PROBE_ENABLED: "0"'));
    expect(isolationViolations([w]).join("\n")).toMatch(/\(v\)/);
  });

  it("(v) keys on the path, not on the name: a non-canary probe path also fails (v)", () => {
    const w = fixture("poly", `    cogni.dev/version-path: ${PROBE_ROUTE}`);
    const v = isolationViolations([w]).join("\n");
    expect(v).toMatch(/\(v\)/);
    expect(v).toMatch(/\(iv\)/);
  });
});
