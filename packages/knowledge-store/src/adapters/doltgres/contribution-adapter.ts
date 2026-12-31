// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/adapters/doltgres/contribution-adapter`
 * Purpose: Doltgres-backed implementation of KnowledgeContributionPort using Dolt branches.
 * Scope: Adapter only. Each contribution is one contrib/<agent>-<id> branch that can receive many logical commits. Does not contain HTTP or business-logic policy.
 * Invariants:
 *   - All branch ops run inside `DoltBranchSessionRunner.run` (never bare
 *     `sql.reserve()` — bug.5386/bug.5391) so dolt_checkout pins to one
 *     connection and a burst of writers queues instead of starving the pool.
 *   - The branch-op client is separate from the read client. A write-side proof
 *     must never decide whether a read is served (bug.5358).
 *   - `close`/`merge` are idempotent on contribution id: a repeat of an already
 *     applied transition is a no-op that also reaps any leftover branch, so a
 *     caller whose acknowledgement was lost can safely retry.
 *   - CLOSED_HEAD_TAGGED_BEFORE_DELETE (bug.0107): a closed contribution's
 *     branch is deleted only after the tag `inbox/<id>` pins its recorded head,
 *     so its commits stay reachable and its diff stays readable. A failed tag
 *     keeps the branch as housekeeping debt; it never fails the close. Merged
 *     branches are deleted untagged: their commits are reachable from main.
 *   - A diff whose recorded base or head commit is absent from `dolt.commits`
 *     (an inbox closed before the tag existed, then collected) is a
 *     ContributionStateError; any other diff failure stays untyped.
 *   - Appends for the same contribution are serialized in-process and guarded
 *     against stale metadata before recording the next sequence number.
 *   - try/finally restores dolt_checkout('main') and releases the connection on error.
 *   - knowledge_contributions metadata table on main tracks state/principal/idempotency.
 *   - IDEMPOTENCY_CHECK_INSIDE_ADMISSION: create replays are resolved only
 *     after the cross-replica write lock, so concurrent retries cannot both
 *     create branches before the unique metadata row is visible.
 *   - APPEND_HEAD_READ_INSIDE_ADMISSION: append metadata is read under the
 *     same lock as the branch write; queued appends observe their predecessor.
 *   - Reads from a branch use reserved-conn checkout (AS OF deferred to v1).
 *   - PATCH_CARRIES_ONLY_UNGATED_FIELDS: `patch` can change only `useWhen`
 *     and `entryType`, never content or any gate-governed field.
 *   - EDO atomic-batch methods (createEdoHypothesis/Decision/Outcome) open a
 *     contrib branch and apply entry + N citations + (for outcomes) confidence
 *     recompute in one Dolt commit on the branch. Mirrors EdoCapability's
 *     four-beat semantics but on `contrib/*`, not `main` (EDO_BEARER_VIA_CONTRIB_BRANCH).
 * Side-effects: IO (database reads/writes, dolt branch ops)
 * Links: https://node-template.cognidao.org/knowledge/knowledge-contribution-flow, https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/knowledge-data-plane.md, https://node-template.cognidao.org/knowledge/knowledge-write-contract
 * @public
 */

import { randomBytes } from "node:crypto";
import {
  captureDoltFreshCleanEdit,
  captureDoltPersistedCleanEdit,
  type DoltBranchMutationResult,
  DoltBranchMutationUncertainError,
  type DoltFreshCleanEditReceipt,
  DoltPersistedCleanEditConflictError,
  type DoltPersistedCleanEditReceipt,
  reconcileAbandonedDoltOperation,
  runDoltBranchMutation,
} from "@cogni-dao/doltgres-admission";
import type { Sql } from "postgres";
import {
  initializeConfidence,
  isCitationRecomputed,
  recomputeConfidence as recomputeConfidenceByPolicy,
  resolveContributionConfidence,
} from "../../domain/confidence-policy.js";
import type {
  ContributionCitationDiffEntry,
  ContributionCommitRecord,
  ContributionDiffEntry,
  ContributionMergePreview,
  ContributionRecord,
  ContributionState,
  KnowledgeContributionEdit,
  KnowledgeEntryPatch,
  Principal,
  WrittenRowConfidence,
} from "../../domain/contribution-schemas.js";
import {
  KNOWLEDGE_ENTRY_PATCH_FIELDS,
  knowledgeEntryPatchIsEmpty,
} from "../../domain/contribution-schemas.js";
import { stripDangerousControlChars } from "../../domain/sanitize.js";
import type { CitationType } from "../../domain/schemas.js";
import {
  citedEntryTypesFor,
  describeCitation,
  HYPOTHESIS_TARGETED_EDGES,
  isWorkItemEndpointId,
  requiresEvaluateAt,
} from "../../domain/schemas.js";
import {
  type ParityCitationEdge,
  TOC_PARITY_QUERY_CHUNK_SIZE,
} from "../../domain/toc-citation-parity.js";
import type {
  ParityContext,
  ParityEntrySnapshot,
  ReadParityContextInput,
} from "../../port/contribution.port.js";
import {
  ContributionConflictError,
  type ContributionAppendResult,
  ContributionNotFoundError,
  ContributionStateError,
  type ContributionTouchedIds,
  type ContributionWriteResult,
  type CreateEdoDecisionInput,
  type CreateEdoHypothesisInput,
  type CreateEdoOutcomeInput,
  EmptyKnowledgePatchError,
  type KnowledgeContributionPort,
} from "../../port/contribution.port.js";
import {
  CitationTargetNotFoundError,
  CitationTypeMismatchError,
  HypothesisMissingEvaluateAtError,
  KnowledgeBusyError,
  KnowledgeWriteOutcomeUnknownError,
} from "../../port/knowledge-store.port.js";
import { readBrowseWithinBudget } from "./browse-budget.js";
import {
  previewContributionMerge,
  previewMainIsClean,
  unavailableMergePreview,
} from "./merge-preview.js";
import type { DoltWriteConnection as ReservedSql } from "./session-admission.js";
import {
  type BranchSessionLogger,
  type BranchSessionOptions,
  DoltBranchSessionRunner,
} from "./session-admission.js";
import {
  assertDomainRegistered,
  escapeRef,
  escapeValue,
  type SqlColumnValue,
  updateSetSql,
} from "./util.js";

function principalSlug(p: Principal): string {
  return (p.name ?? p.id)
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .slice(0, 32);
}

function shortId(): string {
  return randomBytes(4).toString("hex");
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function dateString(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return typeof value === "string" ? value : "";
}

function sourceRef(contributionId: string, seq: number): string {
  return `${sourceRefPrefix(contributionId)}${seq}`;
}

function sourceRefPrefix(contributionId: string): string {
  return `contribution:${contributionId}:`;
}

function contributionMessage(slug: string, message: string): string {
  return `contrib(${slug}): ${message}`;
}

function metaMessage(contributionId: string, seq?: number): string {
  return seq
    ? `contrib-meta: ${contributionId}:${seq}`
    : `contrib-meta: ${contributionId}`;
}

const contributionAppendLocks = new Map<string, Promise<void>>();

async function withContributionAppendLock<T>(
  contributionId: string,
  fn: () => Promise<T>
): Promise<T> {
  const previous = contributionAppendLocks.get(contributionId);
  let release: () => void = () => undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = (previous ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => current);

  contributionAppendLocks.set(contributionId, queued);
  if (previous) {
    await previous.catch(() => undefined);
  }

  try {
    return await fn();
  } finally {
    release();
    if (contributionAppendLocks.get(contributionId) === queued) {
      contributionAppendLocks.delete(contributionId);
    }
  }
}

/** Tag that keeps a closed contribution's commits reachable (bug.0107). */
export function closedContributionTag(contributionId: string): string {
  return `inbox/${contributionId}`;
}

function mapRecord(row: Record<string, unknown>): ContributionRecord {
  return {
    contributionId: String(row.id),
    branch: String(row.branch),
    baseCommit: normalizeDoltCommitRef(String(row.base_commit)),
    headCommit: normalizeOptionalDoltCommitRef(row.head_commit),
    commitCount: Number(row.commit_count),
    state: row.state as ContributionState,
    principalKind: row.principal_kind as "agent" | "user",
    principalId: String(row.principal_id),
    message: String(row.message),
    mergedCommit: normalizeOptionalDoltCommitRef(row.merged_commit),
    closedReason: optionalString(row.closed_reason),
    idempotencyKey: optionalString(row.idempotency_key),
    createdAt: dateString(row.created_at),
    resolvedAt: row.resolved_at ? dateString(row.resolved_at) : null,
    resolvedBy: optionalString(row.resolved_by),
  };
}

function mapCommitRecord(
  row: Record<string, unknown>
): ContributionCommitRecord {
  return {
    contributionId: String(row.contribution_id),
    seq: Number(row.seq),
    commitHash: normalizeDoltCommitRef(String(row.commit_hash)),
    principalKind: row.principal_kind as "agent" | "user",
    principalId: String(row.principal_id),
    authSource: row.auth_source as "bearer" | "session",
    message: String(row.message),
    editCount: Number(row.edit_count),
    sourceRef: String(row.source_ref),
    createdAt: dateString(row.created_at),
  };
}

function parseDoltResult(
  row: Record<string, unknown>,
  field: "dolt_commit" | "dolt_merge" | "dolt_hashof"
): string {
  const value = row[field];
  return normalizeDoltCommitRef(
    Array.isArray(value) ? String(value[0]) : String(value)
  );
}

function normalizeDoltCommitRef(ref: string): string {
  let value = ref.trim();
  if (
    (value.startsWith("{") && value.endsWith("}")) ||
    (value.startsWith("(") && value.endsWith(")"))
  ) {
    value = value.slice(1, -1).trim();
  } else if (value.startsWith("(") && !value.includes(")")) {
    value = value.slice(1).trim();
  }
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim();
  }
  return value;
}

/**
 * Parse a `SELECT dolt_merge(<branch>)` result into its commit hash and
 * conflict count. Doltgres returns the merge as the record
 * `(hash, fast_forward, conflicts, message)`; postgres.js surfaces it as a JS
 * array or string tuple on the single `dolt_merge` column. Critically, a data
 * conflict does NOT throw — Dolt reports it as a non-zero `conflicts` count
 * while leaving the working set in an uncommittable, conflicted state
 * (bug.5120). Reading only element [0] as the hash silently drops that signal,
 * so the caller must also inspect `conflicts` before it commits.
 */
function parseDoltMergeResult(row: Record<string, unknown>): {
  commitHash: string;
  conflicts: number;
} {
  const value = row.dolt_merge;
  const parts: unknown[] = Array.isArray(value)
    ? value
    : String(value)
        .trim()
        .replace(/^[{(]/, "")
        .replace(/[})]$/, "")
        .split(",");
  const commitHash = normalizeDoltCommitRef(String(parts[0] ?? ""));
  const rawConflicts =
    parts.length >= 3 ? Number(String(parts[2]).trim()) : 0;
  return {
    commitHash,
    conflicts: Number.isFinite(rawConflicts) ? rawConflicts : 0,
  };
}

function normalizeOptionalDoltCommitRef(value: unknown): string | null {
  const ref = optionalString(value);
  if (!ref) return null;
  const normalized = normalizeDoltCommitRef(ref);
  return normalized || null;
}

// Human-facing merge failure copy (bug.5120). These reach an admin in the
// knowledge inbox UI, so they must say what happened + how to fix it in plain
// language — never leak the raw Dolt/SQL error (branch refs, dolt_conflicts,
// @@dolt_allow_commit_conflicts). The remediation for a conflicted contribution
// is a fresh branch cut from current main, phrased for a human.
const MERGE_CONFLICT_MESSAGE =
  "This contribution conflicts with newer entries already on main.";
const MERGE_FAILED_MESSAGE = "This contribution couldn't be merged.";
const MERGE_HEAD_MOVED_MESSAGE =
  "This contribution changed after it was reviewed. Review it again, then merge.";

async function currentHash(conn: ReservedSql, ref: string): Promise<string> {
  const rows = await conn.unsafe(
    `SELECT dolt_hashof(${escapeRef(ref)}) AS dolt_hashof`
  );
  return parseDoltResult(rows[0] as Record<string, unknown>, "dolt_hashof");
}

