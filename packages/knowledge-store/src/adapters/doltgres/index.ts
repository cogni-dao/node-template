// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/adapters/doltgres`
 * Purpose: DoltgresKnowledgeStoreAdapter — Doltgres-backed implementation of KnowledgeStorePort.
 * Scope: Adapter only. Uses postgres.js sql.unsafe() for all queries (Doltgres doesn't support
 *   the extended query protocol that postgres.js uses for parameterized queries).
 * Invariants:
 *   - All CRUD via sql.unsafe() with escapeValue() for injection safety.
 *   - Dolt versioning functions (dolt_commit, dolt_log, dolt_diff, dolt_hashof) via sql.unsafe().
 *   - No Drizzle query builder for writes (parameterized queries fail on Doltgres).
 *   - Connection string injected, never from process.env (PACKAGES_NO_ENV).
 *   - Browse/Overview retain native capacity after caller deadline/abort; no snapshot claim.
 * Side-effects: IO (database reads/writes)
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/knowledge-data-plane.md
 * @public
 */

import {
  DoltBranchMutationUncertainError,
  runDoltBranchMutation,
} from "@cogni-dao/doltgres-admission";
import type { Sql } from "postgres";
import {
  KNOWLEDGE_HISTORY_READ_ROWS,
  type KnowledgeHistoryEntry,
  type KnowledgeHistoryRow,
  shapeKnowledgeHistory,
} from "../../domain/history.js";
import {
  KNOWLEDGE_BROWSE_PAGE_SIZE,
  type KnowledgeBrowsePage,
  type KnowledgeBrowseQuery,
  type KnowledgeIndexEntry,
  type KnowledgeNeighborhoodInput,
  type KnowledgeNeighborhoodResponse,
  type KnowledgeSearchInput,
  type KnowledgeSearchResponse,
  type KnowledgeSummary,
} from "../../contracts.js";
import { readBrowseWithinBudget } from "./browse-budget.js";
import {
  browseQuery,
  matchesBrowseFields,
  nextBrowseCursor,
  scanBrowseSearch,
  sortValue,
} from "../../domain/browse.js";
import { initializeConfidence } from "../../domain/confidence-policy.js";
import { stripDangerousControlChars } from "../../domain/sanitize.js";
import {
  type ActiveGoal,
  GOAL_ENTRY_TYPE,
  GOAL_RETIRING_EDGE,
  selectActiveGoals,
} from "../../domain/dao-goals.js";
import {
  GOVERNING_ENTRY_TYPES,
  type GoverningIndexRow,
  selectGoverningIndex,
} from "../../domain/governing.js";
import { readKnowledgeNeighborhoodFromSnapshot } from "../../domain/graph-neighborhood.js";
import type {
  KnowledgeGraphNode,
  KnowledgeGraphSnapshot,
} from "../../domain/knowledge-graph.js";
import {
  buildKnowledgeSearchIndex,
  filterKnowledgeIndexRows,
  type KnowledgeSearchCitationEdge,
  type KnowledgeSearchDocument,
  type KnowledgeSearchIndex,
  rankKnowledgeIndex,
  searchKnowledgeIndex,
  suggestKnowledgeIdsFromIndex,
} from "../../domain/search-index.js";
import type {
  Citation,
  CitationType,
  DoltCommit,
  DoltDiffEntry,
  Knowledge,
  NewCitation,
  NewKnowledge,
} from "../../domain/schemas.js";
import {
  citedEntryTypesFor,
  EDO_ENTRY_TYPES,
  HYPOTHESIS_TARGETED_EDGES,
  isWorkItemEndpointId,
  requiresEvaluateAt,
} from "../../domain/schemas.js";
import {
  assertKnowledgeReplay,
  KnowledgeWriteConflictError,
} from "../../domain/write-replay.js";
import {
  type CitationLinkPage,
  CitationTargetNotFoundError,
  CitationTypeMismatchError,
  type Domain,
  DomainAlreadyRegisteredError,
  DomainNotEmptyError,
  DomainNotRegisteredError,
  type DomainPatch,
  GoalRequiresContributionError,
  HypothesisMissingEvaluateAtError,
  KnowledgeBusyError,
  type KnowledgeStorePort,
  KnowledgeWriteOutcomeUnknownError,
  KnowledgeWriteScopeRequiredError,
  type KnowledgeWriteSession,
  type NewDomain,
} from "../../port/knowledge-store.port.js";
import type {
  DoltBranchSessionRunner,
  DoltWriteConnection,
} from "./session-admission.js";
import {
  assertDomainRegistered,
  escapeRef,
  escapeValue,
  insertColumnsSql,
  type SqlColumnValue,
  updateSetSql,
} from "./util.js";

/**
 * SCHEMA_REFINED_BY_READ_FILTER: with `edoReads: "hidden"`, default reads hide EDO
 * machinery. Plain equality on the short `entry_type` column, no LOWER()/ILIKE,
 * so it is safe on Doltgres.
 */
const EXCLUDE_EDO_SQL = `entry_type NOT IN (${EDO_ENTRY_TYPES.map((t) =>
  escapeValue(t)
).join(", ")})`;

/** Ids hydrated per round-trip by `searchKnowledge` (bounds memory per batch). */
const SEARCH_HYDRATE_BATCH = 25;
const MAX_LIST_KNOWLEDGE_LIMIT = 5000;
const MAX_SEARCH_KNOWLEDGE_LIMIT = 500;
const MAX_CITATIONS_BY_ENDPOINT_LIMIT = 1000;
const MAX_LOG_LIMIT = 500;

// ---------------------------------------------------------------------------
// Row mapping
// ---------------------------------------------------------------------------

function parseTagsColumn(raw: unknown): string[] | null {
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === "string");
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed)
        ? parsed.filter((v): v is string => typeof v === "string")
        : null;
    } catch {
      return null;
    }
  }
  return null;
}

function rowToKnowledge(row: Record<string, unknown>): Knowledge {
  return {
    id: row.id as string,
    domain: row.domain as string,
    entityId: (row.entity_id as string) ?? null,
    title: row.title as string,
    content: row.content as string,
    useWhen: (row.use_when as string) ?? null,
    entryType: row.entry_type as string,
    confidencePct:
      row.confidence_pct != null ? Number(row.confidence_pct) : null,
    sourceType: row.source_type as Knowledge["sourceType"],
    sourceRef: (row.source_ref as string) ?? null,
    tags: row.tags as string[] | null,
    evaluateAt: row.evaluate_at ? new Date(row.evaluate_at as string) : null,
    resolutionStrategy: (row.resolution_strategy as string) ?? null,
    metricSpec: (row.metric_spec as Record<string, unknown>) ?? null,
    kpiBindings: (row.kpi_bindings as Record<string, unknown>[]) ?? null,
    createdAt: row.created_at ? new Date(row.created_at as string) : undefined,
  };
}

function rowToDomain(row: Record<string, unknown>): Domain {
  const created = row.created_at;
  return {
    id: row.id as string,
    name: row.name as string,
    description: (row.description as string) ?? null,
    confidencePct: Number(row.confidence_pct ?? 40),
    entryCount: Number(row.entry_count ?? 0),
    createdAt:
      created instanceof Date ? created.toISOString() : String(created ?? ""),
  };
}

/**
 * Trusted server-side database executor; these operations construct and escape SQL.
 * The caller supplies the connection, not request-provided SQL. For mutations,
 * supply a callback bound to one already-admitted write scope: admission, scope
 * lifetime, commit and rollback remain the caller's responsibility.
 */
export type DomainSql = (
  query: string,
) => PromiseLike<readonly Record<string, unknown>[]>;

/** Read one domain with its live entry count; null when it is not registered. */
export async function getDoltgresDomain(
  query: DomainSql,
  id: string,
): Promise<Domain | null> {
  const rows = await query(
    `SELECT d.id, d.name, d.description, d.confidence_pct, d.created_at, COUNT(k.id) AS entry_count FROM domains d LEFT JOIN knowledge k ON k.domain = d.id WHERE d.id = ${escapeValue(id)} GROUP BY d.id, d.name, d.description, d.confidence_pct, d.created_at LIMIT 1`,
  );
  return rows.length === 0
    ? null
    : rowToDomain(rows[0] as Record<string, unknown>);
}

/** A postgres.js-shaped executor; only `unsafe` is used, with an escaped id. */
export interface KnowledgeHistorySql {
  unsafe(query: string): PromiseLike<readonly Record<string, unknown>[]>;
}

/**
 * Versions of one knowledge entry, newest first (task.0052, story.0023). The
 * reason is the contribution commit message; other writes fall back to the
 * Dolt message. Nodes and the operator call this instead of copying the SQL.
 */
export async function queryKnowledgeHistory(
  sql: KnowledgeHistorySql,
  id: string,
): Promise<KnowledgeHistoryEntry[]> {
  const rows = await sql.unsafe(
    `SELECT d.to_commit, d.to_commit_date, d.diff_type, l.message, l.committer, c.message AS contribution_message, c.principal_id AS contribution_principal, d.* FROM dolt_diff_knowledge d JOIN dolt_log l ON l.commit_hash = d.to_commit LEFT JOIN knowledge_contribution_commits c ON c.commit_hash = d.to_commit WHERE d.to_id = ${escapeValue(id)} AND d.to_commit <> 'WORKING' ORDER BY d.to_commit_date DESC LIMIT ${KNOWLEDGE_HISTORY_READ_ROWS}`,
  );
  return shapeKnowledgeHistory(rows as unknown as KnowledgeHistoryRow[]);
}

