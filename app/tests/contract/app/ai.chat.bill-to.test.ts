// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/contract/app/ai.chat.bill-to`
 * Purpose: Contract tests proving POST /api/v1/ai/chat forwards `billTo` to `completionStream` and maps `OrgAccountError` via `billToRefusalHttp` (403/503, never 500).
 * Scope: Route handler with mocked container, session, completion facade, and model catalog.
 * Side-effects: none
 */

import { OrgAccountError } from "@cogni/agent-grants/org-accounts";
import { TEST_SESSION_USER_1 } from "@tests/_fakes/ids";
import { testApiHandler } from "next-test-api-route-handler";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as appHandler from "@/app/api/v1/ai/chat/route";

vi.mock("@/bootstrap/container", () => ({
	getContainer: vi.fn(() => ({
		log: {
			child: vi.fn(() => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn() })),
			info: vi.fn(),
			error: vi.fn(),
			warn: vi.fn(),
		},
		clock: { now: vi.fn(() => new Date("2026-01-01T00:00:00Z")) },
		config: { unhandledErrorPolicy: "rethrow" },
		threadPersistenceForUser: vi.fn(() => ({
			loadThread: vi.fn().mockResolvedValue([]),
			saveThread: vi.fn().mockResolvedValue(undefined),
			softDelete: vi.fn().mockResolvedValue(undefined),
			listThreads: vi.fn().mockResolvedValue([]),
		})),
	})),
	resolveAiDeps: vi.fn(),
}));

vi.mock("@/app/_lib/auth/session", () => ({ getSessionUser: vi.fn() }));
vi.mock("@/app/_facades/ai/completion.server", () => ({
	completion: vi.fn(),
	completionStream: vi.fn(),
}));
vi.mock("@/shared/ai/model-catalog.server", () => ({
	isModelAllowed: vi.fn(),
	getDefaults: vi.fn(),
	isModelFree: vi.fn(),
}));
vi.mock("@/shared/env", () => ({
	serverEnv: () => ({ AUTH_SECRET: "test-auth-secret-at-least-32-characters" }),
}));

import { completionStream } from "@/app/_facades/ai/completion.server";
import { getSessionUser } from "@/app/_lib/auth/session";
import {
	getDefaults,
	isModelAllowed,
	isModelFree,
} from "@/shared/ai/model-catalog.server";

const BILL_TO_ID = "30000000-0000-4000-8000-000000000003";

describe("POST /api/v1/ai/chat - billTo forwarding and billToRefusalHttp", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		vi.mocked(getSessionUser).mockResolvedValue(TEST_SESSION_USER_1);
		vi.mocked(isModelAllowed).mockResolvedValue(true);
		vi.mocked(getDefaults).mockResolvedValue({
			defaultPreferredModelId: "gpt-4o-mini",
			defaultFreeModelId: "free-model",
		});
		vi.mocked(isModelFree).mockResolvedValue(false);
	});

	it("forwards billTo as billToAccountId into completionStream", async () => {
		vi.mocked(completionStream).mockResolvedValue({
			stream: (async function* () {
				yield { type: "text_delta" as const, delta: "ok" };
			})(),
			final: Promise.resolve({
				ok: true as const,
				requestId: "req-1",
				usage: { promptTokens: 1, completionTokens: 1 },
				finishReason: "stop",
			}),
			runId: "run-1",
			workflowId: "wf-1",
		});

		await testApiHandler({
			appHandler,
			test: async ({ fetch }) => {
				const res = await fetch({
					method: "POST",
					body: JSON.stringify({
						message: "Hello",
						modelRef: { providerKey: "platform", modelId: "gpt-4o-mini" },
						graphName: "langgraph:cogni",
						billTo: BILL_TO_ID,
					}),
				});
				expect(res.status).toBe(200);
				expect(vi.mocked(completionStream)).toHaveBeenCalledWith(
					expect.objectContaining({ billToAccountId: BILL_TO_ID }),
					expect.anything(),
				);
			},
		});
	});

	it.each([
		{
			code: "org_suspended" as const,
			reason: "chargeback",
			expectedStatus: 403,
			expectedBody: { error: "org_suspended", reason: "chargeback" },
		},
		{
			code: "org_disconnected" as const,
			reason: "disconnected",
			expectedStatus: 403,
			expectedBody: { error: "org_disconnected", reason: "disconnected" },
		},
		{
			code: "not_allowed" as const,
			reason: "denied",
			expectedStatus: 403,
			expectedBody: { error: "bill_to_not_allowed" },
		},
		{
			code: "statement_unavailable" as const,
			reason: "timeout",
			expectedStatus: 503,
			expectedBody: { error: "statement_unavailable" },
		},
	])(
		"maps OrgAccountError($code) via billToRefusalHttp to $expectedStatus, never 500",
		async ({ code, reason, expectedStatus, expectedBody }) => {
			vi.mocked(completionStream).mockRejectedValue(
				new OrgAccountError(code, reason),
			);

			await testApiHandler({
				appHandler,
				test: async ({ fetch }) => {
					const res = await fetch({
						method: "POST",
						body: JSON.stringify({
							message: "Hello",
							modelRef: { providerKey: "platform", modelId: "gpt-4o-mini" },
							graphName: "langgraph:cogni",
							billTo: BILL_TO_ID,
						}),
					});
					expect(res.status).toBe(expectedStatus);
					expect(await res.json()).toEqual(expectedBody);
				},
			});
		},
	);
});
