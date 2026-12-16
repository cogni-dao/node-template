// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * NO_DATE_PARAMETERS: the node hands the Postgres store drizzle's postgres.js client, which replaces the timestamp serializers, so a JS Date parameter fails there
 * (ERR_INVALID_ARG_TYPE) although a bare postgres.js client takes it (candidate-a 11-13: every ask was a 503). This test drives every store method with a tag that
 * refuses a Date parameter, so the class cannot return through any method.
 */

import { describe, expect, it } from "vitest";
import { createPostgresAgentGrantsStore, createPostgresPayerBindingStore, type SqlTag } from "../src";

const refusesDates = (seen: unknown[][]): SqlTag =>
  ((strings: TemplateStringsArray, ...values: unknown[]) => {
    seen.push(values);
    for (const v of values) if (v instanceof Date) return Promise.reject(Object.assign(new TypeError("Date parameter"), { code: "ERR_INVALID_ARG_TYPE" }));
    const text = strings.join("?");
    // An insert lands; every read finds nothing; a count is zero.
    if (text.includes("INSERT")) return Promise.resolve([{ id: "r1" }]);
    if (text.includes("count(*)")) return Promise.resolve([{ n: 0 }]);
    return Promise.resolve([]);
  }) as unknown as SqlTag;

describe("approving an ask onto an account where the AI already holds the scope", () => {
  const failing = (error: unknown): SqlTag => (() => Promise.reject(error)) as unknown as SqlTag;
  const duplicate = Object.assign(new Error("duplicate key"), { code: "23505", constraint_name: "agent_roles_live_account_unique" });

  it("answers false (nothing to approve), never a 503, for the live-row unique violation, on the person's own account and an org's", async () => {
    const store = createPostgresAgentGrantsStore(failing(duplicate));
    await expect(store.approveAccountByLink({ linkHash: "h", approvedBy: "u" })).resolves.toBe(false);
    await expect(store.approveAccountByLinkOnOrg?.({ linkHash: "h", approvedBy: "u", accountId: "a" })).resolves.toBe(false);
  });

  it("still throws every other error, so an outage stays a 503", async () => {
    const store = createPostgresAgentGrantsStore(failing(Object.assign(new Error("down"), { code: "CONNECTION_CLOSED" })));
    await expect(store.approveAccountByLink({ linkHash: "h", approvedBy: "u" })).rejects.toThrow("down");
    const other = createPostgresAgentGrantsStore(failing(Object.assign(new Error("dup"), { code: "23505", constraint_name: "some_other_unique" })));
    await expect(other.approveAccountByLink({ linkHash: "h", approvedBy: "u" })).rejects.toThrow("dup");
  });

  it("guards sequential duplicates with NOT EXISTS in SQL and isolates races via savepoint when available", async () => {
    const queries: string[] = [];
    const base = ((strings: TemplateStringsArray) => {
      queries.push(strings.join("?"));
      return Promise.resolve([]);
    }) as unknown as SqlTag & { savepoint: <T>(fn: (tx: SqlTag) => Promise<T>) => Promise<T> };
    let usedSavepoint = 0;
    base.savepoint = async (fn) => {
      usedSavepoint += 1;
      return fn((() => Promise.reject(duplicate)) as unknown as SqlTag);
    };
    const store = createPostgresAgentGrantsStore(base);
    await expect(store.approveAccountByLink({ linkHash: "h", approvedBy: "u" })).resolves.toBe(false);
    await expect(store.approveAccountByLinkOnOrg?.({ linkHash: "h", approvedBy: "u", accountId: "a" })).resolves.toBe(false);
    expect(usedSavepoint).toBe(2);

    const recorder = ((strings: TemplateStringsArray) => {
      queries.push(strings.join("?"));
      return Promise.resolve([]);
    }) as unknown as SqlTag;
    const recStore = createPostgresAgentGrantsStore(recorder);
    await recStore.approveAccountByLink({ linkHash: "h", approvedBy: "u" });
    await recStore.approveAccountByLinkOnOrg?.({ linkHash: "h", approvedBy: "u", accountId: "a" });
    expect(queries).toHaveLength(2);
    for (const q of queries) expect(q).toContain("NOT EXISTS");
  });
});

describe("the Postgres store passes no JS Date as a parameter", () => {
  it("an ask (new row, and a re-ask) sends the link end as an ISO string", async () => {
    const seen: unknown[][] = [];
    const store = createPostgresAgentGrantsStore(refusesDates(seen));
    const link = { hash: "h".repeat(64), expiresAt: new Date("2026-11-14T00:00:00.000Z") };
    for (const resource of ["node", "account"] as const)
      await expect(store.requestRole({ principalUserId: "u", scope: "s", resource, link, maxPending: 3, maxPendingTotal: 50 })).resolves.toBe("created");
    expect(seen.flat()).toContain("2026-11-14T00:00:00.000Z");
    expect(seen.flat().some((v) => v instanceof Date)).toBe(false);
  });

  it("the other methods take no Date either", async () => {
    const seen: unknown[][] = [];
    const store = createPostgresAgentGrantsStore(refusesDates(seen));
    await store.hasLiveRole("u", "s");
    await store.liveScopes("u", ["s"]);
    await store.hasLiveAccountGrant("u", "s", "a");
    await store.liveAccountScopes("u", ["s"], "a");
    await store.listRoleRows(5);
    await store.listExternalPrincipals?.(5);
    await store.listAccountRoleRows("a", 5);
    await store.listOwnRoles("u");
    await store.approvePending({ principalUserId: "p", scope: "s", approvedBy: "a" });
    await store.denyPending({ principalUserId: "p", scope: "s" });
    await store.insertRole({ principalUserId: "p", scope: "s", approvedBy: "a" });
    await store.revokeRole({ principalUserId: "p", scope: "s" });
    await store.findPendingByLink({ linkHash: "h", resource: "account" });
    await store.approveAccountByLink({ linkHash: "h", approvedBy: "a" });
    await store.denyAccountByLink({ linkHash: "h", deniedBy: "a" });
    await store.insertAccountRole({ principalUserId: "p", scope: "s", approvedBy: "a" });
    await store.revokeAccountRole({ rowId: "r", ownerUserId: "o" });
    await store.accountRoleOf?.("r");
    await store.approveAccountByLinkOnOrg?.({ linkHash: "h", approvedBy: "a", accountId: "acct" });
    await store.denyAccountByLinkOnOrg?.({ linkHash: "h", deniedBy: "a", accountId: "acct" });
    await store.revokeAccountRoleOnOrg?.({ rowId: "r", accountId: "acct" });
    expect(seen.flat().some((v) => v instanceof Date)).toBe(false);
  });

  it("the payer binding store takes no Date either", async () => {
    const seen: unknown[][] = [];
    const store = createPostgresPayerBindingStore(refusesDates(seen));
    await store.openFor("s");
    await store.get("b");
    await store.payerFor("s");
    await store.request({ subjectUserId: "s", billingAccountId: "a", maxPendingPerAccount: 20 });
    await store.approve({ id: "b", approvedBy: "o" });
    await store.close({ id: "b", closedBy: "o" });
    expect(seen.flat().some((v) => v instanceof Date)).toBe(false);
  });
});
