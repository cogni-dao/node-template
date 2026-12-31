// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/node-mcp/tests/node-mcp`
 * Purpose: The design's unit falsifiers 1–11 (node-mcp-design §6) against the real SDK transport, fake host ports and the real workspace contracts.
 * Scope: Package only (dev-only workspace contract imports). No network, no store.
 * Links: https://node-template.cognidao.org/knowledge/node-mcp-design
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { composeAgentRoutes, DEFERRED_WRITE_ROUTES } from "@cogni/agent-grants";
import {
	KnowledgeEntryInputSchema as StoreKnowledgeEntryInputSchema,
	KnowledgeEntryPatchSchema as StoreKnowledgeEntryPatchSchema,
} from "@cogni/knowledge-store/contribution-schemas";
import {
	CognitionBundleResponseSchema,
	ContributionAppendCommitRequestSchema,
	ContributionCloseRequestSchema,
	ContributionMergeRequestSchema,
	ContributionsCreateRequestSchema,
	ContributionsListQuerySchema,
} from "@cogni/node-contracts";
import {
	WORK_ITEM_CREATE_FIELDS,
	WorkItemArtifactInputSchema,
	WorkItemGetInputSchema,
	WorkItemPatchInputSchema,
	WorkSummaryQuerySchema,
} from "@cogni/work-items";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
	COGNITION_EXCLUDED_FIELDS,
	CORE_MCP_READ_TOOL_NAMES,
	CORE_MCP_TOOL_NAMES,
	CORE_MCP_WRITE_TOOL_NAMES,
	createNodeMcpHandler,
	hasAgentContract,
	MCP_READ_ROUTES,
	MCP_SERVICE_GATED_WRITE_TOOLS,
	MCP_TOOL_ANNOTATIONS,
	MCP_TOOL_DESCRIPTIONS,
	MCP_TOOL_INPUT_SCHEMAS,
	MCP_WRITE_TOOL_AUTHORITY,
	NODE_MCP_EVENTS,
	NODE_MCP_INSTRUCTIONS,
	type NodeMcpAuthzDecision,
	type NodeMcpDeps,
	type NodeMcpExtraTool,
	type NodeMcpToolResult,
	normalizeKnowledgeId,
	projectCognitionEnvelope,
	WEBMCP_TOOL_NAMES,
} from "../src/index";
import {
	type ModelContextLike,
	registerNodeWebMcpTools,
	type WebMcpTool,
} from "../src/webmcp";

const BANNED = [
	"core__sandbox_shell",
	"core__repo_open",
	"core__web_search",
	"core__knowledge_write",
	"core__vcs_merge_pr",
	"core__schedule_manage",
	"core__account_credits_read",
];

type Attribution = { actorUserId: string; requester: null; runId: null };

function harness(
	decision: NodeMcpAuthzDecision = { decision: "allow" },
	extraTools?: readonly NodeMcpExtraTool[],
) {
	const ok = (body: unknown): Promise<NodeMcpToolResult> =>
		Promise.resolve({ status: 200, body });
	const reads = Object.fromEntries(
		CORE_MCP_READ_TOOL_NAMES.map((n) => [n, vi.fn(() => ok({ tool: n }))]),
	) as unknown as NodeMcpDeps<Attribution>["reads"];
	const writes = Object.fromEntries(
		CORE_MCP_WRITE_TOOL_NAMES.map((n) => [
			n,
			vi.fn(() => Promise.resolve({ status: 201, body: { wrote: n } })),
		]),
	) as unknown as NodeMcpDeps<Attribution>["writes"];
	const authorizeRoute = vi.fn(async () => decision);
	const routeAttribution = vi.fn(
		(actorUserId: string): Attribution => ({
			actorUserId,
			requester: null,
			runId: null,
		}),
	);
	const log = { info: vi.fn(), warn: vi.fn() };
	const handler = createNodeMcpHandler<Attribution>({
		serverInfo: { name: "test-node", version: "0.0.0" },
		reads,
		writes,
		authorizeRoute,
		routeAttribution,
		log,
		allowedOrigins: ["https://node.example"],
		extraTools,
	});
	return { handler, reads, writes, authorizeRoute, routeAttribution, log };
}

const caller = { userId: "user-1", via: "bearer" as const };

async function rpc(
	handler: ReturnType<typeof harness>["handler"],
	method: string,
	params: Record<string, unknown> = {},
	headers: Record<string, string> = {},
	isNotification = false,
) {
	const payload = isNotification
		? { jsonrpc: "2.0", method, params }
		: { jsonrpc: "2.0", id: 1, method, params };
	const request = new Request("https://node.internal/api/v1/mcp", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			...headers,
		},
		body: JSON.stringify(payload),
	});
	const response = await handler(request, { caller, reqId: "req-1" });
	const text = await response.text();
	return { status: response.status, body: text ? JSON.parse(text) : null };
}

const callTool = (
	h: ReturnType<typeof harness>["handler"],
	name: string,
	args: Record<string, unknown> = {},
) => rpc(h, "tools/call", { name, arguments: args });

const sortedKeys = (obj: Record<string, unknown>) => Object.keys(obj).sort();

describe("falsifier 1: initialize + tools/list expose the allowlist only", () => {
	it("initializes statelessly and lists exactly the 20 core tools, none banned", async () => {
		const { handler } = harness();
		const init = await rpc(handler, "initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "test", version: "0" },
		});
		expect(init.status).toBe(200);
		expect(init.body.result.serverInfo.name).toBe("test-node");

		const listed = await rpc(handler, "tools/list");
		const names: string[] = listed.body.result.tools.map(
			(t: { name: string }) => t.name,
		);
		expect(names.sort()).toEqual([...CORE_MCP_TOOL_NAMES].sort());
		for (const banned of BANNED)
			expect(names.some((n) => n.startsWith(banned))).toBe(false);
		const readOnly = listed.body.result.tools.filter(
			(t: { annotations?: { readOnlyHint?: boolean } }) =>
				t.annotations?.readOnlyHint,
		);
		expect(readOnly.map((t: { name: string }) => t.name).sort()).toEqual(
			[...CORE_MCP_READ_TOOL_NAMES].sort(),
		);
	});

	it("refuses a banned or colliding extra tool at build time", () => {
		const base = harness();
		const deps = (name: string) => ({
			serverInfo: { name: "x", version: "0" },
			reads: base.reads,
			writes: base.writes,
			authorizeRoute: base.authorizeRoute,
			routeAttribution: base.routeAttribution,
			log: base.log,
			extraTools: [
				{
					name,
					description: "x",
					inputSchema: z.object({}),
					run: async () => ({ status: 200, body: {} }),
				},
			],
		});
		expect(() => createNodeMcpHandler(deps("core__sandbox_shell"))).toThrow(
			/banned/,
		);
		expect(() => createNodeMcpHandler(deps("knowledge_read"))).toThrow(
			/collides/,
		);
	});
});

