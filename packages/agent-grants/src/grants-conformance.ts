// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/agent-grants/grants-conformance`
 * Purpose: The grant conformance suite (SUITE_GATES_RELEASE) for the one grant row, node and account alike. Every node that adopts
 *   `@cogni-dao/agent-grants` runs these rows over ITS store, so one definition of "a correct grant store" gates every adopter and the release.
 * Scope: Test rows only. The package imports no test runner: the caller passes `describe`, `it` and `expect` (vitest) and a harness that
 *   prepares users and accounts, moves the clock of a row, and breaks the store. The package runs the rows over a memory store; a node
 *   runs them over real SQL (`app/tests/component/db/agent-grants-conformance.int.test.ts`).
 * Invariants: Rows assert behavior through the package functions (`requestAccess`, `approveAccountAsk`, `authorizeAccount`, ...), never store internals.
 *   The "revoked key" row of the standard lives in the credential suite (`runCredentialConformance`): a revoked key never reaches a grant check.
 * Side-effects: whatever the harness does
 * @public
 */

import { APPROVAL_FRAGMENT_KEY, hashLinkToken } from "./approval";
import { listMine, turnMineOff, turnMineOn } from "./account-access";
import { authorizeAccount } from "./authorize";
import {
  approveAccountAsk,
  denyAccountAsk,
  denyRequest,
  grantInternalOnAccount,
  grantRole,
  listOwnAccess,
  previewAsk,
  requestAccess,
  revokeAccountRow,
  revokeRole,
} from "./roles";
import type { SqlTag } from "./postgres";
import type { ApprovalCaller } from "./approval";
import type { AgentGrantsStore } from "./types";

// biome-ignore lint/suspicious/noExplicitAny: structural match for vitest's `expect`
type Expect = (value: unknown) => any;

export interface GrantConformanceHarness {
  describe: (name: string, fn: () => void) => void;
  it: (name: string, fn: () => Promise<void>) => void;
  expect: Expect;
  /**
   * A fresh store. `owners` are people who each own one billing account, `agents` are outside agents, `internal` are this node's AI (their name is
   * the slug). `ids` maps every name to its user id; `accounts` maps each owner to the account they own.
   */
  setup(spec: { owners: string[]; agents: string[]; internal: string[] }): Promise<{
    store: AgentGrantsStore;
    ids: Record<string, string>;
    accounts: Record<string, string>;
  }>;
  /** End the live account row of (principal, scope) in the past, keeping every CHECK of the table true. */
  expireGrant(principalUserId: string, scope: string): Promise<void>;
  /** End the one-time link of the pending row of (principal, scope) in the past. */
  expireLink(principalUserId: string, scope: string): Promise<void>;
  /** A store whose every call throws, for the outage rows. */
  broken(): AgentGrantsStore;
}

const SCOPE = "account:read";
const NODE_SCOPE = "work_item:transition";
const declaredScopes = [SCOPE, NODE_SCOPE];
const scopeKinds = { [SCOPE]: "account", [NODE_SCOPE]: "node" } as const;
const ask = (store: AgentGrantsStore, principalUserId: string, scope = SCOPE) =>
  requestAccess(store, { principalUserId, scope, declaredScopes, askableScopes: declaredScopes, scopeKinds });
const tokenOf = (path: string | undefined): string => {
  const token = path?.split(`#${APPROVAL_FRAGMENT_KEY}=`)[1];
  if (!token) throw new Error(`no approval token in ${String(path)}`);
  return token;
};
const asker = async (store: AgentGrantsStore, id: string, scope = SCOPE) => tokenOf((await ask(store, id, scope)).approvalPath);
const person = (userId: string, admin: ApprovalCaller["admin"] = null): ApprovalCaller => ({ userId, admin });
const ROOT: ApprovalCaller["admin"] = { basis: "root" };

