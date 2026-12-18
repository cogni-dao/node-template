// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/deploy/workload-manifest-facts`
 * Purpose: Read only the named facts the selection guard tests need from `.cogni/workloads/*.yaml`.
 * Scope: Parses YAML with the `yaml` package and reads fields. It does NOT validate a manifest: the operator's workload-manifest
 *   checker at sourceSha is the validator of record, and the first canary release is the first real parse.
 * Invariants: Keys on annotations and variables, never on a workload name except where a test says so.
 * Side-effects: IO (reads the workloads directory)
 * @internal
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

/** The probe route a canary declares as its `cogni.dev/version-path`. */
export const PROBE_ROUTE = "/selection-probe";
export const PROBE_ENABLED = "SELECTION_PROBE_ENABLED";

export interface WorkloadFacts {
  readonly file: string;
  readonly name: string;
  readonly selection: string | undefined;
  readonly versionPath: string | undefined;
  readonly qualificationPath: string | undefined;
  readonly qualificationTimeoutMs: string | undefined;
  readonly exclusive: string | undefined;
  /** Every container's plain `variables`, merged. */
  readonly variables: Readonly<Record<string, string>>;
}

const asString = (v: unknown): string | undefined =>
  typeof v === "string" ? v : v === undefined || v === null ? undefined : String(v);

export function readWorkloadFacts(file: string, text: string): WorkloadFacts {
  const doc = (parse(text) ?? {}) as Record<string, unknown>;
  const metadata = (doc.metadata ?? {}) as Record<string, unknown>;
  const annotations = (metadata.annotations ?? {}) as Record<string, unknown>;
  const containers = (doc.containers ?? {}) as Record<string, unknown>;
  const variables: Record<string, string> = {};
  for (const container of Object.values(containers)) {
    const vars = ((container ?? {}) as Record<string, unknown>).variables;
    if (vars && typeof vars === "object") {
      for (const [k, v] of Object.entries(vars)) variables[k] = String(v);
    }
  }
  return {
    file,
    name: asString(metadata.name) ?? path.basename(file, ".yaml"),
    selection: asString(annotations["cogni.dev/selection"]),
    versionPath: asString(annotations["cogni.dev/version-path"]),
    qualificationPath: asString(annotations["cogni.dev/qualification-path"]),
    qualificationTimeoutMs: asString(annotations["cogni.dev/qualification-timeout-ms"]),
    exclusive: asString(annotations["cogni.dev/exclusive"]),
    variables,
  };
}

export function workloadsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // app/tests/unit/deploy -> repo root
  return path.resolve(here, "../../../../.cogni/workloads");
}

/** Every workload file present in this repo; an empty list when the directory is absent. */
export function readRepoWorkloads(): WorkloadFacts[] {
  const dir = workloadsDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".yaml"))
    .sort()
    .map((f) => readWorkloadFacts(f, readFileSync(path.join(dir, f), "utf8")));
}

export function readRepoWorkload(file: string): WorkloadFacts | undefined {
  const full = path.join(workloadsDir(), file);
  return existsSync(full) ? readWorkloadFacts(file, readFileSync(full, "utf8")) : undefined;
}
