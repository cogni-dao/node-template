// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/api/v1/schedules`
 * Purpose: HTTP endpoints for schedule collection (create, list).
 * Scope: Auth-protected POST/GET endpoints for schedule management. Does not contain business logic.
 * Invariants:
 *   - Schedule ownership scoped to caller's billing account
 *   - SCHEDULE_CREATION_REJECTS_IF_CURRENTLY_UNPAYABLE: paid model + balance <= 0 → 402
 *   - createSchedule is atomic (grant + schedule + job enqueue)
 * Side-effects: IO (HTTP request/response, database, job queue)
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/scheduler.md, schedules.*.v1.contract
 * @public
 */

import { billToRefusalHttp } from "@cogni/agent-grants/http";
import { toUserId } from "@cogni/ids";
import {
	ScheduleResponseSchema,
	schedulesCreateOperation,
	schedulesListOperation,
} from "@cogni/node-contracts";
import { NextResponse } from "next/server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { resolveCliAgentEntry } from "@/bootstrap/ai/cli-agent-catalog";
import {
	isAntigravityModelRef,
	isCliGraphId,
	SandboxScheduleError,
	sandboxProviderForModelRef,
	validateAndResolveSandboxScheduleModelRef,
} from "@/bootstrap/capabilities/sandbox-schedule";
import { getContainer, resolveAppDb } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	isFreeTierNotEligiblePortError,
	isInsufficientCreditsPortError,
} from "@/ports";
import {
	InvalidCronExpressionError,
	InvalidTimezoneError,
} from "@/ports/server";
import { getNodeId } from "@/shared/config";
import { logRequestWarn, type RequestContext } from "@/shared/observability";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Maps a ScheduleSpec to wire format.
 */
function toResponse(spec: {
	id: string;
	graphId: string;
	input: unknown;
	cron: string;
	timezone: string;
	enabled: boolean;
	pausedAt?: Date | null;
	pausedBy?: string | null;
	pausedReason?: string | null;
	grantExpiresAt?: Date | null;
	nextRunAt: Date | null;
	lastRunAt: Date | null;
	createdAt: Date;
	updatedAt: Date;
}) {
	return {
		id: spec.id,
		graphId: spec.graphId,
		input: spec.input as Record<string, unknown>,
		cron: spec.cron,
		timezone: spec.timezone,
		enabled: spec.enabled,
		pausedAt: spec.pausedAt?.toISOString() ?? null,
		pausedReason: spec.pausedReason ?? null,
		adminPaused: Boolean(spec.pausedBy),
		grantExpiresAt: spec.grantExpiresAt?.toISOString() ?? null,
		nextRunAt: spec.nextRunAt?.toISOString() ?? null,
		lastRunAt: spec.lastRunAt?.toISOString() ?? null,
		createdAt: spec.createdAt.toISOString(),
		updatedAt: spec.updatedAt.toISOString(),
	};
}

/**
 * Local error handler for schedule routes.
 */
function handleRouteError(
	ctx: RequestContext,
	error: unknown,
): NextResponse | null {
	// Bill to refusals (org suspended/disconnected/not allowed/statement unavailable)
	const billToRefusal = billToRefusalHttp(error);
	if (billToRefusal) {
		logRequestWarn(
			ctx.log,
			error,
			(billToRefusal.body as { error: string }).error.toUpperCase(),
		);
		return NextResponse.json(billToRefusal.body, {
			status: billToRefusal.status,
			headers: billToRefusal.headers,
		});
	}

	if (isFreeTierNotEligiblePortError(error)) {
		logRequestWarn(ctx.log, error, error.code.toUpperCase());
		return NextResponse.json(
			{ error: error.reason, code: error.code },
			{ status: 402 },
		);
	}

	if (isInsufficientCreditsPortError(error)) {
		logRequestWarn(ctx.log, error, "INSUFFICIENT_CREDITS");
		return NextResponse.json(
			{
				error: "Insufficient credits for scheduled run",
				code: "insufficient_credits",
			},
			{ status: 402 },
		);
	}

	// Zod validation errors
	if (error && typeof error === "object" && "issues" in error) {
		logRequestWarn(ctx.log, error, "VALIDATION_ERROR");
		return NextResponse.json(
			{ error: "Invalid input format" },
			{ status: 400 },
		);
	}

	// Invalid cron expression
	if (error instanceof InvalidCronExpressionError) {
		logRequestWarn(ctx.log, error, "INVALID_CRON");
		return NextResponse.json(
			{ error: `Invalid cron expression: ${error.message}` },
			{ status: 400 },
		);
	}

	// Invalid timezone
	if (error instanceof InvalidTimezoneError) {
		logRequestWarn(ctx.log, error, "INVALID_TIMEZONE");
		return NextResponse.json(
			{ error: `Invalid timezone: ${error.message}` },
			{ status: 400 },
		);
	}

	return null;
}

