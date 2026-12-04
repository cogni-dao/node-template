// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { TerminalDenial, ToolRequires } from "@cogni/agent-grants";
/**
 * Module: `@cogni/langgraph-graphs/inproc/provider/host-boundary`
 * Purpose: Validate source outcomes, qualified shared requirements and bounded terminal receipts.
 * Scope: Pure projections; no host policy lookup, authority store or I/O.
 * Invariants: BOUNDED_SOURCE_CODES, QUALIFIED_REQUIREMENTS_ONLY, RECEIPT_MATCHES_INVOKED_TOOL
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/inproc-provider-package-design
 * @internal
 */
import { isAiExecutionErrorCode, type ToolExecResult } from "@cogni/ai-core";
import type { GraphResult } from "../types";
import type {
  HostCompletionCode,
  RemoteSourceCode,
  SourceContext,
  SourceContextFailure,
} from "./types";

export type ProviderDenial = TerminalDenial & {
  readonly scope?: string | null;
  readonly auditCode?: string;
};

export function qualifiedRequires(value: ToolRequires): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof value.scope === "string" &&
    value.scope.trim().length > 0 &&
    value.scope.length <= 1024 &&
    (value.kind === "node" || value.kind === "own" || value.kind === "account") &&
    (value.subject === "member" || value.subject === "admin")
  );
}

class SourceFailure extends Error {
  constructor(readonly code: RemoteSourceCode) {
    super("source_context_failure");
  }
}
export function resolveSource(value: SourceContext | SourceContextFailure): SourceContext {
  if (typeof value !== "object" || value === null) throw new Error("source_context_invalid");
  if ("kind" in value) {
    if (
      value.kind === "source_context_failure" &&
      Object.keys(value).length === 2 &&
      (value.code === "remote_access_requested" ||
        value.code === "remote_policy_denied" ||
        value.code === "remote_unavailable")
    ) {
      throw new SourceFailure(value.code);
    }
    throw new Error("source_context_failure_invalid");
  }
  if (
    "code" in value ||
    typeof value.nodeId !== "string" ||
    !value.nodeId.trim() ||
    (value.origin !== undefined && typeof value.origin !== "string") ||
    (value.architect !== undefined &&
      (typeof value.architect.id !== "string" ||
        typeof value.architect.content !== "string" ||
        typeof value.architect.sourceRef !== "string")) ||
    (value.mission !== undefined &&
      (typeof value.mission.content !== "string" ||
        typeof value.mission.sourceRef !== "string" ||
        (value.mission.buildSha !== null && typeof value.mission.buildSha !== "string"))) ||
    (value.governingIndex !== undefined &&
      (!Array.isArray(value.governingIndex) ||
        value.governingIndex.some(
          (row) =>
            !row ||
            typeof row.id !== "string" ||
            typeof row.domain !== "string" ||
            typeof row.entryType !== "string" ||
            typeof row.useWhen !== "string",
        )))
  ) {
    throw new Error("source_context_invalid");
  }
  return value;
}
export function setupCode(error: unknown) {
  if (error instanceof SourceFailure) return error.code;
  if (error instanceof Error && error.name === "AbortError") return "aborted";
  if (
    error instanceof Error &&
    error.name === "AiExecutionError" &&
    "code" in error &&
    isAiExecutionErrorCode(error.code)
  )
    return error.code;
  return "internal";
}

/** The runner already bounds receipts; independently verify the authority subset and invoked tool. */
export function productDenial(
  result: ToolExecResult<unknown>,
  tool: string,
): ProviderDenial | undefined {
  if (result.ok || !result.receipt) return;
  const r = result.receipt;
  if (
    (r.code !== "policy_denied" && r.code !== "authz_unavailable") ||
    r.retryable !== false ||
    typeof r.lookup !== "object" ||
    r.lookup === null ||
    r.lookup.tool !== tool ||
    !(r.lookup.scope === null || typeof r.lookup.scope === "string")
  )
    return;
  const entries = Object.entries(r.lookup);
  if (
    entries.length > 10 ||
    entries.some(
      ([key, value]) =>
        !/^[a-zA-Z0-9_]{1,100}$/.test(key) ||
        (value !== null && (typeof value !== "string" || value.length > 1024)),
    )
  )
    return;
  return {
    tool,
    scope: r.lookup.scope,
    code: r.code,
    reason: "product_authority_refused",
  };
}

export function denialResult(
  denial: ProviderDenial,
  usage?: GraphResult["usage"],
): GraphResult<HostCompletionCode> {
  const receipt = {
    code: denial.code,
    retryable: false,
    lookup: { tool: denial.tool.slice(0, 1024), scope: denial.scope?.slice(0, 1024) ?? null },
  };
  const message =
    denial.code === "authz_unavailable"
      ? "I can't check my permissions right now, so I stopped. Try again later."
      : "I don't have permission to do that on this node, so I stopped. Ask a node admin to allow it.";
  const output = { message, receipt };
  return {
    ok: true,
    finishReason: "stop",
    content: JSON.stringify(output),
    structuredOutput: output,
    ...(usage !== undefined ? { usage } : {}),
  };
}
