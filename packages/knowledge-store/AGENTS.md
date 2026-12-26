# knowledge-store · AGENTS.md

> Scope: this directory only. Keep ≤150 lines. Do not restate root policies.

## Metadata

- **Last reviewed:** 2026-11-10
- **Owners:** @derekg1729
- **Status:** stable

## Purpose

Shared ports, contribution workflow, and adapters for versioned domain knowledge backed by Doltgres. Generic schema lives in `@cogni/knowledge-base`; each node may add companion tables and niche seeds.

## Pointers

- [Spec](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/knowledge-data-plane.md) — authoritative design
- [Design doc](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/design/knowledge-data-plane-prototype.md) — spike results + agent tooling roadmap
- [proj.poly-prediction-bot](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/work/projects/proj.poly-prediction-bot.md) — parent project

## Boundaries

```json
{
  "layer": "packages",
  "may_import": ["packages"],
  "must_not_import": [
    "app",
    "features",
    "ports",
    "core",
    "adapters",
    "shared",
    "services"
  ]
}
```

**External deps:** `@cogni-dao/doltgres-admission` (bundled engine protocol), `zod` (schema validation), `postgres` (Doltgres wire protocol — adapter subpath only).

## Public Surface

**Root barrel** (`@cogni/knowledge-store`):