describe("falsifier 2: reads delegate to the host's bounded handlers", () => {
	it("passes args through untouched and returns the handler body whole", async () => {
		const { handler, reads, authorizeRoute, log } = harness();
		const res = await callTool(handler, "work_item_list", {
			statuses: ["needs_implement"],
			limit: 5,
		});
		expect(reads.work_item_list).toHaveBeenCalledWith(
			{ statuses: ["needs_implement"], limit: 5 },
			expect.objectContaining({ caller }),
		);
		expect(JSON.parse(res.body.result.content[0].text)).toEqual({
			tool: "work_item_list",
		});
		expect(authorizeRoute).not.toHaveBeenCalled();
		const toolEvent = log.info.mock.calls.find(
			([f]) => f.event === NODE_MCP_EVENTS.MCP_TOOL_CALL,
		)?.[0];
		expect(toolEvent).toMatchObject({
			tool: "work_item_list",
			outcome: "success",
			status: 200,
			callerVia: "bearer",
			reqId: "req-1",
		});
	});

	it("knowledge_read goes to the host's read port (the counted read) with the id", async () => {
		const { handler, reads } = harness();
		await callTool(handler, "knowledge_read", { id: "node-mcp-design" });
		expect(reads.knowledge_read).toHaveBeenCalledTimes(1);
		expect(reads.knowledge_read).toHaveBeenCalledWith(
			{ id: "node-mcp-design" },
			expect.anything(),
		);
	});

	it("a host refusal (e.g. limit above the owner's maximum) comes back as a tool error with the owner's body", async () => {
		const { handler, reads } = harness();
		vi.mocked(reads.work_item_list).mockResolvedValueOnce({
			status: 400,
			body: { error: "invalid query", issues: [{ path: ["limit"] }] },
		});
		const res = await callTool(handler, "work_item_list", { limit: 1000 });
		expect(res.body.result.isError).toBe(true);
		expect(res.body.result.structuredContent).toMatchObject({
			status: 400,
			code: "bad_request",
			error: "invalid query",
			retryable: false,
		});
		expect(res.body.result.structuredContent.issues).toEqual([
			{ path: ["limit"] },
		]);
	});
});

describe("falsifier 3: an ungranted caller is refused before any store", () => {
	it("policy_denied from authorizeRoute; the write port never runs", async () => {
		const { handler, writes, authorizeRoute, log } = harness({
			decision: "deny",
			code: "policy_denied",
			reason: "no_role",
		});
		const res = await callTool(handler, "work_item_update", {
			id: "task.1",
			reason: "x",
			set: { status: "done" },
		});
		expect(authorizeRoute).toHaveBeenCalledWith({
			toolId: "core__work_item_update",
			routeId: "mcp.work_item_update",
			userId: "user-1",
			via: "bearer",
		});
		expect(writes.work_item_update).not.toHaveBeenCalled();
		expect(res.body.result.isError).toBe(true);
		expect(res.body.result.structuredContent).toMatchObject({
			status: 403,
			code: "policy_denied",
			retryable: false,
		});
		expect(
			log.warn.mock.calls.find(
				([f]) => f.event === NODE_MCP_EVENTS.MCP_TOOL_CALL,
			)?.[0],
		).toMatchObject({ outcome: "denied", errorCode: "policy_denied" });
	});

	it("a grant-store outage is a retryable 503, never an allow", async () => {
		const { handler, writes } = harness({
			decision: "deny",
			code: "authz_unavailable",
		});
		const res = await callTool(handler, "knowledge_contribution_create", {
			message: "m",
			edits: [
				{
					op: "insert",
					entry: {
						id: "test-atom",
						domain: "meta",
						title: "Test atom",
						content: "Body",
					},
				},
			],
		});
		expect(writes.knowledge_contribution_create).not.toHaveBeenCalled();
		expect(res.body.result.structuredContent).toMatchObject({
			status: 503,
			code: "authz_unavailable",
			retryable: true,
		});
	});
});

describe("falsifier 4: a granted caller writes as itself", () => {
	const sampleArgs = {
		id: "task.1",
		reason: "r",
		set: { status: "needs_triage" },
		kind: "validation",
		subject: "s",
		verdict: "pass",
		type: "task",
		title: "t",
		message: "m",
		edits: [
			{
				op: "insert",
				entry: {
					id: "test-atom",
					domain: "meta",
					title: "Test atom",
					content: "Body",
				},
			},
		],
		actorUserId: "someone-else",
	};
	const scopeGated = Object.keys(MCP_WRITE_TOOL_AUTHORITY) as Array<
		keyof typeof MCP_WRITE_TOOL_AUTHORITY
	>;
	const serviceGated = Object.keys(MCP_SERVICE_GATED_WRITE_TOOLS) as Array<
		keyof typeof MCP_SERVICE_GATED_WRITE_TOOLS
	>;

	it.each(scopeGated)(
		"%s: authorizeRoute + routeAttribution(caller.userId), no requester or run",
		async (name) => {
			const { handler, writes, routeAttribution, authorizeRoute } = harness();
			const res = await callTool(handler, name, sampleArgs);
			expect(authorizeRoute).toHaveBeenCalledWith(
				expect.objectContaining({
					toolId: MCP_WRITE_TOOL_AUTHORITY[name],
					routeId: `mcp.${name}`,
				}),
			);
			expect(routeAttribution).toHaveBeenCalledWith("user-1");
			expect(writes[name]).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					attribution: { actorUserId: "user-1", requester: null, runId: null },
				}),
			);
			expect(res.body.result.isError).toBeUndefined();
		},
	);

	it.each(serviceGated)(
		"%s: skips authorizeRoute (service-gated RBAC) and still passes routeAttribution(caller.userId)",
		async (name) => {
			const { handler, writes, routeAttribution, authorizeRoute } = harness({
				decision: "deny",
				code: "policy_denied",
			});
			const res = await callTool(handler, name, sampleArgs);
			expect(authorizeRoute).not.toHaveBeenCalled();
			expect(routeAttribution).toHaveBeenCalledWith("user-1");
			expect(writes[name]).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					attribution: { actorUserId: "user-1", requester: null, runId: null },
				}),
			);
			expect(res.body.result.isError).toBeUndefined();
		},
	);
});

describe("falsifier 5: a mismatched Origin is 403", () => {
	it("refuses a foreign origin and logs origin_denied", async () => {
		const { handler, log } = harness();
		const res = await rpc(
			handler,
			"tools/list",
			{},
			{ origin: "https://evil.example" },
		);
		expect(res.status).toBe(403);
		expect(
			log.info.mock.calls.find(
				([f]) => f.event === NODE_MCP_EVENTS.MCP_REQUEST,
			)?.[0],
		).toMatchObject({ outcome: "origin_denied", status: 403 });
	});

	it("accepts the request's own origin and a configured public origin", async () => {
		const { handler } = harness();
		expect(
			(
				await rpc(
					handler,
					"tools/list",
					{},
					{ origin: "https://node.internal" },
				)
			).status,
		).toBe(200);
		expect(
			(await rpc(handler, "tools/list", {}, { origin: "https://node.example" }))
				.status,
		).toBe(200);
	});
});

