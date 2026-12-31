import { calculatorShape } from "@cogni-dao/metrics";
import { displayFits, KpiBindingsSchema, StoredMetricSpecSchema } from "@cogni-dao/metrics/contracts";
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/api/v1/knowledge/contributions/_handlers`
 * Purpose: HTTP handlers for the external-agent knowledge contribution surface.
 *   Pulls the framework-agnostic ContributionService from the container, maps
 *   SessionUser → Principal, and translates typed service errors to HTTP statuses.
 * Scope: Operator-side wiring only. Mirrors poly's identical handler set.
 * Invariants: VALIDATE_IO, AUTH_VIA_GETSESSIONUSER, ONE_ADMIN_CHECK (any credential),
 *   MERGE_IS_NODE_ADMIN (bug.0044, subsumes story.5101 GOAL_CHANGE_IS_NODE_ADMIN): every first
 *   merge, and a close of another principal's contribution, requires node admin — enforced in
 *   ContributionService (merge also gates raw diff ids at the head); mapped here to 403
 *   `authz_denied` / 503 `authz_unavailable`.
 * Side-effects: IO (HTTP response, Doltgres read/write via container service)
 * Links: https://node-template.cognidao.org/knowledge/knowledge-contribution-flow, packages/knowledge-store
 * @internal
 */

import {
  CitationTargetNotFoundError,
  CitationTypeMismatchError,
  ConfidencePolicyError,
  ContributionConflictError,
  ContributionForbiddenError,
  ContributionNotFoundError,
  ContributionQuotaError,
  ContributionStateError,
  DomainNotRegisteredError,
  EmptyKnowledgePatchError,
  HypothesisMissingEvaluateAtError,
  KnowledgeBusyError,
  KnowledgeGateError,
  KnowledgeWriteConflictError,
  KnowledgeWriteOutcomeUnknownError,
  KnowledgeWriteScopeRequiredError,
  NodeAdminRequiredError,
  type PrincipalAuthSource,
  sessionUserToPrincipal
} from "@cogni/knowledge-store";
import {
  ContributionAppendCommitRequestSchema,
  ContributionCloseRequestSchema,
  ContributionDiffResponseSchema,
  ContributionMergeRequestSchema,
  ContributionsCreateRequestSchema,
  ContributionsListQuerySchema,
  confidenceGuideHint,
} from "@cogni/node-contracts";
import type { SessionUser } from "@cogni/node-shared";
import { NextResponse } from "next/server";

import { getContainer } from "@/bootstrap/container";
import { EVENT_NAMES } from "@/shared/observability";

function service() {
  const svc = getContainer().knowledgeContributionService;
  if (!svc) {
    return null;
  }
  return svc;
}

/**
 * Detect whether the request resolved via Bearer agent token vs NextAuth cookie.
 * `wrapRouteHandlerWithLogging` resolves both paths to a `SessionUser`; this
 * inspection records the auth source for principal attribution only.
 * Merge/close authority comes from RBAC (`ONE_ADMIN_CHECK`) regardless of kind.
 */
function authSource(request: Request): PrincipalAuthSource {
  const authz = request.headers.get("authorization") ?? "";
  return authz.toLowerCase().startsWith("bearer ") ? "bearer" : "session";
}

function mapError(e: unknown): NextResponse {
  if (e instanceof KnowledgeWriteOutcomeUnknownError)
    return NextResponse.json(
      {
        error: e.message,
        errorCode: e.code,
        retryable: false,
        operationId: e.operationId,
        branch: e.branch,
        commitHash: e.commitHash ?? null,
      },
      { status: 409 }
    );
  if (e instanceof KnowledgeWriteScopeRequiredError)
    return NextResponse.json(
      {
        error: e.message,
        errorCode: "knowledge_write_scope_required",
        retryable: false,
      },
      { status: 500 }
    );
  if (e instanceof KnowledgeWriteConflictError)
    return NextResponse.json(
      {
        error: e.message,
        errorCode: e.receipt.code,
        retryable: false,
        entryId: e.entryId,
      },
      { status: 409 }
    );
  // Admission control refused, reserved, or lock-contended: nothing was
  // applied, so this is retryable capacity pressure, never a client conflict.
  // 409 here would tell an agent its write was rejected on the merits.
  if (e instanceof KnowledgeBusyError) {
    const busyReason =
      "reason" in e && typeof e.reason === "string" ? e.reason : undefined;
    return NextResponse.json(
      {
        error: e.message,
        code: e.code,
        ...(busyReason ? { reason: busyReason } : {}),
        retryable: true,
      },
      { status: 503, headers: { "Retry-After": "3" } }
    );
  }
  if (e instanceof ContributionForbiddenError)
    return NextResponse.json({ error: e.message }, { status: 403 });
  if (e instanceof ContributionNotFoundError)
    return NextResponse.json({ error: e.message }, { status: 404 });
  if (e instanceof ContributionStateError)
    return NextResponse.json(
      { error: e.message, code: "CONTRIBUTION_INVALID_STATE" },
      { status: 409 }
    );
  if (e instanceof ContributionConflictError)
    return NextResponse.json(
      { error: e.message, code: e.code ?? "CONTRIBUTION_MERGE_CONFLICT" },
      { status: 409 }
    );
  if (e instanceof ContributionQuotaError)
    return NextResponse.json({ error: e.message }, { status: 429 });
  if (e instanceof DomainNotRegisteredError)
    return NextResponse.json({ error: e.message }, { status: 400 });
  // MERGE_IS_NODE_ADMIN — the service refused a merge, or a close of another's
  // inbox, before any side effect: 403 authz_denied, or 503 authz_unavailable when no
  // node-admin authority is wired.
  if (e instanceof NodeAdminRequiredError)
    return NextResponse.json(
      { error: e.message, errorCode: e.errorCode, action: e.action },
      { status: e.status }
    );
  // HYPOTHESIS_HAS_EVALUATE_AT — a hypothesis or goal write without evaluateAt.
  if (e instanceof HypothesisMissingEvaluateAtError)
    return NextResponse.json({ error: e.message }, { status: 400 });
  if (e instanceof EmptyKnowledgePatchError)
    return NextResponse.json({ error: e.message }, { status: 400 });
  if (e instanceof ConfidencePolicyError)
    return NextResponse.json({ error: e.message }, { status: 400 });
  // A cite/EDO edit whose target resolves on neither the branch nor main, or
  // whose edge type doesn't match the cited entry_type, is a client error.
  // Never a 500 (bug.5024). The cross-plane (main or branch) resolution lives in
  // the adapter; these map the genuinely-absent / mistyped cases to typed 4xx.
  if (e instanceof CitationTargetNotFoundError)
    return NextResponse.json(
      { error: e.message, code: "cited_not_found" },
      { status: 404 }
    );
  if (e instanceof CitationTypeMismatchError)
    return NextResponse.json(
      { error: e.message, code: "edge_type_mismatch" },
      { status: 400 }
    );
  if (e instanceof KnowledgeGateError)
    return NextResponse.json(
      {
        error: "knowledge gate rejected write",
        code: "knowledge_gate_failed",
        issues: e.errors,
      },
      { status: 400 }
    );
  throw e;
}

export async function handleCreate(
  request: Request,
  sessionUser: SessionUser | null
): Promise<NextResponse> {
  if (!sessionUser)
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const svc = service();
  if (!svc)
    return NextResponse.json(
      { error: "knowledge contribution service not configured" },
      { status: 503 }
    );

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const parsed = ContributionsCreateRequestSchema.safeParse(body);
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid input", issues: parsed.error.issues },
      { status: 400 }
    );

  for (const edit of parsed.data.edits) {
    if (edit.op !== "insert" && edit.op !== "update") continue;
    const entry = edit.entry;
    if (entry.metricSpec != null) {
      const invalid = validateMetricSpec(entry.metricSpec, entry.id ?? ("targetRowId" in edit ? edit.targetRowId : "metric"), entry.title);
      if (invalid) return invalid;
    }
    if (entry.kpiBindings != null && !KpiBindingsSchema.safeParse(entry.kpiBindings).success) return NextResponse.json({ error: "invalid KPI bindings" }, { status: 400 });
    if (entry.entryType === "hypothesis" && Array.isArray(entry.kpiBindings) && entry.kpiBindings.length && !entry.kpiBindings.every(binding => binding.evaluationAt && binding.baselineObservationId)) return NextResponse.json({ error: "hypothesis KPI bindings require a fixed evaluation and baseline observation" }, { status: 422 });
  }
  const principal = sessionUserToPrincipal(sessionUser, authSource(request));
  const createBody = {
    message: parsed.data.message,
    edits: parsed.data.edits,
    ...(parsed.data.idempotencyKey
      ? { idempotencyKey: parsed.data.idempotencyKey }
      : {}),
  };
  try {
    const { writtenRows, ...record } = await svc.create({
      principal,
      body: createBody,
    });
    return NextResponse.json(
      {
        ...record,
        confidenceGuide: confidenceGuideHint(writtenRows),
      },
      { status: 201 }
    );
  } catch (e) {
    return mapError(e);
  }
}

export async function handleList(
  request: Request,
  sessionUser: SessionUser | null
): Promise<NextResponse> {
  if (!sessionUser)
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const svc = service();
  if (!svc)
    return NextResponse.json(
      { error: "knowledge contribution service not configured" },
      { status: 503 }
    );

  const url = new URL(request.url);
  const stateParam = url.searchParams.get("state");
  const principalIdParam = url.searchParams.get("principalId");
  const limitParam = url.searchParams.get("limit");

  const parsed = ContributionsListQuerySchema.safeParse({
    state: stateParam ?? undefined,
    principalId: principalIdParam ?? undefined,
    limit: limitParam ? Number(limitParam) : undefined,
  });
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid query", issues: parsed.error.issues },
      { status: 400 }
    );

  const principal = sessionUserToPrincipal(sessionUser, authSource(request));
  const query = {
    state: parsed.data.state,
    limit: parsed.data.limit,
    ...(parsed.data.principalId
      ? { principalId: parsed.data.principalId }
      : {}),
  };
  try {
    const records = await svc.list({ principal, query });
    return NextResponse.json({ contributions: records });
  } catch (e) {
    return mapError(e);
  }
}

export async function handleGetById(
  contributionId: string,
  sessionUser: SessionUser | null
): Promise<NextResponse> {
  if (!sessionUser)
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const svc = service();
  if (!svc)
    return NextResponse.json(
      { error: "knowledge contribution service not configured" },
      { status: 503 }
    );

  try {
    const record = await svc.getById(contributionId);
    if (!record)
      return NextResponse.json(
        { error: `contribution not found: ${contributionId}` },
        { status: 404 }
      );
    return NextResponse.json(record);
  } catch (e) {
    return mapError(e);
  }
}

export async function handleAppendCommit(
  request: Request,
  contributionId: string,
  sessionUser: SessionUser | null
): Promise<NextResponse> {
  if (!sessionUser)
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const svc = service();
  if (!svc)
    return NextResponse.json(
      { error: "knowledge contribution service not configured" },
      { status: 503 }
    );

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const parsed = ContributionAppendCommitRequestSchema.safeParse(body);
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid input", issues: parsed.error.issues },
      { status: 400 }
    );

  for (const edit of parsed.data.edits) {
    if (edit.op !== "insert" && edit.op !== "update") continue;
    const entry = edit.entry;
    if (entry.metricSpec != null) {
      const invalid = validateMetricSpec(entry.metricSpec, entry.id ?? ("targetRowId" in edit ? edit.targetRowId : "metric"), entry.title);
      if (invalid) return invalid;
    }
    if (entry.kpiBindings != null && !KpiBindingsSchema.safeParse(entry.kpiBindings).success) return NextResponse.json({ error: "invalid KPI bindings" }, { status: 400 });
    if (entry.entryType === "hypothesis" && Array.isArray(entry.kpiBindings) && entry.kpiBindings.length && !entry.kpiBindings.every(binding => binding.evaluationAt && binding.baselineObservationId)) return NextResponse.json({ error: "hypothesis KPI bindings require a fixed evaluation and baseline observation" }, { status: 422 });
  }
  const principal = sessionUserToPrincipal(sessionUser, authSource(request));
  try {
    const { writtenRows, ...commit } = await svc.appendCommit({
      principal,
      contributionId,
      body: parsed.data,
    });
    return NextResponse.json(
      {
        ...commit,
        confidenceGuide: confidenceGuideHint(writtenRows),
      },
      { status: 201 }
    );
  } catch (e) {
    return mapError(e);
  }
}

export async function handleListCommits(
  contributionId: string,
  sessionUser: SessionUser | null
): Promise<NextResponse> {
  if (!sessionUser)
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const svc = service();
  if (!svc)
    return NextResponse.json(
      { error: "knowledge contribution service not configured" },
      { status: 503 }
    );

  try {
    const record = await svc.getById(contributionId);
    if (!record)
      return NextResponse.json(
        { error: `contribution not found: ${contributionId}` },
        { status: 404 }
      );
    const commits = await svc.listCommits(contributionId);
    return NextResponse.json({ contributionId, commits });
  } catch (e) {
    return mapError(e);
  }
}

export interface DiffParityLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
}

export async function handleDiff(
  contributionId: string,
  sessionUser: SessionUser | null,
  log?: DiffParityLogger
): Promise<NextResponse> {
  if (!sessionUser)
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const svc = service();
  if (!svc)
    return NextResponse.json(
      { error: "knowledge contribution service not configured" },
      { status: 503 }
    );

  const parityLog = log ?? getContainer().log;
  try {
    const record = await svc.getById(contributionId);
    if (!record)
      return NextResponse.json(
        { error: `contribution not found: ${contributionId}` },
        { status: 404 }
      );
    const [entries, citations] = await Promise.all([
      svc.diff(contributionId),
      svc.diffCitations(contributionId),
    ]);
    let parity: Awaited<ReturnType<typeof svc.diffParity>> | undefined;
    if (typeof svc.diffParity === "function") {
      try {
        parity = await svc.diffParity(contributionId, { entries, citations });
        parityLog?.info(
          {
            event: EVENT_NAMES.KNOWLEDGE_CONTRIBUTIONS_DIFF_PARITY,
            routeId: "knowledge.contributions.diff",
            contributionId,
            ok: parity.ok,
            checkedEntries: parity.checkedEntries,
            sameHubLinks: parity.sameHubLinks,
            missingCitations: parity.missingCitations,
            missingTargets: parity.missingTargets,
            unlinkedCitations: parity.unlinkedCitations,
            truncated: Boolean(parity.truncated),
          },
          EVENT_NAMES.KNOWLEDGE_CONTRIBUTIONS_DIFF_PARITY
        );
      } catch (parityErr) {
        const errorName =
          parityErr instanceof Error ? parityErr.name : "UnknownError";
        parityLog?.warn(
          {
            event: EVENT_NAMES.KNOWLEDGE_CONTRIBUTIONS_DIFF_PARITY_FAILED,
            routeId: "knowledge.contributions.diff",
            contributionId,
            errorName,
          },
          EVENT_NAMES.KNOWLEDGE_CONTRIBUTIONS_DIFF_PARITY_FAILED
        );
      }
    }
    return NextResponse.json(
      ContributionDiffResponseSchema.parse({
        contributionId,
        branch: record.branch,
        entries,
        citations,
        ...(parity ? { parity } : {}),
      })
    );
  } catch (e) {
    return mapError(e);
  }
}

export async function handleMerge(
  request: Request,
  contributionId: string,
  sessionUser: SessionUser | null
): Promise<NextResponse> {
  if (!sessionUser)
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const svc = service();
  if (!svc)
    return NextResponse.json(
      { error: "knowledge contribution service not configured" },
      { status: 503 }
    );

  let body: unknown = {};
  try {
    const text = await request.text();
    body = text ? JSON.parse(text) : {};
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const parsed = ContributionMergeRequestSchema.safeParse(body);
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid input", issues: parsed.error.issues },
      { status: 400 }
    );

  const principal = sessionUserToPrincipal(sessionUser, authSource(request));
  try {
    // MERGE_IS_NODE_ADMIN is enforced inside ContributionService.merge
    // (before the raw-diff gate and expected head) on the acting user id alone (ONE_ADMIN_CHECK).
    const result = await svc.merge({
      principal,
      contributionId,
      actor: {
        userId: sessionUser.id,
      },
      ...(parsed.data.confidencePct != null
        ? { confidencePct: parsed.data.confidencePct }
        : {}),
    });
    return NextResponse.json({ contributionId, ...result });
  } catch (e) {
    if (e instanceof NodeAdminRequiredError) {
      // Server-side only: the raw authority reason never reaches the client body.
      getContainer().log.warn(
        {
          errorCode: e.errorCode,
          reason: e.reason,
          action: e.action,
          contributionId,
          userId: sessionUser.id,
        },
        "knowledge.contributions.merge_node_admin_refused"
      );
    }
    return mapError(e);
  }
}

export async function handleClose(
  request: Request,
  contributionId: string,
  sessionUser: SessionUser | null
): Promise<NextResponse> {
  if (!sessionUser)
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const svc = service();
  if (!svc)
    return NextResponse.json(
      { error: "knowledge contribution service not configured" },
      { status: 503 }
    );

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const parsed = ContributionCloseRequestSchema.safeParse(body);
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid input", issues: parsed.error.issues },
      { status: 400 }
    );

  const principal = sessionUserToPrincipal(sessionUser, authSource(request));
  try {
    await svc.close({
      principal,
      contributionId,
      actor: {
        userId: sessionUser.id,
      },
      reason: parsed.data.reason,
    });
    return NextResponse.json({ contributionId, closed: true });
  } catch (e) {
    return mapError(e);
  }
}

/**
 * A stored metric spec must parse strictly. The core spec names a registered calculator and
 * carries a display its unit can honour; `serves`, `band` and `brief` are validated by their own
 * schemas (a malformed one is a 400 here, at authoring) and never reach the strict MetricSpecSchema.
 * A written spec must carry its five-second `brief` (metric-foundation-design "Metric brief").
 */
export function validateMetricSpec(stored: unknown, id: string, title: string): NextResponse | null {
  // Each rejection logs one event with its reason and issue paths, never the stored values.
  const reject = (status: 400 | 422, reason: string, body: Record<string, unknown>, issues?: readonly string[]) => {
    getContainer().log.warn({ metricId: id, reason, ...(issues ? { issues } : {}) }, "knowledge.contributions.metric_spec_rejected");
    return NextResponse.json(body, { status });
  };
  const parsed = StoredMetricSpecSchema.safeParse(stored);
  if (!parsed.success)
    return reject(
      400,
      "invalid_definition",
      { error: "invalid metric definition", issues: parsed.error.issues },
      parsed.error.issues.map((i) => `${i.path.join(".")}:${i.code}`),
    );
  const { display, serves: _serves, band, brief, ...spec } = parsed.data;
  if (!brief)
    return reject(400, "brief_missing", {
      error: "metric definition needs a brief: {summary, justification}, one sentence of at most 25 words each",
    });
  const registry = getContainer().goalMetrics?.registry;
  try {
    registry?.validate({ id, title, revision: "proposed", spec });
  } catch {
    return reject(422, "unsupported_calculator", { error: "unsupported calculator or parameters" });
  }
  const unit = registry ? calculatorShape(registry.get(spec.calculatorId), spec.params).unit : null;
  if (display && unit !== null && !displayFits(display, unit))
    return reject(422, "display_unit_mismatch", { error: "display does not fit the metric unit (slo needs %)" });
  if (band && unit !== null && band.target.unit !== unit)
    return reject(422, "band_unit_mismatch", { error: `band target unit must match the metric unit (${unit})` });
  return null;
}