- Read serialization: `toKnowledgeRow` — canonical wire fields with Date/null/default normalization
- `KnowledgeStorePort.readWorkEdo` (optional): bounded tracked hypotheses and outcome previews through the Doltgres adapter; two composed reads share one deadline.
- EDO attribution (task.0133, hub `activity-attribution`): `EdoCapability` writes (`hypothesize`, `decide`, `recordOutcome`) and `ResolutionInput.attribution` take one required, host-built `WriteAttribution { actor, requestedBy?, run? }`; the commit's first line is `edo: ... by actor:<actor>`, a node run adds `Requested-by:` then `Run:` (`attributedCommitMessage`, rejects any value with a line break). `EdoToolCapability` is the tool-facing shape with the attribution already bound by the host. `shapeKnowledgeHistory` reads a direct commit's first-line `by actor:` as `actor` and its `Requested-by:` and `Run:` lines as `requestedBy` and `run`; for such an attributed commit the `reason` is the first line without the actor suffix, while a commit with no `by actor:` suffix keeps its whole cleaned message as the reason (a contribution commit keeps its own principal and message). `CommitTextInvalidError` (an entry id with a line break) is caller input, a 400
- Confidence (task.0291): readers serve the stored `confidence_pct`; it changes only when that row is written. Contribution `insert`/`update` edits take an optional `confidencePct` (1-95) set by hub guide `knowledge-confidence-guide`; `resolveContributionConfidence` applies the only guards (agent cap on new rows, update omitting it keeps the stored value, raise bounded to `MAX_CONTRIBUTION_RAISE` over the value on main, bets and goals ignore it) and `create`/`appendCommit` return `writtenRows` with the stored value per row (task.0296). A contribution `cite`/`uncite` writes only `citations`; EDO outcome writes and merge recompute hypotheses.
- Refinement standard (task.0286, measure before serving): `REVISION_STANDARD_V1` (`revision-class@1`) classifies each content revision as `refinement`, `restructure` or `churn` (unreviewed write, oscillation, bloat) and replays unit trust (a unit is a sentence or table cell, `contentUnits`) that only reviewed refinement and validated use raise (`replayAtom`, `atomConfidence`, `refinementShare`). `trustSurvival` is the honesty measure: lift of trust AUC over unit-age and ungated survived-revision controls, with an atom-bootstrap interval; serving waits until the interval's low end is above 0. `readRefinementHistory(query, end)` (doltgres adapter) reads full content from `dolt_diff_knowledge`, folds one inbox into one revision and attaches added citations and validated spec uses. Nothing serves it yet; the app KPI `knowledge.refinement@1` (adoption PR) will read it.
- Types: `KnowledgeStorePort`, `KnowledgeWriteSession` (closed callback scope), `Knowledge`, `NewKnowledge`, `DoltCommit`, `DoltDiffEntry`, `SourceType`
- Schemas: `KnowledgeSchema`, `NewKnowledgeSchema`, `DoltCommitSchema`, `DoltDiffEntrySchema`, `SourceTypeSchema`
- Goal layer (story.5101): `KnowledgeStorePort.listActiveGoals()` (required port method, NO_GOAL_CAP), `ActiveGoal`, `GOAL_ENTRY_TYPE`, `GOAL_ID_PREFIX`, `GOAL_RETIRING_EDGE`, `isGoalRowId`, `selectActiveGoals`, `resolveGoals`, `renderGoalsLines`, `GOALS_BOOTSTRAP_INSTRUCTION`, `GoalsSection`, `GoalRequiresContributionError` (direct writes never touch goals), `createKnowledgeCapability(...).listActiveGoals` (for `core__goal_list`)
- Governing discovery: `listGoverningIndex()`, `GOVERNING_ENTRY_TYPES`, `isGoverningEntryType`, `selectGoverningIndex`, `GoverningIndexRow` — content-free, uncapped, nonblank triggers, no superseded targets. Doltgres and fake adapters use this same selector.
- Session cognition (bug.0018, 0.14.0): `readCognitionSnapshot(port, orientationIds, options?)` returns `{ snapshot: { revision, domains, governingIndex, orientation, goals, readMs }, memoHit, stale, staleReason? }`. It holds domains with entries, the projected governing index, active goals, and the first existing orientation body (the candidates are looked up in parallel). Nothing else is read. One HEAD check is shared per port. A HEAD check or read that hangs past `COGNITION_HEAD_ABANDON_MS` (30 s) is abandoned. At most `COGNITION_MAX_UNSETTLED` (2) HEAD checks and 2 reads may be unsettled; beyond that, callers get the kept snapshot or a 503. Only an in-order HEAD result starts a read, so a late, older HEAD result is ignored and cannot regress the kept snapshot. Only a complete snapshot that started after the kept one is kept. Once a complete snapshot exists, a slow or failed HEAD check (`COGNITION_REVISION_DEADLINE_MS` 250) or a slow, failed or degraded fresh read (`COGNITION_FRESH_READ_DEADLINE_MS` 600) serves it `stale`, for up to `COGNITION_MAX_STALE_MS` (900 s, the session loader TTL) since HEAD last confirmed it. This bounded stale window is a deliberate exception to the knowledge-read-path-hosting rule "no stale window", made for bootstrap latency. A caller with nothing to serve (a fresh pod, or idle past the stale window) waits up to `COGNITION_COLD_DEADLINE_MS` (5 s), then gets `CognitionUnavailableError`, which the route answers with a retryable 503. That read costs about 1-2 s on production Doltgres, so a cold p95 ≤1 s holds only while a snapshot is kept. The cap bounds how many queries cognition adds while the store hangs. It does not protect the pool: one read is about 5 queries on a 5-connection pool with no statement timeout, so a truly hung query holds its connection until restart. Headers: `cognitionEtag` (null for a stale, degraded or hubless bundle, so a stale bundle is never 304-confirmed), `cognitionEtagMatches`, `cognitionServerTiming` and `COGNITION_CACHE_CONTROL`. Goal KPI readings are not part of cognition; agents read `GET /api/v1/metrics/goals`.
- Node-admin seam: `NodeAdminAuthority`, `NodeAdminActor`, `NodeAdminDecision`, `checkNodeAdmin`, `isPrivilegedPriority` (priority <= 1), `NodeAdminRequiredError`, `touchesGoalLayer`, `TouchedCitation`

**Pure subpath** (`@cogni/knowledge-store/contracts`):

