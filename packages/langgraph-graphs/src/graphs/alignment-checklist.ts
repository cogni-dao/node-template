// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/langgraph-graphs/graphs/alignment-checklist`
 * Purpose: Pure structural validator checking catalog entries against the channel-neutral swarm identity core and LangGraph checklist.
 * Scope: Zero I/O, zero env reads, zero LangChain imports. Inspects catalog metadata and effective prompt text.
 * Invariants:
 *   - PURE_VALIDATOR: No side effects, network calls, or filesystem reads
 *   - PROGRAM_PROMPT_COMPOSITION: Entries with `entry.program` validate `composeCogniPrompt(entry.systemPrompt)`; uncomposed entries validate `entry.systemPrompt` directly
 *   - FAIL_CLOSED_MUTATIONS: Tools outside the read-only suffix pattern count as mutating
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/langgraph-identity-core-design, https://node-template.cognidao.org/knowledge/graph-execution-invariants
 * @public
 */

import type { CatalogEntry } from "../catalog";
import { composeCogniPrompt } from "./cogni/prompts";

const SWARM_IDENTITY_CORE_MARKER = "member of this node's swarm";
const BANNED_GENERIC_PATTERN = /\b(?:helpful(?:\s+ai)?|capable)\s+assistant\b/i;
const GROUNDING_TOKEN_PATTERN = /core__knowledge_read|requiredReads|verify/i;
const READ_ONLY_TOOL_PATTERN =
	/(?:^|_)(?:read|list|query|search|progress|history|contains|get_current_time)$/i;
const CLI_ONLY_LEAK_PHRASES = [
	"gh pr checks",
	"git stash",
	"AGENTS.md",
	"session-cognition.sh",
	"pnpm check",
	"SessionStart",
] as const;
const DYNAMIC_CLOCK_MARKER = "Host-owned current UTC time";
const PROMPT_WALL_WARNING_BYTES = 6_000;
const UTF8_ENCODER = new TextEncoder();

export interface CatalogAlignmentFinding {
	readonly graphId: string;
	readonly check: string;
	readonly severity: "error" | "warning";
	readonly message: string;
}

export interface CatalogAlignmentResult {
	readonly graphId: string;
	readonly ok: boolean;
	readonly findings: readonly CatalogAlignmentFinding[];
}

function isMutatingToolId(toolId: string): boolean {
	return !READ_ONLY_TOOL_PATTERN.test(toolId);
}

/** Validate a single catalog entry against the swarm identity and checklist rules. */
export function validateCatalogEntryAlignment(
	graphId: string,
	entry: CatalogEntry,
): CatalogAlignmentResult {
	const findings: CatalogAlignmentFinding[] = [];
	const effectivePrompt = entry.program
		? composeCogniPrompt(entry.systemPrompt)
		: (entry.systemPrompt ?? "");
	const lowerPrompt = effectivePrompt.toLowerCase();

	if (BANNED_GENERIC_PATTERN.test(effectivePrompt)) {
		findings.push({
			graphId,
			check: "banned_generic_phrasing",
			severity: "error",
			message:
				"Prompt contains generic assistant phrasing (helpful/capable assistant); use SWARM_IDENTITY_CORE instead.",
		});
	}

	if (!effectivePrompt.includes(SWARM_IDENTITY_CORE_MARKER)) {
		findings.push({
			graphId,
			check: "identity_core_missing",
			severity: "error",
			message: `Prompt is missing the swarm identity core marker ("${SWARM_IDENTITY_CORE_MARKER}").`,
		});
	}

	const mutatingTools = entry.toolIds.filter(isMutatingToolId);
	if (mutatingTools.length > 0) {
		if (!entry.principal?.trim()) {
			findings.push({
				graphId,
				check: "principal_required",
				severity: "error",
				message: `Entry declares mutating tool(s) (${mutatingTools.join(", ")}) without a non-empty principal.`,
			});
		}

		const hasEvidence = lowerPrompt.includes("evidence");
		const hasGroundingToken = GROUNDING_TOKEN_PATTERN.test(effectivePrompt);
		if (!hasEvidence || !hasGroundingToken) {
			findings.push({
				graphId,
				check: "grounding_on_writes",
				severity: "error",
				message: `Entry declares mutating tool(s) (${mutatingTools.join(", ")}) without pairing "evidence" and a read/verify token (core__knowledge_read, requiredReads, or verify).`,
			});
		}
	}

	const leakedPhrases = CLI_ONLY_LEAK_PHRASES.filter((phrase) =>
		lowerPrompt.includes(phrase.toLowerCase()),
	);
	if (leakedPhrases.length > 0) {
		findings.push({
			graphId,
			check: "channel_neutrality",
			severity: "error",
			message: `Prompt leaks CLI-only rule(s): ${leakedPhrases.join(", ")}.`,
		});
	}

	if (effectivePrompt.includes(DYNAMIC_CLOCK_MARKER)) {
		findings.push({
			graphId,
			check: "kv_cache_static_prefix",
			severity: "error",
			message: `Static prompt prefix contains dynamic clock text ("${DYNAMIC_CLOCK_MARKER}"); keep clock injection in CogniHostClock.`,
		});
	}

	if (!entry.guidanceId?.trim()) {
		findings.push({
			graphId,
			check: "guidance_id_missing",
			severity: "warning",
			message:
				"Entry omits guidanceId, so the coordinator must treat it as unschedulable.",
		});
	}

	const promptBytes = UTF8_ENCODER.encode(effectivePrompt).length;
	if (promptBytes > PROMPT_WALL_WARNING_BYTES) {
		findings.push({
			graphId,
			check: "prompt_wall_size",
			severity: "warning",
			message: `Effective prompt is ${promptBytes} bytes (warning threshold: ${PROMPT_WALL_WARNING_BYTES} bytes).`,
		});
	}

	return {
		graphId,
		ok: findings.every((finding) => finding.severity !== "error"),
		findings,
	};
}

/** Validate every entry in a catalog and throw with structured error findings if any entry fails. */
export function assertCatalogAlignment(
	catalog: Readonly<Record<string, CatalogEntry>>,
): void {
	const results = Object.entries(catalog).map(([graphId, entry]) =>
		validateCatalogEntryAlignment(graphId, entry),
	);
	const errors = results.flatMap((result) =>
		result.findings.filter((finding) => finding.severity === "error"),
	);
	if (errors.length > 0) {
		const summary = errors
			.map(
				(finding) => `[${finding.graphId}:${finding.check}] ${finding.message}`,
			)
			.join("; ");
		throw new Error(`Catalog alignment check failed: ${summary}`);
	}
}
