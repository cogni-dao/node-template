// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/sandbox/cli-translators`
 * Purpose: Pure NDJSON event translators converting unmodified `agy` (`--output-format stream-json`)
 *   and `codex exec --json` stdout lines into canonical AiEvent-compatible events.
 * Scope: Zero runtime dependencies (structural types matching `@cogni/ai-core`). Scrubs secrets across
 *   all text deltas, tool args/results, assistant finals, and error strings.
 * Invariants:
 *   - ZERO_RUNTIME_DEPS: never imports `@cogni/ai-core` or app modules.
 *   - STRICT_USAGE_FACT: `usage_report` carries exact `UsageFactStrictSchema` fields with `usageUnitId: "byo"`,
 *     `executorType: "sandbox"`, and `costUsd: 0` (billing context is attached by `BillingEnrichmentGraphExecutorDecorator`).
 *   - SECRETS_SCRUBBED: every emitted text/args/result/error passes `scrubSecrets` / `scrubSecretsDeep`.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/sandbox-cli-agent-sessions
 * @public
 */

import { scrubSecrets, scrubSecretsDeep } from "./sandbox-shell";

export type CliEngine = "antigravity" | "codex";

export interface SandboxUsageTotals {
	readonly promptTokens: number;
	readonly completionTokens: number;
	readonly cacheReadTokens?: number;
}

export interface SandboxUsageFact {
	readonly runId: string;
	readonly attempt: number;
	readonly usageUnitId: string;
	readonly source: CliEngine;
	readonly executorType: "sandbox";
	readonly graphId: `${string}:${string}`;
	readonly provider: string;
	readonly model: string;
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cacheReadTokens?: number;
	readonly costUsd: number;
}

export type SandboxAiEvent =
	| {
			readonly type: "status";
			readonly phase: "thinking" | "tool_use" | "compacting";
			readonly label?: string;
	  }
	| { readonly type: "text_delta"; readonly delta: string }
	| {
			readonly type: "tool_call_start";
			readonly toolCallId: string;
			readonly toolName: string;
			readonly args: Record<string, unknown>;
	  }
	| {
			readonly type: "tool_call_result";
			readonly toolCallId: string;
			readonly result: string;
			readonly isError?: boolean;
	  }
	| { readonly type: "usage_report"; readonly fact: SandboxUsageFact }
	| { readonly type: "assistant_final"; readonly content: string }
	| {
			readonly type: "done";
			readonly usage?: SandboxUsageTotals;
			readonly finishReason?:
				| "stop"
				| "length"
				| "tool_calls"
				| "content_filter";
	  }
	| {
			readonly type: "error";
			readonly error:
				| "invalid_request"
				| "not_found"
				| "timeout"
				| "aborted"
				| "rate_limit"
				| "internal"
				| "insufficient_credits"
				| "provider_unavailable";
			readonly message?: string;
	  };

export interface CliTranslatorContext {
	readonly runId: string;
	readonly attempt: number;
	readonly graphId: `${string}:${string}`;
	readonly provider: string;
	readonly model: string;
}

export interface CliTranslatorState {
	accumulatedText: string;
	finalText: string | null;
	sessionId: string | null;
	startedToolIds: Set<string>;
	usage: SandboxUsageTotals | null;
	usageEmitted: boolean;
	sawSuccessResult: boolean;
	fatalError: string | null;
}

