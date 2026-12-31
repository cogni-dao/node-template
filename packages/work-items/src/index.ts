// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/work-items`
 * Purpose: Work item port interfaces, domain types, evaluation validation/ranking, and status transitions.
 * Scope: Public barrel export. Does not contain I/O or adapter code.
 * Invariants: Domain types and injected-port composition; no runtime configuration.
 * Side-effects: none
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/development-lifecycle.md, https://cognidao.org/knowledge/node-template-identity-model
 * @public
 */

export type {
  WorkItemsContentPort,
  WorkItemsPort,
  WorkItemReaderHealth,
  WorkItemWriterHealth,
} from "./content.js";
export type {
  HistoryCite,
  HistoryDiffRow,
  HistoryEntry,
  HistoryFieldDiff,
  HistoryPage,
  ShapeHistoryOptions,
} from "./history.js";
export type { HistoryOutput, HistoryRef, HistoryRefsPage } from "./history-contract.js";
export type {
  CiteRef,
  EntryResolver,
  EntryResolverRule,
  ResolvedEntry,
} from "./cites.js";
export {
  CITE_COMMIT_PATTERN,
  CITE_CONTRIBUTION_PATTERN,
  CITE_ID_PATTERN,
  CITE_MAX,
  CitesInvalidError,
  CitesUnsupportedError,
  citeIssues,
  EntryResolverUnavailableError,
  EntryUnresolvedError,
} from "./cites.js";
export {
  ChangeReasonSchema,
  HISTORY_REFS_PAGE,
  HistoryEntrySchema,
  HistoryOutputSchema,
  HistoryRefSchema,
  HistoryRefsPageSchema,
  workItemsHistoryOperation,
} from "./history-contract.js";
export type { WorkItemPatchInput } from "./patch-contract.js";
export type {
  RunAttributionLog,
  RunAttributionScope,
  WriteAttribution,
  WriteRunKind,
} from "./attribution.js";
export {
  actingPrincipal,
  attributionCommitLines,
  attributionFields,
  createRunAttribution,
  requireWriteAttribution,
  routeAttribution,
  runAttribution,
  WORK_ITEM_ATTRIBUTION_EVENTS,
  WRITE_RUN_KINDS,
  WriteAttributionInvalidError,
} from "./attribution.js";
export type { WorkItemWritersDeps, WorkItemWritersLog } from "./tool-writers.js";
export { createWorkItemWriters } from "./tool-writers.js";
export { composeItemEnvelope } from "./envelope.js";
export type {
  EnvelopeDegradedEvent,
  ItemArtifactByIdPort,
  ItemArtifactRefsPort,
  ItemArtifactsPort,
  ItemEnvelopeDeps,
  ItemEnvelopeOptions,
  ItemEnvelopeParts,
  ItemHistoryRefsPort,
  ItemLinksPort,
} from "./envelope.js";
export type {
  ArtifactErrorCode,
  ArtifactItemStore,
  ArtifactKind,
  ArtifactListQuery,
  ArtifactLog,
  ArtifactResult,
  ArtifactSubject,
  NewWorkItemArtifact,
  ScorecardOverall,
  ScorecardRow,
  SubjectForm,
  WorkItemArtifact,
  WorkItemArtifactDeps,
  WorkItemArtifactInput,
  WorkItemArtifactRead,
  WorkItemArtifactRef,
  WorkItemArtifactRefsPage,
  WorkItemArtifactStore,
  WorkItemArtifactSummary,
  WorkItemArtifactsLatest,
} from "./artifacts.js";
export {
  artifactInvalidJson,
  artifactsNotConfigured,
  ARTIFACT_BODY_MAX,
  ARTIFACT_KINDS,
  ARTIFACT_NOTE_MAX,
  ARTIFACT_ROWS_MAX,
  ARTIFACT_URL_MAX,
  ARTIFACT_REFS_PAGE,
  ARTIFACTS_LIST_MAX,
  isPassGrade,
  listWorkItemArtifacts,
  parseArtifactSubject,
  readArtifactRefsPage,
  readWorkItemArtifact,
  recordWorkItemArtifact,
  scorecardMarkdown,
  toArtifactRef,
  REVIEW_VERDICTS,
  SCORECARD_CELLS,
  SCORECARD_OVERALLS,
  ScorecardRowSchema,
  SUBJECT_FORMS_BY_KIND,
  toLatestArtifacts,
  VALIDATION_VERDICTS,
  VERDICTS_BY_KIND,
  TRIAGE_VERDICTS,
  withPassGrade,
  WorkItemArtifactInputSchema,
  WorkItemArtifactReadSchema,
  WorkItemArtifactRefSchema,
  WorkItemArtifactRefsPageSchema,
  WorkItemArtifactSchema,
  WorkItemArtifactSummarySchema,
  WorkItemArtifactsLatestSchema,
  workItemsArtifactGetOperation,
  workItemsArtifactsCreateOperation,
  workItemsArtifactsListOperation,
} from "./artifacts.js";
export type {
  JudgedMove,
  MetricBaselinePort,
  MoveDirection,
  MoveContext,
  MoveInput,
  MoveReading,
  MoveReadingPort,
  MovedState,
  MoveUnknownReason,
  WorkItemMove,
} from "./moves.js";
export {
  judgeMove,
  judgeMoves,
  judgeMoveSummaries,
  readMoveContext,
  runBounded,
  withMoveContext,
  MOVE_METRIC_ID_MAX,
  MOVE_OBSERVATION_ID_PATTERN,
  MOVES_DEADLINE_MS,
  MOVES_MAX,
  MetricBaselineUnavailableError,
  MoveMetricGoneError,
  MovesInvalidError,
  MovesUnsupportedError,
  moveIssues,
  parseStoredMoves,
  pinMoves,
} from "./moves.js";
export {
  CiteRefSchema,
  MoveInputSchema,
  WorkItemMovesInputSchema,
  WorkItemPatchInputSchema,
  WorkItemPatchStatusSchema,
  WorkItemScoresInputSchema,
} from "./patch-contract.js";
export {
  handleWorkItemCreate,
  handleWorkItemPatch,
  type NodeWriteRefusal,
  WORK_ITEM_WRITE_EVENTS,
  type WorkItemWriteEvent,
  type WorkItemWriteResult,
} from "./write-http.js";
export {
  ExternalRefsInputSchema,
  parseSpecRef,
  SPEC_REF_MESSAGE,
  SPEC_REF_PREFIX,
  SpecRefsInputSchema,
} from "./spec-refs.js";
export type {
  HistoryReadLog,
  HistoryReadQuery,
  WorkItemHistoryResult,
  WorkItemHistoryStore,
} from "./history-read.js";
export { countActorKinds, readHistoryRefsPage, readWorkItemHistory, toHistoryRef } from "./history-read.js";
export { HISTORY_ACTOR_KINDS } from "./history.js";
export type { HistoryActorKind } from "./history.js";
export {
  CHANGE_REASON_MAX_CHARS,
  CHANGE_REASON_MAX_WORDS,
  CHANGE_REASON_REQUIRED_MESSAGE,
  ChangeReasonInvalidError,
  checkChangeReason,
  cutHistoryPage,
  formatCitesTrailer,
  HistoryCursorUnknownError,
  HISTORY_MAX_VERSIONS,
  HISTORY_READ_ROWS,
  normalizeChangeReason,
  parseCitesTrailer,
  parseWorkItemCommitMessage,
  shapeHistory,
} from "./history.js";
export type {
  Deliverable,
  GateArtifact,
  GateArtifactKind,
  GateFacts,
  GateItem,
  GateMissing,
  GateNeeds,
  InboxFacts,
  MoveResult,
  InboxStatePort,
  PrFacts,
  PrFactsPort,
} from "./gates.js";
export {
  classifyDeliverable,
  evaluateMove,
  GATE_CHILDREN_MAX,
  gateNeeds,
  parsePullRequestUrl,
  refusesPathChange,
  REPO_PATTERN,
  resolvePrRepoPin,
  TRIAGE_ROUTE_STAGES,
  TRIAGE_SCORE_AXES,
} from "./gates.js";
export {
  WorkItemGateFactsUnavailableError,
  WorkItemGateUnmetError,
  WorkItemHumanQuoteForbiddenError,
  WorkItemRevisionConflictError,
  WorkItemScoresInvalidError,
  WorkItemsCapacityError,
  WorkItemWriteOutcomeUnknownError,
} from "./errors.js";
export type { WorkItemsBusyReason } from "./errors.js";
export {
  findHumanQuoteAttributionLines,
  findHumanQuoteViolationsOnCreate,
  findHumanQuoteViolationsOnPatch,
  WORK_ITEM_QUOTED_FIELDS,
  type WorkItemNoHumanQuotesOptions,
  type WorkItemQuotedField,
} from "./no-human-quotes.js";

