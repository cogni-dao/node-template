// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { randomBytes, randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
	mockHeaders,
	mockAuthSecret,
	mockAuthorize,
	mockAuthorizeRoute,
	mockPrincipalClass,
	mockResolvePrincipal,
	mockOnDecision,
	mockWithTenantRows,
	mockBoundWallets,
	mockAdminCheck,
	mockListOwnAccess,
	mockPrincipalKind,
	mockPrincipalName,
	mockCreateContribution,
	mockAppendContributionCommit,
} = vi.hoisted(() => ({
	mockHeaders: vi.fn(),
	mockAuthSecret: "test-auth-secret-minimum-32-chars-sandbox-mcp",
	mockAuthorize: vi.fn(),
	mockAuthorizeRoute: vi.fn(),
	mockPrincipalClass: vi.fn(),
	mockResolvePrincipal: vi.fn(),
	mockOnDecision: vi.fn(),
	mockWithTenantRows: vi.fn(),
	mockBoundWallets: vi.fn(async () => [] as string[]),
	mockAdminCheck: vi.fn(async () => "deny" as "allow" | "deny" | "unavailable"),
	mockListOwnAccess: vi.fn(
		async () =>
			[] as Array<{
				scope: string;
				state: string;
				at: string;
				accountId: string | null;
			}>,
	),
	mockPrincipalKind: vi.fn(async () => "agent" as const),
	mockPrincipalName: vi.fn(async () => "node-ai" as string | null),
	mockCreateContribution: vi.fn(async () =>
		Response.json({ id: "contrib-1" }, { status: 201 }),
	),
	mockAppendContributionCommit: vi.fn(async () =>
		Response.json({ seq: 2 }, { status: 201 }),
	),
}));

vi.mock("next/headers", () => ({
	headers: mockHeaders,
}));

vi.mock("@/shared/env/server", () => ({
	serverEnv: () => ({
		AUTH_SECRET: mockAuthSecret,
		APP_BASE_URL: "https://node-template-test.cognidao.org",
		APP_BUILD_SHA: "abc1234",
	}),
}));

vi.mock("@/shared/env", () => ({
	serverEnv: () => ({
		AUTH_SECRET: mockAuthSecret,
		APP_BASE_URL: "https://node-template-test.cognidao.org",
		APP_BUILD_SHA: "abc1234",
	}),
}));

vi.mock("@/shared/config", () => ({
	getNodeName: () => "node-template",
	getNodeId: () => "b927a9dd-6132-4fc9-a51e-e3cee2568e3c",
}));

vi.mock("@/lib/auth/server", () => ({
	getServerSessionUser: vi.fn(async () => null),
}));

vi.mock("@cogni/agent-grants", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@cogni/agent-grants")>();
	return {
		...actual,
		authorize: mockAuthorize,
	};
});

vi.mock("@cogni/db-client", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@cogni/db-client")>();
	return {
		...actual,
		withTenantScope: async (
			_db: unknown,
			_actor: unknown,
			fn: (tx: unknown) => Promise<unknown>,
		) => {
			const tx = {
				select: () => ({
					from: () => ({
						where: () => ({
							limit: async () => mockWithTenantRows(),
						}),
					}),
				}),
			};
			return fn(tx);
		},
	};
});

const mockContainer = {
	agentAuthority: {
		authorizeRoute: mockAuthorizeRoute,
		principalClass: mockPrincipalClass,
		resolvePrincipal: mockResolvePrincipal,
		boundWallets: mockBoundWallets,
		adminCheck: mockAdminCheck,
		listOwnAccess: mockListOwnAccess,
		principalKind: mockPrincipalKind,
		principalName: mockPrincipalName,
		guardDeps: {
			withStore: async <T>(fn: (store: unknown) => Promise<T>) => fn({}),
			adminCheck: async () => "allow" as const,
			onDecision: mockOnDecision,
		},
	},
	toolBundle: [
		{
			contract: {
				name: "core__work_item_update",
				requires: {
					scope: "work_item:transition",
					kind: "node" as const,
					subject: "member" as const,
					label: "Update work items",
					description: "Update work items",
				},
			},
		},
		{
			contract: {
				name: "core__work_item_artifact_record",
				requires: {
					scope: "work_item:transition",
					kind: "node" as const,
					subject: "member" as const,
					label: "Record work item artifacts",
					description: "Record work item artifacts",
				},
			},
		},
	],
};

vi.mock("@/bootstrap/container", () => ({
	getContainer: () => mockContainer,
}));

vi.mock("@/app/api/v1/knowledge/contributions/_handlers", () => ({
	handleCreate: mockCreateContribution,
	handleAppendCommit: mockAppendContributionCommit,
	handleClose: vi.fn(),
	handleDiff: vi.fn(),
	handleGetById: vi.fn(),
	handleListCommits: vi.fn(),
	handleMerge: vi.fn(),
}));

import { runInScope } from "@/adapters/server/ai/execution-scope";
import { resolveRequestIdentity } from "@/app/_lib/auth/request-identity";
import {
	issueSandboxMcpToken,
	sandboxMcpSessionStore,
	verifySandboxMcpToken,
} from "@/app/_lib/auth/sandbox-mcp-token";
import { nodeMcpPorts } from "@/app/api/v1/mcp/_ports";
import { resolveCliAgentEntry } from "@/bootstrap/ai/cli-agent-catalog";
import {
	isAntigravityModelRef,
	isCliGraphId,
	SandboxScheduleError,
	sandboxProviderForModelRef,
	validateAndResolveSandboxScheduleModelRef,
} from "@/bootstrap/capabilities/sandbox-schedule";
import { createScheduleCapability } from "@/bootstrap/capabilities/schedule";
import { createNodeMcpServer } from "@/mcp/server";
import { decodeConnectionsEncryptionKey } from "@/shared/crypto/connections-encryption-key";

