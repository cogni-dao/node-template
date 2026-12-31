// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { ContributionMergeHttpError } from "@cogni/knowledge-base-ui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mergeContribution } from "@/app/(app)/knowledge/_api/mergeContribution";

describe("mergeContribution (bug.0137)", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("preserves status, code, reason, retryable, and Retry-After on 503 busy", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue(
				new Response(
					JSON.stringify({
						error:
							"Knowledge writer is busy with another commit; retry in a few seconds",
						code: "KNOWLEDGE_BUSY",
						reason: "lock_contended",
						retryable: true,
					}),
					{
						status: 503,
						headers: {
							"Content-Type": "application/json",
							"Retry-After": "3",
						},
					},
				),
			),
		);

		const err = await mergeContribution("c1").catch((e) => e);
		expect(err).toBeInstanceOf(ContributionMergeHttpError);
		expect(err).toMatchObject({
			status: 503,
			code: "KNOWLEDGE_BUSY",
			reason: "lock_contended",
			retryable: true,
			retryAfterSeconds: 3,
			message:
				"Knowledge writer is busy with another commit; retry in a few seconds",
		});
	});

	it("preserves 409 CONTRIBUTION_MERGE_CONFLICT, errorCode outcome unknown, and state changed", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						error: "Merge conflict with main",
						code: "CONTRIBUTION_MERGE_CONFLICT",
					}),
					{ status: 409, headers: { "Content-Type": "application/json" } },
				),
			)
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						error: "Outcome unknown",
						errorCode: "knowledge_write_outcome_unknown",
						retryable: false,
					}),
					{ status: 409, headers: { "Content-Type": "application/json" } },
				),
			)
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						error: "Already closed",
						code: "CONTRIBUTION_INVALID_STATE",
					}),
					{ status: 409, headers: { "Content-Type": "application/json" } },
				),
			);
		vi.stubGlobal("fetch", fetchMock);

		const conflict = await mergeContribution("c1").catch((e) => e);
		expect(conflict).toMatchObject({
			status: 409,
			code: "CONTRIBUTION_MERGE_CONFLICT",
			retryable: false,
		});

		const unknown = await mergeContribution("c2").catch((e) => e);
		expect(unknown).toMatchObject({
			status: 409,
			code: "knowledge_write_outcome_unknown",
			retryable: false,
		});

		const invalidState = await mergeContribution("c3").catch((e) => e);
		expect(invalidState).toMatchObject({
			status: 409,
			code: "CONTRIBUTION_INVALID_STATE",
			retryable: false,
		});
	});

	it("preserves 401/403 and non-JSON 500 responses with fallback message", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ error: "unauthorized" }), {
					status: 401,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						error: "admin required",
						errorCode: "authz_denied",
					}),
					{ status: 403, headers: { "Content-Type": "application/json" } },
				),
			)
			.mockResolvedValueOnce(new Response("upstream crash", { status: 500 }));
		vi.stubGlobal("fetch", fetchMock);

		expect(await mergeContribution("c1").catch((e) => e)).toMatchObject({
			status: 401,
			message: "unauthorized",
			retryable: false,
		});
		expect(await mergeContribution("c2").catch((e) => e)).toMatchObject({
			status: 403,
			code: "authz_denied",
			message: "admin required",
			retryable: false,
		});
		expect(await mergeContribution("c3").catch((e) => e)).toMatchObject({
			status: 500,
			message: "HTTP 500",
			retryable: false,
		});
	});
});