- Bounded `KnowledgeSummarySchema`, Browse/Overview query/page schemas and inferred types; `browseKnowledge` / `overviewKnowledge` port methods project metadata globally and bind continuations to query and operation. A search window matches in the app over keyset batches of candidate bodies after the cursor, inside the same budget, and stops at a page of matches plus one more (cursor after the last match), at the end of the candidates (no cursor), or at `KNOWLEDGE_BROWSE_SEARCH_SCAN_MAX_ROWS` examined rows (SEARCH_SCAN_BOUNDED: cursor after the last examined row, so an empty window with a cursor is progress). Below that bound one submit searches every candidate; `scannedRows` counts the rows examined (0.20.0, bug.0048). Both pages carry the observed committed HEAD (not a snapshot token) and `total`: the exact count for the window's filters (one `COUNT(*)` read per window inside the same budget; with `search`, the candidate set). Browse limits are exported constants (`KNOWLEDGE_BROWSE_PAGE_SIZE`, `KNOWLEDGE_BROWSE_SEARCH_SCAN_MAX_ROWS`, `KNOWLEDGE_BROWSE_FILTER_VALUES_MAX`, `KNOWLEDGE_BROWSE_FILTER_VALUE_MAX_LENGTH`, `KNOWLEDGE_BROWSE_SEARCH_MAX_LENGTH`, `KNOWLEDGE_BROWSE_CURSOR_MAX_LENGTH`) that the schemas and adapters use; consumers import them instead of copying. Totals are remembered per (revision, filters) in the adapter, so Next windows never recount. `KnowledgeGraphResponseSchema` (contracts) is the whole-corpus graph wire shape. `readKnowledgeGraph(port, { ifNoneMatch, signal })` is the framework-agnostic graph route handler (`{ status: 200|304|503, headers, body, log }`): ETag = HEAD and 304 without a read; one pinned read per revision per port (counts + serialized body memoized; concurrent callers share the in-flight read; failures forgotten); retryable 503 on deadline/abort/failure; `knowledge.graph_read` logs counts, bytes and `budgetExceeded` against the exported budget (`KNOWLEDGE_GRAPH_ENVELOPE_BYTES_BUDGET` + `KNOWLEDGE_GRAPH_NODE_BYTES_BUDGET`/node + `KNOWLEDGE_GRAPH_EDGE_BYTES_BUDGET`/edge, capped at `KNOWLEDGE_GRAPH_RESPONSE_BYTES_BUDGET`). The port's `readKnowledgeGraphSnapshot` reads HEAD, domains, projected nodes and `id, citing_id, cited_id, citation_type` citations, then HEAD again (retrying if it moved), under the `graphTimeoutMs` deadline (default 30s) and the shared read admission (0.13.0, task.0059).
- Canonical `KnowledgeRowSchema` / `KnowledgeRow`, knowledge and EDO capability contracts, parameters and results. No adapters or capability implementations.
- History wire schemas (story.0023): `HistoryEntrySchema`, `HistoryOutputSchema`, `HistoryOutput`, `knowledgeHistoryOperation`. Root also exports `readKnowledgeHistory(port, id)`: a framework-agnostic handler returning `{ status, body, log }` (200, 404, 503; never throws).

**Subpath** (`@cogni/knowledge-store/adapters/doltgres`):

- `DoltgresKnowledgeStoreAdapter` (`withWrite` required for mutations), `DoltgresAdapterConfig` (injected shared writer session; optional finite `browseTimeoutMs`, default 15s), `buildDoltgresClient`, `DoltgresClientConfig`
- `DomainSql`, `getDoltgresDomain`, `updateDoltgresDomain`, `deleteDoltgresDomain`: domain SQL operations for caller-owned query callbacks; mutations require the caller's existing admitted write scope and do not admit or commit.
- `createDoltgresEntryResolver(sql)`, `EntryResolverSql` (adapter entry), `EntryResolver`, `EntryUnresolvedError` (root) — the work-items `EntryResolver` port for cites (task.0086): lock-free `AS OF` reads on the caller's pooled client, never `dolt_checkout` or `dolt_diff()` (panics on Doltgres 0.57.3). A main id pins `dolt_hashof('main')`; an inbox id pins the open contribution's `head_commit` (validated `^[0-9a-v]{32}$`). The package declares the port shape; it does not import work-items. History items carry `cites: []` so both planes share one shape. Rule `"metric"` (0.16.0, story.0033) resolves ids on main only: the same `dolt_hashof('main')` plus `AS OF` read, with `metric_spec IS NOT NULL AND status <> 'deprecated'`; an inbox ref never resolves under it; an unknown, spec-less or deprecated id is `EntryUnresolvedError`.
- `createDoltgresInboxStates(sql)`, `InboxStates`, `InboxStateSql` (adapter entry) — the work-items `InboxStatePort` (task.0122): `stateOf(contributionId, signal)` is one lock-free `SELECT state, head_commit FROM knowledge_contributions` on the caller's pooled client, raced against the signal; it answers `{ head, merged, open }` (`closed` without merging is neither merged nor open), `null` for an unknown inbox, and throws on a failed read. It lets the work-items status gates ask whether a design or deliverable inbox is still at the head a review pinned, and whether it merged, without reading knowledge tables themselves. It says nothing about who opened an inbox: no server check compares authors. The package declares the shape; it does not import work-items.
- `queryKnowledgeHistory(sql, id)`, `KnowledgeHistorySql`: the entry-history SQL, shared by the adapter's `history()` and by nodes or the operator that hold their own `sql`.
- `DoltgresKnowledgeContributionAdapter`, `DoltgresKnowledgeContributionAdapterConfig` (contribution-branch lifecycle)
- `createDoltgresPusher`, `DoltgresPusher`, `DoltgresPushConfig` (post-merge mirror to a Dolt remote; lazy `dolt_remote add` + `dolt_push`)
- `wrapPushSafe`, `PushOutcomeListener` (fire-and-forget wrapper with injectable success/failure callbacks — keeps logging out of the adapter)

