// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/agent-grants/tests/org-http`
 * Purpose: Unit tests for all org HTTP route cores exported by `@cogni-dao/agent-grants/http` (`orgsMineHttp`, `orgViewHttp`, `orgSpendHttp`, `orgConnectHttp`, `orgConnectionsHttp`, `adminOrgsHttp`, `billToRefusalHttp`).
 * Scope: Fake authority objects. No framework, no database, no network.
 * Side-effects: none
 * @internal
 */

import { describe, expect, it, vi } from "vitest";

import {
	adminOrgsHttp,
	billToRefusalHttp,
	ORG_CONNECT_SCOPE,
	ORG_CONNECT_SERVICE,
	type OrgAuthority,
	type OrgConnectionsAuthority,
	orgConnectHttp,
	orgConnectionsHttp,
	orgSpendHttp,
	orgsMineHttp,
	orgViewHttp,
} from "../src/http";
import { OrgAccountError } from "../src/org-accounts";
import { OwnerSourceUnavailableError } from "../src/orgs";

const onUnavailable = vi.fn();
const deps = { onUnavailable };
const WALLET = "0x1111111111111111111111111111111111111111";

describe("orgsMineHttp", () => {
	it("forwards userId and cursor and validates output shape", async () => {
		const listMyOrgs = vi.fn().mockResolvedValue({
			orgs: [
				{
					orgUserId: "org-1",
					billingAccountId: "acct-1",
					name: "toks5",
					role: "admin",
					balance: 200,
					status: "connected",
				},
			],
			next: "https://z.example.com",
		});
		const res = await orgsMineHttp(deps, {
			userId: "u-1",
			after: "https://a.example.com",
			authority: { listMyOrgs },
		});
		expect(listMyOrgs).toHaveBeenCalledWith("u-1", "https://a.example.com");
		expect(res).toMatchObject({
			status: 200,
			headers: { "cache-control": "no-store" },
			body: {
				orgs: [
					{ orgUserId: "org-1", billingAccountId: "acct-1", name: "toks5" },
				],
				next: "https://z.example.com",
			},
		});
	});

	it("maps store outages to 503 authz_unavailable and reports orgs.mine once", async () => {
		onUnavailable.mockClear();
		const res = await orgsMineHttp(deps, {
			userId: "u-1",
			authority: {
				listMyOrgs: vi.fn().mockRejectedValue(new Error("db down")),
			},
		});
		expect(res).toMatchObject({
			status: 503,
			body: { error: "authz_unavailable" },
		});
		expect(onUnavailable).toHaveBeenCalledTimes(1);
		expect(onUnavailable.mock.calls[0]?.[0]).toBe("orgs.mine");
	});
});

describe("orgViewHttp", () => {
	const sampleOrg = {
		orgUserId: "org-1",
		name: "toks5",
		role: "admin" as const,
		status: "connected" as const,
		suspendReason: null,
		balance: 200,
		billingAccountId: "acct-1",
		canManage: true,
		adminLapsed: false,
		people: [],
		peopleNext: null,
		history: [],
		historyNext: null,
	};

	it("returns 200 for an authorized member and forwards keyset cursors, or 404 non-disclosing when null", async () => {
		const orgView = vi
			.fn()
			.mockResolvedValueOnce(sampleOrg)
			.mockResolvedValueOnce(null);
		const ok = await orgViewHttp(deps, {
			userId: "u-1",
			orgUserId: "org-1",
			query: { historyBefore: "cur-h", peopleAfter: "cur-p" },
			authority: { orgView },
		});
		expect(orgView).toHaveBeenCalledWith("u-1", "org-1", {
			historyBefore: "cur-h",
			peopleAfter: "cur-p",
		});
		expect(ok).toMatchObject({
			status: 200,
			headers: { "cache-control": "no-store" },
			body: { org: { orgUserId: "org-1", billingAccountId: "acct-1" } },
		});

		const missing = await orgViewHttp(deps, {
			userId: "u-2",
			orgUserId: "org-1",
			authority: { orgView },
		});
		expect(missing).toMatchObject({
			status: 404,
			body: { error: "not_found" },
		});
	});

	it("maps unexpected errors to 503 authz_unavailable with route id orgs.view", async () => {
		onUnavailable.mockClear();
		const res = await orgViewHttp(deps, {
			userId: "u-1",
			orgUserId: "org-1",
			authority: { orgView: vi.fn().mockRejectedValue(new Error("db down")) },
		});
		expect(res).toMatchObject({
			status: 503,
			body: { error: "authz_unavailable" },
		});
		expect(onUnavailable).toHaveBeenCalledTimes(1);
		expect(onUnavailable.mock.calls[0]?.[0]).toBe("orgs.view");
	});
});

