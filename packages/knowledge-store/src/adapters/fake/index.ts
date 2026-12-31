// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/adapters/fake`
 * Purpose: In-memory FakeKnowledgeStoreAdapter and FakeEdoResolverAdapter for unit and integration tests.
 * Scope: Test double only. Enforces the same adapter-layer invariants as DoltgresKnowledgeStoreAdapter (HYPOTHESIS_HAS_EVALUATE_AT, CITATION_TARGET_EXISTS_AT_WRITE, EDGE_TYPE_MATCHES_CITED_ENTRY_TYPE, DOMAIN_FK_ENFORCED_AT_WRITE). NOT used in production.
 * Invariants: parity with DoltgresKnowledgeStoreAdapter on all enforcement gates.
 * Side-effects: none (in-memory maps only)
 * Links: https://node-template.cognidao.org/knowledge/knowledge-write-contract
 * @public
 */

import { attributedCommitMessage } from "../../attribution.js";
import {
  KNOWLEDGE_BROWSE_PAGE_SIZE,
  type KnowledgeBrowsePage,
  type KnowledgeBrowseQuery,
  type KnowledgeIndexEntry,
  type KnowledgeNeighborhoodInput,
  type KnowledgeNeighborhoodResponse,
  type KnowledgeSearchInput,
  type KnowledgeSearchResponse,
} from "../../contracts.js";
import {
  browseQuery,
  matchesBrowse,
  nextBrowseCursor,
  scanBrowseSearch,
  sortValue,
  summary,
} from "../../domain/browse.js";
import {
  initializeConfidence,
  isCitationRecomputed,
  recomputeConfidence as recomputeConfidenceByPolicy,
} from "../../domain/confidence-policy.js";
import {
  type ActiveGoal,
  GOAL_RETIRING_EDGE,
  selectActiveGoals,
} from "../../domain/dao-goals.js";
import {
  type GoverningIndexRow,
  selectGoverningIndex,
} from "../../domain/governing.js";
import { readKnowledgeNeighborhoodFromSnapshot } from "../../domain/graph-neighborhood.js";
import type {
  KnowledgeGraphNode,
  KnowledgeGraphSnapshot,
} from "../../domain/knowledge-graph.js";
import { stripDangerousControlChars } from "../../domain/sanitize.js";
import {
  buildKnowledgeSearchIndex,
  filterKnowledgeIndexRows,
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
  HYPOTHESIS_TARGETED_EDGES,
  isEdoEntryType,
  isWorkItemEndpointId,
  requiresEvaluateAt,
} from "../../domain/schemas.js";
import {
  assertKnowledgeReplay,
  KnowledgeWriteConflictError,
} from "../../domain/write-replay.js";
import type {
  ChainNode,
  EdoResolverPort,
  PendingResolutionsOptions,
  ResolutionInput,
  ResolutionResult,
  WalkChainOptions,
} from "../../port/edo-resolver.port.js";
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
  KnowledgeWriteScopeRequiredError,
  type KnowledgeWriteSession,
  type NewDomain,
} from "../../port/knowledge-store.port.js";

// ---------------------------------------------------------------------------
// Confidence formula (mirrors DoltgresEdoResolverAdapter)
// ---------------------------------------------------------------------------

const WALK_CHAIN_DEFAULT_DEPTH = 2;
const WALK_CHAIN_MAX_DEPTH = 5;
const WALK_CHAIN_DEFAULT_MAX_NODES = 200;
const WALK_CHAIN_MAX_NODES = 200;

function expectedEntryTypeForEdge(t: CitationType): readonly string[] | null {
  return HYPOTHESIS_TARGETED_EDGES.includes(t) ? citedEntryTypesFor(t) : null;
}

function citationId(
  citingId: string,
  citedId: string,
  type: CitationType
): string {
  return `${citingId}->${citedId}:${type}`;
}

// ---------------------------------------------------------------------------
// FakeKnowledgeStoreAdapter — implements KnowledgeStorePort over in-memory maps
// ---------------------------------------------------------------------------

export class FakeKnowledgeStoreAdapter implements KnowledgeStorePort {
  private readonly rows = new Map<string, Knowledge>();
  private readonly edges = new Map<string, Citation>();
  private readonly domainsMap = new Map<string, Domain>();
  /** Append-only history of commit messages for assertions. */
  readonly commitLog: Array<{ hash: string; message: string; at: Date }> = [];
  private commitCounter = 0;
  private scopeOpen = false;
  private readonly hideEdoReads: boolean;
  private tail: Promise<void> = Promise.resolve();

