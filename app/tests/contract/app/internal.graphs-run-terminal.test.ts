// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/contract/app/internal.graphs-run-terminal`
 * Purpose: Prove failed terminal publication finalizes the accepted execution as failed.
 * Scope: Internal graph-run route with mocked executor, persistence, stream, and idempotency ports.
 * Invariants: rejected done publication cannot produce a successful execution record.
 * Side-effects: none
 * @internal
 */

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const RUN_ID = "a0000000-0000-4000-a000-000000000001";
const USER_ID = "10000000-0000-4000-a000-000000000001";
const BILLING_ID = "20000000-0000-4000-a000-000000000001";
const VIRTUAL_KEY_ID = "30000000-0000-4000-a000-000000000001";

const mocks = vi.hoisted(() => ({
	runGraph: vi.fn(),
	scopedSignal: undefined as AbortSignal | undefined,
	scopedRunKind: "unset" as string | undefined,
	checkIdempotency: vi.fn().mockResolvedValue({ status: "new" }),
	createPendingRequest: vi.fn().mockResolvedValue({
		status: "claimed",
		request: { runId: "a0000000-0000-4000-a000-000000000001" },
	}),
	heartbeatRequest: vi.fn().mockResolvedValue(undefined),
	finalizeRequest: vi.fn(),
	markRunCompleted: vi.fn().mockResolvedValue(undefined),
	getRunByRunId: vi.fn().mockResolvedValue(null),
	publish: vi.fn(async (_runId: string, event: { type: string }) => {
		if (event.type === "done") throw new Error("redis unavailable");
	}),
	saveThread: vi.fn().mockResolvedValue(undefined),
	billToScope: vi.fn(),
	validateGrantForGraph: vi
		.fn()
		.mockResolvedValue({
			userId: "10000000-0000-4000-a000-000000000001",
			billingAccountId: "20000000-0000-4000-a000-000000000001",
		}),
	checkLiveness: vi
		.fn()
		.mockResolvedValue({ live: true, principalClass: "human" }),
	pauseScheduleByGrantId: vi.fn(),
	temporalPause: vi.fn(),
}));

vi.mock("@/bootstrap/http", () => ({
	wrapRouteHandlerWithLogging:
		(_options: unknown, handler: (...args: never[]) => unknown) =>
		(request: NextRequest, context?: unknown) =>
			handler(
				{
					reqId: "request-1",
					traceId: "00000000000000000000000000000001",
					routeId: "graphs.run.internal",
					clock: { now: () => "2025-01-01T00:00:00.000Z" },
					log: {
						info: vi.fn(),
						warn: vi.fn(),
						error: vi.fn(),
						debug: vi.fn(),
					},
				} as never,
				request as never,
				null as never,
				context as never,
			),
}));

vi.mock("@/shared/env", () => ({
	serverEnv: () => ({
		SCHEDULER_API_TOKEN: "scheduler-secret-value-1234567890",
	}),
}));

vi.mock("@/bootstrap/graph-executor.factory", () => {
	const executor = {
		runGraph: mocks.runGraph.mockImplementation(() => ({
			stream: (async function* () {
				yield { type: "assistant_final" as const, content: "answer" };
				yield { type: "done" as const };
			})(),
			final: Promise.resolve({
				ok: true as const,
				requestId: "a0000000-0000-4000-a000-000000000001",
				usage: { promptTokens: 1, completionTokens: 1 },
				finishReason: "stop" as const,
			}),
		})),
	};
	return {
		createGraphExecutor: () => executor,
		createScopedGraphExecutor: (params: {
			abortSignal?: AbortSignal;
			runKind: string | undefined;
		}) => {
			mocks.scopedSignal = params.abortSignal;
			mocks.scopedRunKind = params.runKind;
			return executor;
		},
	};
});