describe("orgSpendHttp", () => {
	const auth = (
		over: Partial<Pick<OrgAuthority, "grantSpend" | "removeSpend">> = {},
	) => ({ grantSpend: vi.fn(), removeSpend: vi.fn(), ...over });

	it("rejects malformed body with 400 before calling authority", async () => {
		const grantSpend = vi.fn();
		expect(
			(
				await orgSpendHttp(deps, "grant", {
					me: { userId: "u-1" },
					orgUserId: "org-1",
					body: { wallet: "not-hex" },
					authority: auth({ grantSpend }),
				})
			).status,
		).toBe(400);
		expect(grantSpend).not.toHaveBeenCalled();
	});

	it("grants and removes org:spend cleanly", async () => {
		const grantSpend = vi.fn().mockResolvedValue({ changed: true, held: true });
		const removeSpend = vi.fn().mockResolvedValue({ changed: true });
		const g = await orgSpendHttp(deps, "grant", {
			me: { userId: "u-1" },
			orgUserId: "org-1",
			body: { wallet: WALLET },
			authority: auth({ grantSpend }),
		});
		expect(grantSpend).toHaveBeenCalledWith({ userId: "u-1" }, "org-1", WALLET);
		expect(g).toMatchObject({
			status: 200,
			body: { changed: true, held: true },
		});

		const r = await orgSpendHttp(deps, "remove", {
			me: { userId: "u-1" },
			orgUserId: "org-1",
			body: { wallet: WALLET },
			authority: auth({ removeSpend }),
		});
		expect(removeSpend).toHaveBeenCalledWith(
			{ userId: "u-1" },
			"org-1",
			WALLET,
		);
		expect(r).toMatchObject({
			status: 200,
			body: { changed: true, held: false },
		});
	});

	it("maps OwnerSourceUnavailableError to 503 statement_unavailable, not_allowed/not_found to 404, invalid_wallet to 400, and outages to 503 authz_unavailable", async () => {
		onUnavailable.mockClear();
		const callErr = (err: unknown) =>
			orgSpendHttp(deps, "grant", {
				me: { userId: "u-1" },
				orgUserId: "org-1",
				body: { wallet: WALLET },
				authority: auth({ grantSpend: vi.fn().mockRejectedValue(err) }),
			});

		expect(
			await callErr(new OwnerSourceUnavailableError("unreachable")),
		).toMatchObject({ status: 503, body: { error: "statement_unavailable" } });
		expect(
			await callErr(new OrgAccountError("not_allowed", "no")),
		).toMatchObject({ status: 404, body: { error: "not_found" } });
		expect(
			await callErr(new OrgAccountError("not_found", "missing")),
		).toMatchObject({ status: 404, body: { error: "not_found" } });
		expect(
			await callErr(new OrgAccountError("invalid_wallet", "bad")),
		).toMatchObject({ status: 400, body: { error: "invalid_wallet" } });
		expect(onUnavailable).not.toHaveBeenCalled();

		expect(await callErr(new Error("boom"))).toMatchObject({
			status: 503,
			body: { error: "authz_unavailable" },
		});
		expect(onUnavailable).toHaveBeenCalledTimes(1);
		expect(onUnavailable.mock.calls[0]?.[0]).toBe("orgs.spend.grant");
	});
});

