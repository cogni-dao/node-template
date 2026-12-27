// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/node-mcp/webmcp`
 * Purpose: Browser WebMCP: register the 7 read-only node tools on the W3C `modelContext` of an open tab, each a same-origin GET of the node's own route.
 * Scope: Client only ("use client"). Registers on mount, unregisters on unmount, does nothing when the browser has no `modelContext`.
 * Invariants:
 *   - CLIENT_BUNDLE_ZERO_SERVER_SDK: imports only react, zod and `./tools`; never `@modelcontextprotocol/server`, a Node built-in or a server adapter.
 *   - READ_ONLY: only `WEBMCP_TOOL_NAMES`, all `readOnlyHint: true`; every call is a GET with `credentials: "same-origin"`.
 *   - CLEAN_UNREGISTER: the returned cleanup aborts the registration signal and calls any legacy `unregister` handle or `unregisterTool`.
 * Side-effects: IO (fetch on tool execution; registers tools on the page's model context)
 * Links: https://node-template.cognidao.org/knowledge/node-mcp-design, https://webmachinelearning.github.io/webmcp/
 * @public
 */

"use client";

import { useEffect } from "react";
import { z } from "zod";
import {
	MCP_READ_ROUTES,
	MCP_TOOL_DESCRIPTIONS,
	MCP_TOOL_INPUT_SCHEMAS,
	narrowToSkills,
	WEBMCP_TOOL_NAMES,
	type WebMcpToolName,
} from "./tools";

/** The W3C tool shape this provider registers. */
export interface WebMcpTool {
	readonly name: string;
	readonly description: string;
	readonly inputSchema: object;
	readonly annotations: { readonly readOnlyHint: true };
	execute(input: Record<string, unknown>): Promise<unknown>;
}

/** The part of the W3C `ModelContext` the provider uses, plus the older origin-trial handle and `unregisterTool`. */
export interface ModelContextLike {
	registerTool(tool: WebMcpTool, options?: { signal?: AbortSignal }): unknown;
	unregisterTool?(name: string): unknown;
}

export interface RegisterNodeWebMcpOptions {
	/** Defaults to `document.modelContext ?? navigator.modelContext`. */
	readonly modelContext?: ModelContextLike;
	/** Defaults to the global `fetch`. */
	readonly fetch?: typeof fetch;
}

function browserModelContext(): ModelContextLike | undefined {
	const doc =
		typeof document === "undefined"
			? undefined
			: (document as unknown as { modelContext?: ModelContextLike });
	const nav =
		typeof navigator === "undefined"
			? undefined
			: (navigator as unknown as { modelContext?: ModelContextLike });
	return doc?.modelContext ?? nav?.modelContext;
}

function hasUnregister(value: unknown): value is { unregister(): unknown } {
	return (
		typeof (value as { unregister?: unknown } | null)?.unregister === "function"
	);
}

function webMcpInputSchema(name: WebMcpToolName): object {
	const { $schema: _, ...schema } = z.toJSONSchema(
		MCP_TOOL_INPUT_SCHEMAS[name],
	) as Record<string, unknown>;
	return schema;
}

async function readRoute(
	fetcher: typeof fetch,
	name: WebMcpToolName,
	input: Record<string, unknown>,
): Promise<unknown> {
	const validated = MCP_TOOL_INPUT_SCHEMAS[name].safeParse(input);
	if (!validated.success) {
		throw new Error(
			`${name} invalid input: ${validated.error.issues[0]?.message ?? "invalid arguments"}`,
		);
	}
	const response = await fetcher(
		MCP_READ_ROUTES[name](validated.data as Record<string, unknown>),
		{
			method: "GET",
			credentials: "same-origin",
			headers: { accept: "application/json" },
		},
	);
	const body: unknown = await response.json().catch(() => null);
	if (!response.ok) {
		const parsed = body as {
			error?: unknown;
			code?: unknown;
			action?: unknown;
		} | null;
		const code = parsed?.code ?? parsed?.error;
		const action =
			typeof parsed?.action === "string" ? ` — ${parsed.action}` : "";
		throw new Error(
			`${name} failed: HTTP ${response.status}${typeof code === "string" ? ` ${code}` : ""}${action}`,
		);
	}
	if (name === "skill_list") return narrowToSkills(body);
	return body;
}

/** Register the 7 read-only tools. Returns the cleanup. A browser without `modelContext` gets a no-op cleanup. */
export function registerNodeWebMcpTools(
	options: RegisterNodeWebMcpOptions = {},
): () => void {
	const modelContext = options.modelContext ?? browserModelContext();
	if (!modelContext) return () => undefined;
	const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
	const controller = new AbortController();
	const handles: unknown[] = [];
	const ownedNames = new Set<WebMcpToolName>();

	for (const name of WEBMCP_TOOL_NAMES) {
		const tool: WebMcpTool = {
			name,
			description: MCP_TOOL_DESCRIPTIONS[name],
			inputSchema: webMcpInputSchema(name),
			annotations: { readOnlyHint: true },
			execute: (input) => readRoute(fetcher, name, input ?? {}),
		};
		try {
			const handle = modelContext.registerTool(tool, {
				signal: controller.signal,
			});
			if (handle instanceof Promise) {
				handle
					.then((resolved) => {
						if (controller.signal.aborted) {
							if (hasUnregister(resolved)) {
								try {
									resolved.unregister();
								} catch {
									// Already gone.
								}
							}
							return;
						}
						ownedNames.add(name);
						handles.push(resolved);
					})
					.catch(() => {
						// Registration rejected; name was never added to ownedNames.
					});
			} else {
				ownedNames.add(name);
				handles.push(handle);
			}
		} catch {
			// A page that already registered this name keeps its own tool.
		}
	}

	return () => {
		controller.abort();
		for (const handle of handles) {
			if (hasUnregister(handle)) {
				try {
					handle.unregister();
				} catch {
					// Already gone.
				}
			}
		}
		if (typeof modelContext.unregisterTool === "function") {
			for (const name of ownedNames) {
				try {
					const result = modelContext.unregisterTool(name);
					if (result instanceof Promise) result.catch(() => undefined);
				} catch {
					// Already gone.
				}
			}
		}
	};
}

/** Mount once in the client providers. Renders nothing. */
export function NodeWebMcpProvider(): null {
	useEffect(() => registerNodeWebMcpTools(), []);
	return null;
}

export { WEBMCP_TOOL_NAMES, type WebMcpToolName } from "./tools";