const noopLog = {
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
	debug: vi.fn(),
};

describe("decodeConnectionsEncryptionKey", () => {
	const key = randomBytes(32);

	it("accepts strict 64-char hex, canonical base64, and base64url", () => {
		expect(decodeConnectionsEncryptionKey(key.toString("hex"))).toEqual(key);
		expect(
			decodeConnectionsEncryptionKey(key.toString("hex").toUpperCase()),
		).toEqual(key);
		expect(
			decodeConnectionsEncryptionKey(`  ${key.toString("hex")}  `),
		).toEqual(key);
		expect(decodeConnectionsEncryptionKey(key.toString("base64"))).toEqual(key);
		expect(decodeConnectionsEncryptionKey(key.toString("base64url"))).toEqual(
			key,
		);
		expect(
			decodeConnectionsEncryptionKey(key.toString("base64").replace(/=+$/, "")),
		).toEqual(key);
	});

	it("rejects empty, wrong-length, garbage, and non-canonical trailing bits", () => {
		expect(decodeConnectionsEncryptionKey(undefined)).toBeNull();
		expect(decodeConnectionsEncryptionKey("")).toBeNull();
		expect(decodeConnectionsEncryptionKey("deadbeef")).toBeNull();
		expect(
			decodeConnectionsEncryptionKey(randomBytes(16).toString("base64")),
		).toBeNull();
		const canonical = key.toString("base64").replace(/=+$/, "");
		const alphabet =
			"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
		const lastIdx = alphabet.indexOf(canonical[42] ?? "A");
		const badChar = alphabet[(lastIdx ^ 1) % 64] ?? "B";
		expect(
			decodeConnectionsEncryptionKey(`${canonical.slice(0, 42)}${badChar}=`),
		).toBeNull();
	});
});