  /** `edoReads: "hidden"` mirrors the Doltgres adapter option of the same name. */
  constructor(private readonly options: { edoReads?: "visible" | "hidden" } = {}) {
    this.hideEdoReads = options.edoReads === "hidden";
  }

  private assertWriteScope(): void {
    if (!this.scopeOpen) throw new KnowledgeWriteScopeRequiredError();
  }

  async withWrite<T>(
    input: { operationId: string; message: string },
    run: (write: KnowledgeWriteSession) => Promise<T>
  ): Promise<T> {
    if (this.scopeOpen) throw new KnowledgeWriteScopeRequiredError();
    const before = this.tail;
    let leave!: () => void;
    this.tail = new Promise<void>((resolve) => {
      leave = resolve;
    });
    await before;
    const scoped = new FakeKnowledgeStoreAdapter(this.options);
    for (const [id, row] of this.rows) scoped.rows.set(id, row);
    for (const [id, row] of this.edges) scoped.edges.set(id, row);
    for (const [id, row] of this.domainsMap) scoped.domainsMap.set(id, row);
    scoped.scopeOpen = true;
    try {
      const handle = new Proxy(scoped, {
        get(target, property) {
          const value = Reflect.get(target, property);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            if (!target.scopeOpen)
              return Promise.reject(new KnowledgeWriteScopeRequiredError());
            return Reflect.apply(value, target, args);
          };
        },
      });
      const value = await run(handle);
      const changed =
        JSON.stringify([...this.rows, ...this.edges, ...this.domainsMap]) !==
        JSON.stringify([...scoped.rows, ...scoped.edges, ...scoped.domainsMap]);
      this.rows.clear();
      for (const [id, row] of scoped.rows) this.rows.set(id, row);
      this.edges.clear();
      for (const [id, row] of scoped.edges) this.edges.set(id, row);
      this.domainsMap.clear();
      for (const [id, row] of scoped.domainsMap) this.domainsMap.set(id, row);
      if (changed)
        this.commitLog.push({
          hash: this.nextHash(),
          message: input.message,
          at: new Date(),
        });
      return value;
    } finally {
      scoped.scopeOpen = false;
      leave();
    }
  }

  // --- Read ---

  async browseKnowledge(
    input: KnowledgeBrowseQuery
  ): Promise<KnowledgeBrowsePage> {
    return this.readBrowse(input, "browse");
  }

  async overviewKnowledge(
    input: Omit<KnowledgeBrowseQuery, "search">
  ): Promise<KnowledgeBrowsePage> {
    return this.readBrowse(input, "overview");
  }

  private async readBrowse(
    input: KnowledgeBrowseQuery,
    operation: "browse" | "overview"
  ): Promise<KnowledgeBrowsePage> {
    const { query, signature, position } = browseQuery(input, operation);
    const direction = query.direction === "asc" ? 1 : -1;
    const compare = (a: string | number, b: string | number) =>
      a < b ? -1 : a > b ? 1 : 0;
    const rows = [...this.rows.values()].filter(
      (row) =>
        (!query.domains.length || query.domains.includes(row.domain)) &&
        (!query.entryTypes.length ||
          query.entryTypes.includes(row.entryType ?? "finding")) &&
        (!query.sourceTypes.length ||
          query.sourceTypes.includes(row.sourceType))
    );
    rows.sort(
      (a, b) =>
        direction *
          compare(
            sortValue(summary(a), query.sort),
            sortValue(summary(b), query.sort)
          ) || compare(a.id, b.id)
    );
    const remaining = position
      ? rows.filter((row) => {
          const cmp =
            direction *
            compare(sortValue(summary(row), query.sort), position.value);
          return cmp > 0 || (cmp === 0 && row.id > position.id);
        })
      : rows;
    const needle = query.search?.toLowerCase();
    const window = needle
      ? await scanBrowseSearch<(typeof remaining)[number]>(
          async (after, limit) => {
            const start = after ? remaining.indexOf(after) + 1 : 0;
            return remaining.slice(start, start + limit);
          },
          (row) => matchesBrowse(row, needle)
        )
      : {
          matches: remaining.slice(0, KNOWLEDGE_BROWSE_PAGE_SIZE),
          scannedRows: Math.min(remaining.length, KNOWLEDGE_BROWSE_PAGE_SIZE),
          resumeAfter:
            remaining.length > KNOWLEDGE_BROWSE_PAGE_SIZE
              ? remaining[KNOWLEDGE_BROWSE_PAGE_SIZE - 1]
              : undefined,
        };
    const last = window.resumeAfter;
    return {
      revision: await this.currentCommit(),
      items: window.matches.map(summary),
      scannedRows: window.scannedRows,
      total: rows.length,
      nextCursor:
        last
          ? nextBrowseCursor(signature, summary(last), query.sort)
          : null,
    };
  }

  async getKnowledge(id: string): Promise<Knowledge | null> {
    return this.rows.get(id) ?? null;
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
    let out = Array.from(this.rows.values()).filter(
      (r) =>
        r.domain === domain &&
        (!this.hideEdoReads || opts?.includeEdo || !isEdoEntryType(r.entryType))
    );
    if (opts?.tags?.length) {
      const wanted = new Set(opts.tags);
      out = out.filter((r) => (r.tags ?? []).some((t) => wanted.has(t)));
    }
    const needle = opts?.q?.trim().toLowerCase();
    if (needle) {
      // Mirrors the Doltgres adapter: case-insensitive substring on `useWhen`
      // only; a null trigger never matches.
      out = out.filter((r) => r.useWhen?.toLowerCase().includes(needle));
    }
    out.sort(
      (a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0)
    );
    return opts?.limit ? out.slice(0, opts.limit) : out;
  }

  async listGoverningIndex(): Promise<GoverningIndexRow[]> {
    // Same selector as the Doltgres adapter (GOVERNING_SET_DEFINED_ONCE).
    return selectGoverningIndex(
      Array.from(this.rows.values()),
      Array.from(this.edges.values())
    );
  }

  async readKnowledgeGraphSnapshot(): Promise<KnowledgeGraphSnapshot> {
    // In-memory reads are atomic: one revision by construction.
    const [revision, domains, nodes, citations] = await Promise.all([
      this.currentCommit(),
      this.listDomains(),
      this.listKnowledgeGraphNodes(),
      this.listAllCitations(),
    ]);
    return {
      revision,
      domains,
      nodes,
      citations: citations.map(({ id, citingId, citedId, citationType }) => ({
        id,
        citingId,
        citedId,
        citationType,
      })),
    };
  }

  async listKnowledgeGraphNodes(): Promise<KnowledgeGraphNode[]> {
    // Every row projected to the graph-node shape, EDO included, no limit —
    // mirrors the Doltgres projected read (bug.5547).
    return Array.from(this.rows.values()).map((r) => ({
      id: r.id,
      domain: r.domain,
      title: r.title,
      entryType: r.entryType ?? "finding",
      confidencePct: r.confidencePct ?? null,
      sourceType: r.sourceType,
    }));
  }

  async listActiveGoals(): Promise<ActiveGoal[]> {
    // The fake holds only main-plane rows and has no status column, so every
    // row is a non-deprecated candidate; supersedes edges retire, as on Doltgres.
    return selectActiveGoals(
      Array.from(this.rows.values()).map((r) => ({
        id: r.id,
        entryType: r.entryType,
        title: r.title,
        content: r.content,
        evaluateAt: r.evaluateAt ?? null,
        kpiBindings: r.kpiBindings ?? null,
      })),
      new Set(
        Array.from(this.edges.values())
          .filter((c) => c.citationType === GOAL_RETIRING_EDGE)
          .map((c) => c.citedId)
      )
    );
  }

  private buildSearchIndex(includeEdo?: boolean): KnowledgeSearchIndex {
    const excludeEdo = this.hideEdoReads && !includeEdo;
    const docs = Array.from(this.rows.values())
      .filter((r) => !excludeEdo || !isEdoEntryType(r.entryType))
      .map((r) => ({
        id: r.id,
        domain: r.domain,
        title: r.title,
        content: r.content,
        useWhen: r.useWhen ?? null,
        entryType: r.entryType ?? "finding",
        tags: r.tags ?? null,
        createdAtMs: r.createdAt?.getTime() ?? 0,
      }));
    const citations = Array.from(this.edges.values()).map((e) => ({
      citingId: e.citingId,
      citedId: e.citedId,
      citationType: e.citationType,
    }));
    return buildKnowledgeSearchIndex(docs, citations);
  }

  async searchKnowledgeRanked(
    input: KnowledgeSearchInput
  ): Promise<KnowledgeSearchResponse> {
    return searchKnowledgeIndex(this.buildSearchIndex(input.includeEdo), input);
  }

  async suggestKnowledgeIds(
    missingId: string,
    opts?: { limit?: number }
  ): Promise<string[]> {
    return suggestKnowledgeIdsFromIndex(
      this.buildSearchIndex(true),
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
    const rows: KnowledgeIndexEntry[] = Array.from(this.rows.values())
      .filter((r) => !this.hideEdoReads || !isEdoEntryType(r.entryType))
      .sort(
        (a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0)
      )
      .map((r) => ({
        id: r.id,
        domain: r.domain,
        entryType: r.entryType ?? "finding",
        title: r.title,
        useWhen: r.useWhen ?? null,
      }));
    return filterKnowledgeIndexRows(rows, opts);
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
    const limit = opts?.limit ?? 20;
    if (!Number.isFinite(limit) || limit <= 0) return [];
    const ranked = rankKnowledgeIndex(
      this.buildSearchIndex(opts?.includeEdo),
      {
        domain,
        query,
        limit: Math.floor(limit),
        includeRelated: false,
      },
      Number.POSITIVE_INFINITY
    );
    const out: Knowledge[] = [];
    for (const hit of ranked.items) {
      const row = this.rows.get(hit.id);
      if (row) out.push(row);
    }
    return out;
  }

  async listDomains(): Promise<string[]> {
    return Array.from(
      new Set(Array.from(this.rows.values()).map((r) => r.domain))
    ).sort();
  }

  // --- Domain registry ---

  async domainExists(id: string): Promise<boolean> {
    return this.domainsMap.has(id);
  }

  private withEntryCount(d: Domain): Domain {
    return {
      ...d,
      entryCount: Array.from(this.rows.values()).filter(
        (r) => r.domain === d.id
      ).length,
    };
  }

  async listDomainsFull(): Promise<Domain[]> {
    return Array.from(this.domainsMap.values()).map((d) =>
      this.withEntryCount(d)
    );
  }

  async getDomain(id: string): Promise<Domain | null> {
    const d = this.domainsMap.get(id);
    return d ? this.withEntryCount(d) : null;
  }

  async updateDomain(id: string, patch: DomainPatch): Promise<Domain> {
    return this.withWrite(
      {
        operationId: `domain.update:${id}`,
        message: `update domain ${id}`,
      },
      async (write) => {
        const scoped = write as FakeKnowledgeStoreAdapter;
        const existing = scoped.domainsMap.get(id);
        if (!existing) throw new DomainNotRegisteredError(id);
        const next: Domain = {
          ...existing,
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.description !== undefined
            ? { description: patch.description }
            : {}),
        };
        scoped.domainsMap.set(id, next);
        return scoped.withEntryCount(next);
      }
    );
  }

  async deleteDomain(id: string): Promise<void> {
    return this.withWrite(
      {
        operationId: `domain.delete:${id}`,
        message: `delete domain ${id}`,
      },
      async (write) => {
        const scoped = write as FakeKnowledgeStoreAdapter;
        const existing = scoped.domainsMap.get(id);
        if (!existing) throw new DomainNotRegisteredError(id);
        const { entryCount } = scoped.withEntryCount(existing);
        if (entryCount > 0) throw new DomainNotEmptyError(id, entryCount);
        scoped.domainsMap.delete(id);
      }
    );
  }

  async registerDomain(input: NewDomain): Promise<Domain> {
    return this.withWrite(
      {
        operationId: `domain.register:${input.id}`,
        message: `register domain ${input.id}`,
      },
      async (write) => {
        const scoped = write as FakeKnowledgeStoreAdapter;
        if (scoped.domainsMap.has(input.id)) {
          throw new DomainAlreadyRegisteredError(input.id);
        }
        const row: Domain = {
          id: input.id,
          name: input.name,
          description: input.description ?? null,
          confidencePct: 40,
          entryCount: 0,
          createdAt: new Date().toISOString(),
        };
        scoped.domainsMap.set(input.id, row);
        return row;
      }
    );
  }

  // --- Write — rows ---

  async upsertKnowledge(entry: NewKnowledge): Promise<Knowledge> {
    this.assertWriteScope();
    if (!this.domainsMap.has(entry.domain)) {
      throw new DomainNotRegisteredError(entry.domain);
    }
    if (requiresEvaluateAt(entry.entryType) && !entry.evaluateAt) {
      throw new HypothesisMissingEvaluateAtError(entry.id, entry.entryType);
    }
    const existing = this.rows.get(entry.id);
    if (
      existing &&
      (existing.entryType === "goal" || entry.entryType === "goal")
    ) {
      throw new GoalRequiresContributionError(entry.id);
    }
    if (existing) {
      assertKnowledgeReplay(existing, entry);
      return existing;
    }
    const row: Knowledge = {
      id: entry.id,
      domain: entry.domain,
      entityId: entry.entityId ?? null,
      title: stripDangerousControlChars(entry.title),
      content: stripDangerousControlChars(entry.content),
      useWhen: entry.useWhen ? stripDangerousControlChars(entry.useWhen) : null,
      entryType: entry.entryType ?? "finding",
      confidencePct: initializeConfidence(entry).confidencePct,
      sourceType: entry.sourceType,
      sourceRef: entry.sourceRef ?? null,
      tags: entry.tags ?? null,
      evaluateAt: entry.evaluateAt ?? null,
      resolutionStrategy: entry.resolutionStrategy ?? null,
      metricSpec: entry.metricSpec ?? null, kpiBindings: entry.kpiBindings ?? null,
      createdAt: new Date(),
    };
    this.rows.set(entry.id, row);
    return row;
  }

  async addKnowledge(entry: NewKnowledge): Promise<Knowledge> {
    this.assertWriteScope();
    if (!this.domainsMap.has(entry.domain)) {
      throw new DomainNotRegisteredError(entry.domain);
    }
    if (requiresEvaluateAt(entry.entryType) && !entry.evaluateAt) {
      throw new HypothesisMissingEvaluateAtError(entry.id, entry.entryType);
    }
    return this.upsertKnowledge(entry);
  }

  async updateKnowledge(
    id: string,
    update: Partial<NewKnowledge>
  ): Promise<Knowledge> {
    this.assertWriteScope();
    const existing = this.rows.get(id);
    if (!existing) throw new Error(`Knowledge ${id} not found`);
    if (existing.entryType === "goal" || update.entryType === "goal") {
      throw new GoalRequiresContributionError(id);
    }
    if (update.domain && !this.domainsMap.has(update.domain)) {
      throw new DomainNotRegisteredError(update.domain);
    }
    const merged: Knowledge = {
      ...existing,
      ...(update.domain !== undefined && { domain: update.domain }),
      ...(update.entityId !== undefined && { entityId: update.entityId }),
      ...(update.title !== undefined && {
        title: stripDangerousControlChars(update.title),
      }),
      ...(update.content !== undefined && {
        content: stripDangerousControlChars(update.content),
      }),
      ...(update.entryType !== undefined && { entryType: update.entryType }),
      ...(update.confidencePct !== undefined && {
        confidencePct: update.confidencePct,
      }),
      ...(update.sourceType !== undefined && { sourceType: update.sourceType }),
      ...(update.sourceRef !== undefined && { sourceRef: update.sourceRef }),
      ...(update.tags !== undefined && { tags: update.tags }),
      ...(update.metricSpec !== undefined && { metricSpec: update.metricSpec }),
      ...(update.kpiBindings !== undefined && { kpiBindings: update.kpiBindings }),
      ...(update.evaluateAt !== undefined && { evaluateAt: update.evaluateAt }),
      ...(update.resolutionStrategy !== undefined && {
        resolutionStrategy: update.resolutionStrategy,
      }),
    };
    this.rows.set(id, merged);
    return merged;
  }

  async deleteKnowledge(id: string): Promise<void> {
    this.assertWriteScope();
    this.rows.delete(id);
  }

  // --- Knowledge identity ---

  async getKnowledgeEntryType(id: string): Promise<string | null> {
    return this.rows.get(id)?.entryType ?? null;
  }

  async knowledgeExists(id: string): Promise<boolean> {
    return this.rows.has(id);
  }

  // --- Write — edges ---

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

    const citedRow = this.rows.get(edge.citedId);
    if (!citedRow && !citedIsWork) {
      throw new CitationTargetNotFoundError(edge.citedId);
    }
    if (citedIsWork && !citingIsWork && !this.rows.has(edge.citingId)) {
      throw new CitationTargetNotFoundError(edge.citingId);
    }
    const expected = expectedEntryTypeForEdge(edge.citationType);
    if (expected !== null && !expected.includes(citedRow?.entryType ?? "")) {
      throw new CitationTypeMismatchError(
        edge.citationType,
        edge.citedId,
        citedRow?.entryType ?? "(none)",
        expected.join("|")
      );
    }
    const id =
      edge.id ?? citationId(edge.citingId, edge.citedId, edge.citationType);
    // Idempotent on the unique tuple.
    const existing = [...this.edges.values()].find(
      (candidate) =>
        candidate.citingId === edge.citingId &&
        candidate.citedId === edge.citedId &&
        candidate.citationType === edge.citationType
    );
    if (existing) {
      if (existing.context !== (edge.context ?? null))
        throw new KnowledgeWriteConflictError(edge.citingId);
      return existing;
    }
    const row: Citation = {
      id,
      citingId: edge.citingId,
      citedId: edge.citedId,
      citationType: edge.citationType,
      context: edge.context ?? null,
      createdAt: new Date(),
    };
    this.edges.set(id, row);
    return row;
  }

  async listCitationsByCitingId(citingId: string): Promise<Citation[]> {
    return Array.from(this.edges.values()).filter(
      (c) => c.citingId === citingId
    );
  }

  async listCitationsByCitedId(citedId: string): Promise<Citation[]> {
    return Array.from(this.edges.values()).filter((c) => c.citedId === citedId);
  }

  async listCitationLinks(
    endpointId: string,
    after?: string
  ): Promise<CitationLinkPage> {
    const candidates = Array.from(this.edges.values())
      .filter(
        (c) =>
          (c.citingId === endpointId || c.citedId === endpointId) &&
          (!after || c.id > after)
      )
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const links = candidates.slice(0, 5).map((c) => ({
      id: c.id,
      citingId: c.citingId,
      citedId: c.citedId,
      citationType: c.citationType,
      context: c.context ?? null,
      sourceTitle: this.rows.get(c.citingId)?.title ?? null,
      targetTitle: this.rows.get(c.citedId)?.title ?? null,
    }));
    return {
      links,
      nextCursor: candidates.length > 5 ? (links.at(-1)?.id ?? null) : null,
    };
  }
  async listAllCitations(): Promise<Citation[]> {
    return Array.from(this.edges.values());
  }

  // --- Doltgres versioning (stubbed) ---

  async commit(_message: string): Promise<string> {
    throw new KnowledgeWriteScopeRequiredError();
  }

  async log(limit?: number): Promise<DoltCommit[]> {
    const out = [...this.commitLog].reverse().map((c) => ({
      commitHash: c.hash,
      committer: "fake",
      email: "fake@cogni.test",
      date: c.at,
      message: c.message,
    }));
    return limit ? out.slice(0, limit) : out;
  }

  async diff(_fromRef: string, _toRef: string): Promise<DoltDiffEntry[]> {
    return [];
  }

  async currentCommit(): Promise<string> {
    return this.commitLog.at(-1)?.hash ?? "0000000";
  }

  private nextHash(): string {
    this.commitCounter++;
    return `fake${String(this.commitCounter).padStart(3, "0")}`;
  }
}

