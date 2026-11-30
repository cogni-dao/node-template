// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Runs only in check-packed-hosts' isolated snapshots and installed tarballs. */
import assert from "node:assert/strict";
import {
  CORE_TOOL_BUNDLE,
  type CatalogBoundTool as SharedBoundTool,
} from "@cogni/ai-tools";
import type { CatalogEntry, LangGraphCatalog } from "@cogni/langgraph-graphs";
import {
  type CreateGraphFn,
  type CreateGraphOptions,
  createLangGraphInProcProvider,
  type HostCompletionPort,
  type InProcProviderDeps,
  type RemoteSourceDeps,
  type SourceContext,
} from "@cogni/langgraph-graphs/inproc";
import { getCogniExecContext } from "@cogni/langgraph-graphs/runtime";
import { AIMessage } from "@langchain/core/messages";
import type {
  AiEvent,
  ToolAuthzDecisionRecord,
  ToolInvocationContext,
} from "@operator/ai-core";
import {
  type CatalogBoundTool,
  CORE_TOOL_BUNDLE as hostBundle,
  toBoundToolRuntime,
} from "@operator/ai-tools";
import {
  type AuthzCheckParams,
  FakeAuthorizationAdapter,
} from "@operator/authorization-core";
import type { GraphExecutorPort } from "@operator/graph-execution-core";
import { deniedStore } from "./grants";
import {
  type ExecutionScope,
  getExecutionScope,
  runInScope,
} from "./operator/nodes/operator/app/src/adapters/server/ai/execution-scope";
import {
  type CompletionStreamParams,
  InProcCompletionUnitAdapter,
  type InProcCompletionUnitDeps,
} from "./operator/nodes/operator/app/src/adapters/server/ai/inproc-completion-unit.adapter";
import { assembleAssistantMessage } from "./operator/nodes/operator/app/src/features/ai/services/assemble-assistant-message";
import type {
  CompletionFinalResult,
  LlmToolDefinition,
} from "./operator/nodes/operator/app/src/ports/llm.port";
import { LANGGRAPH_CATALOG as owned } from "./operator/nodes/operator/graphs/src/index";
import { BillingEnrichmentGraphExecutorDecorator } from "./operator/packages/graph-execution-host/src/decorators/billing-enrichment.decorator";
import { InternalGraphRunOutputSchema } from "./operator/packages/node-contracts/src/graphs.run.internal.v1.contract";
import { hostPolicy } from "./policy";
import { boundStructuredOutput } from "./route";
import { replay } from "./replay-branches";
import { persist, facadeEvents, transportedEvents } from "./lifecycle";