export function createCliTranslatorState(): CliTranslatorState {
	return {
		accumulatedText: "",
		finalText: null,
		sessionId: null,
		startedToolIds: new Set<string>(),
		usage: null,
		usageEmitted: false,
		sawSuccessResult: false,
		fatalError: null,
	};
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function asArgsRecord(value: unknown): Record<string, unknown> {
	const scrubbed = scrubSecretsDeep(value);
	return (
		asRecord(scrubbed) ?? (scrubbed === undefined ? {} : { value: scrubbed })
	);
}

function toNonNegInt(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? Math.floor(value)
		: 0;
}

function buildUsageFact(
	ctx: CliTranslatorContext,
	source: CliEngine,
	usage: SandboxUsageTotals,
): SandboxUsageFact {
	return {
		runId: ctx.runId,
		attempt: ctx.attempt,
		usageUnitId: "byo",
		source,
		executorType: "sandbox",
		graphId: ctx.graphId,
		provider: ctx.provider,
		model: ctx.model,
		inputTokens: usage.promptTokens,
		outputTokens: usage.completionTokens,
		...(usage.cacheReadTokens !== undefined
			? { cacheReadTokens: usage.cacheReadTokens }
			: {}),
		costUsd: 0,
	};
}

function formatToolResult(value: unknown): string {
	if (typeof value === "string") return scrubSecrets(value);
	if (value === undefined || value === null) return "";
	try {
		return scrubSecrets(JSON.stringify(scrubSecretsDeep(value)));
	} catch {
		return "[unserializable tool output]";
	}
}

/**
 * Parse one complete NDJSON line emitted by `agy -p ... --output-format stream-json`.
 * Non-JSON diagnostic lines are ignored cleanly.
 */
export function parseAntigravityLine(
	rawLine: string,
	state: CliTranslatorState,
	ctx: CliTranslatorContext,
): SandboxAiEvent[] {
	const line = scrubSecrets(rawLine.trim());
	if (!line.startsWith("{")) return [];
	let parsed: Record<string, unknown>;
	try {
		const obj = JSON.parse(line);
		const rec = asRecord(obj);
		if (!rec) return [];
		parsed = rec;
	} catch {
		return [];
	}

	const events: SandboxAiEvent[] = [];
	const kind = parsed.event;

	if (kind === "init") {
		if (
			typeof parsed.conversation_id === "string" &&
			parsed.conversation_id.length > 0
		) {
			state.sessionId = parsed.conversation_id;
		}
		events.push({
			type: "status",
			phase: "thinking",
			label: "Antigravity session active",
		});
		return events;
	}

	if (kind === "step_update") {
		const step = asRecord(parsed.step_update);
		if (!step) return events;
		const stepType = step.step_type;
		const stepState = step.state;
		const stepIndex =
			typeof step.step_index === "number" ? step.step_index : -1;

		if (stepType === "agent_response" && typeof step.text_delta === "string") {
			if (step.text_delta.length > 0) {
				const safeDelta = scrubSecrets(step.text_delta);
				state.accumulatedText += safeDelta;
				events.push({ type: "text_delta", delta: safeDelta });
			}
			return events;
		}

		if (stepType === "tool") {
			const toolInfo = asRecord(step.tool_info);
			const toolCallId =
				typeof step.id === "string" && step.id.length > 0
					? `agy-step-${step.id}`
					: `agy-step-${stepIndex}`;
			const toolName =
				typeof step.tool_name === "string" && step.tool_name.length > 0
					? step.tool_name
					: typeof toolInfo?.name === "string" && toolInfo.name.length > 0
						? toolInfo.name
						: "tool";

			if (!state.startedToolIds.has(toolCallId)) {
				state.startedToolIds.add(toolCallId);
				events.push({
					type: "tool_call_start",
					toolCallId,
					toolName: scrubSecrets(toolName),
					args: asArgsRecord(toolInfo?.parameters),
				});
			}

			if (stepState === "DONE") {
				const errObj = asRecord(toolInfo?.error);
				const isError = Boolean(errObj);
				const output = isError
					? formatToolResult(errObj?.message ?? errObj)
					: formatToolResult(toolInfo?.output);
				events.push({
					type: "tool_call_result",
					toolCallId,
					result: output,
					...(isError ? { isError: true } : {}),
				});
			}
			return events;
		}

		return events;
	}

	if (kind === "result") {
		const result = asRecord(parsed.result);
		if (!result) return events;
		const usageObj = asRecord(result.usage);
		if (usageObj) {
			state.usage = {
				promptTokens: toNonNegInt(usageObj.input_tokens),
				completionTokens: toNonNegInt(usageObj.output_tokens),
				...(usageObj.cache_read_tokens !== undefined
					? { cacheReadTokens: toNonNegInt(usageObj.cache_read_tokens) }
					: {}),
			};
		}

		if (
			typeof result.conversation_id === "string" &&
			result.conversation_id.length > 0
		) {
			state.sessionId = result.conversation_id;
		}

		if (result.status === "SUCCESS") {
			state.sawSuccessResult = true;
			if (typeof result.response === "string") {
				const safeFinal = scrubSecrets(result.response);
				state.finalText = safeFinal;
				if (safeFinal.length > 0 && state.accumulatedText.length === 0) {
					state.accumulatedText = safeFinal;
					events.push({ type: "text_delta", delta: safeFinal });
				} else if (
					safeFinal.startsWith(state.accumulatedText) &&
					safeFinal.length > state.accumulatedText.length
				) {
					events.push({
						type: "text_delta",
						delta: safeFinal.slice(state.accumulatedText.length),
					});
					state.accumulatedText = safeFinal;
				}
			}
			if (!state.usageEmitted && state.usage) {
				state.usageEmitted = true;
				events.push({
					type: "usage_report",
					fact: buildUsageFact(ctx, "antigravity", state.usage),
				});
			}
		} else {
			const msg =
				typeof result.error === "string" && result.error.length > 0
					? scrubSecrets(result.error)
					: `Antigravity exited with status ${String(result.status ?? "ERROR")}`;
			state.fatalError = msg;
		}
		return events;
	}

	return events;
}

/**
 * Parse one complete NDJSON line emitted by `codex exec --json`.
 * Non-JSON diagnostic lines are ignored cleanly.
 */
export function parseCodexLine(
	rawLine: string,
	state: CliTranslatorState,
	ctx: CliTranslatorContext,
): SandboxAiEvent[] {
	const line = scrubSecrets(rawLine.trim());
	if (!line.startsWith("{")) return [];
	let parsed: Record<string, unknown>;
	try {
		const obj = JSON.parse(line);
		const rec = asRecord(obj);
		if (!rec) return [];
		parsed = rec;
	} catch {
		return [];
	}

	const events: SandboxAiEvent[] = [];
	const type = parsed.type;

	if (type === "thread.started" || type === "turn.started") {
		if (
			type === "thread.started" &&
			typeof parsed.thread_id === "string" &&
			parsed.thread_id.length > 0
		) {
			state.sessionId = parsed.thread_id;
		}
		events.push({
			type: "status",
			phase: "thinking",
			label: "Codex session active",
		});
		return events;
	}

	if (type === "item.started") {
		const item = asRecord(parsed.item);
		if (!item || typeof item.id !== "string") return events;
		const itemType = item.type;
		if (
			itemType === "command_execution" ||
			itemType === "mcp_tool_call" ||
			itemType === "web_search"
		) {
			if (!state.startedToolIds.has(item.id)) {
				state.startedToolIds.add(item.id);
				const toolName =
					itemType === "mcp_tool_call"
						? `${String(item.server ?? "mcp")}.${String(item.tool ?? "call")}`
						: itemType;
				const rawArgs =
					itemType === "command_execution"
						? { command: item.command }
						: itemType === "web_search"
							? { query: item.query }
							: item.arguments;
				events.push({
					type: "tool_call_start",
					toolCallId: item.id,
					toolName: scrubSecrets(toolName),
					args: asArgsRecord(rawArgs),
				});
			}
		}
		return events;
	}

	if (type === "item.completed") {
		const item = asRecord(parsed.item);
		if (!item || typeof item.id !== "string") return events;
		const itemType = item.type;

		if (itemType === "agent_message" && typeof item.text === "string") {
			const safe = scrubSecrets(item.text);
			const delta = state.accumulatedText.length > 0 ? `\n\n${safe}` : safe;
			state.accumulatedText += delta;
			state.finalText = state.accumulatedText;
			events.push({ type: "text_delta", delta });
			return events;
		}

		if (itemType === "error" && typeof item.message === "string") {
			events.push({
				type: "status",
				phase: "thinking",
				label: `Codex warning: ${scrubSecrets(item.message).slice(0, 200)}`,
			});
			return events;
		}

		if (
			itemType === "command_execution" ||
			itemType === "file_change" ||
			itemType === "mcp_tool_call" ||
			itemType === "web_search"
		) {
			if (!state.startedToolIds.has(item.id)) {
				state.startedToolIds.add(item.id);
				const toolName =
					itemType === "mcp_tool_call"
						? `${String(item.server ?? "mcp")}.${String(item.tool ?? "call")}`
						: itemType;
				const rawArgs =
					itemType === "command_execution"
						? { command: item.command }
						: itemType === "file_change"
							? { changes: item.changes }
							: itemType === "web_search"
								? { query: item.query }
								: item.arguments;
				events.push({
					type: "tool_call_start",
					toolCallId: item.id,
					toolName: scrubSecrets(toolName),
					args: asArgsRecord(rawArgs),
				});
			}

			const exitCode = typeof item.exit_code === "number" ? item.exit_code : 0;
			const errObj = asRecord(item.error);
			const isError =
				item.status === "failed" || exitCode !== 0 || Boolean(errObj);
			const resultPayload =
				itemType === "command_execution"
					? item.aggregated_output
					: itemType === "file_change"
						? item.changes
						: itemType === "web_search"
							? item.query
							: isError
								? (errObj?.message ?? errObj)
								: item.result;

			events.push({
				type: "tool_call_result",
				toolCallId: item.id,
				result: formatToolResult(resultPayload),
				...(isError ? { isError: true } : {}),
			});
		}
		return events;
	}

	if (type === "turn.completed") {
		state.sawSuccessResult = true;
		const usageObj = asRecord(parsed.usage);
		if (usageObj) {
			state.usage = {
				promptTokens: toNonNegInt(usageObj.input_tokens),
				completionTokens: toNonNegInt(usageObj.output_tokens),
				...(usageObj.cached_input_tokens !== undefined
					? { cacheReadTokens: toNonNegInt(usageObj.cached_input_tokens) }
					: {}),
			};
			if (!state.usageEmitted) {
				state.usageEmitted = true;
				events.push({
					type: "usage_report",
					fact: buildUsageFact(ctx, "codex", state.usage),
				});
			}
		}
		return events;
	}

	if (type === "turn.failed") {
		const errObj = asRecord(parsed.error);
		state.fatalError = scrubSecrets(
			typeof errObj?.message === "string"
				? errObj.message
				: "Codex turn failed",
		);
		return events;
	}

	if (type === "error") {
		state.fatalError = scrubSecrets(
			typeof parsed.message === "string" ? parsed.message : "Codex error",
		);
		return events;
	}

	return events;
}

/** Ensures a fallback zero-cost BYO usage fact is built if a CLI succeeded without emitting token totals. */
export function ensureFallbackUsageFact(
	ctx: CliTranslatorContext,
	source: CliEngine,
	state: CliTranslatorState,
): SandboxUsageFact | null {
	if (state.usageEmitted) return null;
	state.usageEmitted = true;
	const usage = state.usage ?? { promptTokens: 0, completionTokens: 0 };
	return buildUsageFact(ctx, source, usage);
}
