// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/workload-selection/env`
 * Purpose: Read the three keys the operator injects into an opted-in workload.
 * Scope: Pure; takes an env record, never touches process.env.
 * Invariants: DISABLED_WITHOUT_KEYS: any missing or blank key yields undefined, so a non-opted workload has no client.
 *   The URL is used verbatim: no query, no trailing slash added.
 * Side-effects: none
 * @public
 */

export interface SelectionEnvOptions {
  readonly attemptId: string;
  readonly url: string;
  readonly token: string;
}

export function selectionOptionsFromEnv(
  env: Record<string, string | undefined>,
): SelectionEnvOptions | undefined {
  const attemptId = env.COGNI_ATTEMPT_ID?.trim();
  const url = env.COGNI_SELECTION_URL?.trim();
  const token = env.COGNI_WORKLOAD_TOKEN?.trim();
  if (!attemptId || !url || !token) return undefined;
  return { attemptId, url, token };
}
