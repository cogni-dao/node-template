// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/langgraph-graphs/runtime/cogni/completion-errors`
 * Purpose: Carry the bounded host provider failure across bundled completion and runner copies.
 * Scope: Does not change the ordinary ai-core error registry.
 * Invariants: HOST_COMPLETION_ERROR_IS_BOUNDED, CROSS_COPY_SAFE
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/inproc-provider-package-design
 * @internal
 */
export class ProviderUnfundedError extends Error {
  readonly code = "provider_unfunded";
  constructor() {
    super("Completion failed: provider_unfunded");
    this.name = "AiExecutionError";
  }
}
export function isProviderUnfundedError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === "AiExecutionError" &&
    "code" in error &&
    error.code === "provider_unfunded"
  );
}
