// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/langgraph-graphs/tests/graphs/alignment-checklist`
 * Purpose: Deterministic tier-1 proof for SWARM_IDENTITY_CORE, prompt KV-cache prefix order, and catalog checklist validation.
 */

import { describe, expect, it } from "vitest";
import { type CatalogEntry, NODE_LANGGRAPH_CATALOG } from "../../src/catalog";
import {
	assertCatalogAlignment,
	validateCatalogEntryAlignment,
} from "../../src/graphs/alignment-checklist";
import {
	COGNI_SYSTEM_PROMPT,
	composeCogniPrompt,
	hostClockPrompt,
	SWARM_IDENTITY_CORE,
} from "../../src/graphs/cogni/prompts";

const stubFactory = (() => {
	throw new Error("not invoked in structural validator tests");
}) as unknown as CatalogEntry["graphFactory"];

function makeEntry(overrides: Partial<CatalogEntry> = {}): CatalogEntry {
	return {
		displayName: "Test Graph",
		description: "Structural test graph entry",
		guidanceId: "graph-test",
		principal: "node-ai",
		toolIds: ["core__knowledge_read"],
		graphFactory: stubFactory,
		systemPrompt: SWARM_IDENTITY_CORE,
		...overrides,
	};
}

describe("SWARM_IDENTITY_CORE and prompt composition", () => {
	it("replaces generic assistant phrasing and keeps retry guard without CLI-only rules", () => {
		expect(SWARM_IDENTITY_CORE).toContain("member of this node's swarm");
		expect(COGNI_SYSTEM_PROMPT).toContain(SWARM_IDENTITY_CORE);
		expect(COGNI_SYSTEM_PROMPT).not.toMatch(/capable assistant/i);
		expect(COGNI_SYSTEM_PROMPT).not.toContain(
			"Answer ordinary questions directly",
		);
		expect(COGNI_SYSTEM_PROMPT).toContain(
			"Do not repeat an unchanged failed operation.",
		);
		expect(COGNI_SYSTEM_PROMPT).not.toMatch(
			/gh pr checks|git stash|AGENTS\.md|session-cognition\.sh|pnpm check|SessionStart/i,
		);
	});

	it("keeps stable prefix before Host-owned mission and omits dynamic UTC clock", () => {
		const instructions = "Program-specific instructions.";
		const composed = composeCogniPrompt(instructions, {
			sourceRef: "node:mission",
			content: "Serve the DAO mission.",
		});
		const coreIndex = composed.indexOf(COGNI_SYSTEM_PROMPT);
		const instructionsIndex = composed.indexOf(instructions);
		const missionIndex = composed.indexOf("Host-owned mission (node:mission):");
		expect(coreIndex).toBe(0);
		expect(instructionsIndex).toBeGreaterThan(coreIndex);
		expect(missionIndex).toBeGreaterThan(instructionsIndex);
		expect(composed).not.toContain("Host-owned current UTC time");
		expect(hostClockPrompt("2026-12-27T00:00:00.000Z")).toContain(
			"Host-owned current UTC time: 2026-12-27T00:00:00.000Z",
		);
	});
});

describe("catalog alignment checklist validator", () => {
	it("accepts NODE_LANGGRAPH_CATALOG with zero errors", () => {
		expect(() => assertCatalogAlignment(NODE_LANGGRAPH_CATALOG)).not.toThrow();
		const closeout = validateCatalogEntryAlignment(
			"work-closeout",
			NODE_LANGGRAPH_CATALOG["work-closeout"],
		);
		expect(closeout.ok).toBe(true);
		expect(
			closeout.findings.some(
				(finding) =>
					finding.check === "guidance_id_missing" &&
					finding.severity === "warning",
			),
		).toBe(true);
	});

	it("rejects generic helpful/capable assistant phrasing", () => {
		const helpful = validateCatalogEntryAlignment(
			"bad-helpful",
			makeEntry({
				program: "cogni",
				systemPrompt: "You are a helpful AI assistant.",
			}),
		);
		const capable = validateCatalogEntryAlignment(
			"bad-capable",
			makeEntry({
				systemPrompt: `${SWARM_IDENTITY_CORE}\nYou are a capable assistant.`,
			}),
		);
		expect(helpful.ok).toBe(false);
		expect(
			helpful.findings.some((f) => f.check === "banned_generic_phrasing"),
		).toBe(true);
		expect(capable.ok).toBe(false);
		expect(
			capable.findings.some((f) => f.check === "banned_generic_phrasing"),
		).toBe(true);
	});

	it("rejects uncomposed entries missing SWARM_IDENTITY_CORE", () => {
		const result = validateCatalogEntryAlignment(
			"uncomposed",
			makeEntry({
				systemPrompt: "Handle incoming work carefully.",
			}),
		);
		expect(result.ok).toBe(false);
		expect(
			result.findings.some((f) => f.check === "identity_core_missing"),
		).toBe(true);
	});

	it("rejects ungrounded write-capable uncomposed entries and missing principal", () => {
		const ungrounded = validateCatalogEntryAlignment(
			"ungrounded-writer",
			makeEntry({
				toolIds: ["core__work_item_update"],
				systemPrompt: `${SWARM_IDENTITY_CORE}\nUpdate work items right away.`,
			}),
		);
		expect(ungrounded.ok).toBe(false);
		expect(
			ungrounded.findings.some((f) => f.check === "grounding_on_writes"),
		).toBe(true);

		const noPrincipal = validateCatalogEntryAlignment(
			"no-principal-writer",
			makeEntry({
				principal: undefined,
				toolIds: ["core__knowledge_write"],
				systemPrompt: `${SWARM_IDENTITY_CORE}\nVerify evidence with core__knowledge_read before writes.`,
			}),
		);
		expect(noPrincipal.ok).toBe(false);
		expect(
			noPrincipal.findings.some((f) => f.check === "principal_required"),
		).toBe(true);
		expect(
			noPrincipal.findings.some((f) => f.check === "grounding_on_writes"),
		).toBe(false);
	});

	it("rejects CLI-only leakage and static clock strings, and warns on oversized prompts", () => {
		const cliLeak = validateCatalogEntryAlignment(
			"cli-leak",
			makeEntry({
				systemPrompt: `${SWARM_IDENTITY_CORE}\nCheck gh pr checks and avoid git stash; read AGENTS.md and session-cognition.sh.`,
			}),
		);
		expect(cliLeak.ok).toBe(false);
		expect(cliLeak.findings.some((f) => f.check === "channel_neutrality")).toBe(
			true,
		);

		const staticClock = validateCatalogEntryAlignment(
			"static-clock",
			makeEntry({
				systemPrompt: `${SWARM_IDENTITY_CORE}\nHost-owned current UTC time: 2026-01-01T00:00:00.000Z`,
			}),
		);
		expect(staticClock.ok).toBe(false);
		expect(
			staticClock.findings.some((f) => f.check === "kv_cache_static_prefix"),
		).toBe(true);

		const oversized = validateCatalogEntryAlignment(
			"oversized",
			makeEntry({
				systemPrompt: `${SWARM_IDENTITY_CORE}\n${"x".repeat(6_100)}`,
			}),
		);
		expect(oversized.ok).toBe(true);
		expect(
			oversized.findings.some(
				(f) => f.check === "prompt_wall_size" && f.severity === "warning",
			),
		).toBe(true);

		expect(() =>
			assertCatalogAlignment({
				"cli-leak": makeEntry({ systemPrompt: "gh pr checks" }),
			}),
		).toThrow(/\[cli-leak:identity_core_missing\]/);
	});
});
