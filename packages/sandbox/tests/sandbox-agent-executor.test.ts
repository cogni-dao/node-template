// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { createCipheriv, randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
	cancelAntigravityLogin,
	completeAntigravityLogin,
	createCliTranslatorState,
	createSandboxAgentExecutor,
	createSandboxConcurrencyLimiter,
	type ExecdStreamChunk,
	isValidAntigravityAuthorizeUrl,
	MAINTENANCE_COMMAND,
	parseAntigravityLine,
	parseCodexLine,
	SANDBOX_AGENT_WRAPPER,
	scrubSecrets,
	scrubSecretsDeep,
	startAntigravityLogin,
	validateAntigravityAuthBundle,
} from "../src/index";

const RUN_ID = "11111111-1111-4111-8111-111111111111";
const LOGIN_ID = "22222222-2222-4222-8222-222222222222";

async function* chunksFrom(
	chunks: readonly ExecdStreamChunk[],
): AsyncGenerator<ExecdStreamChunk> {
	for (const chunk of chunks) {
		yield chunk;
	}
}

describe("scrubSecrets / scrubSecretsDeep", () => {
	it("redacts GitHub, Google OAuth, OpenAI, and JWT tokens recursively", () => {
		const gh = "ghp_123456789012345678901234567890123456";
		const google = "ya29.a0AfH6SMC_1234567890123456789012345";
		const refresh = "1//0gABCDEFGH12345678901234567890";
		const openai = "sk-proj-1234567890123456789012345";
		const jwt =
			"eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwMTIzNDU2Nzg5MCJ9.abcdefghijklmnopqrstuvwxyz123456";

		const scrubbed = scrubSecrets(
			`gh=${gh} g=${google} r=${refresh} o=${openai} j=${jwt}`,
		);
		expect(scrubbed).not.toContain(gh);
		expect(scrubbed).not.toContain(google);
		expect(scrubbed).not.toContain(refresh);
		expect(scrubbed).not.toContain(openai);
		expect(scrubbed).not.toContain(jwt);
		expect(scrubbed).toContain("[REDACTED_GITHUB_TOKEN]");
		expect(scrubbed).toContain("[REDACTED_GOOGLE_TOKEN]");
		expect(scrubbed).toContain("[REDACTED_GOOGLE_REFRESH_TOKEN]");
		expect(scrubbed).toContain("[REDACTED_OPENAI_TOKEN]");
		expect(scrubbed).toContain("[REDACTED_JWT]");

		const nested = scrubSecretsDeep({ a: [google], b: { c: openai } });
		expect(JSON.stringify(nested)).not.toContain(google);
		expect(JSON.stringify(nested)).not.toContain(openai);
	});
});

describe("CLI NDJSON translators", () => {
	it("translates Antigravity stream-json events and emits strict BYO usage fact", () => {
		const state = createCliTranslatorState();
		const ctx = {
			runId: RUN_ID,
			attempt: 1,
			graphId: "antigravity:agent" as const,
			provider: "antigravity",
			model: "default",
		};

		expect(parseAntigravityLine('{"event":"init"}', state, ctx)).toEqual([
			{ type: "status", status: "Antigravity session active" },
		]);
		const toolEvs = parseAntigravityLine(
			JSON.stringify({
				event: "step_update",
				step_update: {
					step_index: 4,
					state: "DONE",
					step_type: "tool",
					tool_name: "run_command",
					tool_info: {
						name: "run_command",
						parameters: {
							cmd: "echo ok",
							token: "ya29.a0AfH6SMC_1234567890123456789012345",
						},
						output: "ok",
					},
				},
			}),
			state,
			ctx,
		);
		expect(toolEvs).toHaveLength(2);
		expect(toolEvs[0]?.type).toBe("tool_call_start");
		expect(JSON.stringify(toolEvs[0])).not.toContain("ya29.");
		expect(toolEvs[1]).toEqual({
			type: "tool_call_result",
			toolCallId: "agy-step-4",
			result: "ok",
		});

		const resultEvs = parseAntigravityLine(
			JSON.stringify({
				event: "result",
				result: {
					status: "SUCCESS",
					response: "Done!",
					usage: {
						input_tokens: 100,
						output_tokens: 25,
						cache_read_tokens: 40,
					},
				},
			}),
			state,
			ctx,
		);
		expect(resultEvs).toEqual([
			{
				type: "usage_report",
				fact: {
					runId: RUN_ID,
					attempt: 1,
					usageUnitId: "byo",
					source: "antigravity",
					executorType: "sandbox",
					graphId: "antigravity:agent",
					provider: "antigravity",
					model: "default",
					inputTokens: 100,
					outputTokens: 25,
					cacheReadTokens: 40,
					costUsd: 0,
				},
			},
		]);
		expect(state.finalText).toBe("Done!");
	});

	it("translates Codex exec --json events", () => {
		const state = createCliTranslatorState();
		const ctx = {
			runId: RUN_ID,
			attempt: 1,
			graphId: "codex:agent" as const,
			provider: "codex",
			model: "gpt-5.3-codex",
		};

		const completed = parseCodexLine(
			JSON.stringify({
				type: "item.completed",
				item: { id: "msg-1", type: "agent_message", text: "Hello from Codex" },
			}),
			state,
			ctx,
		);
		expect(completed).toEqual([
			{ type: "text_delta", delta: "Hello from Codex" },
		]);

		const turnDone = parseCodexLine(
			JSON.stringify({
				type: "turn.completed",
				usage: { input_tokens: 50, output_tokens: 10, cached_input_tokens: 5 },
			}),
			state,
			ctx,
		);
		expect(turnDone[0]).toMatchObject({
			type: "usage_report",
			fact: {
				usageUnitId: "byo",
				source: "codex",
				executorType: "sandbox",
				costUsd: 0,
			},
		});
	});
});

