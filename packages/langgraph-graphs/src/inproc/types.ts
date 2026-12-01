// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/langgraph-graphs/inproc/types`
 * Purpose: Type definitions for InProc graph execution.
 * Scope: Package-owned types for runner interface. Does NOT import from src/.
 * Invariants:
 *   - PACKAGES_NO_SRC_IMPORTS: No imports from src/**
 *   - Single queue pattern: runner creates queue, passes emit to caller's factory
 *   - LANGCHAIN_ALIGNED: Graph types aligned with graphs/types.ts
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/graph-execution-invariants
 * @public
 */

import type {
  AiEvent,
  AiExecutionErrorCode,
  ToolExecFn,
  ToolSpec,
} from "@cogni/ai-core";
import type { ToolContract } from "@cogni/ai-tools";
import type { BaseCheckpointSaver, BaseStore } from "@langchain/langgraph";
// Import shared graph types from graphs/types.ts (single source of truth)
import type {
  CompiledAgentGraph,
  CreateReactAgentGraphOptions,
} from "../graphs/types";
import type { RunTaint } from "../graphs/run-taint";
import type {
  CompletionFn,
  CompletionResult,
  ToolCall,
} from "../runtime/cogni/completion-adapter";
import type { Message } from "../runtime/core/message-converters";

// Re-export for convenience
export type { CompletionFn, CompletionResult, Message, ToolCall };

// ─────────────────────────────────────────────────────────────────────────────
// Graph Factory Types (aliased from graphs/types.ts)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Options passed to graph factory functions.
 * Alias to shared CreateReactAgentGraphOptions.
 */
export type CreateGraphOptions = CreateReactAgentGraphOptions;

/**
 * Minimal structural interface for compiled graphs.
 * Alias to shared InvokableGraph with message-based I/O.
 * Extended output allows `structuredResponse` when responseFormat is used.
 */
export type CompiledGraph = CompiledAgentGraph;

/**
 * Graph factory function signature.
 * Used by LangGraphInProcProvider to create graphs from catalog entries.
 *
 * Each graph type exports a factory matching this signature:
 * - createCogniGraph: Creates the shared Cogni harness graph
 * - createWorkPrioritizerGraph: Creates the scheduled scoring program
 */
export type CreateGraphFn = ((opts: CreateGraphOptions) => CompiledGraph) & {
  readonly tierModelIds?: Readonly<Record<string, string>>;
  readonly createRunHooks?: (context: {
    program?: CreateGraphOptions["program"];
    origin?: string;
    /** A caller is waiting on this run (chat), not a scheduled tick or a webhook. Hooks word their reports for it. */
    interactive?: boolean;
    /** The run's one taint flag. Absent outside the provider; the hooks then keep their own. */
    taint?: RunTaint;
  }) => {
    graphOptions?: Pick<CreateGraphOptions, "programState">;
    observeTool?: (
      name: string,
      args: unknown,
      result: { ok: boolean; value?: unknown; errorCode?: string },
      toolCallId?: string,
    ) => void;
    onSkillReadFailure?: () => void;
    /** Bounded program verification; the host permits only registered read-only tools. */
    verifyEffects?: (readTool: ToolExecFn) => Promise<void>;
    /** Program-owned completion text derived from actual observations, before final emission. */
    projectAnswer?: (answer: string) => string;
    projectOutput?: (answer: string) => Record<string, unknown> | undefined;
    /** Ends a run that hit the step budget with a program-owned report; undefined keeps the error. */
    projectStepBudget?: () =>
      | { answer: string; output: Record<string, unknown> }
      | undefined;
  };
};

// Re-export canonical types from ai-core (per TOOL_EXEC_TYPES_IN_AI_CORE)
export type { ToolExecFn, ToolExecResult } from "@cogni/ai-core";

/**
 * Graph request (subset of GraphRunRequest, no src imports).
 */
