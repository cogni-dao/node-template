// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
import type { AiEvent } from "@cogni/ai-core";
import { CORE_TOOL_BUNDLE, ScheduleManageInputSchema } from "@cogni/ai-tools";
import { DynamicStructuredTool } from "@langchain/core/tools";
import { describe, expect, it } from "vitest";
import { LANGGRAPH_CATALOG } from "../../src/catalog";
import { renderGraphCard } from "../../src/graphs/coordinator/prompts";
import {
	createNodeScheduleGuard,
	CoordinatorReceipts,
} from "../../src/graphs/coordinator/guidance";
import { OPEN_STATUSES } from "../../src/graphs/work-prioritizer/tools";
import { createInProcGraphRunner } from "../../src/inproc/runner";
import type { CompletionFn, ToolExecFn } from "../../src/inproc/types";

const names = [
	"core__knowledge_read",
	"core__schedule_list",
	"core__schedule_manage",
	"core__goal_list",
	"core__goal_progress",
	"core__work_item_query",
];
const contextResult = (
	name: string,
): Awaited<ReturnType<ToolExecFn>> | undefined => {
	if (name === "core__goal_list") return { ok: true, value: { goals: [] } };
	if (name === "core__goal_progress")
		return {
			ok: true,
			value: { goals: [], asOf: "2026-11-12T00:00:00Z", environment: "test" },
		};
	if (name === "core__work_item_query")
		return { ok: true, value: { items: [], count: 0 } };
};
const contracts = CORE_TOOL_BUNDLE.filter((tool) =>
	names.includes(tool.contract.name),
).map((tool) => tool.contract);
const create = {
	action: "create",
	purpose: "test-duty",
	graphId: "langgraph:work-prioritizer",
	instruction: "Triage",
	cron: "0 * * * *",
	timezone: "UTC",
};
const workflow = [{ graphId: create.graphId, card: "Rendered card" }];
const result = (content: string, call?: { name: string; args: object }) => ({
	stream: (async function* (): AsyncIterable<AiEvent> {})(),
	final: Promise.resolve({
		ok: true as const,
		content,
		finishReason: call ? "tool_calls" : "stop",
		...(call
			? {
					toolCalls: [
						{
							id: call.name,
							type: "function" as const,
							function: {
								name: call.name,
								arguments: JSON.stringify(call.args),
							},
						},
					],
				}
			: {}),
	}),
});

async function run(
	completionFn: CompletionFn,
	exec: ToolExecFn,
	allowed = names,
) {
	const runner = createInProcGraphRunner({
		program: "cogni",
		createGraph: LANGGRAPH_CATALOG.cogni.graphFactory,
		completionFn,
		sourceContext: {
			nodeId: "test",
			origin: "https://node.example",
			mission: {
				content: "Test mission",
				sourceRef: "fixture",
				buildSha: null,
			},
		},
		toolContracts: contracts,
		createToolExecFn: () => exec,
		request: {
			runId: "native-coordinator",
			messages: [{ role: "user", content: "Arrange the duty" }],
			configurable: { model: "test", toolIds: allowed },
		},
	});
	for await (const _ of runner.stream) {
		/* drain */
	}
	return runner.final;
}

