// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/knowledge-get-include-links`
 * Purpose: Prove `GET /api/v1/knowledge/[id][?include=links]` and `GET /api/v1/knowledge/contributions/[id]/diff` parity wiring.
 * Scope: Invokes real route handlers with FakeKnowledgeStoreAdapter / stubbed container; no DB or HTTP server.
 * Invariants: LINKS_BOUNDED, UNAVAILABLE_NOT_EMPTY, UNKNOWN_INCLUDE_REFUSED, FAIL_CLOSED_READ_TELEMETRY.
 * Side-effects: none
 * Links: app/src/app/api/v1/knowledge/[id]/route.ts, app/src/app/api/v1/knowledge/contributions/_handlers.ts
 * @internal
 */

import { UNAVAILABLE_KNOWLEDGE_LINKS } from "@cogni/knowledge-store";
import { FakeKnowledgeStoreAdapter } from "@cogni/knowledge-store/adapters/fake";
import { ContributionDiffResponseSchema } from "@cogni/node-contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/bootstrap/http", () => ({
	wrapRouteHandlerWithLogging: (_options: unknown, handler: unknown) =>
		handler,
}));
vi.mock("@/app/_lib/auth/session", () => ({ getSessionUser: vi.fn() }));
vi.mock("@/bootstrap/container", () => ({ getContainer: vi.fn() }));

import { GET as knowledgeGet } from "@/app/api/v1/knowledge/[id]/route";
import { GET as contributionDiffGet } from "@/app/api/v1/knowledge/contributions/[id]/diff/route";
import { getContainer } from "@/bootstrap/container";
import { EVENT_NAMES } from "@/shared/observability";

type KnowledgeGetHandler = (
	ctx: unknown,
	request: Request,
	sessionUser: unknown,
	context: { params: Promise<{ id: string }> },
) => Promise<Response>;

const AGENT_USER = {
	id: "agent-read-1",
	via: "bearer",
	role: "agent",
};

