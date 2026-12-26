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
const mockHandleWorkItemCreate = vi.fn();

vi.mock("@/app/api/v1/knowledge/[id]/route", () => ({
	GET: (...args: unknown[]) => mockKnowledgeGet(...args),
}));

vi.mock("@cogni/work-items", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@cogni/work-items")>();
	return {
		...actual,
		handleWorkItemCreate: (...args: unknown[]) =>
			mockHandleWorkItemCreate(...args),
	};
});

import { hasAgentContract as appHasAgentContract } from "@/app/api/v1/cognition/_bundle";
import {
	KnowledgeSearchArgsSchema,
	nodeMcpPorts,
} from "@/app/api/v1/mcp/_ports";
import { DELETE, GET } from "@/app/api/v1/mcp/route";

describe("MCP host ports", () => {
	it("KnowledgeSearchArgsSchema defaults limit to 20 and rejects 0 or >20", () => {
		const def = KnowledgeSearchArgsSchema.safeParse({
			domain: "meta",
			query: "review",
		});
		expect(def.success).toBe(true);
		if (def.success) expect(def.data.limit).toBe(20);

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
	});
});