export type {
  WorkItemLease,
  WorkItemLeaseOwner,
  WorkItemLeasePort,
} from "./leases.js";
export type { WorkItemCommandPort, WorkItemQueryPort } from "./ports.js";
export type {
  WorkItemScoresIssue,
  WorkItemScoresIssueCode,
  WorkItemScoresParseResult,
} from "./scores.js";
export {
  EASE_ITERATIONS,
  parseWorkItemScores,
  rankScore,
  WORK_ITEM_SCORE_AXIS_ID,
  WORK_ITEM_SCORE_EV_MAX_CHARS,
  WORK_ITEM_SCORE_EVIDENCE_FROM,
  WORK_ITEM_SCORE_MAX,
  WORK_ITEM_SCORE_MIN,
  WORK_ITEM_SCORES_MAX_AXES,
  WORK_ITEM_SCORES_MAX_BYTES,
} from "./scores.js";
export {
  FORWARD_TARGETS,
  isLegacyStatus,
  isValidTransition,
  LEGACY_STATUSES,
  STATUS_ORDER,
  statusRank,
  VALID_TRANSITIONS,
} from "./transitions.js";
export type {
  ActorKind,
  ExternalRef,
  RelationType,
  Revision,
  SubjectRef,
  WorkItem,
  WorkItemId,
  WorkItemScore,
  WorkItemScores,
  WorkItemStatus,
  WorkItemType,
  WorkQuery,
  WorkRelation,
} from "./types.js";
export { toWorkItemId, WORK_ITEM_TYPES } from "./types.js";
export type {
  CompiledWorkItemRankPolicy,
  RankPolicyEvaluationInput,
  RankPolicyExpr,
  RankPolicyLookupKey,
  RankPolicyLookupTable,
  RankPolicyMinMaxFn,
  RankPolicyOperator,
  RankPolicyPredicate,
  WeightedRankPolicyInput,
  WeightedRankPolicyMultiplier,
  WorkItemRankPolicy,
  WorkItemRankPolicyInput,
  WorkItemRankPolicyMetadata,
  WorkRankPolicyEvent,
  WorkRankPolicyResult,
} from "./rank-policy.js";
export {
  compileWorkItemRankPolicy,
  createWeightedRankPolicy,
  DEFAULT_COMPILED_RANK_POLICY,
  DEFAULT_REQUIRED_AXES,
  DEFAULT_WORK_ITEM_RANK_POLICY,
  describeWorkItemRankPolicy,
  handleWorkRankPolicyRequest,
  RANK_POLICY_LIMITS,
  resolveWorkItemRankPolicy,
  WORK_RANK_POLICY_EVENTS,
  WorkItemRankPolicyError,
  WorkItemRankPolicyMetadataSchema,
} from "./rank-policy.js";
export type {
  WorkItemWriteErrorResponse,
  WorkItemWriteOperation,
} from "./write-errors.js";
export {
  WORK_ITEM_WRITE_ERROR_NAMES,
  workItemWriteErrorResponse,
} from "./write-errors.js";
export type {
  WorkItemCreateWire,
  WorkItemPatchWire,
} from "./write-input.js";
export {
  toWorkItemsCreateInput,
  toWorkItemsPatchInput,
  WORK_ITEM_CREATE_FIELDS,
} from "./write-input.js";
export { withWorkItemLeases } from "./with-leases.js";
export type {
  NodeReadRefusal,
  WorkItemEnvelopeOptions,
  WorkItemGetInput,
  WorkItemInclude,
  WorkItemReadEvent,
  WorkItemReadResult,
} from "./read-http.js";
export { handleWorkItemGet, WORK_ITEM_INCLUDES, WORK_ITEM_READ_EVENTS, WorkItemGetInputSchema } from "./read-http.js";
export type { ItemRefPorts } from "./item-ref-ports.js";
export { createItemRefPorts } from "./item-ref-ports.js";

