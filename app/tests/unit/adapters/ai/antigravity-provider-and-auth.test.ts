// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { aeadEncrypt } from "@cogni/node-shared";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/shared/config", () => ({
	getNodeName: () => "node-template",
}));

import { AntigravityModelProvider } from "@/adapters/server/ai/providers/antigravity.provider";
import {
	ConnectionDecryptionError,
	DrizzleConnectionBrokerAdapter,
} from "@/adapters/server/connections/drizzle-broker.adapter";
import { refreshOpenAiCodexToken } from "@/adapters/server/connections/openai-codex-refresh";
import { resolveChatByoModelRef } from "@/bootstrap/capabilities/sandbox-schedule";
import {
	createCliHarnessExecutor,
	createSandboxAgentExecutors,
	createSandboxShellCapability,
	resolveNodeRepo,
} from "@/bootstrap/capabilities/sandbox-workspace";
import * as containerMod from "@/bootstrap/container";
import {
	createScopedGraphExecutor,
	runGraphWithScope,
} from "@/bootstrap/graph-executor.factory";
import { createSandboxActorAuthorizer } from "@/bootstrap/node-admin-gate";

describe("AntigravityModelProvider", () => {
	it("fails closed in createLlmService().completionStream() (ToS no raw proxy)", async () => {
		const provider = new AntigravityModelProvider();
		const svc = provider.createLlmService();
		await expect(
			svc.completionStream({
				messages: [{ role: "user", content: "hi" }],
				caller: {
					billingAccountId: "acct-1",
					virtualKeyId: "vk-1",
					requestId: "req-1",
					traceId: "trace-1",
				},
			}),
		).rejects.toThrow(
			/Antigravity models execute via the Antigravity CLI sandbox runtime/,
		);
		expect(
			await provider.requiresPlatformCredits({
				providerKey: "antigravity",
				modelId: "default",
			}),
		).toBe(false);
		const models = await provider.listModels({ userId: "u1", tenantId: "t1" });
		expect(models.some((m) => m.ref.modelId === "default")).toBe(true);
	});
});

describe("createSandboxActorAuthorizer", () => {
	const makeDeps = (overrides?: {
		kind?: (userId: string) => Promise<string>;
		admin?: (
			userId: string,
		) => Promise<
			| { ok: true }
			| { ok: false; errorCode: "authz_denied" | "authz_unavailable" }
		>;
		route?: (userId: string) => Promise<
			| { decision: "allow"; basis: "role_grant" }
			| {
					decision: "deny";
					code: "policy_denied" | "authz_unavailable";
					reason: string;
			  }
		>;
	}) => {
		const nodeAdmin = {
			check: vi.fn(async ({ userId }: { userId: string }) =>
				overrides?.admin
					? overrides.admin(userId)
					: userId === "admin-1" || userId === "sys-1" || userId === "int-1"
						? { ok: true as const }
						: { ok: false as const, errorCode: "authz_denied" as const },
			),
		};
		const agentAuthority = {
			principalClass: vi.fn(async (userId: string) => {
				if (overrides?.kind) return overrides.kind(userId);
				if (userId.startsWith("ext-")) return "external";
				if (userId.startsWith("sys-")) return "system";
				if (userId.startsWith("int-")) return "internal";
				if (userId.startsWith("unc-")) return "unclassified";
				return "human";
			}),
			authorizeRoute: vi.fn(async ({ userId }: { userId: string }) =>
				overrides?.route
					? overrides.route(userId)
					: userId === "ext-granted" || userId === "human-granted"
						? { decision: "allow" as const, basis: "role_grant" as const }
						: {
								decision: "deny" as const,
								code: "policy_denied" as const,
								reason: "missing_role",
							},
			),
		};
		return {
			nodeAdmin,
			agentAuthority,
			authorizer: createSandboxActorAuthorizer({
				nodeAdmin,
				agentAuthority: agentAuthority as never,
			}),
		};
	};

	it("allows node admins and human/external sandbox:exec grantees; denies ungranted callers and fails closed on system/internal/unclassified", async () => {
		const { nodeAdmin, agentAuthority, authorizer } = makeDeps();

		expect(await authorizer.authorize("")).toEqual({
			ok: false,
			reason: "missing_actor",
		});
		expect(await authorizer.authorize("admin-1")).toEqual({ ok: true });
		expect(await authorizer.authorize("human-granted")).toEqual({ ok: true });
		expect(await authorizer.authorize("human-stranger")).toEqual({
			ok: false,
			reason: "sandbox_actor_not_authorized",
		});
		expect(await authorizer.authorize("ext-granted")).toEqual({ ok: true });
		expect(await authorizer.authorize("ext-denied")).toEqual({
			ok: false,
			reason: "sandbox_actor_not_authorized",
		});

		for (const blocked of ["sys-1", "int-1", "unc-1"]) {
			expect(await authorizer.authorize(blocked)).toEqual({
				ok: false,
				reason: "sandbox_actor_not_authorized",
			});
			expect(nodeAdmin.check).not.toHaveBeenCalledWith(
				expect.objectContaining({ userId: blocked }),
			);
			expect(agentAuthority.authorizeRoute).not.toHaveBeenCalledWith(
				expect.objectContaining({ userId: blocked }),
			);
		}
	});

	it("maps authz_unavailable and thrown errors from principalClass, nodeAdmin.check, and authorizeRoute to grant_check_unavailable", async () => {
		const unavailableRoute = makeDeps({
			route: async () => ({
				decision: "deny",
				code: "authz_unavailable",
				reason: "store_unavailable",
			}),
		});
		expect(await unavailableRoute.authorizer.authorize("human-1")).toEqual({
			ok: false,
			reason: "grant_check_unavailable",
		});

		const unavailableAdmin = makeDeps({
			admin: async () => ({
				ok: false,
				errorCode: "authz_unavailable",
			}),
		});
		expect(await unavailableAdmin.authorizer.authorize("human-1")).toEqual({
			ok: false,
			reason: "grant_check_unavailable",
		});

		const thrownKind = makeDeps({
			kind: async () => {
				throw new Error("boom");
			},
		});
		expect(await thrownKind.authorizer.authorize("human-1")).toEqual({
			ok: false,
			reason: "grant_check_unavailable",
		});

		const thrownAdmin = makeDeps({
			admin: async () => {
				throw new Error("boom");
			},
		});
		expect(await thrownAdmin.authorizer.authorize("human-1")).toEqual({
			ok: false,
			reason: "grant_check_unavailable",
		});

		const thrownRoute = makeDeps({
			route: async () => {
				throw new Error("boom");
			},
		});
		expect(await thrownRoute.authorizer.authorize("human-1")).toEqual({
			ok: false,
			reason: "grant_check_unavailable",
		});
	});
});

