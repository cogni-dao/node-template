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
  type AuthzCheckParams,
  FakeAuthorizationAdapter,
} from "@operator/authorization-core";
import type { GraphExecutorPort } from "@operator/graph-execution-core";
import { deniedStore } from "./grants";
import { OPERATOR_CORE_TOOL_BUNDLE } from "./operator/nodes/operator/app/src/bootstrap/ai/evaluation-baseline";
import {
  createToolBindings,
  type ToolBindingDeps,
} from "./operator/nodes/operator/app/src/bootstrap/ai/tool-bindings";
import { createBoundToolSource } from "./operator/nodes/operator/app/src/bootstrap/ai/tool-source.factory";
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
// The actual container composes these contracts and bindings. Only capability I/O is fake.
type DecisionParams = Parameters<ToolBindingDeps["edoCapability"]["decide"]>[0];
const decisions: Array<{ input: DecisionParams; scope: ExecutionScope }> = [];
let waitForConcurrentReads: (() => Promise<void>) | undefined;
const capabilityDeps: ToolBindingDeps = {
  nodePublicOrigin: "https://operator.example",
  knowledgeCapability: {
    search: unavailable,
    list: unavailable,
    get: unavailable,
    write: unavailable,
    listActiveGoals: async () => {
      effects.push("core__goal_list");
      return [
        { id: "goal-one", title: "Goal", evaluateAt: null, content: "Outcome" },
      ];
    },
  },
  edoCapability: {
    hypothesize: unavailable,
    recordOutcome: unavailable,
    getChain: unavailable,
    decide: async (input) => {
      effects.push("core__edo_decide");
      decisions.push({ input, scope: getExecutionScope() });
      return {
        id: input.id,
        domain: input.domain,
        title: input.title,
        content: input.content,
        confidencePct: input.confidencePct ?? null,
        sourceType: input.sourceType,
        entityId: null,
        entryType: "decision",
        sourceRef: input.sourceRef ?? null,
        tags: input.tags ?? null,
        evaluateAt: null,
        resolutionStrategy: null,
        createdAt: "2026-11-30T00:00:00Z",
      };
    },
  },
  nodeCodeCapability: {
    list: unavailable,
    read: async (input) => {
      effects.push("core__node_code_read");
      await waitForConcurrentReads?.();
      return {
        nodeId: "reviewed",
        origin: "https://reviewed.example",
        repo: "owner/repo",
        commitSha: "a".repeat(40),
        path: input.path,
        citation: `repo:owner/repo@head:${input.path}`,
        complete: true,
        exists: true,
        content: "export const x = 1;",
        sha256: "b".repeat(64),
        lineStart: 1,
        lineEnd: 1,
        totalLines: 1,
        fileComplete: true,
      };
    },
  },
  metricsCapability: { queryTemplate: unavailable },
  webSearchCapability: { search: unavailable },
  repoCapability: {
    search: unavailable,
    open: unavailable,
    list: unavailable,
    getSha: unavailable,
  },
  scheduleCapability: {
    list: unavailable,
    create: unavailable,
    update: unavailable,
    remove: unavailable,
    setEnabled: unavailable,
  },
  vcsCapability: {
    listPrs: unavailable,
    getCiStatus: unavailable,
    mergePr: unavailable,
    createBranch: unavailable,
    dispatchCandidateFlight: unavailable,
    approveWorkflowRuns: unavailable,
  },
  workItemCapability: { query: unavailable, patch: unavailable },
};
const operatorSource = createBoundToolSource(
  OPERATOR_CORE_TOOL_BUNDLE,
  createToolBindings(capabilityDeps),
);
function toolsForGraph(graphId: string): RemoteSourceDeps["tools"] {
  return {
    getBoundTool(id) {
      if (id === "core__work_item_read") return undefined;
      const runtime = operatorSource.getBoundTool(id);
      if (!runtime) return undefined;
      return {
        ...runtime,
        exec(args, call, caps) {
          const now = getExecutionScope();
          if (!now.principalId) throw new Error("run_principal_required");
          const context: ToolInvocationContext = {
            ...call,
            actorId: `agent:${now.principalId}`,
            tenantId: now.billing.billingAccountId,
            ...(now.subjectUserId
              ? { subjectId: `user:${now.subjectUserId}` }
              : {}),
            graphId,
            nodeId: now.codeSubject?.nodeId ?? now.nodeId,
            ...(now.grantId ? { grantId: now.grantId } : {}),
          };
          invocations.push(context);
          return runtime.exec(args, context, caps);
        },
      };
    },
    hasToolId: (id) =>
      id !== "core__work_item_read" && operatorSource.hasToolId(id),
    listToolSpecs: () =>
      operatorSource
        .listToolSpecs()
        .filter((t) => t.name !== "core__work_item_read"),
  };
}
const sharedById = new Map(CORE_TOOL_BUNDLE.map((t) => [t.contract.name, t]));
const policyBundle: SharedBoundTool[] = OPERATOR_CORE_TOOL_BUNDLE.map((t) => {
  const shared = sharedById.get(t.contract.name);
  if (shared) return shared;
  const { requires: _hostAction, ...contract } = t.contract;
  return { contract, implementation: t.implementation };
});
const policies = new Map(
  OPERATOR_CORE_TOOL_BUNDLE.map((t) => [t.contract.name, t.contract.requires]),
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
export function hostForGraph(
  graphId: string,
): RemoteSourceDeps<LlmToolDefinition> {
  return {
    catalog,
    completion,
    toolBundle: policyBundle,
    authorizeTool: hostPolicy(
      policies,
      authorization,
      (r) => audit.push(r),
      graphId,
    ),
    tools: toolsForGraph(graphId),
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
}
export const host = hostForGraph("langgraph:probe");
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
  h = hostForGraph(`langgraph:${graph}`),
  options: {
    toolIds?: readonly string[];
    unattended?: boolean;
    runId?: string;
    scope?: ExecutionScope;
  } = {},
) {
  const runId = options.runId ?? `run-${seen.length}`;
  const r = runInScope(
    {
      ...(options.scope ?? scope),
      runId,
      runKind: options.unattended ? "system_scheduled" : "user_immediate",
      workItemUpdateFields: bindings[graph]?.workItemUpdateFields ?? [],
    },
    () =>
      new BillingEnrichmentGraphExecutorDecorator(
        createLangGraphInProcProvider(h),
        scope.billing,
      ).runGraph(
        {
          runId,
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
  return { final: await r.final, events, runId };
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
  ...hostForGraph("langgraph:pr-review"),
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
    ...hostForGraph("langgraph:pr-review"),
    sourceContext: async () => ({ kind: "source_context_failure", code }),
  });
  assert.equal(r.final.error, code);
  assert.equal(assembleAssistantMessage("run", r.events), null);
}
// Refuse required writer before the real mission constructor (which otherwise throws without it).
for (const graph of ["cogni", "work-prioritizer"]) {
  const r = await run(graph, {
    ...hostForGraph(`langgraph:${graph}`),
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
      const requestHost = hostForGraph(`langgraph:${graph}`);
      const h: RemoteSourceDeps<LlmToolDefinition> = {
        ...requestHost,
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
                ...requestHost.tools,
                getBoundTool: (id) =>
                  id === "core__edo_decide"
                    ? undefined
                    : requestHost.tools.getBoundTool(id),
              }
            : requestHost.tools,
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
function decisionInput(graph: string): DecisionParams {
  return {
    id: `fixture-decision-${graph}`,
    domain: "strategy",
    title: `Decision for ${graph}`,
    content: `Evidence-based decision from ${graph}`,
    derivesFromHypothesisId: "goal-one",
    sourceType: "agent",
    confidencePct: graph === "cogni" ? 75 : 80,
    sourceRef: `run:${graph}`,
    sourceNode: "operator-host",
    tags: [graph],
  };
}
function missionReplies(graph: string) {
  return [
    success("", [call(`goals-${graph}`, "core__goal_list", {})]),
    success(`Gathered goals for ${graph}`),
    success("", [
      call(`decision-${graph}`, "core__edo_decide", decisionInput(graph)),
    ]),
  ];
}
function assertMission(
  graph: string,
  mission: Awaited<ReturnType<typeof run>>,
  modelCalls = 3,
) {
  const input = decisionInput(graph);
  assert.equal(mission.final.ok, true);
  const telemetry = mission.final.structuredOutput?.telemetry;
  assert.ok(telemetry && typeof telemetry === "object");
  assert.equal("decisionFiled" in telemetry && telemetry.decisionFiled, true);
  assert.equal(
    "edoDecisionId" in telemetry && telemetry.edoDecisionId,
    input.id,
  );
  assert.deepEqual("goalIds" in telemetry && telemetry.goalIds, [
    input.derivesFromHypothesisId,
  ]);
  assert.equal("toolErrorCount" in telemetry && telemetry.toolErrorCount, 0);
  assert.equal("deniedCount" in telemetry && telemetry.deniedCount, 0);
  const write = decisions.filter((d) => d.scope.runId === mission.runId);
  assert.equal(write.length, 1);
  assert.deepEqual(write[0]?.input, input);
  assert.equal(
    write[0]?.scope.principalId,
    `principal-${bindings[graph]?.principal}`,
  );
  assert.equal(write[0]?.scope.subjectUserId, "requester");
  assert.equal(write[0]?.scope.actorUserId, "requester");
  assert.equal(write[0]?.scope.runKind, "user_immediate");
  assert.equal(write[0]?.scope.nodeId, "operator-host");
  assert.deepEqual(
    write[0]?.scope.workItemUpdateFields,
    owned[graph]?.workItemUpdateFields,
  );
  const result = mission.events.find(
    (e) =>
      e.type === "tool_call_result" && e.toolCallId === `decision-${graph}`,
  );
  assert.ok(result && result.type === "tool_call_result");
  assert.deepEqual(result.result, {
    entry: {
      id: input.id,
      domain: input.domain,
      title: input.title,
      confidencePct: input.confidencePct,
      sourceType: input.sourceType,
    },
    derivesFromHypothesisId: input.derivesFromHypothesisId,
    committed: true,
    message: `Decision '${input.id}' filed; derives from '${input.derivesFromHypothesisId}'`,
  });
  assert.equal(
    mission.events.filter((e) => e.type === "assistant_final").length,
    1,
  );
  assert.equal(mission.events.filter((e) => e.type === "done").length, 1);
  assert.deepEqual(mission.final.usage, {
    promptTokens: 11 * modelCalls,
    completionTokens: 7 * modelCalls,
  });
  const decisionContext = invocations.find(
    (c) => c.runId === mission.runId && c.toolCallId === `decision-${graph}`,
  );
  assert.deepEqual(decisionContext, {
    runId: mission.runId,
    toolCallId: `decision-${graph}`,
    graphId: `langgraph:${graph}`,
    actorId: `agent:principal-${bindings[graph]?.principal}`,
    tenantId: "payer",
    subjectId: "user:requester",
    nodeId: "reviewed",
    grantId: "grant",
  });
  assert.equal(
    audit.find((r) => r.toolCallId === `decision-${graph}`)?.graphId,
    `langgraph:${graph}`,
  );
}
for (const graph of ["cogni", "work-prioritizer"]) {
  replies = missionReplies(graph);
  assertMission(graph, await run(graph));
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
// Interleave real factories with a probe; each host closes over the request's graph ID.
// Each completion queue is also per request, so these controls cannot pass by consuming another run's answers.
function completionFor(
  values: CompletionFinalResult[],
): HostCompletionPort<LlmToolDefinition> {
  const pending = [...values];
  return new InProcCompletionUnitAdapter(deps, async (p) => {
    seen.push(p);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const final = pending.shift();
    if (!final) throw new Error("unscripted concurrent completion");
    return {
      stream: (async function* () {
        yield { type: "done" as const };
      })(),
      final: Promise.resolve(final),
    };
  });
}
const concurrentStart = fgaCalls.length;
const concurrentAudit = audit.length;
const concurrentInvocations = invocations.length;
const graphs = ["cogni", "work-prioritizer", "pr-review", "probe"];
let arrivals = 0;
let releaseReads: (() => void) | undefined;
let barrierTimeout: ReturnType<typeof setTimeout> | undefined;
const allReads = new Promise<void>((resolve, reject) => {
  releaseReads = resolve;
  barrierTimeout = setTimeout(
    () => reject(new Error("concurrent host reads did not all arrive")),
    5000,
  );
});
waitForConcurrentReads = async () => {
  if (++arrivals === graphs.length) releaseReads?.();
  await allReads;
};
const concurrent = await Promise.all(
  graphs.map((graph) => {
    const graphId = `langgraph:${graph}`;
    const runId = `concurrent-${graph}`;
    const toolCallId = graph === "probe" ? "flight-call" : `code-${graph}`;
    const principal =
      graph === "probe" ? "node-ai" : bindings[graph]?.principal;
    assert.ok(principal);
    const checkContext = { ...context, graphId, runId, toolCallId };
    for (const identity of [
      { actorId: `user:principal-${principal}` },
      { actorId: `agent:principal-${principal}`, subjectId: "user:requester" },
    ])
      authorization.allow({
        ...identity,
        action: "node.flight",
        resource: "node:reviewed",
        context: checkContext,
      });
    const scripted =
      graph === "pr-review"
        ? [
            success("", [call(toolCallId, codeId, { path: "review.ts" })]),
            success("Gathered review"),
            success(
              JSON.stringify({
                metrics: [],
                summary: "Concurrent review complete",
              }),
            ),
          ]
        : missionReplies(graph);
    if (graph === "cogni" || graph === "work-prioritizer")
      scripted.splice(
        1,
        0,
        success("", [call(toolCallId, codeId, { path: `${graph}.ts` })]),
      );
    return run(
      graph,
      {
        ...(graph === "probe" ? probeHost : hostForGraph(graphId)),
        completion: completionFor(scripted),
      },
      { runId },
    );
  }),
);
waitForConcurrentReads = undefined;
clearTimeout(barrierTimeout);
assert.equal(arrivals, graphs.length);
for (const [i, graph] of graphs.entries()) {
  const result = concurrent[i];
  assert.ok(result);
  assert.equal(result.final.ok, true, graph);
  if (graph === "cogni" || graph === "work-prioritizer")
    assertMission(graph, result, 4);
  const graphId = `langgraph:${graph}`,
    runId = `concurrent-${graph}`;
  const toolCallId = graph === "probe" ? "flight-call" : `code-${graph}`;
  const checks = fgaCalls
    .slice(concurrentStart)
    .filter((c) => c.context.runId === runId);
  assert.equal(checks.length, 2, graph);
  for (const check of checks)
    assert.deepEqual(check.context, { ...context, graphId, runId, toolCallId });
  const record = audit
    .slice(concurrentAudit)
    .find((r) => r.toolCallId === toolCallId);
  assert.equal(record?.graphId, graphId, graph);
  const invocation = invocations
    .slice(concurrentInvocations)
    .find((c) => c.runId === runId && c.toolCallId === toolCallId);
  assert.equal(invocation?.graphId, graphId, graph);
  assert.equal(invocation?.nodeId, "reviewed");
  assert.equal(invocation?.subjectId, "user:requester");
  assert.equal(
    result.events.filter((e) => e.type === "assistant_final").length,
    1,
  );
  assert.equal(result.events.filter((e) => e.type === "done").length, 1);
}
const unavailableHost = {
  ...probeHost,
  authorizeTool: hostPolicy(
    policies,
    undefined,
    (r) => audit.push(r),
    "langgraph:probe",
  ),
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
