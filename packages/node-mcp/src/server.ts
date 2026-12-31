// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/node-mcp/server`
 * Purpose: `createNodeMcpHandler`: one stateless Streamable HTTP MCP request in, one `Response` out, over the node's own handlers.
 * Scope: Protocol (the official SDK), instructions, allowlist, Origin check, per-call write door, additive error normalization, and log events. Never a store or a route.
 * Invariants:
 *   - STATELESS_CONTAINERS: a fresh `McpServer` and `WebStandardStreamableHTTPServerTransport` per request (`sessionIdGenerator: undefined`, JSON responses).
 *   - MCP_EXPLICIT_ALLOWLIST: only `CORE_MCP_TOOL_NAMES` plus non-banned, non-colliding sorted extra tools are registered.
 *   - SAME_AUTHORITY_PLANE: a scope-gated write tool calls `authorizeRoute({ toolId, routeId: "mcp.<tool>", userId, via })` and runs its port only on allow; service-gated write tools skip `authorizeRoute` and enforce RBAC inside the owning service.
 *   - DIRECT_CALLER_ATTRIBUTION: a write port gets `routeAttribution(caller.userId)`; no requester, no run id.
 *   - STABLE_CONTEXT_ENVELOPE: `>=400` errors normalize additively to `{ status, code, error, retryable, action }` without dropping owner fields like `issues`.
 *   - ORIGIN_CHECK: a present `Origin` must equal the request origin or an allowed origin, else 403 before the protocol runs.
 *   - NO_SECRETS_IN_LOGS: events carry ids, names, outcomes, durations, and bounded slug `errorCode` (`^[a-z0-9_.-]{1,64}$`) only.
 * Side-effects: IO (calls the host ports; emits log lines through the injected logger)
 * Links: https://node-template.cognidao.org/knowledge/node-mcp-design
 * @public
 */

