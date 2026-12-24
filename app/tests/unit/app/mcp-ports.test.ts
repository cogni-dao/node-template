// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import {
	COGNITION_EXCLUDED_FIELDS,
	projectCognitionEnvelope,
} from "@cogni-dao/node-mcp";
import { describe, expect, it } from "vitest";
import { KnowledgeSearchArgsSchema } from "@/app/api/v1/mcp/_ports";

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
			markdown: "# bundle",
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
			markdown: "# bundle",
			domainPointers: [],
			futureField: "kept",
		});
	});
});
