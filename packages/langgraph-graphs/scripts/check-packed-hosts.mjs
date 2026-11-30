// biome-ignore-all lint/suspicious/noConsole: qualification runner
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { execFileSync } from "node:child_process";
/** Qualify pinned, read-only host source against the real packed public boundary.
 * Copies pinned source into scratch; qualified context, cap and schema adapters stay in fixtures.
 * Usage: node scripts/check-packed-hosts.mjs OPERATOR BEACON RELEASE_ASSETS OUTPUT_DIR
 * COGNI_PRIOR_GRAPHS_ASSET adds actual 0.12.1 declaration compatibility.
 * COGNI_GRAPHS_TARBALL reuses exact packed bytes across peer matrices.
 * No host worktree, package publication, database, network model or runtime proof is involved.
 */
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { prepareHostSources } from "./prepare-packed-host-sources.mjs";

const publicOnly = process.argv.includes("--public-only");
const pkg = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const [operator, beacon, assets, output] = process.argv
  .slice(2)
  .map((p) => resolve(p));
if (!output)
  throw new Error("OPERATOR BEACON RELEASE_ASSETS OUTPUT_DIR required");
function run(command, args, cwd = output) {
  try {
    return execFileSync(command, args, {
      cwd,
      encoding: "utf8",
      env: { ...process.env, NODE_ENV: "test" },
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    console.error(error.stdout?.toString(), error.stderr?.toString());
    throw new Error(
      `${command} failed with exit code ${error.status ?? "unknown"}`,
    );
  }
}
for (const [path, sha] of [
  [operator, "44803fa49d32bf9a014c70dec0a74164c7d641bb"],
  [beacon, "69f2c01637459e18f2d152b204a605906f7ee4c5"],
]) {
  if (run("git", ["rev-parse", "HEAD"], path).trim() !== sha)
    throw new Error(`host pin mismatch: ${path}`);
}
run(
  "git",
  [
    "diff",
    "--exit-code",
    "HEAD",
    "--",
    "packages",
    "nodes/operator",
    "app/src/adapters/server/ai/langgraph/inproc.provider.ts",
  ],
  operator,
);
run(
  "git",
  [
    "diff",
    "--exit-code",
    "HEAD",
    "--",
    "packages/ai-core",
    "packages/ai-tools",
    "app/src/adapters/server/ai/langgraph/inproc.provider.ts",
  ],
  beacon,
);
mkdirSync(join(output, "packs"), { recursive: true });
const version = JSON.parse(
  readFileSync(join(pkg, "package.json"), "utf8"),
).version;
const graphPack = `cogni-dao-langgraph-graphs-${version}.tgz`;
const suppliedPack = process.env.COGNI_GRAPHS_TARBALL;
if (suppliedPack) {
  if (resolve(suppliedPack) !== join(output, "packs", graphPack))
    cpSync(resolve(suppliedPack), join(output, "packs", graphPack));
} else run("pnpm", ["pack", "--pack-destination", join(output, "packs")], pkg);
const packedManifest = JSON.parse(
  run("tar", [
    "-xOf",
    join(output, "packs", graphPack),
    "package/package.json",
  ]),
);
if (
  packedManifest.name !== "@cogni-dao/langgraph-graphs" ||
  packedManifest.version !== version
)
  throw new Error("packed graphs identity mismatch");
const artifactSha256 = createHash("sha256")
  .update(readFileSync(join(output, "packs", graphPack)))
  .digest("hex");
const immutablePack = join(output, "packs", `artifact-${artifactSha256}.tgz`);
cpSync(join(output, "packs", graphPack), immutablePack);
console.log(`graphs ${version} packed sha256:${artifactSha256}`);

const asset = (name) => {
  const matches = readdirSync(assets).filter(
    (file) => file.startsWith(`cogni-dao-${name}-`) && file.endsWith(".tgz"),
  );
  if (matches.length !== 1)
    throw new Error(`one immutable ${name} asset required`);
  return `file:${join(assets, matches[0])}`;
};
const priorAsset = process.env.COGNI_PRIOR_GRAPHS_ASSET;
const dependencies = {
  ...(priorAsset
    ? { "@cogni/prior-langgraph-graphs": `file:${resolve(priorAsset)}` }
    : {}),
  "@cogni/langgraph-graphs": `file:${immutablePack}`,
  "@cogni/ai-tools": asset("ai-tools"),
  "@cogni/shared-ai-tools": asset("ai-tools"),
  "@cogni/agent-grants": asset("agent-grants"),
  "@cogni/work-items": asset("work-items"),
  "@cogni-dao/work-items": asset("work-items"),
  "@cogni/knowledge-store": asset("knowledge-store"),
  "@cogni/shared-knowledge-store": asset("knowledge-store"),
  "@cogni-dao/knowledge-store": asset("knowledge-store"),
  "@cogni-dao/metrics": asset("metrics"),
  "@langchain/langgraph-sdk": "1.9.29",
  langsmith: "0.7.5",
  "@langchain/core": "1.2.14",
  "@langchain/langgraph": "1.4.10",
  "@langchain/langgraph-checkpoint": "1.2.1",
  "@langchain/openai": "1.6.2",
  "@langchain/anthropic": "1.5.12",
  "@langchain/mcp-adapters": "^1.1.3",
  langchain: "1.5.10",
  deepagents: "1.16.1",
  "@types/node": "^22",
  "@types/json-schema": "^7",
  typescript: "5.9.3",
  tsx: "^4",
  esbuild: "^0.25",
  zod: "^4",
  "drizzle-orm": "0.44.7",
  postgres: "^3.4.5",
  pino: "^10",
  ai: "^5",
  "@opentelemetry/api": "^1.9",
  "@openfga/sdk": "^0.9",
  ajv: "8.17.1",
  yaml: "^2",
  "type-fest": "^5",
};
const manifestPath = join(output, "package.json");
const manifest = JSON.stringify(
  { private: true, type: "module", dependencies },
  null,
  2,
);
const installNeeded =
  !existsSync(manifestPath) ||
  readFileSync(manifestPath, "utf8") !== manifest ||
  !existsSync(join(output, "node_modules"));
writeFileSync(manifestPath, manifest);
if (installNeeded)
  run("npm", [
    "install",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--loglevel=error",
  ]);
// A declaration-only consumer first proves the public package does not leak private workspace types.
mkdirSync(join(output, "public"), { recursive: true });
cpSync(
  join(pkg, "tests/packed-consumer/consumer.ts"),
  join(output, "public/consumer.ts"),
);
if (priorAsset)
  writeFileSync(
    join(output, "public/compatibility.ts"),
    `
import { createLangGraphInProcProvider as before } from "@cogni/prior-langgraph-graphs/inproc";
import { createLangGraphInProcProvider as after } from "@cogni/langgraph-graphs/inproc";
export function unchangedCaller(deps: Parameters<typeof before>[0]): ReturnType<typeof before> {
  return after(deps);
}
`,
  );
writeFileSync(
  join(output, "public/tsconfig.json"),
  JSON.stringify({
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "bundler",
      strict: true,
      noUncheckedIndexedAccess: true,
      skipLibCheck: false,
      noEmit: true,
      types: ["node"],
    },
    include: ["*.ts"],
  }),
);
run("npx", ["tsc", "-p", "public/tsconfig.json"]);
run("node", [
  "--input-type=module",
  "-e",
  'await import("@cogni/langgraph-graphs"); await import("@cogni/langgraph-graphs/inproc"); await import("@cogni/langgraph-graphs/runtime"); await import("@cogni/langgraph-graphs/graphs"); console.log("plain Node public imports passed")',
]);
if (priorAsset)
  run("node", [
    "--input-type=module",
    "-e",
    `
    import assert from "node:assert/strict";
    import { createLangGraphInProcProvider as before } from "@cogni/prior-langgraph-graphs/inproc";
    import { createLangGraphInProcProvider as after } from "@cogni/langgraph-graphs/inproc";
    const unexpected = () => { throw new Error("ordinary no-model consumer reached IO"); };
    const deps = {
      catalog: { ordinary: {displayName: "Ordinary", description: "unchanged caller", toolIds: [], graphFactory: () => ({invoke: async () => ({messages: []})})} },
      completion: {executeCompletionUnit: unexpected},
      tools: {getBoundTool: () => undefined, hasToolId: () => false, listToolSpecs: () => []},
      toolBundle: [], scope: {current: () => ({accountId: "payer", subjectUserId: "caller", runAs: (_identity, fn) => fn()})},
      log: {debug() {}, info() {}, warn() {}, error() {}},
    };
    const outcomes = [];
    for (const create of [before, after]) {
      const result = create(deps).runGraph({runId: "ordinary", graphId: "langgraph:ordinary", messages: [], modelRef: {providerKey: "platform", modelId: "model"}});
      const events = []; for await (const event of result.stream) events.push(event);
      outcomes.push({events, final: await result.final});
    }
    assert.equal(outcomes[1].final.ok, true);
    assert.deepEqual(outcomes[1], outcomes[0]);
    console.log("ordinary 0.12.1 consumer without new options retained runtime behavior");
  `,
  ]);

if (publicOnly) {
  console.log(
    "packed public declarations (skipLibCheck: false) and all plain-Node entrypoints passed",
  );
  process.exit(0);
}

// Immutable host snapshots: package-private names remain separate from the published package's peers.
const aliases = [
  "ai-core",
  "ai-tools",
  "authorization-core",
  "graph-execution-core",
  "graph-execution-host",
  "node-core",
  "node-shared",
  "langgraph-graphs",
  "operator-graphs",
];
const paths = {};
for (const name of aliases) {
  const source =
    name === "operator-graphs"
      ? "nodes/operator/graphs/src"
      : `packages/${name}/src`;
  const dest = join(output, "operator", source);
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(join(operator, source), dest, { recursive: true });
  paths[`@operator/${name}`] = [`operator/${source}/index.ts`];
  paths[`@operator/${name}/*`] = [`operator/${source}/*`];
}
const app = "nodes/operator/app/src";
for (const dir of [
  "ports",
  "adapters/server/ai",
  "shared/observability/server",
  "features/ai/services",
]) {
  const dest = join(output, "operator", app, dir);
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(join(operator, app, dir), dest, { recursive: true });
}
function rewrite(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) rewrite(file);
    else if (entry.name.endsWith(".ts")) {
      let s = readFileSync(file, "utf8");
      for (const name of aliases)
        s = s.replaceAll(`"@cogni/${name}`, `"@operator/${name}`);
      writeFileSync(file, s);
    }
  }
}
rewrite(join(output, "operator"));
const review = join(
  output,
  "operator/packages/langgraph-graphs/src/graphs/pr-review/graph.ts",
);
const originalCap =
  "const withOutputCap = <T>(llm: T, maxTokens: number): T =>\n  llm instanceof CogniCompletionAdapter\n    ? (llm.withMaxTokens(maxTokens) as unknown as T)\n    : llm;";