import {
	DEFAULT_MAX_REQUEST_BODY_SIZE,
	isJsonContentType,
	McpServer,
	readRequestBody,
	WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { NODE_MCP_EVENTS } from "./events";
import {
	CORE_MCP_READ_TOOL_NAMES,
	CORE_MCP_TOOL_NAMES,
	CORE_MCP_WRITE_TOOL_NAMES,
	isBannedMcpToolName,
	MCP_TOOL_ANNOTATIONS,
	MCP_TOOL_DESCRIPTIONS,
	MCP_TOOL_INPUT_SCHEMAS,
	MCP_TOOL_TITLES,
	MCP_WRITE_TOOL_AUTHORITY,
	NODE_MCP_INSTRUCTIONS,
} from "./tools";
import type {
	NodeMcpCallContext,
	NodeMcpDeps,
	NodeMcpRequestContext,
	NodeMcpToolResult,
} from "./types";

type ToolResult = {
	content: { type: "text"; text: string }[];
	structuredContent?: Record<string, unknown>;
	isError?: boolean;
};

const BOUNDED_ERROR_SLUG = /^[a-z0-9_.-]{1,64}$/;

const STATUS_ERROR_SLUGS: Readonly<Record<number, string>> = {
	400: "bad_request",
	401: "unauthorized",
	403: "forbidden",
	404: "not_found",
	409: "conflict",
	422: "unprocessable_entity",
	429: "rate_limited",
	500: "internal_error",
	503: "service_unavailable",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorCodeOf(result: NodeMcpToolResult): string | undefined {
	if (result.status < 400) return undefined;
	const body = result.body;
	if (isPlainObject(body)) {
		for (const key of ["code", "errorCode", "error"] as const) {
			const candidate = body[key];
			if (typeof candidate === "string" && BOUNDED_ERROR_SLUG.test(candidate))
				return candidate;
		}
	}
	return STATUS_ERROR_SLUGS[result.status] ?? `http_${result.status}`;
}

const VALID_DID_YOU_MEAN_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+){0,7}$/;
const MAX_DID_YOU_MEAN = 3;

function parseDidYouMean(raw: unknown): readonly string[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const valid: string[] = [];
	for (const entry of raw) {
		if (
			typeof entry === "string" &&
			entry.length <= 64 &&
			VALID_DID_YOU_MEAN_SLUG.test(entry) &&
			!valid.includes(entry)
		) {
			valid.push(entry);
			if (valid.length >= MAX_DID_YOU_MEAN) break;
		}
	}
	return valid.length > 0 ? valid : undefined;
}

function defaultAction(
	tool: string,
	status: number,
	code: string,
	missing?: string,
	hasIssues = false,
	didYouMean?: readonly string[],
): string | undefined {
	if (status === 404) {
		if (tool === "knowledge_read") {
			if (didYouMean?.length) {
				return `Try didYouMean ids (${didYouMean.join(", ")}), search cross-domain with knowledge_search(query), or check knowledge_index(domain).`;
			}
			return "Search cross-domain with knowledge_search(query), check open diffs with knowledge_contribution_list, browse with knowledge_index(domain), or verify whether the atom lives on the upstream hub.";
		}
		if (tool === "skill_read") {
			if (didYouMean?.length) {
				return `Try didYouMean ids (${didYouMean.join(", ")}), list skills with skill_list, or search with knowledge_search(query).`;
			}
			return "List skills with skill_list, search cross-domain with knowledge_search(query), or check valid ids with knowledge_index(domain).";
		}
		if (
			tool === "work_item_read" ||
			tool === "work_item_update" ||
			tool === "work_item_artifact_record"
		) {
			return "List valid work item ids with work_item_list.";
		}
		if (
			tool === "knowledge_contribution_read" ||
			tool === "knowledge_contribution_commit" ||
			tool === "knowledge_contribution_close" ||
			tool === "knowledge_contribution_merge"
		) {
			return "List valid contribution inbox ids with knowledge_contribution_list(state: 'all').";
		}
	}
	if (status === 403 && code === "authz_denied") {
		const requirement =
			tool === "knowledge_contribution_close"
				? "node admin or inbox owner"
				: "node admin";
		return `Caller lacks the required RBAC role (${requirement}). Inspect isAdmin status and grants with node_whoami.`;
	}
	if (status === 503 && code === "authz_unavailable") {
		return "Retry shortly; the authorization store did not answer.";
	}
	if (code === "revision_conflict") {
		return "Re-read the item with work_item_read, reconcile, and retry with the new expectedRevision.";
	}
	if (code === "work_item_write_outcome_unknown") {
		return "Write outcome is unknown; inspect the item with work_item_read before deciding whether to retry. Never replay blindly.";
	}
	if (code === "work_item_exists") {
		return "Item id already exists; read or update the existing work item instead of creating a duplicate.";
	}
	if (code === "entry_already_exists") {
		return "Row id already exists on main or this branch; use op:'update' or op:'patch' instead of op:'insert'.";
	}
	if (code === "knowledge_gate_failed") {
		return "Inspect the failing gate rules in issues, fix the edit content or citations, and retry.";
	}
	if (code === "gate_unmet") {
		switch (missing) {
			case "terminal":
				return "Item is in a terminal status (done or cancelled); file a new item instead.";
			case "path":
				return "Move back to needs_triage first to change the item's path.";
			case "design_link":
				return "Attach a typed `knowledge:<atom-id>` entry in set.specRefs before leaving needs_design_review.";
			case "scores":
			case "goal_label":
			case "moves_or_gap":
				return "Fill all six triage scores, a `goal:` label, and `moves` or a measurement gap in the triage artifact note.";
			case "pr":
			case "pr_merged":
			case "inbox_merged":
			case "children":
				return `Satisfy the required '${missing}' gate condition before advancing status.`;
			default:
				return "Record the required stage exit artifact with work_item_artifact_record before advancing status.";
		}
	}
	if (status === 400 || status === 422) {
		return hasIssues
			? "Fix the invalid fields in issues and retry."
			: "Check the error message and input arguments, then retry.";
	}
	if (status === 429 || status === 503 || status >= 500)
		return "Transient backend or rate limit error; retry shortly.";
	return undefined;
}

function normalizeToolError(
	tool: string,
	result: NodeMcpToolResult,
): Record<string, unknown> {
	const code = errorCodeOf(result) ?? "internal_error";
	const base = isPlainObject(result.body)
		? result.body
		: { error: result.body ?? code };
	const retryable =
		typeof base.retryable === "boolean"
			? base.retryable
			: result.status === 429 || result.status === 503 || result.status >= 500;
	const missing = typeof base.missing === "string" ? base.missing : undefined;
	const hasIssues = Array.isArray(base.issues) && base.issues.length > 0;
	const didYouMean = parseDidYouMean(base.didYouMean);
	const action =
		typeof base.action === "string" && base.action.trim().length > 0
			? base.action
			: defaultAction(
					tool,
					result.status,
					code,
					missing,
					hasIssues,
					didYouMean,
				);
	const { didYouMean: _rawDidYouMean, ...rest } = base;
	return {
		...rest,
		...(didYouMean ? { didYouMean } : {}),
		status: result.status,
		code,
		error: typeof base.error === "string" ? base.error : code,
		retryable,
		...(action ? { action } : {}),
	};
}

function toToolResult(tool: string, result: NodeMcpToolResult): ToolResult {
	const ok = result.status >= 200 && result.status < 300;
	const payload = ok ? result.body : normalizeToolError(tool, result);
	return {
		content: [{ type: "text", text: JSON.stringify(payload ?? null) }],
		...(isPlainObject(payload) ? { structuredContent: payload } : {}),
		...(ok ? {} : { isError: true }),
	};
}

function originOf(value: string): string | null {
	try {
		return new URL(value).origin;
	} catch {
		return null;
	}
}

function jsonRpcError(
	status: number,
	code: number,
	message: string,
	reqId: string,
	extraHeaders?: Record<string, string>,
): Response {
	return new Response(
		JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }),
		{
			status,
			headers: {
				"content-type": "application/json",
				"cache-control": "no-store",
				"x-request-id": reqId,
				...extraHeaders,
			},
		},
	);
}