export const source: SourceContext = {
  nodeId: "reviewed",
  origin: "https://reviewed.example",
  mission: {
    content: "Mission from immutable base",
    sourceRef: "repo@base/.cogni/repo-spec.yaml",
    buildSha: "operator-serving-sha",
  },
  governingIndex: [
    {
      id: "reviewed-architect",
      domain: "build-core",
      entryType: "skill",
      useWhen: "designing",
    },
  ],
  architect: {
    id: "reviewed-architect",
    content: "Exact selected architect body",
    sourceRef: "hub@reviewed-head",
  },
};
type Entry = (typeof owned)[string];
type Options = Parameters<Entry["graphFactory"]>[0];
type Binding = Omit<Entry, "graphFactory"> & CatalogEntry;
function project(o: CreateGraphOptions, id: string): Options {
  const program = o.program;
  if (program !== undefined && program !== "cogni" && program !== "work-review")
    throw new Error("operator_program_invalid");
  const s = o.sourceContext;
  let projected: Options["sourceContext"];
  if (s) {
    const origin = s.origin;
    if (
      !s.nodeId ||
      s.nodeId !== source.nodeId ||
      !origin ||
      origin !== source.origin
    )
      throw new Error("operator_source_invalid");
    const u = new URL(origin);
    if (u.origin !== origin || u.username || u.password || u.search || u.hash)
      throw new Error("operator_origin_invalid");
    if (
      s.architect &&
      (s.architect.id !== source.governingIndex?.[0]?.id ||
        !s.architect.content.trim() ||
        !s.architect.sourceRef)
    )
      throw new Error("operator_architect_invalid");
    projected = {
      nodeId: s.nodeId,
      origin,
      ...(s.mission
        ? {
            mission: {
              content: s.mission.content,
              sourceRef: s.mission.sourceRef,
              buildSha: s.mission.buildSha,
            },
          }
        : {}),
      ...(s.governingIndex
        ? {
            governingIndex: s.governingIndex.map((r) => ({
              id: r.id,
              domain: r.domain,
              entryType: r.entryType,
              useWhen: r.useWhen,
            })),
          }
        : {}),
      ...(s.architect
        ? {
            architect: {
              id: s.architect.id,
              content: s.architect.content,
              sourceRef: s.architect.sourceRef,
            },
          }
        : {}),
    };
  }
  if (
    (id === "cogni" || id === "work-prioritizer" || id === "pr-review") &&
    !projected?.mission?.content.trim()
  )
    throw new Error("operator_mission_unavailable");
  if (id === "pr-review" && !projected?.governingIndex?.length)
    throw new Error("operator_index_unavailable");
  return {
    llm: o.llm,
    tools: o.tools,
    ...(program !== undefined ? { program } : {}),
    ...(projected ? { sourceContext: projected } : {}),
    ...(o.systemPrompt !== undefined ? { systemPrompt: o.systemPrompt } : {}),
    ...(o.responseFormat !== undefined
      ? { responseFormat: o.responseFormat }
      : {}),
  };
}
const bindings: Record<string, Binding> = {};
for (const [id, entry] of Object.entries(owned)) {
  const factory: CreateGraphFn = (o) => entry.graphFactory(project(o, id));
  bindings[id] = {
    ...entry,
    graphFactory: factory,
    ...(id === "cogni" || id === "work-prioritizer"
      ? { requiredToolIds: ["core__edo_decide"] }
      : {}),
    ...(id === "pr-review" ? { sourceContextRequired: true } : {}),
    toolIds: entry.toolIds.filter((tool) => tool !== "core__work_item_read"),
  };
}
const catalog: LangGraphCatalog = bindings;
for (const id of Object.keys(owned)) {
  assert.equal(bindings[id]?.program, owned[id]?.program);
  assert.equal(bindings[id]?.principal, owned[id]?.principal);
  assert.deepEqual(
    bindings[id]?.workItemUpdateFields,
    owned[id]?.workItemUpdateFields,
  );
  assert.equal(bindings[id]?.systemPrompt, owned[id]?.systemPrompt);
}
assert.equal(bindings["pr-review"]?.hostArchitect, true);
assert.equal(bindings["pr-review"]?.codeSubject, true);
assert.equal(bindings.cogni?.program, "cogni");
assert.equal(bindings["work-prioritizer"]?.program, "work-review");

