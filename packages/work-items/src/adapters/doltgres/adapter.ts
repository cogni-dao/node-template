// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/** Doltgres runtime authority for deployed work items. */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import {
  acquireDoltWriterLocks,
  createDoltLocalWriteGate as createAdmissionLocalWriteGate,
  DoltWriterAdmissionError,
  type DoltWriterLock,
  isDoltLocalWriteGateTimeoutError,
  reconcileAbandonedDoltOperation,
} from "@cogni-dao/doltgres-admission";

/** Structural FIFO gate shared by same-process Doltgres writers without cross-bundle singletons. */
export interface DoltLocalWriteGate {
  acquire(timeoutMs: number): Promise<() => void>;
}
/** Create one FIFO local write gate instance. */
export function createDoltLocalWriteGate(): DoltLocalWriteGate {
  return createAdmissionLocalWriteGate();
}
import type { ReservedSql, Sql } from "postgres";
import {
  WorkItemDeletionRetiredError,
  WorkItemGateFactsUnavailableError,
  WorkItemGateUnmetError,
  WorkItemHumanQuoteForbiddenError,
  WorkItemRevisionConflictError,
  WorkItemScoresInvalidError,
  WorkItemsBusyError,
  WorkItemsCapacityError,
  WorkItemWriteOutcomeUnknownError,
} from "../../errors.js";
import {
  findHumanQuoteViolationsOnCreate,
  findHumanQuoteViolationsOnPatch,
} from "../../no-human-quotes.js";
import type {
  WorkItemReaderHealth,
  WorkItemWriterHealth,
} from "../../content.js";
import type {
  ActorKind,
  ExternalRef,
  SubjectRef,
  WorkItem,
  WorkItemId,
  WorkItemQueryPort,
  WorkItemScore,
  WorkItemSummary,
  WorkItemScores,
  WorkItemStatus,
  WorkItemType,
  WorkQuery,
  WorkRelation,
} from "../../index.js";
import { toWorkItemId } from "../../index.js";

export {
  WorkItemLeaseConflictError,
  WorkItemRevisionConflictError,
  WorkItemsBusyError,
  WorkItemsCapacityError,
} from "../../errors.js";

import {
  ARTIFACT_KINDS,
  ARTIFACTS_LIST_MAX,
  type ArtifactKind,
  type NewWorkItemArtifact,
  type ScorecardRow,
  type WorkItemArtifact,
  type WorkItemArtifactStore,
} from "../../artifacts.js";
import {
  CITE_COMMIT_PATTERN,
  type CiteRef,
  CitesInvalidError,
  CitesUnsupportedError,
  citeIssues,
  type EntryResolver,
  EntryResolverUnavailableError,
  EntryUnresolvedError,
} from "../../cites.js";
import {
  type MetricBaselinePort,
  type MoveInput,
  moveIssues,
  MovesInvalidError,
  MovesUnsupportedError,
  parseStoredMoves,
  pinMoves,
  type WorkItemMove,
} from "../../moves.js";
import {
  classifyDeliverable,
  type Deliverable,
  evaluateMove,
  GATE_CHILDREN_MAX,
  type GateFacts,
  type GateItem,
  gateNeeds,
  parsePullRequestUrl,
  refusesPathChange,
  type InboxFacts,
  type InboxStatePort,
  type PrFacts,
  type PrFactsPort,
} from "../../gates.js";
import { statusRank } from "../../transitions.js";
import { parseWorkItemScores } from "../../scores.js";
import {
  formatCitesTrailer,
  type HistoryCite,
  cutHistoryPage,
  HistoryCursorUnknownError,
  HISTORY_READ_ROWS,
  type HistoryDiffRow,
  type HistoryPage,
  type HistoryEntry,
  normalizeChangeReason,
  parseWorkItemCommitMessage,
  shapeHistory
} from "../../history.js";
import {
  attributionCommitLines,
  requireWriteAttribution,
  type WriteAttribution,
  type WriteRunKind,
} from "../../attribution.js";
import { normalizeWorkItemOrder } from "../../query-order.js";
import {
  type CompiledWorkItemRankPolicy,
  DEFAULT_COMPILED_RANK_POLICY,
  resolveWorkItemRankPolicy,
  type WorkItemRankPolicyInput,
} from "../../rank-policy.js";
import {
  WORK_SUMMARY_PAGE_MAX,
  WORK_TEXT_SCAN_MAX_ROWS,
  type WorkSummaryReadOptions
} from "../../summary-query.js";
import type { WorkBoardColumnPages } from "../../board.js";

import { decodeCursor, encodeCursor, InvalidCursorError, queryIdentity, type WorkItemCursor } from "./cursor.js";
import type {
  WorkItemsContentPort,
  WorkItemsCreateInput,
  WorkItemsPatchInput,
  WorkItemsPatchSet,
} from "./ports.js";

export const OPERATOR_ID_FLOOR = 5000;
/** TEXT_SCAN_BOUNDED: the shared per-request text scan cap (task.0055). */
export { WORK_TEXT_SCAN_MAX_ROWS };
/** Rows per text-scan batch; the last batch shrinks to stay within the cap. */
const TEXT_SCAN_BATCH_ROWS = 501;
const AUTO_ID_RETRIES = 5;
const COMMIT_TAG = "work-items";
const OP_BRANCH_PREFIX = "work-item-op/";
/**
 * Where an unprovable operation branch is parked. Renaming out of
 * `OP_BRANCH_PREFIX` is what lets writes recover: the sweep only enumerates the
 * op namespace, so a quarantined ref stops blocking every future write while
 * its commits stay byte-for-byte intact and inspectable.
 */
const QUARANTINE_BRANCH_PREFIX = "work-item-quarantine/";
export const LOCK_WAIT_MS = 30_000;
const LOCK_RETRY_MS = 50;
const OPERATION_QUEUE_WAIT_MS = 30_000;
const QUERY_TIMEOUT_MS = 5_000;
/**
 * Budget for REF HOUSEKEEPING — `dolt_branch` create/delete/rename. Six times
 * the DML budget, because these are not DML and they do not share its failure
 * mode.
 *
 * Measured on operator production 2026-10-09: with one budget for everything,
 * `dolt_branch` exceeded 5s under load, `terminateClient` destroyed the pool,
 * and the PATCH 500'd AFTER its merge had already landed on `main`. Worse, the
 * same 5s applied to the quarantine rename, so the one operation whose job is
 * to clear a stuck branch was itself killed by the timeout — writes stayed
 * down with the fix deployed.
 *
 * A longer budget here is strictly safer than a shorter one: a rename or a
 * delete of an operation ref mutates no rows, so the only thing a timeout buys
 * is a destroyed connection and an orphaned ref.
 */
const BRANCH_TIMEOUT_MS = 30_000;
/**
 * Stages that move REFS or SESSION STATE and write no rows — see
 * BRANCH_TIMEOUT_MS. `branch.create` is `dolt_checkout('-b', …)` and
 * `main.checkout` is `dolt_checkout('main')`; neither touches
 * `public.work_items`, so neither has a half-written row for a timeout to
 * protect. `merge.apply` and every `dml.*` stage deliberately stay on the DML
 * budget, because those DO write rows and a runaway one must be cut off.
 *
 * `branch.create` belongs here for a measured reason: Doltgres ref operations
 * get slower as refs accumulate, and the quarantine lane ADDS a ref each time
 * it parks an unprovable branch. On operator production that closed a loop —
 * `dolt_checkout -b` blew the 5s budget, the pool was destroyed, the orphaned
 * branch became unprovable residue, the next attempt quarantined it and added
 * another ref, and the following attempt was slower still. Writes to one item
 * failed six consecutive times while a freshly created item patched fine,
 * because the pile only has to be big enough to cross the budget.
 */
/** A stage that completes faster than this is a debug line; at or over it, an info line. */
const SLOW_STAGE_MS = 1000;
const BRANCH_HOUSEKEEPING_STAGES = new Set([
  "branch.create",
  "branch.delete",
  "main.checkout",
]);
export const RESERVE_TIMEOUT_MS = 10_000;
/**
 * Writer settlement backoff (bug.0042). A held writer retries its fencing proof
 * on exponential backoff with equal jitter: attempt n waits between half and
 * all of `min(SETTLE_MAX_MS, SETTLE_BASE_MS * 2^n)`. The floor stops a
 * contended lock from spinning; the jitter stops replicas from probing the
 * substrate in lockstep after a shared outage.
 */
const SETTLE_BASE_MS = 1_000;
const SETTLE_MAX_MS = 30_000;
/**
 * How long an abandoned-but-unsettled operation may hold the writer before
 * settlement takes over. Most late acknowledgements arrive within this window
 * and release the writer on their own; a half-open socket never does.
 */
const SETTLE_GRACE_MS = 15_000;
/**
 * How long a retired reader generation may wait for its in-flight query before
 * the adapter ends it (bug.0115). A read has no native effects, so nothing
 * needs proof, and the reader pool is one connection wide, so no sibling query
 * gains from a grace: end it at once. A hung query on a half-open socket would
 * otherwise keep its reader slot until a restart.
 */
const READ_RECLAIM_MS = 0;
/**
 * Most reader generations the adapter may end in one READ_RECLAIM_WINDOW_MS
 * (bug.0115). An ended socket's server session can outlive it on a dead path
 * until the server's TCP keepalive drops it, so repeated reclaims must not open
 * fresh sessions without bound. Past the cap, reads answer a retryable 503 until
 * the oldest reclaim leaves the window.
 */
const READ_RECLAIM_LIMIT = 4;
const READ_RECLAIM_WINDOW_MS = 60_000;
/** A reader lane held this long fails deep readiness; shorter holds are ordinary slow reads (bug.0115). */
const READER_HELD_UNREADY_MS = 30_000;
/** How long settlement waits for the retired generation's execution to unwind after its pool ends. */
const SETTLE_WAIT_MS = 5_000;
/** A multi-hour hold must not log every refused request: one `writer_refused` line per window, with a count. */
const REFUSAL_LOG_MS = 10_000;
/** The PR read a forward move takes before the writer lock: one timeout, one cache window per PR URL (task.0122). */
const PR_FACTS_TIMEOUT_MS = 5_000;
const PR_FACTS_CACHE_MS = 60_000;
/** A failed PR read is remembered this long, so a down or rate-limited GitHub is not hammered (60 reads an hour). */
const PR_FACTS_FAILURE_CACHE_MS = 10_000;
/** Only content commands own a branch session and reconcile interrupted writes. */
type BranchReconciliation = "required" | "skipped";

export interface WorkItemLogger {
  /** Optional: where a stage that started or finished quickly goes. A logger without it drops those lines. */
  debug?(fields: Record<string, unknown>, message: string): void;
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}
export interface DoltgresWorkItemAdapterOptions {
  readonly idFloor?: number;
  readonly logger?: WorkItemLogger;
  readonly lockWaitMs?: number;
  readonly lockRetryMs?: number;
  /** Optional shared FIFO gate serializing same-process writers before advisory lock acquisition. */
  readonly localWriteGate?: DoltLocalWriteGate;
  /** Database mode requires proof that no legacy writer serves this database. */
  readonly writerLockProtocol?: "bridge" | "database";
  readonly queueWaitMs?: number;
  readonly queryTimeoutMs?: number;
  /**
   * Budget for `dolt_branch` ref housekeeping. Defaults to 6× `queryTimeoutMs`'s
   * default; see BRANCH_TIMEOUT_MS for why it is separate.
   */
  readonly branchTimeoutMs?: number;
  readonly reserveTimeoutMs?: number;
  /** First settlement backoff step for a held writer; see SETTLE_BASE_MS. */
  readonly settleBaseMs?: number;
  /** Settlement backoff ceiling; see SETTLE_MAX_MS. */
  readonly settleMaxMs?: number;
  /** Grace before an unsettled abandoned operation is settled; see SETTLE_GRACE_MS. */
  readonly settleGraceMs?: number;
  /** Wait for the retired generation to unwind; see SETTLE_WAIT_MS. */
  readonly settleWaitMs?: number;
  readonly recreateClient?: () => Sql;
  /** Rebuilds the dedicated QUERY pool after a terminal connection failure. */
  readonly recreateReadClient?: () => Sql;
  /** Maximum reader connections across the live and draining generations. Caller budgets two pool widths. */
  readonly readConnectionBudget?: number;
  /** Window before a retired reader generation that has not drained is ended; see READ_RECLAIM_MS. */
  readonly readReclaimMs?: number;
  /**
   * Dedicated pool for the QUERY port. Reads run on it instead of the write
   * lane — see `readOnCleanMain`.
   *
   * Omitting it does NOT opt out of the read lane. When `recreateClient` is
   * set, the adapter derives its own read pool from that factory on first
   * read, because 0.1.5 shipped the read lane as an option every node had to
   * hand-wire and not one of them did: the whole fleet kept serializing reads
   * behind the write queue while the fix sat in the package, inert. A lane
   * that only works when six repositories each remember to pass an argument
   * is not a fix, so the package owns it. Pass this explicitly only to give
   * reads a WIDER pool than the write factory builds.
   */
  readonly readClient?: Sql;
  /**
   * Pins a patch's `cites` to commits (task.0086). Called inside the writer lock,
   * before the branch checkout, within one `queryTimeoutMs` deadline. Without it a
   * patch that carries cites is refused with `CitesUnsupportedError`; a reason still works.
   */
  readonly entryResolver?: EntryResolver;
  /**
   * Reads a metric's latest good observation id when a `moves` entry first appears (story.0033).
   * Called inside the writer lock with `entryResolver`, which checks the metric ids under rule `"metric"`.
   * Without both, a patch that sets a non-empty `moves` is refused with `MovesUnsupportedError`;
   * `moves: []` still works.
   */
  readonly metricBaseline?: MetricBaselinePort;
  /**
   * PR head and merge state for the forward moves out of implementation review, validation and merge of a code item
   * (task.0122). Read BEFORE the writer lock, with a 5 s timeout, a 60 s cache per PR URL and a 10 s failure cache; a failed
   * read is 503 and nothing is written. Without it those moves answer 503 (a fact is never guessed).
   */
  readonly prFacts?: PrFactsPort;
  /** Inbox head and merge state, a local read inside the gate. Without it a knowledge move answers 503. */
  readonly inboxes?: InboxStatePort;
  /**
   * `owner/repo` of the repositories whose pull requests are code deliverables (case-insensitive). Unset or empty, a pull
   * request of any github.com repository is.
   */
  readonly prRepos?: readonly string[];
  /** This hub's own origin: a story validation must name it. Unset, a story validation is refused (fail closed). */
  readonly hubOrigin?: string;
  /** Optional declarative ranking policy governing SQL sort/filter, summary rankScore, cursor binding, and triage requiredAxes. */
  readonly rankPolicy?: WorkItemRankPolicyInput;
}

interface OperationContext {
  readonly operationId: string;
  readonly operation: string;
  branch?: string;
  abandoned?: Error;
  rejectCaller?: (error: Error) => void;
  nativeUnknown?: boolean;
  mutationState?: PendingBranchState<unknown>;
  admitting?: boolean;
  laneMutated?: boolean;
  /**
   * Set before the first writer-lock request leaves the client. Until then the
   * session can hold no lock and has changed nothing, so a transport failure
   * leaves no native state to settle (bug.0042).
   */
  effectsPossible?: boolean;
  /** Resolves when this operation's execution has fully unwound. */
  settled?: Promise<void>;
  /** The writer pool generation this operation runs on; a retired one can no longer hold the writer. */
  pool?: Sql;
  acknowledged?: boolean;
  acknowledge?: (value: unknown) => void;
}

/** Why the writer refuses new operations, from the first hold until settlement proves it free. */
interface WriterHold {
  readonly since: number;
  readonly reason: string;
  readonly stage: string;
  readonly operationId: string;
  readonly operation: string;
  readonly errorCode?: string;
  /** The held execution, re-pointed if a settlement attempt itself becomes uncertain. */
  context: OperationContext;
  /** The pool generation the held execution ran on; settlement ends it before proving anything. */
  pool: Sql;
  nativeState: "pending" | "unknown";
  attempts: number;
  timer?: ReturnType<typeof setTimeout>;
  running?: boolean;
  unavailableLogged?: boolean;
  /** Refusals since the last `writer_refused` line; one line per REFUSAL_LOG_MS. */
  refusedSinceLog: number;
  lastRefusalLogAt?: number;
}

interface ReadWaiter {
  readonly deadline: number;
  start(): void;
  reject(error: Error): void;
}

interface WorkItemConnection {
  readonly context: OperationContext;
  readonly pool: Sql;
  unsafe(query: string): Promise<ReadonlyArray<Record<string, unknown>>>;
}

type MutationVerb =
  | "create"
  | "patch"
  | "delete"
  | "claim"
  | "heartbeat"
  | "release"
  | "artifact";

/** The table an `artifact` operation inserts into; every other verb writes `work_items`. */
const ARTIFACT_TABLE = "work_item_artifacts";
/** Every artifact column but `body`: the item read never pays for a 16 KB review it does not return. */
const ARTIFACT_SUMMARY_COLUMNS =
  'id, item_id, seq, item_revision, kind, subject, verdict, "rows", note, url, author, run_id, run_kind, created_at';
/** A ref's columns: every column but `body` (hub work-item-artifacts, refs first). `rows` stays because `passGrade` needs it; `toArtifactRef` drops it. */
const ARTIFACT_REF_COLUMNS = ARTIFACT_SUMMARY_COLUMNS;

interface MutationProof {
  readonly verb: MutationVerb;
  readonly principal: string;
  /** The node run's subject and run (task.0133): written as the `Requested-by:` and `Run:` commit lines. Absent on a proof read back from a commit. */
  readonly requestedBy?: string | undefined;
  readonly run?: WriteAttribution["run"];
  itemId?: string;
  beforeRow?: Record<string, unknown>;
  afterRow?: Record<string, unknown>;
  /** Mutable on purpose: `moves` is final only after the preflight read of the row it replaces (story.0033). */
  readonly patchValues?: Record<string, unknown>;
  readonly runId?: string;
  readonly command?: string;
  readonly commandProvided?: boolean;
  /** `patch` only: the revision the compare-and-set was conditioned on. */
  readonly expectedRevision?: number;
  /** `patch` only: the required reason, written as a `Reason:` commit line (task.0052, task.0086). */
  readonly reason?: string;
  /** `patch` only: the cites the resolver pinned inside the lock; written as the last `Cites:` commit line. */
  cites?: readonly HistoryCite[];
  /** `artifact` only (task.0028): the id of the one inserted `work_item_artifacts` row; written as an `Artifact:` commit line. */
  readonly artifactId?: string;
  /** `artifact` only: the row's `seq`, assigned inside the lock before the insert; written as a `Seq:` commit line and required by the branch proof. */
  artifactSeq?: number;
}

interface MutationOptions<T> {
  readonly proof: MutationProof;
  readonly preflight?: (
    conn: WorkItemConnection,
    proof: MutationProof
  ) => Promise<void>;
  readonly shouldCommit?: (result: T) => boolean;
}

interface PendingBranchState<T> {
  readonly operationId: string;
  commitAttempted?: boolean;
  creationProven?: boolean;
  mergeAttempted?: boolean;
  outcomeSafelyAbsent?: boolean;
  readonly branch: string;
  readonly baseHash: string;
  readonly proof: MutationProof;
  result?: T;
  branchCommit?: string;
  requiresFreshOutcomeProof?: boolean;
}

interface ValidatedBranchTransition {
  readonly branch: string;
  readonly baseHash: string;
  readonly tip: string;
  readonly proof: MutationProof;
  readonly before: RowSnapshot;
  readonly after: RowSnapshot;
  readonly commitAt: number;
  /** `artifact` operations only: the proven inserted row's id (before and after are empty snapshots). */
  readonly artifactId?: string;
}

class PendingBranchRecoveryError<T = unknown> extends Error {
  constructor(
    readonly state: PendingBranchState<T>,
    readonly originalError: unknown
  ) {
    super("Work-item operation branch requires fresh-session recovery");
    this.name = "PendingBranchRecoveryError";
  }
}

const noopLogger: WorkItemLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

export class WorkItemAlreadyExistsError extends Error {
  constructor(public readonly id: string) {
    super(`work item id '${id}' already exists`);
    this.name = "WorkItemAlreadyExistsError";
  }
}

export class WorkItemAuthorizationError extends Error {
  constructor(public readonly id: string) {
    super(`Not authorized to mutate work item: ${id}`);
    this.name = "WorkItemAuthorizationError";
  }
}

export class DoltCommitFailedError extends Error {
  constructor() {
    super("Dolt work-item commit did not return a commit hash");
    this.name = "DoltCommitFailedError";
  }
}

export class DoltOperationFailedError extends Error {
  constructor(operation: string) {
    super(`${operation} did not report success`);
    this.name = "DoltOperationFailedError";
  }
}

export class DirtyWorkItemsMainError extends Error {
  constructor() {
    super("main has uncommitted work_items changes; refusing access");
    this.name = "DirtyWorkItemsMainError";
  }
}

export class ForeignMergeInProgressError extends Error {
  constructor() {
    super("main has a merge in progress not owned by the work-item adapter");
    this.name = "ForeignMergeInProgressError";
  }
}

export class WorkItemMergeConflictError extends Error {
  constructor() {
    super("work_items operation branch conflicted while merging to main");
    this.name = "WorkItemMergeConflictError";
  }
}

/**
 * The branch is STRUCTURALLY verified — linear history, frozen base intact,
 * exactly one `public.work_items` row diff, authoritative commit time — and
 * fails only `validateTransitionMatrix`. That distinction is what makes
 * quarantine safe: we know the ref holds at most one work-item row change, so
 * parking it loses nothing, whereas a branch whose tip or reachability could
 * not be established has proven nothing and must keep failing closed.
 */
class UnprovableTransitionError extends WorkItemsBusyError {
  constructor(message: string) {
    super(message, "evidence_preserved");
    this.name = "UnprovableTransitionError";
  }
}

class DoltMergeOutcomeUnknownError extends WorkItemsBusyError {
  constructor() {
    super(
      "Work-item merge outcome is unknown; adapter requires reconciliation",
      "outcome_unknown"
    );
    this.name = "DoltMergeOutcomeUnknownError";
  }
}