describe("refreshOpenAiCodexToken", () => {
	it("refreshes access token and returns idToken and extracted accountId", async () => {
		const payload = Buffer.from(
			JSON.stringify({
				"https://api.openai.com/auth": { chatgpt_account_id: "acct-xyz" },
			}),
		).toString("base64url");
		const fakeJwt = `hdr.${payload}.sig`;
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			new Response(
				JSON.stringify({
					access_token: fakeJwt,
					refresh_token: "rt-new",
					id_token: "id-new",
					expires_in: 3600,
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
		);
		try {
			const res = await refreshOpenAiCodexToken("rt-old");
			expect(res.access).toBe(fakeJwt);
			expect(res.refresh).toBe("rt-new");
			expect(res.idToken).toBe("id-new");
			expect(res.accountId).toBe("acct-xyz");
			expect(res.expires).toBeGreaterThan(Date.now());
			expect(fetchSpy).toHaveBeenCalledTimes(1);
		} finally {
			fetchSpy.mockRestore();
		}
	});
});

describe("DrizzleConnectionBrokerAdapter rawBundle and id_token preservation", () => {
	it("returns validated agy-home-v1 rawBundle and rejects path traversal", async () => {
		const encKey = Buffer.alloc(32, 7);
		const makeDb = (encryptedCredentials: Buffer, provider: string) => ({
			transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
				fn({
					execute: async () => undefined,
					select: () => ({
						from: () => ({
							where: () => ({
								limit: async () => [
									{
										id: "conn-1",
										billingAccountId: "ba-1",
										provider,
										credentialType: "oauth2",
										encryptedCredentials,
										encryptionKeyId: "v1",
										scopes: ["flexible-api"],
									},
								],
							}),
						}),
					}),
					update: () => ({
						set: () => ({
							where: async () => undefined,
						}),
					}),
				}),
		});

		const validBlob = aeadEncrypt(
			JSON.stringify({
				agy_home_bundle: {
					format: "agy-home-v1",
					files: { ".gemini/auth.json": Buffer.from("{}").toString("base64") },
				},
			}),
			{
				billing_account_id: "ba-1",
				connection_id: "conn-1",
				provider: "google-antigravity",
			},
			encKey,
		);

		const broker = new DrizzleConnectionBrokerAdapter({
			db: makeDb(validBlob, "google-antigravity") as never,
			encryptionKey: encKey,
			encryptionKeyId: "v1",
			log: {
				info: vi.fn(),
				warn: vi.fn(),
				error: vi.fn(),
				child: function () {
					return this;
				},
			} as never,
		});
		const resolved = await broker.resolve("conn-1", {
			actorId: "u-1",
			tenantId: "ba-1",
		});
		expect(resolved.credentials.rawBundle?.format).toBe("agy-home-v1");
		expect(resolved.credentials.accessToken).toBe("");

		const badBlob = aeadEncrypt(
			JSON.stringify({
				agy_home_bundle: {
					format: "agy-home-v1",
					files: { "../bad": Buffer.from("x").toString("base64") },
				},
			}),
			{
				billing_account_id: "ba-1",
				connection_id: "conn-1",
				provider: "google-antigravity",
			},
			encKey,
		);
		const badBroker = new DrizzleConnectionBrokerAdapter({
			db: makeDb(badBlob, "google-antigravity") as never,
			encryptionKey: encKey,
			encryptionKeyId: "v1",
			log: {
				info: vi.fn(),
				warn: vi.fn(),
				error: vi.fn(),
				child: function () {
					return this;
				},
			} as never,
		});
		await expect(
			badBroker.resolve("conn-1", { actorId: "u-1", tenantId: "ba-1" }),
		).rejects.toBeInstanceOf(ConnectionDecryptionError);
	});

	it("preserves id_token when refreshFn omits it", async () => {
		const encKey = Buffer.alloc(32, 9);
		let updatedPayload: Buffer | undefined;
		const initial = aeadEncrypt(
			JSON.stringify({
				access_token: "old-access",
				refresh_token: "old-refresh",
				id_token: "keep-me-id-token",
				account_id: "acct-1",
				expires_at: new Date(Date.now() - 60_000).toISOString(),
			}),
			{
				billing_account_id: "ba-1",
				connection_id: "conn-2",
				provider: "openai-chatgpt",
			},
			encKey,
		);
		const fakeDb = {
			transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
				fn({
					execute: async () => undefined,
					select: () => ({
						from: () => ({
							where: () => ({
								limit: async () => [
									{
										id: "conn-2",
										billingAccountId: "ba-1",
										provider: "openai-chatgpt",
										credentialType: "oauth2",
										encryptedCredentials: initial,
										encryptionKeyId: "v1",
										scopes: ["openid"],
									},
								],
							}),
						}),
					}),
					update: () => ({
						set: (vals: { encryptedCredentials?: Buffer }) => ({
							where: async () => {
								if (vals.encryptedCredentials) {
									updatedPayload = vals.encryptedCredentials;
								}
							},
						}),
					}),
				}),
		};
		const broker = new DrizzleConnectionBrokerAdapter({
			db: fakeDb as never,
			encryptionKey: encKey,
			encryptionKeyId: "v1",
			log: {
				info: vi.fn(),
				warn: vi.fn(),
				error: vi.fn(),
				child: function () {
					return this;
				},
			} as never,
			refreshFns: {
				"openai-chatgpt": async () => ({
					access: "new-access",
					refresh: "new-refresh",
					expires: Date.now() + 3600_000,
				}),
			},
		});
		const resolved = await broker.resolve("conn-2", {
			actorId: "u-1",
			tenantId: "ba-1",
		});
		expect(resolved.credentials.accessToken).toBe("new-access");
		expect(resolved.credentials.idToken).toBe("keep-me-id-token");
		expect(resolved.credentials.accountId).toBe("acct-1");
		expect(updatedPayload).toBeDefined();
	});
});

function makeMockAgentAuthority(
	opts: {
		principalClass?: "human" | "external" | "system" | "unclassified";
		principalId?: string | null;
		hasSandboxRole?: boolean;
		throwOnStore?: boolean;
		throwOnPrincipalClass?: boolean;
	} = {},
) {
	const onDecision = vi.fn();
	const hasLiveRole = vi.fn(async () => opts.hasSandboxRole ?? false);
	const resolvePrincipal = vi.fn(async () =>
		opts.principalId === undefined ? "dev-principal-id" : opts.principalId,
	);
	const principalClass = vi.fn(async () => {
		if (opts.throwOnPrincipalClass) throw new Error("db_down");
		return opts.principalClass ?? "human";
	});
	const withStore = vi.fn(
		async <T>(
			fn: (store: {
				hasLiveRole: typeof hasLiveRole;
				hasLiveAccountGrant: () => Promise<boolean>;
			}) => Promise<T>,
		): Promise<T> => {
			if (opts.throwOnStore) throw new Error("store_down");
			return fn({
				hasLiveRole,
				hasLiveAccountGrant: async () => false,
			});
		},
	);
	return {
		principalClass,
		resolvePrincipal,
		guardDeps: {
			withStore,
			adminCheck: async () => "denied" as const,
			onDecision,
		},
		hasLiveRole,
		onDecision,
		withStore,
	};
}

describe("createSandboxAgentExecutors ALS capture", () => {
	it("captures billing tenantId and abortSignal synchronously when stream is iterated outside runInScope", async () => {
		const abortController = new AbortController();
		let seenSignal: AbortSignal | undefined;
		const streamCommand = vi.fn(async function* (
			_req: unknown,
			signal?: AbortSignal,
		) {
			seenSignal = signal;
			yield {
				type: "stdout" as const,
				text: '{"event":"result","result":{"status":"SUCCESS","response":"ok","usage":{"input_tokens":1,"output_tokens":2}}}\n',
			};
			yield { type: "complete" as const, exitCode: 0, errorName: null };
		});
		const brokerResolve = vi.fn(async () => ({
			provider: "google-antigravity" as const,
			credentials: {
				accessToken: "",
				rawBundle: {
					format: "agy-home-v1" as const,
					files: { ".gemini/t": Buffer.from("t").toString("base64") },
				},
			},
		}));
		const executors = createSandboxAgentExecutors({
			env: {} as never,
			client: { streamCommand } as never,
			broker: { resolve: brokerResolve } as never,
			authorizer: { authorize: async () => ({ ok: true as const }) },
			agentAuthority: makeMockAgentAuthority({ hasSandboxRole: true }) as never,
		});

		// Note: runGraphWithScope returns an unstarted async generator; iterating it below
		// executes completely outside runInScope(), matching /api/internal/graphs/[graphId]/runs.
		const result = runGraphWithScope({
			executor: executors.antigravity,
			req: {
				runId: "11111111-1111-4111-8111-111111111111",
				graphId: "cli:developer",
				messages: [{ role: "user", content: "hello" }],
				modelRef: {
					providerKey: "antigravity",
					modelId: "default",
					connectionId: "22222222-2222-4222-8222-222222222222",
				},
			},
			ctx: { actorUserId: "u-als" } as never,
			billing: {
				billingAccountId: "ba-als",
				virtualKeyId: "vk-als",
				requestId: "req-als",
				traceId: "trace-als",
			} as never,
			llmService: new AntigravityModelProvider().createLlmService(),
			usageSource: "antigravity" as never,
			abortSignal: abortController.signal,
		});

		const events = [];
		for await (const ev of result.stream) events.push(ev);
		const final = await result.final;

		expect(final).toMatchObject({ ok: true });
		expect(brokerResolve).toHaveBeenCalledWith(
			"22222222-2222-4222-8222-222222222222",
			{ actorId: "u-als", tenantId: "ba-als" },
		);
		expect(seenSignal).toBe(abortController.signal);
	});

	it("createCliHarnessExecutor rejects langgraph:* with not_found and platform modelRef with invalid_request", async () => {
		const cliExecutor = createCliHarnessExecutor({
			env: {} as never,
			client: { streamCommand: vi.fn() } as never,
			broker: { resolve: vi.fn() } as never,
			authorizer: { authorize: async () => ({ ok: true as const }) },
			agentAuthority: makeMockAgentAuthority({ hasSandboxRole: true }) as never,
		});

		const badGraph = cliExecutor.runGraph({
			runId: "11111111-1111-4111-8111-111111111112",
			graphId: "langgraph:work-prioritizer",
			messages: [{ role: "user", content: "nope" }],
			modelRef: { providerKey: "antigravity", modelId: "default" },
		});
		expect(await badGraph.final).toMatchObject({
			ok: false,
			error: "not_found",
		});

		const badProvider = cliExecutor.runGraph({
			runId: "11111111-1111-4111-8111-111111111113",
			graphId: "cli:developer",
			messages: [{ role: "user", content: "nope" }],
			modelRef: { providerKey: "platform", modelId: "free" },
		});
		expect(await badProvider.final).toMatchObject({
			ok: false,
			error: "invalid_request",
		});
	});

	it("mints GH_TOKEN push-token for cli:developer only and omits it for cli:knowledge-reviewer", async () => {
		const seenEnvs: Array<Record<string, string>> = [];
		const streamCommand = vi.fn(async function* (req: {
			readonly envs: Record<string, string>;
		}) {
			seenEnvs.push({ ...req.envs });
			yield {
				type: "stdout" as const,
				text: '{"event":"result","result":{"status":"SUCCESS","response":"ok","usage":{"input_tokens":1,"output_tokens":2}}}\n',
			};
			yield { type: "complete" as const, exitCode: 0, errorName: null };
		});
		const brokerResolve = vi.fn(async () => ({
			provider: "google-antigravity" as const,
			credentials: {
				accessToken: "",
				rawBundle: {
					format: "agy-home-v1" as const,
					files: { ".gemini/t": Buffer.from("t").toString("base64") },
				},
			},
		}));
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({
					token: "ghs_test_token_1234567890",
					expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
					owner: "cogni-dao",
					repo: "node-template",
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);
		try {
			const cliExecutor = createCliHarnessExecutor({
				env: {
					NODE_AI_OPERATOR_KEY: "op-key-test",
					COGNI_OPERATOR_URL: "https://cognidao.org",
				} as never,
				client: { streamCommand } as never,
				broker: { resolve: brokerResolve } as never,
				authorizer: { authorize: async () => ({ ok: true as const }) },
				agentAuthority: makeMockAgentAuthority({
					hasSandboxRole: true,
				}) as never,
				nodeRepo: "cogni-dao/node-template",
			});
			const runRole = async (graphId: `${string}:${string}`, runId: string) => {
				const result = runGraphWithScope({
					executor: cliExecutor,
					req: {
						runId,
						graphId,
						messages: [{ role: "user", content: "check" }],
						modelRef: {
							providerKey: "antigravity",
							modelId: "default",
							connectionId: "22222222-2222-4222-8222-222222222222",
						},
					},
					ctx: { actorUserId: "u-role" } as never,
					billing: {
						billingAccountId: "ba-role",
						virtualKeyId: "vk-role",
						requestId: "req-role",
						traceId: "trace-role",
					} as never,
					llmService: new AntigravityModelProvider().createLlmService(),
					usageSource: "antigravity" as never,
				});
				for await (const _ev of result.stream) {
					// drain
				}
				expect(await result.final).toMatchObject({ ok: true });
			};

			await runRole(
				"cli:knowledge-reviewer",
				"11111111-1111-4111-8111-111111111121",
			);
			expect(fetchSpy).not.toHaveBeenCalled();
			expect(seenEnvs[0]?.GH_TOKEN).toBeUndefined();
			expect(seenEnvs[0]?.GH_REPO).toBe("cogni-dao/node-template");

			await runRole("cli:developer", "11111111-1111-4111-8111-111111111122");
			expect(fetchSpy).toHaveBeenCalledTimes(1);
			expect(seenEnvs[1]?.GH_TOKEN).toBe("ghs_test_token_1234567890");
			expect(seenEnvs[1]?.GH_REPO).toBe("cogni-dao/node-template");
		} finally {
			fetchSpy.mockRestore();
		}
	});

	it("preserves non-secret GH_REPO (without GH_TOKEN) on operator 401 for cli:developer and createSandboxShellCapability", async () => {
		const seenEnvs: Array<Record<string, string>> = [];
		const streamCommand = vi.fn(async function* (req: {
			readonly envs: Record<string, string>;
		}) {
			seenEnvs.push({ ...req.envs });
			yield {
				type: "stdout" as const,
				text: '{"event":"result","result":{"status":"SUCCESS","response":"ok","usage":{"input_tokens":1,"output_tokens":2}}}\n',
			};
			yield { type: "complete" as const, exitCode: 0, errorName: null };
		});
		const brokerResolve = vi.fn(async () => ({
			provider: "google-antigravity" as const,
			credentials: {
				accessToken: "",
				rawBundle: {
					format: "agy-home-v1" as const,
					files: { ".gemini/t": Buffer.from("t").toString("base64") },
				},
			},
		}));
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (input) => {
				const url = String(input);
				if (url.includes("/api/v1/vcs/push-token")) {
					return new Response(JSON.stringify({}), { status: 401 });
				}
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			});
		try {
			expect(
				resolveNodeRepo(
					{ WORK_ITEMS_PR_REPO: "a/.., cogni-dao/node-template" },
					"cogni-dao/ignored",
				),
			).toBe("cogni-dao/node-template");
			expect(
				resolveNodeRepo(
					{ WORK_ITEMS_PR_REPO: undefined },
					"cogni-dao/from-spec",
				),
			).toBe("cogni-dao/from-spec");

			const cliExecutor = createCliHarnessExecutor({
				env: {
					NODE_AI_OPERATOR_KEY: "op-key-expired",
					COGNI_OPERATOR_URL: "https://cognidao.org",
				} as never,
				client: { streamCommand } as never,
				broker: { resolve: brokerResolve } as never,
				authorizer: { authorize: async () => ({ ok: true as const }) },
				agentAuthority: makeMockAgentAuthority({
					hasSandboxRole: true,
				}) as never,
				nodeRepo: "cogni-dao/node-template",
			});
			const result = runGraphWithScope({
				executor: cliExecutor,
				req: {
					runId: "11111111-1111-4111-8111-111111111131",
					graphId: "cli:developer",
					messages: [{ role: "user", content: "check" }],
					modelRef: {
						providerKey: "antigravity",
						modelId: "default",
						connectionId: "22222222-2222-4222-8222-222222222222",
					},
				},
				ctx: { actorUserId: "u-role" } as never,
				billing: {
					billingAccountId: "ba-role",
					virtualKeyId: "vk-role",
					requestId: "req-role",
					traceId: "trace-role",
				} as never,
				llmService: new AntigravityModelProvider().createLlmService(),
				usageSource: "antigravity" as never,
			});
			for await (const _ev of result.stream) {
				// drain
			}
			expect(await result.final).toMatchObject({ ok: true });
			expect(seenEnvs[0]?.GH_REPO).toBe("cogni-dao/node-template");
			expect(seenEnvs[0]?.GH_TOKEN).toBeUndefined();

			let shellBody: { envs?: Record<string, string> } | undefined;
			fetchSpy.mockImplementation(async (input, init) => {
				const url = String(input);
				if (url.includes("/api/v1/vcs/push-token")) {
					return new Response(JSON.stringify({}), { status: 401 });
				}
				if (init?.body && typeof init.body === "string") {
					shellBody = JSON.parse(init.body) as {
						envs?: Record<string, string>;
					};
				}
				return new Response('data: {"type":"execution_complete"}\n\n', {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			});
			const shellCap = createSandboxShellCapability(
				{
					SANDBOX_EXECD_TOKEN: "execd-tok",
					SANDBOX_BASE_URL: "https://sandbox.test",
					NODE_AI_OPERATOR_KEY: "op-key-expired",
					COGNI_OPERATOR_URL: "https://cognidao.org",
				} as never,
				"cogni-dao/node-template",
			);
			expect(shellCap).not.toBeNull();
			await runGraphWithScope({
				executor: {
					runGraph: () => ({
						stream: (async function* () {
							yield { type: "done" as const };
						})(),
						final: (async () => {
							await shellCap?.run({ command: "true", timeoutMs: 5000 });
							return {
								ok: true as const,
								runId: "11111111-1111-4111-8111-111111111132",
								requestId: "req-shell",
							};
						})(),
					}),
				},
				req: {
					runId: "11111111-1111-4111-8111-111111111132",
					graphId: "cli:developer",
					messages: [],
					modelRef: { providerKey: "antigravity", modelId: "default" },
				},
				billing: {
					billingAccountId: "ba-shell",
					virtualKeyId: "vk-shell",
					requestId: "req-shell",
					traceId: "trace-shell",
				} as never,
				llmService: new AntigravityModelProvider().createLlmService(),
				usageSource: "antigravity" as never,
			}).final;
			expect(shellBody?.envs).toMatchObject({
				GH_REPO: "cogni-dao/node-template",
			});
			expect(shellBody?.envs?.GH_TOKEN).toBeUndefined();
		} finally {
			fetchSpy.mockRestore();
		}
	});

	it("enforces sandbox:exec principal lock on cli:developer before spawn and skips it for cli-knowledge-reviewer and external callers (NO_DEAD_GRANT_TOGGLES)", async () => {
		const runCase = async (params: {
			graphId: `${string}:${string}`;
			runId: string;
			actorUserId: string;
			authority: ReturnType<typeof makeMockAgentAuthority>;
		}) => {
			const streamCommand = vi.fn(async function* () {
				yield {
					type: "stdout" as const,
					text: '{"event":"result","result":{"status":"SUCCESS","response":"ok","usage":{"input_tokens":1,"output_tokens":2}}}\n',
				};
				yield { type: "complete" as const, exitCode: 0, errorName: null };
			});
			const brokerResolve = vi.fn(async () => ({
				provider: "google-antigravity" as const,
				credentials: {
					accessToken: "",
					rawBundle: {
						format: "agy-home-v1" as const,
						files: { ".gemini/t": Buffer.from("t").toString("base64") },
					},
				},
			}));
			const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
				new Response(
					JSON.stringify({
						token: "ghs_test_token_1234567890",
						expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
						owner: "cogni-dao",
						repo: "node-template",
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
			);
			try {
				const cliExecutor = createCliHarnessExecutor({
					env: {
						NODE_AI_OPERATOR_KEY: "op-key-test",
						COGNI_OPERATOR_URL: "https://cognidao.org",
					} as never,
					client: { streamCommand } as never,
					broker: { resolve: brokerResolve } as never,
					authorizer: { authorize: async () => ({ ok: true as const }) },
					agentAuthority: params.authority as never,
					nodeRepo: "cogni-dao/node-template",
				});
				const result = runGraphWithScope({
					executor: cliExecutor,
					req: {
						runId: params.runId,
						graphId: params.graphId,
						messages: [{ role: "user", content: "hi" }],
						modelRef: {
							providerKey: "antigravity",
							modelId: "default",
							connectionId: "22222222-2222-4222-8222-222222222222",
						},
					},
					ctx: { actorUserId: params.actorUserId } as never,
					billing: {
						billingAccountId: "ba-lock",
						virtualKeyId: "vk-lock",
						requestId: "req-lock",
						traceId: "trace-lock",
					} as never,
					llmService: new AntigravityModelProvider().createLlmService(),
					usageSource: "antigravity" as never,
				});
				for await (const _ev of result.stream) {
					// drain
				}
				return {
					final: await result.final,
					streamCommand,
					brokerResolve,
					fetchSpy,
				};
			} finally {
				fetchSpy.mockRestore();
			}
		};

		// Off -> denied before slot, credentials, push-token, or spawn
		const deniedAuth = makeMockAgentAuthority({ hasSandboxRole: false });
		const denied = await runCase({
			graphId: "cli:developer",
			runId: "11111111-1111-4111-8111-111111111141",
			actorUserId: "u-human",
			authority: deniedAuth,
		});
		expect(denied.final).toMatchObject({ ok: false, error: "invalid_request" });
		expect(denied.streamCommand).not.toHaveBeenCalled();
		expect(denied.brokerResolve).not.toHaveBeenCalled();
		expect(denied.fetchSpy).not.toHaveBeenCalled();
		expect(deniedAuth.resolvePrincipal).toHaveBeenCalledWith("cli-developer");
		expect(deniedAuth.onDecision).toHaveBeenCalledWith(
			expect.objectContaining({
				principal: "dev-principal-id",
				subject: "u-human",
				payer: "ba-lock",
				tool: "core__sandbox_shell",
				decision: "deny",
				code: "policy_denied",
				reason: "no_role",
				runId: "11111111-1111-4111-8111-111111111141",
			}),
		);

		// On -> allowed
		const allowedAuth = makeMockAgentAuthority({ hasSandboxRole: true });
		const allowed = await runCase({
			graphId: "cli:developer",
			runId: "11111111-1111-4111-8111-111111111142",
			actorUserId: "u-human",
			authority: allowedAuth,
		});
		expect(allowed.final).toMatchObject({ ok: true });
		expect(allowed.streamCommand).toHaveBeenCalledTimes(1);
		expect(allowedAuth.onDecision).toHaveBeenCalledWith(
			expect.objectContaining({
				principal: "dev-principal-id",
				subject: "u-human",
				tool: "core__sandbox_shell",
				decision: "allow",
				code: "allowed",
			}),
		);

		// Fail-closed: missing principalId
		const missingPrincipal = await runCase({
			graphId: "cli:developer",
			runId: "11111111-1111-4111-8111-111111111143",
			actorUserId: "u-human",
			authority: makeMockAgentAuthority({
				principalId: null,
				hasSandboxRole: true,
			}),
		});
		expect(missingPrincipal.final).toMatchObject({
			ok: false,
			error: "invalid_request",
		});
		expect(missingPrincipal.streamCommand).not.toHaveBeenCalled();

		// Fail-closed: store unavailable
		const storeErrAuth = makeMockAgentAuthority({ throwOnStore: true });
		const storeErr = await runCase({
			graphId: "cli:developer",
			runId: "11111111-1111-4111-8111-111111111144",
			actorUserId: "u-human",
			authority: storeErrAuth,
		});
		expect(storeErr.final).toMatchObject({
			ok: false,
			error: "invalid_request",
		});
		expect(storeErr.streamCommand).not.toHaveBeenCalled();
		expect(storeErrAuth.onDecision).toHaveBeenCalledWith(
			expect.objectContaining({
				decision: "deny",
				code: "authz_unavailable",
				reason: "store_unavailable",
			}),
		);

		// Fail-closed: system principalClass & principalClass lookup failure
		const sysDenied = await runCase({
			graphId: "cli:developer",
			runId: "11111111-1111-4111-8111-111111111145",
			actorUserId: "sys-1",
			authority: makeMockAgentAuthority({
				principalClass: "system",
				hasSandboxRole: true,
			}),
		});
		expect(sysDenied.final).toMatchObject({
			ok: false,
			error: "invalid_request",
		});
		expect(sysDenied.streamCommand).not.toHaveBeenCalled();

		const classErr = await runCase({
			graphId: "cli:developer",
			runId: "11111111-1111-4111-8111-111111111146",
			actorUserId: "u-human",
			authority: makeMockAgentAuthority({ throwOnPrincipalClass: true }),
		});
		expect(classErr.final).toMatchObject({
			ok: false,
			error: "invalid_request",
		});
		expect(classErr.streamCommand).not.toHaveBeenCalled();

		// cli:knowledge-reviewer does not list core__sandbox_shell -> skips principal lock
		const reviewerAuth = makeMockAgentAuthority({ hasSandboxRole: false });
		const reviewer = await runCase({
			graphId: "cli:knowledge-reviewer",
			runId: "11111111-1111-4111-8111-111111111147",
			actorUserId: "u-human",
			authority: reviewerAuth,
		});
		expect(reviewer.final).toMatchObject({ ok: true });
		expect(reviewer.streamCommand).toHaveBeenCalledTimes(1);
		expect(reviewerAuth.withStore).not.toHaveBeenCalled();

		// External caller already gated by authorizer.authorize -> not blocked by developer toggle
		const externalAuth = makeMockAgentAuthority({
			principalClass: "external",
			hasSandboxRole: false,
		});
		const external = await runCase({
			graphId: "cli:developer",
			runId: "11111111-1111-4111-8111-111111111148",
			actorUserId: "ext-agent-1",
			authority: externalAuth,
		});
		expect(external.final).toMatchObject({ ok: true });
		expect(external.streamCommand).toHaveBeenCalledTimes(1);
		expect(externalAuth.withStore).not.toHaveBeenCalled();
	});

	it("auto-resolves omitted BYO connectionId in resolveChatByoModelRef and fails fast when disconnected", async () => {
		const reader = vi.fn(
			async () =>
				new Map([
					["google-antigravity", "11111111-1111-4111-8111-111111111111"],
					["openai-chatgpt", "22222222-2222-4222-8222-222222222222"],
					["openai-compatible", "33333333-3333-4333-8333-333333333333"],
				]),
		);

		// Platform modelRef passes through without reading connections.
		await expect(
			resolveChatByoModelRef(
				{ providerKey: "platform", modelId: "gpt-oss-120b" },
				reader,
			),
		).resolves.toEqual({
			ok: true,
			modelRef: { providerKey: "platform", modelId: "gpt-oss-120b" },
		});
		expect(reader).not.toHaveBeenCalled();

		// Explicit connectionId passes through without reading connections.
		await expect(
			resolveChatByoModelRef(
				{
					providerKey: "antigravity",
					modelId: "default",
					connectionId: "99999999-9999-4999-8999-999999999999",
				},
				reader,
			),
		).resolves.toEqual({
			ok: true,
			modelRef: {
				providerKey: "antigravity",
				modelId: "default",
				connectionId: "99999999-9999-4999-8999-999999999999",
			},
		});
		expect(reader).not.toHaveBeenCalled();

		// Omitted (or blank) connectionId resolves for all 3 BYO providers.
		await expect(
			resolveChatByoModelRef(
				{ providerKey: "antigravity", modelId: "default" },
				reader,
			),
		).resolves.toEqual({
			ok: true,
			modelRef: {
				providerKey: "antigravity",
				modelId: "default",
				connectionId: "11111111-1111-4111-8111-111111111111",
			},
		});
		await expect(
			resolveChatByoModelRef(
				{ providerKey: "codex", modelId: "gpt-5.3-codex", connectionId: "   " },
				reader,
			),
		).resolves.toEqual({
			ok: true,
			modelRef: {
				providerKey: "codex",
				modelId: "gpt-5.3-codex",
				connectionId: "22222222-2222-4222-8222-222222222222",
			},
		});
		await expect(
			resolveChatByoModelRef(
				{ providerKey: "openai-compatible", modelId: "local-llama" },
				reader,
			),
		).resolves.toEqual({
			ok: true,
			modelRef: {
				providerKey: "openai-compatible",
				modelId: "local-llama",
				connectionId: "33333333-3333-4333-8333-333333333333",
			},
		});

		// Disconnected BYO provider returns { ok: false, error }.
		await expect(
			resolveChatByoModelRef(
				{ providerKey: "antigravity", modelId: "default" },
				async () => new Map(),
			),
		).resolves.toMatchObject({
			ok: false,
			error: expect.stringContaining('No active "antigravity" connection'),
		});
	});

	it("returns terminal graphErrorRunResult instead of throwing synchronously when connectionId or broker is missing", async () => {
		const warn = vi.fn();
		const spy = vi.spyOn(containerMod, "getContainer").mockReturnValue({
			log: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() },
			langfuse: null,
			nodeId: "node-test",
		} as never);
		try {
			const makeExecutor = (broker?: unknown) =>
				createScopedGraphExecutor({
					executor: { runGraph: vi.fn() } as never,
					billing: {
						billingAccountId: "ba-1",
						virtualKeyId: "vk-1",
						requestId: "req-1",
						traceId: "trace-1",
					} as never,
					preflightCheckFn: vi.fn(async () => ({ allowed: true })) as never,
					commitByoUsage: vi.fn(async () => {}) as never,
					resolver: {
						resolve: () => ({
							requiresConnection: true,
							usageSource: "antigravity",
						}),
					} as never,
					actorId: "user-1",
					runKind: undefined,
					...(broker ? { broker: broker as never } : {}),
				});

			const missingConn = makeExecutor({ resolve: vi.fn() }).runGraph(
				{
					runId: "11111111-1111-4111-8111-111111111191",
					graphId: "cli:developer",
					messages: [{ role: "user", content: "hi" }],
					modelRef: { providerKey: "antigravity", modelId: "default" },
				},
				{ actorUserId: "user-1", requestId: "req-missing-conn" },
			);
			const missingConnEvents = [];
			for await (const ev of missingConn.stream) missingConnEvents.push(ev);
			expect(await missingConn.final).toMatchObject({
				ok: false,
				error: "invalid_request",
			});
			expect(missingConnEvents.map((e) => e.type)).toEqual(["error", "done"]);

			const missingBroker = makeExecutor(undefined).runGraph(
				{
					runId: "11111111-1111-4111-8111-111111111192",
					graphId: "cli:developer",
					messages: [{ role: "user", content: "hi" }],
					modelRef: {
						providerKey: "antigravity",
						modelId: "default",
						connectionId: "22222222-2222-4222-8222-222222222222",
					},
				},
				{ actorUserId: "user-1", requestId: "req-missing-broker" },
			);
			const missingBrokerEvents = [];
			for await (const ev of missingBroker.stream) missingBrokerEvents.push(ev);
			expect(await missingBroker.final).toMatchObject({
				ok: false,
				error: "provider_unavailable",
			});
			expect(missingBrokerEvents.map((e) => e.type)).toEqual(["error", "done"]);
			expect(warn).toHaveBeenCalledTimes(2);
		} finally {
			spy.mockRestore();
		}
	});
});