let reviewSource = readFileSync(review, "utf8");
if (!reviewSource.includes(originalCap))
  throw new Error("review cap source drift");
reviewSource = reviewSource
  .replace(
    'import { CogniCompletionAdapter } from "../../runtime/cogni/completion-adapter";',
    "",
  )
  .replace(
    originalCap,
    `
type CappedModel = CreateReactAgentGraphOptions["llm"] & { withMaxTokens(maxTokens: number): CreateReactAgentGraphOptions["llm"] };
function supportsOutputCap(llm: CreateReactAgentGraphOptions["llm"]): llm is CappedModel {
  return typeof llm !== "string" && "withMaxTokens" in llm && typeof llm.withMaxTokens === "function";
}
const withOutputCap = (llm: CreateReactAgentGraphOptions["llm"], maxTokens: number): CreateReactAgentGraphOptions["llm"] => supportsOutputCap(llm) ? llm.withMaxTokens(maxTokens) : llm;`,
  );
writeFileSync(review, reviewSource);
// Narrow facades re-export actual owning contracts, without pulling unrelated app infrastructure into this fixture.
writeFileSync(
  join(output, "ports.ts"),
  `export * from "./operator/${app}/ports/llm.port";
export * from "./operator/${app}/ports/accounts.port";
export * from "./operator/${app}/ports/ai-telemetry.port";
export * from "./operator/${app}/ports/clock.port";
export * from "./operator/${app}/ports/billing-context";
export type { GraphRunRequest } from "@operator/graph-execution-core";`,
);
writeFileSync(
  join(output, "observability.ts"),
  `export { makeLogger } from "./operator/${app}/shared/observability/server/logger";
export type { RequestContext } from "./operator/packages/node-shared/src/observability/context/types";`,
);
// Reuse the pinned host's actual evaluator as a helper, without constructing its old runner.
const runnerSource = readFileSync(
  join(operator, "packages/ai-core/src/tooling/tool-runner.ts"),
  "utf8",
);
const runnerAst = ts.createSourceFile(
  "tool-runner.ts",
  runnerSource,
  ts.ScriptTarget.Latest,
  true,
);
const policyParts = new Map();
function visitPolicy(node) {
  if (
    node.name?.text &&
    ["AuthzOutcome", "evaluateToolAuthz", "authzSafeMessage"].includes(
      node.name.text,
    )
  )
    policyParts.set(node.name.text, node.getText(runnerAst));
  ts.forEachChild(node, visitPolicy);
}
visitPolicy(runnerAst);
if (policyParts.size !== 3) throw new Error("Operator policy source drift");
writeFileSync(
  join(output, "policy.ts"),
  `import { type AuthorizationPort, type AuthzDecision, type AuthzDecisionCode, authzNodeResource, authzToolResource } from "@operator/authorization-core";
import type { BoundToolRuntime, ToolAuthzRequirement } from "@operator/ai-core";
import type { ToolAuthzPolicy, ToolAuthzDecisionRecord } from "@operator/ai-core";
import type { HostToolAuthorization } from "@cogni/langgraph-graphs/inproc";
import { getExecutionScope } from "./operator/nodes/operator/app/src/adapters/server/ai/execution-scope";
import { withRunNodeAuthorization } from "./operator/nodes/operator/app/src/adapters/server/ai/run-node-authorization";
${policyParts.get("AuthzOutcome")}
${policyParts.get("authzSafeMessage")}
export function hostPolicy(policies: ReadonlyMap<string, ToolAuthzRequirement | undefined>, authorization: AuthorizationPort | undefined, onDecision: (record: ToolAuthzDecisionRecord) => void): HostToolAuthorization {
 return async call => {
  const now = getExecutionScope();
  const actorId = now.principalId ? "agent:" + now.principalId : undefined;
  const tenantId = now.billing.billingAccountId;
  const subjectId = now.subjectUserId ? "user:" + now.subjectUserId : undefined;
  const graphId = "langgraph:probe";
  const nodeId = now.codeSubject?.nodeId ?? now.nodeId;
  const grantId = now.grantId;
  const requires = policies.get(call.toolId);
  const port = authorization ? withRunNodeAuthorization(authorization, now.principalId) : undefined;
  ${policyParts.get("evaluateToolAuthz").replace("tool: BoundToolRuntime", 'tool: Pick<BoundToolRuntime, "requires">')}
  if (policies.has(call.toolId) && requires === undefined && !port) return { decision: "allow" };
  let outcome: AuthzOutcome;
  try {
    outcome = policies.has(call.toolId) ? await evaluateToolAuthz(port, { requires }, call.toolId, call.toolCallId, call.runId) : { code: "authz_unavailable", policy: "legacy_tool", safeMessage: "Tool policy unavailable" };
  } catch { outcome = { code: "authz_unavailable", policy: requires === "node.collaborate" ? "v0_collaborate" : requires ? "openfga_node" : "legacy_tool", safeMessage: "Tool authorization unavailable" }; }
  try { onDecision({ toolName: call.toolId, toolCallId: call.toolCallId, decision: outcome.code === "authz_allowed" ? "allow" : outcome.code === "authz_denied" ? "deny" : "unavailable", code: outcome.code, policy: outcome.policy, ...(outcome.reason !== undefined ? {reason: outcome.reason} : {}), ...(actorId !== undefined ? {actorId} : {}), ...(nodeId !== undefined ? {nodeId} : {}), graphId, ...(grantId !== undefined ? {grantId} : {}) }); } catch { /* Existing host rule: audit failures never change authority. */ }
  return outcome.code === "authz_allowed" ? { decision: "allow" } : outcome.code === "authz_denied" ? { decision: "deny", code: "authz_denied" } : { decision: "unavailable", code: "authz_unavailable" };
 };
}
`,
);
// Extract the actual route's pure persistence/replay functions, not replicas of their behavior.
const route = readFileSync(
  join(operator, app, "app/api/internal/graphs/[graphId]/runs/route.ts"),
  "utf8",
);
const ast = ts.createSourceFile(
  "route.ts",
  route,
  ts.ScriptTarget.Latest,
  true,
);
const wanted = new Set([
  "boundStructuredOutput",
  "cachedRunResponse",
  "InternalGraphRunFailureCode",
  "MAX_STRUCTURED_OUTPUT_BYTES",
]);
const selections = ast.statements
  .filter(
    (n) =>
      wanted.has(n.name?.text) ||
      (ts.isVariableStatement(n) &&
        n.declarationList.declarations.some((d) =>
          wanted.has(d.name.getText(ast)),
        )),
  )
  .map((n) => n.getText(ast));