/** Preserve raw JSONB array indices so `hasMoves` / `movesMetric` match SQL slots 0..MOVES_MAX-1 without compaction drift. */
function rawMovesArray(value: unknown): readonly unknown[] | undefined {
  if (value === null || value === undefined) return undefined;
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  return Array.isArray(parsed) ? parsed : undefined;
}

/** One projected summary row → the shared summary contract. */
function rowToSummary(
  row: Record<string, unknown>,
  rankPolicy: CompiledWorkItemRankPolicy = DEFAULT_COMPILED_RANK_POLICY
): WorkItemSummary {
  const priority = optionalNumber(row.priority);
  const estimate = optionalNumber(row.estimate);
  const scores = optionalScores(row.scores);
  const moves = parseStoredMoves(row.moves);
  const rawMoves = rawMovesArray(row.moves);
  const projectId = optionalString(row.project_id);
  const labels = [...jsonArrayOf<string>(row.labels)];
  const type = String(row.type);
  const status = String(row.status);
  const evaluatedRank = rankPolicy.evaluate({
    scores,
    labels,
    status,
    type,
    moves: rawMoves,
    priority,
  });
  return {
    id: String(row.id),
    title: String(row.title),
    type,
    status,
    ...(priority !== undefined && { priority }),
    ...(estimate !== undefined && { estimate }),
    ...(scores !== undefined && { scores }),
    ...(moves !== undefined && { moves }),
    ...(projectId !== undefined && { projectId }),
    rankScore: evaluatedRank ?? null,
    labels,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at ?? ""),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at ?? "")
  };
}

function escapeValue(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Non-finite number");
    return String(value);
  }
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (value instanceof Date) return `'${value.toISOString()}'`;
  if (Array.isArray(value) || typeof value === "object") {
    return `'${JSON.stringify(value).replace(/\0/g, "").replace(/'/g, "''")}'::jsonb`;
  }
  return `'${String(value).replace(/\0/g, "").replace(/'/g, "''")}'`;
}

/**
 * `expectedRevision` is optional: omitted means an unconditioned patch, exactly
 * as before. When present it must be the row's integer version.
 */
function parseExpectedRevision(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  const parsed =
    typeof value === "string"
      ? /^\d+$/.test(value.trim())
        ? Number(value.trim())
        : Number.NaN
      : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(
      `patch: expectedRevision must be a non-negative integer (got ${String(value)})`
    );
  }
  return parsed;
}

function requirePrincipal(principalId: string): string {
  const value = principalId.trim();
  if (!value) throw new WorkItemAuthorizationError("unknown");
  return value;
}

/** The checked attribution of a write: a blank actor is unauthorized; any other bad value is a host bug (never stored). */
function requireAttribution(attribution: WriteAttribution): WriteAttribution {
  requirePrincipal(attribution?.actor ?? "");
  return requireWriteAttribution(attribution);
}

/** The proof fields every write carries from its attribution. */
function attributionProof(attribution: WriteAttribution): {
  readonly principal: string;
  readonly requestedBy?: string | undefined;
  readonly run?: WriteAttribution["run"];
} {
  return {
    principal: attribution.actor,
    ...(attribution.requestedBy !== undefined
      ? { requestedBy: attribution.requestedBy }
      : {}),
    ...(attribution.run ? { run: attribution.run } : {}),
  };
}

/**
 * SCORES_BOUNDS_IN_PACKAGE (story.5111): every adapter write runs the package
 * validator, so a caller that skips the HTTP contract cannot store an
 * unbounded or unevidenced `scores` blob. Throws before any write.
 */
function validScores(value: unknown): WorkItemScores | null {
  const result = parseWorkItemScores(value);
  if (!result.ok) throw new WorkItemScoresInvalidError(result.issues);
  return result.value;
}

function actorOf(value: unknown): ActorKind {
  return value === "human" || value === "ai" ? value : "either";
}

function jsonArrayOf<T>(value: unknown): readonly T[] {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) return value as T[];
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function rowToArtifact(row: Record<string, unknown>): WorkItemArtifact {
  const rows = jsonArrayOf<ScorecardRow>(row.rows);
  const url = optionalString(row.url);
  const note = optionalString(row.note);
  const body = optionalString(row.body);
  return {
    id: String(row.id),
    itemId: String(row.item_id),
    seq: Number(row.seq),
    itemRevision: Number(row.item_revision),
    kind: String(row.kind) as ArtifactKind,
    subject: String(row.subject),
    verdict: String(row.verdict),
    ...(rows.length ? { rows: [...rows] } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(body !== undefined ? { body } : {}),
    ...(url !== undefined ? { url } : {}),
    author: String(row.author),
    ...(optionalString(row.run_id) !== undefined
      ? { runId: optionalString(row.run_id) as string }
      : {}),
    ...(optionalString(row.run_kind) !== undefined
      ? { runKind: optionalString(row.run_kind) as WriteRunKind }
      : {}),
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at ?? ""),
  };
}

function optionalString(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value);
}

function optionalNumber(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * `scores` (story.5111) is a jsonb object keyed by axis id. Axis ids are config,
 * so any key is kept; only the shape of each entry is checked. A non-object
 * value reads as absent rather than failing the whole row.
 */
function optionalScores(value: unknown): WorkItemScores | undefined {
  if (value === null || value === undefined) return undefined;
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }
  const scores: Record<string, WorkItemScore> = {};
  for (const [axis, entry] of Object.entries(parsed)) {
    if (!entry || typeof entry !== "object") continue;
    const { v, ev } = entry as { v?: unknown; ev?: unknown };
    // Never coerce: a null/boolean/string/fractional `v` is not a score, and a
    // missing axis must read as absent, not zero.
    if (typeof v !== "number" || !Number.isInteger(v)) continue;
    scores[axis] = typeof ev === "string" ? { v, ev } : { v };
  }
  return scores;
}

/**
 * Key-order-insensitive JSON for comparing persisted values. jsonb does not
 * preserve object key order, so a `scores` object read back from the row can
 * legitimately differ in key order from the value that was written.
 */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0
          )
        )
      : inner
  );
}

function optionalWorkItemId(value: unknown): WorkItemId | undefined {
  return value ? toWorkItemId(String(value)) : undefined;
}

function rowToWorkItem(row: Record<string, unknown>): WorkItem {
  const item: Record<string, unknown> = {
    id: toWorkItemId(String(row.id)),
    type: String(row.type) as WorkItemType,
    title: String(row.title),
    status: String(row.status) as WorkItemStatus,
    node: String(row.node ?? "shared"),
    actor: actorOf(row.actor),
    assignees: jsonArrayOf<SubjectRef>(row.assignees),
    externalRefs: jsonArrayOf<ExternalRef>(row.external_refs),
    labels: jsonArrayOf<string>(row.labels),
    specRefs: jsonArrayOf<string>(row.spec_refs),
    revision: Number(row.revision ?? 0),
    deployVerified: Boolean(row.deploy_verified ?? false),
    createdAt: row.created_at ? String(row.created_at) : "",
    updatedAt: row.updated_at ? String(row.updated_at) : "",
  };

  const optional = {
    priority: optionalNumber(row.priority),
    rank: optionalNumber(row.rank),
    estimate: optionalNumber(row.estimate),
    scores: optionalScores(row.scores),
    moves: parseStoredMoves(row.moves),
    summary: optionalString(row.summary),
    outcome: optionalString(row.outcome),
    projectId: optionalWorkItemId(row.project_id),
    parentId: optionalWorkItemId(row.parent_id),
    branch: optionalString(row.branch),
    pr: optionalString(row.pr),
    reviewer: optionalString(row.reviewer),
    blockedBy: optionalWorkItemId(row.blocked_by),
  };
  for (const [key, value] of Object.entries(optional)) {
    if (value !== undefined) item[key] = value;
  }
  return item as WorkItem;
}

function parseSuffix(id: string, type: WorkItemType): number | null {
  const prefix = `${type}.`;
  if (!id.startsWith(prefix)) return null;
  const tail = id.slice(prefix.length);
  return /^\d+$/.test(tail) ? Number.parseInt(tail, 10) : null;
}

function isDuplicateError(error: unknown): boolean {
  const candidate = error as { code?: string; message?: string };
  return (
    candidate.code === "23505" ||
    /duplicate|unique|already exists/i.test(candidate.message ?? "")
  );
}

function doltCommitHash(rows: unknown): string {
  if (!Array.isArray(rows) || rows.length === 0)
    throw new DoltCommitFailedError();
  const value = (rows[0] as Record<string, unknown>).dolt_commit;
  const raw = Array.isArray(value) ? value[0] : value;
  const normalized = String(raw ?? "")
    .replace(/^\{/, "")
    .replace(/\}$/, "")
    .trim();
  if (!normalized || normalized === "undefined" || normalized === "null") {
    throw new DoltCommitFailedError();
  }
  return normalized;
}

function assertDoltStatus(
  rows: unknown,
  field: "dolt_add" | "dolt_checkout" | "dolt_branch"
): void {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new DoltOperationFailedError(field);
  }
  const value = (rows[0] as Record<string, unknown>)[field];
  const raw = Array.isArray(value) ? value[0] : value;
  const statusMatch = String(raw ?? "").match(/^[({]?\s*(-?\d+)/);
  if (!statusMatch || Number(statusMatch[1]) !== 0) {
    throw new DoltOperationFailedError(field);
  }
}

function doltScalar(rows: unknown, field: string): string {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new DoltOperationFailedError(field);
  }
  const value = (rows[0] as Record<string, unknown>)[field];
  const raw = Array.isArray(value) ? value[0] : value;
  const normalized = String(raw ?? "")
    .replace(/^\{/, "")
    .replace(/\}$/, "")
    .trim();
  if (!normalized || normalized === "undefined" || normalized === "null") {
    throw new DoltOperationFailedError(field);
  }
  return normalized;
}

const PATCH_COLUMNS: Record<keyof WorkItemsPatchSet, string> = {
  title: "title",
  summary: "summary",
  outcome: "outcome",
  status: "status",
  priority: "priority",
  rank: "rank",
  estimate: "estimate",
  scores: "scores",
  moves: "moves",
  labels: "labels",
  specRefs: "spec_refs",
  externalRefs: "external_refs",
  branch: "branch",
  pr: "pr",
  reviewer: "reviewer",
  node: "node",
  deployVerified: "deploy_verified",
  projectId: "project_id",
  parentId: "parent_id",
  blockedBy: "blocked_by",
};

const PERSISTED_WORK_ITEM_COLUMNS = [
  "id",
  "type",
  "title",
  "status",
  "node",
  "project_id",
  "parent_id",
  "priority",
  "rank",
  "estimate",
  "scores",
  "moves",
  "summary",
  "outcome",
  "branch",
  "pr",
  "reviewer",
  "revision",
  "status_revision",
  "blocked_by",
  "deploy_verified",
  "claimed_by_run",
  "claimed_at",
  "last_command",
  "assignees",
  "external_refs",
  "labels",
  "spec_refs",
  "created_at",
  "updated_at",
  "created_by_principal_id",
  "claim_owner_principal_id",
  "claim_expires_at",
] as const;

type PersistedColumn = (typeof PERSISTED_WORK_ITEM_COLUMNS)[number];
/** Columns every write bumps; history omits them from `changed` (task.0052). */
const HISTORY_IGNORED_COLUMNS: ReadonlySet<string> = new Set([
  "revision",
  "status_revision",
  "updated_at",
]);
type RowSnapshot = Record<PersistedColumn, unknown>;

const PATCH_DB_COLUMNS = new Set<string>(Object.values(PATCH_COLUMNS));
const IMMUTABLE_COLUMNS = new Set<string>([
  "id",
  "type",
  "created_at",
  "created_by_principal_id",
]);
const CLAIM_COLUMNS = new Set<string>([
  "claimed_by_run",
  "claim_owner_principal_id",
  "claimed_at",
  "claim_expires_at",
  "last_command",
  "revision",
  "updated_at",
]);
const HEARTBEAT_COLUMNS = new Set<string>([
  "claim_expires_at",
  "last_command",
  "revision",
  "updated_at",
]);
const RELEASE_COLUMNS = new Set<string>([
  "claimed_by_run",
  "claim_owner_principal_id",
  "claimed_at",
  "claim_expires_at",
  "revision",
  "updated_at",
]);

function normalizedPersistedValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
      (trimmed.startsWith("{") && trimmed.endsWith("}"))
    ) {
      try {
        return JSON.parse(trimmed) as unknown;
      } catch {
        return value;
      }
    }
  }
  return value ?? null;
}

function snapshotRow(row: Record<string, unknown>, prefix = ""): RowSnapshot {
  return Object.fromEntries(
    PERSISTED_WORK_ITEM_COLUMNS.map((column) => [
      column,
      normalizedPersistedValue(row[`${prefix}${column}`]),
    ])
  ) as RowSnapshot;
}

function snapshotsEqual(left: RowSnapshot, right: RowSnapshot): boolean {
  return PERSISTED_WORK_ITEM_COLUMNS.every(
    (column) => canonicalJson(left[column]) === canonicalJson(right[column])
  );
}

function changedColumns(before: RowSnapshot, after: RowSnapshot): Set<string> {
  return new Set(
    PERSISTED_WORK_ITEM_COLUMNS.filter(
      (column) => canonicalJson(before[column]) !== canonicalJson(after[column])
    )
  );
}

function onlyAllowedChanges(
  changed: ReadonlySet<string>,
  allowed: ReadonlySet<string>
): boolean {
  return [...changed].every((column) => allowed.has(column));
}

function asEpoch(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined;
  const epoch = new Date(String(value)).getTime();
  return Number.isFinite(epoch) ? epoch : undefined;
}

function asRevision(value: unknown): number | undefined {
  const revision = Number(value);
  return Number.isInteger(revision) ? revision : undefined;
}

/**
 * Commit message of one mutation: line 1 names the operation and actor (crash
 * recovery reads only this line); then `Reason:`, an artifact's `Artifact:` and `Seq:`,
 * `Requested-by:` and `Run:` (a node run's write only, task.0133) and, with cites, a last
 * `Cites:` line. Every value holds no line break, so none can forge a line.
 */
function commitMessage(
  message: string,
  principalId: string,
  proof: MutationProof
): string {
  const lines = [`${COMMIT_TAG}: ${message} by actor:${principalId}`];
  if (proof.reason) lines.push(`Reason: ${proof.reason}`);
  if (proof.artifactId) lines.push(`Artifact: ${proof.artifactId}`);
  if (proof.artifactSeq !== undefined) lines.push(`Seq: ${proof.artifactSeq}`);
  lines.push(
    ...attributionCommitLines({
      actor: principalId,
      requestedBy: proof.requestedBy,
      run: proof.run,
    })
  );
  if (proof.cites?.length) lines.push(`Cites: ${formatCitesTrailer(proof.cites)}`);
  return lines.join("\n");
}

/** Unresolved ids by the error's name: an implementation may bundle its own copy of the class. */
function unresolvedIds(error: unknown): readonly string[] | undefined {
  if (error instanceof EntryUnresolvedError) return error.ids;
  const named = error as { name?: unknown; ids?: unknown } | null;
  return named?.name === "EntryUnresolvedError" &&
    Array.isArray(named.ids) &&
    named.ids.every((id) => typeof id === "string")
    ? (named.ids as string[])
    : undefined;
}

/**
 * Pins the cites with the resolver inside one deadline. The first answer per id
 * wins; every pin is rebuilt from the request (ids, inbox) plus a validated commit,
 * so a resolver cannot put a line or a foreign id into the commit message.
 */
async function pinCites(
  resolver: EntryResolver,
  refs: readonly CiteRef[],
  deadlineMs: number
): Promise<HistoryCite[]> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(
        new EntryResolverUnavailableError(
          `Cite resolver did not answer within ${deadlineMs}ms; nothing was written`
        )
      );
    }, deadlineMs);
  });
  let resolved: Awaited<ReturnType<EntryResolver["resolve"]>>;
  try {
    resolved = await Promise.race([
      Promise.resolve().then(() =>
        resolver.resolve(refs, "cite", controller.signal)
      ),
      deadline,
    ]);
  } catch (error) {
    const ids = unresolvedIds(error);
    if (ids) throw new EntryUnresolvedError(ids);
    if (error instanceof EntryResolverUnavailableError) throw error;
    throw new EntryResolverUnavailableError();
  } finally {
    if (timer) clearTimeout(timer);
  }
  const pins: HistoryCite[] = [];
  const unresolved: string[] = [];
  for (const ref of refs) {
    const plane = ref.contribution ? "inbox" : "main";
    const found = resolved.find((r) => r.id === ref.id && r.plane === plane);
    if (!found) {
      unresolved.push(ref.id);
      continue;
    }
    if (!CITE_COMMIT_PATTERN.test(found.commit)) {
      throw new EntryResolverUnavailableError(
        "Cite resolver returned an invalid commit; nothing was written"
      );
    }
    pins.push({
      id: ref.id,
      commit: found.commit,
      ...(ref.contribution ? { contribution: ref.contribution } : {}),
    });
  }
  if (unresolved.length) throw new EntryUnresolvedError(unresolved);
  return pins;
}

function isNullSnapshot(snapshot: RowSnapshot): boolean {
  return PERSISTED_WORK_ITEM_COLUMNS.every(
    (column) => snapshot[column] === null
  );
}

function legacyProofFromMessage(
  message: string,
  before: RowSnapshot,
  after: RowSnapshot
): MutationProof | undefined {
  const match =
    /^work-items: (create work item|(?:patch|delete|claim|heartbeat|release) ([^ ]+)) by actor:([^ ]+)$/.exec(
      message.split("\n")[0] ?? ""
    );
  if (!match) return undefined;
  const operation = match[1];
  const explicitId = match[2];
  const principal = match[3];
  if (!operation || !principal) return undefined;
  const verb =
    operation === "create work item" ? "create" : operation.split(" ")[0];
  if (
    verb !== "create" &&
    verb !== "patch" &&
    verb !== "delete" &&
    verb !== "claim" &&
    verb !== "heartbeat" &&
    verb !== "release"
  ) {
    return undefined;
  }
  const diffId = String(
    verb === "delete" ? (before.id ?? "") : (after.id ?? "")
  );
  if (!diffId || (explicitId && explicitId !== diffId)) return undefined;
  return {
    verb,
    principal,
    itemId: diffId,
    beforeRow: before,
    afterRow: after,
  };
}

/** The first commit line of an artifact insert: `work-items: artifact <itemId> by actor:<principal>`. */
const ARTIFACT_MESSAGE = /^work-items: artifact ([^ ]+) by actor:([^ ]+)$/;

function isArtifactMessage(message: string): boolean {
  return ARTIFACT_MESSAGE.test(message.split("\n")[0] ?? "");
}

/**
 * The proof of an artifact insert, from its commit message (a branch with no in-memory proof, found by
 * the restart sweep). The row id is read from the diff and checked against the message's `Artifact:` line.
 */
function artifactProofFromCommitMessage(
  message: string,
  row: Record<string, unknown>
): MutationProof | undefined {
  const [first = "", ...rest] = message.split("\n");
  const match = ARTIFACT_MESSAGE.exec(first);
  if (!match?.[1] || !match[2]) return undefined;
  const artifactId = String(row.id ?? "");
  const named = rest.find((line) => line.startsWith("Artifact: "));
  if (!artifactId || named?.slice("Artifact: ".length) !== artifactId)
    return undefined;
  const seqLine = rest.find((line) => line.startsWith("Seq: "))?.slice("Seq: ".length);
  if (seqLine === undefined || !/^[1-9][0-9]{0,8}$/.test(seqLine)) return undefined;
  return {
    verb: "artifact",
    principal: match[2],
    itemId: match[1],
    artifactId,
    artifactSeq: Number(seqLine),
  };
}

/** The inserted row is exactly what the proof names: one new row, one item, one author, a known kind. */
function validateArtifactInsert(
  proof: MutationProof,
  row: Record<string, unknown>
): boolean {
  return (
    proof.verb === "artifact" &&
    proof.artifactId !== undefined &&
    String(row.id ?? "") === proof.artifactId &&
    // The row carries exactly the seq the writer assigned under the lock.
    proof.artifactSeq !== undefined &&
    Number.isInteger(proof.artifactSeq) &&
    proof.artifactSeq >= 1 &&
    row.seq !== null &&
    row.seq !== undefined &&
    Number(row.seq) === proof.artifactSeq &&
    String(row.item_id ?? "") === (proof.itemId ?? "") &&
    String(row.author ?? "") === proof.principal &&
    proof.principal.length > 0 &&
    (ARTIFACT_KINDS as readonly string[]).includes(String(row.kind ?? "")) &&
    String(row.subject ?? "").length > 0 &&
    String(row.verdict ?? "").length > 0 &&
    row.item_revision !== null &&
    row.item_revision !== undefined &&
    Number.isInteger(Number(row.item_revision)) &&
    Number(row.item_revision) >= 0 &&
    row.created_at !== null &&
    row.created_at !== undefined
  );
}

function requireNamedMerge(rows: unknown): {
  hash: string;
  conflicts: number;
} {
  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new WorkItemMergeConflictError();
  }
  const row = rows[0] as Record<string, unknown>;
  const hash = String(row.hash ?? "").trim();
  const conflicts = Number(row.conflicts);
  if (!hash || !Number.isFinite(conflicts) || conflicts !== 0) {
    throw new WorkItemMergeConflictError();
  }
  return { hash, conflicts };
}