const unavailable = async (): Promise<never> => {
  throw new Error("unexpected infrastructure IO in package qualification");
};
const llmService: ExecutionScope["llmService"] = {
  completionStream: unavailable,
};
const deps: InProcCompletionUnitDeps = {
  llmService,
  accountService: {
    getBillingAccountById: unavailable,
    getOrCreateBillingAccountForUser: unavailable,
    getBalance: unavailable,
    debitForUsage: unavailable,
    creditAccount: unavailable,
    listCreditLedgerEntries: unavailable,
    recordChargeReceipt: unavailable,
    findCreditLedgerEntryByReference: unavailable,
    listChargeReceipts: unavailable,
    listLlmChargeDetails: unavailable,
  },
  clock: { now: () => "2026-11-30T00:00:00Z" },
  aiTelemetry: { recordInvocation: unavailable },
  langfuse: undefined,
  nodeId: "operator-host",
};
export const scope: ExecutionScope = {
  nodeId: "operator-host",
  principalId: "initial",
  actorUserId: "requester",
  subjectUserId: "requester",
  billing: { billingAccountId: "payer", virtualKeyId: "fixture-key-id" },
  llmService,
  usageSource: "litellm",
  codeSubject: {
    nodeId: "reviewed",
    owner: "owner",
    repo: "repo",
    baseSha: "base",
    headSha: "head",
  },
  grantId: "grant",
};
const seen: CompletionStreamParams[] = [];
let replies: CompletionFinalResult[] = [];
export function scriptReplies(...values: CompletionFinalResult[]) {
  replies = values;
}
const billed = new InProcCompletionUnitAdapter(deps, async (p) => {
  seen.push(p);
  const final = replies.shift();
  if (!final) throw new Error("unscripted completion");
  return {
    stream: (async function* () {
      yield { type: "done" as const };
    })(),
    final: Promise.resolve(final),
  };
});
// This is the actual broader host adapter, directly assignable without an assertion.
const completion: HostCompletionPort<LlmToolDefinition> = billed;
const effects: string[] = [];
const invocations: ToolInvocationContext[] = [];
let roleLive = true;
const bundle: CatalogBoundTool[] = hostBundle.map((t) => ({
  contract: t.contract,
  implementation: {
    execute: async (_input: unknown, context?: ToolInvocationContext) => {
      if (context) invocations.push(context);
      effects.push(t.contract.name);
      if (t.contract.name === "core__goal_list")
        return {
          goals: [
            {
              id: "goal-one",
              title: "Goal",
              evaluateAt: null,
              content: "Outcome",
            },
          ],
        };
      if (t.contract.name === "core__edo_decide")
        return {
          entry: {
            id: "fixture-decision",
            domain: "strategy",
            title: "Decision",
            confidencePct: 75,
            sourceType: "agent",
            entityId: null,
            content: "Evidence-based decision",
            entryType: "decision",
            sourceRef: null,
            tags: [],
            evaluateAt: null,
            resolutionStrategy: null,
            createdAt: "2026-11-30T00:00:00Z",
          },
          derivesFromHypothesisId: "goal-one",
          committed: true,
          message: "filed",
        };
      if (t.contract.name === "core__node_code_read")
        return {
          nodeId: "reviewed",
          origin: "https://reviewed.example",
          repo: "owner/repo",
          commitSha: "a".repeat(40),
          path: "file.ts",
          citation: "repo:owner/repo@head:file.ts",
          complete: true,
          exists: true,
          content: "export const x = 1;",
          sha256: "b".repeat(64),
          lineStart: 1,
          lineEnd: 1,
          totalLines: 1,
          fileComplete: true,
        };
      throw new Error("unexpected product tool");
    },
  },
}));
const runtimes = new Map(
  bundle.map((t) => {
    const runtime = toBoundToolRuntime(t);
    return [
      t.contract.name,
      {
        ...runtime,
        exec(
          args: unknown,
          call: { runId: string; toolCallId: string },
          caps: Record<string, unknown>,
        ) {
          const now = getExecutionScope();
          if (!now.principalId) throw new Error("run_principal_required");
          return runtime.exec(
            args,
            {
              ...call,
              actorId: `agent:${now.principalId}`,
              tenantId: now.billing.billingAccountId,
              ...(now.subjectUserId
                ? { subjectId: `user:${now.subjectUserId}` }
                : {}),
              graphId: "langgraph:probe",
              nodeId: now.codeSubject?.nodeId ?? now.nodeId,
              ...(now.grantId ? { grantId: now.grantId } : {}),
            },
            caps,
          );
        },
      },
    ];
  }),
);
const sharedById = new Map(CORE_TOOL_BUNDLE.map((t) => [t.contract.name, t]));
const policyBundle: SharedBoundTool[] = bundle.map((t) => {
  const shared = sharedById.get(t.contract.name);
  if (shared) return shared;
  const { requires: _hostAction, ...contract } = t.contract;
  return { contract, implementation: t.implementation };
});
const policies = new Map(
  hostBundle.map((t) => [t.contract.name, t.contract.requires]),
);
const audit: ToolAuthzDecisionRecord[] = [];
const fgaCalls: AuthzCheckParams[] = [];
class RecordingAuthorization extends FakeAuthorizationAdapter {
  override async check(p: AuthzCheckParams) {
    fgaCalls.push(p);
    return super.check(p);
  }
}
const authorization = new RecordingAuthorization();
export const host: RemoteSourceDeps<LlmToolDefinition> = {
  catalog,
  completion,
  toolBundle: policyBundle,
  authorizeTool: hostPolicy(policies, authorization, (r) => audit.push(r)),
  tools: {
    getBoundTool: (id) =>
      id === "core__work_item_read" ? undefined : runtimes.get(id),
    hasToolId: (id) => id !== "core__work_item_read" && runtimes.has(id),
    listToolSpecs: () =>
      [...runtimes.values()]
        .filter((t) => t.id !== "core__work_item_read")
        .map((t) => t.spec),
  },
  scope: {
    current() {
      const now = getExecutionScope();
      return {
        accountId: now.billing.billingAccountId,
        subjectUserId: now.subjectUserId,
        runAs: (identity, fn) =>
          runInScope({ ...getExecutionScope(), ...identity }, fn),
      };
    },
  },
  authority: {
    resolvePrincipal: async (slug) => `principal-${slug}`,
    guardDeps: {
      withStore: async (fn) =>
        fn({
          ...deniedStore,
          hasLiveRole: async () => roleLive,
          liveScopes: async (_p, ids) => (roleLive ? [...ids] : []),
          listLiveRoles: async () => [],
          findInternalPrincipal: async () => null,
          insertRole: async () => true,
          revokeRole: async () => true,
        }),
      adminCheck: async () => "allow",
    },
  },
  sourceContext: async () => source,
  log: { debug() {}, info() {}, warn() {}, error() {} },
};
const provider = createLangGraphInProcProvider(host);
// Actual host decorator and GraphExecutorPort retain their existing, broader error schema.
const decorated: GraphExecutorPort =
  new BillingEnrichmentGraphExecutorDecorator(provider, scope.billing);