if (selections.length !== 4) throw new Error("route helper source drift");
writeFileSync(
  join(output, "route.ts"),
  `import type { InternalGraphRunOutput } from "./operator/packages/node-contracts/src/graphs.run.internal.v1.contract";\n${selections.join("\n")}`,
);
mkdirSync(join(output, "operator/packages/node-contracts/src"), {
  recursive: true,
});
writeFileSync(
  join(
    output,
    "operator/packages/node-contracts/src/graphs.run.internal.v1.contract.ts",
  ),
  readFileSync(
    join(
      operator,
      "packages/node-contracts/src/graphs.run.internal.v1.contract.ts",
    ),
    "utf8",
  ).replaceAll('"@cogni/ai-core"', '"@operator/ai-core"'),
);
paths["@cogni/ai-core"] = ["beacon-core/index.ts"];
cpSync(join(beacon, "packages/ai-core/src"), join(output, "beacon-core"), {
  recursive: true,
});
writeFileSync(
  join(output, "operator-graphs-base.ts"),
  'export * from "./operator/packages/langgraph-graphs/src/catalog";\nexport * from "./operator/packages/langgraph-graphs/src/graphs/index";',
);
paths["@operator/langgraph-graphs"] = ["operator-graphs-base.ts"];
writeFileSync(
  join(output, "operator-core.ts"),
  'export * from "@operator/ai-core";\nexport * from "./operator/packages/node-core/src/types/billing";',
);
paths["@operator/node-core"] = ["operator-core.ts"];
paths["@/ports"] = ["ports.ts"];
paths["@/shared/observability"] = ["observability.ts"];
paths["@/*"] = [`operator/${app}/*`];
for (const [name, file] of [
  ["grants.ts", "grants.ts"],
  ["operator.ts", "operator.ts"],
  ["beacon.ts", "beacon.ts"],
  ["operator-sources.ts", "operator-sources.ts"],
])
  cpSync(join(pkg, "tests/packed-consumer", name), join(output, file));
