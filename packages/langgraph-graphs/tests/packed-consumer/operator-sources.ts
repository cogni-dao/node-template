// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Actual pinned loaders/scoped readers and both route blocks; only IO is fake. */
import assert from "node:assert/strict";
import {
  CORE_TOOL_BUNDLE as sharedBundle,
  type CatalogBoundTool as SharedTool,
  toBoundToolRuntime,
} from "@cogni/ai-tools";
import {
  type CreateGraphFn,
  createLangGraphInProcProvider,
  type RemoteSourceDeps,
  type RemoteSourceEvent,
  type SourceContext,
} from "@cogni/langgraph-graphs/inproc";
import { getCogniExecContext } from "@cogni/langgraph-graphs/runtime";
import {
  createKnowledgeSearchImplementation,
  knowledgeSearchContract,
} from "@cogni/shared-ai-tools";
import { AIMessage } from "@langchain/core/messages";
import { AiExecutionError } from "@operator/ai-core";
import type { KnowledgeCapability } from "@operator/ai-tools";
import {
  CORE_TOOL_BUNDLE as hostBundle,
  createKnowledgeIndexImplementation,
  createKnowledgeReadImplementation,
  knowledgeIndexContract,
  knowledgeReadContract,
} from "@operator/ai-tools";
import { FakeAuthorizationAdapter } from "@operator/authorization-core";
import { decideCodeSubject } from "./code-subject";
import { hostSource, subjectToolIds } from "./host-source";
import { facadeEvents, persist, transportedEvents } from "./lifecycle";
import { createNodeCodeCapability } from "./node-code";
import { codeBindings } from "./node-code-ports";
import { host, scope, scriptReplies, source, success } from "./operator";
import type { ExecutionCodeSubject } from "./operator/nodes/operator/app/src/adapters/server/ai/execution-scope";
import { runInScope } from "./operator/nodes/operator/app/src/adapters/server/ai/execution-scope";
import { assembleAssistantMessage } from "./operator/nodes/operator/app/src/features/ai/services/assemble-assistant-message";
import type { RemoteKnowledgeReadPort } from "./operator/nodes/operator/app/src/ports/remote-knowledge.port";
import { InternalGraphRunOutputSchema } from "./operator/packages/node-contracts/src/graphs.run.internal.v1.contract";
import { type RemoteReaderRegistry, remoteKnowledgeCapabilityFor } from "./remote-readers";
import { replay } from "./replay-branches";
import { createScopedKnowledgeCapability } from "./scoped-knowledge";
import { createSubjectGroundingLoader } from "./subject-grounding";

