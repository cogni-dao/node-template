// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/agent-grants`
 * Purpose: Public surface of runtime agent tool authority.
 * Scope: Re-exports only.
 * Side-effects: none
 * @public
 */

export {
  type CatalogEntryLike,
  listMine,
  MAX_ACCOUNT_ROWS,
  type MineListInput,
  type MineOffInput,
  type MineOnInput,
  type MineOnResult,
  scopesByPrincipalOf,
  turnMineOff,
  turnMineOn,
} from "./account-access";
export {
  APPROVAL_FRAGMENT_KEY,
  APPROVAL_PAGE,
  type ApprovalCaller,
  type ApprovalRow,
  approvalPath,
  canApprove,
  hashLinkToken,
  isLinkTokenShape,
  LINK_TTL_MS,
  newLinkToken,
  ownsAccountOrOrg,
  resourceOfKind,
} from "./approval";
export {
  type AuthorizeAccountInput,
  type AuthorizeInput,
  authorize,
  authorizeAccount,
  authorizePrincipalLock,
  principalLockPrecheck,
} from "./authorize";
export {
  type GuardableRuntime,
  type GuardDeps,
  type GuardScope,
  guardTools,
  offeredToolIds,
  type TerminalDenial,
  ToolAuthorityError,
} from "./guard";
export { addOnly, type Contribution } from "./add-only";
export {
  type AgentRoutes,
  authorizeCaller,
  type BearerWriteInput,
  bearerWriteRefusal,
  type CallerInput,
  type ComposedRoutes,
  composeAgentRoutes,
  DEFERRED_WRITE_ROUTES,
  OPEN_BY_DESIGN_ROUTES,
  type RouteOnlyCapability,
  SAFE_METHODS,
  type SameDoorRoute,
} from "./same-door";
export {
  AGENT_NAME_MAX_LENGTH,
  AGENT_NAME_MIN_LENGTH,
  AGENT_NAME_PATTERN,
  agentNameKey,
  hasHiddenCharacters,
  isValidAgentName,
  isValidRequesterIdentity,
  isValidServicePrincipalName,
  type RequesterIdentity,
  SERVICE_PRINCIPAL_NAME_MAX_LENGTH,
  SERVICE_PRINCIPAL_NAME_PATTERN,
} from "./names";
export { buildAccountAiView, buildAskView, buildNodeAiView } from "./node-ai";
export { createPostgresAgentGrantsStore, type SqlTag } from "./postgres";
export {
  createPostgresPayerBindingStore,
  decidePayerBinding,
  MAX_PENDING_PER_ACCOUNT,
  type PayerAskOutcome,
  type PayerAskResult,
  type PayerBindingRow,
  type PayerBindingState,
  type PayerBindingStore,
  ownersForBinding,
  PENDING_BINDING_TTL_DAYS,
  payerFor,
  payerScopeUserFor,
  requestPayerBinding,
  revokePayerBinding,
  type RunPayerDeps,
  selectRunPayer,
} from "./payer";
export {
  AGENT_PERMISSION_GUIDE_URL,
  AGENT_PERMISSIONS_HOW,
  AGENT_REGISTER_DESCRIPTION,
} from "./http-contracts";
export {
  classifyPrincipal,
  type PrincipalClass,
  type PrincipalKind,
  principalKindOf,
  principalNameOf,
  writeExternalPrincipal,
} from "./principals";
export {
  checkSchedulePrincipalLiveness,
  type ScheduleLivenessDenialCode,
  type ScheduleLivenessDenialReason,
  type SchedulePrincipalLivenessResult,
} from "./schedule-liveness";
export {
  AgentRolesError,
  type AskOutcome,
  approveAccountAsk,
  denyAccountAsk,
  denyRequest,
  grantInternalOnAccount,
  grantRole,
  listOwnAccess,
  MAX_PENDING_PER_AGENT,
  MAX_PENDING_TOTAL,
  type PrincipalRef,
  previewAsk,
  requestAccess,
  type RolesErrorCode,
  resolveInternalPrincipal,
  revokeAccountRow,
  revokeRole,
  type ScopeKinds,
} from "./roles";
export type {
  AccountAccess,
  AdminCheck,
  AdminDecision,
  AgentGrantsStore,
  AskLink,
  AskResult,
  AuthzDecision,
  AuthzEvent,
  DenialCode,
  GrantResource,
  NodeAiAccessView,
  AccessSection,
  NodeAiPermissionView,
  PendingAskView,
  RolePrincipalKind,
  RoleRow,
  RoleState,
  RunIdentity,
  ScopeKind,
  SubjectRequirement,
  ToolRequires,
  WithStore,
} from "./types";
export {
  ensureInternalPrincipal,
  INTERNAL_AGENT_PRINCIPALS,
  INTERNAL_PRINCIPAL_SLUG_RE,
  internalPrincipalId,
  NODE_AI_PRINCIPAL_SLUG,
  NODE_AI_PRINCIPAL_USER_ID,
  PRIORITIZER_PRINCIPAL_SLUG,
  PRIORITIZER_PRINCIPAL_USER_ID,
  syncInternalPrincipals,
} from "./internal-principals";