export interface InProcGraphRequest {
  readonly runId: string;
  readonly messages: readonly Message[];
  readonly abortSignal?: AbortSignal;
  readonly traceId?: string;
  readonly ingressRequestId?: string;
  /**
   * RunnableConfig.configurable passed to graph.invoke().
   * Per UNIFIED_INVOKE_SIGNATURE: same shape for server and inproc.
   * - model: required for CogniCompletionAdapter (reads via configurable.model)
   * - toolIds: required for TOOLS_DENY_BY_DEFAULT
   * Provider is responsible for populating this from GraphRunConfig.
   */
  readonly configurable: {
    readonly model: string;
    readonly toolIds?: readonly string[];
    readonly actorId?: string;
    readonly tenantId?: string;
    readonly subjectId?: string;
    readonly graphId?: string;
    /**
     * Execution grant of a scheduled (grant-backed) run. Absent for API/chat runs; threaded into
     * tool authz audit.
     */
    readonly grantId?: string;
  };
}

/**
 * Options for createInProcGraphRunner.
 * Runner creates queue internally, passes emit to createToolExecFn.
 * Generic TTool allows src/ to specify LlmToolDefinition while package defaults to unknown.
 */
export interface InProcRunnerOptions<TTool = unknown> {
  readonly program?: CreateReactAgentGraphOptions["program"];
  readonly trustedActorId?: string;
  readonly trustedProgramId?: string;
  /** A caller is waiting on this run. Passed to the program's run hooks so a step-budget report speaks to the user. */
  readonly interactive?: boolean;
  /** The run's one taint flag (web text seen). Passed to the program's run hooks so their guards read the provider's flag. */
  readonly taint?: RunTaint;
  readonly sourceContext?: CreateReactAgentGraphOptions["sourceContext"];
  /** Graph factory from catalog - creates compiled graph with LLM and tools */
  readonly createGraph: CreateGraphFn;

  /** Per-LLM-call completion function (called N times in agentic loop) */
  readonly completionFn: CompletionFn<TTool>;

  /**
   * Factory that receives emit callback and returns ToolExecFn.
   * Caller wires toolRunner.emit to the emit callback.
   * This ensures tool events flow to the same queue as LLM events.
   */
  readonly createToolExecFn: (emit: (e: AiEvent) => void) => ToolExecFn;

  /** Tool contracts for LangChain tool wrapping */
  readonly toolContracts: ReadonlyArray<
    ToolContract<string, unknown, unknown, unknown>
  >;

  /**
   * MCP tool specs (JSON Schema based) to expose to the LLM.
   * These are wrapped as LangChain tools that delegate to toolExecFn,
   * flowing through the same toolRunner pipeline as native tools.
   */
  readonly mcpToolSpecs?: readonly ToolSpec[];

  /** Graph execution request */
  readonly request: InProcGraphRequest;

  /**
   * Optional structured output format passed to graph factory.
   * When set, graph uses LangGraph's responseFormat for parsed JSON output.
   */
  readonly responseFormat?: {
    readonly prompt?: string;
    readonly schema: unknown;
  };

  /**
   * Optional system prompt passed to graph factory.
   * Used by mission-engine graphs where the prompt is catalog-driven, not hardcoded.
   */
  readonly systemPrompt?: string;

  /**
   * Optional persistence foundation (langgraph-persistence). Injected by the host so the engine
   * compiles with a checkpointer (per-run/thread state) and a Store (cross-thread working memory).
   * Absent ⇒ the runner uses an in-process dev `MemorySaver`/`InMemoryStore` (lost on restart).
   * A host may inject provisioned Postgres implementations; setup requires separate authorization.
   */
  readonly persistence?: {
    readonly checkpointer?: BaseCheckpointSaver;
    readonly store?: BaseStore;
  };
}

/**
 * Graph execution result.
 */
export interface GraphResult {
  readonly ok: boolean;
  readonly usage?: {
    readonly promptTokens: number;
    readonly completionTokens: number;
  };
  readonly finishReason?: string;
  readonly error?: AiExecutionErrorCode;
  /**
   * Error message for logging/debugging at adapter boundary.
   * Only populated on failure (ok: false). Not sent to clients.
   */
  readonly errorMessage?: string;
  /** Final assistant response content (for trace output) */
  readonly content?: string;
  /** Parsed structured output (when graph uses responseFormat) */
  readonly structuredOutput?: Record<string, unknown>;
}
