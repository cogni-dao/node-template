// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Extract actual pinned host seams into scratch, with infrastructure supplied as ports. */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

export function prepareHostSources(operator, output) {
  const app = "nodes/operator/app/src";
  const read = (path) => readFileSync(join(operator, app, path), "utf8");
  const put = (name, source) => writeFileSync(join(output, name), source);
  function declarations(source, names) {
    const ast = ts.createSourceFile("host.ts", source, ts.ScriptTarget.Latest, true);
    return names
      .map((name) => {
        const node = ast.statements.find((n) => n.name?.text === name);
        if (!node) throw new Error(`pinned host declaration missing: ${name}`);
        const text = node.getText(ast);
        return text.startsWith("export ") ? text : `export ${text}`;
      })
      .join("\n");
  }
  const provider = read("adapters/server/ai/langgraph/inproc.provider.ts");
  put(
    "source-contracts.ts",
    `
import { isAiExecutionError, type AiExecutionErrorCode } from "@operator/ai-core";
import type { ExecutionCodeSubject } from "./operator/${app}/adapters/server/ai/execution-scope";
export { readIndexRows, toRemoteExecutionError, createRemoteKnowledgeCapability } from "./operator/${app}/adapters/server/ai/remote-knowledge-capability";
${declarations(provider, ["ArchitectIndexRow", "selectArchitectEntryId", "ArchitectBodyReader", "SubjectGrounding", "SubjectGroundingLoader", "setupFailureCode"])}
`,
  );
  // The concrete loader is unchanged except import locations. Its real registry
  // and target seams are injected, so no signer, env or operator DB is loaded.
  put(
    "subject-grounding.ts",
    read("bootstrap/review/subject-grounding.ts")
      .replaceAll('"@cogni/ai-core"', '"@operator/ai-core"')
      .replace('"@/adapters/server"', '"./source-contracts"')
      .replaceAll('"@/shared/config"', '"./source-config"')
      .replace('"./remote-knowledge"', '"./remote-readers"'),
  );
  put(
    "source-config.ts",
    `import type { LinkTarget } from "@cogni/agent-grants/service-auth";
export type { LinkTarget } from "@cogni/agent-grants/service-auth";
export function findServiceLinkTarget(_id: string): LinkTarget | undefined { throw new Error("fixture requires target port"); }
`,
  );
  const remote = read("bootstrap/review/remote-knowledge.ts");
  put(
    "remote-readers.ts",
    `
import type { KnowledgeCapability } from "@operator/ai-tools";
import type { RemoteKnowledgeReadPort, RemoteKnowledgeTarget } from "./operator/${app}/ports/remote-knowledge.port";
import { createRemoteKnowledgeCapability } from "./source-contracts";
import { findServiceLinkTarget, type LinkTarget } from "./source-config";
${declarations(remote, ["RemoteReaderRegistry", "remoteKnowledgeCapabilityFor"])}
export function getRemoteReaderRegistry(): RemoteReaderRegistry { throw new Error("fixture requires reader port"); }
`,
  );
  put(
    "scoped-knowledge.ts",
    read("bootstrap/capabilities/scoped-knowledge.ts").replaceAll(
      '"@cogni/ai-tools"',
      '"@operator/ai-tools"',
    ),
  );
  put(
    "code-subject.ts",
    `
import type { ExecutionCodeSubject } from "./operator/${app}/adapters/server/ai/execution-scope";
${declarations(read("bootstrap/review/code-subject.ts"), ["CodeSubjectDecision", "decideCodeSubject"])}
`,
  );
  // Execute both actual cached return blocks, including the ledger reconciliation.
  const route = read("app/api/internal/graphs/[graphId]/runs/route.ts");
  const ast = ts.createSourceFile("route.ts", route, ts.ScriptTarget.Latest, true);
  const branches = new Map();
  function visit(node) {
    if (ts.isIfStatement(node)) {
      const condition = node.expression.getText(ast);
      if (
        ['idempotencyResult.status === "cached"', 'claimResult.status === "cached"'].includes(
          condition,
        )
      )
        branches.set(condition.split(".")[0], node.thenStatement.getText(ast));
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  if (branches.size !== 2) throw new Error("actual replay branches drifted");
  const cachedType = "Parameters<typeof cachedRunResponse>[0]";
  put(
    "replay-branches.ts",
    `
import { cachedRunResponse } from "./route";
export async function replay(branch: "idempotency" | "claim-race", request: ${cachedType}) {
 const calls: unknown[][] = [];
 const container = { graphRunRepository: { markRunCompleted: async (...args: unknown[]) => { calls.push(args); } } };
 const SYSTEM_ACTOR = "fixture-system";
 const log = { info(..._args: unknown[]) {} };
 const idempotencyKey = "fixture-key";
 const NextResponse = { json: (body: unknown, options: {status: number}) => ({body, status: options.status, calls}) };
 const idempotencyResult = { request };
 const claimResult = { request };
 if (branch === "idempotency") ${branches.get("idempotencyResult")}
 ${branches.get("claimResult")}
}
`,
  );
  let threadBlock;
  let doneBlock;
  function findThread(node) {
    if (ts.isIfStatement(node) && node.expression.getText(ast) === "pendingDone")
      doneBlock = node.getText(ast);
    if (ts.isIfStatement(node) && node.expression.getText(ast) === "stateKey && actorUserId")
      threadBlock = node.getText(ast);
    ts.forEachChild(node, findThread);
  }
  findThread(ast);
  const finalStart = route.indexOf(
    "    const structuredOutput = boundStructuredOutput(final.structuredOutput);",
  );
  const finalEnd = route.indexOf("    // --- 11. Return result ---", finalStart);
  const facade = read("app/_facades/ai/completion.server.ts");
  const fAst = ts.createSourceFile("facade.ts", facade, ts.ScriptTarget.Latest, true);
  let processEvent;
  function findEvent(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "processEvent")
      processEvent = node.getText(fAst);
    ts.forEachChild(node, findEvent);
  }
  findEvent(fAst);
  if (!threadBlock || !doneBlock || !processEvent || finalStart < 0 || finalEnd < 0)
    throw new Error("host persistence/facade seam drifted");
  put(
    "lifecycle.ts",
    `
import type { UIMessage } from "ai";
import type { AiEvent } from "@operator/ai-core";
import type { GraphFinal } from "@operator/graph-execution-core";
import { ThreadConflictError } from "./operator/${app}/ports/thread-persistence.port";
import { assembleAssistantMessage } from "./operator/${app}/features/ai/services/assemble-assistant-message";
import { redactSecretsInMessages } from "./operator/${app}/features/ai/services/secrets-redaction";
import { boundStructuredOutput, cachedRunResponse } from "./route";
export function facadeEvents(events: AiEvent[]) {
 let resolveFinal: ((value: unknown) => void) | undefined;
 const final = new Promise<unknown>((resolve) => {resolveFinal = resolve;});
 const runId = "lifecycle";
 const toolCalls: Array<{id: string; type: "function"; function: {name: string; arguments: string}}> = [];
 ${processEvent}
 for (const event of events) processEvent(event);
 return final;
}
export async function transportedEvents(final: GraphFinal, events: AiEvent[]): Promise<AiEvent[]> {
 const runId = "lifecycle";
 const pendingDone = events.find((e) => e.type === "done");
 const published: AiEvent[] = [];
 const RUN_STREAM_DEFAULT_TTL_SECONDS = 60;
 const runStream = {publish: async (_run: string, event: AiEvent) => {published.push(event);}, expire: async (_run: string, _ttl: number) => {}};
 const log = {warn(..._args: unknown[]) {throw new Error("unexpected publish failure");}};
 ${doneBlock}
 return [...events.filter((e) => e.type !== "done"), ...published];
}
export async function persist(final: GraphFinal, accumulatedEvents: AiEvent[], prior: UIMessage[] = []) {
 const runId = "lifecycle", graphId = "langgraph:probe", stateKey = "thread", actorUserId = "requester", idempotencyKey = "key";
 const MAX_STRUCTURED_OUTPUT_BYTES = 65_536;
 const SYSTEM_ACTOR = "fixture-system";
 const toUserId = (id: string) => id;
 let thread = [...prior];
 let saved: Parameters<typeof cachedRunResponse>[0] | undefined;
 const calls: unknown[][] = [];
 const log = {info(..._args: unknown[]) {}, warn(..._args: unknown[]) {}, error(...args: unknown[]) {throw new Error("unexpected persistence failure: " + JSON.stringify(args));}};
 const container = {
  threadPersistenceForUser: (_user: string) => ({loadThread: async (_actor: string, _key: string) => thread, saveThread: async (_actor: string, _key: string, messages: UIMessage[], expected: number) => {if (thread.length !== expected) throw new ThreadConflictError(stateKey); thread = messages;}}),
  executionRequestPort: {finalizeRequest: async (_key: string, value: Omit<Parameters<typeof cachedRunResponse>[0], "runId" | "traceId">) => {saved = {runId, traceId: null, ...value};}},
  graphRunRepository: {markRunCompleted: async (...args: unknown[]) => {calls.push(args);}},
 };
 ${threadBlock}
 const heartbeat = setInterval(() => {}, 60_000);
 ${route.slice(finalStart, finalEnd)}
 return {thread, saved, calls};
}
`,
  );
  put(
    "node-code.ts",
    read("bootstrap/capabilities/node-code.ts")
      .replaceAll('"@cogni/ai-tools"', '"@operator/ai-tools"')
      .replaceAll('"@cogni/authorization-core"', '"@operator/authorization-core"')
      .replaceAll('"@/adapters/server"', '"./node-code-ports"')
      .replaceAll('"@/shared/config"', '"./source-config"'),
  );
  put(
    "node-code-ports.ts",
    `
import type { NodeCodeCapability } from "@operator/ai-tools";
export { getExecutionScope } from "./operator/${app}/adapters/server/ai/execution-scope";
export { withRunNodeAuthorization } from "./operator/${app}/adapters/server/ai/run-node-authorization";
export const REVIEW_NODE_CODE_POLICY = Object.freeze({fixture: "review-read-policy"});
export const codeBindings: Array<{nodeId: string; origin: string; owner: string; repo: string; commitSha: string; roots: readonly string[]; manifests: readonly string[]}> = [];
export class GitHubVcsAdapter {
 constructor(_config: {appId: string; privateKey: string}) {}
 nodeCodeReader(config: typeof codeBindings[number], _log: unknown, _policy?: unknown): NodeCodeCapability {
  codeBindings.push(config);
  return {
   read: async input => ({nodeId: config.nodeId, origin: config.origin, repo: config.owner + "/" + config.repo, commitSha: config.commitSha, path: input.path, citation: "repo:" + config.repo + "@" + config.commitSha, complete: true, exists: true, content: "fixture source", sha256: "a".repeat(64), lineStart: 1, lineEnd: 1, totalLines: 1, fileComplete: true}),
   list: async () => {throw new Error("not used by head-binding qualification");},
  };
 }
}
`,
  );
  // Preserve actual source selection, warning controls and local/self semantics.
  const start = provider.indexOf("      let subjectGrounding: SubjectGrounding | undefined;");
  const end = provider.indexOf("      const runner = createInProcGraphRunner(", start);
  if (start < 0 || end < 0) throw new Error("host source selection drifted");
  const selection = provider.slice(start, end).replaceAll("this.", "deps.");
  const pAst = ts.createSourceFile("provider.ts", provider, ts.ScriptTarget.Latest, true);
  let sourceSpread;
  function findSource(node) {
    if (
      ts.isSpreadAssignment(node) &&
      node.expression.getText(pAst).startsWith("(subjectGrounding")
    )
      sourceSpread = node.expression.getText(pAst).replaceAll("this.", "deps.");
    ts.forEachChild(node, findSource);
  }
  findSource(pAst);
  if (!sourceSpread) throw new Error("host source projection drifted");
  const filterStart = provider.indexOf("    const otherSubject =");
  const filterEnd = provider.indexOf("    // P0 Contract", filterStart);
  const filter = provider.slice(filterStart, filterEnd).replaceAll("this.nodeId", "nodeId");
  put(
    "host-source.ts",
    `
import type { SourceContext } from "@cogni/langgraph-graphs/inproc";
import type { ExecutionScope, ExecutionCodeSubject } from "./operator/${app}/adapters/server/ai/execution-scope";
import { selectArchitectEntryId, setupFailureCode, type SubjectGrounding, type SubjectGroundingLoader, type ArchitectBodyReader } from "./source-contracts";
export function subjectToolIds(scope: Pick<ExecutionScope, "codeSubject">, nodeId: string | undefined, ids: readonly string[]) {
 const WORK_ITEM_READ_NAME = "core__work_item_read";
 ${filter}
 return forSubject(ids);
}
export async function hostSource(deps: {
 nodeId?: string; nodeOrigin?: string; nodeMission?: NonNullable<SourceContext["mission"]>;
 subjectGroundingLoader?: SubjectGroundingLoader;
 governingIndexReader?: () => Promise<NonNullable<SourceContext["governingIndex"]>>;
 architectReader?: ArchitectBodyReader;
 log: {warn(fields: object, message: string): void};
}, entry: {hostArchitect?: true}, otherSubject?: ExecutionCodeSubject): Promise<SourceContext> {
 const runId = "fixture-run", graphName = "pr-review";
 ${selection}
 const selected: {sourceContext?: SourceContext} = ${sourceSpread};
 if (!selected.sourceContext) throw new Error("host_source_unavailable");
 return selected.sourceContext;
}
`,
  );
  // Remote capability imports the actual runtime failure guard from this port.
  const ports = join(output, "ports.ts");
  writeFileSync(
    ports,
    `${readFileSync(ports, "utf8")}\nexport * from "./operator/${app}/ports/remote-knowledge.port";\n`,
  );
}