describe("falsifier 6: WebMCP registers 7 read tools, strips $schema, fetches same-origin, unregisters cleanly", () => {
	it("registers, executes through same-origin GET, strips $schema, and unregisters on cleanup", async () => {
		const registered = new Map<string, WebMcpTool>();
		const signals: AbortSignal[] = [];
		const modelContext: ModelContextLike = {
			registerTool(tool, options) {
				registered.set(tool.name, tool);
				if (options?.signal) {
					signals.push(options.signal);
					options.signal.addEventListener("abort", () =>
						registered.delete(tool.name),
					);
				}
				return Promise.resolve();
			},
		};
		const fetcher = vi.fn(
			async () => new Response(JSON.stringify({ items: [] }), { status: 200 }),
		);
		const cleanup = registerNodeWebMcpTools({
			modelContext,
			fetch: fetcher as unknown as typeof fetch,
		});

		expect([...registered.keys()].sort()).toEqual(
			[...WEBMCP_TOOL_NAMES].sort(),
		);
		for (const tool of registered.values()) {
			expect(tool.annotations.readOnlyHint).toBe(true);
			expect("$schema" in tool.inputSchema).toBe(false);
		}

		await registered
			.get("work_item_list")
			?.execute({ statuses: ["needs_merge"], limit: 3 });
		expect(fetcher).toHaveBeenCalledWith(
			"/api/v1/work/summaries?statuses=needs_merge&limit=3",
			expect.objectContaining({ method: "GET", credentials: "same-origin" }),
		);

		await registered
			.get("work_item_read")
			?.execute({ id: "task.1", include: ["links"], artifact: "wia-1" });
		expect(fetcher).toHaveBeenCalledWith(
			"/api/v1/work/items/task.1?include=links&artifact=wia-1",
			expect.objectContaining({ method: "GET", credentials: "same-origin" }),
		);

		cleanup();
		expect(registered.size).toBe(0);
		expect(signals.every((s) => s.aborted)).toBe(true);
	});

	it("narrows skill_list to skill rows and surfaces HTTP failure + action as an error", async () => {
		const registered = new Map<string, WebMcpTool>();
		const modelContext: ModelContextLike = {
			registerTool: (tool) => void registered.set(tool.name, tool),
		};
		const fetcher = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						governingIndex: [
							{ id: "a", entryType: "skill" },
							{ id: "b", entryType: "guide" },
						],
					}),
				),
			)
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						code: "not_found",
						action: "Check knowledge_index.",
					}),
					{ status: 404 },
				),
			);
		registerNodeWebMcpTools({
			modelContext,
			fetch: fetcher as unknown as typeof fetch,
		});
		expect(await registered.get("skill_list")?.execute({})).toEqual({
			items: [{ id: "a", entryType: "skill" }],
		});
		await expect(
			registered.get("knowledge_read")?.execute({ id: "missing" }),
		).rejects.toThrow(/HTTP 404 not_found — Check knowledge_index\./);
		const callsBeforeDot = fetcher.mock.calls.length;
		await expect(
			registered.get("knowledge_read")?.execute({ id: ".." }),
		).rejects.toThrow(/invalid input/i);
		expect(fetcher.mock.calls.length).toBe(callsBeforeDot);
	});

	it("unregisters a legacy handle when an async registerTool resolves after cleanup", async () => {
		const unregister = vi.fn();
		const resolvers: Array<(h: { unregister: () => void }) => void> = [];
		const modelContext: ModelContextLike = {
			registerTool: () =>
				new Promise((resolve) => {
					resolvers.push(resolve);
				}),
		};
		const cleanup = registerNodeWebMcpTools({
			modelContext,
			fetch: vi.fn() as unknown as typeof fetch,
		});
		cleanup();
		for (const resolve of resolvers) resolve({ unregister });
		await Promise.resolve();
		await Promise.resolve();
		expect(unregister).toHaveBeenCalledTimes(WEBMCP_TOOL_NAMES.length);
	});

	it("no-ops when the browser has no modelContext", () => {
		expect(() => registerNodeWebMcpTools()()).not.toThrow();
	});

	it("the browser entry imports no server SDK and no Node built-in", () => {
		const source = readFileSync(
			fileURLToPath(new URL("../src/webmcp.tsx", import.meta.url)),
			"utf8",
		);
		const tools = readFileSync(
			fileURLToPath(new URL("../src/tools.ts", import.meta.url)),
			"utf8",
		);
		const specifiers = [source, tools].flatMap((text) =>
			[...text.matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g)].map((m) => m[1]),
		);
		expect(new Set(specifiers)).toEqual(new Set(["react", "zod", "./tools"]));
	});
});

describe("falsifier 7: every write tool rides an existing door or service RBAC check", () => {
	const routes = composeAgentRoutes();
	const scopeGated = Object.keys(MCP_WRITE_TOOL_AUTHORITY) as Array<
		keyof typeof MCP_WRITE_TOOL_AUTHORITY
	>;
	const serviceGated = Object.keys(MCP_SERVICE_GATED_WRITE_TOOLS) as Array<
		keyof typeof MCP_SERVICE_GATED_WRITE_TOOLS
	>;

	it("partitions CORE_MCP_WRITE_TOOL_NAMES cleanly between scope-gated and service-gated maps", () => {
		expect([...scopeGated, ...serviceGated].sort()).toEqual(
			[...CORE_MCP_WRITE_TOOL_NAMES].sort(),
		);
		for (const name of serviceGated) {
			expect(name in MCP_WRITE_TOOL_AUTHORITY).toBe(false);
		}
	});

	it.each(scopeGated)(
		"%s exists in sameDoorRoutes or routeOnlyCapabilities and maps to no deferred route",
		(name) => {
			const authority = MCP_WRITE_TOOL_AUTHORITY[name];
			const twin = routes.sameDoorRoutes[authority];
			const capability = routes.routeOnlyCapabilities[authority];
			expect(
				Boolean(twin?.scope) || Boolean(capability?.requires.scope),
				authority,
			).toBe(true);
			expect(authority in routes.noRouteTwin).toBe(false);
			const doorRoutes = [
				...(twin?.routes ?? []),
				...(capability?.routes ?? []),
			];
			expect(doorRoutes.length).toBeGreaterThan(0);
			for (const route of [...doorRoutes, `mcp.${name}`])
				expect(route in DEFERRED_WRITE_ROUTES, route).toBe(false);
		},
	);
});

describe("falsifier 8: projectCognitionEnvelope exhaustion-minus-exclusion guard", () => {
	it("drops only COGNITION_EXCLUDED_FIELDS and preserves unknown additive keys", () => {
		const full = Object.fromEntries(
			Object.keys(CognitionBundleResponseSchema.shape).map((k) => [
				k,
				`v-${k}`,
			]),
		);
		const withFuture = { ...full, futureAdditiveField: { ok: true } };
		const projected = projectCognitionEnvelope(withFuture) as Record<
			string,
			unknown
		>;
		const expectedCoreKeys = Object.keys(CognitionBundleResponseSchema.shape)
			.filter(
				(k) => !(COGNITION_EXCLUDED_FIELDS as readonly string[]).includes(k),
			)
			.sort();
		expect(
			Object.keys(projected)
				.filter((k) => k !== "futureAdditiveField")
				.sort(),
		).toEqual(expectedCoreKeys);
		for (const excluded of COGNITION_EXCLUDED_FIELDS)
			expect(excluded in projected).toBe(false);
		expect(projected.futureAdditiveField).toEqual({ ok: true });
	});
});