describe("sandbox-mcp-token and ROUTE_PINNED_SANDBOX_MCP", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("issues and verifies valid tokens and rejects tampered, expired, or bad-graph tokens", () => {
		const runId = randomUUID();
		const token = issueSandboxMcpToken({
			userId: "user-1",
			graphId: "langgraph:work-prioritizer",
			principalSlug: "prioritizer",
			runId,
			runKind: "system_scheduled",
			ttlSeconds: 9999,
		});
		const verified = verifySandboxMcpToken(token);
		expect(verified).toMatchObject({
			sub: "user-1",
			graphId: "langgraph:work-prioritizer",
			principalSlug: "prioritizer",
			runId,
			runKind: "system_scheduled",
			aud: "mcp",
		});
		expect((verified?.exp ?? 0) - (verified?.iat ?? 0)).toBe(900);
		expect(verifySandboxMcpToken(`${token}x`)).toBeNull();
		expect(
			issueSandboxMcpToken({
				userId: "user-1",
				graphId: "langgraph:cogni",
				principalSlug: "node-ai",
				runId,
				ttlSeconds: 5,
			}),
		).toMatch(/^cogni_sb_mcp_v1_/);
		expect(() =>
			issueSandboxMcpToken({
				userId: "user-1",
				graphId: "invalid graph id!",
				runId,
				ttlSeconds: 120,
			}),
		).toThrow();
		expect(() =>
			issueSandboxMcpToken({
				userId: "user-1",
				graphId: "langgraph:cogni",
				principalSlug: "BAD SLUG!",
				runId,
				ttlSeconds: 120,
			}),
		).toThrow();
		expect(() =>
			issueSandboxMcpToken({
				userId: "user-1",
				graphId: "langgraph:cogni",
				runId,
				ttlSeconds: Number.NaN,
			}),
		).toThrow();
		expect(() =>
			issueSandboxMcpToken({
				userId: "user-1",
				graphId: "langgraph:cogni",
				runId,
				ttlSeconds: Number.POSITIVE_INFINITY,
			}),
		).toThrow();

		const shortToken = issueSandboxMcpToken({
			userId: "user-1",
			graphId: "langgraph:cogni",
			runId,
			ttlSeconds: 60,
		});
		vi.useFakeTimers();
		try {
			vi.advanceTimersByTime(61_000);
			expect(verifySandboxMcpToken(shortToken)).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it("rejects cogni_sb_mcp_v1_ in resolveRequestIdentity() outside sandboxMcpSessionStore", async () => {
		const token = issueSandboxMcpToken({
			userId: "user-1",
			graphId: "langgraph:cogni",
			runId: randomUUID(),
			ttlSeconds: 120,
		});
		mockHeaders.mockResolvedValue(
			new Headers({ authorization: `Bearer ${token}` }),
		);

		// Direct HTTP route outside POST /api/v1/mcp -> null (401)
		expect(await resolveRequestIdentity()).toBeNull();

		// Inside POST /api/v1/mcp ALS scope -> pinned user
		const pinnedUser = {
			id: "user-1",
			walletAddress: null,
			displayName: null,
			avatarColor: null,
			via: "bearer" as const,
		};
		const inside = await sandboxMcpSessionStore.run(
			{
				user: pinnedUser,
				graphId: "langgraph:cogni",
				principalSlug: "node-ai",
				runId: randomUUID(),
				principalClass: "human",
				actingPrincipalId: "node-ai-id",
			},
			() => resolveRequestIdentity(),
		);
		expect(inside).toEqual(pinnedUser);
	});
});

describe("createNodeMcpServer sandbox RBAC and runAttribution", () => {
	const callWorkItemUpdate = async (session: {
		principalClass: string;
		actingPrincipalId: string | null;
		runId: string;
		runKind?: "user_immediate" | "system_scheduled";
	}) => {
		const captured: { attribution?: unknown } = {};
		const handler = sandboxMcpSessionStore.run(
			{
				user: {
					id: "caller-1",
					walletAddress: null,
					displayName: null,
					avatarColor: null,
					via: "bearer",
				},
				graphId: "cli:developer",
				runId: session.runId,
				...(session.runKind ? { runKind: session.runKind } : {}),
				principalClass: session.principalClass,
				actingPrincipalId: session.actingPrincipalId,
			},
			() =>
				createNodeMcpServer(
					{
						reads: {} as never,
						writes: {
							work_item_update: async (_args, ctx) => {
								captured.attribution = ctx.attribution;
								return { status: 200, body: { ok: true } };
							},
						} as never,
					},
					noopLog as never,
				),
		);
		const req = new Request(
			"https://node-template-test.cognidao.org/api/v1/mcp",
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: {
						name: "work_item_update",
						arguments: {
							id: "task.0305",
							reason: "test update",
							set: { status: "needs_implement" },
						},
					},
				}),
			},
		);
		const res = await handler(req, {
			caller: { userId: "caller-1", via: "bearer" },
			reqId: "req-1",
		});
		return { res, body: await res.json(), captured };
	};

	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("uses dual-lock authorize() and runAttribution for human callers", async () => {
		const runId = randomUUID();
		mockAuthorize.mockResolvedValue({ decision: "allow", basis: "role" });
		const { body, captured } = await callWorkItemUpdate({
			principalClass: "human",
			actingPrincipalId: "node-ai-uuid",
			runId,
			runKind: "system_scheduled",
		});
		expect(body.result?.isError).not.toBe(true);
		expect(mockAuthorize).toHaveBeenCalledWith(
			expect.anything(),
			expect.any(Function),
			expect.objectContaining({
				principalId: "node-ai-uuid",
				subjectUserId: "caller-1",
			}),
		);
		expect(captured.attribution).toEqual({
			actor: "node-ai-uuid",
			requestedBy: "caller-1",
			run: { id: runId, kind: "system_scheduled" },
		});
	});

	it("delegates external agents to their own agent_roles with zero escalation", async () => {
		const runId = randomUUID();
		mockAuthorizeRoute.mockResolvedValue({
			decision: "deny",
			code: "policy_denied",
			reason: "no_role",
		});
		const { body } = await callWorkItemUpdate({
			principalClass: "external",
			actingPrincipalId: "caller-1",
			runId,
		});
		expect(mockAuthorize).not.toHaveBeenCalled();
		expect(mockAuthorizeRoute).toHaveBeenCalledWith(
			expect.objectContaining({
				toolId: "core__work_item_update",
				userId: "caller-1",
				via: "bearer",
			}),
		);
		expect(body.result?.isError).toBe(true);
	});

	it("guards human knowledge_contribution_create on actingPrincipalId and uses authorizeRoute(via: session)", async () => {
		const callContribute = async (actingPrincipalId: string | null) => {
			const handler = sandboxMcpSessionStore.run(
				{
					user: {
						id: "caller-1",
						walletAddress: null,
						displayName: null,
						avatarColor: null,
						via: "bearer",
					},
					graphId: "cli:developer",
					runId: randomUUID(),
					principalClass: "human",
					actingPrincipalId,
				},
				() =>
					createNodeMcpServer(
						{
							reads: {} as never,
							writes: {
								knowledge_contribution_create: async () => ({
									status: 201,
									body: { id: "contrib-1" },
								}),
							} as never,
						},
						noopLog as never,
					),
			);
			const req = new Request(
				"https://node-template-test.cognidao.org/api/v1/mcp",
				{
					method: "POST",
					headers: {
						"content-type": "application/json",
						accept: "application/json, text/event-stream",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: {
							name: "knowledge_contribution_create",
							arguments: {
								message: "Add design note",
								edits: [
									{
										op: "patch",
										targetRowId: "sandbox-cli-agent-sessions",
										entry: { useWhen: "testing route-only guard" },
									},
								],
							},
						},
					}),
				},
			);
			const res = await handler(req, {
				caller: { userId: "caller-1", via: "bearer" },
				reqId: "req-2",
			});
			return res.json();
		};

		const denied = await callContribute(null);
		expect(denied.result?.isError).toBe(true);
		expect(mockAuthorize).not.toHaveBeenCalled();
		expect(mockAuthorizeRoute).not.toHaveBeenCalled();

		mockAuthorize.mockResolvedValueOnce({
			decision: "deny",
			code: "policy_denied",
			reason: "missing_role",
		});
		const ungranted = await callContribute("cli-developer-uuid");
		expect(ungranted.result?.isError).toBe(true);
		expect(ungranted.result?.structuredContent).toMatchObject({
			code: "policy_denied",
		});
		expect(mockAuthorize).toHaveBeenCalledWith(
			expect.anything(),
			expect.anything(),
			expect.objectContaining({
				principalId: "cli-developer-uuid",
				subjectUserId: "caller-1",
				requires: expect.objectContaining({ scope: "knowledge:contribute" }),
			}),
		);
		expect(mockAuthorizeRoute).not.toHaveBeenCalled();

		mockAuthorize.mockResolvedValueOnce({ decision: "allow", basis: "role" });
		const allowed = await callContribute("cli-developer-uuid");
		expect(allowed.result?.isError).not.toBe(true);
		expect(mockAuthorizeRoute).not.toHaveBeenCalled();
	});

	it("hard-blocks knowledge_contribution_merge and close for sandbox CLI sessions and gates commit on actingPrincipalId", async () => {
		const mergeSpy = vi.fn(async () => ({
			status: 200,
			body: { merged: true },
		}));
		const closeSpy = vi.fn(async () => ({
			status: 200,
			body: { closed: true },
		}));
		const callTool = async (
			name: string,
			args: Record<string, unknown>,
			actingPrincipalId: string | null,
		) => {
			const handler = sandboxMcpSessionStore.run(
				{
					user: {
						id: "caller-1",
						walletAddress: null,
						displayName: null,
						avatarColor: null,
						via: "bearer",
					},
					graphId: "cli:developer",
					runId: randomUUID(),
					principalClass: "human",
					actingPrincipalId,
				},
				() =>
					createNodeMcpServer(
						{
							reads: {} as never,
							writes: {
								knowledge_contribution_merge: mergeSpy,
								knowledge_contribution_close: closeSpy,
								knowledge_contribution_commit: async () => ({
									status: 201,
									body: { seq: 2 },
								}),
							} as never,
						},
						noopLog as never,
					),
			);
			const req = new Request(
				"https://node-template-test.cognidao.org/api/v1/mcp",
				{
					method: "POST",
					headers: {
						"content-type": "application/json",
						accept: "application/json, text/event-stream",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: { name, arguments: args },
					}),
				},
			);
			const res = await handler(req, {
				caller: { userId: "caller-1", via: "bearer" },
				reqId: "req-contrib",
			});
			return res.json();
		};

		const mergeDenied = await callTool(
			"knowledge_contribution_merge",
			{ id: "contrib-1" },
			"node-ai-uuid",
		);
		expect(mergeDenied.error?.code).toBe(-32602);
		expect(mergeDenied.error?.message).toMatch(/not found/i);
		expect(mergeSpy).not.toHaveBeenCalled();

		const closeDenied = await callTool(
			"knowledge_contribution_close",
			{ id: "contrib-1", reason: "nope" },
			"node-ai-uuid",
		);
		expect(closeDenied.error?.code).toBe(-32602);
		expect(closeDenied.error?.message).toMatch(/not found/i);
		expect(closeSpy).not.toHaveBeenCalled();

		const commitNoPrincipal = await callTool(
			"knowledge_contribution_commit",
			{
				id: "contrib-1",
				message: "Update",
				edits: [
					{
						op: "patch",
						targetRowId: "sandbox-cli-agent-sessions",
						entry: { useWhen: "testing commit guard" },
					},
				],
			},
			null,
		);
		expect(commitNoPrincipal.result?.isError).toBe(true);
		expect(mockAuthorize).not.toHaveBeenCalled();
		expect(mockAuthorizeRoute).not.toHaveBeenCalled();

		mockAuthorize.mockResolvedValueOnce({ decision: "allow", basis: "role" });
		const commitAllowed = await callTool(
			"knowledge_contribution_commit",
			{
				id: "contrib-1",
				message: "Update",
				edits: [
					{
						op: "patch",
						targetRowId: "sandbox-cli-agent-sessions",
						entry: { useWhen: "testing commit guard" },
					},
				],
			},
			"cli-developer-uuid",
		);
		expect(commitAllowed.result?.isError).not.toBe(true);
		expect(mockAuthorize).toHaveBeenCalledWith(
			expect.anything(),
			expect.anything(),
			expect.objectContaining({
				principalId: "cli-developer-uuid",
				subjectUserId: "caller-1",
				requires: expect.objectContaining({ scope: "knowledge:contribute" }),
			}),
		);
		expect(mockAuthorizeRoute).not.toHaveBeenCalled();
	});

	it("denies system principals fail-closed", async () => {
		const { body } = await callWorkItemUpdate({
			principalClass: "system",
			actingPrincipalId: null,
			runId: randomUUID(),
		});
		expect(mockAuthorize).not.toHaveBeenCalled();
		expect(mockAuthorizeRoute).not.toHaveBeenCalled();
		expect(body.result?.isError).toBe(true);
	});

	it("enforces per-role MCP write allowlists for cli:knowledge-reviewer and fails closed on unregistered graphIds", async () => {
		const callRoleTool = async (
			graphId: string,
			name: string,
			args: Record<string, unknown>,
		) => {
			const updateSpy = vi.fn(async () => ({
				status: 200,
				body: { ok: true },
			}));
			const contribSpy = vi.fn(async () => ({
				status: 201,
				body: { id: "c-1" },
			}));
			const artifactSpy = vi.fn(async () => ({
				status: 201,
				body: { id: "wia-1" },
			}));
			const handler = sandboxMcpSessionStore.run(
				{
					user: {
						id: "caller-1",
						walletAddress: null,
						displayName: null,
						avatarColor: null,
						via: "bearer",
					},
					graphId,
					runId: randomUUID(),
					principalClass: "human",
					actingPrincipalId: "node-ai-uuid",
				},
				() =>
					createNodeMcpServer(
						{
							reads: {} as never,
							writes: {
								work_item_update: updateSpy,
								knowledge_contribution_create: contribSpy,
								work_item_artifact_record: artifactSpy,
							} as never,
						},
						noopLog as never,
					),
			);
			const req = new Request(
				"https://node-template-test.cognidao.org/api/v1/mcp",
				{
					method: "POST",
					headers: {
						"content-type": "application/json",
						accept: "application/json, text/event-stream",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: { name, arguments: args },
					}),
				},
			);
			const res = await handler(req, {
				caller: { userId: "caller-1", via: "bearer" },
				reqId: "req-role",
			});
			return {
				body: await res.json(),
				updateSpy,
				contribSpy,
				artifactSpy,
			};
		};

		mockAuthorize.mockResolvedValue({ decision: "allow", basis: "role" });
		const artifactAllowed = await callRoleTool(
			"cli:knowledge-reviewer",
			"work_item_artifact_record",
			{
				id: "task.0305",
				kind: "design_review",
				subject: "knowledge:contrib-1@abc",
				verdict: "approve",
			},
		);
		expect(artifactAllowed.body.result?.isError).not.toBe(true);
		expect(artifactAllowed.artifactSpy).toHaveBeenCalledTimes(1);
		expect(mockAuthorize).toHaveBeenCalledTimes(1);

		vi.clearAllMocks();
		const updateDenied = await callRoleTool(
			"cli:knowledge-reviewer",
			"work_item_update",
			{
				id: "task.0305",
				reason: "not allowed",
				set: { status: "needs_implement" },
			},
		);
		expect(updateDenied.body.error?.code).toBe(-32602);
		expect(updateDenied.body.error?.message).toMatch(/not found/i);
		expect(updateDenied.updateSpy).not.toHaveBeenCalled();
		expect(mockAuthorize).not.toHaveBeenCalled();
		expect(mockAuthorizeRoute).not.toHaveBeenCalled();

		const contribDenied = await callRoleTool(
			"cli:knowledge-reviewer",
			"knowledge_contribution_create",
			{
				message: "not allowed",
				edits: [
					{
						op: "patch",
						targetRowId: "sandbox-cli-agent-sessions",
						entry: { useWhen: "should be denied" },
					},
				],
			},
		);
		expect(contribDenied.body.error?.code).toBe(-32602);
		expect(contribDenied.body.error?.message).toMatch(/not found/i);
		expect(contribDenied.contribSpy).not.toHaveBeenCalled();
		expect(mockAuthorize).not.toHaveBeenCalled();
		expect(mockAuthorizeRoute).not.toHaveBeenCalled();

		for (const unregistered of ["langgraph:cogni", "cli:unknown"]) {
			const denied = await callRoleTool(
				unregistered,
				"work_item_artifact_record",
				{
					id: "task.0305",
					kind: "design_review",
					subject: "knowledge:contrib-1@abc",
					verdict: "approve",
				},
			);
			expect(denied.body.error?.code).toBe(-32602);
			expect(denied.body.error?.message).toMatch(/not found/i);
			expect(denied.artifactSpy).not.toHaveBeenCalled();
			expect(mockAuthorize).not.toHaveBeenCalled();
			expect(mockAuthorizeRoute).not.toHaveBeenCalled();
		}
	});

	it("filters tools/list by CLI role (18/14/13) and reports acting principal from node_whoami", async () => {
		const callSandboxRpc = async (
			session: {
				graphId: string;
				principalSlug?: string;
				principalClass: string;
				actingPrincipalId: string | null;
			},
			method: string,
			params: Record<string, unknown> = {},
		) => {
			const handler = sandboxMcpSessionStore.run(
				{
					user: {
						id: "caller-human",
						walletAddress: null,
						displayName: null,
						avatarColor: null,
						via: "bearer",
					},
					runId: randomUUID(),
					...session,
				},
				() =>
					createNodeMcpServer(
						{ reads: {} as never, writes: {} as never },
						noopLog as never,
					),
			);
			const req = new Request(
				"https://node-template-test.cognidao.org/api/v1/mcp",
				{
					method: "POST",
					headers: {
						"content-type": "application/json",
						accept: "application/json, text/event-stream",
					},
					body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
				},
			);
			const res = await handler(req, {
				caller: { userId: "caller-human", via: "bearer" },
				reqId: "req-list-whoami",
			});
			return res.json();
		};

		const devList = await callSandboxRpc(
			{
				graphId: "cli:developer",
				principalSlug: "node-ai",
				principalClass: "human",
				actingPrincipalId: "node-ai-uuid",
			},
			"tools/list",
		);
		const devNames: string[] = devList.result.tools.map(
			(t: { name: string }) => t.name,
		);
		expect(devNames).toHaveLength(18);
		expect(devNames).not.toContain("knowledge_contribution_close");
		expect(devNames).not.toContain("knowledge_contribution_merge");

		const revList = await callSandboxRpc(
			{
				graphId: "cli:knowledge-reviewer",
				principalSlug: "node-ai",
				principalClass: "human",
				actingPrincipalId: "node-ai-uuid",
			},
			"tools/list",
		);
		expect(revList.result.tools).toHaveLength(14);
		expect(
			revList.result.tools.some(
				(t: { name: string }) => t.name === "work_item_artifact_record",
			),
		).toBe(true);

		for (const graphId of ["langgraph:cogni", "cli:unknown"]) {
			const unregList = await callSandboxRpc(
				{
					graphId,
					principalClass: "human",
					actingPrincipalId: "node-ai-uuid",
				},
				"tools/list",
			);
			expect(unregList.result.tools).toHaveLength(13);
		}

		const devInit = await callSandboxRpc(
			{
				graphId: "cli:developer",
				principalSlug: "node-ai",
				principalClass: "human",
				actingPrincipalId: "node-ai-uuid",
			},
			"initialize",
			{
				protocolVersion: "2025-06-18",
				capabilities: {},
				clientInfo: { name: "test", version: "0" },
			},
		);
		expect(devInit.result.instructions).not.toContain(
			"knowledge_contribution_merge",
		);
		expect(devInit.result.instructions).not.toContain(
			"knowledge_contribution_close",
		);

		mockBoundWallets.mockResolvedValue([]);
		mockAdminCheck.mockResolvedValue("deny");
		mockPrincipalKind.mockResolvedValue("agent");
		mockPrincipalName.mockResolvedValue("node-ai");
		mockListOwnAccess.mockResolvedValue([
			{
				scope: "work_item:transition",
				state: "granted",
				at: "2026-12-30T00:00:00Z",
				accountId: null,
			},
			{
				scope: "knowledge:contribute",
				state: "granted",
				at: "2026-12-30T00:00:00Z",
				accountId: null,
			},
			{
				scope: "work_item:transition",
				state: "granted",
				at: "2026-12-30T00:00:00Z",
				accountId: "acct-1",
			},
		]);
		try {
			const devWho = await callSandboxRpc(
				{
					graphId: "cli:developer",
					principalSlug: "node-ai",
					principalClass: "human",
					actingPrincipalId: "node-ai-uuid",
				},
				"tools/call",
				{ name: "node_whoami", arguments: {} },
			);
			expect(devWho.result.isError).not.toBe(true);
			expect(devWho.result.structuredContent).toMatchObject({
				userId: "node-ai-uuid",
				actingPrincipalId: "node-ai-uuid",
				principalSlug: "node-ai",
				kind: "agent",
				isAdmin: false,
				graphId: "cli:developer",
				requestedBy: "caller-human",
				allowedMcpWriteTools: [
					"work_item_create",
					"work_item_update",
					"work_item_artifact_record",
					"knowledge_contribution_create",
					"knowledge_contribution_commit",
				],
			});
			expect(devWho.result.structuredContent.grants).toEqual([
				{
					scope: "work_item:transition",
					accountId: null,
					since: "2026-12-30T00:00:00Z",
				},
				{
					scope: "knowledge:contribute",
					accountId: null,
					since: "2026-12-30T00:00:00Z",
				},
			]);

			const revWho = await callSandboxRpc(
				{
					graphId: "cli:knowledge-reviewer",
					principalSlug: "node-ai",
					principalClass: "human",
					actingPrincipalId: "node-ai-uuid",
				},
				"tools/call",
				{ name: "node_whoami", arguments: {} },
			);
			expect(revWho.result.structuredContent.grants).toEqual([
				{
					scope: "work_item:transition",
					accountId: null,
					since: "2026-12-30T00:00:00Z",
				},
			]);

			const extWho = await callSandboxRpc(
				{
					graphId: "cli:developer",
					principalSlug: "node-ai",
					principalClass: "external",
					actingPrincipalId: null,
				},
				"tools/call",
				{ name: "node_whoami", arguments: {} },
			);
			expect(extWho.result.structuredContent).toMatchObject({
				userId: "caller-human",
				actingPrincipalId: "caller-human",
				principalSlug: null,
				requestedBy: "caller-human",
			});

			const unregWho = await callSandboxRpc(
				{
					graphId: "cli:unknown",
					principalSlug: "node-ai",
					principalClass: "human",
					actingPrincipalId: "node-ai-uuid",
				},
				"tools/call",
				{ name: "node_whoami", arguments: {} },
			);
			expect(unregWho.result.structuredContent).toMatchObject({
				grants: [],
				allowedMcpWriteTools: [],
			});

			const unavailWho = await callSandboxRpc(
				{
					graphId: "cli:developer",
					principalClass: "unavailable",
					actingPrincipalId: null,
				},
				"tools/call",
				{ name: "node_whoami", arguments: {} },
			);
			expect(unavailWho.result.isError).toBe(true);
			expect(unavailWho.result.structuredContent).toMatchObject({
				status: 503,
				code: "authz_unavailable",
			});

			const noPrincipalWho = await callSandboxRpc(
				{
					graphId: "cli:developer",
					principalClass: "human",
					actingPrincipalId: null,
				},
				"tools/call",
				{ name: "node_whoami", arguments: {} },
			);
			expect(noPrincipalWho.result.isError).toBe(true);
			expect(noPrincipalWho.result.structuredContent).toMatchObject({
				status: 403,
				code: "policy_denied",
				reason: "no_principal",
			});

			const sysWho = await callSandboxRpc(
				{
					graphId: "cli:developer",
					principalClass: "system",
					actingPrincipalId: null,
				},
				"tools/call",
				{ name: "node_whoami", arguments: {} },
			);
			expect(sysWho.result.isError).toBe(true);
			expect(sysWho.result.structuredContent).toMatchObject({
				status: 403,
				code: "policy_denied",
				reason: "unsupported_principal_class",
			});

			mockAdminCheck.mockResolvedValueOnce("unavailable");
			const storeDownWho = await callSandboxRpc(
				{
					graphId: "cli:developer",
					principalSlug: "node-ai",
					principalClass: "human",
					actingPrincipalId: "node-ai-uuid",
				},
				"tools/call",
				{ name: "node_whoami", arguments: {} },
			);
			expect(storeDownWho.result.isError).toBe(true);
			expect(storeDownWho.result.structuredContent).toMatchObject({
				status: 503,
				code: "authz_unavailable",
			});
		} finally {
			mockListOwnAccess.mockResolvedValue([]);
		}
	});
});

