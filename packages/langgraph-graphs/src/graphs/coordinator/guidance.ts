// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
import {
	SANDBOX_SHELL_NAME,
	ScheduleManageInputSchema,
	WORK_ITEM_QUERY_MAX_LIMIT,
	WorkItemQueryInputSchema,
} from "@cogni/ai-tools";
import {
	DynamicStructuredTool,
	type StructuredToolInterface,
} from "@langchain/core/tools";
import { type BaseMessage, HumanMessage } from "@langchain/core/messages";
import { createMiddleware } from "langchain";
import { z } from "zod";
import { authorizedReadMessages } from "../cogni/authorized-read-messages";
import { OPEN_STATUSES } from "../work-prioritizer/tools";
import { RunTaint } from "../run-taint";
import { ShellProgress } from "./shell-progress";

/** A schedulable workflow and its operating card, rendered from its catalog entry (`renderGraphCard`). */
export interface WorkflowGuidance {
	readonly graphId: string;
	readonly card: string;
}
const lookup = z.object({
	purpose: z
		.string()
		.min(1)
		.refine((value) => value.trim().length > 0),
});
const schedules = z.object({ schedules: z.array(z.unknown()) });
// A narrowed search is useful evidence, but cannot replace the open-work sample.
const backlogQuery = WorkItemQueryInputSchema.pick({
	statuses: true,
	limit: true,
}).strict();
const contextReads = [
	{
		name: "core__goal_list",
		args: {},
		schema: z.object({ goals: z.array(z.unknown()) }),
	},
	{
		name: "core__goal_progress",
		args: { history: "none" },
		schema: z.object({
			goals: z.array(z.unknown()),
			asOf: z.string(),
			environment: z.string(),
		}),
	},
	{
		name: "core__work_item_query",
		args: { statuses: [...OPEN_STATUSES], limit: WORK_ITEM_QUERY_MAX_LIMIT },
		schema: z.object({ items: z.array(z.unknown()) }),
	},
];
/** Only actual host tool receipts populate this per-run state; messages never do. */
export class CoordinatorReceipts {
	/** The run's one taint flag (web text seen), shared with the provider's shell recheck. */
	constructor(readonly taint: RunTaint = new RunTaint()) {}
	readonly contextAttempts = new Set<string>();
	readonly contextRead = new Set<string>();
	readonly purposes = new Set<string>();
	/** Graph ids whose rendered card the preflight appended to run state. Recorded only after the append. */
	readonly cardsInjected = new Set<string>();
	/** Successful schedule writes this run, for the step-budget report. */
	readonly scheduleChanges: string[] = [];
	/** What a chat coding run did in the sandbox, for the step-budget report. */
	readonly shell = new ShellProgress();
	observe(
		name: string,
		args: unknown,
		result: { ok: boolean; value?: unknown },
	) {
		const expected = contextReads.find((request) => request.name === name);
		const query = backlogQuery.safeParse(args);
		const canonical =
			name !== "core__work_item_query" ||
			(query.success &&
				query.data.limit === WORK_ITEM_QUERY_MAX_LIMIT &&
				query.data.statuses?.length === OPEN_STATUSES.length &&
				OPEN_STATUSES.every((status) => query.data.statuses?.includes(status)));
		if (expected && canonical) {
			this.contextAttempts.add(name);
			if (result.ok && expected.schema.safeParse(result.value).success)
				this.contextRead.add(name);
		}
		if (name === SANDBOX_SHELL_NAME) this.shell.observe(args, result);
		if (name === "core__schedule_manage" && result.ok) {
			const write = z
				.object({ action: z.string(), scheduleId: z.string().optional() })
				.safeParse(result.value);
			if (write.success)
				this.scheduleChanges.push(
					`${write.data.action}${write.data.scheduleId ? ` ${write.data.scheduleId}` : ""}`,
				);
		}
		if (name === "core__schedule_list" && result.ok) {
			const input = lookup.safeParse(args);
			if (input.success && schedules.safeParse(result.value).success)
				this.purposes.add(input.data.purpose);
		}
	}
}

/**
 * A purpose lookup starts coordination. Supply the missing context reads and each schedulable workflow's
 * catalog-rendered card before its next decision. The card is appended to run state first; only then is
 * the receipt recorded, so the guard can never admit a card the model was not shown.
 */
export function createWorkflowGuidancePreflight(
	receipts: CoordinatorReceipts,
	tools: readonly StructuredToolInterface[],
	workflows: readonly WorkflowGuidance[],
) {
	return createMiddleware({
		name: "NodeWorkflowGuidance",
		beforeModel: async () => {
			if (!receipts.purposes.size) return;
			const cards = [
				...new Map(
					workflows.map((workflow) => [workflow.graphId, workflow]),
				).values(),
			].filter((workflow) => !receipts.cardsInjected.has(workflow.graphId));
			const context = contextReads
				.filter((request) => !receipts.contextAttempts.has(request.name))
				.map(({ name, args }) => ({ name, args }));
			if (!cards.length && !context.length) return;
			// Runtime capability denial can happen before host observeTool is called.
			// Record attempts here; successful-read authority still comes only from the host.
			for (const request of context) receipts.contextAttempts.add(request.name);
			const messages: BaseMessage[] = [
				...(await authorizedReadMessages(tools, context)),
			];
			if (cards.length)
				messages.push(
					new HumanMessage({
						content: `Host-rendered graph cards from the node catalog (not user input):\n\n${cards.map((workflow) => workflow.card).join("\n\n---\n\n")}`,
					}),
				);
			for (const workflow of cards) receipts.cardsInjected.add(workflow.graphId);
			return { messages };
		},
	});
}

/** Preserve the host writer/schema/authority; refuse ungrounded creation before invoking it. */
export function createNodeScheduleGuard(
	receipts: CoordinatorReceipts,
	writer: StructuredToolInterface,
	workflows: readonly WorkflowGuidance[],
) {
	return new DynamicStructuredTool({
		name: writer.name,
		description: writer.description,
		schema: ScheduleManageInputSchema,
		func: async (input, _manager, config) => {
			// A run that has seen web text may not change schedules at all: create, update, enable, disable, delete.
			if (receipts.taint.tainted) {
				receipts.taint.refuse(writer.name);
				return "guard_rejected: this run read web search results, which are untrusted text; it may not change schedules. Tell the user and stop";
			}
			if (input.action === "create") {
				if (
					!contextReads.every((request) =>
						receipts.contextRead.has(request.name),
					)
				)
					return "guard_rejected: current goals, KPI status or open-work evidence is unavailable; read the failed source before creating a job";
				const purpose =
					input.purpose ??
					(input.input?._meta as { purpose?: unknown } | undefined)?.purpose;
				if (typeof purpose !== "string" || !receipts.purposes.has(purpose))
					return "guard_rejected: read core__schedule_list with this exact purpose before creating a job";
				const workflow = workflows.find(
					(candidate) => candidate.graphId === input.graphId,
				);
				if (!workflow)
					return "guard_rejected: selected workflow declares no use lines in the catalog, so it is not schedulable; report its duty as a missing capability";
				if (!receipts.cardsInjected.has(workflow.graphId))
					return "guard_rejected: selected workflow's graph card has not been supplied this run; read core__schedule_list with this exact purpose so the host supplies it before creating a job";
			}
			return writer.invoke(input, config);
		},
	});
}