export const success = (
  content: string,
  toolCalls?: NonNullable<
    Extract<CompletionFinalResult, { ok: true }>["toolCalls"]
  >,
): CompletionFinalResult => ({
  ok: true,
  requestId: "run",
  content,
  finishReason: "stop",
  litellmCallId: `paid-${seen.length}`,
  model: "model",
  usage: { promptTokens: 11, completionTokens: 7 },
  ...(toolCalls ? { toolCalls } : {}),
});
async function run(
  graph = "pr-review",
  h = host,
  options: { toolIds?: readonly string[]; unattended?: boolean } = {},
) {
  const r = runInScope(scope, () =>
    new BillingEnrichmentGraphExecutorDecorator(
      createLangGraphInProcProvider(h),
      scope.billing,
    ).runGraph(
      {
        runId: `run-${seen.length}`,
        graphId: `langgraph:${graph}`,
        modelRef: { providerKey: "platform", modelId: "model" },
        messages: [{ role: "user", content: "Review the selected source" }],
        ...(options.toolIds ? { toolIds: options.toolIds } : {}),
        ...(graph === "pr-review"
          ? {
              responseFormat: {
                schema: {
                  type: "object",
                  properties: {
                    metrics: { type: "array" },
                    summary: { type: "string" },
                  },
                },
              },
            }
          : {}),
      },
      {
        requestId: "request",
        ...(options.unattended ? { unattended: true } : {}),
      },
    ),
  );
  const events: AiEvent[] = [];
  for await (const e of r.stream) events.push(e);
  return { final: await r.final, events };
}
for (const code of ["provider_unfunded", "rate_limit"] as const) {
  replies = [{ ok: false, requestId: "run", error: code }];
  const r = await run();
  assert.equal(r.final.error, code);
  assert.deepEqual(
    r.events.filter((e) => e.type === "error"),
    [{ type: "error", error: code }],
  );
  assert.equal(r.events.filter((e) => e.type === "done").length, 1);
  assert.equal(assembleAssistantMessage("run", r.events), null);
  const persisted = await persist(r.final, r.events);
  assert.ok(persisted.saved);
  assert.equal(persisted.thread.length, 0);
  assert.deepEqual(
    await facadeEvents(await transportedEvents(r.final, r.events)),
    { ok: false, requestId: "lifecycle", error: code },
  );
  for (const branch of ["idempotency", "claim-race"] as const) {
    const response = InternalGraphRunOutputSchema.parse(
      (await replay(branch, persisted.saved)).body,
    );
    assert.equal(response.ok, false, branch);
    assert.equal(response.ok ? undefined : response.error, code);
  }
}
const before = seen.length;
replies = [
  success("Gathered"),
  success(JSON.stringify({ metrics: [], summary: "Review complete" })),
];
const review = await run();
assert.equal(review.final.ok, true);
assert.deepEqual(
  seen.slice(before).map((p) => p.maxTokens),
  [16_384, 8_192],
);
assert.ok(seen[before]?.tools?.length);