vi.mock("@/bootstrap/container", () => ({
	getContainer: () => ({
		executionRequestPort: {
			checkIdempotency: mocks.checkIdempotency,
			createPendingRequest: mocks.createPendingRequest,
			heartbeatRequest: mocks.heartbeatRequest,
			finalizeRequest: mocks.finalizeRequest,
		},
		graphRunRepository: {
			markRunCompleted: mocks.markRunCompleted,
			getRunByRunId: mocks.getRunByRunId,
		},
		accountsForUser: () => ({}),
		agentAuthority: {
			billToScopeUserFor: (input: unknown) => mocks.billToScope(input),
			assertPayerLive: async (input: { actorUserId: string }) => {
				const chargeScopeUserId = await mocks.billToScope(input);
				return {
					chargeScopeUserId,
					source: "own",
					payerOwnerUserId: chargeScopeUserId,
				};
			},
			checkSchedulePrincipalLiveness: (...args: unknown[]) =>
				mocks.checkLiveness(...args),
			principalClass: async () => "human",
			assertChargeable: async () => undefined,
		},
		executionGrantWorkerPort: {
			validateGrantForGraph: (...args: unknown[]) =>
				mocks.validateGrantForGraph(...args),
		},
		scheduleWorkerPort: {
			pauseScheduleByGrantId: (...args: unknown[]) =>
				mocks.pauseScheduleByGrantId(...args),
		},
		scheduleControl: {
			pauseSchedule: (...args: unknown[]) => mocks.temporalPause(...args),
		},
		serviceAccountService: {
			getBillingAccountById: vi
				.fn()
				.mockResolvedValue({ defaultVirtualKeyId: VIRTUAL_KEY_ID }),
		},
		providerResolver: {
			resolve: () => ({
				usesPlatformBilling: false,
				requiresPlatformCredits: async () => false,
			}),
		},
		connectionBroker: undefined,
		runStream: {
			publish: mocks.publish,
			expire: vi.fn().mockResolvedValue(undefined),
		},
		threadPersistenceForUser: () => ({
			loadThread: vi.fn().mockResolvedValue([
				{
					id: "message-1",
					role: "user",
					parts: [{ type: "text", text: "hello" }],
				},
			]),
			saveThread: mocks.saveThread,
			softDelete: vi.fn(),
			listThreads: vi.fn(),
		}),
	}),
}));

import { POST } from "@/app/api/internal/graphs/[graphId]/runs/route";