describe("orgConnectionsHttp", () => {
	const auth = (
		over: Partial<OrgConnectionsAuthority> = {},
	): OrgConnectionsAuthority => ({
		list: vi.fn(),
		connect: vi.fn(),
		disconnect: vi.fn(),
		...over,
	});

	it("lists connections with keyset cursor and connects/disconnects valid origins", async () => {
		const list = vi.fn().mockResolvedValue({
			connections: [
				{
					origin: "https://a.test",
					name: "A",
					status: "connected",
					reason: null,
				},
			],
			next: null,
		});
		expect(
			await orgConnectionsHttp(deps, "list", {
				adminUserId: "adm-1",
				after: "https://0.test",
				authority: auth({ list }),
			}),
		).toMatchObject({
			status: 200,
			body: {
				connections: [{ origin: "https://a.test", status: "connected" }],
				next: null,
			},
		});

		const connect = vi.fn().mockResolvedValue({
			origin: "https://a.test",
			status: "connected",
			reason: null,
		});
		const c = await orgConnectionsHttp(deps, "connect", {
			adminUserId: "adm-1",
			body: { origin: "https://a.test" },
			authority: auth({ connect }),
		});
		expect(connect).toHaveBeenCalledWith("https://a.test", "adm-1");
		expect(c).toMatchObject({
			status: 200,
			body: { origin: "https://a.test", status: "connected", reason: null },
		});

		const disconnect = vi.fn().mockResolvedValue({
			origin: "https://a.test",
			status: "disconnected",
			reason: null,
		});
		const d = await orgConnectionsHttp(deps, "disconnect", {
			adminUserId: "adm-1",
			body: { origin: "https://a.test" },
			authority: auth({ disconnect }),
		});
		expect(disconnect).toHaveBeenCalledWith("https://a.test", "adm-1");
		expect(d).toMatchObject({ status: 200, body: { status: "disconnected" } });
	});

	it("rejects bad body and maps directory/node/signer/unversioned errors", async () => {
		expect(
			(
				await orgConnectionsHttp(deps, "connect", {
					adminUserId: "adm-1",
					body: {},
					authority: auth(),
				})
			).status,
		).toBe(400);
		const callCode = (code: ConstructorParameters<typeof OrgAccountError>[0]) =>
			orgConnectionsHttp(deps, "connect", {
				adminUserId: "adm-1",
				body: { origin: "https://a.test" },
				authority: auth({
					connect: vi.fn().mockRejectedValue(new OrgAccountError(code, code)),
				}),
			});

		expect(await callCode("not_in_directory")).toMatchObject({
			status: 400,
			body: { error: "not_in_directory" },
		});
		expect(await callCode("wrong_node")).toMatchObject({
			status: 409,
			body: { error: "wrong_node" },
		});
		expect(await callCode("no_signer")).toMatchObject({
			status: 503,
			body: { error: "signer_unavailable" },
		});
		expect(await callCode("unversioned")).toMatchObject({
			status: 503,
			body: { error: "unversioned" },
		});
	});
});