export function runGrantConformance(h: GrantConformanceHarness): void {
  const { describe, it, expect } = h;
  const spec = { owners: ["alice", "bob"], agents: ["agent", "other"], internal: ["node-ai"] };

  describe("grant conformance: account access (owner, live, expired, revoked, wrong scope, foreign, missing)", () => {
    it("the owner reads their own account; a stranger and a missing grant get null", async () => {
      const { store, ids, accounts } = await h.setup(spec);
      const read = (callerUserId: string, via: "bearer" | "session", accountId: string, scope = SCOPE) =>
        authorizeAccount(store, { callerUserId, via, scope, accountId });
      expect(await read(ids.alice as string, "session", accounts.alice as string)).toBe("owner");
      expect(await read(ids.bob as string, "session", accounts.alice as string)).toBeNull();
      expect(await read(ids.agent as string, "bearer", accounts.alice as string)).toBeNull(); // missing grant
      expect(await read(ids.agent as string, "bearer", "no-such-account")).toBeNull();
    });

    it("a live grant for this agent, this scope and this account is delegated; the same agent on another account is null", async () => {
      const { store, ids, accounts } = await h.setup(spec);
      const token = await asker(store, ids.agent as string);
      expect(await approveAccountAsk(store, { me: person(ids.alice as string), token })).toEqual({ approved: true });
      const read = (callerUserId: string, accountId: string, scope = SCOPE) =>
        authorizeAccount(store, { callerUserId, via: "bearer", scope, accountId });
      expect(await read(ids.agent as string, accounts.alice as string)).toBe("delegated");
      expect(await store.hasLiveAccountGrant(ids.agent as string, SCOPE, accounts.alice as string)).toBe(true);
      expect(await read(ids.agent as string, accounts.bob as string)).toBeNull(); // foreign account
      expect(await read(ids.other as string, accounts.alice as string)).toBeNull(); // another agent
      expect(await read(ids.agent as string, accounts.alice as string, "account:write")).toBeNull(); // wrong scope
      // A person's session never takes the delegated path.
      expect(await authorizeAccount(store, { callerUserId: ids.agent as string, via: "session", scope: SCOPE, accountId: accounts.alice as string })).toBeNull();
    });

    it("an expired grant is null and reads as expired; it is closed before the next ask so the AI can ask again", async () => {
      const { store, ids, accounts } = await h.setup(spec);
      await approveAccountAsk(store, { me: person(ids.alice as string), token: await asker(store, ids.agent as string) });
      await h.expireGrant(ids.agent as string, SCOPE);
      expect(await store.hasLiveAccountGrant(ids.agent as string, SCOPE, accounts.alice as string)).toBe(false);
      expect(await authorizeAccount(store, { callerUserId: ids.agent as string, via: "bearer", scope: SCOPE, accountId: accounts.alice as string })).toBeNull();
      expect((await listOwnAccess(store, ids.agent as string)).find((r) => r.scope === SCOPE)).toMatchObject({ state: "expired", accountId: accounts.alice });
      expect(await store.liveAccountScopes(ids.agent as string, [SCOPE], accounts.alice as string)).toEqual([]);
      // R14: expired is a state; the ask closes the old row, writes a new pending one, and still reads as pending for the new row.
      const again = await ask(store, ids.agent as string);
      expect(again).toMatchObject({ state: "pending", created: true });
      expect((await listOwnAccess(store, ids.agent as string)).map((r) => r.state).sort()).toEqual(["expired", "pending"]);
    });

    it("a revoked grant is null from the next call, and only the owner of the account can revoke it", async () => {
      const { store, ids, accounts } = await h.setup(spec);
      await approveAccountAsk(store, { me: person(ids.alice as string), token: await asker(store, ids.agent as string) });
      const rows = (await store.listAccountRoleRows(accounts.alice as string, 10)).rows;
      expect(rows).toHaveLength(1);
      const rowId = rows[0]?.rowId as string;
      // A foreign person, an admin who owns another account, and a node-admin session all see nothing to revoke.
      expect(await revokeAccountRow(store, { me: person(ids.bob as string), rowId })).toEqual({ revoked: false });
      expect(await revokeAccountRow(store, { me: person(ids.bob as string, ROOT), rowId })).toEqual({ revoked: false });
      expect(await store.hasLiveAccountGrant(ids.agent as string, SCOPE, accounts.alice as string)).toBe(true);
      expect(await revokeAccountRow(store, { me: person(ids.alice as string), rowId })).toEqual({ revoked: true });
      expect(await store.hasLiveAccountGrant(ids.agent as string, SCOPE, accounts.alice as string)).toBe(false);
      expect(await authorizeAccount(store, { callerUserId: ids.agent as string, via: "bearer", scope: SCOPE, accountId: accounts.alice as string })).toBeNull();
      expect((await listOwnAccess(store, ids.agent as string)).find((r) => r.scope === SCOPE)?.state).toBe("revoked");
    });

    it("a store outage throws; it never reads as access", async () => {
      await expect(authorizeAccount(h.broken(), { callerUserId: "a", via: "bearer", scope: SCOPE, accountId: "x" })).rejects.toBeInstanceOf(Error);
    });
  });

  describe("grant conformance: the one gate and the one link", () => {
    it("the account owner is the whole approval: an admin session with no account of its own cannot decide an account ask, and a node-admin has no veto", async () => {
      const { store, ids } = await h.setup({ ...spec, owners: ["alice"] });
      const token = await asker(store, ids.agent as string);
      // An admin who owns no account is refused. (Admin status is the presence of `admin`; it is no use for an account row.)
      await expect(approveAccountAsk(store, { me: person(ids.other as string, ROOT), token })).rejects.toMatchObject({ code: "not_allowed" });
      expect(await store.findPendingByLink({ linkHash: await hashLinkToken(token), resource: "account" })).not.toBeNull();
      // The owner decides alone, with no admin session.
      expect(await approveAccountAsk(store, { me: person(ids.alice as string), token })).toEqual({ approved: true });
    });

    it("a node row is decided only with an admin session; an account owner is not an admin", async () => {
      const { store, ids } = await h.setup(spec);
      await ask(store, ids.agent as string, NODE_SCOPE);
      await expect(grantRole(store, { principalUserId: ids.agent as string, scope: NODE_SCOPE, me: person(ids.alice as string), declaredScopes, scopeKinds })).rejects.toMatchObject({ code: "not_allowed" });
      expect(await store.hasLiveRole(ids.agent as string, NODE_SCOPE)).toBe(false);
      await grantRole(store, { principalUserId: ids.agent as string, scope: NODE_SCOPE, me: person(ids.bob as string, ROOT), declaredScopes, scopeKinds });
      expect(await store.hasLiveRole(ids.agent as string, NODE_SCOPE)).toBe(true);
    });

    it("the two kinds never cross: a node token on the account page, and an account token on the admin page, are one non-disclosing null; a decide by the wrong kind is refused", async () => {
      const { store, ids } = await h.setup(spec);
      const accountToken = await asker(store, ids.agent as string);
      const nodeToken = await asker(store, ids.other as string, NODE_SCOPE);
      expect(await previewAsk(store, { token: nodeToken, resource: "account" })).toBeNull();
      expect(await previewAsk(store, { token: accountToken, resource: "node" })).toBeNull();
      expect(await previewAsk(store, { token: accountToken, resource: "account" })).toMatchObject({ principalUserId: ids.agent, scope: SCOPE });
      expect(await approveAccountAsk(store, { me: person(ids.alice as string), token: nodeToken })).toEqual({ approved: false });
      expect(await store.hasLiveRole(ids.other as string, NODE_SCOPE)).toBe(false);
      expect(await previewAsk(store, { token: "not-a-token", resource: "account" })).toBeNull();
    });

    it("a link is one-time: used, expired and unknown tokens are the same null; a re-ask rotates it", async () => {
      const { store, ids } = await h.setup(spec);
      const first = await asker(store, ids.agent as string);
      const second = await asker(store, ids.agent as string); // a re-ask on the pending row rotates the token
      expect(second).not.toBe(first);
      expect(await previewAsk(store, { token: first, resource: "account" })).toBeNull();
      expect(await approveAccountAsk(store, { me: person(ids.alice as string), token: first })).toEqual({ approved: false });
      expect(await approveAccountAsk(store, { me: person(ids.alice as string), token: second })).toEqual({ approved: true });
      expect(await approveAccountAsk(store, { me: person(ids.bob as string), token: second })).toEqual({ approved: false }); // used up
      expect(await previewAsk(store, { token: second, resource: "account" })).toBeNull();
      // An ask whose link ended in the past is null until it is asked again.
      await ask(store, ids.other as string);
      await h.expireLink(ids.other as string, SCOPE);
      expect(await asker(store, ids.other as string)).toMatch(/^[\w-]{43}$/);
    });

    it("an ended link does not preview or decide", async () => {
      const { store, ids } = await h.setup(spec);
      const token = await asker(store, ids.agent as string);
      await h.expireLink(ids.agent as string, SCOPE);
      expect(await previewAsk(store, { token, resource: "account" })).toBeNull();
      expect(await approveAccountAsk(store, { me: person(ids.alice as string), token })).toEqual({ approved: false });
    });

    it("NO_SELF_APPROVAL: an agent that owns an account cannot decide its own ask", async () => {
      const { store, ids } = await h.setup({ owners: ["alice"], agents: [], internal: [] });
      const token = await asker(store, ids.alice as string); // alice asks as a principal, and owns an account
      await expect(approveAccountAsk(store, { me: person(ids.alice as string), token })).rejects.toMatchObject({ code: "not_allowed" });
      expect(await store.hasLiveAccountGrant(ids.alice as string, SCOPE, (await store.accountOf(ids.alice as string)) as string)).toBe(false);
    });

    it("the owner's no (the x) needs the token, closes the row, and the agent sees denied", async () => {
      const { store, ids } = await h.setup(spec);
      const token = await asker(store, ids.agent as string);
      expect(await denyAccountAsk(store, { me: person(ids.bob as string), token })).toEqual({ denied: true });
      expect(await approveAccountAsk(store, { me: person(ids.alice as string), token })).toEqual({ approved: false });
      expect((await listOwnAccess(store, ids.agent as string)).find((r) => r.scope === SCOPE)?.state).toBe("denied");
    });

    it("a grant lasts until Off: no end date, still live a year later, and the owner's Off ends it", async () => {
      const { store, ids } = await h.setup(spec);
      const token = await asker(store, ids.agent as string);
      expect(await approveAccountAsk(store, { me: person(ids.alice as string), token })).toEqual({ approved: true });
      const accountId = (await store.accountOf(ids.alice as string)) as string;
      const row = (await store.listAccountRoleRows(accountId, 5)).rows[0];
      expect(row?.expiresAt).toBeNull(); // no end date: like a node row, it lasts until Off
      expect(await store.hasLiveAccountGrant(ids.agent as string, SCOPE, accountId)).toBe(true);
      // The same for this node's AI turned On directly.
      await grantInternalOnAccount(store, { me: person(ids.bob as string), principalUserId: ids["node-ai"] as string, scope: SCOPE, declaredScopes, scopeKinds });
      const bobAccount = (await store.accountOf(ids.bob as string)) as string;
      expect((await store.listAccountRoleRows(bobAccount, 5)).rows[0]?.expiresAt).toBeNull();
      expect(await revokeAccountRow(store, { me: person(ids.alice as string), rowId: row?.rowId as string })).toEqual({ revoked: true });
      expect(await store.hasLiveAccountGrant(ids.agent as string, SCOPE, accountId)).toBe(false);
    });
  });

  describe("grant conformance: two starts, one row", () => {
    it("direct On works for this node's AI on the owner's own account, and is refused for an outside agent", async () => {
      const { store, ids, accounts } = await h.setup(spec);
      expect(await grantInternalOnAccount(store, { me: person(ids.alice as string), principalUserId: ids["node-ai"] as string, scope: SCOPE, declaredScopes, scopeKinds })).toEqual({
        principalUserId: ids["node-ai"],
        created: true,
      });
      expect(await store.hasLiveAccountGrant(ids["node-ai"] as string, SCOPE, accounts.alice as string)).toBe(true);
      // The node's AI holds only the account row: no node row exists or is needed (R12).
      expect(await store.hasLiveRole(ids["node-ai"] as string, SCOPE)).toBe(false);
      await expect(grantInternalOnAccount(store, { me: person(ids.alice as string), principalUserId: ids.agent as string, scope: SCOPE, declaredScopes, scopeKinds })).rejects.toMatchObject({ code: "not_pending" });
      // The SQL itself refuses an outside principal, whatever the caller does.
      expect(await store.insertAccountRole({ principalUserId: ids.agent as string, scope: SCOPE, approvedBy: ids.bob as string })).toBe(false);
      expect(await store.hasLiveAccountGrant(ids.agent as string, SCOPE, accounts.bob as string)).toBe(false);
    });

    it("an outside agent with no ask cannot be turned On; it has to ask", async () => {
      const { store, ids } = await h.setup(spec);
      await expect(grantRole(store, { principalUserId: ids.agent as string, scope: NODE_SCOPE, me: person(ids.alice as string, ROOT), declaredScopes, scopeKinds })).rejects.toMatchObject({ code: "not_pending" });
    });

    it("one open row per AI, scope and account: a second account is its own row, and a repeat on the same account is a no-op", async () => {
      const { store, ids, accounts } = await h.setup(spec);
      const grant = (who: string) => grantInternalOnAccount(store, { me: person(ids[who] as string), principalUserId: ids["node-ai"] as string, scope: SCOPE, declaredScopes, scopeKinds });
      expect((await grant("alice")).created).toBe(true);
      expect((await grant("alice")).created).toBe(false);
      expect((await grant("bob")).created).toBe(true);
      expect(await store.hasLiveAccountGrant(ids["node-ai"] as string, SCOPE, accounts.alice as string)).toBe(true);
      expect(await store.hasLiveAccountGrant(ids["node-ai"] as string, SCOPE, accounts.bob as string)).toBe(true);
    });

    it("an outside agent asks and receives approval across two accounts independently, and a duplicate ask on the same account returns approved: false", async () => {
      const { store, ids, accounts } = await h.setup(spec);
      const t1 = await asker(store, ids.agent as string);
      expect(await approveAccountAsk(store, { me: person(ids.alice as string), token: t1 })).toEqual({ approved: true });
      const t2 = await asker(store, ids.agent as string);
      expect(await approveAccountAsk(store, { me: person(ids.bob as string), token: t2 })).toEqual({ approved: true });
      const t3 = await asker(store, ids.agent as string);
      expect(await approveAccountAsk(store, { me: person(ids.alice as string), token: t3 })).toEqual({ approved: false });
      expect(await store.hasLiveAccountGrant(ids.agent as string, SCOPE, accounts.alice as string)).toBe(true);
      expect(await store.hasLiveAccountGrant(ids.agent as string, SCOPE, accounts.bob as string)).toBe(true);
    });

    it("an account row is invisible to the node plane, and a node row to the account plane", async () => {
      const { store, ids, accounts } = await h.setup(spec);
      await grantInternalOnAccount(store, { me: person(ids.alice as string), principalUserId: ids["node-ai"] as string, scope: SCOPE, declaredScopes, scopeKinds });
      await ask(store, ids.agent as string, NODE_SCOPE);
      await grantRole(store, { principalUserId: ids.agent as string, scope: NODE_SCOPE, me: person(ids.bob as string, ROOT), declaredScopes, scopeKinds });
      expect((await store.listRoleRows(50)).rows.every((r) => r.resource === "node")).toBe(true);
      expect((await store.listAccountRoleRows(accounts.alice as string, 50)).rows.every((r) => r.resource === "account")).toBe(true);
      expect(await store.liveScopes(ids["node-ai"] as string, [SCOPE])).toEqual([]);
      expect(await store.liveAccountScopes(ids.agent as string, [NODE_SCOPE], accounts.alice as string)).toEqual([]);
      expect(await store.listAccountRoleRows(accounts.bob as string, 50)).toEqual({ rows: [], more: 0 }); // another owner's account lists nothing of alice's
    });
  });
  describe("grant conformance: the declared scope kind picks the plane (no cross)", () => {
    it("a person cannot write an account row for a NODE scope, and the admin can still grant it afterwards (the open-row slot is not taken)", async () => {
      const { store, ids } = await h.setup(spec);
      await expect(
        grantInternalOnAccount(store, { me: person(ids.alice as string), principalUserId: ids["node-ai"] as string, scope: NODE_SCOPE, declaredScopes, scopeKinds })
      ).rejects.toMatchObject({ code: "wrong_kind" });
      // The same refusal through the person's own entry point.
      await expect(
        turnMineOn(store, { me: person(ids.alice as string), on: { principalUserId: ids["node-ai"] as string, scope: NODE_SCOPE }, declaredScopes, scopeKinds })
      ).rejects.toMatchObject({ code: "wrong_kind" });
      expect(await store.listAccountRoleRows((await store.accountOf(ids.alice as string)) as string, 10)).toEqual({ rows: [], more: 0 });
      expect(
        await grantRole(store, { principalSlug: "node-ai", scope: NODE_SCOPE, me: person(ids.bob as string, ROOT), declaredScopes, scopeKinds })
      ).toEqual({ principalUserId: ids["node-ai"], created: true });
      expect(await store.hasLiveRole(ids["node-ai"] as string, NODE_SCOPE)).toBe(true);
      expect(await revokeRole(store, { principalSlug: "node-ai", scope: NODE_SCOPE, me: person(ids.bob as string, ROOT), scopeKinds })).toMatchObject({ revoked: true });
    });

    it("an admin cannot grant, revoke or dismiss an ACCOUNT scope as a node row, and the owner can still turn it On afterwards", async () => {
      const { store, ids, accounts } = await h.setup(spec);
      const admin = person(ids.bob as string, ROOT);
      await expect(grantRole(store, { principalSlug: "node-ai", scope: SCOPE, me: admin, declaredScopes, scopeKinds })).rejects.toMatchObject({ code: "wrong_kind" });
      await expect(revokeRole(store, { principalSlug: "node-ai", scope: SCOPE, me: admin, scopeKinds })).rejects.toMatchObject({ code: "wrong_kind" });
      await expect(denyRequest(store, { principalSlug: "node-ai", scope: SCOPE, me: admin, scopeKinds })).rejects.toMatchObject({ code: "wrong_kind" });
      expect(await store.hasLiveRole(ids["node-ai"] as string, SCOPE)).toBe(false);
      expect((await grantInternalOnAccount(store, { me: person(ids.alice as string), principalUserId: ids["node-ai"] as string, scope: SCOPE, declaredScopes, scopeKinds })).created).toBe(true);
      expect(await store.hasLiveAccountGrant(ids["node-ai"] as string, SCOPE, accounts.alice as string)).toBe(true);
    });

    it("an undeclared kind is a node scope: it is refused for an account decision", async () => {
      const { store, ids } = await h.setup(spec);
      await expect(
        grantInternalOnAccount(store, { me: person(ids.alice as string), principalUserId: ids["node-ai"] as string, scope: SCOPE, declaredScopes, scopeKinds: {} })
      ).rejects.toMatchObject({ code: "wrong_kind" });
    });
  });

  describe("grant conformance: the person's own table (listMine, turnMineOn, turnMineOff)", () => {
    const declarations = { [SCOPE]: { label: "Read your account data", description: "See everything this account owns: credits, usage and history." } };
    const scopesByPrincipal = { "node-ai": [SCOPE] };

    it("the person's account is ensured only after the request validated: a bogus token, a node scope, and an own ask create nothing", async () => {
      const { store, ids } = await h.setup({ ...spec, owners: ["alice"] });
      let ensured = 0;
      const ensureAccount = async (u: string) => {
        ensured += 1;
        return `acct-${u}`;
      };
      const me = person(ids.alice as string);
      const base = { me, declaredScopes, scopeKinds, ensureAccount };
      expect(await turnMineOn(store, { ...base, on: { token: "z".repeat(43) } })).toMatchObject({ changed: false });
      expect(await turnMineOn(store, { ...base, on: { token: "bad" } })).toMatchObject({ changed: false });
      await expect(turnMineOn(store, { ...base, on: { principalUserId: ids["node-ai"] as string, scope: NODE_SCOPE } })).rejects.toMatchObject({ code: "wrong_kind" });
      await expect(turnMineOn(store, { ...base, on: { principalUserId: ids["node-ai"] as string, scope: "made:up" } })).rejects.toMatchObject({ code: "invalid_scope" });
      await expect(turnMineOn(store, { ...base, on: { principalUserId: ids.agent as string, scope: SCOPE } })).rejects.toMatchObject({ code: "not_pending" });
      const own = await asker(store, ids.alice as string); // alice's own ask is never hers to decide
      expect(await turnMineOn(store, { ...base, on: { token: own } })).toMatchObject({ changed: false });
      expect(ensured).toBe(0);
      const agentToken = await asker(store, ids.agent as string);
      expect(await turnMineOn(store, { ...base, on: { token: agentToken } })).toEqual({ changed: true, via: "link" });
      expect(ensured).toBe(1);
      expect(await turnMineOn(store, { ...base, on: { principalUserId: ids["node-ai"] as string, scope: SCOPE } })).toMatchObject({ changed: true, via: "direct", scope: SCOPE });
      expect(ensured).toBe(2);
    });

    it("lists this node's AI Off, then On, bounded with the overflow counted; never a node row", async () => {
      const { store, ids } = await h.setup({ owners: ["alice"], agents: ["agent", "other", "third"], internal: ["node-ai"] });
      const me = person(ids.alice as string);
      const list = (limit?: number) => listMine(store, { userId: ids.alice as string, declarations, scopesByPrincipal, limit });
      expect((await list()).permissions.map((p) => [p.who === "node-ai" ? "node-ai" : "outside", p.on])).toEqual([["node-ai", false]]);
      for (const name of ["agent", "other", "third"]) await turnMineOn(store, { me, on: { token: await asker(store, ids[name] as string) }, declaredScopes, scopeKinds });
      await ask(store, ids.agent as string, NODE_SCOPE); // a node ask exists on the node; the profile never lists it
      const all = await list();
      expect(all.more).toBe(0);
      expect(all.permissions.filter((p) => p.section === "outside")).toHaveLength(3);
      expect(all.permissions.every((p) => p.resource === "account")).toBe(true);
      const cut = await list(2);
      expect(cut.permissions.filter((p) => p.section === "outside")).toHaveLength(2);
      expect(cut.more).toBe(1);
    });

    it("turnMineOff: by row id for the owner only, by token for an ask; a person who owns no account is refused", async () => {
      const { store, ids } = await h.setup({ owners: ["alice"], agents: ["agent", "other"], internal: [] });
      const me = person(ids.alice as string);
      await turnMineOn(store, { me, on: { token: await asker(store, ids.agent as string) }, declaredScopes, scopeKinds });
      const rowId = (await store.listAccountRoleRows((await store.accountOf(ids.alice as string)) as string, 5)).rows[0]?.rowId as string;
      await expect(turnMineOff(store, { me: person(ids.other as string), off: { rowId } })).resolves.toEqual({ changed: false, via: "row" });
      expect(await turnMineOff(store, { me, off: { rowId } })).toEqual({ changed: true, via: "row" });
      const token = await asker(store, ids.other as string);
      await expect(turnMineOff(store, { me: person(ids.agent as string), off: { token } })).rejects.toMatchObject({ code: "not_allowed" });
      expect(await turnMineOff(store, { me, off: { token } })).toEqual({ changed: true, via: "link" });
    });
  });
}

