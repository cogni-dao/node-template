// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/workload-selection`
 * Purpose: Public surface of the node-side workload selection client.
 * Scope: Re-exports only.
 * Side-effects: none
 * @public
 */

export {
  createSelectionClient,
  type SelectionClient,
  type SelectionClientOptions,
  type SelectionEvent,
  type SelectionReadFailure,
} from "./client";
export { type SelectionEnvOptions, selectionOptionsFromEnv } from "./env";
export {
  applyAnswer,
  INITIAL_SELECTION_STATE,
  isSelected,
  parseAnswer,
  type ApplyResult,
  type ParseResult,
  type SelectionAnswer,
  type SelectionState,
} from "./state";