describe("adminOrgsHttp", () => {
	const auth = (
		over: Partial<Pick<OrgAuthority, "adminOrgs" | "setSuspension">> = {},
	) => ({ adminOrgs: vi.fn(), setSuspension: vi.fn(), ...over });

	it("lists admin orgs and applies suspend/restore with actor id", async () => {
		const adminOrgs = vi.fn().mockResolvedValue({
			orgs: [
				{
					orgUserId: "org-1",
					name: "toks5",
					status: "connected",
					reason: null,
				},
			],
			next: null,
		});
		expect(
			await adminOrgsHttp(deps, "list", {
				adminUserId: "adm-1",
				after: null,
				authority: auth({ adminOrgs }),
			}),
		).toMatchObject({
			status: 200,
			body: { orgs: [{ orgUserId: "org-1", status: "connected" }], next: null },
		});

		const setSuspension = vi.fn().mockResolvedValue({ status: "suspended" });
		const res = await adminOrgsHttp(deps, "set", {
			adminUserId: "adm-1",
			orgUserId: "org-1",
			body: { suspend: true, reason: "chargeback" },
			authority: auth({ setSuspension }),
		});
		expect(setSuspension).toHaveBeenCalledWith({
			by: "adm-1",
			orgUserId: "org-1",
			suspend: true,
			reason: "chargeback",
		});
		expect(res).toMatchObject({
			status: 200,
			body: { orgUserId: "org-1", status: "suspended" },
		});
	});

	it("maps missing/empty reason to 400 and refusal codes to 404/400/409", async () => {
		expect(
			(
				await adminOrgsHttp(deps, "set", {
					adminUserId: "adm-1",
					orgUserId: "org-1",
					body: { suspend: true, reason: "" },
					authority: auth(),
				})
			).status,
		).toBe(400);
		expect(
			(
				await adminOrgsHttp(deps, "set", {
					adminUserId: "adm-1",
					body: { suspend: true, reason: "x" },
					authority: auth(),
				})
			).status,
		).toBe(400);

		const callCode = (code: ConstructorParameters<typeof OrgAccountError>[0]) =>
			adminOrgsHttp(deps, "set", {
				adminUserId: "adm-1",
				orgUserId: "org-1",
				body: { suspend: true, reason: "chargeback" },
				authority: auth({
					setSuspension: vi
						.fn()
						.mockRejectedValue(new OrgAccountError(code, code)),
				}),
			});

		expect(await callCode("not_found")).toMatchObject({
			status: 404,
			body: { error: "not_found" },
		});
		expect(await callCode("invalid_reason")).toMatchObject({
			status: 400,
			body: { error: "invalid_reason" },
		});
		expect(await callCode("already_suspended")).toMatchObject({
			status: 409,
			body: { error: "already_suspended" },
		});
		expect(await callCode("not_suspended")).toMatchObject({
			status: 409,
			body: { error: "not_suspended" },
		});
	});
});

describe("billToRefusalHttp", () => {
	it("maps the closed set of OrgAccountError bill-to refusals and leaves unrelated errors null", () => {
		expect(
			billToRefusalHttp(new OrgAccountError("org_suspended", "abuse")),
		).toMatchObject({
			status: 403,
			body: { error: "org_suspended", reason: "abuse" },
		});
		expect(
			billToRefusalHttp(new OrgAccountError("org_disconnected", "left")),
		).toMatchObject({
			status: 403,
			body: { error: "org_disconnected", reason: "left" },
		});
		expect(
			billToRefusalHttp(new OrgAccountError("not_allowed", "no")),
		).toMatchObject({ status: 403, body: { error: "bill_to_not_allowed" } });
		expect(
			billToRefusalHttp(new OrgAccountError("statement_unavailable", "down")),
		).toMatchObject({ status: 503, body: { error: "statement_unavailable" } });
		expect(
			billToRefusalHttp(new OrgAccountError("not_found", "other")),
		).toBeNull();
		expect(billToRefusalHttp(new Error("boom"))).toBeNull();
	});
});

describe("orgConnectHttp", () => {
	it("maps not_in_directory and wrong_node to 403, node_id_taken to 409, and statement outages to 502", async () => {
		const verify = vi.fn().mockResolvedValue({
			ok: true as const,
			issuer: "https://org.example",
			service: ORG_CONNECT_SERVICE,
			clientId: "https://org.example#org-connect",
			scope: ORG_CONNECT_SCOPE,
			jti: "jti-1",
		});
		const callErr = (err: unknown) =>
			orgConnectHttp(deps, "connect", {
				authorization: "Bearer assertion-jwt",
				verify,
				authority: {
					connectOrg: vi.fn().mockRejectedValue(err),
					disconnectOrg: vi.fn(),
				},
			});

		expect(
			await callErr(new OrgAccountError("not_in_directory", "nope")),
		).toMatchObject({
			status: 403,
			body: { error: "not_in_directory" },
		});
		expect(
			await callErr(new OrgAccountError("wrong_node", "mismatch")),
		).toMatchObject({
			status: 403,
			body: { error: "wrong_node" },
		});
		expect(
			await callErr(new OrgAccountError("node_id_taken", "taken")),
		).toMatchObject({
			status: 409,
			body: { error: "node_id_taken" },
		});
		expect(
			await callErr(new OwnerSourceUnavailableError("unreachable")),
		).toMatchObject({
			status: 502,
			body: { error: "statement_unavailable", reason: "unreachable" },
		});
	});
});