/** Update domain metadata within the caller's admitted scope; does not admit or commit. */
export async function updateDoltgresDomain(
  query: DomainSql,
  id: string,
  patch: DomainPatch,
): Promise<Domain> {
  const existing = await getDoltgresDomain(query, id);
  if (!existing) throw new DomainNotRegisteredError(id);
  const sets: string[] = [];
  if (patch.name !== undefined && patch.name !== existing.name)
    sets.push(`name = ${escapeValue(patch.name)}`);
  if (
    patch.description !== undefined &&
    patch.description !== existing.description
  )
    sets.push(`description = ${escapeValue(patch.description)}`);
  // A patch that changes nothing writes nothing: no DML, so no Dolt commit.
  if (sets.length === 0) return existing;
  await query(
    `UPDATE domains SET ${sets.join(", ")} WHERE id = ${escapeValue(id)}`,
  );
  const updated = await getDoltgresDomain(query, id);
  if (!updated) throw new Error(`domain ${id} not found after update`);
  return updated;
}

/** Delete an empty domain within the caller's admitted scope; never cascades or commits. */
export async function deleteDoltgresDomain(
  query: DomainSql,
  id: string,
): Promise<void> {
  const existing = await getDoltgresDomain(query, id);
  if (!existing) throw new DomainNotRegisteredError(id);
  if (existing.entryCount > 0)
    throw new DomainNotEmptyError(id, existing.entryCount);
  await query(`DELETE FROM domains WHERE id = ${escapeValue(id)}`);
}

function rowToCitation(row: Record<string, unknown>): Citation {
  return {
    id: row.id as string,
    citingId: row.citing_id as string,
    citedId: row.cited_id as string,
    citationType: row.citation_type as CitationType,
    context: (row.context as string) ?? null,
    createdAt: row.created_at ? new Date(row.created_at as string) : undefined,
  };
}

function knowledgeInsertColumns(entry: NewKnowledge): SqlColumnValue[] {
  const confidence = initializeConfidence(entry).confidencePct;
  return [
    { column: "id", value: entry.id },
    { column: "domain", value: entry.domain },
    { column: "entity_id", value: entry.entityId ?? undefined },
    { column: "title", value: stripDangerousControlChars(entry.title) },
    { column: "content", value: stripDangerousControlChars(entry.content) },
    {
      column: "use_when",
      value: entry.useWhen
        ? stripDangerousControlChars(entry.useWhen)
        : (entry.useWhen ?? undefined),
    },
    { column: "entry_type", value: entry.entryType ?? undefined },
    { column: "confidence_pct", value: confidence },
    { column: "source_type", value: entry.sourceType },
    { column: "source_ref", value: entry.sourceRef ?? undefined },
    { column: "tags", value: entry.tags ?? undefined },
    { column: "evaluate_at", value: entry.evaluateAt ?? undefined },
    { column: "metric_spec", value: entry.metricSpec ?? undefined },
    { column: "kpi_bindings", value: entry.kpiBindings ?? undefined },
    {
      column: "resolution_strategy",
      value: entry.resolutionStrategy ?? undefined,
    },
  ];
}

function knowledgeUpdateColumns(
  entry: Partial<NewKnowledge>
): SqlColumnValue[] {
  const columns: SqlColumnValue[] = [];
  const push = (column: string, key: keyof NewKnowledge): void => {
    if (!(key in entry)) return;
    // NO_NULL_CONFIDENCE_WRITES: never write confidence_pct = NULL. A nullish
    // value on update preserves the row's policy-managed confidence.
    if (key === "confidencePct" && entry[key] == null) return;
    const raw = entry[key];
    // PRESERVE_MARKDOWN_WHITESPACE: strip dangerous control chars from the
    // free-text fields on write (bug.5062), same as the insert path.
    const value =
      (key === "title" || key === "content" || key === "useWhen") &&
      typeof raw === "string"
        ? stripDangerousControlChars(raw)
        : raw;
    columns.push({ column, value });
  };

  push("domain", "domain");
  push("entity_id", "entityId");
  push("title", "title");
  push("content", "content");
  push("use_when", "useWhen");
  push("entry_type", "entryType");
  push("confidence_pct", "confidencePct");
  push("source_type", "sourceType");
  push("source_ref", "sourceRef");
  push("tags", "tags");
  push("evaluate_at", "evaluateAt");
  push("resolution_strategy", "resolutionStrategy");
  push("metric_spec", "metricSpec");
  push("kpi_bindings", "kpiBindings");
  return columns;
}

/**
 * Derive a deterministic citation id from the unique edge tuple.
 * Keeps idempotency stable across retries and matches the unique index.
 */
function citationId(
  citingId: string,
  citedId: string,
  type: CitationType
): string {
  return `${citingId}->${citedId}:${type}`;
}

/**
 * EDGE_TYPE_MATCHES_CITED_ENTRY_TYPE — strict edges that target hypotheses.
 * Mirrors HYPOTHESIS_TARGETED_EDGES from the domain layer.
 */
function expectedEntryTypeForEdge(
  type: CitationType
): readonly string[] | null {
  return HYPOTHESIS_TARGETED_EDGES.includes(type)
    ? citedEntryTypesFor(type)
    : null;
}

/**
 * HYPOTHESIS_HAS_EVALUATE_AT — adapter-level enforcement.
 * Rejects hypothesis rows that lack evaluate_at. Mirrors
 * DOMAIN_FK_ENFORCED_AT_WRITE pattern from task.5038.
 */
