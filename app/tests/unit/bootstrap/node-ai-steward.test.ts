// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/node-ai-steward`
 * Purpose: The node AI's admin acts (task.0142). (1) The guard: with no subject, the steward tools pass only when the node AI holds the
 *   permission AND its own wallet passes the admin check. (2) The tools: NO_SELF_APPROVAL refusals, node-ai as the actor, the signer's
 *   address as the finalize signer. (3) The in-process bind: a real SIWE signature through the shared verify, and the bind results.
 * Scope: Real `authorize()`, real tool implementations over a fake host, real SIWE verify with a viem-signing fake signer. No database.
 * Side-effects: none
 */

import { authorize, type AgentGrantsStore } from "@cogni/agent-grants";
import { NODE_AI_PRINCIPAL_USER_ID } from "@cogni/agent-grants/internal-principals";
import type { ToolRequires } from "@cogni/ai-tools";
import { buildEIP712TypedData } from "@cogni/attribution-ledger";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";

const signData = vi.hoisted(() => ({ result: undefined as unknown }));
vi.mock("@/bootstrap/epoch-sign-data", () => ({
  buildEpochSignData: async () => signData.result,
}));

import {
  createStewardTools,
  EPOCH_SIGN_NAME,
  STEWARD_QUEUE_NAME,
  epochSignContract,
  KNOWLEDGE_MERGE_NAME,
  knowledgeMergeContract,
  type StewardHost,
} from "@/bootstrap/ai/node-ai-steward";
import { bindNodeAiWallet, type NodeAiWalletBindDeps } from "@/bootstrap/node-ai-wallet-bind";
import type { NodeAiSignerPort } from "@/ports/node-ai-signer.port";

const OTHER_USER = "00000000-0000-4000-a000-0000000000aa";

// ---------------------------------------------------------------------------
// 1. The guard
// ---------------------------------------------------------------------------

function store(roles: Array<[string, string]>): AgentGrantsStore {
  return {
    hasLiveRole: async (p, s) => roles.some(([rp, rs]) => rp === p && rs === s),
    liveScopes: async (p, scopes) => scopes.filter((s) => roles.some(([rp, rs]) => rp === p && rs === s)),
    listLiveRoles: async () => [],
    findInternalPrincipal: async () => null,
    insertRole: async () => true,
    revokeRole: async () => true,
  } as unknown as AgentGrantsStore;
}

describe("guard: a steward run with no human subject", () => {
  for (const contract of [knowledgeMergeContract, epochSignContract]) {
    const requires = contract.requires as ToolRequires;
    const roleOn = store([[NODE_AI_PRINCIPAL_USER_ID, requires.scope]]);

    it(`${contract.name}: denied while the node AI wallet is not listed, allowed once it is`, async () => {
      const asked: string[] = [];
      const listed = { value: false };
      const adminCheck = async (id: string) => {
        asked.push(id);
        return id === NODE_AI_PRINCIPAL_USER_ID && listed.value ? ("allow" as const) : ("denied" as const);
      };
      const input = { principalId: NODE_AI_PRINCIPAL_USER_ID, requires };
      expect(await authorize(roleOn, adminCheck, input)).toMatchObject({ decision: "deny", reason: "subject_not_admin" });
      listed.value = true;
      expect(await authorize(roleOn, adminCheck, input)).toMatchObject({ decision: "allow" });
      // The admin check is asked with the principal's own user id: the id its wallet binding is keyed by.
      expect(new Set(asked)).toEqual(new Set([NODE_AI_PRINCIPAL_USER_ID]));
    });

    it(`${contract.name}: a listed wallet without the permission row is still denied`, async () => {
      const decision = await authorize(store([]), async () => "allow", { principalId: NODE_AI_PRINCIPAL_USER_ID, requires });
      expect(decision).toMatchObject({ decision: "deny", reason: "no_role" });
    });
  }
});

// ---------------------------------------------------------------------------
// 2. The tools
// ---------------------------------------------------------------------------

const AI_ADDRESS = privateKeyToAccount(generatePrivateKey()).address;

