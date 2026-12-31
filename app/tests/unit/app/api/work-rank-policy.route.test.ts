// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/work-rank-policy.route`
 * Purpose: Contract tests for GET /api/v1/work/rank-policy through the real `wrapRouteHandlerWithLogging` seam (task.0341).
 * Scope: No DB or network I/O; session lookup and container are stubbed.
 * Invariants: 401 unauth, 200 validated metadata for default and custom policies, one registered terminal log event.
 * Side-effects: none
 */

import type { SessionUser } from "@cogni/node-shared";
import {
	compileWorkItemRankPolicy,
	DEFAULT_COMPILED_RANK_POLICY,
	DEFAULT_WORK_ITEM_RANK_POLICY,
	WorkItemRankPolicyMetadataSchema,
} from "@cogni/work-items";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
	sessionUser: null as SessionUser | null,
	container: undefined as unknown,
}));

vi.mock("@/app/_lib/auth/session", () => ({
	getSessionUser: async () => fake.sessionUser,
}));
vi.mock("@/bootstrap/container", () => ({
	getContainer: () => fake.container,
}));

import { GET } from "@/app/api/v1/work/rank-policy/route";
import { EVENT_NAMES } from "@/shared/observability";

const log = {
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
	debug: vi.fn(),
	child: vi.fn(),
};

function makeReq(): NextRequest {
	return new NextRequest(
		"https://node-template-test.cognidao.org/api/v1/work/rank-policy",
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	log.child.mockReturnValue(log);
	fake.sessionUser = {
		id: "agent-reader",
		walletAddress: null,
		displayName: null,
		avatarColor: null,
		via: "bearer",
	};
	fake.container = {
		log,
		config: { unhandledErrorPolicy: "respond_500" },
		clock: { now: () => "2026-12-31T06:00:00.000Z" },
		workItemRankPolicy: DEFAULT_COMPILED_RANK_POLICY,
	};
});

describe("GET /api/v1/work/rank-policy", () => {
	it("returns 401 when unauthenticated", async () => {
		fake.sessionUser = null;
		const res = await GET(makeReq());
		expect(res.status).toBe(401);
	});

	it("returns 200 with validated default policy metadata and logs one terminal event", async () => {
		const res = await GET(makeReq());
		expect(res.status).toBe(200);
		const body = WorkItemRankPolicyMetadataSchema.parse(await res.json());
		expect(body.id).toBe(DEFAULT_WORK_ITEM_RANK_POLICY.id);
		expect(body.version).toBe(DEFAULT_WORK_ITEM_RANK_POLICY.version);
		expect(body.hash).toBe(DEFAULT_COMPILED_RANK_POLICY.hash);
		expect(body.requiredAxes).toEqual(
			DEFAULT_COMPILED_RANK_POLICY.requiredAxes,
		);
		expect(
			log.info.mock.calls.some(
				([entry, msg]) =>
					msg === EVENT_NAMES.WORK_RANK_POLICY_GET_SUCCESS &&
					(entry as Record<string, unknown>)?.event ===
						EVENT_NAMES.WORK_RANK_POLICY_GET_SUCCESS &&
					(entry as Record<string, unknown>)?.routeId === "work.rank-policy" &&
					(entry as Record<string, unknown>)?.policyHash ===
						DEFAULT_COMPILED_RANK_POLICY.hash,
			),
		).toBe(true);
	});

	it("returns 200 with exact custom policy metadata", async () => {
		const custom = compileWorkItemRankPolicy({
			id: "poly-ev-v1",
			version: 3,
			description: "Poly EV ranking",
			requiredAxes: ["goal", "ease"],
			expr: {
				kind: "op",
				op: "/",
				left: { kind: "axis", name: "goal" },
				right: { kind: "axis", name: "ease" },
			},
		});
		(fake.container as { workItemRankPolicy: unknown }).workItemRankPolicy =
			custom;

		const res = await GET(makeReq());
		expect(res.status).toBe(200);
		const body = WorkItemRankPolicyMetadataSchema.parse(await res.json());
		expect(body).toEqual({
			id: "poly-ev-v1",
			version: 3,
			hash: custom.hash,
			description: "Poly EV ranking",
			requiredAxes: ["goal", "ease"],
			policy: custom.policy,
		});
	});
});
