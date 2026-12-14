// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/component/db/wallet-bind-owner.int.test`
 * Purpose: ONE_WALLET_ONE_KEY on a real database: an agent binds W, then a SIWE login with W in checksummed form cannot create a second owner,
 *   and claimant resolution never pays the wallet to either of them.
 * Scope: `createBinding` (the login write), the unique index, and DrizzleClaimantWalletResolver, as the real service role.
 * Invariants: ONE_WALLET_ONE_KEY; NO_AUTO_MERGE; AGENT_WALLET_IS_NOT_A_PAYEE.
 * Side-effects: IO (testcontainers Postgres)
 * @internal
 */

import { randomUUID } from "node:crypto";
import { DrizzleClaimantWalletResolver } from "@cogni/db-client";
import { normalizeWalletAddress } from "@cogni/node-shared";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import postgres, { type Sql } from "postgres";
import { getAddress } from "viem";
import { generateTestWallet } from "@tests/_fixtures/auth/siwe-helpers";
import { SiweMessage } from "siwe";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// NextAuth hands authorize() a CSRF token as the SIWE nonce; fix it so the test can sign for it.
vi.mock("next-auth/react", () => ({ getCsrfToken: async () => "csrfnonce12345" }));

import { createBinding } from "@/adapters/server/identity/create-binding";
import { DrizzleIdentityBindingRepository } from "@/adapters/server/identity/identity-binding.adapter";
import { createWalletBindingService } from "@cogni/agent-grants/wallet";