describe("Antigravity headless login helpers", () => {
	it("validates authorize URLs and rejects path traversal in bundles", () => {
		expect(
			isValidAntigravityAuthorizeUrl(
				"https://accounts.google.com/o/oauth2/auth?client_id=abc",
			),
		).toBe(true);
		expect(
			isValidAntigravityAuthorizeUrl("https://evil.example/o/oauth2/auth?x=1"),
		).toBe(false);
		expect(
			validateAntigravityAuthBundle({
				format: "agy-home-v1",
				files: { "../escape": Buffer.from("x").toString("base64") },
			}),
		).toBeNull();
		expect(
			validateAntigravityAuthBundle({
				format: "agy-home-v1",
				files: {
					".gemini/antigravity-cli/token.json":
						Buffer.from("{}").toString("base64"),
				},
			}),
		).not.toBeNull();
	});

	it("starts login, handles select_plan, completes sealed bundle capture, and cancels", async () => {
		const sealBundle = (
			envs: Record<string, string>,
			payload: Record<string, unknown>,
		): string => {
			const key = Buffer.from(envs.AGY_SEAL_KEY_B64 ?? "", "base64");
			const iv = randomBytes(12);
			const cipher = createCipheriv("aes-256-gcm", key, iv);
			cipher.setAAD(Buffer.from(envs.AGY_LOGIN_ID ?? "", "utf8"));
			const ct = Buffer.concat([
				cipher.update(Buffer.from(JSON.stringify(payload), "utf8")),
				cipher.final(),
			]);
			const tag = cipher.getAuthTag();
			return `AGY_SEALED:${iv.toString("base64")}.${tag.toString("base64")}.${ct.toString("base64")}`;
		};

		const runCommand = vi
			.fn()
			.mockResolvedValueOnce({
				exitCode: 0,
				output:
					"AGY_URL:https://accounts.google.com/o/oauth2/auth?client_id=test&state=1\n",
				truncated: false,
				errorName: null,
			})
			.mockResolvedValueOnce({
				exitCode: 0,
				output:
					"AGY_STATE:select_plan\n1. Google AI Pro\n2. Enterprise Workspace\n",
				truncated: false,
				errorName: null,
			})
			.mockImplementationOnce(
				async (req: { envs: Record<string, string> }) => ({
					exitCode: 0,
					output: `AGY_STATE:exited:0\n${sealBundle(req.envs, {
						format: "agy-home-v1",
						files: { ".gemini/auth": Buffer.from("ok").toString("base64") },
					})}\n`,
					truncated: false,
					errorName: null,
				}),
			)
			.mockResolvedValueOnce({
				exitCode: 0,
				output: "",
				truncated: false,
				errorName: null,
			});

		const start = await startAntigravityLogin(
			{ runCommand },
			{ loginId: LOGIN_ID },
		);
		expect(start.authorizeUrl).toContain(
			"https://accounts.google.com/o/oauth2/auth",
		);

		const plan = await completeAntigravityLogin(
			{ runCommand },
			{ loginId: LOGIN_ID, input: "fake-code" },
		);
		expect(plan).toEqual({
			status: "select_plan",
			plans: [
				{ index: "1", label: "Google AI Pro" },
				{ index: "2", label: "Enterprise Workspace" },
			],
		});

		const done = await completeAntigravityLogin(
			{ runCommand },
			{ loginId: LOGIN_ID, input: "1" },
		);
		expect(done).toEqual({
			status: "connected",
			bundle: {
				format: "agy-home-v1",
				files: { ".gemini/auth": Buffer.from("ok").toString("base64") },
			},
		});
		await cancelAntigravityLogin({ runCommand }, LOGIN_ID);
		expect(MAINTENANCE_COMMAND).toContain("name 'auth-*' -mmin +15");
	});

	it("rejects tampered sealed bundles and wrong auth tags", async () => {
		const runCommand = vi
			.fn()
			.mockImplementationOnce(async (req: { envs: Record<string, string> }) => {
				const key = Buffer.from(req.envs.AGY_SEAL_KEY_B64 ?? "", "base64");
				const iv = randomBytes(12);
				const cipher = createCipheriv("aes-256-gcm", key, iv);
				cipher.setAAD(Buffer.from(req.envs.AGY_LOGIN_ID ?? "", "utf8"));
				const ct = Buffer.concat([
					cipher.update(
						Buffer.from(
							JSON.stringify({
								format: "agy-home-v1",
								files: { ".gemini/auth": Buffer.from("ok").toString("base64") },
							}),
							"utf8",
						),
					),
					cipher.final(),
				]);
				const tag = cipher.getAuthTag();
				// Flip a byte in the auth tag to simulate tampering.
				tag[0] = (tag[0] ?? 0) ^ 0xff;
				return {
					exitCode: 0,
					output: `AGY_STATE:exited:0\nAGY_SEALED:${iv.toString("base64")}.${tag.toString("base64")}.${ct.toString("base64")}\n`,
					truncated: false,
					errorName: null,
				};
			})
			.mockResolvedValueOnce({
				exitCode: 0,
				output: "",
				truncated: false,
				errorName: null,
			});

		const res = await completeAntigravityLogin(
			{ runCommand },
			{ loginId: LOGIN_ID, input: "fake-code" },
		);
		expect(res).toEqual({
			status: "error",
			message: "Captured Antigravity credentials could not be parsed.",
		});
	});
});