export {
  WORK_ITEM_SORT_FIELDS,
  WORK_ITEM_SORT_DIRECTIONS,
  normalizeWorkItemOrder,
  compareWorkItems,
} from "./query-order.js";
export type {
  WorkItemSortBy,
  WorkItemSortDirection,
  WorkItemOrder,
} from "./query-order.js";

export { toWorkItemDto } from "./types.js";

export * from "./contracts.js";

export type {
  ListWorkBoardColumns,
  ListWorkSummaries,
  LoadWorkBoardOptions,
  WorkBoardColumnPages,
  WorkBoardColumn,
  WorkBoardColumns,
  WorkBoardQueryParse,
} from "./board.js";
export {
  loadWorkBoardColumns,
  parseWorkBoardSearchParams,
  WORK_BOARD_COLUMN_STATES,
  WORK_BOARD_READ_BUDGET_MS,
  WORK_BOARD_STATUSES,
  WorkBoardColumnSchema,
  WorkBoardColumnsSchema,
  workBoardColumnQuery,
} from "./board.js";
export type {
  ParsedWorkSummaryQuery,
  WorkSummaryIssue,
  WorkSummaryPage,
  WorkSummaryPageInfo,
  WorkSummaryQuery,
  WorkSummaryQueryParse,
  WorkSummaryReadOptions,
} from "./summary-query.js";
export {
  parseWorkSummarySearchParams,
  WORK_BOARD_COLUMN_PAGE,
  WORK_SUMMARY_LIST_MAX,
  WORK_SUMMARY_VALUE_MAX,
  WORK_SUMMARY_PAGE_DEFAULT,
  WORK_SUMMARY_PAGE_MAX,
  WORK_SUMMARY_TEXT_MAX,
  WORK_TEXT_SCAN_MAX_ROWS,
  WorkSummaryPageInfoSchema,
  WorkSummaryPageSchema,
  WorkSummaryQuerySchema,
  workSummaryQueryToSearchParams,
} from "./summary-query.js";
export type {
  WorkBoardRequestOptions,
  WorkReadErrorBody,
  WorkReadErrorCode,
  WorkReadResult,
  WorkReadTelemetry,
  WorkSummariesRequestOptions,
} from "./read-handlers.js";
export {
  backendUnavailableBody,
  backendUnavailableReason,
  classifyWorkReadError,
  handleWorkBoardRequest,
  handleWorkSummariesRequest,
  WORK_READ_CLIENT_CLOSED,
  WORK_READ_ERROR_CODES,
} from "./read-handlers.js";
export type {
  EvaluateMergeReadinessInput,
  MergeReadinessArtifactRef,
  MergeReadinessArtifactStore,
  MergeReadinessDeps,
  MergeReadinessFacts,
  MergeReadinessItem,
  MergeReadinessItemStore,
  MergeReadinessLog,
  MergeReadinessMissing,
  MergeReadinessQuery,
  MergeReadinessReceipt,
  MergeReadinessResult,
  MergeReadinessSharedDesignFacts,
  MergeReadinessWorkAuthor,
} from "./merge-readiness.js";
export {
  computeReadinessDigest,
  evaluateMergeReadiness,
  handleWorkItemMergeReadiness,
  MAX_ARTIFACT_REF_PAGES,
  MAX_SPEC_REF_LOOKUPS,
  MERGE_READINESS_CONTRACT_VERSION,
  MergeReadinessArtifactRefSchema,
  MergeReadinessMissingSchema,
  MergeReadinessQuerySchema,
  MergeReadinessReceiptSchema,
  MergeReadinessWorkAuthorSchema,
} from "./merge-readiness.js";