/** Contribution branches may predate additive knowledge-column migrations. */
async function knowledgeColumnExists(
  conn: ReservedSql,
  columnName: string
): Promise<boolean> {
  const rows = await conn.unsafe(
    `SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'knowledge' AND column_name = ${escapeValue(columnName)} LIMIT 1`
  );
  return rows.length > 0;
}

/** Build the branch-scoped SET for the two fields a patch may carry. */
function knowledgePatchColumns(
  patch: KnowledgeEntryPatch,
  provenance: { sourceRef: string; sourceNode: string }
): SqlColumnValue[] {
  const columns: SqlColumnValue[] = [];
  if (patch.useWhen !== undefined) {
    columns.push({
      column: "use_when",
      value: stripDangerousControlChars(patch.useWhen),
    });
  }
  if (patch.entryType !== undefined) {
    columns.push({ column: "entry_type", value: patch.entryType });
  }
  if (patch.evaluateAt !== undefined) {
    columns.push({ column: "evaluate_at", value: new Date(patch.evaluateAt) });
  }
  columns.push({ column: "source_type", value: "external" });
  columns.push({ column: "source_ref", value: provenance.sourceRef });
  columns.push({ column: "source_node", value: provenance.sourceNode });
  return columns;
}

/** A row's stored confidence, or null when the row does not exist or holds none. */
async function readConfidence(
  conn: ReservedSql | Sql,
  rowId: string
): Promise<number | null> {
  const rows = await conn.unsafe(
    `SELECT confidence_pct FROM knowledge WHERE id = ${escapeValue(rowId)} LIMIT 1`
  );
  const value = (rows[0] as Record<string, unknown> | undefined)
    ?.confidence_pct;
  return value == null ? null : Number(value);
}

/** The deadline-bearing fields of an existing row (patch/update keep them unless replaced). */
async function readExistingFields(
  conn: ReservedSql,
  targetRowId: string,
  hasUseWhen?: boolean
): Promise<{
  entryType: string | null;
  evaluateAt: Date | null;
  resolutionStrategy: string | null;
  tags: string[] | null;
  useWhen: string | null;
  entityId: string | null;
}> {
  const includeUseWhen =
    hasUseWhen ?? (await knowledgeColumnExists(conn, "use_when"));
  const selectCols = includeUseWhen
    ? "entry_type, evaluate_at, resolution_strategy, tags, use_when, entity_id"
    : "entry_type, evaluate_at, resolution_strategy, tags, entity_id";
  const rows = await conn.unsafe(
    `SELECT ${selectCols} FROM knowledge WHERE id = ${escapeValue(targetRowId)} LIMIT 1`
  );
  const row = (rows[0] ?? {}) as Record<string, unknown>;
  return {
    entryType: (row.entry_type as string | null | undefined) ?? null,
    evaluateAt: row.evaluate_at ? new Date(row.evaluate_at as string) : null,
    resolutionStrategy:
      (row.resolution_strategy as string | null | undefined) ?? null,
    tags: Array.isArray(row.tags) ? (row.tags as string[]) : null,
    useWhen: includeUseWhen
      ? ((row.use_when as string | null | undefined) ?? null)
      : null,
    entityId: (row.entity_id as string | null | undefined) ?? null,
  };
}

function isDuplicatePrimaryKeyError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (code === "23505") return true;
  const message =
    error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return (
    message.includes("duplicate primary key") ||
    message.includes("duplicate key value") ||
    message.includes("unique constraint")
  );
}

/**
 * GOAL_REQUIRES_DEADLINE on every write path (insert, patch, update): a row
 * whose RESULTING entry type requires `evaluate_at` must end up with one.
 */
function assertResultingEvaluateAt(
  rowId: string,
  entryType: string | null,
  evaluateAt: Date | null
): void {
  if (requiresEvaluateAt(entryType) && !evaluateAt) {
    throw new HypothesisMissingEvaluateAtError(rowId, entryType ?? undefined);
  }
}

async function assertKnowledgeRowExists(
  conn: ReservedSql,
  targetRowId: string
): Promise<void> {
  const rows = await conn.unsafe(
    `SELECT 1 FROM knowledge WHERE id = ${escapeValue(targetRowId)} LIMIT 1`
  );
  if (rows.length === 0) {
    throw new ContributionNotFoundError(
      `knowledge row not found: ${targetRowId}`
    );
  }
}

// ---------------------------------------------------------------------------
// EDO atomic-batch helpers (mirror DoltgresKnowledgeStoreAdapter +
// DoltgresEdoResolverAdapter, but run on a reserved branch connection so
// inserts land on contrib/* not main).
// ---------------------------------------------------------------------------

function citationIdFor(
  citingId: string,
  citedId: string,
  type: CitationType
): string {
  return `${citingId}->${citedId}:${type}`;
}

function expectedCitedEntryTypeFor(
  type: CitationType
): readonly string[] | null {
  return HYPOTHESIS_TARGETED_EDGES.includes(type)
    ? citedEntryTypesFor(type)
    : null;
}

/**
 * Stamp the EDO write provenance from the contribution context. Mirrors
 * `applyEdit` for the contribution-edits path: source_type='external',
 * source_ref='contribution:<id>:<seq>'. Agents cannot override this — the
 * REST handler omits these fields from the wire schema.
 */
interface EdoBatchProvenance {
  sourceType: "external";
  sourceRef: string;
  sourceNode: string;
}

function edoBatchProvenance(
  contributionId: string,
  principal: Principal,
  seq: number
): EdoBatchProvenance {
  return {
    sourceType: "external",
    sourceRef: sourceRef(contributionId, seq),
    sourceNode: principal.id,
  };
}

async function insertKnowledgeRow(input: {
  conn: ReservedSql;
  id: string;
  domain: string;
  title: string;
  content: string;
  entryType: "hypothesis" | "decision" | "outcome";
  confidencePct: number;
  evaluateAt?: Date | null;
  resolutionStrategy?: string | null;
  tags?: string[];
  provenance: EdoBatchProvenance;
}): Promise<void> {
  const {
    conn,
    id,
    domain,
    title,
    content,
    entryType,
    confidencePct,
    evaluateAt,
    resolutionStrategy,
    tags,
    provenance,
  } = input;
  if (entryType === "hypothesis" && !evaluateAt) {
    throw new HypothesisMissingEvaluateAtError(id);
  }
  await assertDomainRegistered(conn, domain);
  await conn.unsafe(
    `INSERT INTO knowledge (id, domain, entity_id, title, content, entry_type, confidence_pct, source_type, source_ref, source_node, tags, evaluate_at, resolution_strategy) VALUES (${escapeValue(id)}, ${escapeValue(domain)}, NULL, ${escapeValue(stripDangerousControlChars(title))}, ${escapeValue(stripDangerousControlChars(content))}, ${escapeValue(entryType)}, ${escapeValue(confidencePct)}, ${escapeValue(provenance.sourceType)}, ${escapeValue(provenance.sourceRef)}, ${escapeValue(provenance.sourceNode)}, ${tags && tags.length > 0 ? escapeValue(tags) : "NULL"}, ${escapeValue(evaluateAt ?? null)}, ${escapeValue(resolutionStrategy ?? null)})`
  );
}

async function getKnowledgeEntryTypeOnConn(
  conn: ReservedSql,
  id: string
): Promise<string | null> {
  const rows = await conn.unsafe(
    `SELECT entry_type FROM knowledge WHERE id = ${escapeValue(id)} LIMIT 1`
  );
  if (rows.length === 0) return null;
  return (rows[0] as Record<string, unknown>).entry_type as string;
}

type CitationEndpoint =
  | { kind: "knowledge"; entryType: string; onBranch: boolean }
  | { kind: "work"; onBranch: false };

async function getKnowledgeEntryTypeOnMain(
  mainSql: Sql,
  id: string
): Promise<string | null> {
  const rows = await mainSql.unsafe(
    `SELECT entry_type FROM knowledge WHERE id = ${escapeValue(id)} LIMIT 1`
  );
  if (rows.length === 0) return null;
  return (rows[0] as Record<string, unknown>).entry_type as string;
}

async function workItemExistsOnMain(
  mainSql: Sql,
  id: string
): Promise<boolean> {
  const rows = await mainSql.unsafe(
    `SELECT 1 FROM work_items WHERE id = ${escapeValue(id)} LIMIT 1`
  );
  return rows.length > 0;
}

async function resolveCitationEndpoint(
  branchConn: ReservedSql,
  mainSql: Sql,
  id: string
): Promise<CitationEndpoint | null> {
  if (isWorkItemEndpointId(id)) {
    return (await workItemExistsOnMain(mainSql, id))
      ? { kind: "work", onBranch: false }
      : null;
  }

  const onBranch = await getKnowledgeEntryTypeOnConn(branchConn, id);
  if (onBranch !== null) {
    return { kind: "knowledge", entryType: onBranch, onBranch: true };
  }

  const onMain = await getKnowledgeEntryTypeOnMain(mainSql, id);
  return onMain !== null
    ? { kind: "knowledge", entryType: onMain, onBranch: false }
    : null;
}

function assertCitationEndpointPair(input: {
  citing: CitationEndpoint;
  cited: CitationEndpoint;
  citationType: CitationType;
  citingId: string;
  citedId: string;
}): void {
  const { citing, cited, citationType, citingId, citedId } = input;
  const workEndpointCount =
    (citing.kind === "work" ? 1 : 0) + (cited.kind === "work" ? 1 : 0);
  if (workEndpointCount > 0) {
    if (workEndpointCount !== 1) {
      throw new ContributionConflictError(
        `cite edge must connect exactly one work item and one knowledge entry: ${citingId} -> ${citedId}`
      );
    }
    if (citationType !== "tracks") {
      throw new ContributionConflictError(
        `work-item citation edge must use citation_type='tracks', got '${citationType}'`
      );
    }
    return;
  }

  if (citationType === "tracks") {
    throw new ContributionConflictError(
      "citation_type='tracks' requires exactly one work-item endpoint"
    );
  }
}

async function insertCitationRow(input: {
  conn: ReservedSql;
  mainSql: Sql;
  citingId: string;
  citedId: string;
  citationType: CitationType;
  context?: string;
  citedEndpoint?: CitationEndpoint;
}): Promise<{ id: string; citedEndpoint: CitationEndpoint }> {
  const {
    conn,
    mainSql,
    citingId,
    citedId,
    citationType,
    context,
    citedEndpoint,
  } = input;
  // CITATION_TARGET_EXISTS_AT_WRITE (main ∪ branch) + EDGE_TYPE_MATCHES_CITED_ENTRY_TYPE.
  const cited =
    citedEndpoint ?? (await resolveCitationEndpoint(conn, mainSql, citedId));
  if (cited === null) {
    throw new CitationTargetNotFoundError(citedId);
  }
  if (cited.kind === "work" && citationType !== "tracks") {
    throw new ContributionConflictError(
      `work-item citation edge must use citation_type='tracks', got '${citationType}'`
    );
  }
  const expected =
    cited.kind === "knowledge" ? expectedCitedEntryTypeFor(citationType) : null;
  if (
    expected !== null &&
    cited.kind === "knowledge" &&
    !expected.includes(cited.entryType)
  ) {
    throw new CitationTypeMismatchError(
      citationType,
      citedId,
      cited.entryType,
      expected.join("|")
    );
  }
  const id = citationIdFor(citingId, citedId, citationType);
  try {
    await conn.unsafe(
      `INSERT INTO citations (id, citing_id, cited_id, citation_type, context) VALUES (${escapeValue(id)}, ${escapeValue(citingId)}, ${escapeValue(citedId)}, ${escapeValue(citationType)}, ${escapeValue(context ?? null)})`
    );
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!msg.toLowerCase().includes("duplicate")) throw e;
    // Already exists — idempotent.
  }
  return { id, citedEndpoint: cited };
}

/** Dolt diff bookkeeping and adapter-stamped provenance columns, not authored content fields. */
const DIFF_META_FIELDS = new Set([
  "commit",
  "commit_date",
  "updated_at",
  "source_type",
  "source_ref",
  "source_node",
]);