describe("sandbox-schedule and core__schedule_manage parity", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("rejects non-cohort actors (403), invalid graph/ref/connectionId (400), and disconnected users (400) without creating billing accounts", async () => {
		const userId = randomUUID();
		const getBillingAccountId = vi.fn(async () => "ba-1");

		expect(
			isAntigravityModelRef({ providerKey: "antigravity", modelId: "default" }),
		).toBe(true);
		expect(
			isAntigravityModelRef({ providerKey: "platform", modelId: "free" }),
		).toBe(false);
		expect(
			sandboxProviderForModelRef({ providerKey: "codex", modelId: "gpt-5.4" }),
		).toBe("codex");
		expect(sandboxProviderForModelRef(null)).toBeNull();
		expect(isCliGraphId("cli:developer")).toBe(true);
		expect(isCliGraphId("cli:knowledge-reviewer")).toBe(true);
		expect(isCliGraphId("langgraph:cogni")).toBe(false);
		expect(resolveCliAgentEntry("cli:developer")?.principal).toBe(
			"cli-developer",
		);
		expect(resolveCliAgentEntry("cli:developer")?.toolIds).toContain(
			"knowledge.contribute",
		);
		expect(resolveCliAgentEntry("cli:developer")?.allowPushToken).toBe(true);
		expect(resolveCliAgentEntry("cli:knowledge-reviewer")).toMatchObject({
			principal: "cli-knowledge-reviewer",
			allowPushToken: false,
			allowedMcpWriteTools: ["work_item_artifact_record"],
		});
		expect(resolveCliAgentEntry("langgraph:cogni")).toBeUndefined();
		expect(resolveCliAgentEntry("langgraph:work-prioritizer")).toBeUndefined();
		expect(resolveCliAgentEntry("langgraph:work-closeout")).toBeUndefined();

		await expect(
			validateAndResolveSandboxScheduleModelRef(
				{
					userId,
					getBillingAccountId,
					providerKey: "antigravity",
					allowAutoResolve: true,
				},
				{
					sandboxConfigured: false,
					authorizer: { authorize: async () => ({ ok: true }) },
					db: {},
				},
			),
		).rejects.toMatchObject({ status: 503 });

		await expect(
			validateAndResolveSandboxScheduleModelRef(
				{
					userId,
					getBillingAccountId,
					providerKey: "antigravity",
					allowAutoResolve: true,
				},
				{
					sandboxConfigured: true,
					authorizer: {
						authorize: async () => ({ ok: false, reason: "not_in_cohort" }),
					},
					db: {},
				},
			),
		).rejects.toMatchObject({ status: 403 });

		await expect(
			validateAndResolveSandboxScheduleModelRef(
				{
					userId,
					getBillingAccountId,
					providerKey: "antigravity",
					requestedModelRef: null,
					allowAutoResolve: true,
				},
				{
					sandboxConfigured: true,
					authorizer: { authorize: async () => ({ ok: true }) },
					db: {},
				},
			),
		).rejects.toMatchObject({ status: 400 });

		await expect(
			validateAndResolveSandboxScheduleModelRef(
				{
					userId,
					getBillingAccountId,
					providerKey: "antigravity",
					requestedModelRef: {
						providerKey: "antigravity",
						connectionId: "not-a-uuid",
					},
					allowAutoResolve: true,
				},
				{
					sandboxConfigured: true,
					authorizer: { authorize: async () => ({ ok: true }) },
					db: {},
				},
			),
		).rejects.toMatchObject({ status: 400 });

		expect(getBillingAccountId).not.toHaveBeenCalled();

		mockWithTenantRows.mockResolvedValue([]);
		await expect(
			validateAndResolveSandboxScheduleModelRef(
				{
					userId,
					getBillingAccountId,
					providerKey: "antigravity",
					allowAutoResolve: true,
				},
				{
					sandboxConfigured: true,
					authorizer: { authorize: async () => ({ ok: true }) },
					db: {},
				},
			),
		).rejects.toBeInstanceOf(SandboxScheduleError);
		expect(getBillingAccountId).toHaveBeenCalledTimes(1);
	});

	it("auto-resolves active connection for core__schedule_manage without falling back to platform modelRef", async () => {
		const userId = randomUUID();
		const connId = randomUUID();
		mockWithTenantRows.mockResolvedValue([{ id: connId }]);
		const createSchedule = vi.fn(async (_u, _ba, spec) => ({
			id: "sched-1",
			...spec,
			enabled: true,
			nextRunAt: null,
			lastRunAt: null,
			createdAt: new Date("2026-12-27T00:00:00Z"),
			updatedAt: new Date("2026-12-27T00:00:00Z"),
		}));
		const cap = createScheduleCapability({
			scheduleManager: {
				listSchedules: async () => [],
				createSchedule,
				updateSchedule: vi.fn(),
				deleteSchedule: vi.fn(),
			} as never,
			getOrCreateBillingAccountId: async () => "ba-1",
			getSandboxDeps: () => ({
				sandboxConfigured: true,
				authorizer: { authorize: async () => ({ ok: true }) },
				db: {},
			}),
		});

		const created = await runInScope(
			{
				billing: { billingAccountId: "ba-1", virtualKeyId: "vk-1" },
				modelRef: { providerKey: "platform", modelId: "gpt-oss-120b" },
				llmService: {} as never,
				usageSource: "litellm",
				runId: randomUUID(),
				subjectUserId: userId,
			},
			() =>
				cap.create({
					graphId: "cli:developer",
					cron: "0 9 * * *",
					timezone: "UTC",
					input: {
						messages: [{ role: "user", content: "Daily check" }],
						modelRef: { providerKey: "antigravity", modelId: "default" },
						_meta: { purpose: "daily-agy-check" },
					},
				}),
		);

		expect(created.input.modelRef).toEqual({
			providerKey: "antigravity",
			modelId: "default",
			connectionId: connId,
		});
		expect(createSchedule).toHaveBeenCalledTimes(1);

		await expect(
			runInScope(
				{
					billing: { billingAccountId: "ba-1", virtualKeyId: "vk-1" },
					modelRef: { providerKey: "platform", modelId: "gpt-oss-120b" },
					llmService: {} as never,
					usageSource: "litellm",
					runId: randomUUID(),
					subjectUserId: userId,
				},
				() =>
					cap.create({
						graphId: "langgraph:work-prioritizer",
						cron: "0 9 * * *",
						timezone: "UTC",
						input: {
							messages: [{ role: "user", content: "Triage" }],
							modelRef: { providerKey: "antigravity", modelId: "default" },
							_meta: { purpose: "bad-triage" },
						},
					}),
			),
		).rejects.toBeInstanceOf(SandboxScheduleError);

		await expect(
			runInScope(
				{
					billing: { billingAccountId: "ba-1", virtualKeyId: "vk-1" },
					modelRef: { providerKey: "antigravity", modelId: "default" },
					llmService: {} as never,
					usageSource: "litellm",
					runId: randomUUID(),
					subjectUserId: userId,
				},
				() =>
					cap.create({
						graphId: "langgraph:work-prioritizer",
						cron: "0 9 * * *",
						timezone: "UTC",
						input: {
							messages: [{ role: "user", content: "Triage" }],
							modelRef: { providerKey: "platform", modelId: "gpt-oss-120b" },
							_meta: { purpose: "bad-agy-scope-override" },
						},
					}),
			),
		).rejects.toBeInstanceOf(SandboxScheduleError);

		await expect(
			runInScope(
				{
					billing: { billingAccountId: "ba-1", virtualKeyId: "vk-1" },
					modelRef: { providerKey: "platform", modelId: "gpt-oss-120b" },
					llmService: {} as never,
					usageSource: "litellm",
					runId: randomUUID(),
					subjectUserId: userId,
				},
				() =>
					cap.create({
						graphId: "cli:developer",
						cron: "0 9 * * *",
						timezone: "UTC",
						input: {
							messages: [{ role: "user", content: "Codex check" }],
							modelRef: { providerKey: "codex", modelId: "gpt-5.4" },
							_meta: { purpose: "daily-codex-check" },
						},
					}),
			),
		).resolves.toMatchObject({
			graphId: "cli:developer",
			input: {
				modelRef: {
					providerKey: "codex",
					modelId: "gpt-5.4",
					connectionId: connId,
				},
			},
		});
		expect(createSchedule).toHaveBeenCalledTimes(2);
	});

	it("attributes contribution writes in _ports.ts to actingPrincipalId for human sandbox sessions and keeps sessionUser for external callers", async () => {
		mockCreateContribution.mockClear();
		mockAppendContributionCommit.mockClear();
		const humanSessionUser = {
			id: "human-1",
			walletAddress: null,
			displayName: "Human",
			avatarColor: null,
			via: "session" as const,
		};
		const externalSessionUser = {
			id: "ext-1",
			walletAddress: null,
			displayName: "ExternalBot",
			avatarColor: null,
			via: "bearer" as const,
		};
		const req = new Request(
			"https://node-template-test.cognidao.org/api/v1/mcp",
			{
				method: "POST",
				headers: {
					authorization: "Bearer cogni_sb_mcp_v1_test",
					"content-type": "application/json",
				},
			},
		);
		const ctx = {
			reqId: "req-ports",
			routeId: "mcp.call",
			log: noopLog,
		} as never;

		const humanCreate = await sandboxMcpSessionStore.run(
			{
				user: humanSessionUser,
				graphId: "cli:developer",
				principalSlug: "cli-developer",
				runId: randomUUID(),
				principalClass: "human",
				actingPrincipalId: "cli-dev-uuid",
			},
			() =>
				nodeMcpPorts(
					humanSessionUser,
					ctx,
				).writes.knowledge_contribution_create(
					{ message: "m", edits: [] },
					{
						caller: { userId: "human-1", via: "bearer" },
						request: req,
						attribution: {} as never,
					},
				),
		);
		expect(humanCreate.status).toBe(201);
		expect(mockCreateContribution).toHaveBeenCalledWith(
			expect.any(Request),
			expect.objectContaining({
				id: "cli-dev-uuid",
				displayName: "cli-developer",
				via: "bearer",
			}),
		);

		const missingPrincipal = await sandboxMcpSessionStore.run(
			{
				user: humanSessionUser,
				graphId: "cli:developer",
				principalSlug: "cli-developer",
				runId: randomUUID(),
				principalClass: "human",
				actingPrincipalId: null,
			},
			() =>
				nodeMcpPorts(
					humanSessionUser,
					ctx,
				).writes.knowledge_contribution_commit(
					{ id: "contrib-1", message: "m", edits: [] },
					{
						caller: { userId: "human-1", via: "bearer" },
						request: req,
						attribution: {} as never,
					},
				),
		);
		expect(missingPrincipal).toMatchObject({
			status: 403,
			body: { code: "policy_denied", reason: "no_principal" },
		});
		expect(mockAppendContributionCommit).not.toHaveBeenCalled();

		const extCommit = await sandboxMcpSessionStore.run(
			{
				user: externalSessionUser,
				graphId: "cli:developer",
				principalSlug: "cli-developer",
				runId: randomUUID(),
				principalClass: "external",
				actingPrincipalId: null,
			},
			() =>
				nodeMcpPorts(
					externalSessionUser,
					ctx,
				).writes.knowledge_contribution_commit(
					{ id: "contrib-1", message: "m", edits: [] },
					{
						caller: { userId: "ext-1", via: "bearer" },
						request: req,
						attribution: {} as never,
					},
				),
		);
		expect(extCommit.status).toBe(201);
		expect(mockAppendContributionCommit).toHaveBeenCalledWith(
			expect.any(Request),
			"contrib-1",
			externalSessionUser,
		);
	});
});