function host(over: Partial<StewardHost> = {}) {
  const merge = vi.fn(async () => ({ commitHash: "c0ffee" }));
  const getById = vi.fn(async (id: string) => ({ contributionId: id, state: "open", principalId: OTHER_USER }));
  const finalize = vi.fn(async () => ({ statementId: "stmt-1", statementLineCount: 1 }));
  const signEpochStatement = vi.fn(async () => ({ address: AI_ADDRESS, signature: "0xsig" }));
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const h: StewardHost = {
    contributions: { merge, getById, list: vi.fn(async () => []) } as unknown as StewardHost["contributions"],
    attributionStore: { listEpochsPage: vi.fn(async () => ({ epochs: [], total: 0 })) } as unknown as StewardHost["attributionStore"],
    signer: { getAddress: async () => AI_ADDRESS, signLogin: vi.fn(), signEpochStatement } as unknown as NodeAiSignerPort,
    finalize,
    nodeId: "node",
    scopeId: "scope",
    chainId: 8453,
    deploymentEnvironment: "candidate-a",
    runId: () => "run-1",
    log,
    ...over,
  };
  return { h, merge, getById, finalize, signEpochStatement, log };
}

function tool(h: StewardHost, name: string) {
  const t = createStewardTools(() => h).find((x) => x.contract.name === name);
  if (!t) throw new Error(name);
  return t.implementation as { execute: (input: unknown) => Promise<Record<string, unknown>> };
}

function signable(claimantUserId: string) {
  return {
    ok: true,
    typedData: buildEIP712TypedData({
      nodeId: "node",
      scopeId: "scope",
      epochId: "7",
      deploymentEnvironment: "candidate-a",
      finalAllocationSetHash: "ab".repeat(32),
      poolTotalCredits: "1000",
      chainId: 8453,
    }),
    finalAllocationSetHash: "ab".repeat(32),
    claimantAllocations: [{ claimant: { kind: "user", userId: claimantUserId }, finalUnits: 1n }],
  };
}

describe("tools", () => {
  it("steward_queue drops the node AI's own inboxes before the limit, and reports each inbox's entry count", async () => {
    const mine = Array.from({ length: 10 }, (_, i) => ({ contributionId: `mine-${i}`, principalId: NODE_AI_PRINCIPAL_USER_ID, message: "m", commitCount: 1 }));
    const theirs = Array.from({ length: 25 }, (_, i) => ({ contributionId: `c-${i}`, principalId: OTHER_USER, message: `t${i}`, commitCount: 2 }));
    const list = vi.fn(async ({ query }: { query: { limit: number } }) => [...mine, ...theirs].slice(0, query.limit));
    const listCommits = vi.fn(async () => [{ editCount: 2 }, { editCount: 3 }]);
    const { h } = host({
      contributions: { list, listCommits } as unknown as StewardHost["contributions"],
    });
    const out = (await tool(h, STEWARD_QUEUE_NAME).execute({})) as { inboxes: Array<Record<string, unknown>> };
    // Ten own inboxes first must not starve the queue: 20 others remain.
    expect(out.inboxes).toHaveLength(20);
    expect(out.inboxes.every((i) => i.author === OTHER_USER)).toBe(true);
    expect(out.inboxes[0]).toEqual({ contributionId: "c-0", author: OTHER_USER, title: "t0", entryCount: 5 });
  });

  it("knowledge_merge merges another principal's inbox as node-ai", async () => {
    const { h, merge } = host();
    expect(await tool(h, KNOWLEDGE_MERGE_NAME).execute({ contributionId: "contrib-1" })).toEqual({
      merged: true,
      contributionId: "contrib-1",
      commitHash: "c0ffee",
    });
    expect(merge).toHaveBeenCalledWith({
      principal: expect.objectContaining({ id: NODE_AI_PRINCIPAL_USER_ID, kind: "agent" }),
      contributionId: "contrib-1",
      actor: { userId: NODE_AI_PRINCIPAL_USER_ID },
    });
  });

  it("knowledge_merge refuses an inbox the node AI opened (NO_SELF_APPROVAL)", async () => {
    const { h, merge, getById } = host();
    getById.mockResolvedValueOnce({ contributionId: "mine", state: "open", principalId: NODE_AI_PRINCIPAL_USER_ID });
    expect(await tool(h, KNOWLEDGE_MERGE_NAME).execute({ contributionId: "mine" })).toMatchObject({
      merged: false,
      reason: "self_authored",
    });
    expect(merge).not.toHaveBeenCalled();
  });

  it("epoch_sign signs with the node AI wallet and finalizes with that address as the signer", async () => {
    signData.result = signable(OTHER_USER);
    const { h, finalize, signEpochStatement } = host();
    expect(await tool(h, EPOCH_SIGN_NAME).execute({ epochId: "7" })).toEqual({
      signed: true,
      epochId: "7",
      statementId: "stmt-1",
      signerAddress: AI_ADDRESS,
    });
    expect(signEpochStatement).toHaveBeenCalledTimes(1);
    expect(finalize).toHaveBeenCalledWith({ epochId: "7", signature: "0xsig", signerAddress: AI_ADDRESS }, h.log);
  });

  it("epoch_sign refuses a statement with a line for the node AI (NO_SELF_APPROVAL), before signing", async () => {
    signData.result = signable(NODE_AI_PRINCIPAL_USER_ID);
    const { h, finalize, signEpochStatement } = host();
    expect(await tool(h, EPOCH_SIGN_NAME).execute({ epochId: "7" })).toMatchObject({ signed: false, reason: "self_claimant" });
    expect(signEpochStatement).not.toHaveBeenCalled();
    expect(finalize).not.toHaveBeenCalled();
  });

  it("epoch_sign refuses when no node AI wallet is configured", async () => {
    const { h } = host({ signer: undefined });
    expect(await tool(h, EPOCH_SIGN_NAME).execute({ epochId: "7" })).toMatchObject({ signed: false, reason: "no_wallet" });
  });
});

