// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: org-funding-atomic.int.test
 * Purpose: An org history failure rolls back the credit and ledger; a retry credits once.
 * Scope: Real service-role Postgres and the account adapter.
 * Side-effects: Database writes in the isolated component database.
 */
import { randomUUID } from "node:crypto";
import { applyStatement, orgByOrigin } from "@cogni/agent-grants/org-accounts";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { describe, expect, it } from "vitest";
import { ServiceDrizzleAccountService } from "@/adapters/server/accounts/drizzle.adapter";

describe("org funding atomicity", () => {
  it("rolls back credit and ledger when the event fails, then credits once on retry", async () => {
    const db = getSeedDb();
    const sql = db.$client;
    const origin = `https://${randomUUID()}.example.com`;
    const actor = randomUUID();
    await applyStatement(sql, { origin, nodeId: randomUUID(), dao: null, admins: ["0x00000000000000000000000000000000000000a1"], services: [], version: 1800000000, commit: null, iat: 1800000000, exp: 1800000300 }, "connect");
    const org = await orgByOrigin(sql, origin);
    if (!org) throw new Error("org not created");
    await sql`INSERT INTO users (id, name) VALUES (${actor}, 'funding actor')`;
    const key = randomUUID();
    await sql`INSERT INTO virtual_keys (id, billing_account_id, label, is_default, active) VALUES (${key}, ${org.billingAccountId}, 'fund', true, true)`;
    const adapter = new ServiceDrizzleAccountService(db);
    const ref = `fund-${randomUUID()}`;
    const params = { billingAccountId: org.billingAccountId, actorUserId: randomUUID(), amount: 5000, reference: ref, virtualKeyId: key };
    await expect(adapter.creditOrgAccount(params)).rejects.toThrow();
    expect(Number((await sql`SELECT balance_credits FROM billing_accounts WHERE id = ${org.billingAccountId}`)[0]?.balance_credits)).toBe(0);
    expect(await sql`SELECT id FROM credit_ledger WHERE reference = ${ref}`).toHaveLength(0);
    expect(await sql`SELECT id FROM org_events WHERE detail->>'paymentRef' = ${ref}`).toHaveLength(0);
    await adapter.creditOrgAccount({ ...params, actorUserId: actor });
    await expect(adapter.creditOrgAccount({ ...params, actorUserId: actor })).rejects.toThrow();
    expect(Number((await sql`SELECT balance_credits FROM billing_accounts WHERE id = ${org.billingAccountId}`)[0]?.balance_credits)).toBe(5000);
    expect(await sql`SELECT id FROM credit_ledger WHERE reference = ${ref}`).toHaveLength(1);
    expect(await sql`SELECT id FROM org_events WHERE detail->>'paymentRef' = ${ref}`).toHaveLength(1);
  });
});
