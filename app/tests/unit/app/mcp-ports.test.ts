// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import {
	COGNITION_EXCLUDED_FIELDS,
	hasAgentContract as mcpHasAgentContract,
	projectCognitionEnvelope,
} from "@cogni-dao/node-mcp";
import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockKnowledgeGet = vi.fn();
const mockCitationsGet = vi.fn();
const mockHandleWorkItemCreate = vi.fn();
const mockContributionsList = vi.fn();
const mockHandleBatchStatus = vi.fn();
const mockHandleGetById = vi.fn();
const mockHandleDiff = vi.fn();
const mockHandleListCommits = vi.fn();
const mockHandleCreate = vi.fn();
const mockHandleAppendCommit = vi.fn();
const mockHandleClose = vi.fn();
const mockHandleMerge = vi.fn();
const mockContainer = vi.hoisted(() => ({
	knowledgeStorePort: undefined as unknown,
}));

vi.mock("@/bootstrap/container", () => ({
	getContainer: () => mockContainer,
}));

vi.mock("@/app/api/v1/knowledge/[id]/route", () => ({
	GET: (...args: unknown[]) => mockKnowledgeGet(...args),
}));

vi.mock("@/app/api/v1/citations/[id]/route", () => ({
	GET: (...args: unknown[]) => mockCitationsGet(...args),
}));

vi.mock("@/app/api/v1/knowledge/contributions/route", () => ({
	GET: (...args: unknown[]) => mockContributionsList(...args),
}));

vi.mock("@/app/api/v1/knowledge/contributions/_handlers", () => ({
	handleBatchStatus: (...args: unknown[]) => mockHandleBatchStatus(...args),
	handleGetById: (...args: unknown[]) => mockHandleGetById(...args),
	handleDiff: (...args: unknown[]) => mockHandleDiff(...args),
	handleListCommits: (...args: unknown[]) => mockHandleListCommits(...args),
	handleCreate: (...args: unknown[]) => mockHandleCreate(...args),
	handleAppendCommit: (...args: unknown[]) => mockHandleAppendCommit(...args),
	handleClose: (...args: unknown[]) => mockHandleClose(...args),
	handleMerge: (...args: unknown[]) => mockHandleMerge(...args),
}));

vi.mock("@cogni/work-items", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@cogni/work-items")>();
	return {
		...actual,
		handleWorkItemCreate: (...args: unknown[]) =>
			mockHandleWorkItemCreate(...args),
	};
});

import { NodeAdminRequiredError } from "@/app/_facades/work/items.server";
import { hasAgentContract as appHasAgentContract } from "@/app/api/v1/cognition/_bundle";
import {
	KnowledgeSearchArgsSchema,
	nodeMcpPorts,
} from "@/app/api/v1/mcp/_ports";
import { DELETE, GET } from "@/app/api/v1/mcp/route";

