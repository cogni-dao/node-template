// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/knowledge-base-ui` (contribution merge errors)
 * Purpose: Canonical HTTP error shape, classifier, and conflict-only handoff
 *   prompt for knowledge contribution merge failures.
 * Scope: Pure TypeScript, zero framework or `@cogni/node-contracts` imports.
 * Invariants:
 *   - 503/429/retryable/KNOWLEDGE_BUSY never classify as "conflict" and never
 *     produce "merge conflict" handoff instructions.
 *   - Error code comparisons are case-insensitive (handles wire
 *     `knowledge_write_outcome_unknown` and `KNOWLEDGE_WRITE_OUTCOME_UNKNOWN`).
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-branch-design
 * @public
 */

/** Minimal structural item shape needed to build a merge-conflict AI handoff. */
export interface ContributionMergeHandoffItem {
	readonly contributionId: string;
	readonly branch: string;
	readonly baseCommit: string;
}

export interface ContributionMergeHttpErrorOptions {
	readonly status: number;
	readonly message: string;
	readonly code?: string | undefined;
	readonly reason?: string | undefined;
	readonly retryable?: boolean | undefined;
	readonly retryAfterSeconds?: number | undefined;
}

/** Typed HTTP error preserving merge failure metadata across API -> UI layers. */
export class ContributionMergeHttpError extends Error {
	readonly status: number;
	readonly code?: string;
	readonly reason?: string;
	readonly retryable: boolean;
	readonly retryAfterSeconds?: number;

	constructor(options: ContributionMergeHttpErrorOptions) {
		super(options.message);
		this.name = "ContributionMergeHttpError";
		this.status = options.status;
		if (options.code !== undefined && options.code.trim() !== "") {
			this.code = options.code;
		}
		if (options.reason !== undefined && options.reason.trim() !== "") {
			this.reason = options.reason;
		}
		this.retryable = options.retryable === true;
		if (
			options.retryAfterSeconds !== undefined &&
			Number.isFinite(options.retryAfterSeconds) &&
			options.retryAfterSeconds >= 0
		) {
			this.retryAfterSeconds = options.retryAfterSeconds;
		}
	}
}

/**
 * Parse a `Retry-After` header into whole seconds clamped to `[1, 300]`,
 * matching the bounded retry-after pattern in `epochs/review-errors.ts`.
 */
export function parseRetryAfterSeconds(
	header: string | null | undefined,
): number | undefined {
	if (!header) return undefined;
	const trimmed = header.trim();
	if (/^\d+$/.test(trimmed)) {
		const seconds = Number(trimmed);
		if (!Number.isFinite(seconds)) return undefined;
		return Math.max(1, Math.min(300, seconds));
	}
	const dateMs = Date.parse(trimmed);
	if (Number.isFinite(dateMs)) {
		const deltaSeconds = Math.ceil((dateMs - Date.now()) / 1000);
		return Math.max(1, Math.min(300, deltaSeconds));
	}
	return undefined;
}

export type ContributionMergeErrorKind =
	| "conflict"
	| "outcome_unknown"
	| "state_changed"
	| "retryable"
	| "auth"
	| "error";

interface BaseClassifiedMergeError {
	readonly message: string;
	readonly status?: number | undefined;
	readonly code?: string | undefined;
	readonly reason?: string | undefined;
}

export type ClassifiedContributionMergeError =
	| (BaseClassifiedMergeError & { readonly kind: "conflict" })
	| (BaseClassifiedMergeError & { readonly kind: "outcome_unknown" })
	| (BaseClassifiedMergeError & { readonly kind: "state_changed" })
	| (BaseClassifiedMergeError & {
			readonly kind: "retryable";
			readonly retryAfterSeconds?: number | undefined;
	  })
	| (BaseClassifiedMergeError & {
			readonly kind: "auth";
			readonly authKind: "unauthenticated" | "forbidden";
	  })
	| (BaseClassifiedMergeError & { readonly kind: "error" });

function readOptionalString(
	record: Record<string, unknown>,
	key: string,
): string | undefined {
	const value = record[key];
	return typeof value === "string" && value.trim() !== ""
		? value.trim()
		: undefined;
}

function readOptionalNumber(
	record: Record<string, unknown>,
	key: string,
): number | undefined {
	const value = record[key];
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
}