function withRequestId(response: Response, reqId: string): Response {
	const headers = new Headers(response.headers);
	headers.set("x-request-id", reqId);
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

const ALLOWED_LOG_METHODS = new Set([
	"initialize",
	"notifications/initialized",
	"ping",
	"tools/list",
	"tools/call",
]);

function methodOf(body: unknown): string {
	if (Array.isArray(body)) return "batch";
	if (
		isPlainObject(body) &&
		typeof body.method === "string" &&
		ALLOWED_LOG_METHODS.has(body.method)
	) {
		return body.method;
	}
	return "unknown";
}

function errorNameOf(error: unknown): string {
	if (!(error instanceof Error) || typeof error.name !== "string") {
		return "unknown_error";
	}
	const lowered = error.name.toLowerCase();
	return BOUNDED_ERROR_SLUG.test(lowered) ? lowered : "unknown_error";
}

/**
 * The MCP SDK's Streamable HTTP transport rejects POST requests without `text/event-stream` in `Accept`
 * with 406 even when `enableJsonResponse: true`. Normalize JSON-only callers in stateless JSON mode.
 */
function normalizeAcceptForJsonMode(request: Request): Request {
	if (request.method !== "POST") return request;
	const accept = request.headers.get("accept") ?? "";
	if (accept.includes("text/event-stream")) return request;
	if (!accept.includes("application/json") && !accept.includes("*/*"))
		return request;
	const headers = new Headers(request.headers);
	headers.set(
		"accept",
		accept.includes("application/json")
			? `${accept}, text/event-stream`
			: "application/json, text/event-stream",
	);
	return new Request(request.url, {
		method: request.method,
		headers,
		signal: request.signal,
	});
}

/** Build the per-node MCP handler once; call it once per HTTP request. Refuses a banned or colliding extra tool at build time. */
export function createNodeMcpHandler<TAttribution>(
	deps: NodeMcpDeps<TAttribution>,
): (request: Request, context: NodeMcpRequestContext) => Promise<Response> {
	const coreNames = new Set<string>(CORE_MCP_TOOL_NAMES);
	const extraTools = [...(deps.extraTools ?? [])];
	for (const tool of extraTools) {
		if (isBannedMcpToolName(tool.name))
			throw new Error(
				`MCP_EXPLICIT_ALLOWLIST: extra tool "${tool.name}" is banned`,
			);
		if (coreNames.has(tool.name))
			throw new Error(
				`MCP_EXPLICIT_ALLOWLIST: extra tool "${tool.name}" collides with a core tool`,
			);
		coreNames.add(tool.name);
	}
	extraTools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	const allowedOrigins = new Set(
		(deps.allowedOrigins ?? [])
			.map(originOf)
			.filter((o): o is string => o !== null),
	);
	const instructions = deps.instructions ?? NODE_MCP_INSTRUCTIONS;
	const allowedWriteTools =
		deps.allowedWriteTools === undefined
			? null
			: new Set(deps.allowedWriteTools);

	return async (request, { caller, reqId }) => {
		const startedAt = performance.now();
		const logRequest = (
			method: string,
			status: number,
			outcome: string,
			errorName?: string,
		) =>
			(status >= 500 ? deps.log.warn : deps.log.info).call(
				deps.log,
				{
					event: NODE_MCP_EVENTS.MCP_REQUEST,
					reqId,
					method,
					outcome,
					status,
					durationMs: Math.round(performance.now() - startedAt),
					callerVia: caller.via,
					...(errorName ? { errorName } : {}),
				},
				NODE_MCP_EVENTS.MCP_REQUEST,
			);

		const origin = request.headers.get("origin");
		if (origin !== null) {
			const requestOrigin = originOf(request.url);
			const given = originOf(origin);
			if (
				given === null ||
				(given !== requestOrigin && !allowedOrigins.has(given))
			) {
				logRequest("unknown", 403, "origin_denied");
				return jsonRpcError(
					403,
					-32000,
					"Forbidden: Origin not allowed",
					reqId,
				);
			}
		}

		if (request.method !== "POST") {
			logRequest("unknown", 405, "method_not_allowed");
			return jsonRpcError(405, -32000, "Method Not Allowed: use POST", reqId, {
				allow: "POST",
			});
		}

		const toolsetValues = new URL(request.url).searchParams.getAll("toolset");
		let readOnlyToolset = false;
		if (toolsetValues.length > 1) {
			logRequest("unknown", 400, "invalid_toolset");
			return jsonRpcError(
				400,
				-32000,
				"Invalid query: toolset must not be repeated",
				reqId,
			);
		}
		if (toolsetValues.length === 1) {
			const toolset = toolsetValues[0];
			if (toolset === "read") {
				readOnlyToolset = true;
			} else if (toolset !== "full") {
				logRequest("unknown", 400, "invalid_toolset");
				return jsonRpcError(
					400,
					-32000,
					"Invalid query: toolset must be 'full' or 'read'",
					reqId,
				);
			}
		}

		if (!isJsonContentType(request.headers.get("content-type"))) {
			logRequest("unknown", 415, "unsupported_media_type");
			return jsonRpcError(
				415,
				-32000,
				"Unsupported Media Type: Content-Type must be application/json",
				reqId,
			);
		}
		let body: Awaited<ReturnType<typeof readRequestBody>>;
		try {
			body = await readRequestBody(request, DEFAULT_MAX_REQUEST_BODY_SIZE);
		} catch (error) {
			const aborted = request.signal.aborted;
			const status = aborted ? 499 : 400;
			logRequest(
				"unknown",
				status,
				aborted ? "client_aborted" : "stream_error",
				errorNameOf(error),
			);
			return jsonRpcError(
				status,
				-32700,
				aborted ? "Request aborted" : "Error reading request body",
				reqId,
			);
		}
		if (body.tooLarge) {
			logRequest("unknown", 413, "payload_too_large");
			return jsonRpcError(
				413,
				-32000,
				`Payload Too Large: Request body exceeds ${DEFAULT_MAX_REQUEST_BODY_SIZE} bytes`,
				reqId,
			);
		}
		let parsedBody: unknown;
		try {
			parsedBody = JSON.parse(body.text);
		} catch {
			logRequest("unknown", 400, "parse_error");
			return jsonRpcError(400, -32700, "Parse error: Invalid JSON", reqId);
		}
		const method = methodOf(parsedBody);
		const callContext: NodeMcpCallContext = { caller, request };

		const runTool = async (
			tool: string,
			authority: string | undefined,
			isWrite: boolean,
			run: (
				attribution: TAttribution | undefined,
			) => Promise<NodeMcpToolResult>,
		): Promise<ToolResult> => {
			const toolStartedAt = performance.now();
			const logTool = (
				outcome: string,
				status: number,
				errorCode?: string,
				errorName?: string,
			) =>
				(outcome === "success" ? deps.log.info : deps.log.warn).call(
					deps.log,
					{
						event: NODE_MCP_EVENTS.MCP_TOOL_CALL,
						reqId,
						tool,
						outcome,
						status,
						durationMs: Math.round(performance.now() - toolStartedAt),
						callerVia: caller.via,
						...(errorCode ? { errorCode } : {}),
						...(errorName ? { errorName } : {}),
					},
					NODE_MCP_EVENTS.MCP_TOOL_CALL,
				);
			try {
				if (authority !== undefined) {
					const decision = await deps.authorizeRoute({
						toolId: authority,
						routeId: `mcp.${tool}`,
						userId: caller.userId,
						via: caller.via,
					});
					if (decision.decision !== "allow") {
						const rawCode =
							"code" in decision && typeof decision.code === "string"
								? decision.code
								: undefined;
						const unavailable = rawCode === "authz_unavailable";
						const status = unavailable ? 503 : 403;
						const safeCode =
							rawCode && BOUNDED_ERROR_SLUG.test(rawCode)
								? rawCode
								: unavailable
									? "authz_unavailable"
									: "policy_denied";
						logTool("denied", status, safeCode);
						return toToolResult(tool, {
							status,
							body: {
								error: safeCode,
								code: safeCode,
								retryable: unavailable,
								action: unavailable
									? "Retry shortly; the grant store did not answer."
									: "Ask an admin for the scope this tool needs (POST /api/v1/agent/access-requests), then retry. Check your grants with node_whoami.",
							},
						});
					}
				}
				const attribution = isWrite
					? deps.routeAttribution(caller.userId)
					: undefined;
				const result = await run(attribution);
				const errorCode = errorCodeOf(result);
				logTool(errorCode ? "error" : "success", result.status, errorCode);
				return toToolResult(tool, result);
			} catch (error) {
				logTool("error", 500, "internal_error", errorNameOf(error));
				return toToolResult(tool, {
					status: 500,
					body: {
						error: "internal_error",
						code: "internal_error",
						retryable: true,
					},
				});
			}
		};

		const server = new McpServer(deps.serverInfo, {
			capabilities: { tools: { listChanged: false } },
			instructions,
		});
		for (const name of CORE_MCP_READ_TOOL_NAMES) {
			server.registerTool(
				name,
				{
					title: MCP_TOOL_TITLES[name],
					description: MCP_TOOL_DESCRIPTIONS[name],
					inputSchema: MCP_TOOL_INPUT_SCHEMAS[name],
					annotations: MCP_TOOL_ANNOTATIONS[name],
				},
				async (args: Record<string, unknown>) =>
					runTool(name, undefined, false, () =>
						deps.reads[name](args, callContext),
					),
			);
		}
		if (!readOnlyToolset) {
			for (const name of CORE_MCP_WRITE_TOOL_NAMES) {
				if (allowedWriteTools && !allowedWriteTools.has(name)) continue;
				const authority = (
					MCP_WRITE_TOOL_AUTHORITY as Readonly<
						Record<string, string | undefined>
					>
				)[name];
				server.registerTool(
					name,
					{
						title: MCP_TOOL_TITLES[name],
						description: MCP_TOOL_DESCRIPTIONS[name],
						inputSchema: MCP_TOOL_INPUT_SCHEMAS[name],
						annotations: MCP_TOOL_ANNOTATIONS[name],
					},
					async (args: Record<string, unknown>) =>
						runTool(name, authority, true, (attribution) =>
							deps.writes[name](args, {
								...callContext,
								attribution: attribution as TAttribution,
							}),
						),
				);
			}
		}
		for (const tool of extraTools) {
			const readOnly = tool.authority === undefined;
			if (
				!readOnly &&
				(readOnlyToolset ||
					(allowedWriteTools && !allowedWriteTools.has(tool.name)))
			)
				continue;
			server.registerTool(
				tool.name,
				{
					...(tool.title ? { title: tool.title } : {}),
					description: tool.description,
					inputSchema: tool.inputSchema,
					annotations: {
						readOnlyHint: readOnly,
						destructiveHint: false,
						idempotentHint: readOnly,
						openWorldHint: false,
						...tool.annotations,
					},
				},
				async (args: Record<string, unknown>) =>
					runTool(tool.name, tool.authority, !readOnly, (attribution) =>
						tool.run(
							args,
							readOnly ? callContext : { ...callContext, attribution },
						),
					),
			);
		}

		const transport = new WebStandardStreamableHTTPServerTransport({
			sessionIdGenerator: undefined,
			enableJsonResponse: true,
		});
		const transportRequest = normalizeAcceptForJsonMode(request);
		try {
			await server.connect(transport);
			const response = await transport.handleRequest(transportRequest, {
				parsedBody,
			});
			logRequest(
				method,
				response.status,
				response.status < 400 ? "success" : "error",
			);
			return withRequestId(response, reqId);
		} catch (error) {
			logRequest(method, 500, "error", errorNameOf(error));
			return jsonRpcError(500, -32603, "Internal error", reqId);
		} finally {
			await server.close().catch(() => undefined);
		}
	};
}