/** The trigger function a node's payout guard (node-template 0043) installs on each payout leaf table. */
export const AGENT_WALLET_GUARD_FUNCTION = "agent_wallet_is_not_a_payee" as const;

export interface AgentWalletGuardHarness {
  describe: (name: string, fn: () => void) => void;
  it: (name: string, fn: () => Promise<void>) => void;
  expect: Expect;
  /** A connection to the node's real database (any role that can read the catalog). */
  sql: SqlTag;
  /** The node's payout leaf tables, by name (node-template: `epoch_distribution_leaves`, `distribution_settlement_leaves`). */
  leafTables: readonly string[];
}

/**
 * AGENT_WALLET_IS_NOT_A_PAYEE exists (SUITE_GATES_RELEASE): the node wrote its own reviewed migration for the guard (the package cannot,
 * because the leaf tables are the node's), and this row fails when the trigger function is missing or a leaf table lacks its trigger.
 * Run it inside the node's real-SQL conformance run.
 */
export function runAgentWalletGuardConformance(h: AgentWalletGuardHarness): void {
  h.describe("payout guard: an agent's wallet is never a payee (the node's own migration)", () => {
    h.it("the guard function exists and every payout leaf table has a trigger that calls it", async () => {
      const fn = await h.sql`SELECT 1 AS found FROM pg_proc WHERE proname = ${AGENT_WALLET_GUARD_FUNCTION} LIMIT 1`;
      h.expect(fn.length).toBe(1);
      const rows = (await h.sql`
        SELECT c.relname AS table_name
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE p.proname = ${AGENT_WALLET_GUARD_FUNCTION} AND NOT t.tgisinternal`) as ReadonlyArray<{ table_name: string }>;
      const guarded = rows.map((r) => r.table_name).sort();
      h.expect(guarded).toEqual([...h.leafTables].sort());
    });
  });
}
