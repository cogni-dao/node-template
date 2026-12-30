// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { InsufficientCreditsPortError } from "@/ports";

const mocks = vi.hoisted(() => ({
	chatCompletion: vi.fn(),
	chatCompletionStream: vi.fn(),
	log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/bootstrap/http", () => ({
	wrapRouteHandlerWithLogging:
		(
			_o: unknown,
			handler: (
				ctx: unknown,
				request: Request,
				user: unknown,
				context: unknown,
			) => Promise<Response>,
		) =>
		(request: Request, context?: unknown) =>
			handler(
				{ log: mocks.log, reqId: "req-1" },
				request,
				{ id: "user-1", via: "session" },
				context,
			),
}));

vi.mock("@/app/_lib/auth/session", () => ({
	getSessionUser: vi.fn(async () => ({ id: "user-1", via: "session" })),
}));

vi.mock("@/app/_facades/ai/completion.server", () => ({
	chatCompletion: mocks.chatCompletion,
	chatCompletionStream: mocks.chatCompletionStream,
	CompletionIdempotencyConflictError: class extends Error {},
	toOpenAiFinishReason: (r: string) => r,
}));

import { POST } from "@/app/api/v1/chat/completions/route";

const makeReq = (stream: boolean) =>
	new NextRequest("http://localhost:3000/api/v1/chat/completions", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			model: "openai/gpt-4o-mini",
			messages: [{ role: "user", content: "hi" }],
			stream,
		}),
	});

beforeEach(() => {
	vi.clearAllMocks();
});

describe("POST /api/v1/chat/completions pre-dispatch InsufficientCreditsPortError", () => {
	it("maps non-streaming InsufficientCreditsPortError to 429 insufficient_quota", async () => {
		mocks.chatCompletion.mockRejectedValueOnce(
			new InsufficientCreditsPortError(10, 0),
		);
		const res = await POST(makeReq(false));
		expect(res.status).toBe(429);
		expect(await res.json()).toEqual({
			error: {
				message:
					"You exceeded your current quota. Please check your plan and billing details.",
				type: "insufficient_quota",
				param: null,
				code: "insufficient_quota",
			},
		});
	});

	it("maps streaming InsufficientCreditsPortError to 429 insufficient_quota", async () => {
		mocks.chatCompletionStream.mockRejectedValueOnce(
			new InsufficientCreditsPortError(10, 0),
		);
		const res = await POST(makeReq(true));
		expect(res.status).toBe(429);
		expect(await res.json()).toEqual({
			error: {
				message:
					"You exceeded your current quota. Please check your plan and billing details.",
				type: "insufficient_quota",
				param: null,
				code: "insufficient_quota",
			},
		});
	});
});