describe("falsifier 9: schema-key parity with owning workspace contracts", () => {
	it("matches WorkSummaryQuerySchema, WorkItemGetInputSchema, WORK_ITEM_CREATE_FIELDS, WorkItemPatchInputSchema, WorkItemArtifactInputSchema, and all contribution contracts", () => {
		expect(sortedKeys(MCP_TOOL_INPUT_SCHEMAS.work_item_list.shape)).toEqual(
			sortedKeys(WorkSummaryQuerySchema.shape),
		);
		expect(sortedKeys(MCP_TOOL_INPUT_SCHEMAS.work_item_read.shape)).toEqual(
			sortedKeys(WorkItemGetInputSchema.shape),
		);
		expect(sortedKeys(MCP_TOOL_INPUT_SCHEMAS.work_item_create.shape)).toEqual(
			[...WORK_ITEM_CREATE_FIELDS].sort(),
		);
		expect(sortedKeys(MCP_TOOL_INPUT_SCHEMAS.work_item_update.shape)).toEqual(
			sortedKeys(WorkItemPatchInputSchema.shape),
		);
		expect(
			sortedKeys(MCP_TOOL_INPUT_SCHEMAS.work_item_update.shape.set.shape),
		).toEqual(sortedKeys(WorkItemPatchInputSchema.shape.set.shape));
		expect(
			sortedKeys(MCP_TOOL_INPUT_SCHEMAS.work_item_artifact_record.shape),
		).toEqual(["id", ...Object.keys(WorkItemArtifactInputSchema.shape)].sort());
		expect(
			sortedKeys(MCP_TOOL_INPUT_SCHEMAS.knowledge_contribution_list.shape),
		).toEqual(sortedKeys(ContributionsListQuerySchema.shape));
		expect(
			sortedKeys(MCP_TOOL_INPUT_SCHEMAS.knowledge_contribution_create.shape),
		).toEqual(sortedKeys(ContributionsCreateRequestSchema.shape));
		expect(
			sortedKeys(MCP_TOOL_INPUT_SCHEMAS.knowledge_contribution_commit.shape),
		).toEqual(
			[
				"id",
				...Object.keys(ContributionAppendCommitRequestSchema.shape),
			].sort(),
		);
		expect(
			sortedKeys(MCP_TOOL_INPUT_SCHEMAS.knowledge_contribution_close.shape),
		).toEqual(
			["id", ...Object.keys(ContributionCloseRequestSchema.shape)].sort(),
		);
		expect(
			sortedKeys(MCP_TOOL_INPUT_SCHEMAS.knowledge_contribution_merge.shape),
		).toEqual(
			["id", ...Object.keys(ContributionMergeRequestSchema.shape)].sort(),
		);

		const editOptions =
			MCP_TOOL_INPUT_SCHEMAS.knowledge_contribution_create.shape.edits.element
				.options;
		const insertOpt = editOptions[0];
		expect(sortedKeys(insertOpt.shape.entry.shape)).toEqual(
			sortedKeys(StoreKnowledgeEntryInputSchema.shape),
		);
		const patchOpt = editOptions[2];
		expect(sortedKeys(patchOpt.shape.entry.shape)).toEqual(
			sortedKeys(StoreKnowledgeEntryPatchSchema.shape),
		);
	});

	it("forwards all extended work_item_list filters, work_item_read include/artifact params, and contribution list filters", () => {
		expect(
			MCP_READ_ROUTES.knowledge_contribution_list({
				state: "all",
				principalId: "user-1",
				limit: 10,
			}),
		).toBe(
			"/api/v1/knowledge/contributions?state=all&principalId=user-1&limit=10",
		);
		expect(
			MCP_READ_ROUTES.work_item_list({
				labelPrefix: "goal:",
				scored: true,
				actor: "ai",
				projectId: "proj-1",
				projectIds: ["proj-1", "proj-2"],
				rankMin: 1,
				rankMax: 5,
				node: "shared",
			}),
		).toBe(
			"/api/v1/work/summaries?actor=ai&projectId=proj-1&projectIds=proj-1%2Cproj-2&rankMin=1&rankMax=5&node=shared&labelPrefix=goal%3A&scored=true",
		);
		expect(
			MCP_READ_ROUTES.work_item_read({
				id: "task.0289",
				include: ["links", "artifacts"],
				artifact: "wia-1",
			}),
		).toBe(
			"/api/v1/work/items/task.0289?include=links%2Cartifacts&artifact=wia-1",
		);
	});
});

describe("falsifier 10: instructions, notifications, JSON-only Accept, titles, full annotations, deterministic extra ordering", () => {
	it("emits instructions, handles notifications/initialized (202) and ping (200), accepts JSON-only Accept, and sets title/annotations/order", async () => {
		const extra: NodeMcpExtraTool[] = [
			{
				name: "z_custom_tool",
				title: "Z Tool",
				description: "z",
				inputSchema: z.object({}),
				run: async () => ({ status: 200, body: {} }),
			},
			{
				name: "a_custom_tool",
				title: "A Tool",
				description: "a",
				inputSchema: z.object({}),
				authority: "custom.write",
				run: async () => ({ status: 200, body: {} }),
			},
		];
		const { handler } = harness({ decision: "allow" }, extra);

		const init = await rpc(handler, "initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "test", version: "0" },
		});
		expect(init.status).toBe(200);
		expect(init.body.result.instructions).toBe(NODE_MCP_INSTRUCTIONS);

		const notif = await rpc(handler, "notifications/initialized", {}, {}, true);
		expect(notif.status).toBe(202);

		const ping = await rpc(handler, "ping");
		expect(ping.status).toBe(200);

		const request = new Request("https://node.internal/api/v1/mcp", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 2,
				method: "tools/list",
				params: {},
			}),
		});
		const jsonOnlyRes = await handler(request, { caller, reqId: "req-json" });
		expect(jsonOnlyRes.status).toBe(200);
		const listed = await jsonOnlyRes.json();
		const tools: Array<{
			name: string;
			title?: string;
			annotations?: Record<string, unknown>;
		}> = listed.result.tools;
		expect(tools.slice(-2).map((t) => t.name)).toEqual([
			"a_custom_tool",
			"z_custom_tool",
		]);
		for (const tool of tools) {
			expect(typeof tool.title).toBe("string");
			expect(tool.title?.length).toBeGreaterThan(0);
			expect(tool.annotations).toMatchObject({
				readOnlyHint: expect.any(Boolean),
				destructiveHint: expect.any(Boolean),
				idempotentHint: expect.any(Boolean),
				openWorldHint: false,
			});
		}
	});
});

describe("falsifier 11: bounded slug errorCode and self-correcting error envelope", () => {
	it("normalizes free-text 404 errors to bounded slug code and errorCode with action", async () => {
		const { handler, reads, log } = harness();
		vi.mocked(reads.work_item_read).mockResolvedValueOnce({
			status: 404,
			body: { error: "Work item not found: task.9999" },
		});
		const res = await callTool(handler, "work_item_read", { id: "task.9999" });
		expect(res.body.result.isError).toBe(true);
		expect(res.body.result.structuredContent).toMatchObject({
			status: 404,
			code: "not_found",
			error: "Work item not found: task.9999",
			retryable: false,
			action: "List valid work item ids with work_item_list.",
		});
		const warn = log.warn.mock.calls.find(
			([f]) => f.event === NODE_MCP_EVENTS.MCP_TOOL_CALL,
		)?.[0];
		expect(warn?.errorCode).toBe("not_found");
	});

	it("surfaces host limit refusal on knowledge_search with issues and action", async () => {
		const { handler, reads } = harness();
		vi.mocked(reads.knowledge_search).mockResolvedValueOnce({
			status: 400,
			body: {
				error: "invalid query",
				issues: [
					{ path: ["limit"], message: "Too big: expected number to be <=20" },
				],
			},
		});
		const res = await callTool(handler, "knowledge_search", {
			domain: "meta",
			query: "review",
			limit: 21,
		});
		expect(res.body.result.isError).toBe(true);
		expect(res.body.result.structuredContent).toMatchObject({
			status: 400,
			code: "bad_request",
			retryable: false,
			action: "Fix the invalid fields in issues and retry.",
		});
	});

	it("enforces 415 before parse, streamed 413, stream error mcp.request, allowlisted RPC method, errorCode/errorName parity, and dot-segment ids", async () => {
		const { handler, reads, log } = harness();
		const nonJson = await handler(
			new Request("https://node.internal/api/v1/mcp", {
				method: "POST",
				headers: {
					"content-type": "text/plain",
					accept: "application/json, text/event-stream",
				},
				body: "not-json{",
			}),
			{ caller, reqId: "req-415" },
		);
		expect(nonJson.status).toBe(415);

		const bigStream = new ReadableStream<Uint8Array>({
			start(controller) {
				const chunk = new Uint8Array(1024 * 1024);
				for (let i = 0; i < 5; i++) controller.enqueue(chunk);
				controller.close();
			},
		});
		const huge = await handler(
			new Request("https://node.internal/api/v1/mcp", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
				},
				body: bigStream,
				duplex: "half",
			} as RequestInit),
			{ caller, reqId: "req-413" },
		);
		expect(huge.status).toBe(413);

		const brokenStream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.error(new TypeError("socket closed"));
			},
		});
		const streamErr = await handler(
			new Request("https://node.internal/api/v1/mcp", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
				},
				body: brokenStream,
				duplex: "half",
			} as RequestInit),
			{ caller, reqId: "req-stream-err" },
		);
		expect(streamErr.status).toBe(400);

		await rpc(handler, "secret_user_email@example.com/inject", {});
		const reqEvents = log.info.mock.calls
			.map(([f]) => f)
			.filter((f) => f.event === NODE_MCP_EVENTS.MCP_REQUEST);
		expect(reqEvents.find((e) => e.reqId === "req-415")?.outcome).toBe(
			"unsupported_media_type",
		);
		expect(reqEvents.find((e) => e.reqId === "req-413")?.outcome).toBe(
			"payload_too_large",
		);
		expect(reqEvents.find((e) => e.reqId === "req-stream-err")?.outcome).toBe(
			"stream_error",
		);
		expect(
			reqEvents.some((e) => String(e.method).includes("secret_user_email")),
		).toBe(false);
		expect(reqEvents.at(-1)?.method).toBe("unknown");

		vi.mocked(reads.work_item_read).mockRejectedValueOnce(
			new TypeError("boom"),
		);
		const thrown = await callTool(handler, "work_item_read", { id: "task.1" });
		expect(thrown.body.result.structuredContent).toMatchObject({
			status: 500,
			code: "internal_error",
			retryable: true,
		});
		const toolWarn = log.warn.mock.calls
			.map(([f]) => f)
			.find(
				(f) =>
					f.event === NODE_MCP_EVENTS.MCP_TOOL_CALL &&
					f.tool === "work_item_read",
			);
		expect(toolWarn).toMatchObject({
			errorCode: "internal_error",
			errorName: "typeerror",
		});

		expect(
			MCP_TOOL_INPUT_SCHEMAS.knowledge_read.safeParse({ id: ".." }).success,
		).toBe(false);
		expect(
			MCP_TOOL_INPUT_SCHEMAS.knowledge_read.safeParse({ id: "." }).success,
		).toBe(false);
	});
});