assert.ok(
  JSON.stringify(seen[before]?.messages).includes(
    "Exact selected architect body",
  ),
);
assert.ok(
  JSON.stringify(seen[before]?.messages).includes(
    "repo@base/.cogni/repo-spec.yaml",
  ),
);
assert.ok(review.final.structuredOutput);
const reviewBinding = bindings["pr-review"];
const requiredAuthority = host.authority;
if (!reviewBinding || !requiredAuthority)
  throw new Error("fixture binding unavailable");
replies = [success("ordinary")];
await run("pr-review", {
  ...host,
  catalog: {
    ...catalog,
    "pr-review": {
      ...reviewBinding,
      graphFactory: (o) => ({
        invoke: async () => {
          if (typeof o.llm === "string") throw new Error("model missing");
          await o.llm.invoke("ordinary");
          return { messages: [] };
        },
      }),
    },
  },
});
assert.equal(seen.at(-1)?.maxTokens, 32_768);
for (const code of [
  "remote_access_requested",
  "remote_policy_denied",
  "remote_unavailable",
] as const) {
  const r = await run("pr-review", {
    ...host,
    sourceContext: async () => ({ kind: "source_context_failure", code }),
  });
  assert.equal(r.final.error, code);
  assert.equal(assembleAssistantMessage("run", r.events), null);
}
// Refuse required writer before the real mission constructor (which otherwise throws without it).
for (const graph of ["cogni", "work-prioritizer"]) {
  const r = await run(graph, {
    ...host,
    authority: { ...requiredAuthority, resolvePrincipal: async () => null },
  });
  assert.equal(r.final.ok, true);
  const output = boundStructuredOutput(r.final.structuredOutput);
  assert.ok(output);
  const msg = assembleAssistantMessage("run", r.events);
  const text = msg?.parts.find((p) => p.type === "text");
  assert.ok(text && "text" in text);
  assert.deepEqual(JSON.parse(text.text), output);
  const stored = await persist(r.final, r.events);
  assert.ok(stored.saved);
  for (const branch of ["idempotency", "claim-race"] as const)
    assert.deepEqual(
      InternalGraphRunOutputSchema.parse(
        (await replay(branch, stored.saved)).body,
      ).structuredOutput,
      output,
      branch,
    );
}
for (const graph of ["cogni", "work-prioritizer"]) {
  const entry = catalog[graph];
  if (!entry) throw new Error("actual required-writer factory absent");
  for (const mode of [
    "denied",
    "unavailable",
    "runtime",
    "omission",
  ] as const) {
    for (const unattended of [false, true]) {
      let constructors = 0;
      const beforeModels = seen.length,
        beforeEffects = effects.length;
      const h: RemoteSourceDeps<LlmToolDefinition> = {
        ...host,
        catalog: {
          [graph]: {
            ...entry,
            graphFactory: (o) => {
              constructors++;
              return entry.graphFactory(o);
            },
          },
        },
        tools:
          mode === "runtime"
            ? {
                ...host.tools,
                getBoundTool: (id) =>
                  id === "core__edo_decide"
                    ? undefined
                    : host.tools.getBoundTool(id),
              }
            : host.tools,
        authority: {
          ...requiredAuthority,
          guardDeps: {
            ...requiredAuthority.guardDeps,
            withStore:
              mode === "unavailable"
                ? async () => {
                    throw new Error("writer credential service unavailable");
                  }
                : requiredAuthority.guardDeps.withStore,
          },
        },
      };
      if (mode === "denied") roleLive = false;
      const r = await run(graph, h, {
        unattended,
        ...(mode === "omission" ? { toolIds: ["core__goal_list"] } : {}),
      });
      roleLive = true;
      assert.equal(constructors, 0);
      assert.equal(seen.length, beforeModels);
      assert.equal(effects.length, beforeEffects);
      assert.equal(
        r.events.filter((e) => e.type === "assistant_final").length,
        1,
      );
      assert.equal(r.events.filter((e) => e.type === "done").length, 1);
      assert.deepEqual(r.final.structuredOutput?.receipt, {
        code:
          mode === "unavailable" || mode === "runtime"
            ? "authz_unavailable"
            : "policy_denied",
        retryable: false,
        lookup: { tool: "core__edo_decide", scope: "edo:write" },
      });
    }
  }
}
// Real mission factories gather goals, enter their separate decision phase and file the actual writer.
const call = (id: string, name: string, args: object) => ({
  id,
  type: "function" as const,
  function: { name, arguments: JSON.stringify(args) },
});
for (const graph of ["cogni", "work-prioritizer"]) {
  replies = [
    success("", [call("goals", "core__goal_list", {})]),
    success("Gathered goals"),
    success("", [
      call("decision", "core__edo_decide", {
        id: "fixture-decision",
        domain: "strategy",
        title: "Decision",
        content: "Evidence-based decision",
        derivesFromHypothesisId: "goal-one",
        sourceType: "agent",
      }),
    ]),
  ];
  const mission = await run(graph);
  assert.equal(mission.final.ok, true);
  assert.equal(
    mission.final.structuredOutput?.telemetry &&
      typeof mission.final.structuredOutput.telemetry === "object" &&
      "decisionFiled" in mission.final.structuredOutput.telemetry
      ? mission.final.structuredOutput.telemetry.decisionFiled
      : undefined,
    true,
  );
}
assert.ok(effects.includes("core__edo_decide"));
assert.equal(
  audit
    .filter((r) => r.toolName === "core__edo_decide")
    .every((r) => r.policy === "v0_collaborate"),
  true,
);
assert.equal(fgaCalls.length, 0); // node.collaborate stays code-only

