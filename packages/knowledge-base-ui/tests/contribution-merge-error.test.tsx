// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * @vitest-environment jsdom
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	buildMergeConflictHandoff,
	ContributionMergeErrorAlert,
	ContributionMergeHttpError,
	ContributionMergeRowError,
	CopyForAiButton,
	classifyContributionMergeError,
	parseRetryAfterSeconds,
} from "../src/index.js";

afterEach(cleanup);

const ITEM = {
	contributionId: "contrib-poly-test-1234",
	branch: "contrib/poly-test-1234",
	baseCommit: "abc123def456",
};

describe("classifyContributionMergeError", () => {
	it("classifies real 409 merge conflicts and preserves conflict-only handoff", () => {
		const err = new ContributionMergeHttpError({
			status: 409,
			code: "CONTRIBUTION_MERGE_CONFLICT",
			message: "Merge conflict with main.",
		});
		expect(classifyContributionMergeError(err)).toEqual({
			kind: "conflict",
			status: 409,
			code: "CONTRIBUTION_MERGE_CONFLICT",
			message: "Merge conflict with main.",
		});
		expect(
			buildMergeConflictHandoff(ITEM, "Merge conflict with main."),
		).toContain("merge conflict");
	});

	it("classifies 409 KNOWLEDGE_WRITE_OUTCOME_UNKNOWN case-insensitively as outcome_unknown", () => {
		for (const code of [
			"knowledge_write_outcome_unknown",
			"KNOWLEDGE_WRITE_OUTCOME_UNKNOWN",
		]) {
			const result = classifyContributionMergeError({
				status: 409,
				errorCode: code,
				message: "Inspect main and branch.",
			});
			expect(result.kind).toBe("outcome_unknown");
		}
	});

	it("classifies 409 CONTRIBUTION_INVALID_STATE and CONTRIBUTION_HEAD_MOVED as state_changed", () => {
		for (const code of [
			"CONTRIBUTION_INVALID_STATE",
			"CONTRIBUTION_HEAD_MOVED",
		]) {
			expect(
				classifyContributionMergeError({
					status: 409,
					code,
					message: "Contribution changed.",
				}).kind,
			).toBe("state_changed");
		}
	});

	it("classifies 409 CONTRIBUTION_MERGE_FAILED and bare ambiguous 409 as error, safe bare conflict as conflict", () => {
		expect(
			classifyContributionMergeError({
				status: 409,
				code: "CONTRIBUTION_MERGE_FAILED",
				message: "dolt_merge failed",
			}).kind,
		).toBe("error");
		expect(
			classifyContributionMergeError({
				status: 409,
				message: "contribution is already merged",
			}).kind,
		).toBe("error");
		expect(
			classifyContributionMergeError({
				status: 409,
				message: "Merge conflict with main.",
			}).kind,
		).toBe("conflict");
	});

	it("classifies 503, 429, retryable: true, and KNOWLEDGE_BUSY as retryable — NEVER conflict", () => {
		const busy = new ContributionMergeHttpError({
			status: 503,
			code: "KNOWLEDGE_BUSY",
			reason: "lock_contended",
			retryable: true,
			retryAfterSeconds: 3,
			message:
				"Knowledge writer is busy with another commit; retry in a few seconds",
		});
		const classified = classifyContributionMergeError(busy);
		expect(classified).toMatchObject({
			kind: "retryable",
			status: 503,
			code: "KNOWLEDGE_BUSY",
			reason: "lock_contended",
			retryAfterSeconds: 3,
		});
		expect(classified.kind).not.toBe("conflict");
		expect(
			classifyContributionMergeError({ status: 429, message: "slow down" })
				.kind,
		).toBe("retryable");
		expect(
			classifyContributionMergeError({
				status: 500,
				retryable: true,
				message: "retry",
			}).kind,
		).toBe("retryable");
		expect(
			classifyContributionMergeError({
				code: "KNOWLEDGE_BUSY",
				message: "busy",
			}).kind,
		).toBe("retryable");
	});

	it("classifies 401/403 as auth and all other errors as error", () => {
		expect(
			classifyContributionMergeError({ status: 401, message: "unauthorized" }),
		).toMatchObject({ kind: "auth", authKind: "unauthenticated" });
		expect(
			classifyContributionMergeError({ status: 403, message: "forbidden" }),
		).toMatchObject({ kind: "auth", authKind: "forbidden" });
		expect(
			classifyContributionMergeError(new Error("network down")),
		).toMatchObject({ kind: "error", message: "network down" });
		expect(parseRetryAfterSeconds("3")).toBe(3);
		expect(parseRetryAfterSeconds("999")).toBe(300);
		expect(parseRetryAfterSeconds("invalid")).toBeUndefined();
	});
});

