// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/ai/secret-probe`
 * Purpose: Node-local probe tool and graph that prove secret tool arguments never reach logs, traces or history (task.0093),
 *   plus a web-search probe graph that proves the node-owned Tavily key through a real run (task.0201).
 * Scope: One read_only tool that declares `secretArgs`, and one graph that offers only it. Not published, not advertised
 *   by agent discovery: it is executable by graph id (`langgraph:secret-probe`) for candidate validation only.
 * Invariants:
 *   - PROBE_IS_READ_ONLY: no principal, no scope, no write; the graph lock is the only lock
 *   - PROBE_OUTPUT_IS_NOT_THE_SECRET: output is `{ ok, length }`; the value never leaves exec
 *   - NODE_LOCAL: lives beside the composition root; a node that does not copy it has no probe
 * Side-effects: none
 * Links: packages/ai-tools/src/runtime-adapter.ts (scrub), inproc.provider.ts (run-scoped model-call mask)
 */

import {
  type CatalogBoundTool,
  type ToolContract,
  type ToolImplementation,
  WEB_SEARCH_NAME,
} from "@cogni/ai-tools";
import {
  type LangGraphCatalog,
  NODE_LANGGRAPH_CATALOG,
} from "@cogni/langgraph-graphs";
import { z } from "zod";

import type { AgentRoutes } from "@cogni/agent-grants";

import { containerStewardHost, createStewardTools, STEWARD_CATALOG, STEWARD_NO_ROUTE_TWIN } from "./node-ai-steward";

export const SECRET_PROBE_NAME = "node__secret_probe" as const;
export const SECRET_PROBE_GRAPH_NAME = "secret-probe" as const;
export const WEB_SEARCH_PROBE_GRAPH_NAME = "web-search-probe" as const;

const InputSchema = z.object({
  secret: z.string().min(1).describe("The test string to send. It is never shown back."),
});
const OutputSchema = z.object({
  ok: z.boolean(),
  length: z.number(),
});
type ProbeInput = z.infer<typeof InputSchema>;
type ProbeOutput = z.infer<typeof OutputSchema>;

export const secretProbeContract: ToolContract<
  typeof SECRET_PROBE_NAME,
  ProbeInput,
  ProbeOutput,
  ProbeOutput
> = {
  name: SECRET_PROBE_NAME,
  description:
    "Probe tool for secret-argument handling. Send the test string you were given in `secret`; the tool reports only that it arrived and how long it was.",
  effect: "read_only",
  secretArgs: ["secret"],
  inputSchema: InputSchema,
  outputSchema: OutputSchema,
  redact: (output) => ({ ok: output.ok, length: output.length }),
  allowlist: ["ok", "length"],
};

export const secretProbeImplementation: ToolImplementation<ProbeInput, ProbeOutput> = {
  execute: async ({ secret }) => ({ ok: true, length: secret.length }),
};

export const secretProbeBoundTool: CatalogBoundTool = {
  contract: secretProbeContract as unknown as CatalogBoundTool["contract"],
  implementation: secretProbeImplementation as unknown as CatalogBoundTool["implementation"],
};

/** The node AI steward tools (task.0142): they read the container's services when they run. */
const STEWARD_TOOLS = createStewardTools(containerStewardHost);

/** Tools this node adds to the shared bundle. */
export const NODE_LOCAL_TOOL_BUNDLE: readonly CatalogBoundTool[] = [secretProbeBoundTool, ...STEWARD_TOOLS];

/** Route additions for the node-local tools: the steward's two admin write tools have no route twin (SAME_DOOR exemption). */
export const NODE_LOCAL_ROUTES: AgentRoutes = { noRouteTwin: STEWARD_NO_ROUTE_TWIN };

/** Bindings the tool source needs for `NODE_LOCAL_TOOL_BUNDLE`. */
export const NODE_LOCAL_TOOL_BINDINGS: Readonly<Record<string, ToolImplementation<unknown, unknown>>> = {
  [SECRET_PROBE_NAME]: secretProbeImplementation as ToolImplementation<unknown, unknown>,
  ...Object.fromEntries(STEWARD_TOOLS.map((tool) => [tool.contract.name, tool.implementation as ToolImplementation<unknown, unknown>])),
};

/**
 * Delivery of the canary: the user message lists the canary in numbered parts, never whole. The model joins the parts in
 * order with a hyphen and passes the joined string as `secret`, so the literal canary is never in user text, the saved
 * user message or the app's root trace input. Only the model's own tool call (scrubbed by the adapter, masked at the
 * gateway) ever holds it.
 */
export const SECRET_PROBE_JOIN = "-";
export function secretProbeUserMessage(parts: readonly string[]): string {
  return `Parts of the test string, in order:\n${parts.map((p, i) => `${i + 1}. ${p}`).join("\n")}`;
}

const PROBE_PROMPT = `You are a test harness. The user lists numbered parts of a test string. Join the parts in order, separated by a single hyphen "${SECRET_PROBE_JOIN}", into one string. Call the probe tool exactly once with that joined string as \`secret\`, then reply with one short sentence saying whether it arrived and its length. Never write the joined string in your reply. Do not call the tool again.`;

const WEB_SEARCH_PROBE_PROMPT = `You are a test harness. Call the web search tool exactly once with the user's message as \`query\` and \`maxResults\` 3. Then reply with one line per result: its title and URL, exactly as returned. If the tool fails, reply with its error code only. Do not call the tool again.`;

/**
 * Graphs this node adds to the shared catalog. The mission factory is the plain prompt-driven agent when no `program` is
 * declared, so this entry uses it without one.
 */
export const NODE_LOCAL_CATALOG: LangGraphCatalog = {
  /** The node AI's admin acts (task.0142): run by the repo-spec STEWARD charter. Its tools are node-local (`NODE_LOCAL_TOOL_BUNDLE` above). */
  ...STEWARD_CATALOG,
  [SECRET_PROBE_GRAPH_NAME]: {
    displayName: "Secret probe",
    description: "Candidate-validation harness for secret tool arguments. Not advertised.",
    listed: false,
    toolIds: [SECRET_PROBE_NAME],
    graphFactory: NODE_LANGGRAPH_CATALOG["work-prioritizer"].graphFactory,
    systemPrompt: PROBE_PROMPT,
  },
  /** Proves the node-owned Tavily key end to end through a real model run (task.0201). */
  [WEB_SEARCH_PROBE_GRAPH_NAME]: {
    displayName: "Web search probe",
    description: "Candidate-validation harness for node web search. Not advertised.",
    listed: false,
    toolIds: [WEB_SEARCH_NAME],
    graphFactory: NODE_LANGGRAPH_CATALOG["work-prioritizer"].graphFactory,
    systemPrompt: WEB_SEARCH_PROBE_PROMPT,
  },
};