const subject: ExecutionCodeSubject = {
  nodeId: "reviewed",
  owner: "owner",
  repo: "repo",
  baseSha: "a".repeat(40),
  headSha: "b".repeat(40),
};
const target = {
  alias: "reviewed",
  nodeId: "reviewed",
  origin: "https://reviewed.example",
};
let remoteFailure: string | undefined;
let readerException: unknown;
let architect: "present" | "empty" | "absent" = "present";
let missionNode = "reviewed";
let available = true;
let localReads = 0;
const remoteCalls: string[] = [];
const warnings: object[] = [];
const repoReads: object[] = [];
const entry = {
  id: "reviewed-architect",
  domain: "build-core",
  title: "Architect",
  content: "Actual architect",
  entryType: "skill" as const,
  sourceType: "agent" as const,
  sourceRef: null,
  entityId: null,
  confidencePct: 30,
  tags: null,
  evaluateAt: null,
  resolutionStrategy: null,
  createdAt: "2026-11-30T00:00:00Z",
};
function checkRemote(alias: string, operation: string) {
  assert.equal(alias, target.alias);
  remoteCalls.push(operation);
  if (readerException !== undefined) throw readerException;
  if (remoteFailure)
    throw Object.assign(new Error("private transport detail"), {
      name: "RemoteKnowledgeError",
      code: remoteFailure,
    });
}
const reader: RemoteKnowledgeReadPort = {
  originOf: () => target.origin,
  get: async (alias) => {
    checkRemote(alias, "get");
    return { ...entry, content: architect === "empty" ? "" : entry.content };
  },
  search: async (alias) => {
    checkRemote(alias, "search");
    return [entry];
  },
  list: async (alias) => {
    checkRemote(alias, "list");
    return [entry];
  },
  index: async (alias) => {
    checkRemote(alias, "index");
    return architect === "absent"
      ? []
      : [
          {
            id: entry.id,
            domain: entry.domain,
            entryType: entry.entryType,
            useWhen: "designing",
          },
        ];
  },
};
const registry: RemoteReaderRegistry = {
  available: () => available,
  forTarget: () => reader,
};
const findTarget = (id: string) => (id === target.nodeId ? target : undefined);
const loader = createSubjectGroundingLoader({
  operatorBuildSha: "operator-serving-sha",
  registry,
  findTarget,
  log: { warn: (fields) => warnings.push(fields) },
  readCommitFile: async (input) => {
    repoReads.push(input);
    return `node_id: ${missionNode}\nintent:\n  mission: Mission from immutable base\n`;
  },
});
const local: KnowledgeCapability = {
  get: async () => {
    localReads++;
    return entry;
  },
  list: async () => {
    localReads++;
    return [entry];
  },
  search: async () => {
    localReads++;
    return [entry];
  },
  write: async () => {
    throw new Error("unexpected write");
  },
  listGoverningIndex: async () => {
    localReads++;
    return [];
  },
};
let selected: string | undefined = "reviewed";
const scoped = createScopedKnowledgeCapability({
  local,
  nodeId: "operator-host",
  getSubjectNodeId: () => selected,
  remoteFor: (id) => remoteKnowledgeCapabilityFor(id, { findTarget, registry }),
});
const readImplementation = createKnowledgeReadImplementation({
  knowledgeCapability: scoped,
});
const searchImplementation = createKnowledgeSearchImplementation({
  knowledgeCapability: scoped,
  get nodePublicOrigin() {
    return selected === "reviewed" ? target.origin : "https://operator.example";
  },
});
const indexImplementation = createKnowledgeIndexImplementation({
  knowledgeCapability: scoped,
});
const implementations = new Map<string, (input: unknown) => Promise<unknown>>([
  [
    "core__work_item_read",
    async () => {
      localWork++;
      return { item: null };
    },
  ],
  [
    "core__knowledge_read",
    (input) => readImplementation.execute(knowledgeReadContract.inputSchema.parse(input)),
  ],
  [
    "core__knowledge_search",
    (input) => searchImplementation.execute(knowledgeSearchContract.inputSchema.parse(input)),
  ],
  [
    "core__knowledge_index",
    (input) => indexImplementation.execute(knowledgeIndexContract.inputSchema.parse(input)),
  ],
]);
const bundle: SharedTool[] = hostBundle
  .filter((t) => implementations.has(t.contract.name))
  .map((t) => {
    const implementation = implementations.get(t.contract.name);
    if (!implementation) throw new Error("actual reader missing");
    // The host already binds the released search implementation. Pair it with
    // its released schema so validation retains that implementation's source links.
    const released = sharedBundle.find((s) => s.contract.name === t.contract.name);
    if (t.contract.name === "core__knowledge_search") {
      if (!released) throw new Error("released search contract absent");
      return { contract: released.contract, implementation: { execute: implementation } };
    }
    const { requires: _hostAction, ...contract } = t.contract;
    return { contract, implementation: { execute: implementation } };
  });