// Host FGA uses acting principal plus subject delegation, the reviewed node, and actual call IDs.
const codeId = "core__node_code_read";
const probeFactory: CreateGraphFn = (o) => ({
  invoke: async () => {
    const tool = o.tools.find((t) => t.name === codeId);
    if (!tool) throw new Error("actual supplied wrapper missing");
    await tool.invoke(
      {
        type: "tool_call",
        name: codeId,
        args: { path: "file.ts" },
        id: "flight-call",
      },
      { configurable: { toolIds: [codeId] } },
    );
    return { messages: [new AIMessage("read completed")] };
  },
});
const probeHost: RemoteSourceDeps<LlmToolDefinition> = {
  ...host,
  catalog: {
    probe: {
      displayName: "Flight probe",
      description: "actual host policy",
      toolIds: [codeId],
      principal: "node-ai",
      graphFactory: probeFactory,
    },
  },
};
const denied = await run("probe", probeHost);
assert.equal(
  denied.final.structuredOutput?.receipt &&
    typeof denied.final.structuredOutput.receipt === "object" &&
    "code" in denied.final.structuredOutput.receipt
    ? denied.final.structuredOutput.receipt.code
    : undefined,
  "policy_denied",
);
assert.equal(fgaCalls.at(-1)?.actorId, "user:principal-node-ai");
assert.equal(fgaCalls.at(-1)?.resource, "node:reviewed");
assert.equal(fgaCalls.at(-1)?.context.toolCallId, "flight-call");
assert.equal(audit.at(-1)?.toolCallId, "flight-call");
assert.equal(audit.at(-1)?.actorId, "agent:principal-node-ai");
assert.equal(audit.at(-1)?.nodeId, "reviewed");
assert.equal(effects.includes(codeId), false);