// ---------------------------------------------------------------------------
// FakeEdoResolverAdapter — mirrors DoltgresEdoResolverAdapter semantics
// ---------------------------------------------------------------------------

export class FakeEdoResolverAdapter implements EdoResolverPort {
  constructor(private readonly store: FakeKnowledgeStoreAdapter) {}

  async pendingResolutions(
    now: Date,
    opts?: PendingResolutionsOptions
  ): Promise<Knowledge[]> {
    if (opts?.signal?.aborted) {
      throw new KnowledgeBusyError("Knowledge read aborted; retry shortly");
    }
    const rawLimit = opts?.limit ?? 100;
    if (!Number.isFinite(rawLimit)) {
      throw new Error("pendingResolutions limit must be finite");
    }
    if (rawLimit <= 0) return [];
    const limit = Math.min(Math.floor(rawLimit), 500);
    const strategy = opts?.strategy;
    // Hypotheses that are due, have a non-null strategy, and not yet resolved.
    const all = await this.store.listDomains();
    const candidates: Knowledge[] = [];
    for (const d of all) {
      const rows = await this.store.listKnowledge(d, { limit: 10_000 });
      for (const r of rows) {
        if (r.entryType !== "hypothesis") continue;
        if (!r.resolutionStrategy) continue;
        if (!r.evaluateAt) continue;
        if (r.evaluateAt.getTime() > now.getTime()) continue;
        if (strategy !== undefined) {
          if (strategy.endsWith(":")) {
            if (!r.resolutionStrategy.startsWith(strategy)) continue;
          } else if (r.resolutionStrategy !== strategy) {
            continue;
          }
        }
        const incoming = await this.store.listCitationsByCitedId(r.id);
        const isResolved = incoming.some(
          (c) =>
            c.citationType === "validates" || c.citationType === "invalidates"
        );
        if (isResolved) continue;
        candidates.push(r);
      }
    }
    candidates.sort(
      (a, b) => (a.evaluateAt?.getTime() ?? 0) - (b.evaluateAt?.getTime() ?? 0)
    );
    return candidates.slice(0, limit);
  }

