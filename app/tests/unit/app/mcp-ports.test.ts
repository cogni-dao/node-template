// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import {
	COGNITION_EXCLUDED_FIELDS,
	hasAgentContract as mcpHasAgentContract,
	projectCognitionEnvelope,
} from "@cogni-dao/node-mcp";
import { describe, expect, it } from "vitest";
import { hasAgentContract as appHasAgentContract } from "@/app/api/v1/cognition/_bundle";
import { KnowledgeSearchArgsSchema } from "@/app/api/v1/mcp/_ports";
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
			"<agent-contract>\n1. Ground decisions.\n</agent-contract>",
			'<agent-contract v="1">Rule</agent-contract>',
		]) {
			expect(appHasAgentContract(sample), sample).toBe(
				mcpHasAgentContract(sample),
			);
		}
	});

	it("standalone GET and DELETE /api/v1/mcp return 405, Allow: POST, and x-request-id without auth", async () => {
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
		}
	});
});