describe("an agent-bound wallet has one owner and is never paid (real Postgres)", () => {
  let service: Sql;
  const users: string[] = [];
  const hex = () => `0x${randomUUID().replaceAll("-", "").padEnd(40, "a").slice(0, 40)}`;

  const makeUser = async (walletAddress?: string) => {
    const id = randomUUID();
    await service`INSERT INTO users (id, name, wallet_address) VALUES (${id}, ${`t-${id.slice(0, 6)}`}, ${walletAddress ?? null})`;
    users.push(id);
    return id;
  };

  beforeAll(() => {
    if (!process.env.DATABASE_SERVICE_URL) throw new Error("component PostgreSQL required");
    service = postgres(process.env.DATABASE_SERVICE_URL, { max: 2 });
  });

  afterAll(async () => {
    await service?.unsafe("DELETE FROM link_transactions WHERE user_id = ANY($1)", [users]);
    await service?.unsafe("DELETE FROM identity_events WHERE user_id = ANY($1)", [users]).catch(() => undefined);
    await service?.unsafe("DELETE FROM agent_principals WHERE user_id = ANY($1)", [users]);
    await service?.unsafe("DELETE FROM user_bindings WHERE user_id = ANY($1)", [users]);
    await service?.unsafe("DELETE FROM users WHERE id = ANY($1)", [users]).catch(() => undefined);
    await service?.end({ timeout: 1 });
  });

  it("a SIWE login with the checksummed wallet creates no second owner and is not paid", async () => {
    const wallet = normalizeWalletAddress(hex());
    const checksummed = getAddress(wallet);
    const agent = await makeUser();
    await service`INSERT INTO agent_principals (kind, slug, user_id) VALUES ('external', NULL, ${agent})`;
    const db = getSeedDb();

    // The agent binds W through the bind route's write.
    expect((await createBinding(db, agent, "wallet", wallet, { method: "siwe_bind" })).created).toBe(true);

    // A human then signs in with W in checksummed form: login writes the same lowercase key and the binding is NOT created.
    const human = await makeUser(checksummed);
    expect((await createBinding(db, human, "wallet", normalizeWalletAddress(checksummed), { method: "siwe" })).created).toBe(false);
    // A writer that forgot to normalize is stopped by the database, not by convention.
    await expect(
      service`INSERT INTO user_bindings (id, user_id, provider, external_id) VALUES (${randomUUID()}, ${human}, 'wallet', ${checksummed})`
    ).rejects.toThrow(/user_bindings_wallet_lower_unique/);

    const owners = await service`SELECT user_id FROM user_bindings WHERE provider = 'wallet' AND lower(external_id) = ${wallet}`;
    expect(owners.map((r) => r.user_id)).toEqual([agent]);

    // The human's login row carries W (display casing), but W belongs to an agent: nobody is paid.
    const resolved = await new DrizzleClaimantWalletResolver(db).resolveWallets([`user:${human}`, `user:${agent}`]);
    expect(resolved.map((r) => r.wallet)).toEqual([null, null]);
  });

  it("a SIWE login with a wallet an agent already bound signs in as that same user and creates no new user (defect: login minted a second, powerless user for the wallet)", async () => {
    const signer = generateTestWallet(`login-owner-${randomUUID()}`);
    const agent = await makeUser();
    await service`INSERT INTO agent_principals (kind, slug, user_id) VALUES ('external', NULL, ${agent})`;
    await createBinding(getSeedDb(), agent, "wallet", normalizeWalletAddress(signer.account.address), { method: "siwe_bind" });

    const { authOptions } = await import("@/auth");
    const provider = authOptions.providers.find((p) => p.id === "credentials") as unknown as {
      options: { authorize: (c: Record<string, string>, req: { headers: Record<string, string> }) => Promise<{ id: string } | null> };
    };
    const origin = process.env.NEXTAUTH_URL ?? "http://localhost:3000";
    const message = new SiweMessage({
      domain: new URL(origin).host,
      address: signer.account.address,
      statement: "Sign in",
      uri: origin,
      version: "1",
      chainId: 1,
      nonce: "csrfnonce12345",
    }).prepareMessage();
    const signature = await signer.account.signMessage({ message });

    const loggedIn = await provider.options.authorize({ message, signature }, { headers: {} });

    expect(loggedIn?.id).toBe(agent);
    // Scoped to this wallet: other component files create users concurrently, so a table-wide count would race.
    const minted = await service`SELECT id FROM users WHERE lower(wallet_address) = ${normalizeWalletAddress(signer.account.address)}`;
    expect(minted).toEqual([]);
  }, 60_000);
	it("serializes challenge replacement and prevents concurrent foreign owners", async () => {
		const user = await makeUser();
		const other = await makeUser();
		const signer = generateTestWallet(`wallet-race-${randomUUID()}`);
		const core = createWalletBindingService({
			repository: new DrizzleIdentityBindingRepository(getSeedDb()),
			clock: { now: () => new Date() },
			createNonceId: randomUUID,
			issued: {
				domain: "localhost:3000",
				uri: "http://localhost:3000",
				chainId: 1,
			},
		});
		const signed = async (
			challenge: Awaited<ReturnType<typeof core.challenge>>,
		) => {
			const message = new SiweMessage({
				...challenge.message,
				address: signer.account.address,
			}).prepareMessage();
			return {
				message,
				signature: await signer.account.signMessage({ message }),
			};
		};
		const [first, second] = await Promise.all([
			core.challenge(user),
			core.challenge(user),
		]);
		const open =
			await service`SELECT id FROM link_transactions WHERE user_id = ${user} AND provider = 'wallet' AND consumed_at IS NULL`;
		expect(open).toHaveLength(1);
		const winner = open[0]?.id === first.nonce ? first : second;
		const loser = winner === first ? second : first;
		expect(
			(
				await core.bind({
					userId: user,
					...(await signed(loser)),
					evidence: {},
				})
			).status,
		).toBe("invalid_nonce");
		const otherChallenge = await core.challenge(other);
		const [a, b] = await Promise.all([
			core.bind({ userId: user, ...(await signed(winner)), evidence: {} }),
			core.bind({
				userId: other,
				...(await signed(otherChallenge)),
				evidence: {},
			}),
		]);
		expect([a.status, b.status].sort()).toEqual(["already_linked", "created"]);
		const rows =
			await service`SELECT user_id FROM user_bindings WHERE provider = 'wallet' AND lower(external_id) = ${signer.account.address.toLowerCase()}`;
		expect(rows).toHaveLength(1);
        const events = await service`SELECT user_id FROM identity_events WHERE event_type = 'bind' AND user_id IN (${user}, ${other}) AND payload->>'external_id' = ${signer.account.address.toLowerCase()}`;
        expect(events).toHaveLength(1);
        const rollback = await core.challenge(user);
        const repository = new DrizzleIdentityBindingRepository(getSeedDb());
        await expect(repository.transaction(async (tx) => {
          expect(await tx.consumeNonce({ nonce: rollback.nonce, userId: user, now: new Date(), provider: "wallet" })).toBe(true);
          throw new Error("force rollback");
        })).rejects.toThrow("force rollback");
        const stillOpen = await service`SELECT id FROM link_transactions WHERE id = ${rollback.nonce} AND consumed_at IS NULL`;
        expect(stillOpen).toHaveLength(1);
	});

  it("serializes challenge replacement behind an in-flight nonce consume", async () => {
    const user = await makeUser();
    const repository = new DrizzleIdentityBindingRepository(getSeedDb());
    const nonce = randomUUID().replaceAll("-", "");
    await repository.insertNonce({ nonce, userId: user, provider: "wallet", expiresAt: new Date(Date.now() + 600_000) });
    let release!: () => void;
    let consumed!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { consumed = resolve; });
    const bind = repository.transaction(async (tx) => {
      expect(await tx.consumeNonce({ nonce, userId: user, provider: "wallet", now: new Date() })).toBe(true);
      consumed();
      await held;
    });
    await ready;
    const replacement = randomUUID().replaceAll("-", "");
    const replacing = repository.insertNonce({ nonce: replacement, userId: user, provider: "wallet", expiresAt: new Date(Date.now() + 600_000) });
    try {
      // Observe a waiter for this exact advisory key before letting the consuming transaction commit.
      let waiting = false;
      for (let i = 0; i < 100 && !waiting; i++) {
        const [row] = await service`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND classid = ((hashtextextended(${'wallet:' + user}, 0) >> 32) & 4294967295)::oid AND objid = (hashtextextended(${'wallet:' + user}, 0) & 4294967295)::oid) AS waiting`;
        waiting = row?.waiting === true;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(waiting).toBe(true);
    } finally {
      release();
      await Promise.all([bind, replacing]);
    }
    const rows = await service`SELECT id, consumed_at FROM link_transactions WHERE user_id = ${user} AND provider = 'wallet'`;
    expect(rows.find((r) => r.id === nonce)?.consumed_at).not.toBeNull();
    expect(rows.find((r) => r.id === replacement)?.consumed_at).toBeNull();
  });

  it("resolves an actual same-owner insertion conflict without duplicate evidence", async () => {
    const user = await makeUser();
    const signer = generateTestWallet(`same-owner-${randomUUID()}`);
    const address = signer.account.address.toLowerCase();
    const repository = new DrizzleIdentityBindingRepository(getSeedDb());
    const core = createWalletBindingService({
      repository: {
        insertNonce: repository.insertNonce.bind(repository),
        transaction: (run) => repository.transaction((tx) => run(new Proxy(tx, {
          get(target, property) {
            if (property === "findWalletBinding") return async (wallet: string) => {
              const found = await target.findWalletBinding(wallet);
              if (!found) expect((await createBinding(getSeedDb(), user, "wallet", wallet, { method: "siwe" })).created).toBe(true);
              return found;
            };
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }))),
      },
      clock: { now: () => new Date() }, createNonceId: randomUUID,
      issued: { domain: "localhost:3000", uri: "http://localhost:3000", chainId: 1 },
    });
    const challenge = await core.challenge(user);
    const message = new SiweMessage({ ...challenge.message, address: signer.account.address }).prepareMessage();
    const result = await core.bind({ userId: user, message, signature: await signer.account.signMessage({ message }), evidence: {} });
    expect(result.status).toBe("already_bound");
    const bindings = await service`SELECT user_id FROM user_bindings WHERE provider = 'wallet' AND external_id = ${address}`;
    const events = await service`SELECT user_id FROM identity_events WHERE event_type = 'bind' AND user_id = ${user} AND payload->>'external_id' = ${address}`;
    expect(bindings.map((row) => row.user_id)).toEqual([user]);
    expect(events).toHaveLength(1);
    const nonces = await service`SELECT consumed_at FROM link_transactions WHERE id = ${challenge.nonce}`;
    expect(nonces[0]?.consumed_at).not.toBeNull();
  });

  it("rolls back nonce, binding and evidence after the real adapter writes them", async () => {
    const user = await makeUser();
    const address = hex();
    const nonce = randomUUID().replaceAll("-", "");
    const repository = new DrizzleIdentityBindingRepository(getSeedDb());
    await repository.insertNonce({ nonce, userId: user, provider: "wallet", expiresAt: new Date(Date.now() + 600_000) });
    await expect(repository.transaction(async (tx) => {
      expect(await tx.consumeNonce({ nonce, userId: user, provider: "wallet", now: new Date() })).toBe(true);
      expect(await tx.createWalletBinding({ userId: user, address, evidence: {} })).toBe(true);
      throw new Error("force rollback after evidence");
    })).rejects.toThrow("force rollback after evidence");
    const nonces = await service`SELECT consumed_at FROM link_transactions WHERE id = ${nonce}`;
    const bindings = await service`SELECT id FROM user_bindings WHERE provider = 'wallet' AND external_id = ${address}`;
    const events = await service`SELECT id FROM identity_events WHERE user_id = ${user} AND payload->>'external_id' = ${address}`;
    expect(nonces[0]?.consumed_at).toBeNull();
    expect(bindings).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

});
