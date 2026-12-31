// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import {
	ContributionConflictError,
	ContributionStateError,
	KnowledgeBusyError,
	KnowledgeWriteOutcomeUnknownError,
} from "@cogni/knowledge-store";
import { beforeEach, describe, expect, it, vi } from "vitest";

const merge = vi.fn();
const list = vi.fn();
const getById = vi.fn();
const warn = vi.fn();

vi.mock("@/bootstrap/container", () => ({
	getContainer: () => ({
		knowledgeContributionService: { merge, list, getById },
		log: { warn },
	}),
}));

import {
	handleGetById,
	handleList,
	handleMerge,
} from "@/app/api/v1/knowledge/contributions/_handlers";

const session = {
	id: "admin-1",
	walletAddress: "0x070075F1389Ae1182aBac722B36CA12285d0c949",
	displayName: null,
} as never;

const mergeReq = () =>
	new Request("http://x/api/v1/knowledge/contributions/c1/merge", {
		method: "POST",
		body: "{}",
	});

describe("knowledge contributions error mapping (bug.0137)", () => {
	beforeEach(() => {
		merge.mockReset();
		list.mockReset();
		getById.mockReset();
		warn.mockReset();
	});

	it("maps KnowledgeBusyError on merge, getById, and list to 503 with code, reason, retryable, and Retry-After: 3", async () => {
		const busy = Object.assign(
			new KnowledgeBusyError(
				"Knowledge writer is busy with another commit; retry in a few seconds",
			),
			{ reason: "lock_contended" },
		);
		merge.mockRejectedValueOnce(busy);
		getById.mockRejectedValueOnce(busy);
		list.mockRejectedValueOnce(busy);

		const responses = [
			await handleMerge(mergeReq(), "c1", session),
			await handleGetById("c1", session),
			await handleList(
				new Request("http://x/api/v1/knowledge/contributions?state=open"),
				session,
			),
		];
		for (const res of responses) {
			expect(res.status).toBe(503);
			expect(res.headers.get("Retry-After")).toBe("3");
			expect(await res.json()).toEqual({
				error:
					"Knowledge writer is busy with another commit; retry in a few seconds",
				code: "KNOWLEDGE_BUSY",
				reason: "lock_contended",
				retryable: true,
			});
		}
	});

	it("maps ContributionConflictError to 409 preserving explicit code or defaulting to CONTRIBUTION_MERGE_CONFLICT", async () => {
		merge.mockRejectedValueOnce(new ContributionConflictError("conflict"));
		const r1 = await handleMerge(mergeReq(), "c1", session);
		expect(r1.status).toBe(409);
		expect(await r1.json()).toEqual({
			error: "conflict",
			code: "CONTRIBUTION_MERGE_CONFLICT",
		});

		merge.mockRejectedValueOnce(
			new ContributionConflictError("head moved", "CONTRIBUTION_HEAD_MOVED"),
		);
		const r2 = await handleMerge(mergeReq(), "c1", session);
		expect(r2.status).toBe(409);
		expect(await r2.json()).toEqual({
			error: "head moved",
			code: "CONTRIBUTION_HEAD_MOVED",
		});
	});

	it("maps ContributionStateError to 409 CONTRIBUTION_INVALID_STATE and outcome unknown to 409", async () => {
		merge.mockRejectedValueOnce(
			new ContributionStateError("contribution c1 is merged"),
		);
		const r1 = await handleMerge(mergeReq(), "c1", session);
		expect(r1.status).toBe(409);
		expect(await r1.json()).toEqual({
			error: "contribution c1 is merged",
			code: "CONTRIBUTION_INVALID_STATE",
		});

		merge.mockRejectedValueOnce(
			new KnowledgeWriteOutcomeUnknownError("op-1", "contrib/c1", "hash-1"),
		);
		const r2 = await handleMerge(mergeReq(), "c1", session);
		expect(r2.status).toBe(409);
		expect(await r2.json()).toMatchObject({
			errorCode: "knowledge_write_outcome_unknown",
			retryable: false,
		});
	});
});
