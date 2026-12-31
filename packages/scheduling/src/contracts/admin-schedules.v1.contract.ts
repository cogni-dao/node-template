// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/scheduling/contracts/admin-schedules.v1.contract`
 * Purpose: Metadata-only Zod contracts for admin schedule inspection and pause routes.
 * Scope: Pure schemas — ZERO tenant prompt, message, transcript, human PII, exact balance, or `schedules.input` fields.
 * Invariants:
 *   - NO_TENANT_CONTENT_EXPOSURE: only operational metadata, `agentSlug` (never human PII), coarse `fundingState`, and `modelRef` identifiers appear.
 *   - Bounded keyset pagination (`limit` 1..100, default 50).
 *   - Pause requires a non-empty trimmed reason (1..500 chars) and is reversible (Temporal pauseSchedule; grant preserved).
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/node-admin-actions
 * @public
 */

import { z } from "zod";

export const AdminScheduleOwnerClassSchema = z.enum([
	"internal",
	"external",
	"human",
	"system",
	"unclassified",
]);

export const AdminScheduleFundingStateSchema = z.enum([
	"funded",
	"depleted",
	"unknown",
]);

export const AdminScheduleItemSchema = z
	.object({
		id: z.string().uuid(),
		ownerUserId: z.string().uuid(),
		agentSlug: z.string().nullable(),
		ownerClass: AdminScheduleOwnerClassSchema,
		graphId: z.string(),
		modelProviderKey: z.string().nullable(),
		modelId: z.string().nullable(),
		cron: z.string(),
		timezone: z.string(),
		enabled: z.boolean(),
		pausedAt: z.string().datetime().nullable(),
		pausedBy: z.string().uuid().nullable(),
		pausedReason: z.string().nullable(),
		nextRunAt: z.string().datetime().nullable(),
		lastRunAt: z.string().datetime().nullable(),
		createdAt: z.string().datetime(),
		updatedAt: z.string().datetime(),
		grantId: z.string().uuid().nullable(),
		grantExpiresAt: z.string().datetime().nullable(),
		grantRevokedAt: z.string().datetime().nullable(),
		fundingState: AdminScheduleFundingStateSchema,
		isOrphaned: z.boolean(),
		orphanReason: z.string().nullable(),
		isSystem: z.boolean(),
	})
	.strict();

export const AdminSchedulesListQuerySchema = z.object({
	limit: z.coerce.number().int().min(1).max(100).default(50),
	cursor: z.string().min(1).max(512).optional(),
	onlyOrphaned: z
		.enum(["true", "false"])
		.transform((v) => v === "true")
		.optional(),
	enabled: z
		.enum(["true", "false"])
		.transform((v) => v === "true")
		.optional(),
});

export const AdminSchedulesListResponseSchema = z
	.object({
		items: z.array(AdminScheduleItemSchema),
		nextCursor: z.string().nullable(),
	})
	.strict();

export const AdminSchedulePauseInputSchema = z.object({
	reason: z.string().trim().min(1).max(500),
});

export const AdminSchedulePauseResponseSchema = z
	.object({
		ok: z.literal(true),
		scheduleId: z.string().uuid(),
		pausedAt: z.string().datetime(),
		pausedReason: z.string(),
		temporalPaused: z.boolean(),
	})
	.strict();

export type AdminScheduleFundingState = z.infer<
	typeof AdminScheduleFundingStateSchema
>;
export type AdminScheduleOwnerClass = z.infer<
	typeof AdminScheduleOwnerClassSchema
>;
export type AdminScheduleItem = z.infer<typeof AdminScheduleItemSchema>;
export type AdminSchedulesListQuery = z.infer<
	typeof AdminSchedulesListQuerySchema
>;
export type AdminSchedulesListResponse = z.infer<
	typeof AdminSchedulesListResponseSchema
>;
export type AdminSchedulePauseInput = z.infer<
	typeof AdminSchedulePauseInputSchema
>;
export type AdminSchedulePauseResponse = z.infer<
	typeof AdminSchedulePauseResponseSchema
>;
