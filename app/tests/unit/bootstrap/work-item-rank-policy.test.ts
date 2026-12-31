// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/work-item-rank-policy`
 * Purpose: Verify composition-root wiring and fail-closed boot validation for `nodeExtensions.workItemRankPolicy` (task.0341).
 * Scope: Uses `vi.resetModules()` + `vi.doMock("@/node-extensions")` with a temp Markdown repo; no database or network.
 * Invariants: DEFAULT_MATCHES_WSJF, CUSTOM_POLICY_FLOWS_END_TO_END, INVALID_POLICY_FAILS_CLOSED_AT_BOOT.
 * Side-effects: temp directory + process.env restore
 */

import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	compileWorkItemRankPolicy,
	DEFAULT_COMPILED_RANK_POLICY,
	toWorkItemId,
	type WorkItem,
	type WorkItemRankPolicy,
	WorkItemRankPolicyError,
} from "@cogni/work-items";
import { BASE_VALID_ENV } from "@tests/_fixtures/env/base-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORIGINAL_ENV = process.env;

const CUSTOM_POLICY: WorkItemRankPolicy = {
	id: "goal-x10",
	version: 2,
	description: "Rank by goal multiplied by 10",
	requiredAxes: ["goal"],
	expr: {
		kind: "op",
		op: "*",
		left: { kind: "axis", name: "goal" },
		right: { kind: "const", value: 10 },
	},
};

const SAMPLE_ITEM: WorkItem = {
	id: toWorkItemId("task.0042"),
	type: "task",
	title: "Policy sample",
	status: "needs_implement",
	priority: 2,
	labels: ["goal:goal-template-syntropy"],
	specRefs: [],
	assignees: [],
	externalRefs: [],
	revision: 1,
	deployVerified: false,
	actor: "either",
	node: "node-template",
	createdAt: "2026-12-01T00:00:00.000Z",
	updatedAt: "2026-12-01T00:00:00.000Z",
	scores: {
		goal: { v: 4 },
		time: { v: 1 },
		unblocks: { v: 1 },
		ease: { v: 1 },
		confidence: { v: 1 },
		agent: { v: 1 },
	},
};

describe("workItemRankPolicy composition-root wiring", {
	timeout: 30_000,
}, () => {
	let tmpDir: string | undefined;

	beforeEach(() => {
		vi.resetModules();
		process.env = { ...ORIGINAL_ENV, ...BASE_VALID_ENV };
	});

	afterEach(async () => {
		vi.doUnmock("@/node-extensions");
		try {
			const { resetContainer } = await import("@/bootstrap/container");
			resetContainer();
		} catch {
			// Ignore if container failed to load during invalid-policy test.
		}
		process.env = ORIGINAL_ENV;
		if (tmpDir) {
			await rm(tmpDir, { recursive: true, force: true });
			tmpDir = undefined;
		}
	}, 30_000);

	it("defaults to DEFAULT_COMPILED_RANK_POLICY when nodeExtensions declares none", async () => {
		vi.doMock("@/node-extensions", () => ({ nodeExtensions: {} }));
		const { getContainer } = await import("@/bootstrap/container");
		const container = getContainer();
		expect(container.workItemRankPolicy.hash).toBe(
			DEFAULT_COMPILED_RANK_POLICY.hash,
		);
	});

	it("wires a custom workItemRankPolicy through container, DTO helper, capability, and Markdown adapter", async () => {
		tmpDir = await mkdtemp(path.join(os.tmpdir(), "work-rank-policy-"));
		const itemsDir = path.join(tmpDir, "work", "items");
		await mkdir(itemsDir, { recursive: true });
		await mkdir(path.join(tmpDir, "work", "projects"), { recursive: true });
		await mkdir(path.join(tmpDir, ".cogni"), { recursive: true });
		await copyFile(
			path.resolve(process.cwd(), "../.cogni/repo-spec.yaml"),
			path.join(tmpDir, ".cogni", "repo-spec.yaml"),
		);
		await writeFile(path.join(tmpDir, "package.json"), "{}\n");
		await writeFile(
			path.join(itemsDir, "task.0001.md"),
			"---\nid: task.0001\ntype: task\ntitle: One\nstatus: needs_implement\n---\n",
		);
		await writeFile(
			path.join(itemsDir, "task.0002.md"),
			"---\nid: task.0002\ntype: task\ntitle: Two\nstatus: needs_implement\n---\n",
		);
		process.env.COGNI_REPO_PATH = tmpDir;

		const expectedCompiled = compileWorkItemRankPolicy(CUSTOM_POLICY);
		vi.doMock("@/node-extensions", () => ({
			nodeExtensions: { workItemRankPolicy: CUSTOM_POLICY },
		}));

		const { getContainer } = await import("@/bootstrap/container");
		const { toHttpWorkItem } = await import(
			"@/app/_facades/read-envelopes.server"
		);
		const { createWorkItemCapability } = await import(
			"@/bootstrap/capabilities/work-item"
		);
		const { MarkdownWorkItemAdapter } = await import(
			"@cogni/work-items/markdown"
		);

		const container = getContainer();
		expect(container.workItemRankPolicy.hash).toBe(expectedCompiled.hash);

		const dto = toHttpWorkItem(SAMPLE_ITEM, container.workItemRankPolicy);
		expect(dto.rankScore).toBe(40);

		const cap = createWorkItemCapability({
			workItemQuery: {
				list: async () => ({ items: [SAMPLE_ITEM] }),
				get: async () => SAMPLE_ITEM,
			},
			workItemCommand: {
				create: async () => SAMPLE_ITEM,
				patch: async () => SAMPLE_ITEM,
				delete: async () => false,
			},
			rankPolicy: container.workItemRankPolicy,
		});
		const queried = await cap.query({});
		expect(queried[0]?.rankScore).toBe(40);
		const read = await cap.read("task.0042");
		expect(read?.rankScore).toBe(40);

		const page = await container.workItemQuery.list({
			sortBy: "status",
			limit: 1,
		});
		expect(page.nextCursor?.startsWith("md4:")).toBe(true);
		const decoded = JSON.parse(
			Buffer.from((page.nextCursor as string).slice(4), "base64url").toString(
				"utf8",
			),
		) as { policyHash?: string };
		expect(decoded.policyHash).toBe(expectedCompiled.hash);
		const defaultAdapter = new MarkdownWorkItemAdapter(tmpDir);
		await expect(
			defaultAdapter.list({
				sortBy: "status",
				limit: 1,
				cursor: page.nextCursor,
			}),
		).rejects.toThrow(/cursor/i);
	});

	it("fails closed at boot when nodeExtensions.workItemRankPolicy is invalid", async () => {
		vi.doMock("@/node-extensions", () => ({
			nodeExtensions: {
				workItemRankPolicy: {
					id: "INVALID",
					version: 1,
					requiredAxes: [],
					expr: { kind: "axis", name: "goal" },
				},
			},
		}));
		const { getContainer } = await import("@/bootstrap/container");
		expect(() => getContainer()).toThrow(WorkItemRankPolicyError);
	});
});