prepareHostSources(operator, output);
// Beacon's actual account-target runtime is retained verbatim in an exported scratch helper.
cpSync(join(beacon, "packages/ai-tools/src"), join(output, "beacon-tools"), {
  recursive: true,
});
function beaconZod(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) beaconZod(file);
    else if (entry.name.endsWith(".ts"))
      writeFileSync(
        file,
        readFileSync(file, "utf8").replaceAll('"zod"', '"zod/v3"'),
      );
  }
}
beaconZod(join(output, "beacon-tools"));
// Narrow the pinned union of Zod 3/4 before its Zod-3-only JSON schema compiler.
// This adds a checked boundary in scratch; it preserves the actual schemas and runtime adapter.
const beaconSchema = join(output, "beacon-tools/schema.ts");
writeFileSync(
  beaconSchema,
  readFileSync(beaconSchema, "utf8")
    .replace(
      "import type { ToolSpec }",
      'import { z } from "zod/v3";\nimport type { ToolSpec }',
    )
    .replace(
      "  const rawSchema = zodToJsonSchema(contract.inputSchema, {",
      '  if (!(contract.inputSchema instanceof z.ZodType)) throw new Error("beacon_schema_invalid");\n  const rawSchema = zodToJsonSchema(contract.inputSchema, {',
    ),
);