describe("vNext bootstrap, normalization, attribution, toolset, 405, listChanged, defaultAction, and webmcp cleanup (task.0306)", () => {
	it("conditions NODE_MCP_INSTRUCTIONS and node_cognition_read description on missing <agent-contract>", () => {
		expect(NODE_MCP_INSTRUCTIONS).toMatch(/<agent-contract>.*not already/i);
		expect(NODE_MCP_INSTRUCTIONS).toMatch(/skip it/i);
		expect(MCP_TOOL_DESCRIPTIONS.node_cognition_read).toMatch(
			/<agent-contract>.*not already/i,
		);
	});

	it("preserves boolean contractPresent and computes paired-tag fallback in projectCognitionEnvelope", () => {
		expect(hasAgentContract("<agent-contract>rule</agent-contract>")).toBe(
			true,
		);
		expect(hasAgentContract("mentions <agent-contract> literally")).toBe(false);
		expect(hasAgentContract("<agent-contract>   </agent-contract>")).toBe(
			false,
		);
		expect(
			hasAgentContract(
				"<agent-contract>   </agent-contract>\nhello world\n</agent-contract>",
			),
		).toBe(false);
		expect(
			hasAgentContract(
				"<agent-contract>  </agent-contract>\n<agent-contract>rule</agent-contract>",
			),
		).toBe(true);
		expect(hasAgentContract("<agent-contract-extra>x</agent-contract>")).toBe(
			false,
		);
		const startedAt = performance.now();
		expect(hasAgentContract("<agent-contract>".repeat(500) + "a")).toBe(false);
		expect(performance.now() - startedAt).toBeLessThan(100);
		expect(
			(
				projectCognitionEnvelope({
					contractPresent: false,
					markdown: "<agent-contract>rule</agent-contract>",
					skillsIndex: [],
				}) as Record<string, unknown>
			).contractPresent,
		).toBe(false);
		expect(
			(
				projectCognitionEnvelope({
					markdown: "<agent-contract>\n1. Obey.\n</agent-contract>",
					governingIndex: [],
				}) as Record<string, unknown>
			).contractPresent,
		).toBe(true);
		expect(
			(
				projectCognitionEnvelope({
					markdown: "no contract here",
				}) as Record<string, unknown>
			).contractPresent,
		).toBe(false);
	});

	it("validates and normalizes lowercase knowledge: prefix only on knowledge_read/skill_read (not work_item_read)", () => {
		expect(normalizeKnowledgeId("knowledge:node-mcp-design")).toBe(
			"node-mcp-design",
		);
		expect(normalizeKnowledgeId("node-mcp-design")).toBe("node-mcp-design");
		for (const tool of ["knowledge_read", "skill_read"] as const) {
			expect(
				MCP_TOOL_INPUT_SCHEMAS[tool].safeParse({
					id: "knowledge:node-mcp-design",
				}).success,
			).toBe(true);
			for (const bad of [
				"knowledge:",
				"knowledge:.",
				"knowledge:..",
				"KNOWLEDGE:node-mcp-design",
				"Knowledge:node-mcp-design",
			]) {
				expect(
					MCP_TOOL_INPUT_SCHEMAS[tool].safeParse({ id: bad }).success,
					`${tool} should reject ${bad}`,
				).toBe(false);
			}
		}
		expect(
			MCP_READ_ROUTES.knowledge_read({ id: "knowledge:node-mcp-design" }),
		).toBe("/api/v1/knowledge/node-mcp-design?include=links");
		expect(MCP_READ_ROUTES.skill_read({ id: "knowledge:my-skill" })).toBe(
			"/api/v1/knowledge/my-skill",
		);
		expect(
			MCP_READ_ROUTES.work_item_read({ id: "knowledge:not-stripped" }),
		).toBe("/api/v1/work/items/knowledge%3Anot-stripped");
	});

	it("sorts extraTools by code-unit order and passes attribution only to write extraTools", async () => {
		const seenWriteCtx: Array<unknown> = [];
		const seenReadCtx: Array<unknown> = [];
		const extra: NodeMcpExtraTool<Attribution>[] = [
			{
				name: "a_read",
				description: "read",
				inputSchema: z.object({}),
				run: async (_args, ctx) => {
					seenReadCtx.push(ctx);
					return { status: 200, body: { ok: true } };
				},
			},
			{
				name: "Z_write",
				description: "write",
				inputSchema: z.object({}),
				authority: "custom.write",
				run: async (_args, ctx) => {
					seenWriteCtx.push(ctx);
					return { status: 200, body: { ok: true } };
				},
			},
		];
		const { handler, routeAttribution } = harness({ decision: "allow" }, extra);
		const listed = await rpc(handler, "tools/list");
		const names = listed.body.result.tools.map((t: { name: string }) => t.name);
		expect(names.slice(-2)).toEqual(["Z_write", "a_read"]);

		await callTool(handler, "a_read", {});
		expect(routeAttribution).not.toHaveBeenCalled();
		expect("attribution" in (seenReadCtx[0] as Record<string, unknown>)).toBe(
			false,
		);

		await callTool(handler, "Z_write", {});
		expect(routeAttribution).toHaveBeenCalledWith(caller.userId);
		expect(
			(seenWriteCtx[0] as { attribution?: Attribution }).attribution,
		).toEqual({ actorUserId: caller.userId, requester: null, runId: null });
	});

	it("returns 405 + Allow: POST + x-request-id on GET/DELETE, listChanged: false, and enforces ?toolset=", async () => {
		const extra: NodeMcpExtraTool<Attribution>[] = [
			{
				name: "poly_read",
				description: "read",
				inputSchema: z.object({}),
				run: async () => ({ status: 200, body: {} }),
			},
			{
				name: "poly_write",
				description: "write",
				inputSchema: z.object({}),
				authority: "poly.write",
				run: async () => ({ status: 200, body: {} }),
			},
		];
		const { handler } = harness({ decision: "allow" }, extra);
		for (const method of ["GET", "DELETE"] as const) {
			const res = await handler(
				new Request("https://node.internal/api/v1/mcp", { method }),
				{ caller, reqId: `req-${method}` },
			);
			expect(res.status).toBe(405);
			expect(res.headers.get("allow")).toBe("POST");
			expect(res.headers.get("x-request-id")).toBe(`req-${method}`);
		}

		const init = await rpc(handler, "initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "test", version: "0" },
		});
		expect(init.body.result.capabilities.tools.listChanged).toBe(false);

		const readRes = await handler(
			new Request("https://node.internal/api/v1/mcp?toolset=read", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					accept: "application/json",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/list",
					params: {},
				}),
			}),
			{ caller, reqId: "req-read" },
		);
		expect(readRes.status).toBe(200);
		expect(readRes.headers.get("x-request-id")).toBe("req-read");
		const readNames = (await readRes.json()).result.tools.map(
			(t: { name: string }) => t.name,
		);
		expect(readNames).toEqual([...CORE_MCP_READ_TOOL_NAMES, "poly_read"]);

		for (const queryString of [
			"?toolset=",
			"?toolset=bogus",
			"?toolset=read&toolset=full",
			"?toolset=read&toolset=read",
		]) {
			const badRes = await handler(
				new Request(`https://node.internal/api/v1/mcp${queryString}`, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						accept: "application/json",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "tools/list",
						params: {},
					}),
				}),
				{ caller, reqId: "req-bad-toolset" },
			);
			expect(badRes.status, queryString).toBe(400);
			expect(badRes.headers.get("x-request-id")).toBe("req-bad-toolset");
		}

		const fullRes = await handler(
			new Request("https://node.internal/api/v1/mcp?toolset=full", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					accept: "application/json",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/list",
					params: {},
				}),
			}),
			{ caller, reqId: "req-full" },
		);
		expect(fullRes.status).toBe(200);
		expect((await fullRes.json()).result.tools).toHaveLength(23);

		for (const blockedName of [
			"work_item_create",
			"knowledge_contribution_close",
			"knowledge_contribution_merge",
		]) {
			const blockedWriteRes = await handler(
				new Request("https://node.internal/api/v1/mcp?toolset=read", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						accept: "application/json",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 2,
						method: "tools/call",
						params: {
							name: blockedName,
							arguments:
								blockedName === "work_item_create"
									? { type: "task", title: "blocked" }
									: { id: "contrib-1", reason: "blocked" },
						},
					}),
				}),
				{ caller, reqId: "req-read-block" },
			);
			const blockedWriteBody = await blockedWriteRes.json();
			expect(
				Boolean(blockedWriteBody.error) ||
					Boolean(blockedWriteBody.result?.isError),
				blockedName,
			).toBe(true);
		}
	});

	it("branches defaultAction on conflict codes and gate_unmet missing values without a catch-all 409 artifact hint", async () => {
		const { handler, writes } = harness();
		const runErr = async (
			tool: "work_item_update" | "work_item_create",
			body: Record<string, unknown>,
		) => {
			vi.mocked(writes[tool]).mockResolvedValueOnce({ status: 409, body });
			const res = await callTool(
				handler,
				tool,
				tool === "work_item_update"
					? { id: "task.1", reason: "test", set: {} }
					: { type: "task", title: "x" },
			);
			return res.body.result.structuredContent as { action?: string };
		};

		expect(
			(await runErr("work_item_update", { error: "revision_conflict" })).action,
		).toMatch(/expectedRevision/i);
		expect(
			(
				await runErr("work_item_update", {
					error: "work_item_write_outcome_unknown",
				})
			).action,
		).toMatch(/never replay/i);
		expect(
			(
				await runErr("work_item_create", {
					error: "already exists",
					errorCode: "work_item_exists",
				})
			).action,
		).toMatch(/already exists/i);
		expect(
			(
				await runErr("work_item_update", {
					error: "gate_unmet",
					missing: "terminal",
				})
			).action,
		).toMatch(/terminal/i);
		expect(
			(
				await runErr("work_item_update", {
					error: "gate_unmet",
					missing: "path",
				})
			).action,
		).toMatch(/needs_triage/i);
		expect(
			(
				await runErr("work_item_update", {
					error: "gate_unmet",
					missing: "design_link",
				})
			).action,
		).toMatch(/specRefs/i);
		expect(
			(
				await runErr("work_item_update", {
					error: "gate_unmet",
					missing: "scores",
				})
			).action,
		).toMatch(/triage/i);
		expect(
			(
				await runErr("work_item_update", {
					error: "gate_unmet",
					missing: "pr_merged",
				})
			).action,
		).toMatch(/pr_merged/i);
		expect(
			(await runErr("work_item_update", { error: "generic_conflict" })).action,
		).toBeUndefined();
	});

	it("webmcp skips unregisterTool for names whose registration threw or rejected", async () => {
		const unregistered: string[] = [];
		let rejectLate!: (err: Error) => void;
		let resolveEarly!: (value: undefined) => void;
		const modelContext: ModelContextLike = {
			registerTool: (tool) => {
				if (tool.name === "node_whoami") throw new Error("already owned");
				if (tool.name === "goal_list")
					return Promise.reject(new Error("denied"));
				if (tool.name === "skill_list")
					return new Promise<undefined>((_res, rej) => {
						rejectLate = rej;
					});
				if (tool.name === "work_item_list")
					return new Promise<undefined>((res) => {
						resolveEarly = res;
					});
				return undefined;
			},
			unregisterTool: (name) => {
				unregistered.push(name);
			},
		};
		const cleanup = registerNodeWebMcpTools({
			modelContext,
			fetch: vi.fn() as unknown as typeof fetch,
		});
		resolveEarly(undefined);
		await Promise.resolve();
		await Promise.resolve();
		cleanup();
		rejectLate(new Error("late failure"));
		await Promise.resolve();
		await Promise.resolve();
		expect(unregistered).not.toContain("node_whoami");
		expect(unregistered).not.toContain("goal_list");
		expect(unregistered).not.toContain("skill_list");
		expect(unregistered).toContain("work_item_list");
		expect(unregistered).toContain("knowledge_read");
	});
});

