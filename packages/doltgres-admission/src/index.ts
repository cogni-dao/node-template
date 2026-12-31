// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

export {
  createDoltLocalWriteGate,
  DoltLocalWriteGateTimeoutError,
  isDoltLocalWriteGateTimeoutError,
  MAX_LOCAL_GATE_WAITERS,
} from "./local-write-gate.js";
export type { DoltLocalWriteGate } from "./local-write-gate.js";
export {
  acquireDoltWriterLocks,
  assertDoltWriterLock,
  doltWriterLockKey,
  DoltWriterAdmissionError,
  LOCK_RETRY_MAX_MS,
  LOCK_RETRY_MS,
  LOCK_WAIT_MS,
} from "./locks.js";
export type {
  DoltWriterConnection,
  DoltWriterLock,
  DoltWriterProtocol,
} from "./locks.js";
export {
  runDoltBranchMutation,
  reconcileAbandonedDoltOperation,
  captureDoltPersistedCleanEdit,
  captureDoltFreshCleanEdit,
  DoltPersistedCleanEditConflictError,
  DoltBranchMutationUncertainError,
} from "./branch-mutation.js";
export type {
  DoltBranchMutationOptions,
  DoltBranchMutationResult,
  DoltAbandonedOperationProof,
  DoltPersistedCleanEditReceipt,
  DoltFreshCleanEditReceipt,
} from "./branch-mutation.js";

export {
  ACQUIRE_TIMEOUT_MS,
  DoltNativeSessionExecutor,
  QUEUE_WAIT_MS,
} from "./native-session-executor.js";
export type {
  DoltNativeBusyReason,
  DoltNativeSessionOptions,
  DoltNativeSessionErrors,
  DoltNativeSessionLogger,
  DoltNativeWriterPool,
  DoltNativeReservedConnection,
  DoltNativeWriteConnection,
  DoltNativeWriterGuard,
} from "./native-session-executor.js";