describe("POST /api/internal/graphs/{graphId}/runs terminal publication", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.scopedSignal = undefined;
		mocks.scopedRunKind = "unset";
		mocks.checkIdempotency.mockResolvedValue({ status: "new" });
		mocks.getRunByRunId.mockResolvedValue(null);
		mocks.billToScope.mockImplementation(
			async ({ actorUserId }: { actorUserId: string }) => actorUserId,
		);
	});

	it.each(["cogni", "work-prioritizer"])(
		"marks only a validated schedule of %s unattended",
		async (graph) => {
			for (const scheduled of [false, true]) {
				mocks.runGraph.mockClear();
				mocks.getRunByRunId.mockResolvedValue(
					scheduled
						? {
								runKind: "system_scheduled",
								triggerSource: "temporal_schedule",
								graphId: `langgraph:${graph}`,
								triggerRef: "schedule",
								scheduledFor: new Date("2026-01-01T00:00:00.000Z"),
							}
						: null,
				);
				await POST(
					new NextRequest(
						`http://localhost/api/internal/graphs/langgraph:${graph}/runs`,
						{
							method: "POST",
							headers: {
								authorization: "Bearer scheduler-secret-value-1234567890",
								"content-type": "application/json",
								"idempotency-key": scheduled
									? "schedule:2026-01-01T00:00:00.000Z"
									: "api:test",
							},
							body: JSON.stringify({
								executionGrantId: scheduled
									? "40000000-0000-4000-a000-000000000001"
									: null,
								runId: RUN_ID,
								input: {
									messages: [{ role: "user", content: "decide" }],
									modelRef: { providerKey: "platform", modelId: "test-model" },
									actorUserId: USER_ID,
									billingAccountId: BILLING_ID,
									virtualKeyId: VIRTUAL_KEY_ID,
								},
							}),
						},
					),
					{ params: Promise.resolve({ graphId: `langgraph:${graph}` }) },
				);
				expect(mocks.runGraph).toHaveBeenCalledWith(
					expect.anything(),
					scheduled
						? expect.objectContaining({ unattended: true })
						: expect.not.objectContaining({ unattended: expect.anything() }),
				);
				expect(mocks.scopedSignal).toBeInstanceOf(AbortSignal);
				expect(mocks.scopedSignal?.aborted).toBe(false);
			}
		},
	);

	it.each([
		{
			runKind: "system_webhook",
			triggerSource: "webhook",
			graphId: "langgraph:work-prioritizer",
			triggerRef: "schedule",
			scheduledFor: new Date("2026-01-01T00:00:00.000Z"),
		},
		{
			runKind: "system_scheduled",
			triggerSource: "temporal_schedule",
			graphId: "langgraph:other",
			triggerRef: "schedule",
			scheduledFor: new Date("2026-01-01T00:00:00.000Z"),
		},
		null,
	])(
		"does not mark unverified grant-backed runs unattended",
		async (record) => {
			mocks.getRunByRunId.mockResolvedValue(record);
			await POST(
				new NextRequest(
					"http://localhost/api/internal/graphs/langgraph:work-prioritizer/runs",
					{
						method: "POST",
						headers: {
							authorization: "Bearer scheduler-secret-value-1234567890",
							"content-type": "application/json",
							"idempotency-key": "schedule:2026-01-01T00:00:00.000Z",
						},
						body: JSON.stringify({
							executionGrantId: "40000000-0000-4000-a000-000000000001",
							runId: RUN_ID,
							input: {
								messages: [{ role: "user", content: "decide" }],
								modelRef: { providerKey: "platform", modelId: "test-model" },
							},
						}),
					},
				),
				{ params: Promise.resolve({ graphId: "langgraph:work-prioritizer" }) },
			);
			expect(mocks.runGraph).toHaveBeenCalledWith(
				expect.anything(),
				expect.not.objectContaining({ unattended: expect.anything() }),
			);
		},
	);

	const runChat = () =>
		POST(
			new NextRequest(
				"http://localhost/api/internal/graphs/langgraph:default/runs",
				{
					method: "POST",
					headers: {
						authorization: "Bearer scheduler-secret-value-1234567890",
						"content-type": "application/json",
						"idempotency-key": "api:kind",
					},
					body: JSON.stringify({
						executionGrantId: null,
						runId: RUN_ID,
						input: {
							messages: [{ role: "user", content: "hello" }],
							modelRef: { providerKey: "platform", modelId: "test-model" },
							actorUserId: USER_ID,
							billingAccountId: BILLING_ID,
							virtualKeyId: VIRTUAL_KEY_ID,
						},
					}),
				},
			),
			{ params: Promise.resolve({ graphId: "langgraph:default" }) },
		);

	it.each(["user_immediate", "system_scheduled", "system_webhook"])(
		"forwards the run record's kind %s into the run scope, for a run that has no grant (task.0133)",
		async (runKind) => {
			mocks.getRunByRunId.mockResolvedValue({
				runKind,
				triggerSource: "api",
				graphId: "langgraph:default",
				triggerRef: null,
				scheduledFor: null,
			});
			await runChat();
			expect(mocks.getRunByRunId).toHaveBeenCalledWith(
				expect.anything(),
				RUN_ID,
			);
			expect(mocks.scopedRunKind).toBe(runKind);
		},
	);

	it.each([
		{
			code: "org_suspended" as const,
			reason: "chargeback",
			expectedStatus: 403,
			expectedError: "org_suspended",
			expectedBody: { error: "org_suspended", reason: "chargeback" },
		},
		{
			code: "org_disconnected" as const,
			reason: "disconnected",
			expectedStatus: 403,
			expectedError: "org_disconnected",
			expectedBody: { error: "org_disconnected", reason: "disconnected" },
		},
		{
			code: "not_allowed" as const,
			reason: "denied",
			expectedStatus: 403,
			expectedError: "bill_to_not_allowed",
			expectedBody: { error: "bill_to_not_allowed" },
		},
		{
			code: "statement_unavailable" as const,
			reason: "timeout",
			expectedStatus: 503,
			expectedError: "statement_unavailable",
			expectedBody: { error: "statement_unavailable" },
		},
	])(
		"an org billing refusal ($code) is explicit ($expectedStatus $expectedError), no fallback to another scope and nothing executed (transient 503 never finalizes)",
		async ({ code, reason, expectedStatus, expectedError, expectedBody }) => {
			const { OrgAccountError } = await import(
				"@cogni/agent-grants/org-accounts"
			);
			mocks.billToScope.mockRejectedValue(new OrgAccountError(code, reason));
			mocks.finalizeRequest.mockResolvedValueOnce(undefined);
			mocks.publish.mockResolvedValueOnce(undefined);
			const response = await runChat();
			expect(response.status).toBe(expectedStatus);
			expect(await response.json()).toMatchObject({
				ok: false,
				...expectedBody,
			});
			if (expectedStatus === 503) {
				expect(mocks.finalizeRequest).not.toHaveBeenCalled();
				expect(mocks.markRunCompleted).not.toHaveBeenCalled();
			} else {
				expect(mocks.finalizeRequest).toHaveBeenCalledWith(expect.anything(), {
					ok: false,
					errorCode: "internal",
				});
				expect(mocks.markRunCompleted).toHaveBeenCalledWith(
					expect.anything(),
					RUN_ID,
					"error",
					`Refused: ${expectedError}`,
					"internal",
				);
				expect(mocks.publish).toHaveBeenCalledWith(RUN_ID, {
					type: "error",
					error: "internal",
				});
			}
			expect(mocks.runGraph).not.toHaveBeenCalled();
		},
	);

	it("an unreadable run record never fails the run: it runs with no run kind (task.0133)", async () => {
		mocks.getRunByRunId.mockRejectedValue(new Error("ledger down"));
		const response = await runChat();
		expect(response.status).toBe(200);
		expect(mocks.runGraph).toHaveBeenCalled();
		expect(mocks.scopedRunKind).toBeUndefined();
	});

	it("a missing run record or one with a null kind runs with no run kind (task.0133)", async () => {
		for (const record of [
			null,
			{
				runKind: null,
				triggerSource: "api",
				graphId: "langgraph:default",
				triggerRef: null,
				scheduledFor: null,
			},
		]) {
			mocks.scopedRunKind = "unset";
			mocks.getRunByRunId.mockResolvedValue(record);
			await runChat();
			expect(mocks.scopedRunKind).toBeUndefined();
		}
	});

	it("aborts cooperative execution at the host deadline", async () => {
		vi.useFakeTimers();
		try {
			mocks.runGraph.mockImplementationOnce(() => {
				const final = new Promise<{
					ok: false;
					error: "timeout";
					requestId: string;
				}>((resolve) => {
					mocks.scopedSignal?.addEventListener(
						"abort",
						() => resolve({ ok: false, error: "timeout", requestId: RUN_ID }),
						{ once: true },
					);
				});
				return {
					stream: (async function* () {
						await final;
						yield { type: "error" as const, error: "timeout" as const };
					})(),
					final,
				};
			});
			const pending = POST(
				new NextRequest(
					"http://localhost/api/internal/graphs/langgraph:default/runs",
					{
						method: "POST",
						headers: {
							authorization: "Bearer scheduler-secret-value-1234567890",
							"content-type": "application/json",
							"idempotency-key": "api:deadline",
						},
						body: JSON.stringify({
							executionGrantId: null,
							runId: RUN_ID,
							input: {
								messages: [{ role: "user", content: "hello" }],
								modelRef: { providerKey: "platform", modelId: "test-model" },
								actorUserId: USER_ID,
								billingAccountId: BILLING_ID,
								virtualKeyId: VIRTUAL_KEY_ID,
							},
						}),
					},
				),
				{ params: Promise.resolve({ graphId: "langgraph:default" }) },
			);
			await vi.waitFor(() => expect(mocks.scopedSignal).toBeDefined());
			await vi.advanceTimersByTimeAsync(15 * 60_000);
			expect(mocks.scopedSignal?.reason).toMatchObject({
				name: "AiExecutionError",
				code: "timeout",
			});
			expect(await (await pending).json()).toMatchObject({
				ok: false,
				error: "timeout",
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("passes a host deadline and clears its timer after execution", async () => {
		const setTimer = vi.spyOn(globalThis, "setTimeout");
		const clearTimer = vi.spyOn(globalThis, "clearTimeout");
		try {
			await POST(
				new NextRequest(
					"http://localhost/api/internal/graphs/langgraph:default/runs",
					{
						method: "POST",
						headers: {
							authorization: "Bearer scheduler-secret-value-1234567890",
							"content-type": "application/json",
							"idempotency-key": "api:timer",
						},
						body: JSON.stringify({
							executionGrantId: null,
							runId: RUN_ID,
							input: {
								messages: [{ role: "user", content: "hello" }],
								modelRef: { providerKey: "platform", modelId: "test-model" },
								actorUserId: USER_ID,
								billingAccountId: BILLING_ID,
								virtualKeyId: VIRTUAL_KEY_ID,
							},
						}),
					},
				),
				{ params: Promise.resolve({ graphId: "langgraph:default" }) },
			);
			const index = setTimer.mock.calls.findIndex(
				(args) => args[1] === 15 * 60_000,
			);
			expect(index).toBeGreaterThanOrEqual(0);
			expect(clearTimer).toHaveBeenCalledWith(
				setTimer.mock.results[index]?.value,
			);
			expect(mocks.scopedSignal?.aborted).toBe(false);
		} finally {
			setTimer.mockRestore();
			clearTimer.mockRestore();
		}
	});

	it("finalizes failure when durable done publication rejects", async () => {
		const response = await POST(
			new NextRequest(
				"http://localhost/api/internal/graphs/langgraph:default/runs",
				{
					method: "POST",
					headers: {
						authorization: "Bearer scheduler-secret-value-1234567890",
						"content-type": "application/json",
						"idempotency-key": "ai:scoped-key",
					},
					body: JSON.stringify({
						executionGrantId: null,
						runId: RUN_ID,
						input: {
							messages: [{ role: "user", content: "hello" }],
							modelRef: { providerKey: "platform", modelId: "test-model" },
							actorUserId: USER_ID,
							billingAccountId: BILLING_ID,
							virtualKeyId: VIRTUAL_KEY_ID,
							stateKey: "thread-1",
						},
					}),
				},
			),
			{ params: Promise.resolve({ graphId: "langgraph:default" }) },
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			ok: false,
			runId: RUN_ID,
			error: "internal",
		});
		expect(mocks.saveThread).toHaveBeenCalledOnce();
		expect(mocks.finalizeRequest).toHaveBeenCalledWith("ai:scoped-key", {
			ok: false,
			errorCode: "internal",
		});
	});

	it("rejects a matching live pending run without executing it", async () => {
		const requestHash = "a".repeat(64);
		mocks.checkIdempotency.mockResolvedValue({
			status: "pending",
			request: {
				idempotencyKey: "ai:scoped-key",
				requestHash,
				runId: RUN_ID,
				traceId: null,
				ok: null,
				errorCode: null,
				createdAt: new Date(),
			},
		});

		const response = await POST(
			new NextRequest(
				"http://localhost/api/internal/graphs/langgraph:default/runs",
				{
					method: "POST",
					headers: {
						authorization: "Bearer scheduler-secret-value-1234567890",
						"content-type": "application/json",
						"idempotency-key": "ai:scoped-key",
					},
					body: JSON.stringify({
						executionGrantId: null,
						runId: RUN_ID,
						input: {
							messages: [{ role: "user", content: "hello" }],
							modelRef: { providerKey: "platform", modelId: "test-model" },
							actorUserId: USER_ID,
							billingAccountId: BILLING_ID,
							virtualKeyId: VIRTUAL_KEY_ID,
							stateKey: "thread-1",
							executionRequestHash: requestHash,
						},
					}),
				},
			),
			{ params: Promise.resolve({ graphId: "langgraph:default" }) },
		);

		expect(response.status).toBe(409);
		expect(mocks.createPendingRequest).not.toHaveBeenCalled();
		expect(mocks.heartbeatRequest).not.toHaveBeenCalled();
		expect(mocks.finalizeRequest).not.toHaveBeenCalled();
		expect(mocks.runGraph).not.toHaveBeenCalled();
	});

	it("auto-pauses scheduled grants on terminal grant, liveness, and payer 403 refusals, but NEVER on 503 statement_unavailable", async () => {
		const { GrantExpiredError } = await import("@/ports/server");
		const { OrgAccountError } = await import(
			"@cogni/agent-grants/org-accounts"
		);
		const grantId = "44444444-4444-4444-8444-444444444444";
		const postGrant = () =>
			POST(
				new NextRequest(
					"http://localhost/api/internal/graphs/langgraph:default/runs",
					{
						method: "POST",
						headers: {
							authorization: "Bearer scheduler-secret-value-1234567890",
							"content-type": "application/json",
							"idempotency-key": "sched:slot-1",
						},
						body: JSON.stringify({
							executionGrantId: grantId,
							runId: RUN_ID,
							input: {
								messages: [{ role: "user", content: "hello" }],
								modelRef: { providerKey: "platform", modelId: "test-model" },
							},
						}),
					},
				),
				{ params: Promise.resolve({ graphId: "langgraph:default" }) },
			);

		mocks.pauseScheduleByGrantId.mockResolvedValue({
			scheduleId: "55555555-5555-4555-8555-555555555555",
			paused: true,
		});
		mocks.temporalPause.mockResolvedValue(undefined);
		mocks.finalizeRequest.mockResolvedValue(undefined);
		mocks.publish.mockResolvedValue(undefined);

		// 1. Grant expired -> 403 + auto-pause (requireGrantInvalid: true)
		mocks.validateGrantForGraph.mockRejectedValueOnce(
			new GrantExpiredError(grantId, new Date("2026-01-01T00:00:00.000Z")),
		);
		expect((await postGrant()).status).toBe(403);
		expect(mocks.pauseScheduleByGrantId).toHaveBeenLastCalledWith(
			expect.anything(),
			grantId,
			"grant_expired",
			{ requireGrantInvalid: true },
		);

		// 2. Principal liveness failed -> 403 + auto-pause (requireGrantInvalid: false)
		mocks.validateGrantForGraph.mockResolvedValueOnce({
			userId: USER_ID,
			billingAccountId: BILLING_ID,
		});
		mocks.checkLiveness.mockResolvedValueOnce({
			live: false,
			code: "grant_revoked",
			reason: "principal_stopped",
			principalClass: "external",
		});
		expect((await postGrant()).status).toBe(403);
		expect(mocks.pauseScheduleByGrantId).toHaveBeenLastCalledWith(
			expect.anything(),
			grantId,
			"principal_stopped",
			{ requireGrantInvalid: false },
		);

		// 3. Transient 503 statement_unavailable -> 503, NO auto-pause, NO finalize
		mocks.pauseScheduleByGrantId.mockClear();
		mocks.finalizeRequest.mockClear();
		mocks.validateGrantForGraph.mockResolvedValueOnce({
			userId: USER_ID,
			billingAccountId: BILLING_ID,
		});
		mocks.checkLiveness.mockResolvedValueOnce({
			live: true,
			principalClass: "external",
		});
		mocks.billToScope.mockRejectedValueOnce(
			new OrgAccountError("statement_unavailable", "timeout"),
		);
		expect((await postGrant()).status).toBe(503);
		expect(mocks.pauseScheduleByGrantId).not.toHaveBeenCalled();
		expect(mocks.finalizeRequest).not.toHaveBeenCalled();

		// 4. Terminal payer refusal (org_suspended) -> 403 + auto-pause (requireGrantInvalid: false)
		mocks.validateGrantForGraph.mockResolvedValueOnce({
			userId: USER_ID,
			billingAccountId: BILLING_ID,
		});
		mocks.checkLiveness.mockResolvedValueOnce({
			live: true,
			principalClass: "external",
		});
		mocks.billToScope.mockRejectedValueOnce(
			new OrgAccountError("org_suspended", "abuse"),
		);
		expect((await postGrant()).status).toBe(403);
		expect(mocks.pauseScheduleByGrantId).toHaveBeenCalledWith(
			expect.anything(),
			grantId,
			"org_suspended",
			{ requireGrantInvalid: false },
		);
	});

	it("auto-pauses scheduled grants on invalid_schedule_input, free_tier_not_eligible, and insufficient_credits", async () => {
		const {
			FreeTierNotEligiblePortError,
			InsufficientCreditsPortError,
		} = await import("@/ports");
		const grantId = "44444444-4444-4444-8444-444444444444";
		mocks.pauseScheduleByGrantId.mockResolvedValue({
			scheduleId: "55555555-5555-4555-8555-555555555555",
			paused: true,
		});
		mocks.temporalPause.mockResolvedValue(undefined);
		mocks.finalizeRequest.mockResolvedValue(undefined);
		mocks.publish.mockResolvedValue(undefined);

		const call = (input: Record<string, unknown>, slot: string) =>
			POST(
				new NextRequest(
					"http://localhost/api/internal/graphs/langgraph:default/runs",
					{
						method: "POST",
						headers: {
							authorization: "Bearer scheduler-secret-value-1234567890",
							"content-type": "application/json",
							"idempotency-key": `sched:${slot}`,
						},
						body: JSON.stringify({
							executionGrantId: grantId,
							runId: RUN_ID,
							input,
						}),
					},
				),
				{ params: Promise.resolve({ graphId: "langgraph:default" }) },
			);

		// 1. Missing modelRef -> 400 + auto-pause invalid_schedule_input
		mocks.validateGrantForGraph.mockResolvedValueOnce({
			userId: USER_ID,
			billingAccountId: BILLING_ID,
		});
		mocks.checkLiveness.mockResolvedValueOnce({
			live: true,
			principalClass: "external",
		});
		expect((await call({}, "missing-model")).status).toBe(400);
		expect(mocks.pauseScheduleByGrantId).toHaveBeenLastCalledWith(
			expect.anything(),
			grantId,
			"invalid_schedule_input",
			{ requireGrantInvalid: false },
		);

		// 2. Free-tier refusal -> auto-pause free_tier_not_eligible
		mocks.validateGrantForGraph.mockResolvedValueOnce({
			userId: USER_ID,
			billingAccountId: BILLING_ID,
		});
		mocks.checkLiveness.mockResolvedValueOnce({
			live: true,
			principalClass: "human",
		});
		mocks.runGraph.mockImplementationOnce(() => ({
			stream: {
				[Symbol.asyncIterator]: () => ({
					next: async () => {
						throw new FreeTierNotEligiblePortError(
							"schedule_free_tier_not_allowed",
							"free models denied on schedules",
						);
					},
				}),
			},
			final: Promise.resolve({
				ok: false as const,
				error: "internal" as const,
			}),
		}));
		expect(
			(
				await call(
					{
						messages: [{ role: "user", content: "hi" }],
						modelRef: { providerKey: "platform", modelId: "free" },
					},
					"free-tier",
				)
			).status,
		).toBe(200);
		expect(mocks.pauseScheduleByGrantId).toHaveBeenLastCalledWith(
			expect.anything(),
			grantId,
			"free_tier_not_eligible",
			{ requireGrantInvalid: false },
		);

		// 3. Insufficient credits -> auto-pause insufficient_credits
		mocks.validateGrantForGraph.mockResolvedValueOnce({
			userId: USER_ID,
			billingAccountId: BILLING_ID,
		});
		mocks.checkLiveness.mockResolvedValueOnce({
			live: true,
			principalClass: "human",
		});
		mocks.runGraph.mockImplementationOnce(() => ({
			stream: {
				[Symbol.asyncIterator]: () => ({
					next: async () => {
						throw new InsufficientCreditsPortError(BILLING_ID, 0);
					},
				}),
			},
			final: Promise.resolve({
				ok: false as const,
				error: "internal" as const,
			}),
		}));
		expect(
			(
				await call(
					{
						messages: [{ role: "user", content: "hi" }],
						modelRef: { providerKey: "platform", modelId: "paid" },
					},
					"no-credits",
				)
			).status,
		).toBe(200);
		expect(mocks.pauseScheduleByGrantId).toHaveBeenLastCalledWith(
			expect.anything(),
			grantId,
			"insufficient_credits",
			{ requireGrantInvalid: false },
		);
	});
});