function assertHypothesisEvaluateAt(entry: NewKnowledge): void {
  if (requiresEvaluateAt(entry.entryType) && !entry.evaluateAt) {
    throw new HypothesisMissingEvaluateAtError(entry.id, entry.entryType);
  }
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface DoltgresAdapterConfig {
  /**
   * A postgres.js Sql instance connected to the node's knowledge database.
   * Must be created with `fetch_types: false` for non-superuser roles.
   */
  sql: Sql;
  /** Existing shared branch admission; ordinary reads never use it. */
  writerSession?: DoltBranchSessionRunner;
  /** One Browse/Overview deadline, including admission and both native reads. */
  browseTimeoutMs?: number;
  /** One whole-graph snapshot deadline, including admission and every native read. Default 30s. */
  graphTimeoutMs?: number;
  /** Warm revision-hash check deadline before serving the cached index stale. Default 1.5s. */
  searchRevisionDeadlineMs?: number;
  /** Short wait for an in-flight index rebuild before serving the warm index stale. Default 500ms. */
  searchRefreshGraceMs?: number;
  /** Maximum age of an unconfirmed cached search/index snapshot before callers wait cold. Default 900s. */
  searchMaxStaleMs?: number;
  /**
   * SCHEMA_REFINED_BY_READ_FILTER. `visible` (default) keeps every row in list
   * and search reads. `hidden` excludes EDO machinery rows (event, hypothesis,
   * decision, outcome) from them unless the call passes `includeEdo: true`.
   */
  edoReads?: "visible" | "hidden";
}

type RevisionTableName = "knowledge" | "citations";

interface RevisionCheckResult {
  head: string;
  changed: boolean;
  checkedFrom: string | null;
}

interface RevisionMemoCache<T> {
  memo: { revision: string; value: T; gen: number; confirmedAt: number } | null;
  inFlight: { revision: string; startedAt: number; promise: Promise<T> } | null;
  inFlightRevision: Promise<RevisionCheckResult> | null;
  revisionBackoffUntil: number;
  nextGen: number;
}

const DEFAULT_SEARCH_REVISION_DEADLINE_MS = 1_500;
const DEFAULT_SEARCH_REFRESH_GRACE_MS = 500;
const DEFAULT_SEARCH_MAX_STALE_MS = 900_000;
const UNSETTLED_REVISION_BACKOFF_MULTIPLIER = 4;

function isSettledPostgresError(
  error: unknown
): error is Error & { code?: unknown } {
  return error instanceof Error && error.name === "PostgresError";
}

function isUndefinedDiffSummaryError(error: unknown): boolean {
  if (!isSettledPostgresError(error)) return false;
  if (error.code === "42883") return true;
  return (
    /dolt_diff_summary/i.test(error.message) &&
    /does not exist|unknown function|not found/i.test(error.message)
  );
}

function matchesWatchedTable(
  rawTableName: unknown,
  tables: readonly RevisionTableName[]
): boolean {
  if (typeof rawTableName !== "string" || !rawTableName) return false;
  const normalized = rawTableName.toLowerCase();
  const bare = normalized.includes(".")
    ? normalized.slice(normalized.lastIndexOf(".") + 1)
    : normalized;
  return tables.includes(bare as RevisionTableName);
}

function toKnowledgeBusyError(error: unknown): KnowledgeBusyError {
  if (error instanceof KnowledgeBusyError) return error;
  return new KnowledgeBusyError(
    "Knowledge read deadline or capacity unavailable; retry shortly",
    "read_budget"
  );
}

function createRevisionMemoCache<T>(): RevisionMemoCache<T> {
  return {
    memo: null,
    inFlight: null,
    inFlightRevision: null,
    revisionBackoffUntil: 0,
    nextGen: 0,
  };
}

/** Exact browse totals remembered per (revision, filters); Next windows never recount. */
const BROWSE_TOTALS_REMEMBERED = 128;
/** A commit between the HEAD reads retries the graph snapshot at most this many times. */
const GRAPH_SNAPSHOT_ATTEMPTS = 3;

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export class DoltgresKnowledgeStoreAdapter implements KnowledgeStorePort {
  private sql: Sql | DoltWriteConnection;
  private readonly readSql: Sql;
  private readonly writerSession: DoltBranchSessionRunner | undefined;
  private scopeOpen = false;
  private readonly browseTimeoutMs: number;
  private readonly graphTimeoutMs: number;
  private readonly searchRevisionDeadlineMs: number;
  private readonly searchRefreshGraceMs: number;
  private readonly searchMaxStaleMs: number;
  private readonly browseTotals = new Map<string, number>();
  private readonly hideEdoReads: boolean;
  private diffSummarySupported: boolean | null = null;
  private readonly searchIndexCache =
    createRevisionMemoCache<KnowledgeSearchIndex>();
  private readonly searchIndexNonEdoCache =
    createRevisionMemoCache<KnowledgeSearchIndex>();
  private readonly indexRowsCache =
    createRevisionMemoCache<KnowledgeIndexEntry[]>();

  constructor(config: DoltgresAdapterConfig) {
    this.hideEdoReads = config.edoReads === "hidden";
    this.browseTimeoutMs = config.browseTimeoutMs ?? 15_000;
    if (!Number.isFinite(this.browseTimeoutMs) || this.browseTimeoutMs <= 0)
      throw new Error("browseTimeoutMs must be finite and positive");
    this.graphTimeoutMs = config.graphTimeoutMs ?? 30_000;
    if (!Number.isFinite(this.graphTimeoutMs) || this.graphTimeoutMs <= 0)
      throw new Error("graphTimeoutMs must be finite and positive");
    this.searchRevisionDeadlineMs =
      config.searchRevisionDeadlineMs ?? DEFAULT_SEARCH_REVISION_DEADLINE_MS;
    if (
      !Number.isFinite(this.searchRevisionDeadlineMs) ||
      this.searchRevisionDeadlineMs <= 0
    )
      throw new Error("searchRevisionDeadlineMs must be finite and positive");
    this.searchRefreshGraceMs =
      config.searchRefreshGraceMs ?? DEFAULT_SEARCH_REFRESH_GRACE_MS;
    if (
      !Number.isFinite(this.searchRefreshGraceMs) ||
      this.searchRefreshGraceMs <= 0
    )
      throw new Error("searchRefreshGraceMs must be finite and positive");
    this.searchMaxStaleMs =
      config.searchMaxStaleMs ?? DEFAULT_SEARCH_MAX_STALE_MS;
    if (!Number.isFinite(this.searchMaxStaleMs) || this.searchMaxStaleMs <= 0)
      throw new Error("searchMaxStaleMs must be finite and positive");
    this.sql = config.sql;
    this.readSql = config.sql;
    this.writerSession = config.writerSession;
    this.writerSession?.assertIndependentReadClient(config.sql);
  }

  private assertWriteScope(): void {
    if (!this.scopeOpen) throw new KnowledgeWriteScopeRequiredError();
  }

  private runRead<T>(
    timeoutMs: number,
    signal: AbortSignal | undefined,
    run: (
      read: (text: string) => Promise<readonly Record<string, unknown>[]>
    ) => Promise<T>
  ): Promise<T> {
    if (this.scopeOpen) {
      return run(
        async (text) =>
          (await this.sql.unsafe(text)) as readonly Record<string, unknown>[]
      );
    }
    return readBrowseWithinBudget(this.readSql, timeoutMs, signal, run);
  }

  async withWrite<T>(
    input: { operationId: string; message: string },
    run: (write: KnowledgeWriteSession) => Promise<T>
  ): Promise<T> {
    if (this.scopeOpen || !this.writerSession)
      throw new KnowledgeWriteScopeRequiredError();
    const writer = this.writerSession;
    try {
      return await writer.run(
        "knowledge.logical_write",
        async (conn, guard, owner) => {
          const result = await runDoltBranchMutation(conn, {
            ...input,
            guard,
            onReconcile: owner.registerReconciliation,
            onCommitted: owner.committed,
            onSessionUncertain: (error) => writer.retire(conn, error),
            run: async (scopedConnection) => {
              const scoped = new DoltgresKnowledgeStoreAdapter({
                sql: this.readSql,
              });
              scoped.sql = {
                unsafe: async (query: string) =>
                  await scopedConnection.unsafe(query),
              };
              scoped.scopeOpen = true;
              try {
                return await run(scoped);
              } finally {
                scoped.scopeOpen = false;
              }
            },
          });
          return result.value;
        },
        input
      );
    } catch (error) {
      if (error instanceof DoltBranchMutationUncertainError)
        throw new KnowledgeWriteOutcomeUnknownError(
          error.operationId,
          error.branch,
          error.commitHash
        );
      throw error;
    }
  }

  // --- Read ---

  async browseKnowledge(
    input: KnowledgeBrowseQuery,
    options?: { signal?: AbortSignal }
  ): Promise<KnowledgeBrowsePage> {
    return this.readBrowse(input, "browse", options?.signal);
  }

  async overviewKnowledge(
    input: Omit<KnowledgeBrowseQuery, "search">,
    options?: { signal?: AbortSignal }
  ): Promise<KnowledgeBrowsePage> {
    return this.readBrowse(input, "overview", options?.signal);
  }

  private async readBrowse(
    input: KnowledgeBrowseQuery,
    operation: "browse" | "overview",
    signal?: AbortSignal
  ): Promise<KnowledgeBrowsePage> {
    const { query, signature, position } = browseQuery(input, operation);
    const columns = {
      id: "id",
      domain: "domain",
      entryType: "entry_type",
      confidencePct: "COALESCE(confidence_pct, -1)",
      sourceType: "source_type",
      // NOW() retains hidden nanoseconds; native timestamp text exposes only
      // microseconds. Order, seek and cursor must share that public precision.
      createdAt: "date_trunc('microseconds', created_at)",
    } as const;
    const column = columns[query.sort];
    // Filters (counted for the exact total) and the seek predicate are separate.
    const filters: string[] = [];
    for (const [values, field] of [
      [query.domains, "domain"],
      [query.entryTypes, "entry_type"],
      [query.sourceTypes, "source_type"],
    ] as const) {
      if (values.length)
        filters.push(`${field} IN (${values.map(escapeValue).join(", ")})`);
    }
    const seekAfter = (after: { id: string; value: string | number }) => {
      const idAfter = `id > ${escapeValue(after.id)}`;
      if (query.sort === "createdAt" && after.value === "") {
        const nullTail = `(created_at IS NULL AND ${idAfter})`;
        return query.direction === "asc"
          ? `(created_at IS NOT NULL OR ${nullTail})`
          : nullTail;
      }
      const literal =
        typeof after.value === "number"
          ? String(after.value)
          : escapeValue(after.value);
      const operator = query.direction === "asc" ? ">" : "<";
      const nullTail =
        query.sort === "createdAt" && query.direction === "desc"
          ? " OR created_at IS NULL"
          : "";
      return `(${column} ${operator} ${literal} OR (${column} = ${literal} AND ${idAfter})${nullTail})`;
    };
    const nullOrder =
      query.sort === "createdAt"
        ? query.direction === "asc"
          ? " NULLS FIRST"
          : " NULLS LAST"
        : "";
    // The exact total counts the filters only, never the cursor position.
    const filterWhere = filters.length ? ` WHERE ${filters.join(" AND ")}` : "";
    const search = query.search?.toLowerCase();
    const fields = `id, domain, entity_id, title, entry_type, confidence_pct, source_type, use_when, created_at, CAST(date_trunc('microseconds', created_at) AS TEXT) AS browse_created_at${search ? ", content" : ""}`;
    const selectAfter = (
      after: { id: string; value: string | number } | undefined,
      limit: number
    ) => {
      const conditions = after ? [...filters, seekAfter(after)] : filters;
      const where = conditions.length
        ? `WHERE ${conditions.join(" AND ")}`
        : "";
      return `SELECT ${fields} FROM knowledge ${where} ORDER BY ${column} ${query.direction.toUpperCase()}${nullOrder}, id ASC LIMIT ${limit}`;
    };
    const toSummary = (row: Record<string, unknown>): KnowledgeSummary => ({
      id: String(row.id),
      domain: String(row.domain),
      entityId: row.entity_id == null ? null : String(row.entity_id),
      title: String(row.title),
      useWhen: row.use_when == null ? null : String(row.use_when),
      entryType: String(row.entry_type),
      confidencePct:
        row.confidence_pct == null ? null : Number(row.confidence_pct),
      sourceType: String(row.source_type),
      createdAt: row.created_at
        ? new Date(row.created_at as string).toISOString()
        : null,
    });
    // The driver Date loses sub-millisecond precision. Keysets must compare
    // the native microsecond key, not the display ISO value.
    const keyOf = (row: Record<string, unknown>) => ({
      id: String(row.id),
      value:
        query.sort === "createdAt"
          ? String(row.browse_created_at ?? "")
              .replace(" ", "T")
              .replace(/([+-]\d{2})$/, "$1:00")
          : sortValue(toSummary(row), query.sort),
    });
    const { window, revision, total } = await readBrowseWithinBudget(
      this.readSql,
      this.browseTimeoutMs,
      signal,
      async (read) => {
        const heads = await read("SELECT dolt_hashof('HEAD') as hash");
        const revision = heads[0]?.hash;
        if (typeof revision !== "string" || !revision)
          throw new KnowledgeBusyError(
            "Knowledge revision unavailable; retry shortly"
          );
        // A search matches in the app (Doltgres has no ILIKE and LOWER()
        // panics on out-of-line TEXT), over bounded keyset batches after the
        // cursor (SEARCH_SCAN_BOUNDED), never one LIMIT-page of candidates.
        let window: {
          matches: Record<string, unknown>[];
          scannedRows: number;
          resumeAfter?: Record<string, unknown>;
        };
        if (search) {
          window = await scanBrowseSearch(
            (after, limit) =>
              read(selectAfter(after ? keyOf(after) : position, limit)),
            (row) =>
              matchesBrowseFields(
                [
                  row.id,
                  row.title,
                  row.content,
                  row.domain,
                  row.entry_type,
                  row.entity_id,
                ],
                search
              )
          );
        } else {
          const rows = await read(
            selectAfter(position, KNOWLEDGE_BROWSE_PAGE_SIZE + 1)
          );
          const matches = rows.slice(0, KNOWLEDGE_BROWSE_PAGE_SIZE);
          const last = matches.at(-1);
          window = {
            matches,
            scannedRows: matches.length,
            ...(rows.length > KNOWLEDGE_BROWSE_PAGE_SIZE &&
              last && { resumeAfter: last }),
          };
        }
        const totalKey = `${revision}\u0000${filterWhere}`;
        let total = this.browseTotals.get(totalKey);
        if (total === undefined) {
          const counted = await read(
            `SELECT COUNT(*) AS total FROM knowledge${filterWhere}`
          );
          total = Number(counted[0]?.total ?? 0);
          this.browseTotals.set(totalKey, total);
          if (this.browseTotals.size > BROWSE_TOTALS_REMEMBERED) {
            const oldest = this.browseTotals.keys().next().value;
            if (oldest !== undefined) this.browseTotals.delete(oldest);
          }
        }
        return { window, revision, total };
      }
    );
    const resume = window.resumeAfter;
    return {
      revision,
      items: window.matches.map(toSummary),
      scannedRows: window.scannedRows,
      total,
      nextCursor: resume
        ? nextBrowseCursor(
            signature,
            toSummary(resume),
            query.sort,
            keyOf(resume).value
          )
        : null,
    };
  }

  async getKnowledge(id: string): Promise<Knowledge | null> {
    const rows = await this.runRead(
      this.browseTimeoutMs,
      undefined,
      (read) =>
        read(`SELECT * FROM knowledge WHERE id = ${escapeValue(id)} LIMIT 1`)
    );
    return rows.length > 0
      ? rowToKnowledge(rows[0] as Record<string, unknown>)
      : null;
  }

  async listKnowledge(
    domain: string,
    opts?: {
      tags?: string[];
      limit?: number;
      q?: string;
      includeEdo?: boolean;
    }
  ): Promise<Knowledge[]> {
    const conditions = [`domain = ${escapeValue(domain)}`];
    if (this.hideEdoReads && !opts?.includeEdo) conditions.push(EXCLUDE_EDO_SQL);

    if (opts?.tags && opts.tags.length > 0) {
      // Doltgres doesn't support JSONB @> operator yet.
      // Fallback: cast tags to text and use LIKE matching.
      const tagConditions = opts.tags.map(
        (tag) => `CAST(tags AS TEXT) LIKE ${escapeValue(`%"${tag}"%`)}`
      );
      conditions.push(`(${tagConditions.join(" OR ")})`);
    }

    const rawLimit = opts?.limit ?? 100;
    if (!Number.isFinite(rawLimit)) {
      throw new Error("listKnowledge limit must be finite");
    }
    if (rawLimit <= 0) return [];
    const limit = Math.min(Math.floor(rawLimit), MAX_LIST_KNOWLEDGE_LIMIT);
    const needle = opts?.q?.trim().toLowerCase();

    // `q` matches case-insensitively in the APP LAYER, not in Doltgres SQL —
    // the same idiom `searchKnowledge` already uses, and for the same reason:
    // Doltgres has no ILIKE, and LOWER() panics on out-of-line TEXT storage
    // (*val.TextStorage). `use_when` is a `text` column too, so it carries the
    // same hazard; there is no SQL case-folding idiom in this adapter that is
    // proven safe on `text`. Fetch with a high safety rail (5000) to prevent
    // unbounded scans while preserving matches across normal shelves.
    if (needle) {
      const rows = await this.runRead(
        this.browseTimeoutMs,
        undefined,
        (read) =>
          read(
            `SELECT * FROM knowledge WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC LIMIT ${MAX_LIST_KNOWLEDGE_LIMIT}`
          )
      );
      const matched: Knowledge[] = [];
      for (const r of rows) {
        const entry = rowToKnowledge(r as Record<string, unknown>);
        // A null trigger never matches: an entry with no `useWhen` has not
        // stated a situation, so it cannot claim to fit the caller's.
        if (!entry.useWhen?.toLowerCase().includes(needle)) continue;
        matched.push(entry);
        if (matched.length >= limit) break;
      }
      return matched;
    }

    const rows = await this.runRead(
      this.browseTimeoutMs,
      undefined,
      (read) =>
        read(
          `SELECT * FROM knowledge WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC LIMIT ${limit}`
        )
    );
    return rows.map((r) => rowToKnowledge(r as Record<string, unknown>));
  }

  private async readHeadRevision(
    read: (text: string) => Promise<readonly Record<string, unknown>[]>
  ): Promise<string> {
    const rows = await read("SELECT dolt_hashof('HEAD') as hash");
    const hash = rows[0]?.hash;
    if (typeof hash !== "string" || !hash) {
      throw new KnowledgeBusyError(
        "Knowledge revision unavailable; retry shortly"
      );
    }
    return hash;
  }

  private async didTablesChange(
    read: (text: string) => Promise<readonly Record<string, unknown>[]>,
    fromHead: string,
    toHead: string,
    tables: readonly RevisionTableName[]
  ): Promise<boolean> {
    if (fromHead === toHead) return false;
    if (this.diffSummarySupported === false) return true;
    let rows: readonly Record<string, unknown>[];
    try {
      rows = await read(
        `SELECT from_table_name, to_table_name FROM dolt_diff_summary(${escapeValue(fromHead)}, ${escapeValue(toHead)})`
      );
    } catch (error) {
      if (isSettledPostgresError(error)) {
        if (isUndefinedDiffSummaryError(error)) {
          this.diffSummarySupported = false;
        }
        return true;
      }
      throw error;
    }
    this.diffSummarySupported = true;
    return rows.some(
      (row) =>
        matchesWatchedTable(row.from_table_name, tables) ||
        matchesWatchedTable(row.to_table_name, tables)
    );
  }

  private async waitWithinGrace<T>(
    promise: Promise<T>,
    graceMs: number
  ): Promise<{ ok: true; value: T } | { ok: false }> {
    if (graceMs <= 0) return { ok: false };
    return await new Promise<{ ok: true; value: T } | { ok: false }>(
      (resolve) => {
        let settled = false;
        const finish = (outcome: { ok: true; value: T } | { ok: false }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(outcome);
        };
        const timer = setTimeout(() => finish({ ok: false }), graceMs);
        timer.unref?.();
        promise.then(
          (value) => finish({ ok: true, value }),
          () => finish({ ok: false })
        );
      }
    );
  }

  private checkRevisionForCache<T>(
    cache: RevisionMemoCache<T>,
    tables: readonly RevisionTableName[],
    knownRevision: string | null,
    timeoutMs: number,
    warm: boolean
  ): Promise<RevisionCheckResult> {
    if (warm && cache.inFlightRevision) return cache.inFlightRevision;
    const probe = (async (): Promise<RevisionCheckResult> => {
      try {
        return await readBrowseWithinBudget(
          this.readSql,
          timeoutMs,
          undefined,
          async (read) => {
            const head = await this.readHeadRevision(read);
            if (knownRevision === null) {
              return { head, changed: true, checkedFrom: null };
            }
            if (head === knownRevision) {
              return { head, changed: false, checkedFrom: knownRevision };
            }
            const changed = await this.didTablesChange(
              read,
              knownRevision,
              head,
              tables
            );
            return { head, changed, checkedFrom: knownRevision };
          },
          warm
            ? {
                subLane: "search_revision",
                subLaneWidth: 1,
                subLaneMaxWaiting: 1,
                rethrowQueryErrors: true,
              }
            : { rethrowQueryErrors: true }
        );
      } catch (error) {
        if (warm) {
          const backoffMs = isSettledPostgresError(error)
            ? this.searchRevisionDeadlineMs
            : UNSETTLED_REVISION_BACKOFF_MULTIPLIER *
              this.searchRevisionDeadlineMs;
          cache.revisionBackoffUntil = Math.max(
            cache.revisionBackoffUntil,
            Date.now() + backoffMs
          );
        }
        throw toKnowledgeBusyError(error);
      }
    })();
    if (warm) {
      cache.inFlightRevision = probe;
      const clearProbe = () => {
        if (cache.inFlightRevision === probe) {
          cache.inFlightRevision = null;
        }
      };
      void probe.then(clearProbe, clearProbe);
    }
    return probe;
  }

  private startRevisionLoad<T>(
    cache: RevisionMemoCache<T>,
    tables: readonly RevisionTableName[],
    subLane: string,
    initialRevision: string,
    load: (
      read: (text: string) => Promise<readonly Record<string, unknown>[]>
    ) => Promise<T>
  ): { revision: string; startedAt: number; promise: Promise<T> } {
    const gen = ++cache.nextGen;
    const startedAt = Date.now();
    let inflightEntry: {
      revision: string;
      startedAt: number;
      promise: Promise<T>;
    } | null = null;
    const promise = (async (): Promise<T> => {
      try {
        const loaded = await readBrowseWithinBudget(
          this.readSql,
          this.graphTimeoutMs,
          undefined,
          async (read) => {
            for (let attempt = 0; attempt < GRAPH_SNAPSHOT_ATTEMPTS; attempt++) {
              const before =
                attempt === 0
                  ? initialRevision
                  : await this.readHeadRevision(read);
              const value = await load(read);
              const after = await this.readHeadRevision(read);
              if (
                after === before ||
                !(await this.didTablesChange(read, before, after, tables))
              ) {
                return { revision: after, value };
              }
            }
            throw new KnowledgeBusyError(
              "Knowledge changed during search index read; retry shortly"
            );
          },
          {
            subLane,
            subLaneWidth: 1,
            rethrowQueryErrors: true,
          }
        );
        if (!cache.memo || gen > cache.memo.gen) {
          cache.memo = { ...loaded, gen, confirmedAt: Date.now() };
        }
        return loaded.value;
      } catch (error) {
        throw toKnowledgeBusyError(error);
      } finally {
        if (cache.inFlight === inflightEntry) {
          cache.inFlight = null;
        }
      }
    })();

    inflightEntry = { revision: initialRevision, startedAt, promise };
    cache.inFlight = inflightEntry;
    // Prevent unhandled rejections when warm callers serve stale while a background refresh fails;
    // keep `inflightEntry.promise` raw so cold callers still observe rejections.
    void promise.catch(() => undefined);
    return inflightEntry;
  }

  private async getRevisionMemo<T>(
    cache: RevisionMemoCache<T>,
    options: { tables: readonly RevisionTableName[]; subLane: string },
    load: (
      read: (text: string) => Promise<readonly Record<string, unknown>[]>
    ) => Promise<T>
  ): Promise<T> {
    if (this.scopeOpen) {
      return load(
        async (text) =>
          (await this.sql.unsafe(text)) as readonly Record<string, unknown>[]
      );
    }

    const warmMemo =
      cache.memo && Date.now() - cache.memo.confirmedAt <= this.searchMaxStaleMs
        ? cache.memo
        : null;
    if (warmMemo) {
      if (cache.inFlight) {
        const remaining = Math.max(
          0,
          this.searchRefreshGraceMs - (Date.now() - cache.inFlight.startedAt)
        );
        const settled = await this.waitWithinGrace(
          cache.inFlight.promise,
          remaining
        );
        return settled.ok
          ? settled.value
          : (cache.memo?.value ?? warmMemo.value);
      }
      if (Date.now() < cache.revisionBackoffUntil) {
        return cache.memo?.value ?? warmMemo.value;
      }
      const revResult = await this.waitWithinGrace(
        this.checkRevisionForCache(
          cache,
          options.tables,
          warmMemo.revision,
          this.searchRevisionDeadlineMs,
          true
        ),
        this.searchRevisionDeadlineMs
      );
      if (!revResult.ok) {
        if (Date.now() >= cache.revisionBackoffUntil) {
          cache.revisionBackoffUntil =
            Date.now() +
            UNSETTLED_REVISION_BACKOFF_MULTIPLIER *
              this.searchRevisionDeadlineMs;
        }
        return cache.memo?.value ?? warmMemo.value;
      }
      const { head: currentRev, changed, checkedFrom } = revResult.value;
      if (cache.memo && cache.memo.revision === currentRev) {
        cache.memo.confirmedAt = Date.now();
        return cache.memo.value;
      }
      if (!changed && cache.memo && cache.memo.revision === checkedFrom) {
        cache.memo.revision = currentRev;
        cache.memo.confirmedAt = Date.now();
        return cache.memo.value;
      }
      const entry =
        cache.inFlight ??
        this.startRevisionLoad(
          cache,
          options.tables,
          options.subLane,
          currentRev,
          load
        );
      const remaining = Math.max(
        0,
        this.searchRefreshGraceMs - (Date.now() - entry.startedAt)
      );
      const settled = await this.waitWithinGrace(entry.promise, remaining);
      return settled.ok ? settled.value : (cache.memo?.value ?? warmMemo.value);
    }

    const { head, changed, checkedFrom } = await this.checkRevisionForCache(
      cache,
      options.tables,
      cache.memo?.revision ?? null,
      this.graphTimeoutMs,
      false
    );
    if (cache.memo && cache.memo.revision === head) {
      cache.memo.confirmedAt = Date.now();
      return cache.memo.value;
    }
    if (!changed && cache.memo && cache.memo.revision === checkedFrom) {
      cache.memo.revision = head;
      cache.memo.confirmedAt = Date.now();
      return cache.memo.value;
    }
    if (cache.inFlight && cache.inFlight.revision === head) {
      return cache.inFlight.promise;
    }
    return this.startRevisionLoad(
      cache,
      options.tables,
      options.subLane,
      head,
      load
    ).promise;
  }

  private async getSearchIndex(
    includeEdo?: boolean
  ): Promise<KnowledgeSearchIndex> {
    const excludeEdo = this.hideEdoReads && !includeEdo;
    const cache = excludeEdo
      ? this.searchIndexNonEdoCache
      : this.searchIndexCache;
    return this.getRevisionMemo(
      cache,
      { tables: ["knowledge", "citations"], subLane: "search_index" },
      async (read) => {
        // Projected SQL with no ILIKE/LOWER() on TEXT (Doltgres panics on *val.TextStorage).
        // Exclude raw HTML/JS visual bodies in SQL so they are never transferred or tokenized.
        // When `edoReads: "hidden"` and `!includeEdo`, push plain `entry_type NOT IN` into SQL
        // so EDO machinery content is never read into the index.
        const whereClause = excludeEdo ? ` WHERE ${EXCLUDE_EDO_SQL}` : "";
        const docRows = await read(
          `SELECT id, domain, entry_type, title, use_when, tags, CASE WHEN entry_type = 'html' THEN '' ELSE content END AS content, created_at FROM knowledge${whereClause} ORDER BY created_at DESC`
        );
        const citationRows = await read(
          "SELECT citing_id, cited_id, citation_type FROM citations ORDER BY citing_id, cited_id, citation_type"
        );
        const docs: KnowledgeSearchDocument[] = docRows.map((row) => {
          const parsedTime = row.created_at
            ? new Date(String(row.created_at)).getTime()
            : 0;
          const entryType = (row.entry_type as string | null) ?? "finding";
          return {
            id: String(row.id),
            domain: String(row.domain),
            title: String(row.title),
            content: entryType === "html" ? "" : String(row.content ?? ""),
            useWhen: (row.use_when as string | null) ?? null,
            entryType,
            tags: parseTagsColumn(row.tags),
            createdAtMs: Number.isFinite(parsedTime) ? parsedTime : 0,
          };
        });
        const citations: KnowledgeSearchCitationEdge[] = citationRows.map(
          (row) => ({
            citingId: String(row.citing_id),
            citedId: String(row.cited_id),
            citationType: String(row.citation_type),
          })
        );
        return buildKnowledgeSearchIndex(docs, citations);
      }
    );
  }

  private async getIndexRows(): Promise<KnowledgeIndexEntry[]> {
    return this.getRevisionMemo(
      this.indexRowsCache,
      { tables: ["knowledge"], subLane: "knowledge_index" },
      async (read) => {
        // Projected metadata columns only; never SELECT * or content (INDEX_BUILT_BY_OWN_QUERY).
        // Match `listKnowledge` EDO visibility when `edoReads: "hidden"`.
        const whereClause = this.hideEdoReads
          ? ` WHERE ${EXCLUDE_EDO_SQL}`
          : "";
        const rows = await read(
          `SELECT id, domain, entry_type, title, use_when FROM knowledge${whereClause} ORDER BY created_at DESC`
        );
        return rows.map((row) => ({
          id: String(row.id),
          domain: String(row.domain),
          entryType: (row.entry_type as string | null) ?? "finding",
          title: String(row.title),
          useWhen: (row.use_when as string | null) ?? null,
        }));
      }
    );
  }

  async searchKnowledgeRanked(
    input: KnowledgeSearchInput
  ): Promise<KnowledgeSearchResponse> {
    return searchKnowledgeIndex(
      await this.getSearchIndex(input.includeEdo),
      input
    );
  }

  async suggestKnowledgeIds(
    missingId: string,
    opts?: { limit?: number }
  ): Promise<string[]> {
    // Exact-ID reads can target EDO rows directly, so suggestions search the full index.
    return suggestKnowledgeIdsFromIndex(
      await this.getSearchIndex(true),
      missingId,
      opts
    );
  }

  async listKnowledgeIndex(opts?: {
    domain?: string;
    q?: string;
    limit?: number;
    useWhenOnly?: boolean;
  }): Promise<KnowledgeIndexEntry[]> {
    return filterKnowledgeIndexRows(await this.getIndexRows(), opts);
  }

  async readKnowledgeNeighborhood(
    input: KnowledgeNeighborhoodInput
  ): Promise<KnowledgeNeighborhoodResponse> {
    const snapshot = await this.readKnowledgeGraphSnapshot();
    return readKnowledgeNeighborhoodFromSnapshot(snapshot, input);
  }

  async searchKnowledge(
    domain: string,
    query: string,
    opts?: { limit?: number; includeEdo?: boolean }
  ): Promise<Knowledge[]> {
    const rawLimit = opts?.limit ?? 20;
    if (!Number.isFinite(rawLimit) || rawLimit <= 0) return [];
    const limit = Math.min(Math.floor(rawLimit), MAX_SEARCH_KNOWLEDGE_LIMIT);
    // Use `rankKnowledgeIndex` directly with unbounded maxLimit so caller `limit + 1`
    // pagination sentinels (e.g. MCP `limit: 21`) never get silently clamped at 20.
    // Keep `getSearchIndex` outside the hydration `runRead` to avoid nested permits.
    const ranked = rankKnowledgeIndex(
      await this.getSearchIndex(opts?.includeEdo),
      {
        domain,
        query,
        limit,
        includeRelated: false,
      },
      Number.POSITIVE_INFINITY
    );
    if (ranked.items.length === 0) return [];
    const ids = ranked.items.map((item) => item.id);
    const byId = new Map<string, Knowledge>();
    await this.runRead(this.browseTimeoutMs, undefined, async (read) => {
      for (let i = 0; i < ids.length; i += SEARCH_HYDRATE_BATCH) {
        const batch = ids.slice(i, i + SEARCH_HYDRATE_BATCH);
        const escaped = batch.map((id) => escapeValue(id)).join(", ");
        const rows = await read(
          `SELECT * FROM knowledge WHERE id IN (${escaped})`
        );
        for (const r of rows) {
          const entry = rowToKnowledge(r as Record<string, unknown>);
          if (entry.domain === domain) byId.set(entry.id, entry);
        }
      }
    });
    const ordered: Knowledge[] = [];
    for (const id of ids) {
      const entry = byId.get(id);
      if (entry) ordered.push(entry);
    }
    return ordered;
  }

  async listGoverningIndex(): Promise<GoverningIndexRow[]> {
    // Two narrow main-plane reads, no per-domain page (INDEX_BUILT_BY_OWN_QUERY,
    // bug.5350): run sequentially inside one admission permit so one permit
    // holds at most one connection.
    const types = GOVERNING_ENTRY_TYPES.map((t) => escapeValue(t)).join(", ");
    const { rows, edges } = await this.runRead(
      this.browseTimeoutMs,
      undefined,
      async (read) => {
        const r = await read(
          `SELECT id, domain, entry_type, use_when FROM knowledge WHERE entry_type IN (${types})`
        );
        const e = await read(
          `SELECT cited_id, citation_type FROM citations WHERE citation_type = ${escapeValue("supersedes")}`
        );
        return { rows: r, edges: e };
      }
    );
    return selectGoverningIndex(
      rows.map((r) => {
        const row = r as Record<string, unknown>;
        return {
          id: row.id as string,
          domain: row.domain as string,
          entryType: row.entry_type as string,
          useWhen: (row.use_when as string | null) ?? null,
        };
      }),
      edges.map((e) => {
        const edge = e as Record<string, unknown>;
        return {
          citedId: edge.cited_id as string,
          citationType: edge.citation_type as string,
        };
      })
    );
  }

  async listActiveGoals(signal?: AbortSignal): Promise<ActiveGoal[]> {
    // Direct read of the main-plane `knowledge` table — contribution branches
    // are separate Dolt branches and never appear here. The id-prefix and
    // status checks run in `selectActiveGoals` (app layer) rather than SQL, the
    // same Doltgres-safe idiom as `searchKnowledge`; the shelf is tiny.
    signal?.throwIfAborted();
    const { rows, superseded } = await this.runRead(
      this.browseTimeoutMs,
      signal,
      async (read) => {
        const r = await read(
          `SELECT id, entry_type, status, title, content, evaluate_at, kpi_bindings FROM knowledge WHERE entry_type = ${escapeValue(GOAL_ENTRY_TYPE)}`
        );
        // GOAL_RETIRED_BY_SUPERSEDES: a merged `supersedes` edge onto a goal
        // retires it (DEPRECATE_NOT_DELETE — a cited goal cannot be deleted and no
        // contribution op sets `status`). Same Doltgres-safe idiom: filter in code.
        signal?.throwIfAborted();
        const s = await read(
          `SELECT cited_id FROM citations WHERE citation_type = ${escapeValue(GOAL_RETIRING_EDGE)}`
        );
        return { rows: r, superseded: s };
      }
    );
    const supersededIds = new Set(
      superseded.map((r) => (r as Record<string, unknown>).cited_id as string)
    );
    return selectActiveGoals(
      rows.map((r) => {
        const row = r as Record<string, unknown>;
        return {
          id: row.id as string,
          entryType: row.entry_type as string,
          status: (row.status as string | null) ?? null,
          title: row.title as string,
          content: row.content as string,
          evaluateAt: row.evaluate_at
            ? new Date(row.evaluate_at as string)
            : null,
          kpiBindings: row.kpi_bindings ?? null,
        };
      }),
      supersededIds
    );
  }

  async listKnowledgeGraphNodes(): Promise<KnowledgeGraphNode[]> {
    // ONE projected read of every entry (INDEX_BUILT_BY_OWN_QUERY, same idiom
    // as listGoverningIndex): the 6 graph-node columns only, never `content`.
    // All rows, EDO included (the graph view opts into the full shelf), no
    // LIMIT — memory is bounded by node count, not body bytes (bug.5547).
    const rows = await this.runRead(
      this.graphTimeoutMs,
      undefined,
      (read) =>
        read(
          "SELECT id, domain, title, entry_type, confidence_pct, source_type FROM knowledge"
        )
    );
    return rows.map((r) => {
      const row = r as Record<string, unknown>;
      return {
        id: row.id as string,
        domain: row.domain as string,
        title: row.title as string,
        // `?? "finding"` keeps parity with the fake adapter and honors the
        // non-null KnowledgeGraphNode.entryType type if entry_type is NULL.
        entryType: (row.entry_type as string | null) ?? "finding",
        confidencePct:
          row.confidence_pct != null ? Number(row.confidence_pct) : null,
        sourceType: row.source_type as string,
      };
    });
  }

  async readKnowledgeGraphSnapshot(options?: {
    signal?: AbortSignal;
  }): Promise<KnowledgeGraphSnapshot> {
    return readBrowseWithinBudget(
      this.readSql,
      this.graphTimeoutMs,
      options?.signal,
      async (read) => {
        const head = async () => {
          const rows = await read("SELECT dolt_hashof('HEAD') as hash");
          const hash = rows[0]?.hash;
          if (typeof hash !== "string" || !hash)
            throw new KnowledgeBusyError(
              "Knowledge revision unavailable; retry shortly"
            );
          return hash;
        };
        for (let attempt = 0; attempt < GRAPH_SNAPSHOT_ATTEMPTS; attempt++) {
          const before = await head();
          const domainRows = await read(
            "SELECT DISTINCT domain FROM knowledge ORDER BY domain"
          );
          // Projected: the 6 graph columns, never `content`; citations by endpoints.
          const nodeRows = await read(
            "SELECT id, domain, title, entry_type, confidence_pct, source_type FROM knowledge"
          );
          const citationRows = await read(
            "SELECT id, citing_id, cited_id, citation_type FROM citations"
          );
          // HEAD unchanged across the reads ⇒ the rows are exactly `before`.
          if ((await head()) !== before) continue;
          return {
            revision: before,
            domains: domainRows.map((row) => String(row.domain)),
            nodes: nodeRows.map((row) => ({
              id: String(row.id),
              domain: String(row.domain),
              title: String(row.title),
              entryType: (row.entry_type as string | null) ?? "finding",
              confidencePct:
                row.confidence_pct != null ? Number(row.confidence_pct) : null,
              sourceType: String(row.source_type),
            })),
            citations: citationRows.map((row) => ({
              id: String(row.id),
              citingId: String(row.citing_id),
              citedId: String(row.cited_id),
              citationType: String(row.citation_type),
            })),
          };
        }
        throw new KnowledgeBusyError(
          "Knowledge changed during the graph read; retry shortly"
        );
      }
    );
  }

  async listDomains(): Promise<string[]> {
    const rows = await this.runRead(
      this.browseTimeoutMs,
      undefined,
      (read) =>
        read("SELECT DISTINCT domain FROM knowledge ORDER BY domain")
    );
    return rows.map((r) => (r as Record<string, unknown>).domain as string);
  }

  // --- Domain registry (DOMAIN_FK_ENFORCED_AT_WRITE) ---

  async domainExists(id: string): Promise<boolean> {
    const rows = await this.runRead(
      this.browseTimeoutMs,
      undefined,
      (read) =>
        read(`SELECT 1 FROM domains WHERE id = ${escapeValue(id)} LIMIT 1`)
    );
    return rows.length > 0;
  }

  async listDomainsFull(): Promise<Domain[]> {
    const rows = await this.runRead(
      this.browseTimeoutMs,
      undefined,
      (read) =>
        read(
          `SELECT d.id, d.name, d.description, d.confidence_pct, d.created_at, COUNT(k.id) AS entry_count FROM domains d LEFT JOIN knowledge k ON k.domain = d.id GROUP BY d.id, d.name, d.description, d.confidence_pct, d.created_at ORDER BY d.id`
        )
    );
    return rows.map((r) => rowToDomain(r as Record<string, unknown>));
  }

  async getDomain(id: string): Promise<Domain | null> {
    return this.runRead(this.browseTimeoutMs, undefined, (read) =>
      getDoltgresDomain(read, id)
    );
  }

  async registerDomain(input: NewDomain): Promise<Domain> {
    return this.withWrite(
      {
        operationId: `domain.register:${input.id}`,
        message: `register domain ${input.id}`,
      },
      async (write) => {
        const scoped = write as DoltgresKnowledgeStoreAdapter;
        if (await write.domainExists(input.id))
          throw new DomainAlreadyRegisteredError(input.id);
        await scoped.sql.unsafe(
          `INSERT INTO domains (id, name, description) VALUES (${escapeValue(input.id)}, ${escapeValue(input.name)}, ${escapeValue(input.description ?? null)})`,
        );
        const domain = await getDoltgresDomain(
          (query) => scoped.sql.unsafe(query),
          input.id,
        );
        if (!domain) {
          throw new Error(`domain ${input.id} not found after register`);
        }
        return domain;
      },
    );
  }

  async updateDomain(id: string, patch: DomainPatch): Promise<Domain> {
    return this.withWrite(
      {
        operationId: `domain.update:${id}`,
        message: `update domain ${id}`,
      },
      async (write) => {
        const scoped = write as DoltgresKnowledgeStoreAdapter;
        return updateDoltgresDomain(
          (query) => scoped.sql.unsafe(query),
          id,
          patch,
        );
      },
    );
  }

  async deleteDomain(id: string): Promise<void> {
    return this.withWrite(
      {
        operationId: `domain.delete:${id}`,
        message: `delete domain ${id}`,
      },
      async (write) => {
        const scoped = write as DoltgresKnowledgeStoreAdapter;
        return deleteDoltgresDomain((query) => scoped.sql.unsafe(query), id);
      },
    );
  }

  // --- Write ---

  async upsertKnowledge(entry: NewKnowledge): Promise<Knowledge> {
    this.assertWriteScope();
    await assertDomainRegistered(this.sql, entry.domain);
    assertHypothesisEvaluateAt(entry);
    const insert = insertColumnsSql(knowledgeInsertColumns(entry));
    const existing = await this.getKnowledge(entry.id);
    if (existing) {
      await this.assertNotGoalWrite(entry.id, entry.entryType);
      assertKnowledgeReplay(existing, entry);
      return existing;
    }

    const rows = await this.sql.unsafe(
      `INSERT INTO knowledge (${insert.names}) VALUES (${insert.values}) RETURNING *`
    );
    return rowToKnowledge(rows[0] as Record<string, unknown>);
  }

  async addKnowledge(entry: NewKnowledge): Promise<Knowledge> {
    this.assertWriteScope();
    await assertDomainRegistered(this.sql, entry.domain);
    assertHypothesisEvaluateAt(entry);
    const existing = await this.getKnowledge(entry.id);
    if (existing) {
      assertKnowledgeReplay(existing, entry);
      return existing;
    }
    const insert = insertColumnsSql(knowledgeInsertColumns(entry));

    const rows = await this.sql.unsafe(
      `INSERT INTO knowledge (${insert.names}) VALUES (${insert.values}) RETURNING *`
    );
    return rowToKnowledge(rows[0] as Record<string, unknown>);
  }

  async updateKnowledge(
    id: string,
    update: Partial<NewKnowledge>
  ): Promise<Knowledge> {
    this.assertWriteScope();
    if (update.domain !== undefined) {
      await assertDomainRegistered(this.sql, update.domain);
    }
    await this.assertNotGoalWrite(id, update.entryType);
    const setClauses = updateSetSql(knowledgeUpdateColumns(update));

    if (setClauses.length === 0) {
      const existing = await this.getKnowledge(id);
      if (!existing) throw new Error(`Knowledge ${id} not found`);
      return existing;
    }

    const rows = await this.sql.unsafe(
      `UPDATE knowledge SET ${setClauses} WHERE id = ${escapeValue(id)} RETURNING *`
    );
    if (rows.length === 0) throw new Error(`Knowledge ${id} not found`);
    return rowToKnowledge(rows[0] as Record<string, unknown>);
  }

  /**
   * GOAL_CHANGE_IS_NODE_ADMIN: the direct-write plane never modifies an
   * existing goal row, nor retypes a row into one.
   */
  private async assertNotGoalWrite(
    id: string,
    nextEntryType: string | null | undefined
  ): Promise<void> {
    if (
      nextEntryType === GOAL_ENTRY_TYPE ||
      (await this.getKnowledgeEntryType(id)) === GOAL_ENTRY_TYPE
    ) {
      throw new GoalRequiresContributionError(id);
    }
  }

  async deleteKnowledge(id: string): Promise<void> {
    this.assertWriteScope();
    await this.sql.unsafe(
      `DELETE FROM knowledge WHERE id = ${escapeValue(id)}`
    );
  }

  // --- Knowledge identity (collapsed exists + entry_type for CITATION_TARGET_EXISTS_AT_WRITE + EDGE_TYPE_MATCHES_CITED_ENTRY_TYPE) ---

  async getKnowledgeEntryType(id: string): Promise<string | null> {
    const rows = await this.runRead(
      this.browseTimeoutMs,
      undefined,
      (read) =>
        read(
          `SELECT entry_type FROM knowledge WHERE id = ${escapeValue(id)} LIMIT 1`
        )
    );
    if (rows.length === 0) return null;
    return (rows[0] as Record<string, unknown>).entry_type as string;
  }

  async knowledgeExists(id: string): Promise<boolean> {
    return (await this.getKnowledgeEntryType(id)) !== null;
  }

  // --- Edges (knowledge-syntropy: hypothesis loop) ---

  async addCitation(edge: NewCitation): Promise<Citation> {
    this.assertWriteScope();
    const citingIsWork = isWorkItemEndpointId(edge.citingId);
    const citedIsWork = isWorkItemEndpointId(edge.citedId);
    const workEndpointCount = (citingIsWork ? 1 : 0) + (citedIsWork ? 1 : 0);
    if (workEndpointCount > 0 && workEndpointCount !== 1) {
      throw new Error(
        `citation edge must connect exactly one work item and one knowledge entry: ${edge.citingId} -> ${edge.citedId}`
      );
    }
    if (workEndpointCount > 0 && edge.citationType !== "tracks") {
      throw new Error(
        `work-item citation edge must use citation_type='tracks', got '${edge.citationType}'`
      );
    }
    if (workEndpointCount === 0 && edge.citationType === "tracks") {
      throw new Error(
        "citation_type='tracks' requires exactly one work-item endpoint"
      );
    }
    if (citingIsWork) {
      const rows = await this.sql.unsafe(
        `SELECT 1 FROM work_items WHERE id = ${escapeValue(edge.citingId)} LIMIT 1`
      );
      if (rows.length === 0)
        throw new CitationTargetNotFoundError(edge.citingId);
    }
    if (citedIsWork) {
      const rows = await this.sql.unsafe(
        `SELECT 1 FROM work_items WHERE id = ${escapeValue(edge.citedId)} LIMIT 1`
      );
      if (rows.length === 0)
        throw new CitationTargetNotFoundError(edge.citedId);
    }

    const citedEntryType = !citedIsWork
      ? await this.getKnowledgeEntryType(edge.citedId)
      : null;
    if (!citedIsWork && citedEntryType === null) {
      throw new CitationTargetNotFoundError(edge.citedId);
    }
    if (citedIsWork && !citingIsWork) {
      const citingEntryType = await this.getKnowledgeEntryType(edge.citingId);
      if (citingEntryType === null) {
        throw new CitationTargetNotFoundError(edge.citingId);
      }
    }
    const expected = expectedEntryTypeForEdge(edge.citationType);
    if (expected !== null && !expected.includes(citedEntryType ?? "")) {
      throw new CitationTypeMismatchError(
        edge.citationType,
        edge.citedId,
        citedEntryType ?? "(none)",
        expected.join("|")
      );
    }

    const id =
      edge.id ?? citationId(edge.citingId, edge.citedId, edge.citationType);

    const existing = await this.sql.unsafe(
      `SELECT * FROM citations WHERE citing_id = ${escapeValue(edge.citingId)} AND cited_id = ${escapeValue(edge.citedId)} AND citation_type = ${escapeValue(edge.citationType)} LIMIT 1`
    );
    if (existing.length) {
      const canonical = rowToCitation(existing[0] as Record<string, unknown>);
      if (canonical.context !== (edge.context ?? null))
        throw new KnowledgeWriteConflictError(edge.citingId);
      return canonical;
    }
    const rows = await this.sql.unsafe(
      `INSERT INTO citations (id, citing_id, cited_id, citation_type, context) VALUES (${escapeValue(id)}, ${escapeValue(edge.citingId)}, ${escapeValue(edge.citedId)}, ${escapeValue(edge.citationType)}, ${escapeValue(edge.context ?? null)}) RETURNING *`
    );
    return rowToCitation(rows[0] as Record<string, unknown>);
  }

  async listCitationsByCitingId(citingId: string): Promise<Citation[]> {
    const rows = await this.runRead(
      this.browseTimeoutMs,
      undefined,
      (read) =>
        read(
          `SELECT * FROM citations WHERE citing_id = ${escapeValue(citingId)} ORDER BY created_at, id LIMIT ${MAX_CITATIONS_BY_ENDPOINT_LIMIT}`
        )
    );
    return rows.map((r) => rowToCitation(r as Record<string, unknown>));
  }

  async listCitationsByCitedId(citedId: string): Promise<Citation[]> {
    const rows = await this.runRead(
      this.browseTimeoutMs,
      undefined,
      (read) =>
        read(
          `SELECT * FROM citations WHERE cited_id = ${escapeValue(citedId)} ORDER BY created_at, id LIMIT ${MAX_CITATIONS_BY_ENDPOINT_LIMIT}`
        )
    );
    return rows.map((r) => rowToCitation(r as Record<string, unknown>));
  }

  async listCitationLinks(
    endpointId: string,
    after?: string
  ): Promise<CitationLinkPage> {
    const endpoint = escapeValue(endpointId);
    const cursor = after ? `AND id > ${escapeValue(after)}` : "";
    // Bound each indexed adjacency read before joining endpoint metadata.
    // One sentinel detects another page without counting the whole graph.
    const rows = await this.runRead(
      this.browseTimeoutMs,
      undefined,
      (read) =>
        read(`
      WITH candidates AS (
        (SELECT id, citing_id, cited_id, citation_type, context
         FROM citations WHERE citing_id = ${endpoint} ${cursor}
         ORDER BY id LIMIT 6)
        UNION ALL
        (SELECT id, citing_id, cited_id, citation_type, context
         FROM citations WHERE cited_id = ${endpoint}
           AND citing_id <> ${endpoint} ${cursor}
         ORDER BY id LIMIT 6)
      ), page AS (
        SELECT id, citing_id, cited_id, citation_type, context
        FROM candidates ORDER BY id LIMIT 6
      )
      SELECT p.id, p.citing_id, p.cited_id, p.citation_type, p.context,
        COALESCE(sk.title, sw.title) AS source_title,
        COALESCE(tk.title, tw.title) AS target_title
      FROM page p
      LEFT JOIN knowledge sk ON sk.id = p.citing_id
      LEFT JOIN knowledge tk ON tk.id = p.cited_id
      LEFT JOIN work_items sw ON sw.id = p.citing_id
      LEFT JOIN work_items tw ON tw.id = p.cited_id
      ORDER BY p.id`)
    );
    const links = rows.slice(0, 5).map((r) => ({
      id: r.id as string,
      citingId: r.citing_id as string,
      citedId: r.cited_id as string,
      citationType: r.citation_type as CitationType,
      context: (r.context as string | null) ?? null,
      sourceTitle: (r.source_title as string | null) ?? null,
      targetTitle: (r.target_title as string | null) ?? null,
    }));
    return {
      links,
      nextCursor: rows.length > 5 ? (links.at(-1)?.id ?? null) : null,
    };
  }

  async readWorkEdo(workItemId: string, signal?: AbortSignal) {
    return readBrowseWithinBudget(
      this.readSql,
      Math.min(this.browseTimeoutMs, 3000),
      signal,
      async (query) => {
        const id = escapeValue(workItemId);
        const yes = (value: unknown) =>
          value === true || value === "t" || value === "true" || value === 1;
        const rows = await query(`WITH edges AS (
      (SELECT c.id AS edge_id, c.cited_id AS hypothesis_id FROM citations c JOIN knowledge h ON h.id=c.cited_id AND h.entry_type='hypothesis' WHERE c.citing_id=${id} AND c.citation_type='tracks' ORDER BY c.id LIMIT 6)
      UNION ALL
      (SELECT c.id AS edge_id, c.citing_id AS hypothesis_id FROM citations c JOIN knowledge h ON h.id=c.citing_id AND h.entry_type='hypothesis' WHERE c.cited_id=${id} AND c.citation_type='tracks' ORDER BY c.id LIMIT 6)
    ), picked AS (SELECT * FROM edges ORDER BY edge_id LIMIT 6)
    SELECT h.id,substring(h.title,1,200) AS title,substring(h.content,1,2000) AS content,
      CASE WHEN substring(CAST(h.kpi_bindings AS TEXT),8193,1) <> '' THEN NULL ELSE h.kpi_bindings END AS kpi_bindings,
      (substring(h.title,201,1) <> '' OR substring(h.content,2001,1) <> '' OR substring(CAST(h.kpi_bindings AS TEXT),8193,1) <> '') AS content_truncated, p.edge_id
    FROM picked p JOIN knowledge h ON h.id=p.hypothesis_id
    ORDER BY p.edge_id`);
        const picked = [...new Map(rows.slice(0, 5).map((row) => [String(row.id), row])).values()];
        if (!picked.length) return { items: [], truncated: rows.length > 5 };
        const ids = [...new Set(picked.map((row) => String(row.id)))];
        const branches = ids.map(
          (hypothesisId) =>
            `(SELECT c.cited_id AS hypothesis_id, k.id AS outcome_id, substring(k.title,1,200) AS outcome_title, substring(k.content,1,2000) AS outcome_content, (substring(k.title,201,1) <> '' OR substring(k.content,2001,1) <> '') AS outcome_content_truncated FROM citations c JOIN knowledge k ON k.id=c.citing_id AND k.entry_type='outcome' WHERE c.cited_id=${escapeValue(hypothesisId)} AND c.citation_type IN ('validates','invalidates') ORDER BY c.id LIMIT 6)`,
        );
        const outcomeRows = await query(branches.join(" UNION ALL "));
        return {
          items: picked.map((row) => {
            const outcomes = outcomeRows.filter((outcome) => outcome.hypothesis_id === row.id);
            return {
              hypothesis: {
                id: String(row.id),
                title: String(row.title),
                content: String(row.content),
                kpiBindings: (row.kpi_bindings as Record<string, unknown>[] | null) ?? null,
              },
              outcomes: outcomes
                .slice(0, 5)
                .map((outcome) => ({
                  id: String(outcome.outcome_id),
                  title: String(outcome.outcome_title),
                  content: String(outcome.outcome_content),
                })),
              truncated:
                yes(row.content_truncated) ||
                outcomes.length > 5 ||
                outcomes.some((outcome) => yes(outcome.outcome_content_truncated)),
            };
          }),
          truncated: rows.length > 5,
        };
      },
    );
  }
  async listAllCitations(): Promise<Citation[]> {
    const rows = await this.runRead(
      this.graphTimeoutMs,
      undefined,
      (read) => read("SELECT * FROM citations ORDER BY created_at")
    );
    return rows.map((r) => rowToCitation(r as Record<string, unknown>));
  }

  // --- Doltgres versioning ---

  async commit(_message: string): Promise<string> {
    throw new KnowledgeWriteScopeRequiredError();
  }

  /**
   * Versions of one entry, newest first (task.0052). The reason is the
   * contribution commit message; other writes fall back to the Dolt message.
   */
  async history(id: string): Promise<KnowledgeHistoryEntry[]> {
    return this.runRead(this.browseTimeoutMs, undefined, (read) =>
      queryKnowledgeHistory({ unsafe: read }, id)
    );
  }

  async log(limit?: number): Promise<DoltCommit[]> {
    const raw = limit ?? 20;
    const n = Number.isFinite(raw)
      ? Math.min(Math.max(0, Math.floor(raw)), MAX_LOG_LIMIT)
      : 20;
    if (n === 0) return [];
    const rows = await this.runRead(
      this.browseTimeoutMs,
      undefined,
      (read) => read(`SELECT * FROM dolt_log ORDER BY date DESC LIMIT ${n}`)
    );
    return rows.map((r) => {
      const row = r as Record<string, unknown>;
      return {
        commitHash: row.commit_hash as string,
        committer: row.committer as string,
        email: (row.email as string) ?? undefined,
        date: row.date as string,
        message: row.message as string,
      };
    });
  }

  async diff(fromRef: string, toRef: string): Promise<DoltDiffEntry[]> {
    const rows = await this.runRead(
      this.browseTimeoutMs,
      undefined,
      (read) =>
        read(
          `SELECT * FROM dolt_diff(${escapeRef(fromRef)}, ${escapeRef(toRef)}, 'knowledge')`
        )
    );
    return rows.map((r) => {
      const row = r as Record<string, unknown>;
      return {
        diffType: row.diff_type as DoltDiffEntry["diffType"],
        fromId: (row.from_id as string) ?? null,
        toId: (row.to_id as string) ?? null,
        fromTitle: (row.from_title as string) ?? null,
        toTitle: (row.to_title as string) ?? null,
      };
    });
  }

  async currentCommit(): Promise<string> {
    const result = await this.runRead(
      this.browseTimeoutMs,
      undefined,
      (read) => read("SELECT dolt_hashof('HEAD') as hash")
    );
    return (result[0] as Record<string, unknown>).hash as string;
  }
}

export {
  buildDoltgresClient,
  type DoltgresClientConfig,
} from "./build-client.js";
export {
  DoltgresKnowledgeContributionAdapter,
  type DoltgresKnowledgeContributionAdapterConfig,
} from "./contribution-adapter.js";
export {
  createDoltgresPusher,
  type DoltgresPushConfig,
  type DoltgresPusher,
  type PushOutcomeListener,
  wrapPushSafe,
} from "./dolt-remote.js";
export {
  createDoltgresEntryResolver,
  type EntryResolverSql,
} from "./entry-resolver.js";
export {
  createDoltgresInboxStates,
  type InboxStates,
  type InboxStateSql,
} from "./inbox-state.js";
export {
  DoltgresEdoResolverAdapter,
  type DoltgresEdoResolverConfig,
  WALK_CHAIN_DEFAULT_DEPTH,
  WALK_CHAIN_DEFAULT_MAX_NODES,
  WALK_CHAIN_MAX_DEPTH,
  WALK_CHAIN_MAX_NODES,
} from "./edo-resolver.js";
export {
  ACQUIRE_TIMEOUT_MS,
  type BranchSessionLogger,
  type BranchSessionOptions,
  createDoltLocalWriteGate,
  DoltBranchSessionRunner,
  type DoltLocalWriteGate,
  KNOWLEDGE_BRANCH_LOCK_KEY,
  LOCK_RETRY_MS,
  LOCK_WAIT_MS,
  QUEUE_WAIT_MS,
} from "./session-admission.js";
export type { DoltgresAdapterConfig as Config };