**Subpath** (`@cogni-dao/knowledge-store/migrations`):

- `createDoltgresMigrationRunner`, `isDoltgresMigrationOutcomeUncertain`: bounded owned-session execution for the node-owned migrator; bundles the private engine with its guard. Journals, DDL, schema checks, identity and process lifecycle stay node-owned.

**Service** (`@cogni/knowledge-store/service/contribution-service`):

- `createContributionService`, `ContributionService`, `ContributionServiceDeps`
- `CITATION_TYPE_DEFINITIONS`, `describeCitation(type, "out"|"in")`, `CitationTypeDefinition`, `CitationTone` (CITATION_DIRECTION_IN_DEFINITION, bug.0011): every citation type owns its `outgoing` label ("supports"), `incoming` label ("supported by") and `tone`. Routes and diffs return the label and tone for the reader's side; UIs hold no relation wording of their own. A new citation type must add its definition (`satisfies Record<CitationType, …>` enforces it).
- `ContributionService.diffCitations(id)` → `ContributionCitationDiffEntry[]` with the citing side's `label`/`tone` (CITATION_DIFF_FOR_REVIEW, bug.0011): every citation edge the branch adds, removes or re-contexts (`dolt_diff(base, head, 'citations')`), sorted by citing, type, cited. Required port method `KnowledgeContributionPort.diffCitations`. Nodes return it beside `entries` from the contribution diff route so an edge-only inbox is never shown as empty. Each modified `ContributionDiffEntry` also carries `changedFields`: every knowledge column (camelCase) that differs in the full row diff, excluding `updatedAt`.
- Closed inboxes (CLOSED_HEAD_TAGGED_BEFORE_DELETE, bug.0107): `close` tags the recorded head `inbox/<contribution id>` (`SELECT dolt_tag(...)`) before deleting the branch, so its commits stay reachable and `diff`/`diffCitations` stay readable. A tag that cannot be proven keeps the branch (housekeeping debt, never a failed close); an existing tag counts as landed. Merged branches are deleted untagged. When a diff read fails, the adapter checks `dolt.commits` for the recorded base and head; only a missing commit (closed before this fix, then collected) throws `ContributionStateError` (409). Any other failure, including a failed check, rethrows the original error.
- `ContributionServiceDeps.pushMainOnMerge?: () => Promise<void>` — optional post-merge mirror hook; caller owns error handling (service does not await + does not catch)
- Open-inbox cap removed (`NO_OPEN_CONTRIBUTION_CAP`, bug.0061): `createContributionService` enforces no per-principal open-contribution limit and performs no pre-create open-count query; `ContributionServiceDeps.rateLimit` is optional and ignored (`@deprecated`) and `ContributionQuotaError` is marked `@deprecated` and kept exported for pin-only fleet adoption. EDO compounding (`findOpenForPrincipal`) still appends onto an existing open contribution when one exists.
- `ContributionServiceDeps.nodeAdmin: NodeAdminAuthority` (REQUIRED since task.5508, bug.5677: an unwired node fails typecheck instead of 503 on every merge; a node with no authority passes an explicit fail-closed one, `checkNodeAdmin` keeps its runtime undefined guard for JS callers) — merge gate (0.19.0, bug.0044). `merge` refuses non-user principals, returns a terminal receipt as readback with no admin check, then requires `nodeAdmin.check` for every first merge (not only goal-layer) after the raw-diff read (`KnowledgeContributionPort.touchedIds`) pins the head and before the merge, which is pinned with `expectedHeadCommit`. `close` by the owner needs nothing, and the owner is the user id alone, whatever the credential (0.20.0, task.0144: it also compared `principalKind`, so a bearer and a session on one user did not own the same inbox; **Release note:** a session user can now close an inbox that a bearer of the same user id opened, and the reverse; the refusal messages say "requires node admin"); `close` of another principal's contribution needs `nodeAdmin.check` with `actor` (new optional arg). **Release note:** adopters must wire `nodeAdmin` before upgrading, because non-goal merges previously needed no authority. A node that wires none now fails closed 503 (`authz_unavailable`) on every merge and non-owner close, where before only goal-layer merges did; a non-admin human gets 403 (`authz_denied`). The error action is `knowledge.contributions.merge` (was `.merge.goal`) / `knowledge.contributions.close`.