describe("native coordinator workflow guidance", () => {
	it("does not read cards for an ordinary answer", async () => {
		const calls: string[] = [];
		const final = await run(
			() => result("Hello"),
			async (name) => {
				calls.push(name);
				return { ok: true, value: {} };
			},
		);
		expect(final.ok).toBe(true);
		expect(calls).toEqual([]);
	});
	it("injects the catalog-rendered card, then creates the job with an empty hub", async () => {
		const reads: string[] = [];
		let model = 0;
		let writes = 0;
		let seenCard = false;
		const final = await run(
			(request) => {
				model++;
				if (model === 1)
					return result("", {
						name: "core__schedule_list",
						args: { purpose: create.purpose },
					});
				const card = renderGraphCard(
					create.graphId,
					LANGGRAPH_CATALOG["work-prioritizer"],
				);
				seenCard = request.messages.some(
					(message) => message.role === "user" && String(message.content).includes(card),
				);
				expect(
					request.messages.filter((message) => message.role === "tool").length,
				).toBeGreaterThanOrEqual(3);
				return model === 2
					? result("", { name: "core__schedule_manage", args: create })
					: result("Created");
			},
			async (name) => {
				const context = contextResult(name);
				if (context) return context;
				if (name === "core__knowledge_read") {
					reads.push(name);
					return { ok: true, value: { mode: "get", entries: [] } };
				}
				if (name === "core__schedule_list")
					return { ok: true, value: { schedules: [] } };
				writes++;
				return { ok: true, value: { success: true, scheduleId: "fixture" } };
			},
		);
		expect(final.ok).toBe(true);
		expect(seenCard).toBe(true);
		expect(reads).toEqual([]);
		expect(writes).toBe(1);
	});
	it("refuses to schedule work-closeout, which declares no use lines", async () => {
		let model = 0;
		let writes = 0;
		const closeout = { ...create, graphId: "langgraph:work-closeout" };
		await run(
			(request) => {
				model++;
				if (model === 1)
					return result("", {
						name: "core__schedule_list",
						args: { purpose: create.purpose },
					});
				if (model === 2)
					return result("", { name: "core__schedule_manage", args: closeout });
				expect(JSON.stringify(request.messages)).toContain("not schedulable");
				return result("Not schedulable");
			},
			async (name) => {
				const context = contextResult(name);
				if (context) return context;
				if (name === "core__schedule_list")
					return { ok: true, value: { schedules: [] } };
				writes++;
				return { ok: true, value: {} };
			},
		);
		expect(writes).toBe(0);
		expect(model).toBe(3);
	});
	it("does not repeat native reads denied before the host observer", async () => {
		let model = 0;
		let denied = 0;
		const hostCalls: string[] = [];
		await run(
			(request) => {
				model++;
				denied = request.messages.filter(
					(message) =>
						message.role === "tool" &&
						String(message.content).includes("policy_denied"),
				).length;
				return model === 4
					? result("KPI status unavailable")
					: result("", {
							name: "core__schedule_list",
							args: { purpose: create.purpose },
						});
			},
			async (name) => {
				hostCalls.push(name);
				return contextResult(name) ?? { ok: true, value: { schedules: [] } };
			},
			names.filter((name) => name !== "core__goal_progress"),
		);
		expect(model).toBe(4);
		expect(denied).toBe(1);
		expect(hostCalls.filter((name) => name === "core__goal_list")).toHaveLength(
			1,
		);
		expect(hostCalls).not.toContain("core__goal_progress");
	});
});

describe("program schedule creation guard", () => {
	it("does not admit filtered, partial-page or undersized backlog queries", () => {
		const receipts = new CoordinatorReceipts();
		for (const extra of [
			{ text: "absent" },
			{ ids: [] },
			{ scored: false },
			{ labels: ["tiny-subset"] },
			{ cursor: "next-page" },
			{ limit: 1 },
		]) {
			receipts.observe(
				"core__work_item_query",
				{ statuses: [...OPEN_STATUSES], limit: 50, ...extra },
				{ ok: true, value: { items: [] } },
			);
		}
		expect(receipts.contextAttempts.has("core__work_item_query")).toBe(false);
		expect(receipts.contextRead.has("core__work_item_query")).toBe(false);
		receipts.observe(
			"core__work_item_query",
			{ statuses: [...OPEN_STATUSES], limit: 50 },
			{ ok: true, value: { items: [] } },
		);
		expect(receipts.contextRead.has("core__work_item_query")).toBe(true);
	});
	it("refuses create until the preflight injected the card, then creates", async () => {
		const receipts = new CoordinatorReceipts();
		let writes = 0;
		const writer = new DynamicStructuredTool({
			name: "core__schedule_manage",
			description: "Host writer",
			schema: ScheduleManageInputSchema,
			func: async () => {
				writes++;
				return "created";
			},
		});
		const guard = createNodeScheduleGuard(receipts, writer, workflow);
		expect(await guard.invoke(create)).toContain("guard_rejected");
		for (const name of [
			"core__goal_list",
			"core__goal_progress",
			"core__work_item_query",
		]) {
			const result = contextResult(name);
			if (result)
				receipts.observe(
					name,
					name === "core__work_item_query"
						? { statuses: [...OPEN_STATUSES], limit: 50 }
						: {},
					result,
				);
		}
		receipts.observe(
			"core__schedule_list",
			{ purpose: "different" },
			{ ok: true, value: { schedules: [] } },
		);
		expect(await guard.invoke(create)).toContain("guard_rejected");
		receipts.observe(
			"core__schedule_list",
			{ purpose: create.purpose },
			{ ok: true, value: { schedules: [] } },
		);
		// Every other receipt is present; only the card injection is missing.
		expect(await guard.invoke(create)).toContain("graph card has not been supplied");
		// A hub read of the same id is no substitute for the injected card.
		receipts.observe(
			"core__knowledge_read",
			{ id: "graph-work-prioritizer" },
			{
				ok: true,
				value: {
					mode: "get",
					entries: [{ id: "graph-work-prioritizer", content: "Hub card" }],
				},
			},
		);
		expect(await guard.invoke(create)).toContain("guard_rejected");
		expect(writes).toBe(0);
		receipts.cardsInjected.add(create.graphId);
		expect(await guard.invoke(create)).toBe("created");
		expect(writes).toBe(1);
		expect(
			await guard.invoke({ ...create, graphId: "langgraph:missing" }),
		).toContain("guard_rejected");
		expect(writes).toBe(1);
	});
});