describe("knowledge single-entry ?include=links & contribution diff parity (task.0268)", () => {
	let store: FakeKnowledgeStoreAdapter;
	let countSpy: ReturnType<typeof vi.fn>;
	let infoLog: ReturnType<typeof vi.fn>;
	let warnLog: ReturnType<typeof vi.fn>;
	let contributionSvc: {
		getById: ReturnType<typeof vi.fn>;
		diff: ReturnType<typeof vi.fn>;
		diffCitations: ReturnType<typeof vi.fn>;
		diffParity: ReturnType<typeof vi.fn>;
	};

	beforeEach(async () => {
		vi.clearAllMocks();
		store = new FakeKnowledgeStoreAdapter();
		await store.registerDomain({ id: "meta", name: "Meta" });
		await store.withWrite(
			{ operationId: "seed-test", message: "seed test knowledge" },
			async (write) => {
				await write.upsertKnowledge({
					id: "atom-1",
					domain: "meta",
					title: "Atom One",
					content: "Links [Two](/knowledge/atom-2).",
					sourceType: "human",
				});
				await write.upsertKnowledge({
					id: "atom-2",
					domain: "meta",
					title: "Atom Two",
					content: "Target body.",
					sourceType: "human",
				});
				await write.addCitation({
					citingId: "atom-1",
					citedId: "atom-2",
					citationType: "supports",
					context: "direct cite",
				});
			},
		);

		countSpy = vi.fn();
		infoLog = vi.fn();
		warnLog = vi.fn();
		contributionSvc = {
			getById: vi.fn(async (id: string) => ({
				contributionId: id,
				branch: `contrib/${id}`,
				baseCommit: "base1",
				headCommit: "head2",
				commitCount: 1,
				state: "open",
				principalKind: "agent",
				principalId: "agent-read-1",
				message: "msg",
				mergedCommit: null,
				closedReason: null,
				idempotencyKey: null,
				createdAt: "2026-12-16T00:00:00.000Z",
				resolvedAt: null,
				resolvedBy: null,
			})),
			diff: vi.fn(async () => []),
			diffCitations: vi.fn(async () => []),
			diffParity: vi.fn(async () => ({
				ok: true,
				checkedEntries: 1,
				sameHubLinks: 1,
				missingCitations: 0,
				missingTargets: 0,
				unlinkedCitations: 0,
				issues: [],
			})),
		};

		vi.mocked(getContainer).mockReturnValue({
			knowledgeStorePort: store,
			knowledgeReadCounter: { count: countSpy },
			knowledgeContributionService: contributionSvc,
			log: { info: infoLog, warn: warnLog },
		} as never);
	});

	async function callGet(id: string, query = "") {
		const ctx = {
			log: { info: infoLog, warn: warnLog },
			reqId: "req-k1",
			routeId: "knowledge.get",
		};
		const url = `https://hub.example.org/api/v1/knowledge/${id}${query}`;
		return (knowledgeGet as unknown as KnowledgeGetHandler)(
			ctx,
			new Request(url),
			AGENT_USER,
			{ params: Promise.resolve({ id }) },
		);
	}

	it("serves plain 200 without links, ?include=links 200 with bounded links, and ?include=invalid 400 without counting read miss", async () => {
		const plainRes = await callGet("atom-1");
		expect(plainRes.status).toBe(200);
		const plainBody = await plainRes.json();
		expect(plainBody.id).toBe("atom-1");
		expect(plainBody.links).toBeUndefined();
		expect(countSpy).toHaveBeenCalledWith(
			expect.objectContaining({ atomId: "atom-1", outcome: "ok" }),
		);
		expect(infoLog).toHaveBeenCalledWith(
			expect.objectContaining({
				event: EVENT_NAMES.KNOWLEDGE_GET_SUCCESS,
				status: 200,
			}),
			EVENT_NAMES.KNOWLEDGE_GET_SUCCESS,
		);

		vi.clearAllMocks();
		const linksRes = await callGet("atom-1", "?include=links");
		expect(linksRes.status).toBe(200);
		const linksBody = await linksRes.json();
		expect(linksBody.links).toEqual({
			nextCursor: null,
			items: [
				expect.objectContaining({
					direction: "out",
					citationType: "supports",
					target: expect.objectContaining({ id: "atom-2" }),
				}),
			],
		});

		vi.clearAllMocks();
		const badRes = await callGet("atom-1", "?include=links,bogus");
		expect(badRes.status).toBe(400);
		expect(await badRes.json()).toMatchObject({ error: "invalid input" });
		expect(countSpy).not.toHaveBeenCalled();
		expect(infoLog).toHaveBeenCalledWith(
			expect.objectContaining({
				event: EVENT_NAMES.KNOWLEDGE_GET_REFUSED,
				errorCode: "invalid_input",
				status: 400,
			}),
			EVENT_NAMES.KNOWLEDGE_GET_REFUSED,
		);
	});

	it("suppresses link degradation warnings on 404 and returns UNAVAILABLE_KNOWLEDGE_LINKS on link error", async () => {
		const listSpy = vi
			.spyOn(store, "listCitationLinks")
			.mockRejectedValue(new Error("links down"));

		const notFoundRes = await callGet("no-such-atom", "?include=links");
		expect(notFoundRes.status).toBe(404);
		expect(countSpy).toHaveBeenCalledWith(
			expect.objectContaining({ atomId: "no-such-atom", outcome: "fail" }),
		);
		expect(warnLog).not.toHaveBeenCalled();

		vi.clearAllMocks();
		listSpy.mockRejectedValue(new Error("links down"));
		const degradedRes = await callGet("atom-1", "?include=links");
		expect(degradedRes.status).toBe(200);
		const degradedBody = await degradedRes.json();
		expect(degradedBody.links).toEqual(UNAVAILABLE_KNOWLEDGE_LINKS);
		expect(warnLog).toHaveBeenCalledWith(
			expect.objectContaining({
				event: EVENT_NAMES.KNOWLEDGE_GET_LINKS_DEGRADED,
				entryId: "atom-1",
			}),
			EVENT_NAMES.KNOWLEDGE_GET_LINKS_DEGRADED,
		);
	});

	it("attaches parity to GET /api/v1/knowledge/contributions/[id]/diff and degrades cleanly on diffParity error", async () => {
		const ctx = {
			log: { info: infoLog, warn: warnLog },
			reqId: "req-diff",
			routeId: "knowledge.contributions.diff",
		};
		const okRes = await (contributionDiffGet as unknown as KnowledgeGetHandler)(
			ctx,
			new Request("https://hub.example.org/api/v1/knowledge/contributions/c-1/diff"),
			AGENT_USER,
			{ params: Promise.resolve({ id: "c-1" }) },
		);
		expect(okRes.status).toBe(200);
		const okBody = ContributionDiffResponseSchema.parse(await okRes.json());
		expect(okBody.parity).toMatchObject({ ok: true, sameHubLinks: 1 });
		expect(infoLog).toHaveBeenCalledWith(
			expect.objectContaining({
				event: EVENT_NAMES.KNOWLEDGE_CONTRIBUTIONS_DIFF_PARITY,
				contributionId: "c-1",
			}),
			EVENT_NAMES.KNOWLEDGE_CONTRIBUTIONS_DIFF_PARITY,
		);

		vi.clearAllMocks();
		contributionSvc.diffParity.mockRejectedValueOnce(new Error("gc commit"));
		const degRes = await (contributionDiffGet as unknown as KnowledgeGetHandler)(
			ctx,
			new Request("https://hub.example.org/api/v1/knowledge/contributions/c-1/diff"),
			AGENT_USER,
			{ params: Promise.resolve({ id: "c-1" }) },
		);
		expect(degRes.status).toBe(200);
		const degBody = ContributionDiffResponseSchema.parse(await degRes.json());
		expect(degBody.parity).toBeUndefined();
		expect(warnLog).toHaveBeenCalledWith(
			expect.objectContaining({
				event: EVENT_NAMES.KNOWLEDGE_CONTRIBUTIONS_DIFF_PARITY_FAILED,
				contributionId: "c-1",
				errorName: "Error",
			}),
			EVENT_NAMES.KNOWLEDGE_CONTRIBUTIONS_DIFF_PARITY_FAILED,
		);
	});
});
