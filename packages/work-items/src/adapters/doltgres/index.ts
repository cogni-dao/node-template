// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/work-items/adapters/doltgres`
 * Purpose: Barrel export for the Doltgres work-item adapter every node serves over HTTP.
 * Scope: Re-exports only. Does not contain implementation.
 * Invariants: Curated exports — never a wildcard (CURATED_EXPORTS).
 * Side-effects: none
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/work-items-port.md
 * @public
 */

export {
  WorkItemDeletionRetiredError,
  WorkItemGateFactsUnavailableError,
  WorkItemGateUnmetError,
  WorkItemHumanQuoteForbiddenError,
  WorkItemScoresInvalidError,
  WorkItemWriteOutcomeUnknownError,
} from "../../errors.js";
export {
  createDoltLocalWriteGate,
  type DoltLocalWriteGate,
  DoltgresWorkItemAdapter,
  type DoltgresWorkItemAdapterOptions,
  LOCK_WAIT_MS,
  OPERATOR_ID_FLOOR,
  RESERVE_TIMEOUT_MS,
  WORK_TEXT_SCAN_MAX_ROWS,
  WorkItemAlreadyExistsError,
  WorkItemAuthorizationError,
  WorkItemLeaseConflictError,
  WorkItemRevisionConflictError,
  WorkItemsBusyError,
  WorkItemsCapacityError,
} from "./adapter.js";
export {
  createDoltgresWorkItemStore,
  type DoltgresWorkItemStoreOptions,
} from "./store.js";
export {
  decodeCursor,
  encodeCursor,
  queryIdentity,
  InvalidCursorError,
  type WorkItemCursor,
} from "./cursor.js";
export type {
  WorkItemsContentPort,
  WorkItemsCreateInput,
  WorkItemsDoltgresPort,
  WorkItemsPatchInput,
  WorkItemsPatchSet,
} from "./ports.js";
