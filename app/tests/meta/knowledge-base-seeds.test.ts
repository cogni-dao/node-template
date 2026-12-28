// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/meta/knowledge-base-seeds`
 * Purpose: Guard the universal, node-neutral knowledge bootstrap.
 * Scope: Static seed values only; no database writes or network calls.
 * Invariants: UNIVERSAL_DOMAINS_ONLY, SOVEREIGN_ORIENTATION_HANDOFF, SHARED_AGENT_CONTRACT.
 * Side-effects: none
 * @public
 */

import {
	GOALS_BOOTSTRAP_INSTRUCTION,
	selectGoverningIndex,
} from "@cogni/knowledge-store";
import { describe, expect, it } from "vitest";
import { renderBundleMarkdown } from "@/app/api/v1/cognition/_bundle";
import { BASE_KNOWLEDGE_SEEDS } from "../../../packages/knowledge-base/src/seeds/base";
import { BASE_DOMAIN_SEEDS } from "../../../packages/knowledge-base/src/seeds/domains";

describe("knowledge base seeds", () => {
	it("ships only the universal domain baseline", () => {
		const domainIds = BASE_DOMAIN_SEEDS.map(({ id }) => id);
		expect(domainIds).toEqual(["meta", "mission", "strategy"]);
		expect(domainIds).not.toEqual(
			expect.arrayContaining([
				"prediction-market",
				"infrastructure",
				"governance",
				"reservations",
			]),
		);
		expect(
			BASE_KNOWLEDGE_SEEDS.every(({ domain }) => domainIds.includes(domain)),
		).toBe(true);
	});

	it("hands the generic starter to one sovereign node", () => {
		const orientation = BASE_KNOWLEDGE_SEEDS.find(
			({ id }) => id === "cogni-agent-orientation",
		);
		expect(orientation?.domain).toBe("meta");
		expect(orientation?.entryType).toBe("guide");
		expect(orientation?.content).toContain(
			"Align once with this node's human CEO",
		);
		expect(orientation?.content).toContain(
			"Persist the CEO-approved strings byte-for-byte",
		);
		expect(orientation?.content).toContain("`<slug>-agent-orientation`");
		expect(orientation?.content).toContain("this node's own Dolt hub");
		expect(orientation?.content).toContain(
			"`https://<node-slug>.cognidao.org/work/items/{id}`",
		);
		expect(orientation?.content).toContain(
			"operator node alone uses the apex `https://cognidao.org/work/items/{id}`",
		);
		expect(orientation?.content).toContain(
			"Never copy another node's mission or node-specific contract",
		);
		expect(orientation?.content).toContain("agent-identity-grill");
	});

	it("preserves the shared five-rule agent contract without retired status-contract", () => {
		const content = BASE_KNOWLEDGE_SEEDS.find(
			({ id }) => id === "cogni-agent-orientation",
		)?.content;
		expect(content).toContain("<agent-contract>");
		expect(content).toContain("1. **Ground decisions in knowledge.**");
		expect(content).toContain("5. **Improve the shared knowledge.**");
		expect(content).toContain("End the reply with `Following:`");
		expect(content).toContain("</agent-contract>");
		expect(content).not.toContain("<status-contract");
		expect(content).not.toContain("<process-contract");
		expect(content).not.toContain("status-contract");
	});

	it("preserves complete starter orientation and contract beside canonical governing discovery", () => {
		const orientation = BASE_KNOWLEDGE_SEEDS.find(
			({ id }) => id === "cogni-agent-orientation",
		);
		expect(orientation).toBeDefined();
		const markdown = renderBundleMarkdown({
			node: "00000000-0000-0000-0000-000000000000",
			name: "new-node",
			mission: "A newly formed sovereign Cogni node.",
			generatedAt: "2026-10-05T00:00:00.000Z",
			origin: "https://new-node.cognidao.org",
			buildSha: "0".repeat(40),
			skillsIndex: [],
			governingIndex: selectGoverningIndex(BASE_KNOWLEDGE_SEEDS, []),
			domainPointers: BASE_DOMAIN_SEEDS.map((domain) => ({
				domain: domain.id,
				entryCount: 0,
				description: domain.description ?? "",
			})),
			orientation: {
				id: orientation?.id ?? "cogni-agent-orientation",
				content: orientation?.content ?? "",
			},
			// NODES_BOOT_EMPTY: a fresh node has no approved goals.
			goals: { status: "ok", goals: [] },
		});
		// A fresh node's bundle carries the zero-goal bootstrap instruction (story.5101).
		expect(markdown).toContain(`## Goals\n\n${GOALS_BOOTSTRAP_INSTRUCTION}`);
		// Both SessionStart channels are uncapped (story.5070), so the starter
		// orientation must render WHOLE — never clipped to a byte ceiling.
		expect(markdown).toContain(orientation?.content ?? "");
		expect(markdown).toContain("</agent-contract>");
	});
});
