// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

export {
	AgentAccessSection,
	type AgentAccessSectionProps,
} from "./agent-access/agent-access-section.js";
export {
	APPROVAL_FRAGMENT_PARAM,
	APPROVAL_PAGES,
	ApprovalFragmentScrub,
	splitApprovalFragment,
	useApprovalFragment,
} from "./agent-access/approval-fragment.js";
export {
	type AgentAccessEndpoints,
	type AgentAccessMode,
	type AgentAccessState,
	LINK_INVALID_COPY,
	UNAVAILABLE_COPY,
	type UseAgentAccess,
	type UseAgentAccessOptions,
	useAgentAccess,
} from "./agent-access/use-agent-access.js";
export {
	type CitationLabelEndpoint,
	formatCitationLabel,
} from "./citation-label.js";
export {
	CITATION_HEADING_CLASS,
	CITATION_LIST_CLASS,
	type CitationDiffEdge,
	CitationEdgeList,
	type CitationEdgeListProps,
	type CitationLink,
	type CitationLinkComponent,
	type CitationLinkEndpoint,
	type CitationLinkProps,
	CitationLinks,
	type CitationLinksProps,
	CitationRow,
	type CitationTone,
	type ContributionDiffRowLike,
	type ContributionEntryChange,
	DefaultCitationLink,
	groupContributionChanges,
} from "./citation-links.js";
export { cn } from "./cn.js";
export {
	buildMergeConflictHandoff,
	type ClassifiedContributionMergeError,
	type ContributionMergeErrorKind,
	type ContributionMergeHandoffItem,
	ContributionMergeHttpError,
	type ContributionMergeHttpErrorOptions,
	classifyContributionMergeError,
	parseRetryAfterSeconds,
} from "./contribution-merge-error.js";
export {
	type ContributionMergeErrorActionProps,
	ContributionMergeErrorAlert,
	ContributionMergeRowError,
	CopyForAiButton,
	type CopyForAiButtonProps,
} from "./contribution-merge-error-ui.js";
export {
	type ContributionAuditLike,
	type ContributionCommitLike,
	ContributionCommitsList,
	type ContributionCommitsListProps,
	ContributionDiffView,
	type ContributionDiffViewProps,
	ContributionParityBanner,
	type ContributionParityBannerProps,
	computeDiffStats,
	computeLineDiff,
	type DiffLine,
	type DiffStats,
	type ParityIssueLike,
	type ParityReportLike,
} from "./contribution-review.js";
export {
	DataTable,
	DataTableColumnsPicker,
	type DataTableColumnsPickerProps,
	type DataTableProps,
} from "./data-table.js";
export {
	DirectRelationLinks,
	type DirectRelationLinksProps,
	type DirectRelationPage,
} from "./direct-relation-links.js";
export { HeaderFilter, type HeaderFilterProps } from "./header-filter.js";
export {
	BASE_CSS,
	buildHtmlShell,
	DARK_TOKEN_BLOCK,
	type HtmlShellOptions,
	LIGHT_TOKEN_BLOCK,
	type RenderTheme,
	UTILITY_CSS,
} from "./html-shell.js";
export {
	ConfidenceBar,
	type ConfidenceBarProps,
	CopyLinkButton,
	type CopyLinkButtonProps,
} from "./knowledge-cells.js";
export {
	KNOWLEDGE_HTML_SANDBOX,
	KnowledgeHtmlFrame,
	type KnowledgeHtmlFrameProps,
	normalizeKnowledgeHtmlNavigation,
} from "./knowledge-html-frame.js";
export {
	KnowledgeUseWhen,
	type KnowledgeUseWhenProps,
} from "./knowledge-use-when.js";
export {
	type NumberRange,
	NumberRangeFilter,
	type NumberRangeFilterProps,
} from "./number-range-filter.js";
export {
	formatRelativeTime,
	RelativeTime,
	type RelativeTimeProps,
} from "./relative-time.js";
export {
	Kanban,
	KanbanBoard,
	type KanbanBoardProps,
	KanbanColumn,
	KanbanColumnContent,
	type KanbanColumnContentProps,
	KanbanColumnHandle,
	type KanbanColumnHandleProps,
	type KanbanColumnProps,
	type KanbanCommitMeta,
	KanbanItem,
	KanbanItemHandle,
	type KanbanItemHandleProps,
	type KanbanItemProps,
	type KanbanMoveEvent,
	KanbanOverlay,
	type KanbanOverlayProps,
	type KanbanRootProps,
} from "./reui-kanban.js";
export {
	shouldRetryWorkBoardRequest,
	type UseWorkBoardOptions,
	type UseWorkBoardResult,
	useWorkBoard,
} from "./use-work-board.js";
export {
	clampWorkPageSize,
	openWorkSearchParams,
	type UseOpenWorkOptions,
	type UseOpenWorkResult,
	type UseWorkTablePageOptions,
	type UseWorkTablePageResult,
	useOpenWork,
	useWorkTablePage,
	WORK_OPEN_ITEMS_DEFAULT,
	WORK_PAGE_HISTORY_MAX,
	WORK_TABLE_PAGE_DEFAULT,
	WORK_TABLE_PAGE_SIZES,
	type WorkPageFetcher,
	workPageStackNext,
	workPageStackPrevious,
} from "./use-work-pages.js";
export {
	WorkBoard,
	type WorkBoardColumnState,
	type WorkBoardGoalLink,
	type WorkBoardItem,
	type WorkBoardProps,
} from "./work-board.js";
export {
	ACTIVE_WORK_STATUSES,
	formatWorkStatus,
	WORK_STATUSES,
	WORK_TYPES,
	type WorkFacet,
	WorkFacetControls,
	type WorkFacetControlsProps,
	WorkRankControls,
} from "./work-board-controls.js";
export {
	type WorkBoardTableState,
	workBoardTableStateToQuery,
} from "./work-board-query.js";
export {
	DEFAULT_WORK_SORT,
	WorkBoardColumnsPicker,
	type WorkBoardColumnsPickerProps,
	WorkBoardFilterBar,
	type WorkBoardFilterBarProps,
	WorkBoardToolbar,
	type WorkBoardToolbarProps,
} from "./work-board-toolbar.js";
export {
	WorkBoardView,
	type WorkBoardViewProps,
} from "./work-board-view.js";
export {
	WorkColumnHeader,
	type WorkColumnHeaderProps,
	WorkItemRankHeader,
	type WorkTableMeta,
	workHeaderDisabled,
} from "./work-column-header.js";
export { defaultDesignHref, WorkDesignLinks } from "./work-design-links.js";
export {
	type WorkExpectation,
	type WorkExpectationPage,
	WorkExpectations,
} from "./work-edo.js";
export {
	useWorkGoal,
	type WorkGoalRef,
	type WorkGoalResolver,
	type WorkGoalSubject,
	WorkGoalsProvider,
} from "./work-goals.js";
export {
	createWorkItemColumns,
	type WorkItemColumnsOptions,
	type WorkItemRow,
	workItemGlobalFilterFn,
} from "./work-item-columns.js";
export { StatusIcon, StatusPill, TypeIcon } from "./work-item-icons.js";
export {
	WORK_ITEM_SCOPED_PARAMS,
	type WorkItemScopedParam,
} from "./work-item-params.js";
export {
	hasScores,
	scoreQueue,
	WorkItemScoresRadar,
	type WorkItemScoresRadarProps,
} from "./work-item-scores-radar.js";
export {
	type WorkMetric,
	WorkMetricSummary,
	workMetricArrow,
	workMetricVerdict,
} from "./work-metrics.js";
export {
	ExternalCitationLink,
	pullLabel,
	pullUrls,
	WORK_SECTION_EMPTY_CLASS,
	WorkPullLinks,
} from "./work-pull-links.js";
