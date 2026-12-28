// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/agent-grants/credentials`
 * Purpose: Public surface of revocable hashed agent credentials (revocable keys). A node adopts this subpath alone.
 * Scope: Re-exports only.
 * Side-effects: none
 * @public
 */

export {
  adminLiftAgentStopOperation,
  adminResetAgentCredentialOperation,
  adminStopAgentOperation,
  type CredentialHttpInput,
  type CredentialHttpResponse,
  confirmAgentCredentialOperation,
  credentialDenialHttp,
  credentialErrorHttp,
  credentialHttp,
  credentialSummarySchema,
  listAgentCredentialsOperation,
  revokeAgentCredentialOperation,
  rotateAgentCredentialOperation,
  upgradeAgentCredentialOperation,
} from "./http";
export { agentRolesHasRoles, createPostgresCredentialStore, type CredentialSql, type PostgresCredentialStoreOptions } from "./postgres";
export {
  formatRevocableKey,
  isRevocableKey,
  isWellFormedRevocableKey,
  REVOCABLE_KEY_PREFIX,
  REVOCABLE_KEY_SCAN_PATTERN,
} from "./key-format";
export {
  type ActiveMintedKey,
  assertV1NotSuperseded,
  confirmCredential,
  CredentialRateLimitedError,
  CredentialStoreUnavailableError,
  hashAgentKey,
  liftAgentStop,
  listCredentials,
  type MintedKey,
  registerAgentKey,
  resetAgentKey,
  revokeCredential,
  rotateCredential,
  stopAgentPrincipal,
  storeFailureFields,
  upgradeSignedKey,
  V1SupersededError,
  type VerifyOptions,
  type VerifyResult,
  verifyBearer,
} from "./service";
export {
  type ActiveMintRefusal,
  type ActiveMintResult,
  type ConfirmResult,
  type CredentialCreatedFrom,
  type CredentialListResult,
  type CredentialLookup,
  type CredentialPolicy,
  type CredentialState,
  type CredentialStore,
  type CredentialSummary,
  DEFAULT_CREDENTIAL_POLICY,
  type HasRoles,
  type IssueRefusal,
  type IssueResult,
  type LiftStopResult,
  type PrincipalCheckRefusal,
  type StopPrincipalResult,
} from "./types";