function validateTransitionMatrix(
  proof: MutationProof,
  before: RowSnapshot,
  after: RowSnapshot,
  commitAt: number
): boolean {
  if (
    proof.beforeRow &&
    !snapshotsEqual(before, snapshotRow(proof.beforeRow))
  ) {
    return false;
  }
  if (proof.afterRow && !snapshotsEqual(after, snapshotRow(proof.afterRow))) {
    return false;
  }

  const changed = changedColumns(before, after);
  const beforeRevision = asRevision(before.revision);
  const afterRevision = asRevision(after.revision);
  const revisionAdvanced =
    beforeRevision !== undefined && afterRevision === beforeRevision + 1;
  const creatorBefore = String(before.created_by_principal_id ?? "");
  const creatorAfter = String(after.created_by_principal_id ?? "");
  const itemId = proof.itemId ?? "";

  switch (proof.verb) {
    case "create": {
      const required = [
        after.id,
        after.type,
        after.title,
        after.status,
        after.node,
        after.created_at,
        after.updated_at,
      ];
      return (
        isNullSnapshot(before) &&
        required.every((value) => value !== null && String(value).length > 0) &&
        String(after.id) === itemId &&
        creatorAfter === proof.principal &&
        afterRevision === 0 &&
        after.claimed_by_run === null &&
        after.claimed_at === null &&
        after.claim_owner_principal_id === null &&
        after.claim_expires_at === null
      );
    }
    case "patch": {
      const requestedColumns = proof.patchValues
        ? Object.keys(proof.patchValues)
        : [...PATCH_DB_COLUMNS, "status_revision"];
      const allowed = new Set<string>([
        ...requestedColumns,
        "revision",
        "updated_at",
      ]);
      return (
        String(before.id) === itemId &&
        String(after.id) === itemId &&
        // `created_by_principal_id` is immutable, so the equality below also
        // forbids a patch from quietly adopting an unadopted row.
        creatorBefore === creatorAfter &&
        proof.principal.length > 0 &&
        (proof.expectedRevision === undefined ||
          beforeRevision === proof.expectedRevision) &&
        [...IMMUTABLE_COLUMNS].every(
          (column) =>
            canonicalJson(before[column as PersistedColumn]) ===
            canonicalJson(after[column as PersistedColumn])
        ) &&
        changed.size > 0 &&
        changed.has("revision") &&
        changed.has("updated_at") &&
        onlyAllowedChanges(changed, allowed) &&
        revisionAdvanced &&
        // STATUS_REVISION: a status change stamps the new revision; a patch that leaves the status alone leaves it alone.
        (changed.has("status")
          ? asRevision(after.status_revision) === afterRevision
          : !changed.has("status_revision")) &&
        Object.entries(proof.patchValues ?? {}).every(
          ([column, value]) =>
            (PATCH_DB_COLUMNS.has(column) || column === "status_revision") &&
            canonicalJson(after[column as PersistedColumn]) ===
              canonicalJson(normalizedPersistedValue(value))
        )
      );
    }
    case "delete":
      return String(before.id) === itemId && isNullSnapshot(after);
    case "claim": {
      const beforeExpiry = asEpoch(before.claim_expires_at);
      const afterClaimedAt = asEpoch(after.claimed_at);
      const afterExpiry = asEpoch(after.claim_expires_at);
      const sameLease =
        String(before.claim_owner_principal_id ?? "") === proof.principal &&
        String(before.claimed_by_run ?? "") ===
          String(after.claimed_by_run ?? "");
      return (
        String(before.id) === itemId &&
        String(after.id) === itemId &&
        creatorBefore === creatorAfter &&
        (sameLease || beforeExpiry === undefined || beforeExpiry <= commitAt) &&
        String(after.claim_owner_principal_id ?? "") === proof.principal &&
        String(after.claimed_by_run ?? "").length > 0 &&
        (proof.runId === undefined || after.claimed_by_run === proof.runId) &&
        afterClaimedAt !== undefined &&
        afterExpiry !== undefined &&
        // Doltgres may report commit metadata at whole-second precision while
        // NOW()-backed row timestamps retain fractional precision. Compare the
        // lower bound at the coarser authority precision so a legitimate claim
        // in the same second is not preserved as unsafe.
        Math.floor(afterClaimedAt / 1_000) <= Math.floor(commitAt / 1_000) &&
        commitAt < afterExpiry &&
        afterExpiry > afterClaimedAt &&
        (proof.command === undefined || after.last_command === proof.command) &&
        onlyAllowedChanges(changed, CLAIM_COLUMNS) &&
        revisionAdvanced
      );
    }
    case "heartbeat": {
      const beforeExpiry = asEpoch(before.claim_expires_at);
      const afterExpiry = asEpoch(after.claim_expires_at);
      const leaseUnchanged =
        before.claim_owner_principal_id === after.claim_owner_principal_id &&
        before.claimed_by_run === after.claimed_by_run &&
        before.claimed_at === after.claimed_at;
      return (
        String(before.id) === itemId &&
        String(after.id) === itemId &&
        String(before.claim_owner_principal_id ?? "") === proof.principal &&
        String(before.claimed_by_run ?? "").length > 0 &&
        (proof.runId === undefined || before.claimed_by_run === proof.runId) &&
        leaseUnchanged &&
        beforeExpiry !== undefined &&
        afterExpiry !== undefined &&
        beforeExpiry > commitAt &&
        afterExpiry > commitAt &&
        afterExpiry > beforeExpiry &&
        (proof.commandProvided
          ? after.last_command === proof.command
          : before.last_command === after.last_command) &&
        onlyAllowedChanges(changed, HEARTBEAT_COLUMNS) &&
        revisionAdvanced
      );
    }
    case "artifact":
      // An artifact insert is proven by `validateArtifactInsert` on its own table, never as a `work_items` transition.
      return false;
    case "release":
      return (
        String(before.id) === itemId &&
        String(after.id) === itemId &&
        String(before.claim_owner_principal_id ?? "") === proof.principal &&
        String(before.claimed_by_run ?? "").length > 0 &&
        (proof.runId === undefined || before.claimed_by_run === proof.runId) &&
        after.claimed_by_run === null &&
        after.claim_owner_principal_id === null &&
        after.claimed_at === null &&
        after.claim_expires_at === null &&
        before.last_command === after.last_command &&
        onlyAllowedChanges(changed, RELEASE_COLUMNS) &&
        revisionAdvanced
      );
  }
}

function queryStage(query: string): string {
  if (query === "SELECT 1 AS work_items_ready") return "connection.probe";
  if (query.startsWith("SELECT pg_try_advisory_lock")) return "lock.try";
  if (query.startsWith("SELECT pg_advisory_unlock")) return "lock.release";
  if (query.includes("dolt_checkout('-b'")) return "branch.create";
  if (query === "SELECT dolt_checkout('main')") return "main.checkout";
  if (query.startsWith("SELECT dolt_commit")) return "branch.commit";
  if (query.startsWith("SELECT dolt_merge_base")) return "merge.reachability";
  if (query === "SELECT dolt_merge('--abort')") return "merge.abort";
  if (
    query.startsWith("SELECT dolt_merge") ||
    query.includes("FROM dolt_merge")
  )
    return "merge.apply";
  if (query.startsWith("SELECT dolt_branch")) return "branch.delete";
  if (query.includes("FROM dolt.merge_status")) return "merge.status";
  if (query === "SELECT table_name FROM dolt.status") return "main.status";
  if (query === "SELECT name, hash FROM dolt.branches") return "branches.list";
  if (query.startsWith("INSERT INTO work_items")) return "dml.create";
  if (query.startsWith("UPDATE work_items")) return "dml.update";
  if (query.startsWith("DELETE FROM work_items")) return "dml.delete";
  if (query.startsWith("INSERT INTO work_item_artifacts")) return "dml.artifact";
  if (query.includes("FROM work_items")) return "dml.read";
  return "sql.other";
}

function doltBoolean(rows: unknown, field: string): boolean {
  if (!Array.isArray(rows) || rows.length === 0) return false;
  const value = (rows[0] as Record<string, unknown>)[field];
  const raw = Array.isArray(value) ? value[0] : value;
  return raw === true || raw === 1 || String(raw).toLowerCase() === "true";
}

/** Runs one read under a deadline: the signal aborts at `ms`, and a port that ignores it is still cut off. */
async function withDeadline<T>(
  run: (signal: AbortSignal) => Promise<T>,
  ms: number
): Promise<T> {
  const signal = AbortSignal.timeout(ms);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("deadline exceeded")), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The port answered with something that is not a PR head and a merge state. */
class PrFactsUnreadableError extends Error {
  constructor() {
    super("unreadable PR facts");
    this.name = "PrFactsUnreadableError";
  }
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function errorCode(error: unknown): string | undefined {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;
  return code === undefined || code === null ? undefined : String(code);
}

function errorFields(error: unknown): Record<string, unknown> {
  const code = errorCode(error);
  return error instanceof Error
    ? {
        errorName: error.name,
        errorMessage: error.message,
        ...(code ? { errorCode: code } : {}),
      }
    : { errorMessage: String(error) };
}

function isConnectionTerminal(error: unknown): boolean {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
  return (
    code === "CONNECTION_DESTROYED" ||
    code === "CONNECTION_ENDED" ||
    code === "CONNECTION_CLOSED" ||
    code === "ECONNRESET" ||
    code === "EPIPE"
  );
}

/**
 * A transport failure before this operation's first writer-lock request. The
 * session held no lock and changed nothing, so the writer pool is simply
 * replaced and the caller may retry (bug.0042).
 */
class PreEffectTransportError extends WorkItemsBusyError {
  constructor(readonly stage: string, options?: { cause?: unknown }) {
    super(
      "Work-item store connection failed before any write; retry shortly",
      "connect_timeout"
    );
    if (options?.cause !== undefined)
      Object.defineProperty(this, "cause", { value: options.cause });
  }
}

function isServerSqlError(error: unknown): boolean {
  return error instanceof Error && error.name === "PostgresError";
}

export class DoltgresWorkItemAdapter
  implements WorkItemsContentPort, WorkItemQueryPort
{
  private operationTail: Promise<void> = Promise.resolve();
  private queuedOperations = 0;
  private readonly queueWaiters = new Set<() => void>();
  private readonly cleanupScope = new AsyncLocalStorage<OperationContext>();
  private poisoned = false;
  private heldWriter: OperationContext | undefined;
  private hold: WriterHold | undefined;
  private readonly settleBaseMs: number;
  private readonly settleMaxMs: number;
  private readonly settleGraceMs: number;
  private readonly settleWaitMs: number;
  private readonly logger: WorkItemLogger;
  private readonly idFloor: number;
  private readonly lockWaitMs: number;
  private readonly lockRetryMs: number;
  private readonly writerLockProtocol: "bridge" | "database";
  private readonly queueWaitMs: number;
  private readonly queryTimeoutMs: number;
  private readonly entryResolver: EntryResolver | undefined;
  private readonly metricBaseline: MetricBaselinePort | undefined;
  private readonly prFacts: PrFactsPort | undefined;
  private readonly inboxes: InboxStatePort | undefined;
  private readonly prRepos: readonly string[] | undefined;
  private readonly hubOrigin: string | undefined;
  private readonly rankPolicy: CompiledWorkItemRankPolicy;
  /** PR facts by PR URL, each good for `PR_FACTS_CACHE_MS`; failures by URL for `PR_FACTS_FAILURE_CACHE_MS`. */
  private readonly prFactsCache = new Map<string, { at: number; facts: PrFacts }>();
  private readonly prFactsFailures = new Map<string, number>();
  private readonly branchTimeoutMs: number;
  private readonly reserveTimeoutMs: number;
  private readonly recreateClient: (() => Sql) | undefined;
  private readClient: Sql | undefined;
  private readonly recreateReadClient: (() => Sql) | undefined;
  /**
   * Read pool derived from `recreateClient` when the caller passed no
   * `readClient`. Built on first read, not in the constructor: a node that
   * never reads must not pay for a connection, and construction must not
   * depend on the database being reachable.
   */
  private readonly terminatingPools = new WeakMap<object, Promise<void>>();
  private readonly readPools = new Set<Sql>();
  private readonly retiredReadPools = new WeakSet<object>();
  private readonly drainingReadPools = new WeakMap<object, Promise<void>>();
  private readonly readConnectionBudget: number | undefined;
  private readonly readPending = new Map<Sql, number>();
  /** In-flight reads on a pool whose own deadline already fired (bug.0115). */
  private readonly readExpired = new Map<Sql, number>();
  private readonly readWaiters = new Map<Sql, ReadWaiter[]>();
  private readonly unknownReadPools = new WeakSet<object>();
  /** bug.0115: generations whose sockets the adapter ended; their late results change nothing. */
  private readonly reclaimedReadPools = new WeakSet<object>();
  private readonly readRetiredAt = new WeakMap<object, number>();
  private readonly readReclaimTimers = new WeakMap<
    object,
    ReturnType<typeof setTimeout>
  >();
  private readonly readReclaimMs: number;
  /** End times of recent reclaims, oldest first; bounds fresh server sessions (READ_RECLAIM_LIMIT). */
  private readonly readReclaims: number[] = [];
  private readonly localWriteGate: DoltLocalWriteGate | undefined;

  constructor(
    private sql: Sql,
    options: DoltgresWorkItemAdapterOptions = {}
  ) {
    this.logger = options.logger ?? noopLogger;
    this.idFloor = options.idFloor ?? 1;
    this.lockWaitMs = options.lockWaitMs ?? LOCK_WAIT_MS;
    this.lockRetryMs = options.lockRetryMs ?? LOCK_RETRY_MS;
    this.localWriteGate = options.localWriteGate;
    this.writerLockProtocol = options.writerLockProtocol ?? "bridge";
    this.queueWaitMs = options.queueWaitMs ?? OPERATION_QUEUE_WAIT_MS;
    this.queryTimeoutMs = options.queryTimeoutMs ?? QUERY_TIMEOUT_MS;
    this.entryResolver = options.entryResolver;
    this.metricBaseline = options.metricBaseline;
    this.prFacts = options.prFacts;
    this.inboxes = options.inboxes;
    this.prRepos = options.prRepos;
    this.hubOrigin = options.hubOrigin;
    this.rankPolicy = resolveWorkItemRankPolicy(options.rankPolicy);
    this.branchTimeoutMs = options.branchTimeoutMs ?? BRANCH_TIMEOUT_MS;
    this.reserveTimeoutMs = options.reserveTimeoutMs ?? RESERVE_TIMEOUT_MS;
    this.settleBaseMs = options.settleBaseMs ?? SETTLE_BASE_MS;
    this.settleMaxMs = options.settleMaxMs ?? SETTLE_MAX_MS;
    this.settleGraceMs = options.settleGraceMs ?? SETTLE_GRACE_MS;
    this.settleWaitMs = options.settleWaitMs ?? SETTLE_WAIT_MS;
    this.recreateClient = options.recreateClient;
    this.readClient = options.readClient;
    this.readConnectionBudget = options.readConnectionBudget;
    this.readReclaimMs = options.readReclaimMs ?? READ_RECLAIM_MS;
    if (
      this.readConnectionBudget !== undefined &&
      (!Number.isInteger(this.readConnectionBudget) ||
        this.readConnectionBudget < 1)
    )
      throw new Error("readConnectionBudget must be a positive integer");
    this.recreateReadClient =
      options.recreateReadClient ?? options.recreateClient;
    if (!this.readClient && !this.recreateReadClient) {
      throw new Error(
        "DoltgresWorkItemAdapter requires a dedicated readClient or read-client factory"
      );
    }
    if (this.readClient === this.sql) {
      throw new Error(
        "DoltgresWorkItemAdapter read and write clients must be separate pools"
      );
    }
    if (this.readClient) this.validateReadPool(this.readClient);
  }

  private logStage(
    level: "info" | "warn" | "error",
    context: OperationContext,
    stage: string,
    state: "start" | "complete" | "error",
    fields: Record<string, unknown> = {}
  ): void {
    const payload = {
      event: `adapter.work_items.stage_${state}`,
      component: "doltgres-work-items",
      operationId: context.operationId,
      operation: context.operation,
      stage,
      ...fields,
    };
    const message = `work_items ${stage} ${state}`;
    // A stage that started, or finished in under SLOW_STAGE_MS, is not an event: one write runs about 20 stages, and the lines
    // buried the request's own terminal event under a burst of writes. A slow stage and every failure stay at their level.
    const quiet =
      level === "info" &&
      (state === "start" ||
        (state === "complete" &&
          typeof fields.durationMs === "number" &&
          fields.durationMs < SLOW_STAGE_MS));
    if (quiet) {
      this.logger.debug?.(payload, message);
      return;
    }
    this.logger[level](payload, message);
  }

  private async terminateClient(
    pool: Sql,
    context: OperationContext,
    stage: string,
    reason: string
  ): Promise<void> {
    // An abandoned operation that never requested the writer lock owns no
    // native state, so its session may be replaced like any other (bug.0042).
    if (context.nativeUnknown || (context.abandoned && context.effectsPossible)) {
      this.holdWriter(context, pool, stage, reason);
      return;
    }
    const activeTermination = this.terminatingPools.get(pool as object);
    if (activeTermination) return activeTermination;

    const termination = (async () => {
      if (this.sql === pool) this.poisoned = true;
      this.logStage("error", context, "connection.terminate", "error", {
        failedStage: stage,
        reason,
      });
      try {
        await pool.end({ timeout: 0 });
      } catch (error) {
        this.logStage("error", context, "connection.terminate", "error", {
          failedStage: stage,
          reason: "terminate_failed",
          ...errorFields(error),
        });
        this.holdWriter(context, pool, stage, "terminate_failed", error);
        return;
      }

      if (this.sql !== pool || !this.recreateClient) return;
      try {
        this.sql = this.recreateClient();
        this.poisoned = false;
        this.logStage("info", context, "connection.recreate", "complete", {
          failedStage: stage,
        });
      } catch (error) {
        this.logStage("error", context, "connection.recreate", "error", {
          failedStage: stage,
          ...errorFields(error),
        });
        this.holdWriter(context, pool, stage, "recreate_failed", error);
      }
    })();
    this.terminatingPools.set(pool as object, termination);
    return termination;
  }

  private async executeQuery(
    pool: Sql,
    conn: ReservedSql,
    context: OperationContext,
    query: string
  ): Promise<ReadonlyArray<Record<string, unknown>>> {
    const unlock = /^SELECT pg_advisory_unlock\(/.test(query);
    const cleanup = this.cleanupScope.getStore() === context;
    if (context.nativeUnknown)
      throw context.abandoned ?? new WorkItemsCapacityError("unknown");
    if (context.abandoned && !cleanup && !unlock) {
      if (context.admitting && !context.nativeUnknown)
        throw new DoltWriterAdmissionError("lock_contended", false, {
          cause: context.abandoned,
        });
      throw context.abandoned;
    }
    if (
      /^\s*(?:INSERT|UPDATE|DELETE)|dolt_(?:checkout|commit|merge|branch|reset|add)\(/i.test(
        query
      )
    )
      context.laneMutated = true;
    if (context.laneMutated || /^SELECT pg_try_advisory_lock\(/.test(query))
      context.effectsPossible = true;
    const stage = queryStage(query);
    const startedAt = Date.now();
    let timedOut = false;
    let nativeReturned = false;
    const branch = /'(work-item-op\/[^']+)'/.exec(query)?.[1] ?? context.branch;
    const queryFields = branch ? { branch } : {};
    this.logStage("info", context, stage, "start", queryFields);
    const pending = conn.unsafe(query);
    const budgetMs = BRANCH_HOUSEKEEPING_STAGES.has(stage)
      ? Math.max(this.branchTimeoutMs, this.queryTimeoutMs)
      : this.queryTimeoutMs;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      this.abandonOperation(context, stage);
    }, budgetMs);
    try {
      const rows = (await pending) as ReadonlyArray<Record<string, unknown>>;
      nativeReturned = true;
      if (
        stage === "branch.create" &&
        context.mutationState &&
        query.includes(escapeValue(context.mutationState.branch))
      ) {
        try {
          assertDoltStatus(rows, "dolt_checkout");
          context.mutationState.creationProven = true;
        } catch {
          /* failed creation never grants cleanup ownership */
        }
      }
      if (timedOut && !context.admitting && !unlock && !cleanup) {
        throw context.abandoned;
      }
      this.logStage("info", context, stage, "complete", {
        ...queryFields,
        durationMs: Date.now() - startedAt,
      });
      return rows;
    } catch (error) {
      // UNCERTAINTY_FOLLOWS_EFFECTS (bug.0042): a transport failure means the
      // server's view is unknown, but that only matters once this session may
      // hold a writer lock or a change. Before the first lock request it holds
      // neither, so the failure is an ordinary retryable one. Production
      // 2026-11-13: a CONNECT_TIMEOUT on the pool probe — a socket that never
      // connected — held every write for five hours.
      const transport = !nativeReturned && !isServerSqlError(error);
      if (transport && context.effectsPossible) {
        context.nativeUnknown = true;
        this.holdWriter(context, pool, stage, "outcome_unknown", error);
        this.abandonOperation(context, stage);
      }
      this.logStage("error", context, stage, "error", {
        ...queryFields,
        durationMs: Date.now() - startedAt,
        timedOut,
        effectsPossible: context.effectsPossible === true,
        ...errorFields(error),
      });
      if (timedOut && !cleanup) {
        throw context.abandoned;
      }
      if (transport && context.effectsPossible) throw context.abandoned;
      if (transport) throw new PreEffectTransportError(stage, { cause: error });
      throw error;
    } finally {
      clearTimeout(timeoutTimer);
    }
  }

  private abandonOperation(context: OperationContext, stage: string): void {
    if (context.abandoned) return;
    context.abandoned = context.branch
      ? new WorkItemWriteOutcomeUnknownError(
          context.operationId,
          context.branch,
          context.mutationState?.branchCommit,
          context.mutationState?.proof.itemId
        )
      : new WorkItemsCapacityError(
          context.nativeUnknown ? "unknown" : "pending"
        );
    // A retired generation's late deadline only fails its own caller: settlement
    // already replaced that pool and holds nothing on its behalf.
    if (context.pool && context.pool !== this.sql) {
      this.logStage("warn", context, stage, "error", {
        reason: "retired_generation_ignored",
        holdReason: "caller_abandoned",
      });
      context.rejectCaller?.(context.abandoned);
      return;
    }
    this.heldWriter = context;
    this.beginHold(context, this.sql, stage, "caller_abandoned", "pending");
    for (const reject of this.queueWaiters) reject();
    this.logStage("warn", context, stage, "error", {
      reason: "caller_abandoned_native_retained",
    });
    context.rejectCaller?.(context.abandoned);
  }

  /**
   * The writer's health for deep readiness. `held` means new writes are being
   * refused until settlement proves the writer free (bug.0042).
   */
  writerHealth(): WorkItemWriterHealth {
    // A pool swap inside terminateClient sets `poisoned` for a few ms; only a
    // hold is a refusal anyone needs to see.
    const hold = this.hold;
    if (!hold) return { state: "available" };
    return {
      state: "held",
      nativeState: hold.nativeState,
      since: new Date(hold.since).toISOString(),
      heldMs: Date.now() - hold.since,
      reason: hold.reason,
      stage: hold.stage,
      operationId: hold.operationId,
      operation: hold.operation,
      settleAttempts: hold.attempts,
      settling: hold.running === true,
    };
  }