const bp = readFileSync(
  join(beacon, "app/src/adapters/server/ai/langgraph/inproc.provider.ts"),
  "utf8",
);
const marker = "const accountBoundRuntimes = Object.fromEntries(";
const begin = bp.indexOf(marker);
const end = bp.indexOf("\n      const guarded =", begin);
if (begin < 0 || end < 0) throw new Error("Beacon account binding drift");
writeFileSync(
  join(output, "beacon-owner.ts"),
  `import type { BoundToolRuntime } from "@cogni/langgraph-graphs/inproc";
import type { InProcProviderDeps } from "@cogni/langgraph-graphs/inproc";
import { ToolAuthorityError, type GuardScope, type GuardDeps } from "@cogni/agent-grants";
type Runtime = NonNullable<ReturnType<InProcProviderDeps["tools"]["getBoundTool"]>>;
export function bindAccount(nativeRuntimes: Record<string, Runtime>, requiresById: Record<string, {kind: string; scope: string}>, accountId: string | undefined, runScope: {subjectUserId?: string}, guardDeps: Pick<GuardDeps, "withStore" | "onDecision" | "onTerminalDenial">, guardScope: GuardScope & {payer: string}, runId: string) {
${bp.slice(begin, end).replaceAll("BoundToolRuntime[", "Runtime[")}
return accountBoundRuntimes;
}`.replace(
    'import type { BoundToolRuntime } from "@cogni/langgraph-graphs/inproc";\n',
    "",
  ),
);
writeFileSync(
  join(output, "tsconfig.json"),
  JSON.stringify(
    {
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "bundler",
        strict: true,
        noUncheckedIndexedAccess: true,
        skipLibCheck: false,
        noEmit: true,
        esModuleInterop: true,
        resolveJsonModule: true,
        types: ["node"],
        baseUrl: ".",
        paths,
      },
      files: ["operator.ts", "beacon.ts", "operator-sources.ts"],
    },
    null,
    2,
  ),
);
run("npx", ["tsc", "-p", "tsconfig.json"]);
console.log(
  run("npx", ["tsx", "--tsconfig", "tsconfig.json", "operator.ts"]).trim(),
);
console.log(
  run("npx", ["tsx", "--tsconfig", "tsconfig.json", "beacon.ts"]).trim(),
);
console.log(
  run("npx", [
    "tsx",
    "--tsconfig",
    "tsconfig.json",
    "operator-sources.ts",
  ]).trim(),
);
console.log(
  `packed public declarations/imports and pinned host fixtures passed: ${output}`,
);
