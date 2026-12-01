// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Actual pinned Beacon contract, adapter and account-target wrapper through the packed runner. */
import assert from "node:assert/strict";
import Ajv from "ajv";
import metaSchema from "ajv/dist/refs/json-schema-draft-07.json" with {
  type: "json",
};

const validateSchema = new Ajv({
  strict: false,
  meta: false,
  validateSchema: false,
  validateFormats: false,
}).compile<Parameters<typeof z.fromJSONSchema>[0]>(metaSchema);

import type { GuardDeps } from "@cogni/agent-grants";
import {
  createLangGraphInProcProvider,
  type InProcProviderDeps,
} from "@cogni/langgraph-graphs/inproc";
import { getCogniExecContext } from "@cogni/langgraph-graphs/runtime";
import { AIMessage } from "@langchain/core/messages";
import { z } from "zod";
import { bindAccount } from "./beacon-owner";
import { CORE_TOOL_BUNDLE } from "./beacon-tools/catalog";
import { toBoundToolRuntime } from "./beacon-tools/runtime-adapter";
import { deniedStore } from "./grants";

const found = CORE_TOOL_BUNDLE.find(
  (t) => t.contract.name === "core__broadcast_post",
);
if (!found) throw new Error("actual Beacon broadcast tool absent");
const id = found.contract.name;
const args = {
  accountId: "owned",
  campaignId: "campaign",
  ideaKey: "idea",
  variants: [
    {
      channel: "x",
      text: "post",
      funnelLayer: "tofu",
      topic: null,
      kind: "text",
    },
  ],
};
for (const mode of [
  "allow",
  "mismatch",
  "owner-revoked",
  "store-down",
] as const) {
  let effects = 0;
  let current = "allow";
  const guardDeps: GuardDeps = {
    withStore: async (fn) =>
      fn({
        ...deniedStore,
        hasLiveRole: async () => true,
        liveScopes: async (_p, ids) => [...ids],
        listLiveRoles: async () => [],
        findInternalPrincipal: async () => null,
        insertRole: async () => true,
        revokeRole: async () => true,
        hasLiveAccountGrant: async () => true,
        liveAccountScopes: async (_p, ids) => [...ids],
        ownsAccount: async () => {
          if (current === "store-down") throw new Error("owner store down");
          return current !== "owner-revoked";
        },
        accountOf: async () => "owned",
      }),
    adminCheck: async () => "allow",
  };
  const bound = {
    contract: found.contract,
    implementation: {
      execute: async () => {
        effects += 1;
        return { ideaKey: "idea", results: [] };
      },
    },
  };
  const runtime = toBoundToolRuntime(bound);
  const inputSchema: unknown = runtime.spec.inputSchema;
  if (!validateSchema(inputSchema))
    throw new Error("actual Beacon input schema invalid");
  const scope = {
    principalId: "agent",
    subjectUserId: "owner",
    accountId: "owned",
    payer: "payer",
  };
  const requires = found.contract.requires;
  if (!requires) throw new Error("actual account requirement absent");
  const wrapped = bindAccount(
    { [id]: runtime },
    { [id]: requires },
    "owned",
    scope,
    guardDeps,
    scope,
    "beacon-run",
  );
  const deps: InProcProviderDeps = {
    catalog: {
      probe: {
        displayName: "Beacon account",
        description: "actual product account boundary",
        toolIds: [id],
        principal: "beacon-ai",
        graphFactory: (o) => ({
          invoke: async () => {
            if (typeof o.llm === "string")
              throw new Error("supplied model missing");
            await o.llm.invoke("paid before product check");
            current = mode;
            await getCogniExecContext().toolExecFn(id, {
              ...args,
              ...(mode === "mismatch" ? { accountId: "other" } : {}),
            });
            return { messages: [new AIMessage("completed")] };
          },
        }),
      },
    },
    toolBundle: [
      {
        contract: {
          ...bound.contract,
          inputSchema: z
            .fromJSONSchema(inputSchema)
            .transform((value) => bound.contract.inputSchema.parse(value)),
          outputSchema: z
            .unknown()
            .transform((value) => bound.contract.outputSchema.parse(value)),
        },
        implementation: bound.implementation,
      },
    ],
    tools: {
      getBoundTool: (name) => wrapped[name],
      hasToolId: (name) => !!wrapped[name],
      listToolSpecs: () => [runtime.spec],
    },
    authority: { resolvePrincipal: async () => "agent", guardDeps },
    scope: { current: () => ({ ...scope, runAs: (_identity, fn) => fn() }) },
    completion: {
      executeCompletionUnit: () => ({
        stream: (async function* () {
          yield {
            type: "usage_report" as const,
            fact: {
              runId: "beacon-run",
              attempt: 0,
              graphId: "langgraph:probe" as const,
              source: "litellm" as const,
              executorType: "inproc" as const,
              usageUnitId: "paid",
              inputTokens: 5,
              outputTokens: 3,
            },
          };
        })(),
        final: Promise.resolve({ ok: true, content: "paid" }),
      }),
    },
    log: { debug() {}, info() {}, warn() {}, error() {} },
  };
  const r = createLangGraphInProcProvider(deps).runGraph({
    runId: "beacon-run",
    graphId: "langgraph:probe",
    messages: [{ role: "user", content: "post" }],
    modelRef: { providerKey: "platform", modelId: "model" },
  });
  const events = [];
  for await (const e of r.stream) events.push(e);
  const final = await r.final;
  assert.equal(final.ok, true, mode);
  assert.deepEqual(final.usage, { promptTokens: 5, completionTokens: 3 }, mode);
  assert.equal(effects, mode === "allow" ? 1 : 0, mode);
  if (mode !== "allow") {
    const content: unknown = JSON.parse(final.content ?? "");
    assert.deepEqual(content, final.structuredOutput);
    assert.deepEqual(final.structuredOutput?.receipt, {
      code: mode === "store-down" ? "authz_unavailable" : "policy_denied",
      retryable: false,
      lookup: { tool: id, scope: "beacon.broadcast:write" },
    });
  }
  assert.equal(events.filter((e) => e.type === "assistant_final").length, 1);
  assert.equal(events.filter((e) => e.type === "done").length, 1);
}
console.log(
  "actual Beacon account ownership/target/outage receipts and paid usage qualified",
);