## Ports

- **Implements:** `KnowledgeStorePort`
- **Uses:** none

## Responsibilities

- This directory **does**: define port interface, Zod domain schemas, Doltgres adapter (CRUD + commit/log/diff), connection factory with Doltgres-compatible settings.
- This directory **does not**: define schema (node packages own that), load env vars, own database provisioning or process lifecycle. Shared engine admission/branch mutation is delegated to `@cogni-dao/doltgres-admission`.

## Notes

- **postgres.js parameterized queries don't work on Doltgres** — adapter uses `sql.unsafe()` + `escapeValue()` for all queries.
- **`ON CONFLICT ... EXCLUDED` unsupported** — `upsertKnowledge` uses try-INSERT / catch-duplicate / fallback-UPDATE.
- **JSONB `@>` and ILIKE not supported** — fallbacks: `CAST(tags AS TEXT) LIKE` and `LOWER(col) LIKE`.
- **Doltgres 0.56 RBAC is non-functional** — GRANT reports success but roles can't even `SELECT current_user`. Runtime `DOLTGRES_URL_*` must connect as `postgres` superuser until upstream lands working role access.
- **`fetch_types: false` required** on all postgres.js connections (pg_type grants missing).
- Schema lives in node packages (`nodes/{node}/packages/doltgres-schema/`) because nodes may add companion tables and fork takes schema with it.
- `core__knowledge_search` / `core__knowledge_read` / `core__knowledge_write` BoundTools shipped in `@cogni/ai-tools`; brain graph uses them via tool runtime.

Contribution adapters require an explicit independent `writerSession` or `branchSql`; no write path falls back to its read client. The existing session runner registers each reader and rejects both initial and replacement writer aliases before SQL; rejected replacement factories never destroy a reader. Pure read-only store construction remains supported.

metricSpec and kpiBindings are nullable reviewed JSON fields. Omitted updates preserve them; explicit null clears them. The node validates metric semantics; this package never executes calculators.

Browse/Overview accept an optional AbortSignal and share one finite admission + HEAD + metadata/body-window deadline, including SSR. Per borrowed pool, at most max−1 native windows (one on a single-slot pool) and 32 waiting callers are admitted. Deadlines/aborts retain permits until native server settlement. Server (`PostgresError`) and closed-connection errors (`CONNECTION_CLOSED`/`CONNECTION_DESTROYED`/`CONNECTION_ENDED`/`ECONNRESET`/`ECONNREFUSED`) release the permit at once; unknown transport outcomes hold it for 4× the deadline, then release. A permit released after ECONNRESET/CONNECTION_CLOSED may coexist with an orphaned bounded (LIMIT 21) native query — accepted. No borrowed pool is canceled, closed or replaced; multi-slot pools retain one slot for unrelated readers. The private writer executor exposes no ordinary-read API, so this narrow reader guard follows Work’s retained-settlement accounting without writer admission.
- `bindEdoToolCapability(edo, attribution)` (task.0175): binds the EDO write capability to the host's per-call attribution so a tool never names one; the node passes its run attribution function.