describe("knowledge contribution lifecycle, RBAC wording, schema parity, and defaultAction (task.0313)", () => {
	it("contains no human-only merge prose and marks close destructive", () => {
		expect(NODE_MCP_INSTRUCTIONS).not.toMatch(/a human merges|human-only/i);
		for (const [name, desc] of Object.entries(MCP_TOOL_DESCRIPTIONS)) {
			expect(desc, name).not.toMatch(/a human merges|human-only/i);
		}
		expect(
			MCP_TOOL_ANNOTATIONS.knowledge_contribution_close.destructiveHint,
		).toBe(true);
	});

	it("validates nested contribution schemas strictly without .transform() so JSON Schema generation works", () => {
		for (const tool of [
			"knowledge_contribution_list",
			"knowledge_contribution_read",
			"knowledge_contribution_create",
			"knowledge_contribution_commit",
			"knowledge_contribution_close",
			"knowledge_contribution_merge",
		] as const) {
			expect(() => z.toJSONSchema(MCP_TOOL_INPUT_SCHEMAS[tool])).not.toThrow();
		}

		// Message rejects whitespace-only and control chars.
		const validEdit = {
			op: "insert",
			entry: {
				id: "valid-atom",
				domain: "meta",
				title: "Valid atom",
				content: "Body",
				entryType: "custom_signal",
			},
		};
		expect(
			MCP_TOOL_INPUT_SCHEMAS.knowledge_contribution_create.safeParse({
				message: "add atom",
				edits: [validEdit],
			}).success,
		).toBe(true);
		expect(
			MCP_TOOL_INPUT_SCHEMAS.knowledge_contribution_create.safeParse({
				message: "   ",
				edits: [validEdit],
			}).success,
		).toBe(false);
		expect(
			MCP_TOOL_INPUT_SCHEMAS.knowledge_contribution_create.safeParse({
				message: "line1\nline2",
				edits: [validEdit],
			}).success,
		).toBe(false);
		// Empty edits refused.
		expect(
			MCP_TOOL_INPUT_SCHEMAS.knowledge_contribution_create.safeParse({
				message: "empty",
				edits: [],
			}).success,
		).toBe(false);
		// Strict patch rejects gated fields.
		expect(
			MCP_TOOL_INPUT_SCHEMAS.knowledge_contribution_commit.safeParse({
				id: "contrib-1",
				message: "patch bad",
				edits: [
					{
						op: "patch",
						targetRowId: "valid-atom",
						entry: { useWhen: "trigger", content: "forbidden" },
					},
				],
			}).success,
		).toBe(false);
		expect(
			MCP_TOOL_INPUT_SCHEMAS.knowledge_contribution_commit.safeParse({
				id: "contrib-1",
				message: "patch good",
				edits: [
					{
						op: "patch",
						targetRowId: "valid-atom",
						entry: { useWhen: "trigger" },
					},
				],
			}).success,
		).toBe(true);
	});

	it("returns actionable defaultAction hints for contribution lifecycle errors", async () => {
		const { handler, reads, writes } = harness();
		vi.mocked(reads.knowledge_contribution_read).mockResolvedValueOnce({
			status: 404,
			body: { error: "not found" },
		});
		const nf = await callTool(handler, "knowledge_contribution_read", {
			id: "missing",
		});
		expect(nf.body.result.structuredContent.action).toMatch(
			/knowledge_contribution_list/,
		);

		vi.mocked(writes.knowledge_contribution_merge).mockResolvedValueOnce({
			status: 403,
			body: {
				error: "admin required",
				errorCode: "authz_denied",
				rbacAction: "knowledge.contributions.merge",
			},
		});
		const denied = await callTool(handler, "knowledge_contribution_merge", {
			id: "c1",
		});
		expect(denied.body.result.structuredContent.action).toMatch(
			/node admin.*isAdmin.*node_whoami/i,
		);
		expect(denied.body.result.structuredContent.action).not.toMatch(/owner/i);

		vi.mocked(writes.knowledge_contribution_close).mockResolvedValueOnce({
			status: 403,
			body: {
				error: "owner or admin required",
				errorCode: "authz_denied",
				rbacAction: "knowledge.contributions.close",
			},
		});
		const closeDenied = await callTool(
			handler,
			"knowledge_contribution_close",
			{ id: "c1", reason: "nope" },
		);
		expect(closeDenied.body.result.structuredContent.action).toMatch(
			/node admin or inbox owner.*isAdmin.*node_whoami/i,
		);

		vi.mocked(writes.knowledge_contribution_merge).mockResolvedValueOnce({
			status: 503,
			body: {
				error: "unavailable",
				errorCode: "authz_unavailable",
				rbacAction: "knowledge.contributions.merge",
			},
		});
		const unavail = await callTool(handler, "knowledge_contribution_merge", {
			id: "c1",
		});
		expect(unavail.body.result.structuredContent.action).toMatch(
			/authorization store/i,
		);

		vi.mocked(writes.knowledge_contribution_create).mockResolvedValueOnce({
			status: 409,
			body: { error: "exists", code: "entry_already_exists" },
		});
		const dup = await callTool(handler, "knowledge_contribution_create", {
			message: "dup",
			edits: [
				{
					op: "insert",
					entry: { id: "dup-atom", domain: "meta", title: "Dup", content: "x" },
				},
			],
		});
		expect(dup.body.result.structuredContent.action).toMatch(/op:'update'/);

		vi.mocked(writes.knowledge_contribution_create).mockResolvedValueOnce({
			status: 400,
			body: { error: "gate", code: "knowledge_gate_failed", issues: ["x"] },
		});
		const gate = await callTool(handler, "knowledge_contribution_create", {
			message: "gate",
			edits: [
				{
					op: "insert",
					entry: { id: "gate-atom", domain: "meta", title: "G", content: "x" },
				},
			],
		});
		expect(gate.body.result.structuredContent.action).toMatch(/gate rules/i);

		vi.mocked(writes.knowledge_contribution_create).mockResolvedValueOnce({
			status: 400,
			body: { error: "domain not registered" },
		});
		const noIssues = await callTool(handler, "knowledge_contribution_create", {
			message: "bad",
			edits: [
				{
					op: "insert",
					entry: { id: "bad-atom", domain: "nope", title: "B", content: "x" },
				},
			],
		});
		expect(noIssues.body.result.structuredContent.action).not.toMatch(/issues/);
	});

	it("exposes knowledge_citations and knowledge_contribution_status (remote #14, WebMCP #8), optional domain on knowledge_search, KNOWLEDGE_SEARCH event, and didYouMean-aware 404 defaultAction", async () => {
		expect(CORE_MCP_READ_TOOL_NAMES).toHaveLength(14);
		expect(CORE_MCP_READ_TOOL_NAMES).toContain("knowledge_citations");
		expect(CORE_MCP_READ_TOOL_NAMES).toContain("knowledge_contribution_status");
		expect(WEBMCP_TOOL_NAMES).toHaveLength(8);
		expect(WEBMCP_TOOL_NAMES).toContain("knowledge_citations");
		expect(WEBMCP_TOOL_NAMES).not.toContain("knowledge_contribution_status");
		expect(NODE_MCP_EVENTS.KNOWLEDGE_SEARCH).toBe("knowledge.search");

		expect(
			MCP_TOOL_INPUT_SCHEMAS.knowledge_citations.safeParse({
				id: "knowledge:node-template-architect",
				cursor: "opaque-c1",
			}).success,
		).toBe(true);
		expect(
			MCP_TOOL_INPUT_SCHEMAS.knowledge_citations.safeParse({ id: "task.0307" })
				.success,
		).toBe(true);
		for (const bad of [
			"knowledge:",
			"knowledge:.",
			"knowledge:..",
			"KNOWLEDGE:foo",
		]) {
			expect(
				MCP_TOOL_INPUT_SCHEMAS.knowledge_citations.safeParse({ id: bad })
					.success,
			).toBe(false);
		}
		expect(
			MCP_READ_ROUTES.knowledge_citations({
				id: "knowledge:node-template-architect",
				cursor: "c2",
			}),
		).toBe("/api/v1/citations/node-template-architect?cursor=c2");
		expect(MCP_READ_ROUTES.knowledge_citations({ id: "task.0307" })).toBe(
			"/api/v1/citations/task.0307",
		);
		expect(MCP_TOOL_DESCRIPTIONS.knowledge_citations).toMatch(/200/);
		expect(MCP_TOOL_DESCRIPTIONS.knowledge_citations).toMatch(/task\.0307/);

		expect(
			MCP_TOOL_INPUT_SCHEMAS.knowledge_search.safeParse({
				query: "context envelope",
			}).success,
		).toBe(true);
		expect(
			MCP_TOOL_INPUT_SCHEMAS.knowledge_search.safeParse({
				domain: "build-agents",
				entryTypes: ["rule", "design"],
				query: "context envelope",
				limit: 8,
			}).success,
		).toBe(true);
		expect(
			MCP_TOOL_INPUT_SCHEMAS.knowledge_search.safeParse({
				entryTypes: [""],
				query: "context envelope",
			}).success,
		).toBe(false);
		expect(MCP_TOOL_DESCRIPTIONS.knowledge_search).toMatch(/BM25F/);
		expect(MCP_TOOL_DESCRIPTIONS.knowledge_search).toMatch(/1-hop/);
		expect(MCP_TOOL_DESCRIPTIONS.knowledge_search).toMatch(/2-6 term/);
		expect(MCP_TOOL_DESCRIPTIONS.knowledge_search).toMatch(/default 8/);
		expect(
			MCP_TOOL_INPUT_SCHEMAS.knowledge_contribution_status.safeParse({
				ids: ["contrib-1"],
				includeOpen: false,
				checkMerge: true,
			}).success,
		).toBe(true);

		const { handler, reads } = harness();
		const statusRes = await callTool(handler, "knowledge_contribution_status", {
			includeOpen: true,
		});
		expect(statusRes.status).toBe(200);
		expect(reads.knowledge_contribution_status).toHaveBeenCalledWith(
			{ includeOpen: true },
			expect.anything(),
		);
		vi.mocked(reads.knowledge_read).mockResolvedValueOnce({
			status: 404,
			body: {
				error: "not found",
				didYouMean: [
					"agent-contract-design-basis",
					"INJECTED TEXT; drop table",
					"knowledge-confidence-policy",
					"third-slug",
					"fourth-ignored",
				],
			},
		});
		const kSuggest = await callTool(handler, "knowledge_read", {
			id: "agent-contract",
		});
		expect(kSuggest.body.result.structuredContent.action).toContain(
			"agent-contract-design-basis",
		);
		expect(kSuggest.body.result.structuredContent.action).toContain(
			"third-slug",
		);
		expect(kSuggest.body.result.structuredContent.action).not.toContain(
			"INJECTED",
		);
		expect(kSuggest.body.result.structuredContent.action).not.toContain(
			"fourth-ignored",
		);
		expect(kSuggest.body.result.structuredContent.didYouMean).toEqual([
			"agent-contract-design-basis",
			"knowledge-confidence-policy",
			"third-slug",
		]);

		vi.mocked(reads.knowledge_read).mockResolvedValueOnce({
			status: 404,
			body: { error: "not found" },
		});
		const kPlain = await callTool(handler, "knowledge_read", {
			id: "missing-atom",
		});
		expect(kPlain.body.result.structuredContent.action).toMatch(
			/cross-domain/i,
		);
		expect(kPlain.body.result.structuredContent.action).toMatch(
			/knowledge_contribution_list/,
		);

		vi.mocked(reads.skill_read).mockResolvedValueOnce({
			status: 404,
			body: { error: "not found", didYouMean: ["node-template-architect"] },
		});
		const sSuggest = await callTool(handler, "skill_read", {
			id: "node-template-arch",
		});
		expect(sSuggest.body.result.structuredContent.action).toContain(
			"node-template-architect",
		);
		expect(sSuggest.body.result.structuredContent.action).toContain(
			"skill_list",
		);

		vi.mocked(reads.skill_read).mockResolvedValueOnce({
			status: 404,
			body: { error: "not found" },
		});
		const sPlain = await callTool(handler, "skill_read", {
			id: "missing-skill",
		});
		expect(sPlain.body.result.structuredContent.action).toContain("skill_list");
		expect(sPlain.body.result.structuredContent.action).toMatch(
			/knowledge_search/,
		);

		// Ensure no human-only merge phrasing sneaks into instructions or descriptions.
		for (const text of [
			NODE_MCP_INSTRUCTIONS,
			...Object.values(MCP_TOOL_DESCRIPTIONS),
		]) {
			expect(text).not.toMatch(/human[- ]only/i);
		}
	});
});