function extractMergeErrorFields(error: unknown): {
	readonly message: string;
	readonly status?: number | undefined;
	readonly code?: string | undefined;
	readonly reason?: string | undefined;
	readonly retryable: boolean;
	readonly retryAfterSeconds?: number | undefined;
} {
	if (error && typeof error === "object") {
		const record = error as Record<string, unknown>;
		const message =
			error instanceof Error && error.message.trim() !== ""
				? error.message
				: (readOptionalString(record, "message") ??
					readOptionalString(record, "error") ??
					"Failed to merge contribution.");
		const status = readOptionalNumber(record, "status");
		const code =
			readOptionalString(record, "code") ??
			readOptionalString(record, "errorCode");
		const reason = readOptionalString(record, "reason");
		const retryable = record.retryable === true;
		const retryAfterSeconds = readOptionalNumber(record, "retryAfterSeconds");
		return {
			message,
			...(status !== undefined ? { status } : {}),
			...(code !== undefined ? { code } : {}),
			...(reason !== undefined ? { reason } : {}),
			retryable,
			...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
		};
	}
	if (typeof error === "string" && error.trim() !== "") {
		return { message: error, retryable: false };
	}
	return { message: "Failed to merge contribution.", retryable: false };
}

/**
 * Classify a contribution merge failure into one of six recovery states.
 * Precedence: auth -> retryable -> 409 specific codes (outcome_unknown,
 * state_changed, error, conflict, safe legacy bare-409) -> error.
 */
export function classifyContributionMergeError(
	error: unknown,
): ClassifiedContributionMergeError {
	const fields = extractMergeErrorFields(error);
	const upperCode = fields.code?.toUpperCase();
	const base: BaseClassifiedMergeError = {
		message: fields.message,
		...(fields.status !== undefined ? { status: fields.status } : {}),
		...(fields.code !== undefined ? { code: fields.code } : {}),
		...(fields.reason !== undefined ? { reason: fields.reason } : {}),
	};

	if (fields.status === 401 || fields.status === 403) {
		return {
			...base,
			kind: "auth",
			authKind: fields.status === 401 ? "unauthenticated" : "forbidden",
		};
	}

	if (
		fields.status === 503 ||
		fields.status === 429 ||
		fields.retryable ||
		upperCode === "KNOWLEDGE_BUSY"
	) {
		return {
			...base,
			kind: "retryable",
			...(fields.retryAfterSeconds !== undefined
				? { retryAfterSeconds: fields.retryAfterSeconds }
				: {}),
		};
	}

	if (fields.status === 409) {
		if (upperCode === "KNOWLEDGE_WRITE_OUTCOME_UNKNOWN") {
			return { ...base, kind: "outcome_unknown" };
		}
		if (
			upperCode === "CONTRIBUTION_INVALID_STATE" ||
			upperCode === "CONTRIBUTION_HEAD_MOVED"
		) {
			return { ...base, kind: "state_changed" };
		}
		if (upperCode === "CONTRIBUTION_MERGE_FAILED") {
			return { ...base, kind: "error" };
		}
		if (
			upperCode === "CONTRIBUTION_MERGE_CONFLICT" ||
			upperCode === "KNOWLEDGE_WRITE_CONFLICT"
		) {
			return { ...base, kind: "conflict" };
		}
		// Legacy bare 409 without a machine code: only treat as conflict when the
		// text describes a conflict and does not describe state/head/unknown issues.
		if (
			!upperCode &&
			/conflict/i.test(fields.message) &&
			!/state|moved|already|closed|merged|outcome|unknown/i.test(fields.message)
		) {
			return { ...base, kind: "conflict" };
		}
		return { ...base, kind: "error" };
	}

	return { ...base, kind: "error" };
}

/**
 * Build the paste-ready AI contributor prompt for a genuine 409 merge conflict.
 * Never call this for 503/busy, outcome_unknown, state_changed, auth, or generic errors.
 */
export function buildMergeConflictHandoff(
	item: ContributionMergeHandoffItem,
	reason: string,
): string {
	return [
		"Your knowledge contribution can't be merged into main — merge conflict.",
		"",
		`contribution: ${item.contributionId}`,
		`branch: ${item.branch}`,
		`base: ${item.baseCommit}`,
		`problem: ${reason}`,
		"",
		"Fix: start a new contribution from the current main, re-apply these entries, then resubmit. Don't reuse the stale branch.",
	].join("\n");
}