/**
 * Every knowledge column a modified diff row changes, camelCased, from the full
 * `from_*` / `to_*` pair set (so unprojected columns such as tags count).
 */
function changedKnowledgeFields(row: Record<string, unknown>): string[] {
  const fields: string[] = [];
  for (const key of Object.keys(row)) {
    if (!key.startsWith("to_")) continue;
    const column = key.slice(3);
    if (DIFF_META_FIELDS.has(column) || !(`from_${column}` in row)) continue;
    if (JSON.stringify(row[`from_${column}`]) === JSON.stringify(row[key]))
      continue;
    fields.push(column.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase()));
  }
  return fields.sort();
}

/**
 * Recompute confidence on a single knowledge row using its 1-hop incoming
 * citations, on the branch connection. Mirrors
 * `DoltgresEdoResolverAdapter.recomputeConfidence` but pins to the reserved
 * connection so the recompute reads + writes inside the contrib branch.
 */
async function recomputeConfidenceOnConn(
  conn: ReservedSql,
  entryId: string
): Promise<number> {
  const entryRows = await conn.unsafe(
    `SELECT source_type, entry_type, confidence_pct FROM knowledge WHERE id = ${escapeValue(entryId)} LIMIT 1`
  );
  if (entryRows.length === 0) {
    throw new Error(`recomputeConfidence: entry '${entryId}' not found`);
  }
  const entryRow = entryRows[0] as Record<string, unknown>;
  // Only hypotheses are recomputed from citations (task.0291).
  if (!isCitationRecomputed(entryRow.entry_type as string | null)) {
    return Number(entryRow.confidence_pct ?? 0);
  }
  const sourceType = entryRow.source_type as string;
  const incoming = await conn.unsafe(
    `SELECT citation_type FROM citations WHERE cited_id = ${escapeValue(entryId)} AND citation_type <> 'tracks'`
  );
  const citations = incoming.map((r) => ({
    citationType: (r as Record<string, unknown>).citation_type as string,
  }));
  const next = recomputeConfidenceByPolicy(
    {
      sourceType: sourceType as
        | "human"
        | "agent"
        | "analysis_signal"
        | "external"
        | "derived",
    },
    citations
  ).confidencePct;
  await conn.unsafe(
    `UPDATE knowledge SET confidence_pct = ${escapeValue(next)} WHERE id = ${escapeValue(entryId)}`
  );
  return next;
}