/**
 * POST /api/v1/schedules - Create a new schedule.
 */
export const POST = wrapRouteHandlerWithLogging(
	{
		routeId: "schedules.create",
		sameDoor: "core__schedule_manage",
		auth: { mode: "required", getSessionUser },
	},
	async (ctx, request, sessionUser) => {
		try {
			// Parse JSON body
			let body: unknown;
			try {
				body = await request.json();
			} catch {
				return NextResponse.json(
					{ error: "Invalid JSON body" },
					{ status: 400 },
				);
			}

			// Validate with contract
			const input = schedulesCreateOperation.input.parse(body);

			if (!sessionUser) throw new Error("sessionUser required");

			const container = getContainer();

			// Resolve billing account lazily so sandbox 503/403/400 rejections never create a row.
			let billingAccountId: string | undefined;
			const resolveBillingAccountId = async () => {
				if (!billingAccountId) {
					const accountService = container.accountsForUser(
						toUserId(sessionUser.id),
					);
					const account = await accountService.getOrCreateBillingAccountForUser(
						{ userId: sessionUser.id },
					);
					billingAccountId = account.id;
				}
				return billingAccountId;
			};

			// Admission (payer resolution, free-tier policy, and negative-balance check) runs inside
			// DrizzleScheduleUserAdapter's shared admissionHook and again pre-dispatch at execution time.

			// Shared fail-fast harness + cohort gate (same helper as core__schedule_manage).
			let scheduleInput = input.input;
			if (isCliGraphId(input.graphId)) {
				if (!resolveCliAgentEntry(input.graphId)) {
					return NextResponse.json(
						{ error: `Unknown CLI agent: "${input.graphId}".` },
						{ status: 400 },
					);
				}
				const cliProviderKey = sandboxProviderForModelRef(input.input.modelRef);
				if (!cliProviderKey) {
					return NextResponse.json(
						{ error: "CLI agents require an antigravity or codex model." },
						{ status: 400 },
					);
				}
				try {
					const resolvedModelRef =
						await validateAndResolveSandboxScheduleModelRef(
							{
								userId: sessionUser.id,
								getBillingAccountId: resolveBillingAccountId,
								providerKey: cliProviderKey,
								requestedModelRef: input.input.modelRef,
								allowAutoResolve: false,
							},
							{
								sandboxConfigured: Boolean(
									container.sandboxExecdClient && container.connectionBroker,
								),
								authorizer: container.sandboxActorAuthorizer,
								db: resolveAppDb(),
							},
						);
					scheduleInput = { ...input.input, modelRef: resolvedModelRef };
				} catch (err) {
					if (err instanceof SandboxScheduleError) {
						return NextResponse.json(
							{ error: err.message },
							{ status: err.status },
						);
					}
					throw err;
				}
			} else if (isAntigravityModelRef(input.input.modelRef)) {
				return NextResponse.json(
					{
						error:
							"LangGraph agents cannot run on Antigravity CLI; select a CLI-harness agent (e.g. Developer) or a LangGraph model.",
					},
					{ status: 400 },
				);
			}

			// Create schedule
			const schedule = await container.scheduleManager.createSchedule(
				toUserId(sessionUser.id),
				await resolveBillingAccountId(),
				{
					nodeId: getNodeId(),
					graphId: input.graphId,
					input: scheduleInput,
					cron: input.cron,
					timezone: input.timezone,
					...(input.billTo !== undefined ? { billTo: input.billTo } : {}),
					...(input.grantTtlDays !== undefined
						? { grantTtlDays: input.grantTtlDays }
						: {}),
				},
			);

			ctx.log.info(
				{ scheduleId: schedule.id, graphId: input.graphId },
				"schedules.create_success",
			);

			// Validate output and return
			return NextResponse.json(
				ScheduleResponseSchema.parse(toResponse(schedule)),
				{ status: 201 },
			);
		} catch (error) {
			const errorResponse = handleRouteError(ctx, error);
			if (errorResponse) return errorResponse;
			throw error;
		}
	},
);

/**
 * GET /api/v1/schedules - List user's schedules.
 */
export const GET = wrapRouteHandlerWithLogging(
	{ routeId: "schedules.list", auth: { mode: "required", getSessionUser } },
	async (ctx, _request, sessionUser) => {
		try {
			if (!sessionUser) throw new Error("sessionUser required");

			const container = getContainer();
			const schedules = await container.scheduleManager.listSchedules(
				toUserId(sessionUser.id),
			);

			ctx.log.info({ count: schedules.length }, "schedules.list_success");

			// Validate output and return
			return NextResponse.json(
				schedulesListOperation.output.parse({
					schedules: schedules.map(toResponse),
				}),
			);
		} catch (error) {
			const errorResponse = handleRouteError(ctx, error);
			if (errorResponse) return errorResponse;
			throw error;
		}
	},
);