  async resolveHypothesis(input: ResolutionInput): Promise<ResolutionResult> {
    return this.store.withWrite(
      {
        operationId: `edo.resolve:${input.hypothesisId}`,
        message: attributedCommitMessage(
          `edo: resolve hypothesis ${input.hypothesisId}`,
          input.attribution
        ),
      },
      async (write) => {
        const existing = (
          await write.listCitationsByCitedId(input.hypothesisId)
        ).find(
          (edge) =>
            edge.citationType === "validates" ||
            edge.citationType === "invalidates"
        );
        if (existing) {
          const canonical = await write.getKnowledge(existing.citingId);
          if (!canonical || existing.citationType !== input.edge)
            throw new KnowledgeWriteConflictError(input.outcomeId);
          assertKnowledgeReplay(canonical, {
            id: input.outcomeId,
            domain: input.domain,
            title: input.outcomeTitle,
            content: input.outcomeContent,
            entryType: "outcome",
            sourceType: input.sourceType,
            sourceRef: input.sourceRef ?? null,
          });
          return {
            outcomeId: existing.citingId,
            citationId: existing.id,
            resolvedConfidence:
              (await write.getKnowledge(input.hypothesisId))?.confidencePct ??
              0,
            alreadyResolved: true,
          };
        }

        // 1. Write the outcome row.
        // `confidencePct` is REQUIRED by the Doltgres schema (NOT NULL). Mirror
        // hypothesize/decide which seed initial confidence by source. Without
        // this, recordOutcome 500s on candidate-a (PR #1327 validation, 2026-05-28).
        const outcome = await write.addKnowledge({
          id: input.outcomeId,
          domain: input.domain,
          title: input.outcomeTitle,
          content: input.outcomeContent,
          entryType: "outcome",
          sourceType: input.sourceType,
          sourceRef: input.sourceRef ?? null,
          confidencePct: initializeConfidence({
            sourceType: input.sourceType,
          }).confidencePct,
        });

        // 2. Write the validates/invalidates citation.
        //    Adapter enforces CITATION_TARGET_EXISTS_AT_WRITE +
        //    EDGE_TYPE_MATCHES_CITED_ENTRY_TYPE.
        const citation = await write.addCitation({
          citingId: outcome.id,
          citedId: input.hypothesisId,
          citationType: input.edge,
          context: `resolved by ${input.sourceType}`,
        });

        // 3. Recompute confidence on the hypothesis (1-hop, pure).
        const resolvedConfidence = await this.recomputeWithin(
          write,
          input.hypothesisId
        );

        return {
          outcomeId: outcome.id,
          citationId: citation.id,
          resolvedConfidence,
          alreadyResolved: false,
        };
      }
    );
  }