async function applyEdit(input: {
  conn: ReservedSql;
  mainSql: Sql;
  contributionId: string;
  principal: Principal;
  seq: number;
  edit: KnowledgeContributionEdit;
}): Promise<WrittenRowConfidence | null> {
  const { conn, mainSql, contributionId, principal, seq, edit } = input;
  const ref = sourceRef(contributionId, seq);
  const sourceNode = principal.id;
  if (edit.op === "delete") {
    // DELETE_IS_CLEAN: dead knowledge is removed from the live table, not
    // soft-flagged. Dolt's version history preserves the row's content, every
    // commit, and the contributor chain — the log IS the tombstone (audit +
    // attribution survive). The delete itself is attributed via the
    // surrounding contribution commit (principal + source_ref).
    await assertKnowledgeRowExists(conn, edit.targetRowId);
    // DAG safety: refuse if a live row cites this one — deleting would dangle
    // that inbound edge. Repoint/remove those citations first, or refine the
    // target in place instead of deleting.
    const inbound = (await conn.unsafe(
      `SELECT citing_id FROM citations WHERE cited_id = ${escapeValue(edit.targetRowId)} LIMIT 5`
    )) as Array<{ citing_id: string }>;
    if (inbound.length > 0) {
      const citers = inbound.map((r) => r.citing_id).join(", ");
      throw new ContributionConflictError(
        `cannot delete '${edit.targetRowId}': cited by ${citers}. Remove or repoint those edges first, or refine the entry in place.`
      );
    }
    // Cascade the dead entry's OWN outbound edges (its claims about others),
    // then the row. Inbound is guaranteed empty by the guard above.
    await conn.unsafe(
      `DELETE FROM citations WHERE citing_id = ${escapeValue(edit.targetRowId)}`
    );
    await conn.unsafe(
      `DELETE FROM knowledge WHERE id = ${escapeValue(edit.targetRowId)}`
    );
    return null;
  }

  if (edit.op === "uncite") {
    const existing = (await conn.unsafe(
      `SELECT cited_id FROM citations WHERE citing_id = ${escapeValue(edit.citingId)} AND cited_id = ${escapeValue(edit.citedId)} AND citation_type = ${escapeValue(edit.citationType)} LIMIT 1`
    )) as Array<{ cited_id: string }>;
    if (existing.length === 0) {
      throw new ContributionConflictError(
        `citation edge not found: '${edit.citingId}' -[${edit.citationType}]-> '${edit.citedId}'`
      );
    }
    await conn.unsafe(
      `DELETE FROM citations WHERE citing_id = ${escapeValue(edit.citingId)} AND cited_id = ${escapeValue(edit.citedId)} AND citation_type = ${escapeValue(edit.citationType)}`
    );

    return null;
  }

  if (edit.op === "cite") {
    const citing = await resolveCitationEndpoint(conn, mainSql, edit.citingId);
    if (citing === null) {
      throw new CitationTargetNotFoundError(edit.citingId);
    }
    const cited = await resolveCitationEndpoint(conn, mainSql, edit.citedId);
    if (cited === null) {
      throw new CitationTargetNotFoundError(edit.citedId);
    }
    assertCitationEndpointPair({
      citing,
      cited,
      citationType: edit.citationType,
      citingId: edit.citingId,
      citedId: edit.citedId,
    });
    const workEndpointCount =
      (citing.kind === "work" ? 1 : 0) + (cited.kind === "work" ? 1 : 0);
    if (workEndpointCount === 1) {
      const knowledgeId =
        citing.kind === "knowledge" ? edit.citingId : edit.citedId;
      const mainEntryType = await getKnowledgeEntryTypeOnMain(
        mainSql,
        knowledgeId
      );
      if (mainEntryType === null) {
        throw new CitationTargetNotFoundError(knowledgeId);
      }
    }
    await insertCitationRow({
      conn,
      mainSql,
      citingId: edit.citingId,
      citedId: edit.citedId,
      citationType: edit.citationType,
      context: edit.context,
      citedEndpoint: cited,
    });
    return null;
  }

  if (edit.op === "patch") {
    await assertKnowledgeRowExists(conn, edit.targetRowId);
    if (knowledgeEntryPatchIsEmpty(edit.entry)) {
      throw new EmptyKnowledgePatchError(edit.targetRowId, [
        ...KNOWLEDGE_ENTRY_PATCH_FIELDS,
      ]);
    }
    if (
      edit.entry.useWhen !== undefined &&
      !(await knowledgeColumnExists(conn, "use_when"))
    ) {
      throw new ContributionConflictError(
        "cannot patch use_when: the knowledge table on this branch has no use_when column"
      );
    }
    const current = await readExistingFields(conn, edit.targetRowId, false);
    assertResultingEvaluateAt(
      edit.targetRowId,
      edit.entry.entryType ?? current.entryType,
      edit.entry.evaluateAt ? new Date(edit.entry.evaluateAt) : current.evaluateAt
    );
    const setClauses = updateSetSql(
      knowledgePatchColumns(edit.entry, { sourceRef: ref, sourceNode })
    );
    const result = await conn.unsafe(
      `UPDATE knowledge SET ${setClauses}, updated_at = now() WHERE id = ${escapeValue(edit.targetRowId)}`
    );
    if (result.count === 0) {
      throw new ContributionNotFoundError(
        `knowledge row not found: ${edit.targetRowId}`
      );
    }
    return null;
  }

  await assertDomainRegistered(conn, edit.entry.domain);
  const hasUseWhen = await knowledgeColumnExists(conn, "use_when");
  const metricValues: { column: string; value: string }[] = [];
  for (const [key, column] of [
    ["metricSpec", "metric_spec"],
    ["kpiBindings", "kpi_bindings"],
  ] as const) {
    const value = edit.entry[key];
    // Ordinary edits must remain usable on branches created before the migration.
    if (value === undefined) continue;
    if (!(await knowledgeColumnExists(conn, column))) {
      throw new ContributionConflictError(
        `cannot set ${column}: this contribution predates the metric schema; refresh it onto migrated main before adding metric configuration`,
      );
    }
    metricValues.push({
      column,
      value: value === null ? "NULL" : escapeValue(JSON.stringify(value)),
    });
  }
  if (edit.op === "update") {
    if (edit.entry.id !== edit.targetRowId) {
      throw new ContributionConflictError(
        `update entry.id '${edit.entry.id}' must match targetRowId '${edit.targetRowId}'`
      );
    }
    await assertKnowledgeRowExists(conn, edit.targetRowId);
    // Preserve omitted metadata fields (`entryType`, `evaluateAt`,
    // `resolutionStrategy`, `tags`, `useWhen`, `entityId`) rather than wiping
    // them to NULL. Explicit `tags: []` clears tags.
    const current = await readExistingFields(conn, edit.targetRowId, hasUseWhen);
    // An update that omits entryType keeps the row's type (a goal never
    // silently retypes out of the goal list).
    const entryType = edit.entry.entryType ?? current.entryType ?? "finding";
    const evaluateAt = edit.entry.evaluateAt
      ? new Date(edit.entry.evaluateAt)
      : current.evaluateAt;
    assertResultingEvaluateAt(edit.targetRowId, entryType, evaluateAt);
    const resolved = resolveContributionConfidence({
      op: "update",
      requested: edit.entry.confidencePct,
      entryType,
      principalKind: principal.kind,
      stored: await readConfidence(conn, edit.targetRowId),
      onMain: await readConfidence(mainSql, edit.targetRowId),
    });
    const confidencePct = resolved.confidencePct;
    const resolutionStrategy =
      edit.entry.resolutionStrategy ?? current.resolutionStrategy;
    const tags =
      edit.entry.tags !== undefined ? edit.entry.tags : current.tags;
    const entityId =
      edit.entry.entityId !== undefined ? edit.entry.entityId : current.entityId;
    const useWhen =
      edit.entry.useWhen !== undefined ? edit.entry.useWhen : current.useWhen;
    // Omitted configuration preserves it; explicit null clears it. Domain validation is injected by the node boundary.
    const metricAssignments = metricValues
      .map(({ column, value }) => `, ${column} = ${value}`)
      .join("");
    const useWhenAssignment = hasUseWhen
      ? `, use_when = ${useWhen ? escapeValue(stripDangerousControlChars(useWhen)) : "NULL"}`
      : "";
    const result = await conn.unsafe(
      `UPDATE knowledge SET domain = ${escapeValue(edit.entry.domain)}, entity_id = ${escapeValue(entityId)}, title = ${escapeValue(stripDangerousControlChars(edit.entry.title))}, content = ${escapeValue(stripDangerousControlChars(edit.entry.content))}${useWhenAssignment}${metricAssignments}, entry_type = ${escapeValue(entryType)}, confidence_pct = ${escapeValue(confidencePct)}, source_type = ${escapeValue("external")}, source_ref = ${escapeValue(ref)}, source_node = ${escapeValue(sourceNode)}, tags = ${tags ? escapeValue(tags) : "NULL"}, evaluate_at = ${escapeValue(evaluateAt)}, resolution_strategy = ${escapeValue(resolutionStrategy)}, updated_at = now() WHERE id = ${escapeValue(edit.targetRowId)}`
    );
    if (result.count === 0) {
      throw new ContributionNotFoundError(
        `knowledge row not found: ${edit.targetRowId}`
      );
    }
    return { rowId: edit.targetRowId, op: "update", ...resolved };
  }

  const entryId = edit.entry.id;
  const entryType = edit.entry.entryType ?? "finding";
  // HYPOTHESIS_HAS_EVALUATE_AT on the generic insert path too (bug.5504): a
  // bet or a `goal` proposed through a focused inbox carries its own
  // evaluateAt (a goal's `By:` deadline); neither may land without one.
  const evaluateAt = edit.entry.evaluateAt
    ? new Date(edit.entry.evaluateAt)
    : null;
  if (requiresEvaluateAt(entryType) && !evaluateAt) {
    throw new HypothesisMissingEvaluateAtError(entryId, entryType);
  }
  const resolved = resolveContributionConfidence({
    op: "insert",
    requested: edit.entry.confidencePct,
    entryType,
    principalKind: principal.kind,
  });
  const confidencePct = resolved.confidencePct;
  const useWhenColumn = hasUseWhen ? ", use_when" : "";
  const useWhenValue = hasUseWhen
    ? `, ${edit.entry.useWhen ? escapeValue(stripDangerousControlChars(edit.entry.useWhen)) : "NULL"}`
    : "";
  const metricColumns = metricValues.map(({ column }) => `, ${column}`).join("");
  const metricLiterals = metricValues.map(({ value }) => `, ${value}`).join("");
  try {
    await conn.unsafe(
      `INSERT INTO knowledge (id, domain, entity_id, title, content${useWhenColumn}${metricColumns}, entry_type, confidence_pct, source_type, source_ref, source_node, tags, evaluate_at, resolution_strategy) VALUES (${escapeValue(entryId)}, ${escapeValue(edit.entry.domain)}, ${escapeValue(edit.entry.entityId ?? null)}, ${escapeValue(stripDangerousControlChars(edit.entry.title))}, ${escapeValue(stripDangerousControlChars(edit.entry.content))}${useWhenValue}${metricLiterals}, ${escapeValue(entryType)}, ${escapeValue(confidencePct)}, ${escapeValue("external")}, ${escapeValue(ref)}, ${escapeValue(sourceNode)}, ${edit.entry.tags ? escapeValue(edit.entry.tags) : "NULL"}, ${escapeValue(evaluateAt)}, ${escapeValue(edit.entry.resolutionStrategy ?? null)})`
    );
  } catch (error) {
    if (isDuplicatePrimaryKeyError(error)) {
      throw new ContributionConflictError(
        `knowledge entry already exists: ${entryId}`,
        "entry_already_exists"
      );
    }
    throw error;
  }
  return { rowId: entryId, op: "insert", ...resolved };
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

const DEFAULT_READ_TIMEOUT_MS = 15_000;
const MAX_CONTRIBUTION_LIST_LIMIT = 500;
const MAX_CONTRIBUTION_COMMITS_LIMIT = 500;

export interface DoltgresKnowledgeContributionAdapterConfig {
  /** Pooled client for ordinary reads. Never used for branch work. */
  sql: Sql;
  /**
   * Independent client for session-pinned branch work, normally max:1.
   * Required unless writerSession is supplied; never falls back to sql.
   */
  branchSql?: Sql;
  /** Shared process admission for all logical knowledge writers. */
  writerSession?: DoltBranchSessionRunner;
  /** Rebuilds `branchSql` after a wedged session is terminated. */
  recreateBranchClient?: () => Sql;
  logger?: BranchSessionLogger;
  /** Escape hatch for tests that need faster deadlines. */
  branchSession?: Omit<BranchSessionOptions, "logger" | "recreateClient">;
  /** Deadline in ms for bounded contribution read operations. Default 15s. */
  readTimeoutMs?: number;
}

export class DoltgresKnowledgeContributionAdapter
  implements KnowledgeContributionPort
{
  private readonly sql: Sql;
  private readonly session: DoltBranchSessionRunner;
  private readonly readTimeoutMs: number;

  constructor(config: DoltgresKnowledgeContributionAdapterConfig) {
    this.sql = config.sql;
    this.readTimeoutMs = config.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
    if (!Number.isFinite(this.readTimeoutMs) || this.readTimeoutMs <= 0) {
      throw new Error("readTimeoutMs must be finite and positive");
    }
    if (
      !config.writerSession &&
      (!config.branchSql || config.branchSql === config.sql)
    )
      throw new Error(
        "Knowledge contribution writes require an independent branchSql or writerSession"
      );
    this.session =
      config.writerSession ??
      new DoltBranchSessionRunner(config.branchSql as Sql, {
        ...(config.branchSession ?? {}),
        ...(config.logger ? { logger: config.logger } : {}),
        ...(config.recreateBranchClient
          ? { recreateClient: config.recreateBranchClient }
          : {}),
      });
    this.session.assertIndependentReadClient(config.sql);
  }

  private readWithinBudget<T>(
    run: (
      query: (text: string) => Promise<readonly Record<string, unknown>[]>
    ) => Promise<T>,
    opts?: { rethrowQueryErrors?: boolean }
  ): Promise<T> {
    return readBrowseWithinBudget(
      this.sql,
      this.readTimeoutMs,
      undefined,
      run,
      opts
    );
  }

  /**
   * Run one Dolt branch operation under admission control.
   *
   * Replaces the former free-standing `withReserved`: the runner serializes
   * operations BEFORE reserving, so a burst queues instead of burning a pool
   * slot per cold reserve (bug.5391).
   */
  private async withBranch<T>(
    operation: string,
    fn: (
      conn: ReservedSql,
      owner: {
        beginPersistedEdit(record: ContributionRecord): Promise<void>;
        beginFreshEdit(branch: string): Promise<string>;
        transition(): void;
        metadata(
          message: string,
          run: (scoped: ReservedSql) => Promise<T>,
          reap?: (conn: ReservedSql) => Promise<unknown>
        ): Promise<T>;
      }
    ) => Promise<T>
  ): Promise<T> {
    return await this.session.run(operation, async (conn, guard, control) => {
      let receipt: DoltPersistedCleanEditReceipt | undefined;
      let freshReceipt: DoltFreshCleanEditReceipt | undefined;
      let transitionDispatched = false;
      let registered = false;
      let reconcilePhase: (() => Promise<boolean>) | undefined;
      control.registerReconciliation(async () => {
        if (reconcilePhase) return await reconcilePhase();
        return await reconcileAbandonedDoltOperation(conn, {
          guard,
          creationProven: false,
          commitAttempted: true,
          mergeAttempted: true,
        });
      });
      const transition = () => {
        transitionDispatched = true;
        receipt?.invalidate();
        freshReceipt?.invalidate();
      };
      return await fn(conn, {
        beginFreshEdit: async (branch) => {
          if (registered || receipt || freshReceipt || transitionDispatched)
            throw new Error("Fresh edit entry cannot be replaced");
          registered = true;
          reconcilePhase = () =>
            reconcileAbandonedDoltOperation(conn, {
              guard,
              creationProven: false,
              commitAttempted: transitionDispatched,
              mergeAttempted: transitionDispatched,
              ...(freshReceipt ? { freshCleanEdit: freshReceipt } : {}),
            });
          freshReceipt = await captureDoltFreshCleanEdit(conn, {
            guard,
            branch,
            onCaptured: (captured) => {
              freshReceipt = captured;
            },
          });
          return freshReceipt.head;
        },
        beginPersistedEdit: async (record) => {
          if (registered || receipt || transitionDispatched)
            throw new Error("Persisted edit entry cannot be replaced");
          registered = true;
          reconcilePhase = () =>
            reconcileAbandonedDoltOperation(conn, {
              guard,
              creationProven: false,
              commitAttempted: transitionDispatched,
              mergeAttempted: transitionDispatched,
              ...(receipt ? { persistedCleanEdit: receipt } : {}),
            });
          try {
            receipt = await captureDoltPersistedCleanEdit(conn, {
              guard,
              branch: record.branch,
              onCaptured: (captured) => {
                receipt = captured;
              },
              expectedHead: normalizeDoltCommitRef(
                record.headCommit ?? record.baseCommit
              ),
            });
          } catch (error) {
            if (error instanceof DoltPersistedCleanEditConflictError)
              throw new ContributionConflictError(
                `contribution ${record.contributionId} branch is dirty or its head changed while appending`
              );
            throw error;
          }
        },
        transition,
        metadata: async (message, run, reap) => {
          // Historical contribution commits are preserved. Metadata receives its
          // own fresh branch and cannot authorize a reset of the contribution.
          transition();
          let result: DoltBranchMutationResult<T>;
          try {
            result = await runDoltBranchMutation(conn, {
              guard,
              operationId: `contribution.metadata:${randomBytes(16).toString("hex")}`,
              message,
              run: async (scoped) =>
                run({ unsafe: async (query) => await scoped.unsafe(query) }),
              onReconcile: (plan) => {
                reconcilePhase = plan;
              },
              onSessionUncertain: (error) => this.session.retire(conn, error),
              onCommitted: (committed, cleanup) =>
                control.committed(committed, async () => {
                  await cleanup();
                  if (reap) await reap(conn);
                }),
            });
          } catch (error) {
            if (error instanceof DoltBranchMutationUncertainError)
              throw new KnowledgeWriteOutcomeUnknownError(
                error.operationId,
                error.branch,
                error.commitHash
              );
            throw error;
          }

          return result.value;
        },
      });
    });
  }

  /**
   * True when `branch` is absent from `dolt.branches`.
   *
   * A `dolt_branch('-D', ...)` can apply DURABLY and still lose its
   * acknowledgement to a deadline, so the thrown error is not truth. Re-read
   * the ref and classify on what is observed; an unverifiable delete stays
   * pending rather than being reported either way (bug.5358, one layer down).
   */
  private async deleteLanded(
    conn: ReservedSql,
    branch: string
  ): Promise<boolean> {
    try {
      const rows = (await conn.unsafe(
        "SELECT name FROM dolt.branches"
      )) as ReadonlyArray<Record<string, unknown>>;
      return !rows.some((row) => String(row.name ?? "") === branch);
    } catch {
      // The session may be dead too. An unverifiable delete stays pending.
      return false;
    }
  }

  /**
   * Best-effort reap of a branch a lost acknowledgement left behind.
   *
   * Runs in its own admitted session because the state transition is already
   * durable: failing to reap is housekeeping debt, never a reason to fail the
   * caller's retry.
   */
  private async reapAbandonedBranch(
    operation: string,
    branch: string,
    reap: (conn: ReservedSql) => Promise<unknown> = (conn) =>
      this.reapBranch(conn, branch)
  ): Promise<void> {
    try {
      await this.withBranch(operation, async (conn) => {
        await conn.unsafe(`SELECT dolt_checkout('main')`);
        if (await this.deleteLanded(conn, branch)) return;
        await reap(conn);
      });
    } catch {
      /* housekeeping only — the transition already applied */
    }
  }

  /**
   * Delete a contribution branch, tolerating an already-landed delete.
   *
   * Ref deletion is repairable housekeeping once the state transition is
   * durable; throwing here would invite the caller to replay a merge or close
   * that already applied.
   */
  /**
   * Discard uncommitted DML on a positively owned fresh contribution branch,
   * prove a clean `main` checkout, then delete the branch. Mirrors
   * `@cogni-dao/doltgres-admission/branch-mutation.ts` — never check out `main`
   * before resetting and proving the owned branch clean.
   */
  private async cleanupFailedFreshBranch(
    conn: ReservedSql,
    branch: string
  ): Promise<void> {
    const activeBranch = async (): Promise<string> => {
      const rows = (await conn.unsafe(
        "SELECT active_branch() AS branch_name"
      )) as ReadonlyArray<Record<string, unknown>>;
      return String(rows[0]?.branch_name ?? "");
    };
    const isClean = async (): Promise<boolean> =>
      (await conn.unsafe("SELECT * FROM dolt.status")).length === 0;

    if ((await activeBranch()) !== branch) {
      throw new Error(`Owned branch '${branch}' is not active`);
    }
    await conn.unsafe("SELECT dolt_reset('--hard', 'HEAD')");
    if ((await activeBranch()) !== branch || !(await isClean())) {
      throw new Error(`Owned branch '${branch}' reset not proven clean`);
    }
    await conn.unsafe("SELECT dolt_checkout('main')");
    if ((await activeBranch()) !== "main" || !(await isClean())) {
      throw new Error("Clean main checkout not proven after failed create");
    }
    await conn.unsafe(`SELECT dolt_branch('-D', ${escapeRef(branch)})`);
  }

  private async reapBranch(
    conn: ReservedSql,
    branch: string
  ): Promise<boolean> {
    try {
      await conn.unsafe(`SELECT dolt_branch('-D', ${escapeRef(branch)})`);
      return true;
    } catch {
      return await this.deleteLanded(conn, branch);
    }
  }

  /**
   * Retire a closed contribution's branch: tag its recorded head, then delete
   * the branch (CLOSED_HEAD_TAGGED_BEFORE_DELETE, bug.0107).
   *
   * Deleting the only ref to a closed branch's commits lets Doltgres collect
   * them, after which the inbox diff cannot be read. The tag keeps them
   * reachable. If the tag cannot be proven, the branch stays as housekeeping
   * debt rather than losing the commits; the close itself never fails here.
   */
  private async retireClosedBranch(
    conn: ReservedSql,
    rec: Pick<
      ContributionRecord,
      "contributionId" | "branch" | "baseCommit" | "headCommit"
    >
  ): Promise<boolean> {
    if (!(await this.tagClosedHead(conn, rec))) return false;
    return await this.reapBranch(conn, rec.branch);
  }

  /**
   * Create `inbox/<id>` at the recorded head. Idempotent: an existing tag of
   * that name counts as landed, so a repeated close can still delete the branch.
   */
  private async tagClosedHead(
    conn: ReservedSql,
    rec: Pick<
      ContributionRecord,
      "contributionId" | "baseCommit" | "headCommit"
    >
  ): Promise<boolean> {
    const tag = closedContributionTag(rec.contributionId);
    try {
      await conn.unsafe(
        `SELECT dolt_tag(${escapeRef(tag)}, ${escapeRef(rec.headCommit ?? rec.baseCommit)})`
      );
      return true;
    } catch {
      // An existing tag, or a create whose acknowledgement was lost.
      try {
        const rows = (await conn.unsafe(
          `SELECT tag_name FROM dolt.tags WHERE tag_name = ${escapeValue(tag)}`
        )) as ReadonlyArray<Record<string, unknown>>;
        return rows.length > 0;
      } catch {
        return false;
      }
    }
  }

  async create(input: {
    principal: Principal;
    message: string;
    edits?: KnowledgeContributionEdit[];
    idempotencyKey?: string;
  }): Promise<ContributionWriteResult> {
    const slug = principalSlug(input.principal);
    const sid = shortId();
    const contributionId = `contrib-${slug}-${sid}`;
    const branch = `contrib/${slug}-${sid}`;
    const edits = input.edits ?? [];

    return await this.withBranch<ContributionWriteResult>(
      "contribution.create",
      async (conn, owner) => {
        await conn.unsafe(`SELECT dolt_checkout('main')`);
        if (input.idempotencyKey) {
          const replayRows = await conn.unsafe(
            `SELECT * FROM knowledge_contributions WHERE principal_id = ${escapeValue(input.principal.id)} AND idempotency_key = ${escapeValue(input.idempotencyKey)} LIMIT 1`
          );
          if (replayRows.length > 0) {
            return {
              ...mapRecord(replayRows[0] as Record<string, unknown>),
              writtenRows: [],
            };
          }
        }
        const baseCommit = await owner.beginFreshEdit(branch);

        let headCommit: string | null = null;
        const writtenRows: WrittenRowConfidence[] = [];
        let commitDispatched = false;
        try {
          if (edits.length > 0) {
            for (const edit of edits) {
              const written = await applyEdit({
                conn,
                mainSql: this.sql,
                contributionId,
                principal: input.principal,
                seq: 1,
                edit,
              });
              if (written) writtenRows.push(written);
            }
            const commitMessage = contributionMessage(slug, input.message);
            commitDispatched = true;
            owner.transition();
            const commitResult = await conn.unsafe(
              `SELECT dolt_commit('-Am', ${escapeValue(commitMessage)})`
            );
            headCommit = parseDoltResult(
              commitResult[0] as Record<string, unknown>,
              "dolt_commit"
            );
          }
        } catch (error) {
          if (!commitDispatched) {
            await this.cleanupFailedFreshBranch(conn, branch);
          }
          throw error;
        }

        owner.transition();
        await conn.unsafe(`SELECT dolt_checkout('main')`);
        return await owner.metadata(
          metaMessage(contributionId),
          async (conn) => {
            await conn.unsafe(
              `INSERT INTO knowledge_contributions (id, branch, state, principal_id, principal_kind, message, base_commit, head_commit, commit_count, idempotency_key) VALUES (${escapeValue(contributionId)}, ${escapeValue(branch)}, 'open', ${escapeValue(input.principal.id)}, ${escapeValue(input.principal.kind)}, ${escapeValue(input.message)}, ${escapeValue(baseCommit)}, ${escapeValue(headCommit)}, ${edits.length > 0 ? 1 : 0}, ${escapeValue(input.idempotencyKey ?? null)})`
            );
            if (headCommit) {
              const ref = sourceRef(contributionId, 1);
              const authSource =
                input.principal.kind === "agent" ? "bearer" : "session";
              await conn.unsafe(
                `INSERT INTO knowledge_contribution_commits (contribution_id, seq, commit_hash, principal_id, principal_kind, auth_source, message, edit_count, source_ref) VALUES (${escapeValue(contributionId)}, 1, ${escapeValue(headCommit)}, ${escapeValue(input.principal.id)}, ${escapeValue(input.principal.kind)}, ${escapeValue(authSource)}, ${escapeValue(input.message)}, ${edits.length}, ${escapeValue(ref)})`
              );
            }

            const rows = await conn.unsafe(
              `SELECT * FROM knowledge_contributions WHERE id = ${escapeValue(contributionId)} LIMIT 1`
            );
            return {
              ...mapRecord(rows[0] as Record<string, unknown>),
              writtenRows,
            };
          }
        );
      }
    );
  }

  /**
   * Open a contrib branch and write hypothesis row + N evidence_for citations
   * + one Dolt commit on the branch. Mirrors `create()`'s branch lifecycle
   * (open branch, apply rows, commit, checkout main, write metadata commit)
   * and `EdoCapability.hypothesize()`'s atomic shape (entry + edges + commit).
   */
  async createEdoHypothesis(
    input: CreateEdoHypothesisInput
  ): Promise<ContributionRecord> {
    return this.createEdoBatch(input, async ({ conn, contributionId }) => {
      const provenance = edoBatchProvenance(contributionId, input.principal, 1);
      const confidencePct = initializeConfidence(
        {
          sourceType: provenance.sourceType,
        },
        { principalKind: input.principal.kind }
      ).confidencePct;
      await insertKnowledgeRow({
        conn,
        id: input.entry.id,
        domain: input.entry.domain,
        title: input.entry.title,
        content: input.entry.content,
        entryType: "hypothesis",
        confidencePct,
        evaluateAt: input.entry.evaluateAt,
        resolutionStrategy: input.entry.resolutionStrategy ?? null,
        ...(input.entry.tags !== undefined ? { tags: input.entry.tags } : {}),
        provenance,
      });
      for (const evidenceId of input.evidenceForIds ?? []) {
        const { citedEndpoint } = await insertCitationRow({
          conn,
          mainSql: this.sql,
          citingId: input.entry.id,
          citedId: evidenceId,
          citationType: "evidence_for",
        });
      }
      return {
        editCount: 1 + (input.evidenceForIds?.length ?? 0),
        message: input.message,
      };
    });
  }

  /**
   * Open a contrib branch and write decision row + derives_from citation +
   * one Dolt commit on the branch. The hypothesis being cited must already
   * exist on `main` (the branch base).
   */
  async createEdoDecision(
    input: CreateEdoDecisionInput
  ): Promise<ContributionRecord> {
    return this.createEdoBatch(input, async ({ conn, contributionId }) => {
      const provenance = edoBatchProvenance(contributionId, input.principal, 1);
      const confidencePct = initializeConfidence(
        {
          sourceType: provenance.sourceType,
        },
        { principalKind: input.principal.kind }
      ).confidencePct;
      await insertKnowledgeRow({
        conn,
        id: input.entry.id,
        domain: input.entry.domain,
        title: input.entry.title,
        content: input.entry.content,
        entryType: "decision",
        confidencePct,
        ...(input.entry.tags !== undefined ? { tags: input.entry.tags } : {}),
        provenance,
      });
      const { citedEndpoint } = await insertCitationRow({
        conn,
        mainSql: this.sql,
        citingId: input.entry.id,
        citedId: input.derivesFromHypothesisId,
        citationType: "derives_from",
      });
      return { editCount: 2, message: input.message };
    });
  }

  /**
   * Open a contrib branch and write outcome row + validates/invalidates
   * citation + recompute hypothesis confidence + one Dolt commit on the
   * branch. The cited hypothesis must already exist on `main`.
   */
  async createEdoOutcome(
    input: CreateEdoOutcomeInput
  ): Promise<ContributionRecord> {
    return this.createEdoBatch(input, async ({ conn, contributionId }) => {
      const provenance = edoBatchProvenance(contributionId, input.principal, 1);
      const confidencePct = initializeConfidence(
        {
          sourceType: provenance.sourceType,
        },
        { principalKind: input.principal.kind }
      ).confidencePct;
      await insertKnowledgeRow({
        conn,
        id: input.entry.id,
        domain: input.entry.domain,
        title: input.entry.title,
        content: input.entry.content,
        entryType: "outcome",
        confidencePct,
        ...(input.entry.tags !== undefined ? { tags: input.entry.tags } : {}),
        provenance,
      });
      const { citedEndpoint } = await insertCitationRow({
        conn,
        mainSql: this.sql,
        citingId: input.entry.id,
        citedId: input.hypothesisId,
        citationType: input.edge,
        context: `resolved by external contribution`,
      });
      // A main-only hypothesis has no row to update on this older branch.
      // Its confidence is recomputed from merged citations during merge metadata.
      if (citedEndpoint.kind === "knowledge" && citedEndpoint.onBranch) {
        await recomputeConfidenceOnConn(conn, input.hypothesisId);
      }
      return { editCount: 2, message: input.message };
    });
  }

  /**
   * Shared branch-lifecycle wrapper for the three EDO atomic-batch ops.
   * Opens a contrib branch, runs `applyBatch` on the reserved connection,
   * commits, then writes the contribution metadata row on main with the
   * same shape as `create()`. Reviewer reads the branch via `diff(id)`.
   */
  private async createEdoBatch<
    T extends {
      principal: Principal;
      message: string;
      idempotencyKey?: string;
    },
  >(
    input: T,
    applyBatch: (ctx: {
      conn: ReservedSql;
      contributionId: string;
    }) => Promise<{ editCount: number; message: string }>
  ): Promise<ContributionRecord> {
    const slug = principalSlug(input.principal);
    const sid = shortId();
    const contributionId = `contrib-${slug}-${sid}`;
    const branch = `contrib/${slug}-${sid}`;

    return await this.withBranch<ContributionRecord>(
      "contribution.create_edo_batch",
      async (conn, owner) => {
        await conn.unsafe(`SELECT dolt_checkout('main')`);
        if (input.idempotencyKey) {
          const replayRows = await conn.unsafe(
            `SELECT * FROM knowledge_contributions WHERE principal_id = ${escapeValue(input.principal.id)} AND idempotency_key = ${escapeValue(input.idempotencyKey)} LIMIT 1`
          );
          if (replayRows.length > 0) {
            return mapRecord(replayRows[0] as Record<string, unknown>);
          }
        }
        const baseCommit = await owner.beginFreshEdit(branch);

        let headCommit: string;
        let editCount: number;
        let commitDispatched = false;
        try {
          const applied = await applyBatch({
            conn,
            contributionId,
          });
          editCount = applied.editCount;
          const commitMessage = contributionMessage(slug, applied.message);
          commitDispatched = true;
          owner.transition();
          const commitResult = await conn.unsafe(
            `SELECT dolt_commit('-Am', ${escapeValue(commitMessage)})`
          );
          headCommit = parseDoltResult(
            commitResult[0] as Record<string, unknown>,
            "dolt_commit"
          );
        } catch (error) {
          if (!commitDispatched) {
            await this.cleanupFailedFreshBranch(conn, branch);
          }
          throw error;
        }
        owner.transition();
        await conn.unsafe(`SELECT dolt_checkout('main')`);
        return await owner.metadata(
          metaMessage(contributionId),
          async (conn) => {
            await conn.unsafe(
              `INSERT INTO knowledge_contributions (id, branch, state, principal_id, principal_kind, message, base_commit, head_commit, commit_count, idempotency_key) VALUES (${escapeValue(contributionId)}, ${escapeValue(branch)}, 'open', ${escapeValue(input.principal.id)}, ${escapeValue(input.principal.kind)}, ${escapeValue(input.message)}, ${escapeValue(baseCommit)}, ${escapeValue(headCommit)}, 1, ${escapeValue(input.idempotencyKey ?? null)})`
            );
            const ref = sourceRef(contributionId, 1);
            const authSource =
              input.principal.kind === "agent" ? "bearer" : "session";
            await conn.unsafe(
              `INSERT INTO knowledge_contribution_commits (contribution_id, seq, commit_hash, principal_id, principal_kind, auth_source, message, edit_count, source_ref) VALUES (${escapeValue(contributionId)}, 1, ${escapeValue(headCommit)}, ${escapeValue(input.principal.id)}, ${escapeValue(input.principal.kind)}, ${escapeValue(authSource)}, ${escapeValue(input.message)}, ${editCount}, ${escapeValue(ref)})`
            );

            const rows = await conn.unsafe(
              `SELECT * FROM knowledge_contributions WHERE id = ${escapeValue(contributionId)} LIMIT 1`
            );
            return mapRecord(rows[0] as Record<string, unknown>);
          }
        );
      }
    );
  }

  async appendCommit(input: {
    contributionId: string;
    principal: Principal;
    message: string;
    edits: KnowledgeContributionEdit[];
  }): Promise<ContributionAppendResult> {
    return await withContributionAppendLock(input.contributionId, async () => {
      return await this.withBranch<ContributionAppendResult>(
        "contribution.append_commit",
        async (conn, owner) => {
          // Re-read metadata only after admission and the cross-replica lock.
          // Reading before the queue makes every caller in a burst capture the
          // same stale head, wait its turn, then fail after doing useful work.
          await conn.unsafe(`SELECT dolt_checkout('main')`);
          const recordRows = await conn.unsafe(
            `SELECT * FROM knowledge_contributions WHERE id = ${escapeValue(input.contributionId)} LIMIT 1`
          );
          if (recordRows.length === 0) {
            throw new ContributionNotFoundError(input.contributionId);
          }
          const rec = mapRecord(recordRows[0] as Record<string, unknown>);
          if (rec.state !== "open") {
            throw new ContributionStateError(
              `contribution ${input.contributionId} is ${rec.state}`
            );
          }
          const seq = rec.commitCount + 1;
          const ref = sourceRef(input.contributionId, seq);
          const headPredicate = rec.headCommit
            ? `head_commit = ${escapeValue(rec.headCommit)}`
            : "head_commit IS NULL";

          await owner.beginPersistedEdit(rec);

          const writtenRows: WrittenRowConfidence[] = [];
          for (const edit of input.edits) {
            const written = await applyEdit({
              conn,
              mainSql: this.sql,
              contributionId: input.contributionId,
              principal: input.principal,
              seq,
              edit,
            });
            if (written) writtenRows.push(written);
          }
          const commitMessage = contributionMessage(
            principalSlug(input.principal),
            input.message
          );
          owner.transition();
          const commitResult = await conn.unsafe(
            `SELECT dolt_commit('-Am', ${escapeValue(commitMessage)})`
          );
          const commitHash = parseDoltResult(
            commitResult[0] as Record<string, unknown>,
            "dolt_commit"
          );

          await conn.unsafe(`SELECT dolt_checkout('main')`);
          return await owner.metadata(
            metaMessage(input.contributionId, seq),
            async (conn) => {
              const updateResult = await conn.unsafe(
                `UPDATE knowledge_contributions SET head_commit = ${escapeValue(commitHash)}, commit_count = ${seq} WHERE id = ${escapeValue(input.contributionId)} AND commit_count = ${rec.commitCount} AND ${headPredicate}`
              );
              if (updateResult.count === 0) {
                throw new ContributionConflictError(
                  `contribution ${input.contributionId} changed while appending`
                );
              }
              const authSource =
                input.principal.kind === "agent" ? "bearer" : "session";
              await conn.unsafe(
                `INSERT INTO knowledge_contribution_commits (contribution_id, seq, commit_hash, principal_id, principal_kind, auth_source, message, edit_count, source_ref) VALUES (${escapeValue(input.contributionId)}, ${seq}, ${escapeValue(commitHash)}, ${escapeValue(input.principal.id)}, ${escapeValue(input.principal.kind)}, ${escapeValue(authSource)}, ${escapeValue(input.message)}, ${input.edits.length}, ${escapeValue(ref)})`
              );

              const rows = await conn.unsafe(
                `SELECT * FROM knowledge_contribution_commits WHERE contribution_id = ${escapeValue(input.contributionId)} AND seq = ${seq} LIMIT 1`
              );
              return {
                ...mapCommitRecord(rows[0] as Record<string, unknown>),
                writtenRows,
              };
            }
          );
        }
      );
    });
  }

  /**
   * COMPOUNDING_VIA_ONE_OPEN_CONTRIBUTION_PER_PRINCIPAL.
   * Return the principal's oldest open contribution, or null. The service
   * uses this to decide append-vs-create on EDO writes so a multi-step
   * hypothesis -> decision -> outcome chain compounds onto one branch
   * instead of sprawling into N parallel contributions.
   */
  async findOpenForPrincipal(
    principalId: string
  ): Promise<ContributionRecord | null> {
    return this.readWithinBudget(async (query) => {
      const rows = await query(
        `SELECT * FROM knowledge_contributions WHERE state = 'open' AND principal_id = ${escapeValue(principalId)} ORDER BY created_at ASC LIMIT 1`
      );
      if (rows.length === 0) return null;
      return mapRecord(rows[0] as Record<string, unknown>);
    });
  }

  async appendEdoHypothesis(
    input: CreateEdoHypothesisInput & { contributionId: string }
  ): Promise<ContributionRecord> {
    return this.appendEdoBatch(input, async ({ conn, contributionId }) => {
      const provenance = edoBatchProvenance(contributionId, input.principal, 1);
      const confidencePct = initializeConfidence(
        {
          sourceType: provenance.sourceType,
        },
        { principalKind: input.principal.kind }
      ).confidencePct;
      await insertKnowledgeRow({
        conn,
        id: input.entry.id,
        domain: input.entry.domain,
        title: input.entry.title,
        content: input.entry.content,
        entryType: "hypothesis",
        confidencePct,
        evaluateAt: input.entry.evaluateAt,
        resolutionStrategy: input.entry.resolutionStrategy ?? null,
        ...(input.entry.tags !== undefined ? { tags: input.entry.tags } : {}),
        provenance,
      });
      for (const evidenceId of input.evidenceForIds ?? []) {
        const { citedEndpoint } = await insertCitationRow({
          conn,
          mainSql: this.sql,
          citingId: input.entry.id,
          citedId: evidenceId,
          citationType: "evidence_for",
        });
      }
      return {
        editCount: 1 + (input.evidenceForIds?.length ?? 0),
        message: input.message,
      };
    });
  }

  async appendEdoDecision(
    input: CreateEdoDecisionInput & { contributionId: string }
  ): Promise<ContributionRecord> {
    return this.appendEdoBatch(input, async ({ conn, contributionId }) => {
      const provenance = edoBatchProvenance(contributionId, input.principal, 1);
      const confidencePct = initializeConfidence(
        {
          sourceType: provenance.sourceType,
        },
        { principalKind: input.principal.kind }
      ).confidencePct;
      await insertKnowledgeRow({
        conn,
        id: input.entry.id,
        domain: input.entry.domain,
        title: input.entry.title,
        content: input.entry.content,
        entryType: "decision",
        confidencePct,
        ...(input.entry.tags !== undefined ? { tags: input.entry.tags } : {}),
        provenance,
      });
      const { citedEndpoint } = await insertCitationRow({
        conn,
        mainSql: this.sql,
        citingId: input.entry.id,
        citedId: input.derivesFromHypothesisId,
        citationType: "derives_from",
      });
      return { editCount: 2, message: input.message };
    });
  }

  async appendEdoOutcome(
    input: CreateEdoOutcomeInput & { contributionId: string }
  ): Promise<ContributionRecord> {
    return this.appendEdoBatch(input, async ({ conn, contributionId }) => {
      const provenance = edoBatchProvenance(contributionId, input.principal, 1);
      const confidencePct = initializeConfidence(
        {
          sourceType: provenance.sourceType,
        },
        { principalKind: input.principal.kind }
      ).confidencePct;
      await insertKnowledgeRow({
        conn,
        id: input.entry.id,
        domain: input.entry.domain,
        title: input.entry.title,
        content: input.entry.content,
        entryType: "outcome",
        confidencePct,
        ...(input.entry.tags !== undefined ? { tags: input.entry.tags } : {}),
        provenance,
      });
      const { citedEndpoint } = await insertCitationRow({
        conn,
        mainSql: this.sql,
        citingId: input.entry.id,
        citedId: input.hypothesisId,
        citationType: input.edge,
        context: `resolved by external contribution`,
      });
      // A main-only hypothesis has no row to update on this older branch.
      // Its confidence is recomputed from merged citations during merge metadata.
      if (citedEndpoint.kind === "knowledge" && citedEndpoint.onBranch) {
        await recomputeConfidenceOnConn(conn, input.hypothesisId);
      }
      return { editCount: 2, message: input.message };
    });
  }

  /**
   * Shared branch-append wrapper for the three EDO append ops. Mirrors
   * `appendCommit` (concurrency-guarded checkout + commit on branch + UPDATE
   * contribution row) while applying the EDO atomic batch via callback
   * (same callback shape as `createEdoBatch` so create + append share row-
   * writing logic at the call site). Pre-merge invariant unchanged: every
   * EDO row sits on a contrib branch; only session-cookie merge promotes
   * to main.
   */
  private async appendEdoBatch<
    T extends {
      principal: Principal;
      message: string;
      contributionId: string;
    },
  >(
    input: T,
    applyBatch: (ctx: {
      conn: ReservedSql;
      contributionId: string;
    }) => Promise<{ editCount: number; message: string }>
  ): Promise<ContributionRecord> {
    return await withContributionAppendLock(input.contributionId, async () => {
      return await this.withBranch<ContributionRecord>(
        "contribution.append_edo_commit",
        async (conn, owner) => {
          // The record read belongs inside the same admitted, cross-replica
          // critical section as the branch update. Otherwise concurrent EDO
          // appends serialize only their writes and still race on a stale head.
          await conn.unsafe(`SELECT dolt_checkout('main')`);
          const recordRows = await conn.unsafe(
            `SELECT * FROM knowledge_contributions WHERE id = ${escapeValue(input.contributionId)} LIMIT 1`
          );
          if (recordRows.length === 0) {
            throw new ContributionNotFoundError(input.contributionId);
          }
          const rec = mapRecord(recordRows[0] as Record<string, unknown>);
          if (rec.state !== "open") {
            throw new ContributionStateError(
              `contribution ${input.contributionId} is ${rec.state}`
            );
          }
          const seq = rec.commitCount + 1;
          const ref = sourceRef(input.contributionId, seq);
          const headPredicate = rec.headCommit
            ? `head_commit = ${escapeValue(rec.headCommit)}`
            : "head_commit IS NULL";

          await owner.beginPersistedEdit(rec);

          const { editCount, message } = await applyBatch({
            conn,
            contributionId: input.contributionId,
          });
          const commitMessage = contributionMessage(
            principalSlug(input.principal),
            message
          );
          owner.transition();
          const commitResult = await conn.unsafe(
            `SELECT dolt_commit('-Am', ${escapeValue(commitMessage)})`
          );
          const commitHash = parseDoltResult(
            commitResult[0] as Record<string, unknown>,
            "dolt_commit"
          );

          await conn.unsafe(`SELECT dolt_checkout('main')`);
          return await owner.metadata(
            metaMessage(input.contributionId, seq),
            async (conn) => {
              const updateResult = await conn.unsafe(
                `UPDATE knowledge_contributions SET head_commit = ${escapeValue(commitHash)}, commit_count = ${seq} WHERE id = ${escapeValue(input.contributionId)} AND commit_count = ${rec.commitCount} AND ${headPredicate}`
              );
              if (updateResult.count === 0) {
                throw new ContributionConflictError(
                  `contribution ${input.contributionId} changed while appending`
                );
              }
              const authSource =
                input.principal.kind === "agent" ? "bearer" : "session";
              await conn.unsafe(
                `INSERT INTO knowledge_contribution_commits (contribution_id, seq, commit_hash, principal_id, principal_kind, auth_source, message, edit_count, source_ref) VALUES (${escapeValue(input.contributionId)}, ${seq}, ${escapeValue(commitHash)}, ${escapeValue(input.principal.id)}, ${escapeValue(input.principal.kind)}, ${escapeValue(authSource)}, ${escapeValue(message)}, ${editCount}, ${escapeValue(ref)})`
              );

              const rows = await conn.unsafe(
                `SELECT * FROM knowledge_contributions WHERE id = ${escapeValue(input.contributionId)} LIMIT 1`
              );
              return mapRecord(rows[0] as Record<string, unknown>);
            }
          );
        }
      );
    });
  }

  async list(query: {
    state: ContributionState | "all";
    principalId?: string;
    limit: number;
  }): Promise<ContributionRecord[]> {
    if (!Number.isFinite(query.limit)) {
      throw new Error("contribution list limit must be finite");
    }
    if (query.limit <= 0) return [];
    const limit = Math.min(Math.floor(query.limit), MAX_CONTRIBUTION_LIST_LIMIT);
    const conditions: string[] = [];
    if (query.state !== "all") {
      conditions.push(`state = ${escapeValue(query.state)}`);
    }
    if (query.principalId) {
      conditions.push(`principal_id = ${escapeValue(query.principalId)}`);
    }
    const where =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    return this.readWithinBudget(async (read) => {
      const rows = await read(
        `SELECT * FROM knowledge_contributions ${where} ORDER BY created_at DESC LIMIT ${limit}`
      );
      return rows.map((r) => mapRecord(r as Record<string, unknown>));
    });
  }

  async getById(contributionId: string): Promise<ContributionRecord | null> {
    return this.readWithinBudget(async (read) => {
      const rows = await read(
        `SELECT * FROM knowledge_contributions WHERE id = ${escapeValue(contributionId)} LIMIT 1`
      );
      return rows.length > 0
        ? mapRecord(rows[0] as Record<string, unknown>)
        : null;
    });
  }

  async listCommits(
    contributionId: string
  ): Promise<ContributionCommitRecord[]> {
    return this.readWithinBudget(async (read) => {
      const rows = await read(
        `SELECT * FROM knowledge_contribution_commits WHERE contribution_id = ${escapeValue(contributionId)} ORDER BY seq ASC LIMIT ${MAX_CONTRIBUTION_COMMITS_LIMIT}`
      );
      return rows.map((r) => mapCommitRecord(r as Record<string, unknown>));
    });
  }

  /**
   * Run a contribution's DOLT_DIFF read. When it fails, ask Dolt whether the
   * recorded base and head commits still exist; only a commit that is gone
   * (collected after its branch was deleted, bug.0107) becomes a typed
   * ContributionStateError (409). Every other failure, including a failed
   * probe or KnowledgeBusyError, rethrows the original error so it stays visible.
   */
  private async readContributionDiff<T>(
    query: (text: string) => Promise<readonly Record<string, unknown>[]>,
    rec: ContributionRecord,
    read: () => Promise<T>
  ): Promise<T> {
    try {
      return await read();
    } catch (error) {
      if (error instanceof KnowledgeBusyError) throw error;
      const refs = new Set([rec.baseCommit, rec.headCommit ?? rec.baseCommit]);
      let missing = false;
      try {
        for (const ref of refs) {
          const rows = await query(
            `SELECT commit_hash FROM dolt.commits WHERE commit_hash = ${escapeValue(ref)} LIMIT 1`
          );
          if (rows.length === 0) missing = true;
        }
      } catch {
        // The probe proves nothing; keep the original failure visible.
        throw error;
      }
      if (!missing) throw error;
      throw new ContributionStateError(
        `${rec.state} inbox ${rec.contributionId}: its commits were collected; diff unavailable`
      );
    }
  }

  async readParityContext(
    input: ReadParityContextInput
  ): Promise<ParityContext> {
    const refExpr = escapeRef(input.ref);
    const dedupe = (ids: readonly string[] | undefined): string[] => [
      ...new Set((ids ?? []).filter((id) => id.trim().length > 0)),
    ];
    const chunk = (ids: readonly string[]): string[][] => {
      const out: string[][] = [];
      for (let i = 0; i < ids.length; i += TOC_PARITY_QUERY_CHUNK_SIZE) {
        out.push(ids.slice(i, i + TOC_PARITY_QUERY_CHUNK_SIZE));
      }
      return out;
    };

    const contentIds = dedupe(input.includeContentsForIds);
    const contentSet = new Set(contentIds);
    const existenceOnlyIds = dedupe(input.targetIds).filter(
      (id) => !contentSet.has(id)
    );
    const edgeIds = dedupe(input.entryIds);

    return this.readWithinBudget(
      async (query) => {
        const readAll = async (): Promise<ParityContext> => {
          const knownEntryIds = new Set<string>();
          const entriesById = new Map<string, ParityEntrySnapshot>();

          for (const batch of chunk(contentIds)) {
            const inSql = batch.map((id) => escapeValue(id)).join(", ");
            const rows = await query(
              `SELECT id, entry_type, content FROM knowledge AS OF ${refExpr} WHERE id IN (${inSql})`
            );
            for (const r of rows) {
              const row = r as Record<string, unknown>;
              const id = String(row.id);
              knownEntryIds.add(id);
              entriesById.set(id, {
                id,
                entryType: String(row.entry_type ?? "finding"),
                content: String(row.content ?? ""),
              });
            }
          }

          for (const batch of chunk(existenceOnlyIds)) {
            const inSql = batch.map((id) => escapeValue(id)).join(", ");
            const rows = await query(
              `SELECT id FROM knowledge AS OF ${refExpr} WHERE id IN (${inSql})`
            );
            for (const r of rows) {
              knownEntryIds.add(String((r as Record<string, unknown>).id));
            }
          }

          const edgeMap = new Map<string, ParityCitationEdge>();
          for (const batch of chunk(edgeIds)) {
            const inSql = batch.map((id) => escapeValue(id)).join(", ");
            const rows = await query(
              `SELECT citing_id, cited_id, citation_type FROM citations AS OF ${refExpr} WHERE citing_id IN (${inSql}) OR cited_id IN (${inSql})`
            );
            for (const r of rows) {
              const row = r as Record<string, unknown>;
              const edge: ParityCitationEdge = {
                citingId: String(row.citing_id),
                citedId: String(row.cited_id),
                citationType: String(row.citation_type),
              };
              edgeMap.set(
                `${edge.citingId}\u0000${edge.citedId}\u0000${edge.citationType}`,
                edge
              );
            }
          }

          return {
            knownEntryIds,
            citations: Array.from(edgeMap.values()),
            entriesById,
          };
        };

        try {
          return await readAll();
        } catch (error) {
          if (error instanceof KnowledgeBusyError) throw error;
          if (input.ref !== "main") {
            let missing = false;
            try {
              const rows = await query(
                `SELECT commit_hash FROM dolt.commits WHERE commit_hash = ${escapeValue(input.ref)} LIMIT 1`
              );
              if (rows.length === 0) missing = true;
            } catch {
              throw error;
            }
            if (missing) {
              throw new ContributionStateError(
                `commit ${input.ref} was collected; parity context unavailable`
              );
            }
          }
          throw error;
        }
      },
      { rethrowQueryErrors: true }
    );
  }

  async previewMerge(
    contributionId: string
  ): Promise<ContributionMergePreview> {
    try {
      return await this.session.run(
        "contribution.merge_check",
        async (conn, _guard, owner) => {
          // Register before the first SQL. No mutation reconciliation is needed:
          // uncertain or dirty state is retained by the existing native owner.
          owner.registerReconciliation(() => previewMainIsClean(conn));
          return await previewContributionMerge(conn, contributionId);
        },
        { awaitSettlement: true }
      );
    } catch {
      // Unsupported engine, timeout, admission and uncertain cleanup are all
      // unknown; SQL details and native credentials never reach this surface.
      return unavailableMergePreview(contributionId);
    }
  }

  async diff(contributionId: string): Promise<ContributionDiffEntry[]> {
    const rows = await this.readWithinBudget(
      async (query) => {
        const metaRows = await query(
          `SELECT * FROM knowledge_contributions WHERE id = ${escapeValue(contributionId)} LIMIT 1`
        );
        if (metaRows.length === 0) {
          throw new ContributionNotFoundError(contributionId);
        }
        const rec = mapRecord(metaRows[0] as Record<string, unknown>);
        const toRef = rec.headCommit ?? rec.baseCommit;
        return this.readContributionDiff(query, rec, () =>
          query(
            `SELECT * FROM dolt_diff(${escapeRef(rec.baseCommit)}, ${escapeRef(toRef)}, 'knowledge')`
          )
        );
      },
      { rethrowQueryErrors: true }
    );
    return rows.map((r) => {
      const row = r as Record<string, unknown>;
      const diffType = String(row.diff_type ?? "modified");
      const before: Record<string, unknown> | null = row.from_id
        ? {
            id: row.from_id,
            title: row.from_title ?? null,
            content: row.from_content ?? null,
            useWhen: row.from_use_when ?? null,
            metricSpec: row.from_metric_spec ?? null,
            kpiBindings: row.from_kpi_bindings ?? null,
            entryType: row.from_entry_type ?? null,
            domain: row.from_domain ?? null,
            confidencePct: row.from_confidence_pct ?? null,
            tags: row.from_tags ?? null,
            evaluateAt: row.from_evaluate_at ?? null,
            resolutionStrategy: row.from_resolution_strategy ?? null,
            entityId: row.from_entity_id ?? null,
          }
        : null;
      const after: Record<string, unknown> | null = row.to_id
        ? {
            id: row.to_id,
            title: row.to_title ?? null,
            content: row.to_content ?? null,
            useWhen: row.to_use_when ?? null,
            metricSpec: row.to_metric_spec ?? null,
            kpiBindings: row.to_kpi_bindings ?? null,
            entryType: row.to_entry_type ?? null,
            domain: row.to_domain ?? null,
            confidencePct: row.to_confidence_pct ?? null,
            tags: row.to_tags ?? null,
            evaluateAt: row.to_evaluate_at ?? null,
            resolutionStrategy: row.to_resolution_strategy ?? null,
            entityId: row.to_entity_id ?? null,
          }
        : null;
      const rowId = String(row.to_id ?? row.from_id ?? "");
      return {
        changeType: diffType as ContributionDiffEntry["changeType"],
        rowId,
        before,
        after,
        ...(diffType === "modified"
          ? { changedFields: changedKnowledgeFields(row) }
          : {}),
      };
    });
  }

  async diffCitations(
    contributionId: string
  ): Promise<ContributionCitationDiffEntry[]> {
    const rows = await this.readWithinBudget(
      async (query) => {
        const metaRows = await query(
          `SELECT * FROM knowledge_contributions WHERE id = ${escapeValue(contributionId)} LIMIT 1`
        );
        if (metaRows.length === 0) {
          throw new ContributionNotFoundError(contributionId);
        }
        const rec = mapRecord(metaRows[0] as Record<string, unknown>);
        const toRef = rec.headCommit ?? rec.baseCommit;
        return this.readContributionDiff(query, rec, () =>
          query(
            `SELECT diff_type, from_citing_id, to_citing_id, from_cited_id, to_cited_id, from_citation_type, to_citation_type, from_context, to_context FROM dolt_diff(${escapeRef(rec.baseCommit)}, ${escapeRef(toRef)}, 'citations')`
          )
        );
      },
      { rethrowQueryErrors: true }
    );
    const edges: ContributionCitationDiffEntry[] = [];
    for (const r of rows) {
      const row = r as Record<string, unknown>;
      const diffType = String(row.diff_type ?? "modified");
      const changeType: ContributionCitationDiffEntry["changeType"] =
        diffType === "added" || diffType === "removed" ? diffType : "modified";
      // A removed edge exists only on the from side; otherwise read the after side.
      const side = changeType === "removed" ? "from" : "to";
      const citingId = row[`${side}_citing_id`];
      const citedId = row[`${side}_cited_id`];
      const citationType = row[`${side}_citation_type`];
      if (
        typeof citingId !== "string" ||
        typeof citedId !== "string" ||
        typeof citationType !== "string"
      ) {
        // Never hide an edge from review: an unreadable row fails the read.
        throw new Error(
          `contribution citation diff row is incomplete: ${contributionId}`
        );
      }
      const context = row[`${side}_context`];
      edges.push({
        changeType,
        citingId,
        citedId,
        citationType,
        context: typeof context === "string" ? context : null,
        ...describeCitation(citationType, "out"),
      });
    }
    return edges.sort(
      (a, b) =>
        a.citingId.localeCompare(b.citingId) ||
        a.citationType.localeCompare(b.citationType) ||
        a.citedId.localeCompare(b.citedId)
    );
  }

  async touchedIds(contributionId: string): Promise<ContributionTouchedIds> {
    const { headCommit, knowledgeRows, citationRows } =
      await this.readWithinBudget(async (query) => {
        const metaRows = await query(
          `SELECT * FROM knowledge_contributions WHERE id = ${escapeValue(contributionId)} LIMIT 1`
        );
        if (metaRows.length === 0) {
          throw new ContributionNotFoundError(contributionId);
        }
        const rec = mapRecord(metaRows[0] as Record<string, unknown>);
        const head = rec.headCommit ?? rec.baseCommit;
        if (!head.trim() || !rec.baseCommit.trim()) {
          throw new ContributionConflictError(
            "Contribution authorization diff is unproven",
            "CONTRIBUTION_MERGE_FAILED"
          );
        }
        const kRows = await query(
          `SELECT from_id, to_id FROM dolt_diff(${escapeRef(rec.baseCommit)}, ${escapeRef(head)}, 'knowledge')`
        );
        const cRows = await query(
          `SELECT from_citing_id, to_citing_id, from_cited_id, to_cited_id, from_citation_type, to_citation_type FROM dolt_diff(${escapeRef(rec.baseCommit)}, ${escapeRef(head)}, 'citations')`
        );
        return {
          headCommit: head,
          knowledgeRows: kRows,
          citationRows: cRows,
        };
      });
    const knowledgeIds = new Set<string>();
    for (const r of knowledgeRows) {
      const row = r as Record<string, unknown>;
      const ids = [row.from_id, row.to_id].filter((id) => id != null);
      if (
        !ids.length ||
        ids.some((id) => typeof id !== "string" || !id.trim())
      ) {
        throw new ContributionConflictError(
          "Contribution authorization diff is unproven",
          "CONTRIBUTION_MERGE_FAILED"
        );
      }
      for (const id of ids) knowledgeIds.add(id as string);
    }
    const citations: { citingId: string; citedId: string; citationType: string }[] = [];
    for (const r of citationRows) {
      const row = r as Record<string, unknown>;
      const before = citations.length;
      for (const side of ["from", "to"] as const) {
        const citingId = row[`${side}_citing_id`];
        const citedId = row[`${side}_cited_id`];
        const citationType = row[`${side}_citation_type`];
        if (citingId == null && citedId == null && citationType == null)
          continue;
        if (
          typeof citingId !== "string" ||
          !citingId.trim() ||
          typeof citedId !== "string" ||
          !citedId.trim() ||
          typeof citationType !== "string" ||
          !citationType.trim()
        ) {
          throw new ContributionConflictError(
            "Contribution authorization diff is unproven",
            "CONTRIBUTION_MERGE_FAILED"
          );
        }
        citations.push({ citingId, citedId, citationType });
      }
      if (citations.length === before) {
        throw new ContributionConflictError(
          "Contribution authorization diff is unproven",
          "CONTRIBUTION_MERGE_FAILED"
        );
      }
    }
    return { headCommit, knowledgeIds: [...knowledgeIds], citations };
  }

  async merge(input: {
    contributionId: string;
    principal: Principal;
    expectedHeadCommit?: string;
  }): Promise<{ commitHash: string }> {
    const rec = await this.getById(input.contributionId);
    if (!rec) throw new ContributionNotFoundError(input.contributionId);
    // IDEMPOTENT_ON_REPEAT: a merge can apply durably and still lose its
    // acknowledgement to a deadline, so the caller cannot tell "did not happen"
    // from "happened, ack lost". Replaying the already-applied transition
    // returns the recorded commit and reaps any branch the lost ack left
    // behind, instead of a 409 that makes durable work look like a conflict.
    if (rec.state === "merged" && rec.mergedCommit) {
      await this.reapAbandonedBranch("contribution.merge_repeat", rec.branch);
      return { commitHash: rec.mergedCommit };
    }
    if (rec.state !== "open") {
      throw new ContributionStateError(
        `contribution ${input.contributionId} is ${rec.state}`
      );
    }

    return await this.withBranch<{ commitHash: string }>(
      "contribution.merge",
      async (conn, owner) => {
        await conn.unsafe(`SELECT dolt_checkout('main')`);
        // An optimistic read before admission can become stale while queued.
        // Canonical state under this same guard decides whether DML may run.
        const current = await conn.unsafe(
          `SELECT * FROM knowledge_contributions WHERE id = ${escapeValue(input.contributionId)} LIMIT 1`
        );
        if (!current.length)
          throw new ContributionNotFoundError(input.contributionId);
        const rec = mapRecord(current[0] as Record<string, unknown>);
        if (rec.state === "merged" && rec.mergedCommit) {
          await this.reapBranch(conn, rec.branch);
          return { commitHash: rec.mergedCommit };
        }
        if (rec.state !== "open")
          throw new ContributionStateError(
            `contribution ${input.contributionId} is ${rec.state}`
          );

        // The immutable diff authorized by the caller must still name this branch.
        // This check follows canonical terminal-state reconciliation under the guard.
        if (input.expectedHeadCommit !== undefined) {
          if (
            !input.expectedHeadCommit.trim() ||
            (await currentHash(conn, rec.branch)) !== input.expectedHeadCommit
          ) {
            throw new ContributionConflictError(
              MERGE_HEAD_MOVED_MESSAGE,
              "CONTRIBUTION_HEAD_MOVED"
            );
          }
        }

        // Capture only this contribution's added outcome edges before its ref
        // can be reaped. Recompute against current MAIN after the native merge,
        // including hypotheses absent from the contribution's older base.
        const confidenceRows = await conn.unsafe(
          `SELECT DISTINCT to_cited_id AS hypothesis_id FROM dolt_diff(${escapeRef(rec.baseCommit)}, ${escapeRef(rec.headCommit ?? rec.baseCommit)}, 'citations') WHERE diff_type = 'added' AND to_citation_type IN ('validates', 'invalidates')`
        );
        const confidenceTargets = confidenceRows.map((row) => {
          if (typeof row.hypothesis_id !== "string" || !row.hypothesis_id)
            throw new Error("Contribution confidence target is unproven");
          return row.hypothesis_id;
        });

        let mergeCommit: string;
        let conflicts: number;
        try {
          const mergeRes = await conn.unsafe(
            `SELECT dolt_merge(${escapeRef(rec.branch)})`
          );
          const parsed = parseDoltMergeResult(
            mergeRes[0] as Record<string, unknown>
          );
          mergeCommit = parsed.commitHash;
          conflicts = parsed.conflicts;
        } catch (e: unknown) {
          // Doltgres throws on a conflicted merge (@autocommit rollback). Map it
          // to the human conflict message; anything else to the generic failure.
          const msg = e instanceof Error ? e.message : String(e);
          const isConflict = /conflict/i.test(msg);
          throw new ContributionConflictError(
            isConflict ? MERGE_CONFLICT_MESSAGE : MERGE_FAILED_MESSAGE,
            isConflict
              ? "CONTRIBUTION_MERGE_CONFLICT"
              : "CONTRIBUTION_MERGE_FAILED"
          );
        }

        // dolt_merge does NOT throw on data conflicts (bug.5120): it returns a
        // non-zero conflict count and leaves the working set conflicted and
        // uncommittable. If we proceeded, the later dolt_commit would throw an
        // untyped error that surfaces as an opaque 500 the inbox UI drops
        // silently, and the branch would linger as `open`. Abort so the working
        // set is clean for the next merge, then surface a typed 409.
        if (conflicts > 0) {
          try {
            await conn.unsafe(`SELECT dolt_merge('--abort')`);
          } catch {
            // Best-effort cleanup; the session runner also checks out main.
          }
          throw new ContributionConflictError(
            MERGE_CONFLICT_MESSAGE,
            "CONTRIBUTION_MERGE_CONFLICT"
          );
        }

        // Doltgres returns an empty hash on an already-merged ("everything up-to-date")
        // retry after a failed metadata phase; resolve main HEAD so merged_commit is
        // never persisted blank and IDEMPOTENT_ON_REPEAT stays intact.
        if (!mergeCommit) {
          mergeCommit = await currentHash(conn, "main");
        }

        return await owner.metadata(
          `contrib-merge: ${input.contributionId}`,
          async (conn) => {
            // This existing guarded metadata commit publishes confidence and
            // merged state together; the earlier native merge is already durable.
            for (const hypothesisId of confidenceTargets) {
              await recomputeConfidenceOnConn(conn, hypothesisId);
            }
            await conn.unsafe(
              `UPDATE knowledge_contributions SET state = 'merged', merged_commit = ${escapeValue(mergeCommit)}, resolved_at = now(), resolved_by = ${escapeValue(input.principal.id)} WHERE id = ${escapeValue(input.contributionId)}`
            );

            return { commitHash: mergeCommit };
          },
          (conn) => this.reapBranch(conn, rec.branch)
        );
      }
    );
  }

  async close(input: {
    contributionId: string;
    principal: Principal;
    reason: string;
  }): Promise<void> {
    const rec = await this.getById(input.contributionId);
    if (!rec) throw new ContributionNotFoundError(input.contributionId);
    // IDEMPOTENT_ON_REPEAT — see `merge`. A close whose UPDATE committed before
    // the ack was lost must stay closeable, or the admin is stuck with a row
    // they can neither close nor reopen and a branch nothing will ever reap.
    if (rec.state === "closed") {
      await this.reapAbandonedBranch(
        "contribution.close_repeat",
        rec.branch,
        (conn) => this.retireClosedBranch(conn, rec)
      );
      return;
    }
    if (rec.state !== "open") {
      throw new ContributionStateError(
        `contribution ${input.contributionId} is ${rec.state}`
      );
    }

    await this.withBranch<void>("contribution.close", async (conn, owner) => {
      await conn.unsafe(`SELECT dolt_checkout('main')`);
      // An optimistic read before admission can become stale while queued.
      // Canonical state under this same guard decides whether DML may run.
      const current = await conn.unsafe(
        `SELECT * FROM knowledge_contributions WHERE id = ${escapeValue(input.contributionId)} LIMIT 1`
      );
      if (!current.length)
        throw new ContributionNotFoundError(input.contributionId);
      const rec = mapRecord(current[0] as Record<string, unknown>);
      if (rec.state === "closed") {
        await this.retireClosedBranch(conn, rec);
        return;
      }
      if (rec.state !== "open")
        throw new ContributionStateError(
          `contribution ${input.contributionId} is ${rec.state}`
        );

      return await owner.metadata(
        `contrib-close: ${input.contributionId}`,
        async (conn) => {
          await conn.unsafe(
            `UPDATE knowledge_contributions SET state = 'closed', closed_reason = ${escapeValue(input.reason)}, resolved_at = now(), resolved_by = ${escapeValue(input.principal.id)} WHERE id = ${escapeValue(input.contributionId)}`
          );
        },
        (conn) => this.retireClosedBranch(conn, rec)
      );
    });
  }
}