  /**
   * The reader lane's health for deep readiness (bug.0115). `held` means the
   * next read is refused: every reader slot holds a retired generation that
   * has not drained or been reclaimed yet. Reads memory only.
   */
  readerHealth(): WorkItemReaderHealth {
    const now = Date.now();
    const pools = [...this.readPools];
    const full = !this.readClient && pools.length >= 2;
    const backoff = this.readReclaimBackoffUntil(now) > now;
    if (!full && !backoff) return { state: "available" };
    const since = Math.min(
      ...(full
        ? pools.map((pool) => this.readRetiredAt.get(pool as object) ?? now)
        : []),
      ...(backoff ? [this.readReclaims[0] ?? now] : [])
    );
    return {
      state: "held",
      nativeState: pools.some((pool) => this.unknownReadPools.has(pool as object))
        ? "unknown"
        : "pending",
      since: new Date(since).toISOString(),
      heldMs: now - since,
      generations: pools.length,
      reclaiming: pools.filter((pool) =>
        this.reclaimedReadPools.has(pool as object)
      ).length,
      backoff,
      unready: now - since >= READER_HELD_UNREADY_MS,
    };
  }

  /** When the reclaim cap next admits a fresh reader generation; 0 when it admits one now. */
  private readReclaimBackoffUntil(now: number): number {
    while (
      this.readReclaims.length &&
      now - this.readReclaims[0]! >= READ_RECLAIM_WINDOW_MS
    )
      this.readReclaims.shift();
    return this.readReclaims.length >= READ_RECLAIM_LIMIT
      ? this.readReclaims[0]! + READ_RECLAIM_WINDOW_MS
      : 0;
  }

  private logWriter(
    level: "info" | "warn" | "error",
    event: string,
    hold: WriterHold,
    fields: Record<string, unknown> = {}
  ): void {
    this.logger[level](
      {
        event: `adapter.work_items.${event}`,
        component: "doltgres-work-items",
        heldOperationId: hold.operationId,
        heldOperation: hold.operation,
        holdReason: hold.reason,
        holdStage: hold.stage,
        nativeState: hold.nativeState,
        heldMs: Date.now() - hold.since,
        ...(hold.errorCode ? { errorCode: hold.errorCode } : {}),
        ...fields,
      },
      `work_items ${event}`
    );
  }

  /** Opens (or escalates) the writer hold; the first transition is logged once. */
  private beginHold(
    context: OperationContext,
    pool: Sql,
    stage: string,
    reason: string,
    nativeState: "pending" | "unknown",
    error?: unknown
  ): void {
    const existing = this.hold;
    if (existing) {
      existing.context = context;
      existing.pool = pool;
      if (nativeState === "unknown" && existing.nativeState !== "unknown") {
        existing.nativeState = "unknown";
        this.logWriter("warn", "writer_held", existing, {
          escalatedBy: reason,
          escalatedAtStage: stage,
          ...(error ? errorFields(error) : {}),
        });
        if (existing.timer && !existing.running) {
          clearTimeout(existing.timer);
          existing.timer = undefined;
        }
      }
      this.scheduleSettlement();
      return;
    }
    const code = errorCode(error);
    const hold: WriterHold = {
      since: Date.now(),
      reason,
      stage,
      operationId: context.operationId,
      operation: context.operation,
      ...(code ? { errorCode: code } : {}),
      context,
      pool,
      nativeState,
      attempts: 0,
      refusedSinceLog: 0,
    };
    this.hold = hold;
    this.logWriter("warn", "writer_held", hold, {
      ...(context.branch ? { branch: context.branch } : {}),
      effectsPossible: context.effectsPossible === true,
      ...(error ? errorFields(error) : {}),
    });
    this.scheduleSettlement();
  }

  /**
   * Holds the writer for an operation whose native state is uncertain. A late
   * report from a retired pool generation is ignored: settlement already
   * proved, from a fresh session, that the old one holds nothing.
   */
  private holdWriter(
    context: OperationContext,
    pool: Sql,
    stage: string,
    reason: string,
    error?: unknown
  ): void {
    if (pool !== this.sql) {
      this.logStage("warn", context, stage, "error", {
        reason: "retired_generation_ignored",
        holdReason: reason,
      });
      return;
    }
    this.poisoned = true;
    this.heldWriter = context;
    this.beginHold(context, pool, stage, reason, "unknown", error);
  }

  /** A held operation unwound on its own with nothing uncertain left. */
  private releaseHold(context: OperationContext): void {
    const hold = this.hold;
    if (!hold || hold.context !== context || hold.running) return;
    if (hold.timer) clearTimeout(hold.timer);
    this.hold = undefined;
    this.logWriter("info", "writer_recovered", hold, {
      settledBy: "execution",
      settleAttempts: hold.attempts,
    });
  }

  private refuse(operation: string): WorkItemsCapacityError {
    const nativeState = this.poisoned ? "unknown" : "pending";
    const hold = this.hold;
    if (hold) {
      hold.refusedSinceLog += 1;
      const now = Date.now();
      if (
        hold.lastRefusalLogAt === undefined ||
        now - hold.lastRefusalLogAt >= REFUSAL_LOG_MS
      ) {
        this.logWriter("warn", "writer_refused", hold, {
          operation,
          refused: hold.refusedSinceLog,
          settling: hold.running === true,
        });
        hold.lastRefusalLogAt = now;
        hold.refusedSinceLog = 0;
      }
    }
    return new WorkItemsCapacityError(nativeState);
  }

  private scheduleSettlement(): void {
    const hold = this.hold;
    if (!hold || hold.timer || hold.running) return;
    if (!this.recreateClient) {
      if (!hold.unavailableLogged) {
        hold.unavailableLogged = true;
        this.logWriter("error", "writer_settle_unavailable", hold, {
          reason: "no_recreate_client",
        });
      }
      return;
    }
    let delay: number;
    if (hold.nativeState === "pending" && hold.attempts === 0) {
      delay = this.settleGraceMs;
    } else {
      const ceiling = Math.min(
        this.settleMaxMs,
        this.settleBaseMs * 2 ** hold.attempts
      );
      delay = ceiling / 2 + Math.random() * (ceiling / 2);
    }
    hold.timer = setTimeout(() => {
      hold.timer = undefined;
      void this.settleWriter(hold);
    }, delay);
    hold.timer.unref?.();
  }