describe("MCP host ports", () => {
	it("KnowledgeSearchArgsSchema accepts omitted domain, entryTypes, defaults limit to 8, and rejects 0 or >20", () => {
		const cross = KnowledgeSearchArgsSchema.safeParse({
			query: "review",
		});
		expect(cross.success).toBe(true);
		if (cross.success) {
			expect(cross.data.domain).toBeUndefined();
			expect(cross.data.entryTypes).toBeUndefined();
			expect(cross.data.limit).toBe(8);
		}
		const def = KnowledgeSearchArgsSchema.safeParse({
			domain: "meta",
			entryTypes: ["rule"],
			query: "review",
		});
		expect(def.success).toBe(true);
		if (def.success) {
			expect(def.data.limit).toBe(8);
			expect(def.data.entryTypes).toEqual(["rule"]);
		}

		expect(
			KnowledgeSearchArgsSchema.safeParse({
				domain: "meta",
				query: "review",
				limit: 20,
			}).success,
		).toBe(true);
		expect(
			KnowledgeSearchArgsSchema.safeParse({
				domain: "meta",
				query: "review",
				limit: 21,
			}).success,
		).toBe(false);
		expect(
			KnowledgeSearchArgsSchema.safeParse({
				domain: "meta",
				query: "review",
				limit: 0,
			}).success,
		).toBe(false);
	});

	it("projectCognitionEnvelope drops duplicate index arrays and keeps additive keys", () => {
		const raw = {
			node: "n1",
			markdown: "# bundle\n<agent-contract>\n1. Ground.\n</agent-contract>",
			domainPointers: [],
			skillsIndex: [{ id: "a" }],
			governingIndex: [{ id: "b" }],
			futureField: "kept",
		};
		const projected = projectCognitionEnvelope(raw) as Record<string, unknown>;
		for (const key of COGNITION_EXCLUDED_FIELDS) {
			expect(key in projected).toBe(false);
		}
		expect(projected).toMatchObject({
			node: "n1",
			markdown: raw.markdown,
			domainPointers: [],
			contractPresent: true,
			futureField: "kept",
		});
	});

	it("app and @cogni-dao/node-mcp hasAgentContract helpers match across edge cases", () => {
		for (const sample of [
			"",
			"plain markdown",
			"mentions <agent-contract> in prose",
			"<agent-contract>   \n  </agent-contract>",
			"<agent-contract>   </agent-contract>\nhello world\n</agent-contract>",
			"<agent-contract>  </agent-contract>\n<agent-contract>rule</agent-contract>",
			"<agent-contract-extra>x</agent-contract>",
			"<agent-contract>".repeat(500) + "a",
			"<agent-contract>\n1. Ground decisions.\n</agent-contract>",
			'<agent-contract v="1">Rule</agent-contract>',
		]) {
			expect(appHasAgentContract(sample), sample).toBe(
				mcpHasAgentContract(sample),
			);
		}
		expect(
			appHasAgentContract(
				"<agent-contract>   </agent-contract>\nhello world\n</agent-contract>",
			),
		).toBe(false);
		expect(appHasAgentContract("<agent-contract>".repeat(500) + "a")).toBe(
			false,
		);
	});

	it("standalone GET and DELETE /api/v1/mcp return 405, Allow: POST, and valid x-request-id without auth", async () => {
		for (const [name, handler] of [
			["GET", GET],
			["DELETE", DELETE],
		] as const) {
			const echoed = await handler(
				new Request("https://node.internal/api/v1/mcp", {
					method: name,
					headers: { "x-request-id": "req-abc_123" },
				}),
			);
			expect(echoed.status).toBe(405);
			expect(echoed.headers.get("allow")).toBe("POST");
			expect(echoed.headers.get("x-request-id")).toBe("req-abc_123");

			const minted = await handler(
				new Request("https://node.internal/api/v1/mcp", { method: name }),
			);
			expect(minted.status).toBe(405);
			expect(minted.headers.get("allow")).toBe("POST");
			expect(minted.headers.get("x-request-id")?.length).toBeGreaterThan(8);

			for (const badId of ["req.with.dot", "a".repeat(65)]) {
				const replaced = await handler(
					new Request("https://node.internal/api/v1/mcp", {
						method: name,
						headers: { "x-request-id": badId },
					}),
				);
				expect(replaced.status).toBe(405);
				expect(replaced.headers.get("x-request-id")).not.toBe(badId);
				expect(replaced.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
			}
		}
	});

	describe("nodeMcpPorts single-pass normalization and work_item_exists enrichment", () => {
		beforeEach(() => {
			mockKnowledgeGet.mockReset();
			mockHandleWorkItemCreate.mockReset();
			mockContainer.knowledgeStorePort = undefined;
		});

		const sessionUser = { id: "user-1", via: "bearer" } as Parameters<
			typeof nodeMcpPorts
		>[0];
		const ctx = {
			log: { info: vi.fn(), warn: vi.fn() },
		} as unknown as Parameters<typeof nodeMcpPorts>[1];

		it("normalizes knowledge: exactly once across params.id, request.url, and not_a_skill.id", async () => {
			mockKnowledgeGet.mockImplementation(
				async (req: Request, context: { params: Promise<{ id: string }> }) => {
					const params = await context.params;
					return NextResponse.json({
						entryType: "guide",
						url: new URL(req.url).pathname + new URL(req.url).search,
						paramId: params.id,
					});
				},
			);
			const ports = nodeMcpPorts(sessionUser, ctx);
			const req = new Request("https://node.internal/api/v1/mcp", {
				method: "POST",
			});

			const k1 = await ports.reads.knowledge_read(
				{ id: "knowledge:node-mcp-design" },
				{ caller: { userId: "user-1", via: "bearer" }, request: req },
			);
			expect(k1.body).toEqual({
				entryType: "guide",
				url: "/api/v1/knowledge/node-mcp-design?include=links",
				paramId: "node-mcp-design",
			});

			const k2 = await ports.reads.knowledge_read(
				{ id: "knowledge:knowledge:foo" },
				{ caller: { userId: "user-1", via: "bearer" }, request: req },
			);
			expect(k2.body).toEqual({
				entryType: "guide",
				url: "/api/v1/knowledge/knowledge%3Afoo?include=links",
				paramId: "knowledge:foo",
			});

			const s2 = await ports.reads.skill_read(
				{ id: "knowledge:knowledge:foo" },
				{ caller: { userId: "user-1", via: "bearer" }, request: req },
			);
			expect(s2.status).toBe(404);
			expect(s2.body).toMatchObject({
				error: "not_a_skill",
				id: "knowledge:foo",
			});
			const [calledReq, calledCtx] = mockKnowledgeGet.mock.calls[2];
			expect(new URL(calledReq.url).pathname).toBe(
				"/api/v1/knowledge/knowledge%3Afoo",
			);
			expect((await calledCtx.params).id).toBe("knowledge:foo");
		});

		it("forwards errorCode work_item_exists from result.event into 409 body", async () => {
			mockHandleWorkItemCreate.mockResolvedValueOnce({
				status: 409,
				body: { error: "already exists" },
				event: {
					event: "work_item.create_error",
					errorCode: "work_item_exists",
				},
			});
			const ports = nodeMcpPorts(sessionUser, ctx);
			const res = await ports.writes.work_item_create(
				{ type: "task", title: "dup" },
				{
					caller: { userId: "user-1", via: "bearer" },
					request: new Request("https://node.internal/api/v1/mcp", {
						method: "POST",
					}),
					attribution: { actorUserId: "user-1", requester: null, runId: null },
				} as Parameters<typeof ports.writes.work_item_create>[1],
			);
			expect(res).toEqual({
				status: 409,
				body: { error: "already exists", errorCode: "work_item_exists" },
			});
		});

		it("maps NodeAdminRequiredError.action to rbacAction in workItemErrors (task.0320)", async () => {
			mockHandleWorkItemCreate.mockImplementationOnce(
				async (opts: { mapNodeError: (e: unknown) => unknown }) => {
					const mapped = opts.mapNodeError(
						new NodeAdminRequiredError(
							{ ok: false, errorCode: "authz_denied", reason: "not admin" },
							"work.items.create",
						),
					) as {
						status: number;
						errorCode?: string;
						body: Record<string, unknown>;
					};
					return {
						status: mapped.status,
						body: mapped.body,
						event: {
							event: "work_item.create_error",
							errorCode: mapped.errorCode,
						},
					};
				},
			);
			const ports = nodeMcpPorts(sessionUser, ctx);
			const res = await ports.writes.work_item_create(
				{ type: "task", title: "needs admin" },
				{
					caller: { userId: "user-1", via: "bearer" },
					request: new Request("https://node.internal/api/v1/mcp", {
						method: "POST",
					}),
					attribution: { actorUserId: "user-1", requester: null, runId: null },
				} as Parameters<typeof ports.writes.work_item_create>[1],
			);
			expect(res.status).toBe(403);
			expect(res.body).toMatchObject({
				errorCode: "authz_denied",
				rbacAction: "work.items.create",
			});
			expect("action" in (res.body as Record<string, unknown>)).toBe(false);
		});
	});

	describe("nodeMcpPorts knowledge contribution lifecycle delegation (task.0313)", () => {
		beforeEach(() => {
			mockContributionsList.mockReset();
			mockHandleGetById.mockReset();
			mockHandleDiff.mockReset();
			mockHandleListCommits.mockReset();
			mockHandleCreate.mockReset();
			mockHandleAppendCommit.mockReset();
			mockHandleClose.mockReset();
			mockHandleMerge.mockReset();
		});

		const sessionUser = { id: "user-1", via: "bearer" } as Parameters<
			typeof nodeMcpPorts
		>[0];
		const ctx = {
			log: { info: vi.fn(), warn: vi.fn() },
		} as unknown as Parameters<typeof nodeMcpPorts>[1];
		const callCtx = {
			caller: { userId: "user-1", via: "bearer" as const },
			request: new Request("https://node.internal/api/v1/mcp", {
				method: "POST",
				headers: { authorization: "Bearer test-token" },
			}),
			attribution: { actorUserId: "user-1", requester: null, runId: null },
		};

		it("delegates list through GET route with state/principalId/limit", async () => {
			mockContributionsList.mockResolvedValueOnce(
				NextResponse.json({ contributions: [{ contributionId: "c1" }] }),
			);
			const ports = nodeMcpPorts(sessionUser, ctx);
			const res = await ports.reads.knowledge_contribution_list(
				{ state: "all", principalId: "user-1", limit: 5 },
				callCtx,
			);
			expect(res).toEqual({
				status: 200,
				body: { contributions: [{ contributionId: "c1" }] },
			});
			const reqUrl = new URL(mockContributionsList.mock.calls[0][0].url);
			expect(reqUrl.pathname).toBe("/api/v1/knowledge/contributions");
			expect(reqUrl.search).toBe("?state=all&principalId=user-1&limit=5");
		});

		it("composes read with diff+commits and fails closed on non-200 sub-route errors", async () => {
			const ports = nodeMcpPorts(sessionUser, ctx);
			mockHandleGetById.mockResolvedValueOnce(
				NextResponse.json({ contributionId: "c1", state: "open" }),
			);
			mockHandleDiff.mockResolvedValueOnce(
				NextResponse.json({ entries: [], citations: [], parity: { ok: true } }),
			);
			mockHandleListCommits.mockResolvedValueOnce(
				NextResponse.json({ contributionId: "c1", commits: [{ seq: 1 }] }),
			);
			const ok = await ports.reads.knowledge_contribution_read(
				{ id: "c1", include: ["diff", "commits"] },
				callCtx,
			);
			expect(ok).toEqual({
				status: 200,
				body: {
					contributionId: "c1",
					state: "open",
					diff: { entries: [], citations: [], parity: { ok: true } },
					commits: { contributionId: "c1", commits: [{ seq: 1 }] },
				},
			});
			expect(mockHandleDiff).toHaveBeenCalledWith("c1", sessionUser, ctx.log);

			mockHandleGetById.mockResolvedValueOnce(
				NextResponse.json({ contributionId: "c1", state: "open" }),
			);
			mockHandleDiff.mockResolvedValueOnce(
				NextResponse.json({ error: "diff failed" }, { status: 503 }),
			);
			const failed = await ports.reads.knowledge_contribution_read(
				{ id: "c1", include: ["diff", "commits"] },
				callCtx,
			);
			expect(failed).toEqual({ status: 503, body: { error: "diff failed" } });
			expect(mockHandleListCommits).toHaveBeenCalledTimes(1);

			mockHandleGetById.mockResolvedValueOnce(
				NextResponse.json({ error: "not found" }, { status: 404 }),
			);
			const missing = await ports.reads.knowledge_contribution_read(
				{ id: "missing", include: ["diff", "commits"] },
				callCtx,
			);
			expect(missing).toEqual({ status: 404, body: { error: "not found" } });

			mockHandleGetById.mockResolvedValueOnce(
				NextResponse.json({ contributionId: "c1", state: "open" }),
			);
			mockHandleListCommits.mockResolvedValueOnce(
				NextResponse.json({ error: "commits failed" }, { status: 502 }),
			);
			const commitsFailed = await ports.reads.knowledge_contribution_read(
				{ id: "c1", include: ["commits"] },
				callCtx,
			);
			expect(commitsFailed).toEqual({
				status: 502,
				body: { error: "commits failed" },
			});
		});

		it("forwards create, commit, close, and merge with Authorization header intact and unshadows RBAC action slugs", async () => {
			const ports = nodeMcpPorts(sessionUser, ctx);
			mockHandleCreate.mockResolvedValueOnce(
				NextResponse.json({ contributionId: "c1" }, { status: 201 }),
			);
			mockHandleAppendCommit.mockResolvedValueOnce(
				NextResponse.json({ seq: 2 }, { status: 201 }),
			);
			mockHandleClose.mockResolvedValueOnce(
				NextResponse.json(
					{
						error: "forbidden",
						errorCode: "authz_denied",
						action: "knowledge.contributions.close",
					},
					{ status: 403 },
				),
			);
			mockHandleMerge.mockResolvedValueOnce(
				NextResponse.json(
					{
						error: "forbidden",
						errorCode: "authz_denied",
						action: "knowledge.contributions.merge",
					},
					{ status: 403 },
				),
			);

			expect(
				(
					await ports.writes.knowledge_contribution_create(
						{ message: "open", edits: [] },
						callCtx as Parameters<
							typeof ports.writes.knowledge_contribution_create
						>[1],
					)
				).status,
			).toBe(201);
			expect(
				(
					await ports.writes.knowledge_contribution_commit(
						{ id: "c/1", message: "fix", edits: [] },
						callCtx as Parameters<
							typeof ports.writes.knowledge_contribution_commit
						>[1],
					)
				).status,
			).toBe(201);
			expect(
				await ports.writes.knowledge_contribution_close(
					{ id: "c1", reason: "done" },
					callCtx as Parameters<
						typeof ports.writes.knowledge_contribution_close
					>[1],
				),
			).toEqual({
				status: 403,
				body: {
					error: "forbidden",
					errorCode: "authz_denied",
					rbacAction: "knowledge.contributions.close",
				},
			});
			expect(
				await ports.writes.knowledge_contribution_merge(
					{ id: "c1", confidencePct: 80 },
					callCtx as Parameters<
						typeof ports.writes.knowledge_contribution_merge
					>[1],
				),
			).toEqual({
				status: 403,
				body: {
					error: "forbidden",
					errorCode: "authz_denied",
					rbacAction: "knowledge.contributions.merge",
				},
			});

			for (const mockFn of [
				mockHandleCreate,
				mockHandleAppendCommit,
				mockHandleClose,
				mockHandleMerge,
			]) {
				const req = mockFn.mock.calls[0][0] as Request;
				expect(req.headers.get("authorization")).toBe("Bearer test-token");
			}
			const commitReq = mockHandleAppendCommit.mock.calls[0][0] as Request;
			expect(new URL(commitReq.url).pathname).toBe(
				"/api/v1/knowledge/contributions/c%2F1/commits",
			);
			expect(await commitReq.json()).toEqual({ message: "fix", edits: [] });

			mockHandleMerge.mockResolvedValueOnce(
				NextResponse.json(
					{
						error: "unavailable",
						errorCode: "authz_unavailable",
						action: "knowledge.contributions.merge",
					},
					{ status: 503 },
				),
			);
			expect(
				await ports.writes.knowledge_contribution_merge(
					{ id: "c1" },
					callCtx as Parameters<
						typeof ports.writes.knowledge_contribution_merge
					>[1],
				),
			).toEqual({
				status: 503,
				body: {
					error: "unavailable",
					errorCode: "authz_unavailable",
					rbacAction: "knowledge.contributions.merge",
				},
			});
		});

		it("routes knowledge_citations through /api/v1/citations/{id} with knowledge: stripping and preserves work-item IDs", async () => {
			mockCitationsGet.mockReset();
			mockCitationsGet.mockImplementation(
				async (req: Request, context: { params: Promise<{ id: string }> }) => {
					const params = await context.params;
					return NextResponse.json({
						links: [],
						nextCursor: null,
						paramId: params.id,
						url: new URL(req.url).pathname + new URL(req.url).search,
					});
				},
			);
			const ports = nodeMcpPorts(sessionUser, ctx);
			const req = new Request("https://node.internal/api/v1/mcp", {
				method: "POST",
			});
			const atomRes = await ports.reads.knowledge_citations(
				{ id: "knowledge:node-template-architect", cursor: "c1" },
				{ caller: { userId: "user-1", via: "bearer" }, request: req },
			);
			expect(atomRes.status).toBe(200);
			expect(atomRes.body).toMatchObject({
				paramId: "node-template-architect",
				url: "/api/v1/citations/node-template-architect?cursor=c1",
			});
			const wiRes = await ports.reads.knowledge_citations(
				{ id: "task.0307" },
				{ caller: { userId: "user-1", via: "bearer" }, request: req },
			);
			expect(wiRes.body).toMatchObject({
				paramId: "task.0307",
				url: "/api/v1/citations/task.0307",
			});
		});

		it("falls back cross-domain with bounded pLimit(2), dedups, sorts, reports truthful hasMore, and logs knowledge.search without query text", async () => {
			const logInfo = vi.fn();
			const localCtx = {
				reqId: "req-search-1",
				routeId: "mcp",
				log: { info: logInfo, warn: vi.fn() },
			} as unknown as Parameters<typeof nodeMcpPorts>[1];

			let active = 0;
			let maxActive = 0;
			const searchKnowledge = vi.fn(async (domain: string) => {
				active += 1;
				if (active > maxActive) maxActive = active;
				await new Promise((resolve) => setTimeout(resolve, 10));
				active -= 1;
				if (domain === "d1") {
					return [
						{
							id: "shared-id",
							domain: "d1",
							entryType: "guide",
							title: "General note",
							useWhen: null,
						},
						{
							id: "alpha-title",
							domain: "d1",
							entryType: "reference",
							title: "Contains secret-query phrase",
							useWhen: null,
						},
					];
				}
				if (domain === "d2") {
					return [
						{
							id: "shared-id",
							domain: "d2",
							entryType: "guide",
							title: "Duplicate skipped",
							useWhen: null,
						},
						{
							id: "secret-query",
							domain: "d2",
							entryType: "rule",
							title: "Exact id hit",
							useWhen: null,
						},
					];
				}
				return [];
			});
			mockContainer.knowledgeStorePort = {
				listDomains: vi.fn(async () => ["d1", "d2", "d3", "d4"]),
				searchKnowledge,
			};

			const ports = nodeMcpPorts(sessionUser, localCtx);
			const callCtx = {
				caller: { userId: "user-1", via: "bearer" as const },
				request: new Request("https://node.internal/api/v1/mcp", {
					method: "POST",
				}),
			};
			const res = await ports.reads.knowledge_search(
				{ query: "secret-query", limit: 3 },
				callCtx,
			);
			expect(res.status).toBe(200);
			expect(maxActive).toBe(2);
			const body = res.body as {
				items: Array<{ id: string }>;
				hasMore: boolean;
			};
			// Dedup collapses duplicate `shared-id` across d1/d2 so total unique is 3 (hasMore: false).
			expect(body.items.map((i) => i.id)).toEqual([
				"secret-query",
				"alpha-title",
				"shared-id",
			]);
			expect(body.hasMore).toBe(false);
			expect(logInfo).toHaveBeenCalledTimes(1);
			const [fields, eventName] = logInfo.mock.calls[0];
			expect(eventName).toBe("knowledge.search");
			expect(fields).toMatchObject({
				reqId: "req-search-1",
				routeId: "mcp.knowledge_search",
				domainScoped: false,
				resultCount: 3,
				zeroResults: false,
			});
			expect(JSON.stringify(fields)).not.toContain("secret-query");

			// Validation failure (400) does not emit knowledge.search.
			logInfo.mockReset();
			const bad = await ports.reads.knowledge_search({ query: "" }, callCtx);
			expect(bad.status).toBe(400);
			expect(logInfo).not.toHaveBeenCalled();

			// Missing store (503) does not emit knowledge.search.
			mockContainer.knowledgeStorePort = undefined;
			const unconf = await ports.reads.knowledge_search(
				{ query: "alpha" },
				callCtx,
			);
			expect(unconf.status).toBe(503);
			expect(logInfo).not.toHaveBeenCalled();
		});

		it("feature-detects searchKnowledgeRanked for both scoped and omitted domain", async () => {
			const logInfo = vi.fn();
			const localCtx = {
				reqId: "req-ranked",
				routeId: "mcp",
				log: { info: logInfo, warn: vi.fn() },
			} as unknown as Parameters<typeof nodeMcpPorts>[1];
			const searchKnowledgeRanked = vi.fn(async () => ({
				items: [],
				related: [{ id: "rel-1" }],
				hasMore: false,
			}));
			mockContainer.knowledgeStorePort = { searchKnowledgeRanked };
			const ports = nodeMcpPorts(sessionUser, localCtx);
			const callCtx = {
				caller: { userId: "user-1", via: "bearer" as const },
				request: new Request("https://node.internal/api/v1/mcp", {
					method: "POST",
				}),
			};
			const scoped = await ports.reads.knowledge_search(
				{ domain: "meta", entryTypes: ["rule"], query: "nothing", limit: 5 },
				callCtx,
			);
			expect(scoped).toEqual({
				status: 200,
				body: { items: [], related: [{ id: "rel-1" }], hasMore: false },
			});
			expect(searchKnowledgeRanked).toHaveBeenCalledWith({
				domain: "meta",
				entryTypes: ["rule"],
				query: "nothing",
				limit: 5,
			});
			expect(logInfo.mock.calls[0][0]).toMatchObject({
				domainScoped: true,
				resultCount: 0,
				zeroResults: true,
			});

			// Omitted domain also routes through searchKnowledgeRanked without a `domain` key.
			searchKnowledgeRanked.mockClear();
			logInfo.mockClear();
			await ports.reads.knowledge_search(
				{ query: "cross", limit: 10 },
				callCtx,
			);
			expect(searchKnowledgeRanked).toHaveBeenCalledWith({
				query: "cross",
				limit: 10,
			});
			expect(logInfo.mock.calls[0][0]).toMatchObject({
				domainScoped: false,
				resultCount: 0,
				zeroResults: true,
			});
		});

		it("attaches validated didYouMean fail-open on knowledge_read 404 and skill_read true-404 (not not_a_skill)", async () => {
			const suggestKnowledgeIds = vi
				.fn()
				.mockResolvedValueOnce([
					"agent-contract-design-basis",
					"BAD SLUG!!",
					"knowledge-confidence-policy",
				])
				.mockRejectedValueOnce(new Error("store down"))
				.mockResolvedValueOnce(["node-template-architect"]);
			mockContainer.knowledgeStorePort = { suggestKnowledgeIds };

			mockKnowledgeGet
				.mockResolvedValueOnce(
					NextResponse.json({ error: "not found" }, { status: 404 }),
				)
				.mockResolvedValueOnce(
					NextResponse.json({ error: "not found" }, { status: 404 }),
				)
				.mockResolvedValueOnce(
					NextResponse.json({ entryType: "guide", id: "not-skill" }),
				)
				.mockResolvedValueOnce(
					NextResponse.json({ error: "not found" }, { status: 404 }),
				);

			const ports = nodeMcpPorts(sessionUser, ctx);
			const callCtx = {
				caller: { userId: "user-1", via: "bearer" as const },
				request: new Request("https://node.internal/api/v1/mcp", {
					method: "POST",
				}),
			};

			const k1 = await ports.reads.knowledge_read(
				{ id: "knowledge:agent-contract" },
				callCtx,
			);
			expect(k1).toEqual({
				status: 404,
				body: {
					error: "not found",
					didYouMean: [
						"agent-contract-design-basis",
						"knowledge-confidence-policy",
					],
				},
			});
			expect(suggestKnowledgeIds).toHaveBeenCalledWith("agent-contract", {
				limit: 3,
			});

			// Fail open when suggestKnowledgeIds throws.
			const k2 = await ports.reads.knowledge_read({ id: "missing-2" }, callCtx);
			expect(k2).toEqual({ status: 404, body: { error: "not found" } });

			// not_a_skill does NOT call suggestKnowledgeIds.
			const callsBefore = suggestKnowledgeIds.mock.calls.length;
			const sNot = await ports.reads.skill_read({ id: "not-skill" }, callCtx);
			expect(sNot.body).toMatchObject({ error: "not_a_skill" });
			expect(suggestKnowledgeIds).toHaveBeenCalledTimes(callsBefore);

			// True skill_read 404 attaches didYouMean.
			const s404 = await ports.reads.skill_read(
				{ id: "knowledge:node-template-arch" },
				callCtx,
			);
			expect(s404).toEqual({
				status: 404,
				body: {
					error: "not found",
					didYouMean: ["node-template-architect"],
				},
			});
		});

		it("delegates knowledge_contribution_status directly to handleBatchStatus with stripped headers, signal, and mcp routeId", async () => {
			mockHandleBatchStatus.mockResolvedValueOnce(
				NextResponse.json(
					{
						checkedAt: "2026-12-31T08:00:00.000Z",
						mainCommit: null,
						truncated: false,
						summary: {
							total: 1,
							openClean: 0,
							openConflicted: 0,
							openOther: 0,
							merged: 1,
							closed: 0,
							notFound: 0,
						},
						items: [],
					},
					{ status: 200 },
				),
			);
			const ports = nodeMcpPorts(sessionUser, ctx);
			const controller = new AbortController();
			const callCtx = {
				caller: { userId: "user-1", via: "bearer" as const },
				request: new Request("https://node.internal/api/v1/mcp", {
					method: "POST",
					headers: {
						authorization: "Bearer tok",
						"content-type": "application/json",
						"mcp-session-id": "outer-session",
					},
					signal: controller.signal,
				}),
			};
			const res = await ports.reads.knowledge_contribution_status(
				{ ids: ["contrib-1"], includeOpen: false },
				callCtx,
			);
			expect(res.status).toBe(200);
			expect(mockHandleBatchStatus).toHaveBeenCalledTimes(1);
			const [reqArg, userArg, logArg, reqIdArg, routeIdArg] =
				mockHandleBatchStatus.mock.calls[0];
			expect((reqArg as Request).method).toBe("POST");
			expect((reqArg as Request).url).toBe(
				"https://node.internal/api/v1/knowledge/contributions/status",
			);
			expect((reqArg as Request).headers.get("content-type")).toBe(
				"application/json",
			);
			expect((reqArg as Request).headers.get("authorization")).toBe(
				"Bearer tok",
			);
			expect((reqArg as Request).headers.get("mcp-session-id")).toBeNull();
			expect((reqArg as Request).signal.aborted).toBe(false);
			controller.abort();
			expect((reqArg as Request).signal.aborted).toBe(true);
			expect(await (reqArg as Request).json()).toEqual({
				ids: ["contrib-1"],
				includeOpen: false,
			});
			expect(userArg).toBe(sessionUser);
			expect(logArg).toBe(ctx.log);
			expect(reqIdArg).toBe(ctx.reqId);
			expect(routeIdArg).toBe("mcp.knowledge_contribution_status");
		});
	});
});