  async recomputeConfidence(entryId: string): Promise<number> {
    return this.store.withWrite(
      {
        operationId: `knowledge.confidence:${entryId}`,
        message: `recompute confidence ${entryId}`,
      },
      (write) => this.recomputeWithin(write, entryId)
    );
  }

  private async recomputeWithin(
    write: KnowledgeWriteSession,
    entryId: string
  ): Promise<number> {
    // RECOMPUTE_IS_PURE_FROM_CITATIONS — read all incoming edges + the row,
    // compute from scratch, write. Order-independent under concurrency.
    const entry = await write.getKnowledge(entryId);
    if (!entry) {
      throw new Error(`recomputeConfidence: entry '${entryId}' not found`);
    }
    // Only hypotheses are recomputed from citations (task.0291).
    if (!isCitationRecomputed(entry.entryType)) return entry.confidencePct ?? 0;

    const incoming: Citation[] = await write.listCitationsByCitedId(entryId);
    const confidenceEdges = incoming.filter((c) => c.citationType !== "tracks");

    const next = recomputeConfidenceByPolicy(
      entry,
      confidenceEdges
    ).confidencePct;

    // Persist (idempotent — writing the same value is a no-op semantically).
    await write.updateKnowledge(entryId, { confidencePct: next });

    return next;
  }