describe("createSandboxAgentExecutor", () => {
	it("fails closed for unauthorized actors", async () => {
		const streamCommand = vi.fn();
		const executor = createSandboxAgentExecutor({
			engine: "antigravity",
			client: { streamCommand },
			authorizeActor: async () => ({ ok: false, reason: "not_in_cohort" }),
			resolveCredentials: async () => {
				throw new Error("should not resolve");
			},
		});
		const res = executor.runGraph(
			{
				runId: RUN_ID,
				graphId: "antigravity:agent",
				messages: [{ role: "user", content: "hi" }],
				modelRef: { providerKey: "antigravity", modelId: "default" },
			},
			{ actorUserId: "user-1" },
		);
		const events = [];
		for await (const ev of res.stream) events.push(ev);
		const final = await res.final;
		expect(final.ok).toBe(false);
		expect(events.map((e) => e.type)).toEqual(["error", "done"]);
		expect(streamCommand).not.toHaveBeenCalled();
	});

	it("enforces shared concurrency cap with rate_limit and releases slot on early return", async () => {
		const limiter = createSandboxConcurrencyLimiter(1);
		const streamCommand = vi.fn(() =>
			chunksFrom([
				{
					type: "stdout",
					text: '{"event":"result","result":{"status":"SUCCESS","response":"ok","usage":{"input_tokens":1,"output_tokens":2}}}\n',
				},
				{ type: "complete", exitCode: 0, errorName: null },
			]),
		);

		const executor = createSandboxAgentExecutor({
			engine: "antigravity",
			client: { streamCommand },
			limiter,
			authorizeActor: async () => ({ ok: true }),
			resolveCredentials: async () => ({
				kind: "antigravity",
				bundle: {
					format: "agy-home-v1",
					files: { ".gemini/t": Buffer.from("t").toString("base64") },
				},
			}),
		});

		const first = executor.runGraph(
			{
				runId: RUN_ID,
				graphId: "antigravity:agent",
				messages: [{ role: "user", content: "hi" }],
				modelRef: { providerKey: "antigravity", modelId: "default" },
			},
			{ actorUserId: "admin-1" },
		);
		const iter = first.stream[Symbol.asyncIterator]();
		const firstEv = await iter.next();
		expect(firstEv.value).toEqual({
			type: "status",
			status: "Starting Antigravity session…",
		});
		expect(limiter.activeCount()).toBe(1);

		const second = executor.runGraph(
			{
				runId: "33333333-3333-4333-8333-333333333333",
				graphId: "antigravity:agent",
				messages: [{ role: "user", content: "hi" }],
				modelRef: { providerKey: "antigravity", modelId: "default" },
			},
			{ actorUserId: "admin-1" },
		);
		const secondEvs = [];
		for await (const ev of second.stream) secondEvs.push(ev);
		expect(await second.final).toMatchObject({
			ok: false,
			error: "rate_limit",
		});

		await iter.return?.(undefined);
		expect(limiter.activeCount()).toBe(0);
		expect(SANDBOX_AGENT_WRAPPER).toContain(
			"unset SB_AUTH_B64 SB_PROMPT_B64 SB_SYSTEM_PROMPT_B64 SB_MCP_URL SB_MCP_TOKEN SB_AUTH_HOME SB_PROMPT_FILE",
		);
		expect(SANDBOX_AGENT_WRAPPER).toContain("trap cleanup EXIT");
		expect(SANDBOX_AGENT_WRAPPER).not.toMatch(/\bexec\s+(agy|codex)\b/);
	});

	it("rejects flag-like model IDs and oversized antigravity prompts before spawning", async () => {
		const streamCommand = vi.fn();
		const executor = createSandboxAgentExecutor({
			engine: "antigravity",
			client: { streamCommand },
			limiter: createSandboxConcurrencyLimiter(2),
			authorizeActor: async () => ({ ok: true }),
			resolveCredentials: async () => ({
				kind: "antigravity",
				bundle: {
					format: "agy-home-v1",
					files: { ".gemini/t": Buffer.from("t").toString("base64") },
				},
			}),
		});

		const badModel = executor.runGraph(
			{
				runId: RUN_ID,
				graphId: "antigravity:agent",
				messages: [{ role: "user", content: "hi" }],
				modelRef: { providerKey: "antigravity", modelId: "--danger" },
			},
			{ actorUserId: "admin-1" },
		);
		for await (const _ of badModel.stream) {
			// drain
		}
		expect(await badModel.final).toMatchObject({
			ok: false,
			error: "invalid_request",
		});

		const bigPrompt = executor.runGraph(
			{
				runId: RUN_ID,
				graphId: "antigravity:agent",
				messages: [{ role: "user", content: "x".repeat(105 * 1024) }],
				modelRef: { providerKey: "antigravity", modelId: "default" },
			},
			{ actorUserId: "admin-1" },
		);
		for await (const _ of bigPrompt.stream) {
			// drain
		}
		expect(await bigPrompt.final).toMatchObject({
			ok: false,
			error: "invalid_request",
		});
		expect(streamCommand).not.toHaveBeenCalled();
	});

	it("maps already_exited:<code> to expired message and cleans up when runCommand throws", async () => {
		const runCommand = vi
			.fn()
			.mockResolvedValueOnce({
				exitCode: 0,
				output: "AGY_STATE:already_exited:0\n",
				truncated: false,
				errorName: null,
			})
			.mockResolvedValueOnce({
				exitCode: 0,
				output: "",
				truncated: false,
				errorName: null,
			});
		const expired = await completeAntigravityLogin(
			{ runCommand },
			{ loginId: RUN_ID, input: "code-123" },
		);
		expect(expired).toEqual({
			status: "error",
			message: "Sign-in session expired. Please start again.",
		});

		const failingClient = {
			runCommand: vi
				.fn()
				.mockRejectedValueOnce(new Error("boom"))
				.mockResolvedValueOnce({
					exitCode: 0,
					output: "",
					truncated: false,
					errorName: null,
				}),
		};
		await expect(
			completeAntigravityLogin(failingClient, {
				loginId: RUN_ID,
				input: "code-123",
			}),
		).rejects.toThrow("boom");
		expect(failingClient.runCommand).toHaveBeenCalledTimes(2);
	});

	it("scrubs cogni_sb_mcp_v1_ tokens and hydrates system prompt + MCP configs with 7-var unset", async () => {
		const fakeMcp =
			"cogni_sb_mcp_v1_payloadABC1234567890.signatureXYZ1234567890";
		expect(scrubSecrets(`Bearer ${fakeMcp}`)).toBe(
			"Bearer [REDACTED_SANDBOX_MCP_TOKEN]",
		);
		expect(scrubSecrets(`TOKEN=${fakeMcp}-`)).toBe(
			"TOKEN=[REDACTED_SANDBOX_MCP_TOKEN]",
		);
		expect(scrubSecrets(`x_${fakeMcp}.`)).toBe(
			"x_[REDACTED_SANDBOX_MCP_TOKEN]",
		);

		expect(SANDBOX_AGENT_WRAPPER).toContain(".gemini");
		expect(SANDBOX_AGENT_WRAPPER).toContain("mcp_config.json");
		expect(SANDBOX_AGENT_WRAPPER).toContain("config.toml");
		expect(SANDBOX_AGENT_WRAPPER).toContain(
			'bearer_token_env_var = \\"COGNI_MCP_TOKEN\\"',
		);
		expect(SANDBOX_AGENT_WRAPPER).toContain(
			"unset SB_AUTH_B64 SB_PROMPT_B64 SB_SYSTEM_PROMPT_B64 SB_MCP_URL SB_MCP_TOKEN SB_AUTH_HOME SB_PROMPT_FILE",
		);
		expect(SANDBOX_AGENT_WRAPPER).toContain('COGNI_MCP_TOKEN="$MCP_TOKEN_VAL"');
		expect(SANDBOX_AGENT_WRAPPER).toContain("unset MCP_TOKEN_VAL");

		const streamCommand = vi.fn(() =>
			chunksFrom([
				{
					type: "stdout",
					text: '{"event":"result","result":{"status":"SUCCESS","response":"ok","usage":{"input_tokens":1,"output_tokens":2}}}\n',
				},
				{ type: "complete", exitCode: 0, errorName: null },
			]),
		);
		const executor = createSandboxAgentExecutor({
			engine: "codex",
			client: { streamCommand },
			authorizeActor: async () => ({ ok: true }),
			resolveCredentials: async () => ({
				kind: "codex",
				accessToken: "at-1",
			}),
			resolveSystemPrompt: async () => "Host-owned mission: verify",
			resolveMcpConfig: async () => ({
				url: "https://node-template-test.cognidao.org/api/v1/mcp",
				token: fakeMcp,
			}),
		});
		const res = executor.runGraph(
			{
				runId: RUN_ID,
				graphId: "codex:agent",
				messages: [{ role: "user", content: "status" }],
				modelRef: { providerKey: "codex", modelId: "gpt-5.3-codex" },
			},
			{ actorUserId: "admin-1" },
		);
		for await (const _ev of res.stream) {
			// drain
		}
		expect((await res.final).ok).toBe(true);
		const call = streamCommand.mock.calls[0]?.[0] as {
			envs: Record<string, string>;
		};
		expect(
			Buffer.from(call.envs.SB_SYSTEM_PROMPT_B64 ?? "", "base64").toString(
				"utf8",
			),
		).toBe("Host-owned mission: verify");
		expect(call.envs.SB_MCP_URL).toBe(
			"https://node-template-test.cognidao.org/api/v1/mcp",
		);
		expect(call.envs.SB_MCP_TOKEN).toBe(fakeMcp);
	});

	it("invokes onWarn without failing the run when system prompt or MCP config resolution throws", async () => {
		const warnings: Array<{ phase: string; runId: string; error: string }> = [];
		const streamCommand = vi.fn(() =>
			chunksFrom([
				{
					type: "stdout",
					text: '{"event":"result","result":{"status":"SUCCESS","response":"ok","usage":{"input_tokens":1,"output_tokens":1}}}\n',
				},
				{ type: "complete", exitCode: 0, errorName: null },
			]),
		);
		const executor = createSandboxAgentExecutor({
			engine: "antigravity",
			client: { streamCommand },
			authorizeActor: async () => ({ ok: true }),
			resolveCredentials: async () => ({
				kind: "antigravity",
				bundle: {
					format: "agy-home-v1",
					files: { ".gemini/t": Buffer.from("t").toString("base64") },
				},
			}),
			resolveSystemPrompt: async () => {
				throw new TypeError("prompt_fail_secret_should_not_appear");
			},
			resolveMcpConfig: async () => {
				throw new RangeError("mcp_fail_secret_should_not_appear");
			},
			onWarn: (info) => warnings.push(info),
		});
		const res = executor.runGraph(
			{
				runId: RUN_ID,
				graphId: "antigravity:agent",
				messages: [{ role: "user", content: "status" }],
				modelRef: { providerKey: "antigravity", modelId: "default" },
			},
			{ actorUserId: "admin-1" },
		);
		for await (const _ev of res.stream) {
			// drain
		}
		expect((await res.final).ok).toBe(true);
		expect(warnings).toEqual([
			{ phase: "system_prompt", runId: RUN_ID, error: "TypeError" },
			{ phase: "mcp_config", runId: RUN_ID, error: "RangeError" },
		]);
	});
});