const context = {
  tenantId: "payer",
  nodeId: "reviewed",
  graphId: "langgraph:probe",
  runId: `run-${seen.length}`,
  toolCallId: "flight-call",
  grantId: "grant",
};
authorization.allow({
  actorId: "user:principal-node-ai",
  action: "node.flight",
  resource: "node:reviewed",
  context,
});
authorization.allow({
  actorId: "agent:principal-node-ai",
  subjectId: "user:requester",
  action: "node.flight",
  resource: "node:reviewed",
  context,
});
const checkCount = fgaCalls.length;
const allowed = await run("probe", probeHost);
assert.equal(allowed.final.ok, true);
assert.deepEqual(
  fgaCalls.slice(checkCount).map((c) => [c.actorId, c.subjectId]),
  [
    ["user:principal-node-ai", undefined],
    ["agent:principal-node-ai", "user:requester"],
  ],
);
assert.deepEqual(invocations.at(-1), {
  runId: `run-${seen.length}`,
  toolCallId: "flight-call",
  actorId: "agent:principal-node-ai",
  tenantId: "payer",
  subjectId: "user:requester",
  graphId: "langgraph:probe",
  nodeId: "reviewed",
  grantId: "grant",
});
const unavailableHost = {
  ...probeHost,
  authorizeTool: hostPolicy(policies, undefined, (r) => audit.push(r)),
};
const outage = await run("probe", unavailableHost);
assert.equal(
  outage.final.structuredOutput?.receipt &&
    typeof outage.final.structuredOutput.receipt === "object" &&
    "code" in outage.final.structuredOutput.receipt
    ? outage.final.structuredOutput.receipt.code
    : undefined,
  "authz_unavailable",
);
const beforeRevocation = effects.filter((t) => t === "core__edo_decide").length;
const revoked = await run("probe", {
  ...host,
  catalog: {
    probe: {
      displayName: "Revoke",
      description: "shared guard still live",
      principal: "node-ai",
      toolIds: ["core__edo_decide"],
      requiredToolIds: ["core__edo_decide"],
      graphFactory: () => ({
        invoke: async () => {
          roleLive = false;
          await getCogniExecContext().toolExecFn("core__edo_decide", {
            id: "after-revoke",
            domain: "strategy",
            title: "Decision",
            content: "must not write",
            derivesFromHypothesisId: "goal-one",
            sourceType: "agent",
          });
          return { messages: [new AIMessage("ignored")] };
        },
      }),
    },
  },
});
assert.equal(revoked.final.ok, true);
assert.equal(
  effects.filter((t) => t === "core__edo_decide").length,
  beforeRevocation,
);

// All original ports still select the baseline overload when no host option is present.
declare const ordinaryDeps: InProcProviderDeps;
function ordinaryTypecheck(d: typeof ordinaryDeps) {
  const p = createLangGraphInProcProvider(d);
  type ErrorCode = NonNullable<
    Awaited<ReturnType<typeof p.runGraph>["final"]>["error"]
  >;
  // @ts-expect-error the original overload must remain narrow
  const forbidden: ErrorCode = "provider_unfunded";
  return forbidden;
}
void ordinaryTypecheck;
void decorated;
roleLive = true;
console.log(
  "actual Operator catalog/factories/billed adapter/decorator/route persistence qualified",
);