// ---------------------------------------------------------------------------
// 3. The in-process bind
// ---------------------------------------------------------------------------

function bindDeps(over: Partial<NodeAiWalletBindDeps> = {}) {
  const account = privateKeyToAccount(generatePrivateKey());
  const signer: NodeAiSignerPort = {
    getAddress: async () => account.address,
    signLogin: async (message) => ({ address: account.address, signature: await account.signMessage({ message }) }),
    signEpochStatement: async () => {
      throw new Error("unused");
    },
  };
  const bindWallet = vi.fn(async () => "created" as const);
  const deps: NodeAiWalletBindDeps = {
    signer,
    principalUserId: NODE_AI_PRINCIPAL_USER_ID,
    issued: { domain: "node.example.com", uri: "https://node.example.com", chainId: 8453 },
    createWalletNonce: async () => ({ nonce: "abcdefgh12345678", expiresAt: new Date(Date.now() + 600_000) }),
    bindWallet,
    walletOwner: async () => null,
    now: () => new Date(),
    ...over,
  };
  return { deps, account, bindWallet };
}

describe("node AI wallet bind", () => {
  it("binds the verified lowercase address to node-ai with the challenge nonce", async () => {
    const { deps, account, bindWallet } = bindDeps();
    expect(await bindNodeAiWallet(deps)).toBe("created");
    expect(bindWallet).toHaveBeenCalledWith({
      userId: NODE_AI_PRINCIPAL_USER_ID,
      address: account.address.toLowerCase(),
      nonce: "abcdefgh12345678",
      evidence: { domain: "node.example.com", via: "node_ai_self_bind" },
    });
  });

  it("already_linked to node-ai (another replica won the race) is done", async () => {
    const { deps } = bindDeps({
      bindWallet: async () => "already_linked",
      walletOwner: async () => NODE_AI_PRINCIPAL_USER_ID,
    });
    expect(await bindNodeAiWallet(deps)).toBe("already_bound");
  });

  it("already_linked to another principal is a conflict: never re-pointed (NO_AUTO_MERGE)", async () => {
    const { deps } = bindDeps({ bindWallet: async () => "already_linked", walletOwner: async () => OTHER_USER });
    expect(await bindNodeAiWallet(deps)).toBe("conflict");
  });

  it("a signature from another key never binds", async () => {
    const other = privateKeyToAccount(generatePrivateKey());
    const { deps, bindWallet } = bindDeps();
    const forged: NodeAiSignerPort = {
      ...deps.signer,
      signLogin: async (message) => ({ address: await deps.signer.getAddress(), signature: await other.signMessage({ message }) }),
    };
    expect(await bindNodeAiWallet({ ...deps, signer: forged })).toBe("invalid_signature");
    expect(bindWallet).not.toHaveBeenCalled();
  });
});