  async walkChain(
    rootId: string,
    opts?: WalkChainOptions
  ): Promise<ChainNode[]> {
    if (opts?.signal?.aborted) {
      throw new KnowledgeBusyError("Knowledge read aborted; retry shortly");
    }
    const direction = opts?.direction ?? "both";
    const requestedDepth = opts?.maxDepth ?? WALK_CHAIN_DEFAULT_DEPTH;
    const maxDepth = Number.isFinite(requestedDepth)
      ? Math.min(Math.max(0, Math.floor(requestedDepth)), WALK_CHAIN_MAX_DEPTH)
      : WALK_CHAIN_DEFAULT_DEPTH;
    const requestedNodes = opts?.maxNodes ?? WALK_CHAIN_DEFAULT_MAX_NODES;
    const maxNodes = Number.isFinite(requestedNodes)
      ? Math.min(Math.max(1, Math.floor(requestedNodes)), WALK_CHAIN_MAX_NODES)
      : WALK_CHAIN_DEFAULT_MAX_NODES;
    const root = await this.store.getKnowledge(rootId);
    if (!root) return [];

    const visited = new Set<string>([rootId]);
    const knownAbsent = new Set<string>();
    const out: ChainNode[] = [{ entry: root, depth: 0, edgeFromParent: null }];
    let frontier: string[] = [rootId];

    for (
      let depth = 1;
      depth <= maxDepth && frontier.length > 0 && out.length < maxNodes;
      depth++
    ) {
      if (opts?.signal?.aborted) {
        throw new KnowledgeBusyError("Knowledge read aborted; retry shortly");
      }
      const candidates = new Map<
        string,
        { citationType: CitationType; direction: "out" | "in" }
      >();
      for (const parentId of frontier) {
        if (direction === "out" || direction === "both") {
          const outgoing = (
            await this.store.listCitationsByCitingId(parentId)
          )
            .filter((c) => c.citationType !== "tracks")
            .sort((a, b) => a.citedId.localeCompare(b.citedId));
          for (const c of outgoing) {
            if (
              visited.has(c.citedId) ||
              knownAbsent.has(c.citedId) ||
              candidates.has(c.citedId)
            ) {
              continue;
            }
            candidates.set(c.citedId, {
              citationType: c.citationType,
              direction: "out",
            });
          }
        }
        if (direction === "in" || direction === "both") {
          const incoming = (
            await this.store.listCitationsByCitedId(parentId)
          )
            .filter((c) => c.citationType !== "tracks")
            .sort((a, b) => a.citingId.localeCompare(b.citingId));
          for (const c of incoming) {
            if (
              visited.has(c.citingId) ||
              knownAbsent.has(c.citingId) ||
              candidates.has(c.citingId)
            ) {
              continue;
            }
            candidates.set(c.citingId, {
              citationType: c.citationType,
              direction: "in",
            });
          }
        }
      }
      const next: string[] = [];
      for (const id of [...candidates.keys()].sort()) {
        if (out.length >= maxNodes) break;
        const child = await this.store.getKnowledge(id);
        if (!child) {
          knownAbsent.add(id);
          continue;
        }
        const edgeFromParent = candidates.get(id);
        if (!edgeFromParent) continue;
        visited.add(id);
        out.push({ entry: child, depth, edgeFromParent });
        next.push(id);
      }
      frontier = next;
    }

    return out.sort(
      (a, b) => a.depth - b.depth || a.entry.id.localeCompare(b.entry.id)
    );
  }
}