  /**
   * SETTLE_BY_FENCING (bug.0042). Proves the held writer free without a
   * restart and without replaying anything:
   *   1. End the held generation's pool. Closing unblocks its awaits and drops
   *      its sockets; it is NOT taken as proof the server stopped.
   *   2. Build a fresh pool and take the writer advisory lock on it. Doltgres
   *      frees a session's advisory locks when that session ends, so winning
   *      the lock proves the old session holds none. Contended: back off.
   *   3. Under the lock, run the restart reconciliation every write runs: a
   *      proven `work-item-op/` branch is merged, an unproven one deleted or
   *      quarantined, exactly once.
   */
  private async settleWriter(hold: WriterHold): Promise<void> {
    if (this.hold !== hold || hold.running) return;
    const recreate = this.recreateClient;
    if (!recreate) return;
    hold.running = true;
    hold.attempts += 1;
    const startedAt = Date.now();
    const context: OperationContext = {
      operationId: randomUUID(),
      operation: "settle writer",
    };
    let outcome = "failed";
    let executionSettled = true;
    let failure: unknown;
    // Refuse every caller from the first await: the held execution may unwind
    // while its pool ends, and nothing new may slip in before the fence.
    this.poisoned = true;
    this.heldWriter = context;
    try {
      const retired = hold.pool;
      const held = hold.context;
      if (this.sql === retired) {
        try {
          await retired.end({ timeout: 0 });
        } catch (error) {
          this.logStage("warn", context, "connection.terminate", "error", {
            reason: "settle_end_failed",
            ...errorFields(error),
          });
        }
        this.sql = recreate();
      }
      if (held.settled) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        executionSettled = await Promise.race([
          held.settled.then(() => true),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), this.settleWaitMs);
          }),
        ]);
        if (timer) clearTimeout(timer);
      }
      // The retired pool has ended, so its execution can issue no more SQL;
      // a ticket it never returns must not wedge the FIFO forever.
      // Safe only because a hold rejected every queued waiter when it began and
      // refuses new ones until it clears.
      if (!executionSettled) this.operationTail = Promise.resolve();
      // withGlobalLock refuses while poisoned; heldWriter still refuses callers.
      this.poisoned = false;
      // Every stage inside has its own budget, but a driver await that never
      // settles (reserve) must not freeze settlement: the next attempt ends
      // this generation too, which unblocks it.
      const attemptBudgetMs =
        this.reserveTimeoutMs + this.lockWaitMs + 2 * this.branchTimeoutMs;
      let attemptTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.withGlobalLock(context, async () => undefined, {
            reconcile: "required",
          }),
          new Promise<never>((_resolve, reject) => {
            attemptTimer = setTimeout(() => {
              // Unblock the orphaned attempt; the next one starts on a new pool.
              void this.sql.end({ timeout: 0 }).catch(() => undefined);
              reject(
                new WorkItemsBusyError(
                  `Work-item writer settlement exceeded ${attemptBudgetMs}ms`,
                  "writer_settling"
                )
              );
            }, attemptBudgetMs);
          }),
        ]);
      } finally {
        if (attemptTimer) clearTimeout(attemptTimer);
      }
      outcome = "recovered";
    } catch (error) {
      failure = error;
      outcome =
        error instanceof WorkItemsBusyError &&
        /lock_contended/.test(error.message)
          ? "lock_contended"
          : "failed";
    } finally {
      hold.running = false;
      this.logWriter(
        outcome === "recovered" ? "info" : "warn",
        "writer_settle_attempt",
        hold,
        {
          attempt: hold.attempts,
          outcome,
          executionSettled,
          durationMs: Date.now() - startedAt,
          ...(failure ? errorFields(failure) : {}),
        }
      );
      if (
        outcome === "recovered" &&
        !this.poisoned &&
        this.heldWriter === context
      ) {
        this.heldWriter = undefined;
        this.hold = undefined;
        this.logWriter("info", "writer_recovered", hold, {
          settledBy: "fencing",
          settleAttempts: hold.attempts,
        });
      } else if (this.hold === hold) {
        // Still unproven: keep refusing and retry on backoff.
        this.poisoned = true;
        this.heldWriter = this.heldWriter ?? context;
        hold.nativeState = "unknown";
        hold.pool = this.sql;
        this.scheduleSettlement();
      }
    }
  }

  private instrumentConnection(
    pool: Sql,
    conn: ReservedSql,
    context: OperationContext
  ): WorkItemConnection {
    return {
      context,
      pool,
      unsafe: (query) => this.executeQuery(pool, conn, context, query),
    };
  }

  private async enterOperationQueue(
    context: OperationContext
  ): Promise<() => void> {
    if (this.queuedOperations >= 32)
      throw new WorkItemsCapacityError("pending");
    this.queuedOperations++;
    const predecessor = this.operationTail;
    let releaseTurn: () => void = () => undefined;
    const turnDone = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    this.operationTail = predecessor.then(() => turnDone);

    const startedAt = Date.now();
    this.logStage("info", context, "operation.queue", "start");
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let rejectCapacity: () => void = () => undefined;
    const heldCapacity = new Promise<never>((_resolve, reject) => {
      rejectCapacity = () => reject(new WorkItemsCapacityError("pending"));
    });
    this.queueWaiters.add(rejectCapacity);
    try {
      await Promise.race([
        predecessor,
        heldCapacity,
        new Promise<never>((_resolve, reject) => {
          timeoutId = setTimeout(
            () =>
              reject(
                new WorkItemsBusyError(
                  "Work-item store queue wait timed out; retry shortly",
                  "queue_timeout"
                )
              ),
            this.queueWaitMs
          );
        }),
      ]);
    } catch (error) {
      // Keep the FIFO chain live even though this caller abandoned its turn.
      // The resolved ticket is skipped once its predecessor eventually exits.
      releaseTurn();
      this.logStage("warn", context, "operation.queue", "error", {
        durationMs: Date.now() - startedAt,
        reason: "wait_timeout",
      });
      throw error;
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      this.queuedOperations--;
      this.queueWaiters.delete(rejectCapacity);
    }

    this.logStage("info", context, "operation.queue", "complete", {
      durationMs: Date.now() - startedAt,
    });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseTurn();
    };
  }

  private async withGlobalLock<T>(
    context: OperationContext,
    fn: (conn: WorkItemConnection) => Promise<T>,
    options: { readonly reconcile?: BranchReconciliation } = {}
  ): Promise<T> {
    if (this.poisoned) {
      throw new WorkItemsBusyError(
        "Work-item writer is settling an uncertain operation; retry shortly",
        "writer_settling"
      );
    }
    const operationPool = this.sql;
    context.pool = operationPool;
    const reserveStartedAt = Date.now();
    const lockDeadline = reserveStartedAt + this.lockWaitMs;
    let lockStartedAt = reserveStartedAt;
    let rawConn: ReservedSql | undefined;
    let connection: WorkItemConnection | undefined;
    let writerLock: DoltWriterLock | undefined;
    let releaseLocalGate: (() => void) | undefined;
    let reserveTimedOut = false;
    let reserveTimer: ReturnType<typeof setTimeout> | undefined;
    let pendingRecovery = false;
    try {
      if (this.localWriteGate) {
        const gateStartedAt = Date.now();
        try {
          releaseLocalGate = await this.localWriteGate.acquire(this.lockWaitMs);
        } catch (error) {
          if (isDoltLocalWriteGateTimeoutError(error)) {
            this.logStage("warn", context, "lock.acquire", "error", {
              reason: "lock_contended",
              source: "local_write_gate",
              durationMs: Date.now() - gateStartedAt,
              lockWaitMs: this.lockWaitMs,
              protocol: this.writerLockProtocol,
              discardSession: false,
            });
            throw new WorkItemsBusyError(
              "Work-item writer admission unavailable: lock_contended",
              "lock_contended"
            );
          }
          throw error;
        }
      }
      // postgres.js 3.4.9 does not resolve reserve() on its cold-connection
      // path when fetch_types=false. A real query opens the dedicated
      // connection first; reserve() can then bind that open session.
      await this.executeQuery(
        operationPool,
        operationPool as unknown as ReservedSql,
        context,
        "SELECT 1 AS work_items_ready"
      );
      this.logStage("info", context, "connection.reserve", "start");
      reserveTimer = setTimeout(() => {
        reserveTimedOut = true;
        this.abandonOperation(context, "connection.reserve");
      }, this.reserveTimeoutMs);
      try {
        rawConn = await operationPool.reserve();
      } catch (error) {
        if (reserveTimedOut) {
          throw new WorkItemsBusyError(
            "Work-item store timed out reserving a connection; retry shortly",
            "connect_timeout"
          );
        }
        // reserve() takes no lock; a failure here leaves nothing native.
        throw new PreEffectTransportError("connection.reserve", {
          cause: error,
        });
      }
      if (reserveTimedOut) {
        rawConn.release();
        rawConn = undefined;
        throw context.abandoned;
      }
      if (reserveTimer) clearTimeout(reserveTimer);
      this.logStage("info", context, "connection.reserve", "complete", {
        durationMs: Date.now() - reserveStartedAt,
      });
      const conn = this.instrumentConnection(operationPool, rawConn, context);
      connection = conn;
      lockStartedAt = Date.now();
      const remainingLockWaitMs = Math.max(0, lockDeadline - lockStartedAt);
      this.logStage("info", context, "lock.acquire", "start", {
        protocol: this.writerLockProtocol,
      });
      context.admitting = true;
      try {
        writerLock = await acquireDoltWriterLocks(conn, {
          protocol: this.writerLockProtocol,
          lockWaitMs: remainingLockWaitMs,
          lockRetryMs: this.lockRetryMs,
        });
      } finally {
        context.admitting = false;
      }
      if (context.abandoned) throw context.abandoned;
      this.logStage("info", context, "lock.acquire", "complete", {
        protocol: writerLock.protocol,
        baseDatabase: writerLock.baseDatabase,
        durationMs: Date.now() - lockStartedAt,
        attempts: writerLock.attempts,
      });
      const reconciliation = options.reconcile ?? "required";
      if (reconciliation !== "skipped") await this.reconcileUnderLock(conn);
      return await fn(conn);
    } catch (error) {
      if (error instanceof DoltWriterAdmissionError) {
        this.logStage("warn", context, "lock.acquire", "error", {
          reason: error.reason,
          durationMs: Date.now() - lockStartedAt,
          lockWaitMs: this.lockWaitMs,
          protocol: this.writerLockProtocol,
          discardSession: error.discardSession,
          ...(error.attempts !== undefined
            ? { attempts: error.attempts }
            : {}),
        });
        if (error.discardSession) {
          await this.terminateClient(
            operationPool,
            context,
            "lock.acquire",
            error.reason
          );
          rawConn = undefined;
        }
        throw new WorkItemsBusyError(
          `Work-item writer admission unavailable: ${error.reason}`,
          error.reason === "lock_contended"
            ? "lock_contended"
            : "writer_admission"
        );
      }
      if (error instanceof PreEffectTransportError) {
        await this.terminateClient(
          operationPool,
          context,
          error.stage,
          "transport_before_effects"
        );
        rawConn = undefined;
      }
      pendingRecovery = error instanceof PendingBranchRecoveryError;
      if (error instanceof WorkItemGateUnmetError) {
        // An expected refusal is not an error: the route's `work.items.patch_refused` is its terminal event, and nothing was written.
        this.logStage("info", context, "operation", "complete", {
          durationMs: Date.now() - reserveStartedAt,
          refused: error.code,
        });
      } else {
        this.logStage("error", context, "operation", "error", {
          durationMs: Date.now() - reserveStartedAt,
          ...errorFields(error),
        });
      }
      throw error;
    } finally {
      if (reserveTimer) clearTimeout(reserveTimer);
      let reconciled = false;
      if (
        context.abandoned &&
        context.laneMutated &&
        !context.nativeUnknown &&
        writerLock &&
        connection
      ) {
        const state = context.mutationState;
        const ownedConnection = connection;
        const ownedGuard = writerLock;
        try {
          reconciled = await this.cleanupScope.run(context, () =>
            reconcileAbandonedDoltOperation(ownedConnection, {
              guard: ownedGuard,
              ...(context.branch ? { branch: context.branch } : {}),
              ...(state?.baseHash ? { baseHash: state.baseHash } : {}),
              creationProven: state?.creationProven === true,
              commitAttempted: state?.commitAttempted === true,
              mergeAttempted: state?.mergeAttempted === true,
            })
          );
        } catch (error) {
          this.logStage(
            "error",
            context,
            "abandoned.reconcile",
            "error",
            errorFields(error)
          );
        }
      }
      // Every native await above settled before entering finally. A branch or
      // unknown lock acknowledgement needs inspection; never resume/replay it.
      if (
        context.abandoned &&
        !reconciled &&
        (context.laneMutated || context.nativeUnknown)
      ) {
        this.holdWriter(
          context,
          operationPool,
          "operation",
          context.nativeUnknown ? "outcome_unknown" : "abandoned_unreconciled"
        );
      }
      // Fresh recovery is permitted only after authoritative native settlement.
      // Caller abandonment and transport uncertainty bypass this path entirely:
      // closing a client is not evidence that its native work or locks stopped.
      if (pendingRecovery && rawConn && !context.abandoned) {
        await this.terminateClient(
          operationPool,
          context,
          "operation.recovery_handoff",
          "pending_branch_recovery"
        );
        rawConn = undefined;
        writerLock = undefined;
      }
      if (
        writerLock &&
        rawConn &&
        this.sql === operationPool &&
        !this.poisoned
      ) {
        try {
          await writerLock.release();
        } catch {
          // Never return a session that may still own the writer locks to the
          // pool. This client is dedicated to work items, so terminate the old
          // pool before the injected factory constructs a clean replacement.
          await this.terminateClient(
            operationPool,
            context,
            "lock.release",
            "unlock_failed"
          );
          rawConn = undefined;
        }
      }
      if (rawConn && this.sql === operationPool && !this.poisoned) {
        rawConn.release();
      }
      releaseLocalGate?.();
    }
  }

  private async withOperationQueue<T>(
    operation: string,
    fn: (context: OperationContext) => Promise<T>
  ): Promise<T> {
    if (this.heldWriter || this.poisoned) throw this.refuse(operation);
    const context: OperationContext = { operationId: randomUUID(), operation };
    const leaveQueue = await this.enterOperationQueue(context);
    const caller = new Promise<T>((resolve, reject) => {
      context.rejectCaller = reject;
      context.acknowledge = (value) => {
        if (context.abandoned) return;
        context.acknowledged = true;
        resolve(value as T);
      };
    });
    const execution = (async () => {
      try {
        if (this.heldWriter || this.poisoned) throw this.refuse(operation);
        return await fn(context);
      } finally {
        // Caller deadline does not release the actual execution's FIFO ticket.
        if (!this.poisoned && this.heldWriter === context) {
          this.heldWriter = undefined;
          this.releaseHold(context);
        }
        leaveQueue();
      }
    })();
    context.settled = execution.then(
      () => undefined,
      () => undefined
    );
    return Promise.race([execution, caller]);
  }

  private logReconciliation(
    level: "info" | "warn" | "error",
    conn: WorkItemConnection,
    fields: Record<string, unknown>
  ): void {
    this.logger[level](
      {
        event: "adapter.work_items.reconcile",
        component: "doltgres-work-items",
        operationId: conn.context.operationId,
        ...fields,
      },
      "work_items operation branch reconciled"
    );
  }

  private preservedBranchError(
    branch: string,
    error: unknown
  ): WorkItemsBusyError {
    return error instanceof WorkItemsBusyError
      ? error
      : new WorkItemsBusyError(
          `Work-item branch ${branch} could not be safely proven; preserving evidence`,
          "evidence_preserved"
        );
  }

  /**
   * Re-reads the ref after a delete whose acknowledgement did not arrive.
   *
   * Doltgres can apply `dolt_branch('-D', ...)` durably and still lose the ack
   * to the query deadline — the same lost-acknowledgement shape as bug.5358,
   * one layer down. Taking the thrown error at face value reports completed
   * work as pending, which sends an operator (or a retry loop) chasing a ref
   * that is already gone. Observed on poly production 2026-10-08T02:20:15Z.
   */
  private async deleteLanded(
    conn: WorkItemConnection,
    branch: string
  ): Promise<boolean> {
    try {
      return (await this.operationBranchRow(conn, branch)) === undefined;
    } catch {
      // The session may be dead too. An unverifiable delete stays pending.
      return false;
    }
  }

  private async cleanupVerifiedBranch(
    conn: WorkItemConnection,
    transition: ValidatedBranchTransition,
    startedAt: number
  ): Promise<boolean> {
    try {
      await this.deleteOperationBranch(conn, transition.branch);
      return true;
    } catch (error) {
      const fields = {
        branch: transition.branch,
        baseHash: transition.baseHash,
        tip: transition.tip,
        verb: transition.proof.verb,
        itemId: transition.proof.itemId,
        durationMs: Date.now() - startedAt,
        ...errorFields(error),
      };
      if (await this.deleteLanded(conn, transition.branch)) {
        // No `classification` key: the caller records the cleaned verdict, and
        // adding a value here would make existing classification queries
        // incomplete. `deleteAckLost` is the queryable substrate signal.
        this.logReconciliation("info", conn, {
          ...fields,
          deleteAckLost: true,
        });
        return true;
      }
      // Once reachability (and, for a fresh merge, the exact current row) is
      // proven, ref deletion is repairable housekeeping. Returning a 503 here
      // would invite callers to replay an already-durable PATCH/CREATE.
      this.logReconciliation("warn", conn, {
        ...fields,
        classification: "cleanup_pending",
      });
      return false;
    }
  }

  private async operationBranchRow(
    conn: WorkItemConnection,
    branch: string
  ): Promise<Record<string, unknown> | undefined> {
    const rows = (await conn.unsafe(
      "SELECT name, hash FROM dolt.branches"
    )) as ReadonlyArray<Record<string, unknown>>;
    return rows.find((row) => String(row.name ?? "") === branch);
  }

  private async validateOperationBranch(
    conn: WorkItemConnection,
    branch: string,
    tip: string,
    pending?: PendingBranchState<unknown>
  ): Promise<ValidatedBranchTransition> {
    const commitRows = (await conn.unsafe(
      `SELECT * FROM dolt.commits WHERE commit_hash = ${escapeValue(tip)}`
    )) as ReadonlyArray<Record<string, unknown>>;
    const commit = commitRows.find(
      (row) => String(row.commit_hash ?? "") === tip
    );
    const parentRows = (await conn.unsafe(
      `SELECT * FROM dolt.commit_ancestors WHERE commit_hash = ${escapeValue(tip)}`
    )) as ReadonlyArray<Record<string, unknown>>;
    if (!commit || parentRows.length !== 1) {
      throw new WorkItemsBusyError(
        `Work-item branch ${branch} has unprovable commit evidence; preserving evidence`,
        "evidence_preserved"
      );
    }
    const parent = parentRows[0];
    if (!parent || Number(parent.parent_index) !== 0) {
      throw new WorkItemsBusyError(
        `Work-item branch ${branch} has non-linear history; preserving evidence`,
        "evidence_preserved"
      );
    }
    const baseHash = String(parent.parent_hash ?? "");
    if (
      !baseHash ||
      (pending && baseHash !== pending.baseHash) ||
      (pending?.branchCommit && pending.branchCommit !== tip)
    ) {
      throw new WorkItemsBusyError(
        `Work-item branch ${branch} moved from its frozen base; preserving evidence`,
        "evidence_preserved"
      );
    }

    const summaries = (await conn.unsafe(
      `SELECT * FROM dolt_diff_summary(${escapeValue(baseHash)}, ${escapeValue(tip)})`
    )) as ReadonlyArray<Record<string, unknown>>;
    const summary = summaries[0];
    // An artifact insert touches `work_item_artifacts` only; every other operation touches `work_items`.
    const isArtifact = pending
      ? pending.proof.verb === "artifact"
      : isArtifactMessage(String(commit.message ?? ""));
    const table = isArtifact ? ARTIFACT_TABLE : "work_items";
    // Deployed Doltgres falsifies data_change=false for the real b112 one-row
    // add. The exact row diff below is data authority; summary is schema/scope
    // authority only (bug.5358 approved Rev3 amendment).
    if (
      summaries.length !== 1 ||
      !summary ||
      String(summary.from_table_name ?? "") !== `public.${table}` ||
      String(summary.to_table_name ?? "") !== `public.${table}` ||
      doltBoolean([summary], "schema_change")
    ) {
      throw new WorkItemsBusyError(
        `Work-item branch ${branch} changed unsupported schema or tables; preserving evidence`,
        "evidence_preserved"
      );
    }
    const diffs = (await conn.unsafe(
      `SELECT * FROM dolt_diff(${escapeValue(baseHash)}, ${escapeValue(tip)}, '${table}')`
    )) as ReadonlyArray<Record<string, unknown>>;
    if (diffs.length !== 1 || !diffs[0]) {
      throw new WorkItemsBusyError(
        `Work-item branch ${branch} is not an exact one-row change; preserving evidence`,
        "evidence_preserved"
      );
    }
    const diff = diffs[0];
    if (isArtifact) {
      // INSERT_ONLY: the only provable artifact operation is one added row that matches its proof.
      const added = Object.fromEntries(
        Object.entries(diff)
          .filter(([key]) => key.startsWith("to_"))
          .map(([key, value]) => [key.slice(3), value])
      );
      const artifactCommitAt = asEpoch(commit.date);
      if (artifactCommitAt === undefined) {
        throw new WorkItemsBusyError(
          `Work-item branch ${branch} has no authoritative commit time; preserving evidence`,
          "evidence_preserved"
        );
      }
      const artifactProof =
        pending?.proof ??
        artifactProofFromCommitMessage(String(commit.message ?? ""), added);
      if (
        !artifactProof ||
        !validateArtifactInsert(artifactProof, added) ||
        String(diff.diff_type ?? "").toLowerCase() !== "added"
      ) {
        throw new UnprovableTransitionError(
          `Work-item branch ${branch} failed its operation proof; preserving evidence`
        );
      }
      const empty = snapshotRow({});
      return {
        branch,
        baseHash,
        tip,
        proof: artifactProof,
        before: empty,
        after: empty,
        commitAt: artifactCommitAt,
        artifactId: String(added.id),
      };
    }
    const before = snapshotRow(diff, "from_");
    const after = snapshotRow(diff, "to_");
    const commitAt = asEpoch(commit.date);
    if (commitAt === undefined) {
      throw new WorkItemsBusyError(
        `Work-item branch ${branch} has no authoritative commit time; preserving evidence`,
        "evidence_preserved"
      );
    }
    const proof =
      pending?.proof ??
      legacyProofFromMessage(String(commit.message ?? ""), before, after);
    if (!proof || !validateTransitionMatrix(proof, before, after, commitAt)) {
      throw new UnprovableTransitionError(
        `Work-item branch ${branch} failed its operation proof; preserving evidence`
      );
    }
    const expectedDiffType =
      proof.verb === "create"
        ? "added"
        : proof.verb === "delete"
          ? "removed"
          : "modified";
    if (String(diff.diff_type ?? "").toLowerCase() !== expectedDiffType) {
      throw new WorkItemsBusyError(
        `Work-item branch ${branch} has the wrong operation shape; preserving evidence`,
        "evidence_preserved"
      );
    }
    return { branch, baseHash, tip, proof, before, after, commitAt };
  }

  private async proveFreshMergeOutcome(
    conn: WorkItemConnection,
    transition: ValidatedBranchTransition
  ): Promise<void> {
    if (!(await this.branchCommitIsOnMain(conn, transition.tip))) {
      throw new DoltMergeOutcomeUnknownError();
    }
    if (transition.artifactId !== undefined) {
      const found = (await conn.unsafe(
        `SELECT id FROM ${ARTIFACT_TABLE} WHERE id = ${escapeValue(transition.artifactId)} LIMIT 1`
      )) as ReadonlyArray<Record<string, unknown>>;
      if (!found[0]) throw new DoltMergeOutcomeUnknownError();
      return;
    }
    const id = String(
      transition.proof.verb === "delete"
        ? transition.before.id
        : transition.after.id
    );
    const rows = (await conn.unsafe(
      `SELECT * FROM work_items WHERE id = ${escapeValue(id)} LIMIT 1`
    )) as ReadonlyArray<Record<string, unknown>>;
    if (transition.proof.verb === "delete") {
      if (rows.length !== 0) throw new DoltMergeOutcomeUnknownError();
      return;
    }
    if (!rows[0] || !snapshotsEqual(snapshotRow(rows[0]), transition.after)) {
      throw new DoltMergeOutcomeUnknownError();
    }
  }

  private async resolveOperationBranch<T>(
    conn: WorkItemConnection,
    branch: string,
    pending?: PendingBranchState<T>,
    originalError?: unknown
  ): Promise<T | undefined> {
    const startedAt = Date.now();
    const preserveLevel = "error";
    const preserveFields = {};
    try {
      const checkoutRows = await conn.unsafe("SELECT dolt_checkout('main')");
      assertDoltStatus(checkoutRows, "dolt_checkout");
      await this.abortOwnedMergeIfPresent(conn, branch);
      await this.assertMainClean(conn);
    } catch (error) {
      this.logReconciliation(preserveLevel, conn, {
        ...preserveFields,
        branch,
        classification: "preserved_unsafe",
        durationMs: Date.now() - startedAt,
        ...errorFields(error),
      });
      throw this.preservedBranchError(branch, error);
    }

    let row: Record<string, unknown> | undefined;
    try {
      row = await this.operationBranchRow(conn, branch);
    } catch (error) {
      this.logReconciliation(preserveLevel, conn, {
        ...preserveFields,
        branch,
        classification: "preserved_unsafe",
        durationMs: Date.now() - startedAt,
        ...errorFields(error),
      });
      throw this.preservedBranchError(branch, error);
    }
    if (!row && !pending?.branchCommit) {
      if (pending) throw originalError;
      return undefined;
    }
    let tip: string;
    try {
      tip = row
        ? doltScalar([row], "hash")
        : String(pending?.branchCommit ?? "");
    } catch (error) {
      this.logReconciliation(preserveLevel, conn, {
        ...preserveFields,
        branch,
        classification: "preserved_unsafe",
        durationMs: Date.now() - startedAt,
        ...errorFields(error),
      });
      throw this.preservedBranchError(branch, error);
    }
    if (pending && !pending.branchCommit && tip === pending.baseHash) {
      // The owned ref never acquired a commit; no later sweep can land this intent.
      pending.outcomeSafelyAbsent = true;
      try {
        await this.deleteOperationBranch(conn, branch);
      } catch (error) {
        this.logReconciliation(preserveLevel, conn, {
          ...preserveFields,
          branch,
          baseHash: pending.baseHash,
          tip,
          classification: "preserved_unsafe",
          durationMs: Date.now() - startedAt,
          ...errorFields(error),
        });
        throw this.preservedBranchError(branch, error);
      }
      this.logReconciliation("info", conn, {
        branch,
        baseHash: pending.baseHash,
        tip,
        verb: pending.proof.verb,
        itemId: pending.proof.itemId,
        classification: "empty_deleted",
        durationMs: Date.now() - startedAt,
      });
      throw originalError;
    }
    if (!pending) {
      let currentMain: string;
      try {
        currentMain = doltScalar(
          await conn.unsafe("SELECT dolt_hashof('main') AS dolt_hashof"),
          "dolt_hashof"
        );
      } catch (error) {
        this.logReconciliation(preserveLevel, conn, {
          ...preserveFields,
          branch,
          tip,
          classification: "preserved_unsafe",
          durationMs: Date.now() - startedAt,
          ...errorFields(error),
        });
        throw this.preservedBranchError(branch, error);
      }
      if (tip === currentMain) {
        try {
          await this.deleteOperationBranch(conn, branch);
        } catch (error) {
          this.logReconciliation(preserveLevel, conn, {
            ...preserveFields,
            branch,
            baseHash: currentMain,
            tip,
            classification: "preserved_unsafe",
            durationMs: Date.now() - startedAt,
            ...errorFields(error),
          });
          throw this.preservedBranchError(branch, error);
        }
        this.logReconciliation("info", conn, {
          branch,
          baseHash: currentMain,
          tip,
          classification: "empty_deleted",
          durationMs: Date.now() - startedAt,
        });
        return undefined;
      }
    }

    let reachable: boolean;
    try {
      reachable = await this.branchCommitIsOnMain(conn, tip);
    } catch (error) {
      this.logReconciliation(preserveLevel, conn, {
        ...preserveFields,
        branch,
        tip,
        classification: "preserved_unsafe",
        durationMs: Date.now() - startedAt,
        ...errorFields(error),
      });
      throw this.preservedBranchError(branch, error);
    }
    // A restart branch whose exact tip is already reachable from main owns no
    // commits that main does not. This includes a branch-create acknowledgement
    // failure: Dolt can create the ref at the then-current main, lose the ack,
    // and leave the ref behind; once main advances that tip is an old main
    // ancestor. Do not interpret that ancestor commit as a work-item operation
    // commit — its parent diff legitimately describes any repository change,
    // which is what produced `changed unsupported schema or tables` on poly
    // production (poly #169, bug.5358).
    if (reachable && !pending) {
      let cleaned = true;
      try {
        await this.deleteOperationBranch(conn, branch);
      } catch (error) {
        cleaned = await this.deleteLanded(conn, branch);
        this.logReconciliation(cleaned ? "info" : "warn", conn, {
          branch,
          tip,
          ...(cleaned
            ? { deleteAckLost: true }
            : { classification: "reachable_redundant_cleanup_pending" }),
          durationMs: Date.now() - startedAt,
          ...errorFields(error),
        });
      }
      this.logReconciliation("info", conn, {
        branch,
        tip,
        classification: cleaned
          ? "reachable_redundant_cleaned"
          : "reachable_redundant_cleanup_pending",
        durationMs: Date.now() - startedAt,
      });
      return undefined;
    }

    let transition: ValidatedBranchTransition;
    try {
      transition = await this.validateOperationBranch(
        conn,
        branch,
        tip,
        pending as PendingBranchState<unknown> | undefined
      );
    } catch (error) {
      this.logReconciliation(preserveLevel, conn, {
        ...preserveFields,
        branch,
        tip,
        classification: "preserved_unsafe",
        durationMs: Date.now() - startedAt,
        ...errorFields(error),
      });
      throw this.preservedBranchError(branch, error);
    }

    if (reachable) {
      if (pending?.requiresFreshOutcomeProof) {
        try {
          await this.proveFreshMergeOutcome(conn, transition);
        } catch (error) {
          this.logReconciliation(preserveLevel, conn, {
            ...preserveFields,
            branch,
            baseHash: transition.baseHash,
            tip,
            verb: transition.proof.verb,
            itemId: transition.proof.itemId,
            classification: "preserved_unsafe",
            durationMs: Date.now() - startedAt,
            ...errorFields(error),
          });
          throw this.preservedBranchError(branch, error);
        }
      }
      if (pending?.result !== undefined)
        conn.context.acknowledge?.(pending.result);
      const cleaned = row
        ? await this.cleanupVerifiedBranch(conn, transition, startedAt)
        : true;
      this.logReconciliation("info", conn, {
        branch,
        baseHash: transition.baseHash,
        tip,
        verb: transition.proof.verb,
        itemId: transition.proof.itemId,
        classification: cleaned
          ? "reachable_cleaned"
          : "reachable_cleanup_pending",
        durationMs: Date.now() - startedAt,
      });
      return pending?.result;
    }

    let merge: { hash: string; conflicts: number };
    try {
      merge = requireNamedMerge(
        await conn.unsafe(
          `SELECT hash, fast_forward, conflicts, message FROM dolt_merge(${escapeValue(branch)})`
        )
      );
    } catch (error) {
      this.logReconciliation(preserveLevel, conn, {
        ...preserveFields,
        branch,
        baseHash: transition.baseHash,
        tip,
        verb: transition.proof.verb,
        itemId: transition.proof.itemId,
        classification: "preserved_conflict",
        durationMs: Date.now() - startedAt,
        ...errorFields(error),
      });
      throw this.preservedBranchError(branch, error);
    }
    try {
      await this.proveFreshMergeOutcome(conn, transition);
    } catch (error) {
      this.logReconciliation(preserveLevel, conn, {
        ...preserveFields,
        branch,
        baseHash: transition.baseHash,
        tip,
        verb: transition.proof.verb,
        itemId: transition.proof.itemId,
        classification: "preserved_unsafe",
        durationMs: Date.now() - startedAt,
        ...errorFields(error),
      });
      throw this.preservedBranchError(branch, error);
    }
    if (pending?.result !== undefined)
      conn.context.acknowledge?.(pending.result);
    const cleaned = await this.cleanupVerifiedBranch(
      conn,
      transition,
      startedAt
    );
    this.logReconciliation("info", conn, {
      branch,
      baseHash: transition.baseHash,
      tip,
      verb: transition.proof.verb,
      itemId: transition.proof.itemId,
      mergeHash: merge.hash,
      classification: "merged_verified",
      cleanupPending: !cleaned,
      durationMs: Date.now() - startedAt,
    });
    return pending?.result;
  }

  private async makeMainSafe(conn: WorkItemConnection): Promise<void> {
    try {
      const checkoutRows = await conn.unsafe("SELECT dolt_checkout('main')");
      assertDoltStatus(checkoutRows, "dolt_checkout");
      await this.abortOwnedMergeIfPresent(conn);
      await this.assertMainClean(conn);
    } catch {
      throw new WorkItemsBusyError(
        "Work-item main could not be made safe for reconciliation; retry shortly",
        "reconcile_unavailable"
      );
    }
  }

  private async reconcileUnderLock(conn: WorkItemConnection): Promise<void> {
    await this.makeMainSafe(conn);

    let branchRows: ReadonlyArray<Record<string, unknown>>;
    try {
      branchRows = await conn.unsafe("SELECT name, hash FROM dolt.branches");
    } catch {
      throw new WorkItemsBusyError(
        "Work-item branch reconciliation could not list evidence; retry shortly",
        "reconcile_unavailable"
      );
    }
    const branches = branchRows
      .map((row) => String(row.name ?? ""))
      .filter((branch) => branch.startsWith(OP_BRANCH_PREFIX))
      .sort();
    // Reads never enter this method. A write preserves unprovable evidence
    // and may quarantine only a structurally verified obsolete operation.
    let tolerated = false;
    for (const branch of branches) {
      try {
        await this.resolveOperationBranch(conn, branch, undefined, undefined);
      } catch (error) {
        // ONLY the structurally-verified arm is quarantinable. A branch whose
        // tip is missing, or whose reachability could not be proven, has
        // established nothing about its contents — parking it could hide
        // arbitrary divergence, so those keep failing closed exactly as
        // before.
        if (!(error instanceof UnprovableTransitionError)) throw error;
        // ONE UNPROVABLE BRANCH MUST NOT BLOCK EVERY FUTURE WRITE.
        // bug.5358 left this arm throwing, which made writes permanently
        // unavailable on a node carrying a single residual branch: nothing
        // deletes a `preserved_unsafe` ref, and this sweep re-walks
        // `dolt.branches` on every request, so no restart clears it. Measured
        // on operator production — a promote failed at 05:27:04Z, the lost
        // `branch.create` ack left `work-item-op/9ee34c81…` behind at
        // 05:28:33Z, and 88 consecutive write attempts 503'd over the next
        // two hours while reads stayed 200.
        //
        // Quarantine rather than delete. The branch reached this arm having
        // ALREADY passed every structural check — linear history, frozen base
        // intact, exactly one `public.work_items` row diff, authoritative
        // commit time — and fails only its transition proof. So it may hold a
        // real one-row write, and deleting it is the data loss bug.5358 was
        // filed to prevent. Renaming it out of the enumerated namespace
        // preserves those commits byte-for-byte with zero data mutation,
        // keeps them reachable for a human to merge, and unblocks writes now.
        // A failed rename still throws: quarantine must not be best-effort,
        // or a write would proceed believing evidence was parked when it was
        // not.
        await this.quarantineOperationBranch(conn, branch, error);
        tolerated = true;
      }
    }
    // Each iteration re-proves `main` itself, so one pass at the end is enough
    // to guarantee the next command never runs on a half-reconciled session.
    if (tolerated) await this.makeMainSafe(conn);
  }

  private async mergeState(
    conn: WorkItemConnection
  ): Promise<Record<string, unknown> | undefined> {
    const rows = (await conn.unsafe(
      "SELECT is_merging, source, source_commit, target, unmerged_tables FROM dolt.merge_status"
    )) as ReadonlyArray<Record<string, unknown>>;
    return rows.find((row) => doltBoolean([row], "is_merging"));
  }

  private async abortOwnedMergeIfPresent(
    conn: WorkItemConnection,
    expectedBranch?: string
  ): Promise<boolean> {
    const state = await this.mergeState(conn);
    if (!state) return false;
    const source = String(state.source ?? "");
    const target = String(state.target ?? "");
    const owned =
      source.startsWith(OP_BRANCH_PREFIX) &&
      (expectedBranch === undefined || source === expectedBranch) &&
      (target === "main" || target === "refs/heads/main");
    if (!owned) throw new ForeignMergeInProgressError();

    await conn.unsafe("SELECT dolt_merge('--abort')");
    if (await this.mergeState(conn)) {
      throw new DoltOperationFailedError("dolt_merge --abort");
    }
    return true;
  }

  private async branchCommitIsOnMain(
    conn: WorkItemConnection,
    branchCommit: string
  ): Promise<boolean> {
    const rows = await conn.unsafe(
      `SELECT dolt_merge_base('main', ${escapeValue(branchCommit)}) AS dolt_merge_base`
    );
    return doltScalar(rows, "dolt_merge_base") === branchCommit;
  }

  private async assertMainClean(conn: WorkItemConnection): Promise<void> {
    const rows = (await conn.unsafe(
      "SELECT table_name FROM dolt.status"
    )) as ReadonlyArray<Record<string, unknown>>;
    if (
      rows.some((row) => {
        const table = String(row.table_name ?? "").toLowerCase();
        return table.endsWith("work_items") || table.endsWith(ARTIFACT_TABLE);
      })
    ) {
      throw new DirtyWorkItemsMainError();
    }
  }

  private async mutate<T>(
    message: string,
    principalId: string,
    fn: (conn: WorkItemConnection, proof: MutationProof) => Promise<T>,
    options: MutationOptions<T>
  ): Promise<T> {
    return this.withOperationQueue(message, async (context) => {
      try {
        return await this.withGlobalLock(context, async (conn) => {
          await options.preflight?.(conn, options.proof);
          return this.mutateOnBranch(
            conn,
            message,
            requirePrincipal(principalId),
            fn,
            options.proof,
            options.shouldCommit ?? (() => true)
          );
        });
      } catch (error) {
        if (context.abandoned) throw context.abandoned;
        if (!(error instanceof PendingBranchRecoveryError)) throw error;
        try {
          const resolved = await this.withGlobalLock(
            context,
            (conn) =>
              this.resolveOperationBranch(
                conn,
                error.state.branch,
                error.state as PendingBranchState<T>,
                error.originalError
              ),
            { reconcile: "skipped" }
          );
          if (resolved === undefined) throw new DoltMergeOutcomeUnknownError();
          return resolved;
        } catch (recoveryError) {
          // This wrapper belongs only to the CURRENT command. Old orphan preflight
          // failures occur before mutateOnBranch and remain safe admission failures.
          if (error.state.commitAttempted && !error.state.outcomeSafelyAbsent) {
            throw new WorkItemWriteOutcomeUnknownError(
              error.state.operationId,
              error.state.branch,
              error.state.branchCommit,
              error.state.proof.itemId
            );
          }
          throw recoveryError;
        }
      }
    });
  }

  private async mutateOnBranch<T>(
    conn: WorkItemConnection,
    message: string,
    principalId: string,
    fn: (conn: WorkItemConnection, proof: MutationProof) => Promise<T>,
    proof: MutationProof,
    shouldCommit: (result: T) => boolean
  ): Promise<T> {
    const startedAt = Date.now();
    const branch = `${OP_BRANCH_PREFIX}${randomUUID()}`;
    const baseRows = await conn.unsafe(
      "SELECT dolt_hashof('main') AS dolt_hashof"
    );
    conn.context.branch = branch;
    const state: PendingBranchState<T> = {
      operationId: conn.context.operationId,
      branch,
      baseHash: doltScalar(baseRows, "dolt_hashof"),
      proof,
    };
    conn.context.mutationState = state as PendingBranchState<unknown>;
    // Arm recovery before branch-create: the ref can be durable even when the
    // checkout acknowledgement is lost (bug.5358 Rev3).
    try {
      const createRows = await conn.unsafe(
        `SELECT dolt_checkout('-b', ${escapeValue(branch)}, 'main')`
      );
      assertDoltStatus(createRows, "dolt_checkout");

      const result = await fn(conn, proof);
      state.result = result;
      if (!shouldCommit(result)) {
        await this.returnToMainAndDeleteBranch(conn, branch);
        return result;
      }
      const addRows = await conn.unsafe(
        `SELECT dolt_add('${proof.verb === "artifact" ? ARTIFACT_TABLE : "work_items"}')`
      );
      assertDoltStatus(addRows, "dolt_add");
      state.commitAttempted = true;
      const commitRows = await conn.unsafe(
        `SELECT dolt_commit('-m', ${escapeValue(commitMessage(message, principalId, proof))})`
      );
      const branchCommit = doltCommitHash(commitRows);
      state.branchCommit = branchCommit;

      const mainRows = await conn.unsafe("SELECT dolt_checkout('main')");
      assertDoltStatus(mainRows, "dolt_checkout");
      const transition = await this.validateOperationBranch(
        conn,
        branch,
        branchCommit,
        state as PendingBranchState<unknown>
      );
      state.mergeAttempted = true;
      requireNamedMerge(
        await conn.unsafe(
          `SELECT hash, fast_forward, conflicts, message FROM dolt_merge(${escapeValue(branch)})`
        )
      );
      state.requiresFreshOutcomeProof = true;
      // A merge acknowledgement alone is not success. Reachability and the
      // exact current row are proven while serialization is still held.
      await this.proveFreshMergeOutcome(conn, transition);
      conn.context.acknowledge?.(result);
      await this.cleanupVerifiedBranch(conn, transition, startedAt);
      return result;
    } catch (error) {
      throw new PendingBranchRecoveryError(state, error);
    }
  }

  private async returnToMainAndDeleteBranch(
    conn: WorkItemConnection,
    branch: string
  ): Promise<void> {
    const checkoutRows = await conn.unsafe("SELECT dolt_checkout('main')");
    assertDoltStatus(checkoutRows, "dolt_checkout");
    await this.assertMainClean(conn);
    await this.deleteOperationBranch(conn, branch);
  }

  /**
   * Move an unprovable operation branch out of the swept namespace, loudly.
   * `error` is the proof failure that sent it here and is logged with it, so
   * the quarantine record says WHY this ref could not be proven rather than
   * just that it moved.
   */
  private async quarantineOperationBranch(
    conn: WorkItemConnection,
    branch: string,
    error: unknown
  ): Promise<void> {
    const target = `${QUARANTINE_BRANCH_PREFIX}${branch.slice(
      OP_BRANCH_PREFIX.length
    )}`;
    const rows = await conn.unsafe(
      `SELECT dolt_branch('-m', ${escapeValue(branch)}, ${escapeValue(target)})`
    );
    assertDoltStatus(rows, "dolt_branch");
    this.logReconciliation("warn", conn, {
      branch,
      quarantinedAs: target,
      classification: "quarantined_unprovable",
      ...errorFields(error),
    });
  }

  private async deleteOperationBranch(
    conn: WorkItemConnection,
    branch: string
  ): Promise<void> {
    const rows = await conn.unsafe(
      `SELECT dolt_branch('-D', ${escapeValue(branch)})`
    );
    assertDoltStatus(rows, "dolt_branch");
  }

  /**
   * COMMAND_QUERY_SEPARATION AT RUNTIME, not just in the type system.
   * `work-items-port.md` splits `WorkItemQueryPort` from
   * `WorkItemCommandPort`; this method is why that split has to hold in
   * execution too.
   *
   * `dolt_checkout` is session state, so a WRITE must own its session: pinned
   * connection, FIFO admission, the common per-database writer lock. A READ needs
   * none of that — it reads committed `main`, which is plain SQL. Routing reads
   * through the write lane made read concurrency structurally 1 (a `max: 1`
   * pool behind a single-slot queue), so N concurrent readers serialized.
   * Measured on operator production: `operation.queue` averaged 2660 ms and
   * peaked at 7334 ms while the actual `dml.read` was 677 ms — a dashboard
   * firing four list calls took ~30 s to paint.
   *
   * The read path runs on a pool of its own — `readClient` when the caller
   * passed one, otherwise one the adapter derives from `recreateClient`. It
   * never calls `dolt_checkout`, never takes the lock, and never reconciles,
   * so read concurrency equals that pool's width and no read ever waits on a
   * write. A missing independent read pool is a configuration error.
   *
   * WHY NOT CHECKING OUT IS SAFE: a fresh connection opens on the database's
   * default branch, which is `main`. This lane never moves it, so every read
   * sees committed `main`. Writes never commit to `main` outside their proven
   * `work-item-op/*` merge, so there is no dirty-main window for a reader to
   * observe. Reads remain available through residual branch evidence, which is
   * the bug.5358 guarantee, and they no longer pay to enumerate it.
   */
  /**
   * Resolve the independent query pool. Missing configuration never falls
   * back to writer admission.
   *
   * `recreateClient` is the caller's own factory for a work-items connection,
   * so a pool built from it has the right URL, the right `application_name`
   * shape, and the right driver options by construction — nothing here has to
   * guess a DSN. Reads need their OWN pool rather than a second checkout from
   * the write pool because that pool is `max: 1` on every node in the fleet:
   * sharing it would put every read back behind the in-flight write.
   */
  private validateReadPool(pool: Sql): void {
    if (
      !pool ||
      typeof pool.unsafe !== "function" ||
      pool === this.sql ||
      this.retiredReadPools.has(pool as object)
    ) {
      throw new Error(
        "Read-client factory must return a fresh independent reader pool"
      );
    }
    const knownWidths = [
      ...this.readPools,
      ...(this.readPools.has(pool) ? [] : [pool]),
    ].map((client) => client.options?.max);
    if (
      this.readConnectionBudget !== undefined &&
      (!knownWidths.every((width) => Number.isInteger(width) && width > 0) ||
        knownWidths.reduce((sum, width) => sum + width, 0) >
          this.readConnectionBudget)
    ) {
      throw new Error(
        "Reader generations exceed the declared readConnectionBudget"
      );
    }
    this.readPools.add(pool);
  }

  /** Stop new assignments immediately; existing siblings retain their own deadlines. */
  private retireReadPool(
    pool: Sql,
    context: OperationContext,
    stage: string
  ): void {
    if (this.readClient === pool) this.readClient = undefined;
    this.retiredReadPools.add(pool as object);
    if (!this.readRetiredAt.has(pool as object))
      this.readRetiredAt.set(pool as object, Date.now());
    const waiters = this.readWaiters.get(pool) ?? [];
    this.readWaiters.delete(pool);
    for (const waiter of waiters)
      waiter.reject(
        new WorkItemsCapacityError(
          this.unknownReadPools.has(pool as object) ? "unknown" : "pending"
        )
      );
    if (this.drainingReadPools.has(pool as object)) return;
    // bug.0115: a transport-unknown generation is ended at once; a generation
    // whose in-flight reads have all timed out is ended after the reclaim window,
    // while a healthy sibling read keeps it alive until that read settles or
    // expires. Reads have no native effects, so none needs proof before reuse.
    if (this.unknownReadPools.has(pool as object)) {
      this.reclaimReadPool(pool, context, stage);
      return;
    }
    const pending = this.readPending.get(pool) ?? 0;
    if (pending > 0) {
      // A healthy sibling read keeps its generation until it settles or its own
      // deadline fires; either path re-enters here. Only a generation whose every
      // in-flight read has timed out is ended.
      if (pending > (this.readExpired.get(pool) ?? 0)) return;
      if (!this.readReclaimTimers.has(pool as object)) {
        const timer = setTimeout(
          () => this.reclaimReadPool(pool, context, stage),
          this.readReclaimMs
        );
        // A pending reclaim must never keep a CLI or test process alive.
        (timer as { unref?: () => void }).unref?.();
        this.readReclaimTimers.set(pool as object, timer);
      }
      return;
    }
    this.clearReadReclaimTimer(pool);
    const draining = Promise.resolve()
      // All native results arrived. Closing idle sockets cannot abandon SQL.
      .then(() => pool.end({ timeout: 0 }))
      .then(() => {
        this.readPools.delete(pool);
        this.readPending.delete(pool);
        this.readExpired.delete(pool);
        this.logStage("info", context, "read_pool.drain", "complete", {
          failedStage: stage,
        });
      })
      .catch((error) => {
        // Unknown shutdown retains its generation slot; never grow without bound.
        this.logStage("error", context, "read_pool.drain", "error", {
          ...errorFields(error),
          failedStage: stage,
        });
      });
    this.drainingReadPools.set(pool as object, draining);
  }

  private clearReadReclaimTimer(pool: Sql): void {
    const timer = this.readReclaimTimers.get(pool as object);
    if (timer) clearTimeout(timer);
    this.readReclaimTimers.delete(pool as object);
  }

  /**
   * End a retired reader generation whose query never returned, or whose
   * transport failed (bug.0115). `end({ timeout: 0 })` terminates its sockets
   * and rejects the hung query; Doltgres ends an ended session (the writer
   * fencing premise). The slot is freed only once `end` settles, so live
   * generations never exceed the reader budget.
   */
  private reclaimReadPool(
    pool: Sql,
    context: OperationContext,
    stage: string
  ): void {
    if (
      this.reclaimedReadPools.has(pool as object) ||
      this.drainingReadPools.has(pool as object)
    )
      return;
    this.clearReadReclaimTimer(pool);
    this.reclaimedReadPools.add(pool as object);
    this.readReclaims.push(Date.now());
    const retiredAt = this.readRetiredAt.get(pool as object) ?? Date.now();
    const nativeState = this.unknownReadPools.has(pool as object)
      ? "unknown"
      : "pending";
    const reclaiming = Promise.resolve()
      .then(() => pool.end({ timeout: 0 }))
      .then(() => {
        this.readPools.delete(pool);
        this.readPending.delete(pool);
        this.readExpired.delete(pool);
        this.readWaiters.delete(pool);
        this.logger.warn(
          {
            event: "adapter.work_items.read_pool_reclaimed",
            component: "doltgres-work-items",
            operationId: context.operationId,
            operation: context.operation,
            failedStage: stage,
            nativeState,
            heldMs: Date.now() - retiredAt,
          },
          "work_items ended a held reader generation"
        );
      })
      .catch((error) => {
        // An end that fails keeps its slot: the budget is never exceeded.
        this.logStage("error", context, "read_pool.reclaim", "error", {
          ...errorFields(error),
          failedStage: stage,
          nativeState,
        });
      });
    this.drainingReadPools.set(pool as object, reclaiming);
  }

  private readWidth(pool: Sql): number {
    const width = pool.options?.max;
    return typeof width === "number" && Number.isInteger(width) && width > 0
      ? width
      : 1;
  }

  private async enterReaderQueue(pool: Sql, deadline: number): Promise<void> {
    if (this.retiredReadPools.has(pool as object))
      throw new WorkItemsCapacityError("pending");
    if ((this.readPending.get(pool) ?? 0) < this.readWidth(pool)) {
      this.readPending.set(pool, (this.readPending.get(pool) ?? 0) + 1);
      return;
    }
    const waiters = this.readWaiters.get(pool) ?? [];
    if (waiters.length >= 32) throw new WorkItemsCapacityError("pending");
    this.readWaiters.set(pool, waiters);
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const waiter: ReadWaiter = {
        deadline,
        start: () => {
          clearTimeout(timer);
          this.readPending.set(pool, (this.readPending.get(pool) ?? 0) + 1);
          resolve();
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      waiters.push(waiter);
      timer = setTimeout(
        () => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          waiter.reject(
            new WorkItemsBusyError(
              "Work-item read deadline elapsed before native dispatch",
              "read_timeout"
            )
          );
        },
        Math.max(1, deadline - Date.now())
      );
    });
  }

  private releaseReaderPermit(
    pool: Sql,
    context: OperationContext,
    stage: string
  ): void {
    // A reclaimed generation already left the budget; its late release changes nothing.
    if (this.reclaimedReadPools.has(pool as object)) return;
    this.readPending.set(
      pool,
      Math.max(0, (this.readPending.get(pool) ?? 1) - 1)
    );
    if (
      this.retiredReadPools.has(pool as object) ||
      this.unknownReadPools.has(pool as object)
    ) {
      this.retireReadPool(pool, context, stage);
      return;
    }
    const waiters = this.readWaiters.get(pool) ?? [];
    while (
      waiters.length &&
      (this.readPending.get(pool) ?? 0) < this.readWidth(pool)
    ) {
      const waiter = waiters.shift();
      if (!waiter) break;
      if (Date.now() >= waiter.deadline)
        waiter.reject(
          new WorkItemsBusyError(
            "Work-item read deadline elapsed before native dispatch",
            "read_timeout"
          )
        );
      else waiter.start();
    }
    if (!waiters.length) this.readWaiters.delete(pool);
  }

  private async executeReadQuery(
    pool: Sql,
    context: OperationContext,
    query: string,
    deadline: number = Date.now() + this.queryTimeoutMs
  ): Promise<ReadonlyArray<Record<string, unknown>>> {
    const stage = queryStage(query);
    const startedAt = Date.now();
    if (startedAt >= deadline)
      throw new WorkItemsBusyError(
        "Work-item read deadline elapsed before native dispatch",
        "read_timeout"
      );
    let timer: ReturnType<typeof setTimeout> | undefined;
    await this.enterReaderQueue(pool, deadline);
    let nativeStarted = false;
    let expired = false;
    const native = Promise.resolve().then(() => {
      if (Date.now() >= deadline || this.retiredReadPools.has(pool as object))
        throw new WorkItemsCapacityError("pending");
      nativeStarted = true;
      return pool.unsafe(query);
    });
    const settled = native
      .then(
        (rows) => rows,
        (error: unknown) => {
          // A reclaimed generation's own CONNECTION_DESTROYED is expected, not unknown.
          if (
            nativeStarted &&
            !isServerSqlError(error) &&
            !this.reclaimedReadPools.has(pool as object)
          )
            this.unknownReadPools.add(pool as object);
          throw error;
        }
      )
      .finally(() => {
        if (expired && !this.reclaimedReadPools.has(pool as object))
          this.readExpired.set(
            pool,
            Math.max(0, (this.readExpired.get(pool) ?? 1) - 1)
          );
        this.releaseReaderPermit(pool, context, stage);
      });
    try {
      return await Promise.race([
        settled.then(
          (rows) => rows as ReadonlyArray<Record<string, unknown>>
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => {
              expired = true;
              if (!this.reclaimedReadPools.has(pool as object))
                this.readExpired.set(pool, (this.readExpired.get(pool) ?? 0) + 1);
              this.retireReadPool(pool, context, stage);
              reject(
                new WorkItemsBusyError(
                  `Work-item read timed out during ${stage}; retry shortly`,
                  "read_timeout"
                )
              );
            },
            Math.max(1, deadline - Date.now())
          );
        })
      ]);
    } catch (error) {
      if (this.unknownReadPools.has(pool as object))
        this.retireReadPool(pool, context, stage);
      this.logStage("error", context, stage, "error", {
        ...errorFields(error),
        durationMs: Date.now() - startedAt
      });
      if (isConnectionTerminal(error))
        throw new WorkItemsBusyError(
          `Work-item reader connection ended during ${stage}; retry shortly`,
          "read_connection_lost"
        );
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private resolveReadPool(): Sql {
    if (this.readClient) return this.readClient;
    if (this.readPools.size >= 2)
      throw new WorkItemsCapacityError(
        [...this.readPools].some((pool) =>
          this.unknownReadPools.has(pool as object)
        )
          ? "unknown"
          : "pending"
      );
    if (!this.recreateReadClient) {
      throw new WorkItemsBusyError(
        "Work-item read lane requires a fresh connection; retry shortly",
        "read_connection_lost"
      );
    }
    if (this.readReclaimBackoffUntil(Date.now()) > Date.now())
      throw new WorkItemsBusyError(
        "Work-item read lane is backing off after repeated reclaims; retry shortly",
        "read_connection_lost"
      );
    try {
      this.readClient = this.recreateReadClient();
      this.validateReadPool(this.readClient);
    } catch (error) {
      const candidate = this.readClient;
      this.readClient = undefined;
      if (
        candidate &&
        candidate !== this.sql &&
        typeof candidate.unsafe === "function" &&
        !this.readPools.has(candidate) &&
        !this.retiredReadPools.has(candidate as object)
      ) {
        this.readPools.add(candidate);
        this.retireReadPool(
          candidate,
          { operationId: randomUUID(), operation: "configure reader" },
          "reader.configuration"
        );
      }
      this.logger.warn(
        {
          event: "adapter.work_items.read_pool_derive_failed",
          ...errorFields(error),
        },
        "work_items could not rebuild its dedicated read pool"
      );
      throw new WorkItemsBusyError(
        "Work-item read lane could not reconnect; retry shortly",
        "read_connection_lost"
      );
    }
    this.logger.info(
      { event: "adapter.work_items.read_pool_derived" },
      "work_items derived a dedicated read pool from recreateClient"
    );
    return this.readClient;
  }

  private async readOnCleanMain<T>(
    fn: (conn: WorkItemConnection) => Promise<T>
  ): Promise<T> {
    const readPool = this.resolveReadPool();
    const context = { operationId: randomUUID(), operation: "read work items" };
    // POOL_SAFETY: the native timeout (and the pool retirement it triggers) is
    // always queryTimeoutMs. A caller deadline only gates admission of further
    // batches (see listProjected); it never shortens a native query.
    const deadline = Date.now() + this.queryTimeoutMs;
    // No reserve, checkout, advisory lock, reconciliation or writer-pool call.
    return fn({
      pool: readPool,
      context,
      unsafe: (query) =>
        this.executeReadQuery(readPool, context, query, deadline)
    });
  }

  private async getWith(conn: WorkItemConnection, id: WorkItemId) {
    const rows = await conn.unsafe(
      `SELECT * FROM work_items WHERE id = ${escapeValue(id as string)} LIMIT 1`
    );
    return rows.length > 0 ? (rows[0] as Record<string, unknown>) : undefined;
  }

  async get(id: WorkItemId): Promise<WorkItem | null> {
    return this.readOnCleanMain(async (conn) => {
      const row = await this.getWith(conn, id);
      return row ? rowToWorkItem(row) : null;
    });
  }

  /**
   * Versions of one item, newest first (task.0052). Reads Dolt's per-table diff
   * history joined to the commit log; the reason is the commit's `Reason:` line.
   */
  async history(id: WorkItemId): Promise<HistoryEntry[]> {
    return this.readOnCleanMain(async (conn) => {
      const rows = (await conn.unsafe(
        `SELECT d.to_commit, d.to_commit_date, d.diff_type, l.message, l.committer, d.* FROM dolt_diff_work_items d JOIN dolt_log l ON l.commit_hash = d.to_commit WHERE d.to_id = ${escapeValue(id as string)} AND d.to_commit <> 'WORKING' ORDER BY d.to_commit_date DESC, d.to_commit DESC LIMIT ${HISTORY_READ_ROWS}`
      )) as unknown as HistoryDiffRow[];
      return this.shapeItemHistory(rows);
    });
  }

  /**
   * One page of versions, newest first (story.0058, hub change-history-design). Rows order by `(to_commit_date, to_commit)`;
   * a `cursor` selects rows strictly older than that commit's own diff row, so equal dates neither skip nor repeat. Reads
   * the raw surplus, shapes it, then takes `limit`. A cursor that names no version of this item throws
   * `HistoryCursorUnknownError`.
   */
  async historyPage(
    id: WorkItemId,
    options: { readonly cursor?: string | undefined; readonly limit: number }
  ): Promise<HistoryPage> {
    const itemId = escapeValue(id as string);
    const limit = Math.max(1, Math.min(HISTORY_READ_ROWS, Math.trunc(options.limit)));
    return this.readOnCleanMain(async (conn) => {
      let older = "";
      if (options.cursor !== undefined) {
        const cursor = escapeValue(options.cursor);
        const known = (await conn.unsafe(
          `SELECT to_commit FROM dolt_diff_work_items WHERE to_id = ${itemId} AND to_commit = ${cursor} LIMIT 1`
        )) as ReadonlyArray<Record<string, unknown>>;
        if (!known[0]) throw new HistoryCursorUnknownError(options.cursor);
        const at = `(SELECT c.to_commit_date FROM dolt_diff_work_items c WHERE c.to_id = ${itemId} AND c.to_commit = ${cursor} LIMIT 1)`;
        older = ` AND (d.to_commit_date < ${at} OR (d.to_commit_date = ${at} AND d.to_commit < ${cursor}))`;
      }
      const rows = (await conn.unsafe(
        `SELECT d.to_commit, d.to_commit_date, d.diff_type, l.message, l.committer, d.* FROM dolt_diff_work_items d JOIN dolt_log l ON l.commit_hash = d.to_commit WHERE d.to_id = ${itemId} AND d.to_commit <> 'WORKING'${older} ORDER BY d.to_commit_date DESC, d.to_commit DESC LIMIT ${HISTORY_READ_ROWS}`
      )) as unknown as HistoryDiffRow[];
      return cutHistoryPage(this.shapeItemHistory(rows), rows, HISTORY_READ_ROWS, limit);
    });
  }

  private shapeItemHistory(rows: readonly HistoryDiffRow[]): HistoryEntry[] {
    return shapeHistory(rows, {
      ignored: HISTORY_IGNORED_COLUMNS,
      version: (row) => String(row.to_revision ?? ""),
      reasonAndActor: (row) => parseWorkItemCommitMessage(row.message),
    });
  }

  /**
   * Insert-only review and validation artifacts (task.0028). A write is one INSERT on an operation
   * branch, committed with the item id, the actor and a reason, then merged to main under the writer
   * lock, the same path a patch takes. There is no update and no delete.
   */
  readonly artifacts: WorkItemArtifactStore = {
    insert: (row) => this.insertArtifact(row),
    list: (itemId) => this.listArtifacts(itemId),
    latest: (itemId) => this.latestArtifacts(itemId),
    refs: (itemId, options) => this.artifactRefs(itemId, options),
    get: (itemId, artifactId) => this.getArtifact(itemId, artifactId),
  };

  /** Refs order, highest `seq` first, `seq` below `before` when given, at most `limit` rows (bounded at one list). */
  private async artifactRefs(
    itemId: string,
    options: { readonly before?: number; readonly limit: number }
  ): Promise<readonly WorkItemArtifact[]> {
    const limit = Math.max(1, Math.min(ARTIFACTS_LIST_MAX, Math.trunc(options.limit)));
    const before =
      options.before !== undefined && Number.isSafeInteger(options.before)
        ? ` AND seq < ${escapeValue(options.before)}`
        : "";
    return this.readOnCleanMain(async (conn) => {
      const rows = await conn.unsafe(
        `SELECT ${ARTIFACT_REF_COLUMNS} FROM ${ARTIFACT_TABLE} WHERE item_id = ${escapeValue(itemId)}${before} ORDER BY seq DESC LIMIT ${limit}`
      );
      return rows.map(rowToArtifact);
    });
  }

  /** One artifact in full, only when it belongs to `itemId`. */
  private async getArtifact(
    itemId: string,
    artifactId: string
  ): Promise<WorkItemArtifact | null> {
    return this.readOnCleanMain(async (conn) => {
      const rows = await conn.unsafe(
        `SELECT * FROM ${ARTIFACT_TABLE} WHERE item_id = ${escapeValue(itemId)} AND id = ${escapeValue(artifactId)} LIMIT 1`
      );
      return rows[0] ? rowToArtifact(rows[0] as Record<string, unknown>) : null;
    });
  }

  private async insertArtifact(
    input: NewWorkItemArtifact
  ): Promise<WorkItemArtifact> {
    const attribution = requireAttribution(input.attribution);
    const principal = attribution.actor;
    if (!(ARTIFACT_KINDS as readonly string[]).includes(input.kind)) {
      throw new Error(`Unknown artifact kind: ${String(input.kind)}`);
    }
    const id = `wia-${randomUUID()}`;
    const itemId = String(input.itemId);
    const reason = normalizeChangeReason(
      `Record ${input.kind} artifact with verdict ${input.verdict}`
    );
    // Read in the preflight: under the writer lock, on main, before any branch exists.
    let itemRevision = 0;
    let seq = 0;
    return this.mutate<WorkItemArtifact>(
      `artifact ${itemId}`,
      principal,
      async (conn) => {
        const rows = await conn.unsafe(
          `INSERT INTO ${ARTIFACT_TABLE} (id, item_id, seq, item_revision, kind, subject, verdict, "rows", note, body, url, author, run_id, run_kind) VALUES (${escapeValue(id)}, ${escapeValue(itemId)}, ${escapeValue(seq)}, ${escapeValue(itemRevision)}, ${escapeValue(input.kind)}, ${escapeValue(input.subject)}, ${escapeValue(input.verdict)}, ${escapeValue(input.rows ?? null)}, ${escapeValue(input.note ?? null)}, ${escapeValue(input.body ?? null)}, ${escapeValue(input.url ?? null)}, ${escapeValue(principal)}, ${escapeValue(attribution.run?.id ?? null)}, ${escapeValue(attribution.run?.kind ?? null)}) RETURNING *`
        );
        const row = rows[0] as Record<string, unknown> | undefined;
        if (!row) throw new Error("INSERT returned no artifact row");
        return rowToArtifact(row);
      },
      {
        proof: {
          verb: "artifact",
          ...attributionProof(attribution),
          itemId,
          artifactId: id,
          reason,
        },
        // ITEM_REVISION_IS_STAMPED and SEQ_ORDERS_ARTIFACTS: both read here, inside the writer lock and
        // before the branch is cut, so no patch or artifact can land between these reads and the insert's
        // commit, and a missing item is a clean admission failure (lock released, nothing written, no branch
        // to recover). The unique (item_id, seq) index is the backstop.
        preflight: async (conn, proof) => {
          const item = (await conn.unsafe(
            `SELECT revision FROM work_items WHERE id = ${escapeValue(itemId)} LIMIT 1`
          )) as ReadonlyArray<Record<string, unknown>>;
          if (!item[0]) throw new Error(`Work item not found: ${itemId}`);
          const next = (await conn.unsafe(
            `SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM ${ARTIFACT_TABLE} WHERE item_id = ${escapeValue(itemId)}`
          )) as ReadonlyArray<Record<string, unknown>>;
          seq = Number(next[0]?.next_seq);
          if (!Number.isInteger(seq) || seq < 1)
            throw new Error(`Artifact sequence for ${itemId} is not a positive integer`);
          itemRevision = Number(item[0].revision ?? 0);
          proof.artifactSeq = seq;
        },
      }
    );
  }

  /** Highest `seq` first, at most `ARTIFACTS_LIST_MAX`. */
  private async listArtifacts(
    itemId: string
  ): Promise<readonly WorkItemArtifact[]> {
    return this.readOnCleanMain(async (conn) => {
      const rows = await conn.unsafe(
        `SELECT * FROM ${ARTIFACT_TABLE} WHERE item_id = ${escapeValue(itemId)} ORDER BY seq DESC LIMIT ${ARTIFACTS_LIST_MAX}`
      );
      return rows.map(rowToArtifact);
    });
  }

  /** The highest-seq artifact of each kind, in ONE query (at most one row per kind, so at most four), without `body`. */
  private async latestArtifacts(
    itemId: string
  ): Promise<readonly WorkItemArtifact[]> {
    return this.readOnCleanMain((conn) => this.latestArtifactsWith(conn, itemId));
  }

  /** The same read on any connection; the move gate calls it inside the writer lock. */
  private async latestArtifactsWith(
    conn: WorkItemConnection,
    itemId: string
  ): Promise<readonly WorkItemArtifact[]> {
    const branches = ARTIFACT_KINDS.map(
      (kind) =>
        `(SELECT ${ARTIFACT_SUMMARY_COLUMNS} FROM ${ARTIFACT_TABLE} WHERE item_id = ${escapeValue(itemId)} AND kind = ${escapeValue(kind)} ORDER BY seq DESC LIMIT 1)`
    );
    const rows = await conn.unsafe(
      `WITH latest AS (${branches.join(" UNION ALL ")}) SELECT * FROM latest ORDER BY seq DESC`
    );
    return rows.map(rowToArtifact);
  }

  async list(query: WorkQuery = {}) {
    return this.listProjected(query, false) as Promise<{ items: WorkItem[]; nextCursor?: string; pageInfo: { endCursor: string | null; hasMore: boolean; rowsScanned: number } }>;
  }

  /** One summary page, clamped to `WORK_SUMMARY_PAGE_MAX` rows (task.0055). */
  async listSummaries(query: WorkQuery = {}, options: WorkSummaryReadOptions = {}) {
    return this.listProjected(query, true, options) as Promise<{ items: WorkItemSummary[]; nextCursor?: string; pageInfo: { endCursor: string | null; hasMore: boolean; rowsScanned: number } }>;
  }

  /**
   * The native read plan one summary/list page is built from: filters, order,
   * the derived sort key, the page SQL and the cursor codec. `listProjected`
   * and `listBoardColumns` share it, so a column read by the composed board
   * query issues exactly the cursor `/summaries?statuses=<status>` accepts.
   */
  private listPlan(query: WorkQuery, summary: boolean) {
    if (
      (query.rankMin !== undefined && !Number.isFinite(query.rankMin)) ||
      (query.rankMax !== undefined && !Number.isFinite(query.rankMax)) ||
      (query.rankMin !== undefined &&
        query.rankMax !== undefined &&
        query.rankMin > query.rankMax)
    )
      throw new Error("invalid rank range");
    const order = normalizeWorkItemOrder(query);
    const conditions: string[] = [];
    const rankConditions: string[] = [];
    const rankSql = this.rankPolicy.toSql();
    const rankExpression = order.sortBy === "rankScore" ? "__sort_value" : `(${rankSql})`;
    if (query.ids?.length) {
      conditions.push(
        `id IN (${query.ids.map((id) => escapeValue(id as string)).join(", ")})`
      );
    }
    if (query.types?.length) {
      conditions.push(`type IN (${query.types.map(escapeValue).join(", ")})`);
    }
    if (query.statuses?.length) {
      conditions.push(
        `status IN (${query.statuses.map(escapeValue).join(", ")})`
      );
    }
    if (query.actor && query.actor !== "either") conditions.push("FALSE");
    if (query.projectId) {
      conditions.push(`project_id = ${escapeValue(query.projectId as string)}`);
    }
    if (query.projectIds?.length)
      conditions.push(
        `project_id IN (${query.projectIds.map(escapeValue).join(", ")})`
      );
    if (query.rankMin !== undefined)
      rankConditions.push(`${rankExpression} >= ${Number(query.rankMin)}`);
    if (query.rankMax !== undefined)
      rankConditions.push(`${rankExpression} <= ${Number(query.rankMax)}`);
    if (query.node) {
      const nodes = Array.isArray(query.node) ? query.node : [query.node];
      if (nodes.length) conditions.push(`node IN (${nodes.map(escapeValue).join(", ")})`);
    }
    if (query.labels?.length) {
      // Doltgres has no `jsonb_array_elements_text`, so match against the
      // serialized array text. A label is a JSON element `"<label>"`; the quotes
      // delimit elements, so `%"<label>"%` is an exact any-of element match.
      conditions.push(
        `(${query.labels
          .map(
            (label) =>
              `CAST(labels AS TEXT) LIKE ${escapeValue(`%"${label}"%`)}`
          )
          .join(" OR ")})`
      );
    }
    if (query.labelPrefix) {
      // `"<prefix>` (opening quote, no closing) matches only elements whose text
      // starts with the prefix — elements are quote-delimited in the array text.
      conditions.push(
        `CAST(labels AS TEXT) LIKE ${escapeValue(`%"${query.labelPrefix}%`)}`
      );
    }
    if (query.scored !== undefined) {
      // Scored == final evaluated rankScore is non-NULL and finite under the active policy.
      rankConditions.push(
        `${rankExpression} IS ${query.scored ? "NOT NULL" : "NULL"}`
      );
    }
    if (order.sortBy !== "rankScore") conditions.push(...rankConditions);
    const textNeedle = query.text?.toLowerCase();
    const initialCursor = query.cursor
      ? decodeCursor(query.cursor, order, queryIdentity(query), this.rankPolicy.hash)
      : undefined;
    const keyExpression =
      order.sortBy === "rankScore"
        ? rankSql
        : {
            priority: "priority",
            rank: "rank",
            type: "type",
            status: "status",
            projectId: "project_id",
            estimate: "estimate",
            // NOW() retains hidden nanoseconds, but native timestamp text I/O
            // exposes microseconds. Use that same precision for ordering and
            // seeking, so the projected cursor can roundtrip the boundary.
            createdAt: "date_trunc('microseconds', created_at)",
            updatedAt: "date_trunc('microseconds', updated_at)"
          }[order.sortBy];
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const columns = summary
      ? `id, title, type, status, priority, scores, project_id, estimate, labels, moves, created_at, updated_at${textNeedle ? ", summary" : ""}`
      : "work_items.*";
    const nativeCursor = (row: Record<string, unknown>): WorkItemCursor => ({
      v: 3,
      policyHash: this.rankPolicy.hash,
      filter: queryIdentity(query),
      ...order,
      key: row.__sort_key === null ? null : String(row.__sort_key),
      id: String(row.id)
    });
    const seek = (cursor: WorkItemCursor | undefined) => {
      if (!cursor) return "";
      const afterId = `id > ${escapeValue(cursor.id)}`;
      if (cursor.key === null)
        return `__sort_value IS NULL AND ${afterId}`;
      const nativeType =
        order.sortBy === "createdAt" || order.sortBy === "updatedAt"
          ? "TIMESTAMP WITH TIME ZONE"
          : ["type", "status", "projectId"].includes(order.sortBy)
            ? "TEXT"
            : "DOUBLE PRECISION";
      const key = `CAST(${escapeValue(cursor.key)} AS ${nativeType})`;
      return `__sort_value IS NULL OR __sort_value ${order.sortDirection === "asc" ? ">" : "<"} ${key} OR (__sort_value = ${key} AND ${afterId})`;
    };
    const baseOuter = order.sortBy === "rankScore" ? [...rankConditions] : [];
    /** One ordered page: derived key, outer rank/seek predicates, NULL-last order, bounded. */
    const pageSql = (outerConditions: readonly string[], limit: number, extraSelect = "") => {
      const outerWhere = outerConditions.length
        ? `WHERE ${outerConditions.map((condition) => `(${condition})`).join(" AND ")}`
        : "";
      return `SELECT ordered.*, CAST(__sort_value AS TEXT) AS __sort_key${extraSelect} FROM (SELECT ${columns}, ${keyExpression} AS __sort_value FROM work_items ${where}) AS ordered ${outerWhere} ORDER BY CASE WHEN __sort_value IS NULL THEN 1 ELSE 0 END ASC, __sort_value ${order.sortDirection.toUpperCase()}, id ASC LIMIT ${limit}`;
    };
    /** The opaque cursor continuing after `row` (long project keys travel as a hash). */
    const encodeAfter = (row: Record<string, unknown>) => {
      const lastCursor = nativeCursor(row);
      return encodeCursor(
        lastCursor.sortBy === "projectId" && lastCursor.key !== null
          ? { ...lastCursor, key: null, keyRef: createHash("sha256").update(lastCursor.key).digest("hex") }
          : lastCursor
      );
    };
    return { order, textNeedle, initialCursor, nativeCursor, seek, baseOuter, pageSql, encodeAfter };
  }

  /**
   * First page of every visible status column in ONE native read (task.0055):
   * a CTE of bracketed per-status branches, each the exact page SQL its column's
   * `listSummaries({ ...query, statuses: [status], limit: perColumn })` would
   * issue, joined by UNION ALL. One reader slot and one native deadline for
   * the whole board. Text search is not composed (its scan is capped per
   * request), so a text query throws; callers use the per-column path.
   */
  async listBoardColumns(
    query: WorkQuery,
    statuses: readonly string[],
    perColumn: number,
    options: { readonly signal?: AbortSignal } = {}
  ): Promise<WorkBoardColumnPages> {
    if (query.text) throw new Error("listBoardColumns does not compose text search");
    const visible = [...new Set(statuses)];
    if (!visible.length) return { columns: [], queryCount: 0 };
    options.signal?.throwIfAborted();
    const limit = Math.min(Math.max(Math.trunc(perColumn), 1), WORK_SUMMARY_PAGE_MAX);
    const { cursor: _cursor, ...rest } = query;
    const plans = visible.map((status) =>
      this.listPlan({ ...rest, statuses: [status as WorkItemStatus], limit }, true)
    );
    const branches = plans.map(
      (plan, index) => `(${plan.pageSql(plan.baseOuter, limit + 1, `, ${index} AS __board_column`)})`
    );
    const order = plans[0]?.order ?? normalizeWorkItemOrder(query);
    const rows = await this.readOnCleanMain((conn) =>
      conn.unsafe(
        `WITH board AS (${branches.join(" UNION ALL ")}) SELECT * FROM board ORDER BY __board_column ASC, CASE WHEN __sort_value IS NULL THEN 1 ELSE 0 END ASC, __sort_value ${order.sortDirection.toUpperCase()}, id ASC`
      )
    );
    const byColumn = visible.map(() => [] as Record<string, unknown>[]);
    for (const row of rows) byColumn[Number(row.__board_column)]?.push(row);
    return {
      queryCount: 1,
      columns: visible.map((status, index) => {
        const columnRows = byColumn[index] ?? [];
        const pageRows = columnRows.slice(0, limit);
        const hasMore = columnRows.length > limit;
        const last = pageRows[pageRows.length - 1];
        const endCursor = hasMore && last ? (plans[index]?.encodeAfter(last) ?? null) : null;
        return {
          status,
          items: pageRows.map((row) => rowToSummary(row, this.rankPolicy)),
          pageInfo: { endCursor, hasMore, rowsScanned: columnRows.length }
        };
      })
    };
  }

  private async listProjected(query: WorkQuery, summary: boolean, options: WorkSummaryReadOptions = {}) {
    const { order, textNeedle, initialCursor, nativeCursor, seek, baseOuter, pageSql, encodeAfter } =
      this.listPlan(query, summary);
    // Summary pages are bounded by the shared contract; full items keep the agent API's 500.
    const limit = Math.min(
      Math.max(query.limit ?? 100, 1),
      summary ? WORK_SUMMARY_PAGE_MAX : 500
    );
    const requestedScan = Number(options.maxScanRows);
    const maxScanRows = Number.isFinite(requestedScan)
      ? Math.max(1, Math.min(WORK_TEXT_SCAN_MAX_ROWS, Math.trunc(requestedScan)))
      : WORK_TEXT_SCAN_MAX_ROWS;
    // Admission only: once the caller's deadline has passed, no further batch
    // is issued and the page returns its matches with a continuation.
    const admissionClosed = () =>
      options.deadline !== undefined && Date.now() >= options.deadline;
    // Text filtering happens after native ordering. Decouple its scan window
    // from the response size to avoid re-ranking the backlog for every pagelet,
    // and cap the rows one request scans (TEXT_SCAN_BOUNDED).
    const batchLimit = (scanned: number) =>
      textNeedle
        ? Math.min(TEXT_SCAN_BATCH_ROWS, maxScanRows - scanned)
        : limit + 1;
    // Structural filters → derived native key → seek/order → bounded batch.
    // Text folding stays in JS because native LOWER on cold TEXT can panic.
    // Every batch shares readOnCleanMain's ONE deadline and captured pool.
    type Row = Record<string, unknown>;
    const scan = await this.readOnCleanMain(async (conn): Promise<{
      matches: Row[];
      /** Rows read from the store for this page. */
      scanned: number;
      /** Set when the scan cap stopped the read; the page continues after it. */
      scannedThrough?: Row;
    }> => {
      const matches: Row[] = [];
      let scanned = 0;
      let cursor = initialCursor;
      if (cursor?.keyRef) {
        const rows = await conn.unsafe(`SELECT project_id FROM work_items WHERE id = ${escapeValue(cursor.id)} LIMIT 1`);
        const key = rows[0]?.project_id;
        if (typeof key !== "string" || createHash("sha256").update(key).digest("hex") !== cursor.keyRef) throw new InvalidCursorError();
        const { keyRef: _keyRef, ...resolved } = cursor;
        cursor = { ...resolved, key };
      }
      while (true) {
        options.signal?.throwIfAborted();
        const scanLimit = batchLimit(scanned);
        const outerConditions = [...baseOuter];
        const seekCondition = seek(cursor);
        if (seekCondition) outerConditions.push(seekCondition);
        const rows = await conn.unsafe(pageSql(outerConditions, scanLimit));
        scanned += rows.length;
        for (const row of rows) {
          if (
            !textNeedle ||
            [row.id, row.title, row.summary, ...jsonArrayOf<string>(row.labels)].some((value) =>
              String(value ?? "")
                .toLowerCase()
                .includes(textNeedle)
            )
          )
            matches.push(row);
          // A full page continues after its last RETURNED match, never after
          // the last scanned row, so no unreturned match is skipped.
          if (matches.length > limit) return { matches, scanned };
        }
        if (!textNeedle || rows.length < scanLimit) return { matches, scanned };
        const last = rows[rows.length - 1];
        if (!last) return { matches, scanned };
        // TEXT_SCAN_BOUNDED: at the row budget, or once the caller's deadline
        // closes admission, hand back every match so far (at most `limit`) and
        // a continuation at the last SCANNED row. Never throw for the budget.
        if (scanned >= maxScanRows || admissionClosed())
          return { matches, scanned, scannedThrough: last };
        cursor = nativeCursor(last);
      }
    });
    const matchedRows = scan.matches;
    // A capped scan returns at most `limit` matches, all of them on this page.
    const scanTruncated = scan.scannedThrough !== undefined;
    const hasMore = matchedRows.length > limit || scanTruncated;
    const pageRows = matchedRows.slice(0, limit);
    const items = summary
      ? pageRows.map((row) => rowToSummary(row, this.rankPolicy))
      : pageRows.map(rowToWorkItem);
    const last = scanTruncated ? scan.scannedThrough : pageRows[pageRows.length - 1];
    const endCursor = hasMore && last ? encodeAfter(last) : null;
    return {
      items,
      pageInfo: { endCursor, hasMore, rowsScanned: scan.scanned },
      ...(endCursor && { nextCursor: endCursor })
    };
  }

  async create(
    input: WorkItemsCreateInput,
    attribution: WriteAttribution
  ): Promise<WorkItem> {
    const attributed = requireAttribution(attribution);
    const principal = attributed.actor;
    // CREATE_IS_TRIAGE_ONLY (task.0122): a new item enters at needs_triage.
    if (input.status !== undefined && input.status !== "needs_triage") {
      throw new WorkItemGateUnmetError(
        input.id ? String(input.id) : `${input.type} (new)`,
        "create",
        input.status,
        "path"
      );
    }
    const quotedFields = findHumanQuoteViolationsOnCreate({
      title: input.title,
      summary: input.summary,
      outcome: input.outcome,
    });
    if (quotedFields.length > 0) {
      throw new WorkItemHumanQuoteForbiddenError(quotedFields);
    }
    const scores =
      input.scores === undefined
        ? undefined
        : (validScores(input.scores) ?? undefined);
    // Moves are checked and baselined once, before any lock: a create has no row to replace.
    const declared = this.requireMoves(input.moves);
    const moves =
      declared === undefined
        ? undefined
        : await this.pinMoveEntries(undefined, declared);
    const createOnce = (allocatedId?: string) =>
      this.mutate(
        "create work item",
        principal,
        async (conn, proof) => {
          const insert = async (allocatedId: string) => {
            const columns = [
              "id",
              "type",
              "title",
              "status",
              "node",
              "created_by_principal_id",
            ];
            const values = [
              escapeValue(allocatedId),
              escapeValue(input.type),
              escapeValue(input.title),
              escapeValue(input.status ?? "needs_triage"),
              escapeValue(input.node ?? "shared"),
              escapeValue(principal),
            ];
            const add = (column: string, value: unknown) => {
              if (value === undefined) return;
              columns.push(column);
              values.push(escapeValue(value));
            };
            add("summary", input.summary);
            add("outcome", input.outcome);
            add("project_id", input.projectId);
            add("parent_id", input.parentId);
            add("priority", input.priority);
            add("rank", input.rank);
            add("estimate", input.estimate);
            add("scores", scores);
            add("moves", moves);
            add("assignees", input.assignees);
            add("labels", input.labels);
            add("spec_refs", input.specRefs);
            const rows = await conn.unsafe(
              `INSERT INTO work_items (${columns.join(", ")}) VALUES (${values.join(", ")}) RETURNING *`
            );
            const row = rows[0] as Record<string, unknown> | undefined;
            if (!row) throw new Error("INSERT returned no row");
            proof.itemId = allocatedId;
            proof.afterRow = row;
            return rowToWorkItem(row);
          };

          if (allocatedId) return insert(allocatedId);

          const idRows = await conn.unsafe(
            `SELECT id FROM work_items WHERE type = ${escapeValue(input.type)}`
          );
          let maxSuffix = this.idFloor - 1;
          for (const row of idRows as ReadonlyArray<Record<string, unknown>>) {
            const suffix = parseSuffix(String(row.id), input.type);
            if (suffix !== null && suffix > maxSuffix) maxSuffix = suffix;
          }
          const nextId = `${input.type}.${String(maxSuffix + 1).padStart(4, "0")}`;
          try {
            return await insert(nextId);
          } catch (error) {
            if (isDuplicateError(error)) {
              throw new WorkItemAlreadyExistsError(nextId);
            }
            throw error;
          }
        },
        {
          proof: { verb: "create", ...attributionProof(attributed) },
        }
      );

    if (input.id) {
      const requested = String(input.id);
      if (!requested.startsWith(`${input.type}.`)) {
        throw new Error(
          `Provided id '${requested}' does not match type '${input.type}'`
        );
      }
      try {
        return await createOnce(requested);
      } catch (error) {
        if (isDuplicateError(error)) {
          throw new WorkItemAlreadyExistsError(requested);
        }
        throw error;
      }
    }

    let lastCollisionId = `${input.type}.${this.idFloor}`;
    for (let attempt = 0; attempt < AUTO_ID_RETRIES; attempt += 1) {
      try {
        return await createOnce();
      } catch (error) {
        if (!isDuplicateError(error)) throw error;
        const match = /work item id '([^']+)'/.exec(
          error instanceof Error ? error.message : ""
        );
        if (match?.[1]) lastCollisionId = match[1];
      }
    }
    throw new WorkItemAlreadyExistsError(lastCollisionId);
  }

  /**
   * AUTHORITY_IS_NOT_KIND (bug.0019): `created_by_principal_id` is attribution
   * data, never a gate. Who may patch is decided once, before the store is
   * reached, by the one `authorize()` check every door runs (scope
   * `work_item:transition` on `work.items.patch` and on the guarded tool). A
   * re-registered agent is a NEW principal for the SAME actor; creator-equality
   * gating turned that churn into a data lockout (live, 2026-11-10). The column
   * stays immutable (`IMMUTABLE_COLUMNS`) so attribution is kept.
   */
  async patch(
    input: WorkItemsPatchInput,
    attribution: WriteAttribution
  ): Promise<WorkItem> {
    const attributed = requireAttribution(attribution);
    const principal = attributed.actor;
    const id = input.id as string;
    const expectedRevision = parseExpectedRevision(input.expectedRevision);
    const reason = normalizeChangeReason(input.reason);
    const cites = this.requireCites(input.cites);
    const set: WorkItemsPatchSet =
      input.set.scores === undefined
        ? input.set
        : {
            ...input.set,
            scores: validScores(input.set.scores),
          };
    const moves = this.requireMoves(set.moves);
    const clauses: string[] = [];
    const setKeys: (keyof WorkItemsPatchSet)[] = [];
    for (const [key, column] of Object.entries(PATCH_COLUMNS) as [
      keyof WorkItemsPatchSet,
      string,
    ][]) {
      // `moves` is built inside the lock: its baselines depend on the row it replaces.
      if (key === "moves") continue;
      const value = set[key];
      if (value !== undefined) {
        clauses.push(`${column} = ${escapeValue(value)}`);
        setKeys.push(key);
      }
    }
    const patchValues: Record<string, unknown> = Object.fromEntries(
      setKeys.map((key) => [PATCH_COLUMNS[key], set[key]])
    );
    // The `moves` clause, set by the preflight once the baselines are pinned.
    let movesClause: string | undefined;
    const revisionConflict = (row: Record<string, unknown>) => {
      const currentRevision = Number(row.revision ?? 0);
      return expectedRevision !== undefined &&
        currentRevision !== expectedRevision
        ? new WorkItemRevisionConflictError(
            id,
            expectedRevision,
            currentRevision
          )
        : undefined;
    };
    if (!clauses.length && moves === undefined) {
      return this.readOnCleanMain(async (conn) => {
        const current = await this.getWith(conn, input.id);
        if (!current) throw new Error(`Work item not found: ${id}`);
        const conflict = revisionConflict(current);
        if (conflict) throw conflict;
        return rowToWorkItem(current);
      });
    }

    if (set.deployVerified !== undefined) {
      // The fleet cohort turns this into an explicit 400; until then it is loud, never silently dropped (task.0122).
      this.logger.warn(
        {
          event: "adapter.work_items.deploy_verified_write",
          workItemId: id,
          principal,
          deployVerified: set.deployVerified,
        },
        "work_items deploy_verified written; it is retired and never counts as validation"
      );
    }
    // PR facts are read BEFORE the writer lock (5 s timeout, 60 s cache per PR URL). A failed read is a 503 and nothing is written.
    const prefetched = await this.prefetchPrFacts(id, set);
    // Stamped inside the lock, once the row being replaced is read: a status change restamps `status_revision`.
    let statusRevisionClause: string | undefined;

    const where = [`id = ${escapeValue(id)}`];
    if (expectedRevision !== undefined) {
      where.push(`revision = ${escapeValue(expectedRevision)}`);
    }
    const result = await this.mutate<WorkItem | WorkItemRevisionConflictError>(
      `patch ${id}`,
      principal,
      async (conn, proof) => {
        if (movesClause) clauses.push(movesClause);
        if (statusRevisionClause) clauses.push(statusRevisionClause);
        clauses.push("revision = revision + 1", "updated_at = NOW()");
        const rows = await conn.unsafe(
          `UPDATE work_items SET ${clauses.join(", ")} WHERE ${where.join(" AND ")} RETURNING *`
        );
        const row = rows[0] as Record<string, unknown> | undefined;
        if (!row) {
          // CAS lost after preflight: a writer outside this lock moved the
          // revision. Returned, not thrown, so `shouldCommit` drops the empty
          // op branch with nothing committed.
          const current = await this.getWith(conn, input.id);
          const conflict = current ? revisionConflict(current) : undefined;
          if (conflict) return conflict;
          await this.throwMissingOrUnmatched(conn, input.id);
        }
        proof.afterRow = row as Record<string, unknown>;
        return rowToWorkItem(row as Record<string, unknown>);
      },
      {
        proof: {
          verb: "patch",
          ...attributionProof(attributed),
          itemId: id,
          expectedRevision,
          reason,
          patchValues,
        },
        preflight: async (conn, proof) => {
          const current = await this.getWith(conn, input.id);
          if (!current) throw new Error(`Work item not found: ${id}`);
          const conflict = revisionConflict(current);
          if (conflict) throw conflict;
          const quotedFields = findHumanQuoteViolationsOnPatch(current, set);
          if (quotedFields.length > 0) {
            throw new WorkItemHumanQuoteForbiddenError(quotedFields);
          }
          proof.beforeRow = current;
          // GATE_IS_ONE_PREDICATE: the move this patch makes must be allowed (task.0122).
          await this.enforceGate(conn, current, set, prefetched);
          if (this.gateMove(current, set)) {
            // STATUS_REVISION: the revision at which the item entered its stage; the new revision is this one plus one.
            statusRevisionClause = "status_revision = revision + 1";
            patchValues.status_revision = Number(current.revision ?? 0) + 1;
          }
          // Inside the writer lock and before the branch checkout, so a resolver
          // failure is a clean admission failure: lock released, nothing written.
          if (cites.length && this.entryResolver) {
            proof.cites = await pinCites(
              this.entryResolver,
              cites,
              this.queryTimeoutMs
            );
          }
          if (moves !== undefined) {
            // MOVES_SERVER_PINS_BASELINE: an id already on the row keeps its baseline;
            // a new id reads the metric's latest good observation once.
            const pinned = await this.pinMoveEntries(
              parseStoredMoves(current.moves),
              moves
            );
            patchValues.moves = pinned;
            movesClause = `moves = ${escapeValue(pinned)}`;
          }
        },
        shouldCommit: (value) =>
          !(value instanceof WorkItemRevisionConflictError),
      }
    );
    if (result instanceof WorkItemRevisionConflictError) throw result;
    return result;
  }

  /** The move a patch makes: a status change, or `undefined` for none. */
  private gateMove(
    current: Record<string, unknown>,
    set: WorkItemsPatchSet
  ): { readonly from: WorkItemStatus; readonly to: WorkItemStatus } | undefined {
    const from = String(current.status) as WorkItemStatus;
    return set.status !== undefined && set.status !== from
      ? { from, to: set.status as WorkItemStatus }
      : undefined;
  }

  /** The row after a patch, as the gate judges it; `statusRevision` is the revision the item entered its stage at. */
  private gateItemAfter(
    current: Record<string, unknown>,
    set: WorkItemsPatchSet
  ): GateItem {
    const stored = rowToWorkItem(current);
    return {
      id: String(current.id),
      type: String(current.type) as WorkItemType,
      pr: set.pr !== undefined ? set.pr : stored.pr,
      labels: set.labels ?? stored.labels,
      scores: set.scores !== undefined ? set.scores : (stored.scores ?? null),
      moves: set.moves !== undefined ? set.moves : (stored.moves ?? []),
      specRefs: set.specRefs ?? stored.specRefs,
      statusRevision: Number(current.status_revision ?? 0),
    };
  }

  /**
   * Reads the PR facts a forward move needs, before any lock. Only a move out of implementation review, validation or merge
   * of a code item reads them: about three reads per item, each cached for 60 s.
   */
  private async prefetchPrFacts(
    id: string,
    set: WorkItemsPatchSet
  ): Promise<{ readonly url: string; readonly facts: PrFacts } | undefined> {
    if (set.status === undefined) return undefined;
    const current = await this.readOnCleanMain((conn) =>
      this.getWith(conn, toWorkItemId(id))
    );
    const move = current ? this.gateMove(current, set) : undefined;
    if (!current || !move) return undefined;
    const item = this.gateItemAfter(current, set);
    const deliverable = classifyDeliverable(item.pr, this.prRepos);
    const needs = gateNeeds(item, move.from, move.to, deliverable);
    if (!needs.pr || deliverable?.kind !== "pr") return undefined;
    return {
      url: deliverable.url,
      facts: await this.readPrFacts(id, move.from, move.to, deliverable.url),
    };
  }

  /** One PR read: cached for 60 s per URL, 5 s timeout, a failure cached 10 s. A failure is `WorkItemGateFactsUnavailableError` (503). */
  private async readPrFacts(
    id: string,
    from: string,
    to: string,
    url: string
  ): Promise<PrFacts> {
    const hit = this.prFactsCache.get(url);
    if (hit && Date.now() - hit.at < PR_FACTS_CACHE_MS) return hit.facts;
    const failedAt = this.prFactsFailures.get(url);
    // A failure inside the 10 s cache is already on the log, and the refusal that follows carries `missing: "pr"`.
    if (failedAt !== undefined && Date.now() - failedAt < PR_FACTS_FAILURE_CACHE_MS)
      throw new WorkItemGateFactsUnavailableError(id, from, to, "pr");
    const port = this.prFacts;
    const startedAt = Date.now();
    const unavailable = (
      reasonCode: "not_wired" | "timeout" | "unreadable" | "upstream"
    ): WorkItemGateFactsUnavailableError => {
      this.logger.warn(
        {
          event: "adapter.work_items.gate_pr_read_failed",
          dep: "github_pr",
          reasonCode,
          workItemId: id,
          durationMs: Date.now() - startedAt,
        },
        "work_items gate could not read PR facts; nothing written"
      );
      return new WorkItemGateFactsUnavailableError(id, from, to, "pr");
    };
    if (!port) throw unavailable("not_wired");
    try {
      const facts = await withDeadline(
        (signal) => port.read(url, signal),
        PR_FACTS_TIMEOUT_MS
      );
      if (
        !/^[0-9a-f]{40}$/.test(facts.head) ||
        typeof facts.merged !== "boolean"
      )
        throw new PrFactsUnreadableError();
      if (this.prFactsCache.size >= 500) {
        const now = Date.now();
        for (const [key, entry] of this.prFactsCache)
          if (now - entry.at >= PR_FACTS_CACHE_MS) this.prFactsCache.delete(key);
        for (const [key, at] of this.prFactsFailures)
          if (now - at >= PR_FACTS_FAILURE_CACHE_MS) this.prFactsFailures.delete(key);
      }
      this.prFactsCache.set(url, { at: Date.now(), facts });
      this.prFactsFailures.delete(url);
      return facts;
    } catch (error) {
      this.prFactsFailures.set(url, Date.now());
      throw unavailable(
        error instanceof PrFactsUnreadableError
          ? "unreadable"
          : error instanceof Error &&
              (error.message === "deadline exceeded" ||
                error.name === "TimeoutError" ||
                error.name === "AbortError")
            ? "timeout"
            : "upstream"
      );
    }
  }

  /**
   * The gate of a status change, inside the writer lock and before the branch: reads this item's artifacts, the inbox heads
   * they name and a story's children, then asks `evaluateMove`. A refusal throws and nothing is written.
   */
  private async enforceGate(
    conn: WorkItemConnection,
    current: Record<string, unknown>,
    set: WorkItemsPatchSet,
    prefetched: { readonly url: string; readonly facts: PrFacts } | undefined
  ): Promise<void> {
    // PATH_CHANGES_ONLY_VIA_TRIAGE: a `pr` of another kind (PR or inbox) at implementation review or later is refused,
    // with or without a status change, unless the patch moves the item back to needs_implement or earlier.
    const heldAt = String(current.status) as WorkItemStatus;
    if (
      refusesPathChange(
        heldAt,
        (set.status ?? heldAt) as WorkItemStatus,
        optionalString(current.pr),
        set.pr,
        this.prRepos
      )
    ) {
      throw new WorkItemGateUnmetError(
        String(current.id),
        heldAt,
        String(set.status ?? heldAt),
        "path"
      );
    }
    const move = this.gateMove(current, set);
    if (!move) return;
    const { from, to } = move;
    const item = this.gateItemAfter(current, set);
    const deliverable: Deliverable | undefined = classifyDeliverable(
      item.pr,
      this.prRepos
    );
    const needs = gateNeeds(item, from, to, deliverable);
    let pr: PrFacts | undefined;
    if (needs.pr && deliverable?.kind === "pr") {
      // `pr` changed between the pre-lock read and the lock: the fact is not the one the gate needs. Retry.
      if (prefetched?.url !== deliverable.url)
        throw new WorkItemGateFactsUnavailableError(item.id, from, to, "pr");
      pr = prefetched.facts;
    }
    const artifacts = needs.artifacts
      ? await this.latestArtifactsWith(conn, item.id)
      : [];
    const inboxes: Record<string, InboxFacts | null> = {};
    const inboxPort = this.inboxes;
    // A move back reads no inbox: it needs no exit artifact, so an inbox timeout must not 503 it.
    if (needs.artifacts && inboxPort && statusRank(to) > statusRank(from)) {
      const contributions = new Set<string>();
      if (deliverable?.kind === "inbox") contributions.add(deliverable.contribution);
      for (const artifact of artifacts) {
        const knowledge = /^knowledge:(contrib-[a-z0-9-]{1,200})@/.exec(artifact.subject);
        if (knowledge?.[1]) contributions.add(knowledge[1]);
      }
      // ONE_DEADLINE (change-history-design): every inbox read shares a single `queryTimeoutMs` budget and one signal.
      try {
        const ids = [...contributions];
        const states = await withDeadline(
          (signal) =>
            Promise.all(ids.map((id) => inboxPort.stateOf(id, signal))),
          this.queryTimeoutMs
        );
        ids.forEach((id, index) => {
          inboxes[id] = states[index] ?? null;
        });
      } catch {
        throw new WorkItemGateFactsUnavailableError(item.id, from, to, "inbox");
      }
    }
    let children: { readonly statuses: readonly string[] } | undefined;
    if (needs.children) {
      const rows = await conn.unsafe(
        `SELECT status FROM work_items WHERE parent_id = ${escapeValue(item.id)} LIMIT ${GATE_CHILDREN_MAX + 1}`
      );
      children = { statuses: rows.map((row) => String(row.status)) };
    }
    const facts: GateFacts = {
      deliverable,
      pr,
      inboxes,
      children,
      hubOrigin: this.hubOrigin,
      rankPolicy: this.rankPolicy,
    };
    const result = evaluateMove(item, from, to, artifacts, facts);
    if (!result.ok) {
      throw result.code === "gate_unmet"
        ? new WorkItemGateUnmetError(item.id, from, to, result.missing)
        : new WorkItemGateFactsUnavailableError(item.id, from, to, result.missing);
    }
  }

  /** The entries a write stores: new ids resolved and baselined, stored ones kept (see `pinMoves`). */
  private async pinMoveEntries(
    existing: readonly WorkItemMove[] | undefined,
    moves: readonly MoveInput[]
  ): Promise<WorkItemMove[]> {
    if (!moves.length || !this.entryResolver || !this.metricBaseline) return [];
    return pinMoves(existing, moves, {
      resolver: this.entryResolver,
      baselines: this.metricBaseline,
      deadlineMs: this.queryTimeoutMs,
    });
  }

  /**
   * Move rules, then wiring: a non-empty `moves` with no resolver or baseline reader is
   * refused before any lock. `undefined` means the patch leaves `moves` alone; `[]` clears it.
   */
  private requireMoves(
    moves: readonly MoveInput[] | undefined
  ): readonly MoveInput[] | undefined {
    if (moves === undefined) return undefined;
    const issues = moveIssues(moves);
    if (issues.length) throw new MovesInvalidError(issues);
    if (moves.length && (!this.entryResolver || !this.metricBaseline))
      throw new MovesUnsupportedError();
    return moves;
  }

  /** Cite rules, then wiring: a patch with cites and no resolver is refused before any lock. */
  private requireCites(cites: readonly CiteRef[] | undefined): readonly CiteRef[] {
    const issues = citeIssues(cites);
    if (issues.length) throw new CitesInvalidError(issues);
    if (!cites?.length) return [];
    if (!this.entryResolver) throw new CitesUnsupportedError();
    return cites;
  }

  async delete(_id: WorkItemId, _attribution: WriteAttribution): Promise<boolean> {
    throw new WorkItemDeletionRetiredError();
  }

  /**
   * The UPDATE returned no row and no revision conflict explains it. The row is
   * either gone or the statement matched nothing; neither is an authorization
   * outcome (authorization is decided at the door, before the store).
   */
  private async throwMissingOrUnmatched(
    conn: WorkItemConnection,
    id: WorkItemId
  ): Promise<never> {
    if (await this.getWith(conn, id)) {
      throw new Error(`Work item patch matched no row: ${id as string}`);
    }
    throw new Error(`Work item not found: ${id as string}`);
  }

  async listRelations(id: WorkItemId): Promise<WorkRelation[]> {
    const rows = await this.readOnCleanMain(
      async (conn) =>
        (await conn.unsafe(
          `SELECT id, parent_id, blocked_by FROM work_items WHERE id = ${escapeValue(id as string)} OR parent_id = ${escapeValue(id as string)} OR blocked_by = ${escapeValue(id as string)}`
        )) as ReadonlyArray<Record<string, unknown>>
    );
    const relations: WorkRelation[] = [];
    for (const row of rows) {
      const rowId = toWorkItemId(String(row.id));
      if (row.parent_id) {
        relations.push({
          fromId: toWorkItemId(String(row.parent_id)),
          toId: rowId,
          type: "parent_of",
        });
      }
      if (row.blocked_by) {
        relations.push({
          fromId: toWorkItemId(String(row.blocked_by)),
          toId: rowId,
          type: "blocks",
        });
      }
    }
    return relations;
  }
}