describe("allowedWriteTools write allowlist filtering", () => {
	function harnessWithAllowed(
		allowedWriteTools?: ReadonlySet<string> | readonly string[],
		extraTools?: readonly NodeMcpExtraTool[],
	) {
		const reads = Object.fromEntries(
			CORE_MCP_READ_TOOL_NAMES.map((n) => [
				n,
				vi.fn(async () => ({ status: 200, body: { tool: n } })),
			]),
		) as unknown as NodeMcpDeps<Attribution>["reads"];
		const writes = Object.fromEntries(
			CORE_MCP_WRITE_TOOL_NAMES.map((n) => [
				n,
				vi.fn(async () => ({ status: 201, body: { wrote: n } })),
			]),
		) as unknown as NodeMcpDeps<Attribution>["writes"];
		const authorizeRoute = vi.fn(async () => ({ decision: "allow" as const }));
		const routeAttribution = vi.fn(
			(actorUserId: string): Attribution => ({
				actorUserId,
				requester: null,
				runId: null,
			}),
		);
		const log = { info: vi.fn(), warn: vi.fn() };
		const handler = createNodeMcpHandler<Attribution>({
			serverInfo: { name: "test-node", version: "0.0.0" },
			reads,
			writes,
			authorizeRoute,
			routeAttribution,
			log,
			extraTools,
			...(allowedWriteTools !== undefined ? { allowedWriteTools } : {}),
		});
		return { handler, reads, writes, authorizeRoute };
	}

	it("narrows listed writes and extra write tools, keeps reads, and rejects hidden calls before handler execution", async () => {
		const extraWriteRun = vi.fn(async () => ({
			status: 200,
			body: { ok: true },
		}));
		const extraReadRun = vi.fn(async () => ({
			status: 200,
			body: { ok: true },
		}));
		const extra: NodeMcpExtraTool[] = [
			{
				name: "extra_write",
				description: "extra write",
				inputSchema: z.object({}),
				authority: "extra.write",
				run: extraWriteRun,
			},
			{
				name: "extra_read",
				description: "extra read",
				inputSchema: z.object({}),
				run: extraReadRun,
			},
		];

		const narrowed = harnessWithAllowed(["work_item_artifact_record"], extra);
		const narrowedList = await rpc(narrowed.handler, "tools/list");
		const narrowedNames: string[] = narrowedList.body.result.tools.map(
			(t: { name: string }) => t.name,
		);
		expect(narrowedNames.sort()).toEqual(
			[
				...CORE_MCP_READ_TOOL_NAMES,
				"extra_read",
				"work_item_artifact_record",
			].sort(),
		);
		const hiddenCore = await callTool(narrowed.handler, "work_item_update", {
			id: "task.1",
			reason: "r",
			set: { status: "needs_triage" },
		});
		expect(hiddenCore.body.error ?? hiddenCore.body.result).toBeDefined();
		expect(narrowed.writes.work_item_update).not.toHaveBeenCalled();
		expect(narrowed.authorizeRoute).not.toHaveBeenCalled();

		const hiddenExtra = await callTool(narrowed.handler, "extra_write", {});
		expect(hiddenExtra.body.error ?? hiddenExtra.body.result).toBeDefined();
		expect(extraWriteRun).not.toHaveBeenCalled();

		const empty = harnessWithAllowed([], extra);
		const emptyList = await rpc(empty.handler, "tools/list");
		expect(
			emptyList.body.result.tools.map((t: { name: string }) => t.name).sort(),
		).toEqual([...CORE_MCP_READ_TOOL_NAMES, "extra_read"].sort());

		const readOnlyReq = new Request(
			"https://node.internal/api/v1/mcp?toolset=read",
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/list",
					params: {},
				}),
			},
		);
		const readOnlyRes = await (
			await narrowed.handler(readOnlyReq, { caller, reqId: "req-ro" })
		).json();
		expect(
			readOnlyRes.result.tools.map((t: { name: string }) => t.name).sort(),
		).toEqual([...CORE_MCP_READ_TOOL_NAMES, "extra_read"].sort());

		const omitted = harnessWithAllowed(undefined, extra);
		const omittedList = await rpc(omitted.handler, "tools/list");
		expect(omittedList.body.result.tools).toHaveLength(
			CORE_MCP_TOOL_NAMES.length + extra.length,
		);
	});
});
