// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
import type { AgentGrantsStore } from "@cogni/agent-grants";

const unexpected = async (): Promise<never> => {
  throw new Error("unexpected grant-store IO");
};
/** Only explicitly configured role/account reads can succeed. All writes refuse. */
export const deniedStore: AgentGrantsStore = {
  hasLiveRole: async () => false,
  liveScopes: async () => [],
  hasLiveAccountGrant: async () => false,
  liveAccountScopes: async () => [],
  ownsAccount: async () => false,
  accountOf: async () => null,
  findInternalPrincipal: unexpected,
  listInternalPrincipals: unexpected,
  listLiveRoles: unexpected,
  listRoleRows: unexpected,
  listAccountRoleRows: unexpected,
  listOwnRoles: unexpected,
  requestRole: unexpected,
  approvePending: unexpected,
  denyPending: unexpected,
  insertRole: unexpected,
  revokeRole: unexpected,
  findPendingByLink: unexpected,
  approveAccountByLink: unexpected,
  denyAccountByLink: unexpected,
  insertAccountRole: unexpected,
  revokeAccountRole: unexpected,
};