const runtimes = new Map(bundle.map((t) => [t.contract.name, toBoundToolRuntime(t)]));
let constructed = 0;
let localWork = 0;
let calls = 0;
let observed: SourceContext | undefined;
async function runSource(
  load: NonNullable<RemoteSourceDeps["sourceContext"]>,
  action?: CreateGraphFn,
  explicit?: readonly string[],
  denied = false,
) {
  const allowed = subjectToolIds(
    { codeSubject: selected ? { ...subject, nodeId: selected } : undefined },
    "operator-host",
    [...runtimes.keys()],
  );
  const d: RemoteSourceDeps = {
    ...host,
    catalog: {
      probe: {
        displayName: "Source seam",
        description: "real scoped readers",
        toolIds: allowed,
        sourceContextRequired: true,
        graphFactory: (o) => {
          constructed++;
          observed = o.sourceContext;
          return action
            ? action(o)
            : {
                invoke: async () => ({ messages: [new AIMessage("grounded")] }),
              };
        },
      },
    },
    completion: denied
      ? host.completion
      : {
          executeCompletionUnit: () => {
            calls++;
            throw new Error("unexpected model");
          },
        },
    authorizeTool: async () =>
      denied ? { decision: "deny", code: "authz_denied" } : { decision: "allow" },
    toolBundle: bundle,
    tools: {
      getBoundTool: (id) => runtimes.get(id),
      hasToolId: (id) => runtimes.has(id),
      listToolSpecs: () => [...runtimes.values()].map((t) => t.spec),
    },
    sourceContext: load,
  };
  const r = runInScope(scope, () =>
    createLangGraphInProcProvider(d).runGraph({
      runId: "sources",
      graphId: "langgraph:probe",
      messages: [],
      modelRef: { providerKey: "platform", modelId: "model" },
      ...(explicit
        ? {
            toolIds: subjectToolIds(
              {
                codeSubject: selected ? { ...subject, nodeId: selected } : undefined,
              },
              "operator-host",
              explicit,
            ),
          }
        : {}),
    }),
  );
  const events: RemoteSourceEvent[] = [];
  for await (const e of r.stream) events.push(e);
  return { events, final: await r.final };
}
const load: RemoteSourceDeps["sourceContext"] = async () => {
  try {
    return await loader(subject);
  } catch (error) {
    if (
      error instanceof Error &&
      error.name === "AiExecutionError" &&
      "code" in error
    ) {
      const code = error.code;
      if (
        code === "remote_access_requested" ||
        code === "remote_policy_denied" ||
        code === "remote_unavailable"
      )
        return { kind: "source_context_failure" as const, code };
    }
    throw error;
  }
};
await runSource(load);
assert.equal(observed?.architect?.content, entry.content);
assert.equal(
  observed?.mission?.sourceRef,
  `owner/repo@${subject.baseSha.slice(0, 12)}:.cogni/repo-spec.yaml#intent.mission`,
);
assert.equal(observed?.mission?.buildSha, "operator-serving-sha");
assert.deepEqual(repoReads[0], {
  nodeId: target.nodeId,
  origin: target.origin,
  owner: "owner",
  repo: "repo",
  commitSha: subject.baseSha,
  path: ".cogni/repo-spec.yaml",
});
for (const control of ["empty", "absent"] as const) {
  architect = control;
  const before = warnings.length;
  await runSource(load);
  assert.equal(observed?.architect, undefined);
  assert.equal(warnings.length, before + 1);
}
architect = "present";
async function assertSourceFailure(code: string) {
  const before = constructed;
  const beforeCalls = calls,
    beforeLocalReads = localReads;
  const r = await runSource(load);
  assert.equal(constructed, before);
  assert.equal(calls, beforeCalls);
  assert.equal(localReads, beforeLocalReads);
  assert.deepEqual(r.events, [
    { type: "error", error: code },
    { type: "done" },
  ]);
  assert.equal(r.final.error, code);
  assert.equal(assembleAssistantMessage("sources", r.events), null);
  assert.deepEqual(await facadeEvents(r.events), {
    ok: false,
    requestId: "lifecycle",
    error: code,
  });
  const written = await persist(r.final, r.events);
  assert.equal(written.thread.length, 0);
  assert.equal(written.saved?.errorCode, code);
  assert.ok(written.saved);
  const cached = {
    runId: "sources",
    traceId: null,
    ok: false,
    errorCode: r.final.error ?? null,
  };
  for (const branch of ["idempotency", "claim-race"] as const) {
    const persistedReplay = InternalGraphRunOutputSchema.parse(
      (await replay(branch, written.saved)).body,
    );
    assert.equal(persistedReplay.ok, false);
    assert.equal(persistedReplay.ok ? undefined : persistedReplay.error, code);
    const replayed = await replay(branch, cached);
    assert.equal(InternalGraphRunOutputSchema.parse(replayed.body).ok, false);
    assert.deepEqual(replayed.calls[0]?.slice(1), [
      "sources",
      "error",
      "Graph execution failed",
      code,
    ]);
  }
  assert.equal(JSON.stringify(r).includes("private transport detail"), false);
}
for (const failure of [
  "access_requested",
  "policy_denied",
  "unavailable",
] as const) {
  remoteFailure = failure;
  await assertSourceFailure(`remote_${failure}`);
}
remoteFailure = undefined;
// A distinct class copy must work; arbitrary objects and unrelated errors must not.
class OtherCopyExecutionError extends Error {
  override readonly name = "AiExecutionError";
  constructor(readonly code: string) {
    super("private transport detail");
  }
}
for (const code of [
  "remote_access_requested",
  "remote_policy_denied",
  "remote_unavailable",
] as const) {
  for (const exception of [
    new AiExecutionError(code, "private transport detail"),
    new OtherCopyExecutionError(code),
  ]) {
    readerException = exception;
    if (exception instanceof OtherCopyExecutionError)
      assert.equal(exception instanceof AiExecutionError, false);
    await assertSourceFailure(code);
  }
  for (const exception of [
    { code },
    Object.assign(new Error("private transport detail"), { code }),
    Object.assign(new Error("private transport detail"), {
      name: "UnrelatedError",
      code,
    }),
  ]) {
    readerException = exception;
    await assertSourceFailure("internal");
  }
}
for (const exception of [
  new OtherCopyExecutionError("unknown"),
  new Error("private transport detail"),
  { name: "AiExecutionError", code: "remote_policy_denied" },
]) {
  readerException = exception;
  await assertSourceFailure("internal");
}
readerException = undefined;
missionNode = "conflicting-node";
const beforeConflict = constructed;
assert.equal((await runSource(load)).final.error, "internal");
assert.equal(constructed, beforeConflict);
missionNode = "reviewed";
for (const [nodeId, repo, error] of [
  ["unknown", "repo", "code_subject_node_not_linked"],
  ["reviewed", "wrong", "code_subject_repo_mismatch"],
]) {
  assert.deepEqual(
    decideCodeSubject({
      subject: { ...subject, nodeId: nodeId ?? "", repo: repo ?? "" },
      catalogDeclares: true,
      resolvedRepo: { owner: "owner", repo: "repo" },
      selfNodeId: "operator-host",
      subjectIsListed: nodeId === "reviewed",
    }),
    { ok: false, status: 403, error },
  );
}
// All three actual reader implementations run through the real supplied wrappers.
const readers: CreateGraphFn = (o) => ({
  invoke: async () => {
    for (const [name, args] of [
      ["core__knowledge_read", { id: entry.id }],
      ["core__knowledge_search", { domain: "build-core", query: "architecture" }],
      ["core__knowledge_index", {}],
    ] as const) {
      const tool = o.tools.find((t) => t.name === name);
      assert.ok(tool, `actual supplied reader absent: ${name}`);
      const message = await tool.invoke(
        { type: "tool_call", name, args, id: name },
        { configurable: { toolIds: [...runtimes.keys()] } },
      );
      assert.ok(message);
      if (name === "core__knowledge_search" && !remoteFailure)
        assert.ok(
          JSON.stringify(message).includes(
            selected === "reviewed" ? target.origin : "https://operator.example",
          ),
        );
    }
    return { messages: [new AIMessage("read scoped sources")] };
  },
});
const beforeReaders = remoteCalls.length;
assert.equal((await runSource(load, readers)).final.ok, true);
assert.equal(localReads, 0);
assert.ok(
  remoteCalls.slice(beforeReaders).includes("search") &&
    remoteCalls.slice(beforeReaders).includes("get") &&
    remoteCalls.slice(beforeReaders).includes("index"),
);
for (const mode of ["unknown", "missing", "refused"] as const) {
  selected = mode === "unknown" ? "unknown" : "reviewed";
  available = mode !== "missing";
  remoteFailure = mode === "refused" ? "policy_denied" : undefined;
  await runSource(async () => source, readers);
  assert.equal(localReads, 0);
}
selected = "reviewed";
available = true;
remoteFailure = undefined;
for (const explicit of [undefined, ["core__work_item_read"]]) {
  await runSource(
    load,
    (o) => ({
      invoke: async () => {
        assert.equal(
          o.tools.some((t) => t.name === "core__work_item_read"),
          false,
        );
        const result = await getCogniExecContext().toolExecFn("core__work_item_read", {
          id: "task.1",
        });
        assert.equal(result.ok, false);
        return { messages: [new AIMessage("no local fallback")] };
      },
    }),
    explicit,
  );
  assert.equal(localWork, 0);
}
for (const control of [undefined, "operator-host"]) {
  selected = control;
  assert.ok(
    subjectToolIds(
      { codeSubject: control ? { ...subject, nodeId: control } : undefined },
      "operator-host",
      ["core__work_item_read"],
    ).includes("core__work_item_read"),
  );
  const self = () =>
    hostSource(
      {
        nodeId: "operator-host",
        nodeOrigin: "https://operator.example",
        nodeMission: source.mission,
        governingIndexReader: async () => [
          {
            id: "operator-architect",
            domain: "build-core",
            entryType: "skill",
            useWhen: "design",
          },
        ],
        architectReader: { read: async () => "Self architect" },
        log: { warn: (fields) => warnings.push(fields) },
      },
      { hostArchitect: true },
    );
  const beforeWork = localWork;
  const localResult = await runSource(self, (o) => ({
    invoke: async () => {
      const work = o.tools.find((t) => t.name === "core__work_item_read");
      assert.ok(work);
      const result = await work.invoke(
        { type: "tool_call", name: work.name, id: "local-self-read", args: { id: "task.1" } },
        { configurable: { toolIds: [work.name] } },
      );
      assert.ok(result && typeof result === "object" && "content" in result);
      assert.equal(result.content, '{"item":null}');
      return readers(o).invoke({ messages: [] });
    },
  }));
  assert.equal(localResult.final.ok, true);
  assert.equal(localWork, beforeWork + 1);
  assert.equal(observed?.architect?.content, "Self architect");
}
assert.ok(localReads > 0);
assert.equal(calls, 0);
// Actual self source selection keeps optional architect warning behavior.
for (const content of [null, ""]) {
  const before = warnings.length;
  const self = await hostSource(
    {
      nodeId: "operator-host",
      nodeOrigin: "https://operator.example",
      nodeMission: source.mission,
      governingIndexReader: async () => [
        {
          id: "operator-architect",
          domain: "build-core",
          entryType: "skill",
          useWhen: "design",
        },
      ],
      architectReader: { read: async () => content },
      log: { warn: (fields) => warnings.push(fields) },
    },
    { hostArchitect: true },
  );
  assert.equal(self.architect, undefined);
  assert.equal(warnings.length, before + 1);
}
// Actual host code capability binds a validated self-review to the PR head,
// independently of the serving revision. Only GitHub IO is replaced.
const selfSubject = { ...subject, nodeId: "operator-host" };
const auth = new FakeAuthorizationAdapter();
auth.allow({
  actorId: "user:principal-node-ai",
  action: "node.flight",
  resource: "node:operator-host",
  context: { nodeId: "operator-host", tenantId: "payer", grantId: "grant" },
});
auth.allow({
  actorId: "agent:principal-node-ai",
  subjectId: "user:requester",
  action: "node.flight",
  resource: "node:operator-host",
  context: { nodeId: "operator-host", tenantId: "payer", grantId: "grant" },
});
const code = createNodeCodeCapability({
  nodeId: "operator-host",
  origin: "https://operator.example",
  owner: "serving-owner",
  repo: "serving-repo",
  commitSha: "c".repeat(40),
  appId: "fixture",
  privateKeyBase64: "Zml4dHVyZQ==",
  getAuthorization: () => auth,
  findLinkTarget: findTarget,
  log: { info() {}, warn() {} },
});
await runInScope({ ...scope, principalId: "principal-node-ai", codeSubject: selfSubject }, () =>
  code.read({ path: "file.ts" }),
);
assert.equal(codeBindings.at(-1)?.commitSha, subject.headSha);
assert.equal(codeBindings.at(-1)?.owner, subject.owner);
// Paid usage then refusal survives the actual finalizer, thread save, facade and
// each distinct cached route block with identical bounded JSON receipt bytes.
selected = "reviewed";
scriptReplies(success("paid before refusal"));
const refusal = await runSource(
  load,
  (o) => ({
    invoke: async () => {
      if (typeof o.llm === "string") throw new Error("model missing");
      await o.llm.invoke("paid call");
      return readers(o).invoke({ messages: [] });
    },
  }),
  undefined,
  true,
);
assert.equal(refusal.final.ok, true);
assert.deepEqual(refusal.final.usage, {
  promptTokens: 11,
  completionTokens: 7,
});
const stored = await persist(refusal.final, refusal.events);
assert.ok(stored.saved);
assert.equal(stored.thread.length, 1);
const text = stored.thread[0]?.parts.find((p) => p.type === "text");
assert.ok(text && "text" in text);
assert.equal(text.text, refusal.final.content);
assert.deepEqual(JSON.parse(text.text), refusal.final.structuredOutput);
assert.equal((await persist(refusal.final, refusal.events, stored.thread)).thread.length, 1);
for (const branch of ["idempotency", "claim-race"] as const) {
  const cached = await replay(branch, stored.saved);
  const body = InternalGraphRunOutputSchema.parse(cached.body);
  assert.equal(body.ok, true);
  assert.deepEqual(body.structuredOutput, refusal.final.structuredOutput);
}
assert.equal(refusal.events.filter((e) => e.type === "assistant_final").length, 1);
assert.equal(refusal.events.filter((e) => e.type === "done").length, 1);
assert.deepEqual(await facadeEvents(await transportedEvents(refusal.final, refusal.events)), {
  ok: true,
  requestId: "lifecycle",
  usage: { promptTokens: 11, completionTokens: 7 },
  finishReason: "stop",
});
console.log(
  "actual subject loader, scoped reader tools, provenance, warning/failure/isolation/self controls, admission and both cached route blocks passed",
);