describe("contribution merge error UI", () => {
	it("503 shows Hub temporarily busy + branch intact + Retry merge and NEVER Conflict or Copy for AI", () => {
		const onRetry = vi.fn();
		const busy = new ContributionMergeHttpError({
			status: 503,
			code: "KNOWLEDGE_BUSY",
			reason: "lock_contended",
			retryable: true,
			retryAfterSeconds: 3,
			message:
				"Knowledge writer is busy with another commit; retry in a few seconds",
		});

		const { rerender } = render(
			<ContributionMergeErrorAlert
				item={ITEM}
				error={busy}
				onRetry={onRetry}
			/>,
		);
		expect(screen.getByText("Hub temporarily busy")).toBeTruthy();
		expect(screen.getByText(/branch is intact/i)).toBeTruthy();
		expect(screen.queryByText(/conflict/i)).toBeNull();
		expect(screen.queryByText(/Copy for AI/i)).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Retry merge" }));
		expect(onRetry).toHaveBeenCalledTimes(1);

		rerender(
			<ContributionMergeRowError item={ITEM} error={busy} onRetry={onRetry} />,
		);
		expect(screen.getByText("Hub temporarily busy")).toBeTruthy();
		expect(screen.queryByText(/conflict/i)).toBeNull();
		expect(screen.queryByText(/Copy for AI/i)).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Retry merge" }));
		expect(onRetry).toHaveBeenCalledTimes(2);
	});

	it("409 real conflict shows Conflict and Copy for AI", () => {
		const conflict = new ContributionMergeHttpError({
			status: 409,
			code: "CONTRIBUTION_MERGE_CONFLICT",
			message: "Merge conflict with main.",
		});
		render(<ContributionMergeRowError item={ITEM} error={conflict} />);
		expect(screen.getByText("Conflict")).toBeTruthy();
		expect(
			screen.getByRole("button", {
				name: "Copy a fix message for your AI contributor",
			}),
		).toBeTruthy();
	});

	it("outcome_unknown and state_changed offer Refresh inbox and never Retry merge or Copy for AI", () => {
		const onRefresh = vi.fn();
		const { rerender } = render(
			<ContributionMergeErrorAlert
				item={ITEM}
				error={{
					status: 409,
					errorCode: "knowledge_write_outcome_unknown",
					message: "Inspect main.",
				}}
				onRefresh={onRefresh}
			/>,
		);
		expect(
			screen.getByText(
				"Merge outcome uncertain — refresh inbox before retrying",
			),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Retry merge" })).toBeNull();
		expect(screen.queryByText(/Copy for AI/i)).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Refresh inbox" }));
		expect(onRefresh).toHaveBeenCalledTimes(1);

		rerender(
			<ContributionMergeErrorAlert
				item={ITEM}
				error={{
					status: 409,
					code: "CONTRIBUTION_INVALID_STATE",
					message: "Already merged.",
				}}
				onRefresh={onRefresh}
			/>,
		);
		expect(
			screen.getByText("Contribution state changed — refresh inbox"),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Retry merge" })).toBeNull();
	});

	it("auth and generic errors render exact titles and copy button uses min-h-8", () => {
		const onRetry = vi.fn();
		const { rerender } = render(
			<ContributionMergeErrorAlert
				item={ITEM}
				error={{ status: 403, message: "Admin only." }}
			/>,
		);
		expect(screen.getByText("Admin permission required")).toBeTruthy();

		rerender(
			<ContributionMergeErrorAlert
				item={ITEM}
				error={{ status: 500, message: "Boom." }}
				onRetry={onRetry}
			/>,
		);
		expect(screen.getByText("Couldn't merge (HTTP 500)")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Retry merge" })).toBeTruthy();

		rerender(<CopyForAiButton item={ITEM} reason="Conflict." />);
		expect(
			screen.getByRole("button", {
				name: "Copy a fix message for your AI contributor",
			}).className,
		).toContain("min-h-8");
	});
});
