// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/_facades/work/items.server`
 * Purpose: Server-side facade for work item read/write operations across the markdown + Doltgres surfaces.
 * Scope: Maps one authoritative backend to contract DTOs; Markdown only when Doltgres is unconfigured.
 * Invariants: P0P1_IS_NODE_ADMIN (story.5101: priority <= 1 on create/patch requires node admin,
 *   checked before the store write), PORT_VIA_CONTAINER (no direct adapter imports), CONTRACTS_ARE_TRUTH, NODE_STORE_IS_LOCAL.
 * Evaluation: preserves scores in DTOs. Write errors pass through unchanged; `workItemWriteErrorResponse` (@cogni/work-items) maps them to HTTP in the route (task.0097).
 * Moves (story.0033): create and patch resolve new metric links and pin baselines. Detail and bounded summary reads add authorized observations and directional verdicts. Null-direction writes remain gated until reader rollout completes.
 * Envelope (task.0118): `getWorkItem` is the one single-item read; each move also carries its metric, KPI and goal, and `includeLinks` adds the first page of citation links. List and summary reads stay summary-sized.
 * Artifacts (task.0028): `getWorkItem` also adds `artifacts`, the latest triage, review or validation of each kind (no `body`) from one bounded read; a failed read is `artifacts: { unavailable: true }`, never an empty answer.
 * Side-effects: IO (filesystem read via port; database read/write via Doltgres port)
 * Links: contracts/work.items.{list,get,create,patch}.v1.contract
 * @internal
 */

import type {
  WorkItemsCreateInput as ContractCreateInput,
  WorkItemsPatchInput as ContractPatchInput,
  WorkItemCoordinationOutput,
  WorkItemDto,
  WorkItemsGetOutput,
  WorkItemsListInput,
  WorkItemsListOutput,
  WorkItemSummariesListInput,
  WorkItemSummariesListOutput,
} from "@cogni/node-contracts";
import { WorkItemSummarySchema } from "@cogni/node-contracts";
import { EVENT_NAMES } from "@cogni/node-shared";
import type {
  WorkItem,
  WorkItemId,
  WorkItemsBusyReason,
  WorkBoardColumnPages,
  WorkItemLease,
  WorkSummaryReadOptions,
  WriteAttribution,
} from "@cogni/work-items";
import {
  createItemRefPorts,
  backendUnavailableReason,
  composeItemEnvelope,
  judgeMoveSummaries,
  toWorkItemId,
  toWorkItemsCreateInput,
  toWorkItemsPatchInput,
  routeAttribution,
} from "@cogni/work-items";

import {
  checkNodeAdmin,
  isPrivilegedPriority,
  NodeAdminRequiredError,
} from "@cogni/knowledge-store";
import { createCitationLinksPort } from "@/bootstrap/capabilities/citation-links";
import { createMoveMetricPorts } from "@/bootstrap/capabilities/work-item-moves";
import { getContainer } from "@/bootstrap/container";
import { toHttpWorkItem } from "../read-envelopes.server";

/**
 * Thrown when the opaque pagination cursor cannot be decoded — translated
 * to HTTP 400 in the route layer instead of the wrapper's generic 500.
 * The adapter's cursor codec throws a structurally identical error
 * (`name === "InvalidCursorError"`); the facade detects by name and
 * rethrows its own copy so the app layer doesn't have to import from
 * `@/adapters/**` (forbidden by `no-restricted-imports`).
 */
export class InvalidCursorError extends Error {
  constructor(message = "invalid cursor") {
    super(message);
    this.name = "InvalidCursorError";
  }
}

export { NodeAdminRequiredError };

export class WorkItemNotFoundError extends Error {
  constructor(id: string) {
    super(`Work item not found: ${id}`);
    this.name = "WorkItemNotFoundError";
  }
}

export class WorkItemForbiddenError extends Error {
  constructor(id: string) {
    super(`Not authorized to mutate work item: ${id}`);
    this.name = "WorkItemForbiddenError";
  }
}

/**
 * P0P1_IS_NODE_ADMIN (story.5101): refuse a priority <= 1 write unless the caller
 * is node admin (the container's `nodeAdmin` authority), BEFORE any store write.
 * Throws `NodeAdminRequiredError` (403 `authz_denied` / 503 `authz_unavailable`).
 */
async function assertPriorityAuthority(
  priority: number | null | undefined,
  actor: WorkItemActor,
): Promise<void> {
  if (!isPrivilegedPriority(priority)) return;
  const decision = await checkNodeAdmin(getContainer().nodeAdmin, {
    userId: actor.id,
  });
  if (!decision.ok) {
    const err = new NodeAdminRequiredError(decision, `work.items.priority.p${priority}`);
    getContainer().log.warn(
      {
        errorCode: err.errorCode,
        reason: err.reason,
        action: err.action,
        userId: actor.id,
      },
      "work.items.priority_node_admin_refused",
    );
    throw err;
  }
}

/** The caller of a work-item write: its user id is all the node-admin check reads (ONE_ADMIN_CHECK), session or key alike. */
export interface WorkItemActor {
  id: string;
}

export class WorkItemLeaseConflictError extends Error {
  constructor(id: string) {
    super(`Work item is claimed by another principal or lease: ${id}`);
    this.name = "WorkItemLeaseConflictError";
  }
}

export class WorkItemsBackendNotReadyError extends Error {
  constructor(
    message: string,
    readonly reason: WorkItemsBusyReason
  ) {
    super(message);
    this.name = "WorkItemsBackendNotReadyError";
  }
}

const toDto = toHttpWorkItem;

/**
 * MOVES_READ_AT_READ_TIME: add each move's baseline, current reading and verdict to a
 * single item. Never throws: a lookup that fails reads `unknown`. A list read does not call this.
 */
async function withMoveReadings(dto: WorkItemDto, options?: WorkSummaryReadOptions): Promise<WorkItemDto> {
  if (!dto.moves?.length) return dto;
  const container = getContainer();
  // No metrics service on this node: every move reads `unknown` (metrics_unavailable).
  const readings = container.goalMetrics
    ? createMoveMetricPorts(() => container.goalMetrics).readings
    : undefined;
  return (await judgeMoveSummaries([dto], readings, options))[0] ?? dto;
}

async function withSummaryReadings<T extends { moves?: WorkItemDto["moves"] }>(
  items: readonly T[],
  options?: WorkSummaryReadOptions,
): Promise<T[]> {
  const container = getContainer();
  const readings = container.goalMetrics
    ? createMoveMetricPorts(() => container.goalMetrics).readings
    : undefined;
  return judgeMoveSummaries(items, readings, options);
}

function nextActionForWorkItem(item: WorkItem): string | null {
  if (item.blockedBy) return "blocked";
  switch (item.status) {
    case "needs_triage":
      return "/triage";
    case "needs_research":
      return "/research";
    case "needs_design":
      return "/design";
    case "needs_design_review":
      return "/review-design";
    case "needs_implement":
      return "/implement";
    case "needs_implementation_review":
      return "/review-implementation";
    case "needs_validation":
      return "/validate-candidate";
    case "needs_closeout":
      return "/closeout";
    case "needs_merge":
      return "/merge";
    case "blocked":
      return "blocked";
    case "done":
    case "cancelled":
      return null;
  }
}

function rethrowBackendError(error: unknown): never {
  const message = (error as Error)?.message ?? "";
  const notFound = /^Work item not found: (.+)$/.exec(message);
  if (notFound?.[1]) throw new WorkItemNotFoundError(notFound[1]);
  // Errors the package owns (revision conflict, scores, reason, cites, moves, resolver and
  // baseline failures, write-outcome-unknown) pass through: the route maps them with
  // `workItemWriteErrorResponse`, which matches by name across bundled copies (task.0097).
  // `WorkItemsCapacityError` subclasses `WorkItemsBusyError` and keeps its
  // name, so held native capacity is also a retryable 503, never a 500. The 503 names its
  // reason (task.0162); a busy-named error that carries none is the base "store busy" case.
  if (
    (error as Error)?.name === "DoltgresNotConfiguredError" ||
    (error as Error)?.name === "WorkItemsBusyError" ||
    (error as Error)?.name === "UnprovableTransitionError" ||
    (error as Error)?.name === "DoltMergeOutcomeUnknownError"
  ) {
    throw new WorkItemsBackendNotReadyError(
      message,
      backendUnavailableReason(error) ?? "capacity_held"
    );
  }
  if ((error as Error)?.name === "WorkItemAuthorizationError") {
    const id = (error as { id?: string }).id ?? "unknown";
    throw new WorkItemForbiddenError(id);
  }
  if ((error as Error)?.name === "WorkItemLeaseConflictError") {
    const id = (error as { id?: string }).id ?? "unknown";
    throw new WorkItemLeaseConflictError(id);
  }
  throw error;
}

function workQuery(input: WorkItemsListInput) {
  return {
    ...(input.sortBy !== undefined && { sortBy: input.sortBy }),
    ...(input.sortDirection !== undefined && {
      sortDirection: input.sortDirection,
    }),
    ...(input.types && { types: input.types as WorkItem["type"][] }),
    ...(input.statuses && { statuses: input.statuses as WorkItem["status"][] }),
    ...(input.text && { text: input.text }),
    ...(input.actor && { actor: input.actor as WorkItem["actor"] }),
    ...(input.projectId && { projectId: toWorkItemId(input.projectId) }),
    ...(input.projectIds && { projectIds: input.projectIds.map(toWorkItemId) }),
    ...(input.rankMin !== undefined && { rankMin: input.rankMin }),
    ...(input.rankMax !== undefined && { rankMax: input.rankMax }),
    ...(input.node && { node: input.node }),
    ...(input.labels && { labels: input.labels }),
    ...(input.labelPrefix !== undefined && { labelPrefix: input.labelPrefix }),
    ...(input.scored !== undefined && { scored: input.scored }),
    limit: input.limit ?? 100,
    ...(input.cursor && { cursor: input.cursor }),
  };
}

export async function listWorkItems(input: WorkItemsListInput): Promise<WorkItemsListOutput> {
  const container = getContainer();
  const queryShared = workQuery(input);

  // Exactly one backend owns the total order and its cursor. Configured Dolt
  // failures stay errors; only genuinely absent configuration selects Markdown.
  try {
    const result = await container.doltgresWorkItems.list(queryShared);
    return {
      items: result.items.map((item) => toDto(item, container.workItemRankPolicy)),
      pageInfo: result.pageInfo,
      ...(result.pageInfo.endCursor !== null && {
        nextCursor: result.pageInfo.endCursor,
      }),
    };
  } catch (error) {
    if ((error as Error)?.name === "InvalidCursorError")
      throw new InvalidCursorError((error as Error).message);
    if ((error as Error)?.name !== "DoltgresNotConfiguredError") rethrowBackendError(error);
  }
  try {
    const result = await container.workItemQuery.list(queryShared);
    return {
      items: result.items.map((item) => toDto(item, container.workItemRankPolicy)),
      pageInfo: {
        endCursor: result.nextCursor ?? null,
        hasMore: result.nextCursor !== undefined,
      },
      ...(result.nextCursor !== undefined && { nextCursor: result.nextCursor }),
    };
  } catch (error) {
    if ((error as Error)?.name === "InvalidCursorError")
      throw new InvalidCursorError((error as Error).message);
    throw error;
  }
}

/** One bounded summary page; `options` (signal, shared deadline, scan budget) only tightens the read. */
export async function listWorkSummaries(
  input: WorkItemSummariesListInput,
  options?: WorkSummaryReadOptions,
): Promise<WorkItemSummariesListOutput> {
  const container = getContainer();
  const query = workQuery(input);
  try {
    const page = await container.doltgresWorkItems.listSummaries(query, options);
    return { ...page, items: await withSummaryReadings(page.items, options) };
  } catch (error) {
    if ((error as Error)?.name === "InvalidCursorError")
      throw new InvalidCursorError((error as Error).message);
    if ((error as Error)?.name !== "DoltgresNotConfiguredError") rethrowBackendError(error);
  }
  try {
    const result = await container.workItemQuery.list(query);
    return {
      items: await withSummaryReadings(
        result.items.map((item) =>
          WorkItemSummarySchema.parse(toDto(item, container.workItemRankPolicy)),
        ),
        options,
      ),
      pageInfo: { endCursor: result.nextCursor ?? null, hasMore: result.nextCursor !== undefined },
      ...(result.nextCursor !== undefined && { nextCursor: result.nextCursor }),
    };
  } catch (error) {
    if ((error as Error)?.name === "InvalidCursorError")
      throw new InvalidCursorError((error as Error).message);
    throw error;
  }
}

/**
 * First page of every listed board column in ONE store read when the Doltgres
 * port composes it (task.0055); otherwise (Markdown) one summary read per
 * column. Text queries never reach here (the package keeps them per-column).
 */
export async function listWorkBoardColumns(
  input: WorkItemSummariesListInput,
  statuses: readonly string[],
  perColumn: number,
  options?: WorkSummaryReadOptions,
): Promise<WorkBoardColumnPages> {
  const container = getContainer();
  const port = container.doltgresWorkItems;
  if (port.listBoardColumns) {
    try {
      const page = await port.listBoardColumns(workQuery(input), statuses, perColumn, options);
      const items = await withSummaryReadings(page.columns.flatMap((column) => column.items), options);
      let offset = 0;
      return {
        ...page,
        columns: page.columns.map((column) => {
          const start = offset;
          offset += column.items.length;
          return { ...column, items: items.slice(start, offset) };
        }),
      };
    } catch (error) {
      if ((error as Error)?.name === "InvalidCursorError")
        throw new InvalidCursorError((error as Error).message);
      if ((error as Error)?.name !== "DoltgresNotConfiguredError") rethrowBackendError(error);
    }
  }
  const columns = [];
  for (const status of statuses) {
    const page = await listWorkSummaries(
      { ...input, statuses: [status], limit: perColumn },
      options,
    );
    columns.push({ status, items: page.items, pageInfo: page.pageInfo });
  }
  return { columns, queryCount: columns.length };
}

/**
 * Single-item read options; `includeLinks` adds the first page of citation links (`?include=links`), `includeArtifacts`
 * and `includeHistory` the first page of artifact and history refs, `artifactId` one artifact in full (story.0058).
 */
export interface WorkItemReadOptions extends WorkSummaryReadOptions {
  readonly includeLinks?: boolean;
  readonly includeArtifacts?: boolean;
  readonly includeHistory?: boolean;
  readonly artifactId?: string;
  /** Set false for a caller that needs only the stored move ids (the EDO expectations read). Default: resolve the chain. */
  readonly chain?: boolean;
  /** Set false for a caller that needs only the item (the EDO expectations read). Default: read the latest artifacts. */
  readonly artifacts?: boolean;
}

/**
 * THE single-item envelope (task.0118): the stored item plus, for each move, its readings, verdict
 * and the metric → KPI → goal chain, and optionally the first page of citation links. Moves and
 * links read together, so neither adds a round trip to the other. Never throws for either: an
 * unresolved chain reads `context: "unavailable"` and unreadable links read `unavailable`.
 */
async function withItemEnvelope(dto: WorkItemDto, options?: WorkItemReadOptions): Promise<WorkItemsGetOutput> {
  const container = getContainer();
  const artifactStore = container.workItemArtifacts?.artifacts;
  const readings = container.goalMetrics
    ? createMoveMetricPorts(() => container.goalMetrics, () => container.knowledgeStorePort).readings
    : undefined;
  // ONE_COMPOSITION: the same `composeItemEnvelope` the agent tool's capability calls.
  return composeItemEnvelope(
    dto,
    {
      readings,
      links: createCitationLinksPort(() => container.knowledgeStorePort),
      // task.0028: the latest artifact of each kind, without body, one bounded read.
      artifacts: artifactStore ? { latest: (id) => artifactStore.latest(id) } : undefined,
      // story.0058: refs first, then one read; the same ports the agent tool's capability wires.
      ...createItemRefPorts({ artifacts: artifactStore, history: container.doltgresWorkItems }),
      log: (event) => container.log.warn(event, EVENT_NAMES.WORK_ITEMS_ENVELOPE_DEGRADED),
    },
    options,
  );
}

export async function getWorkItem(id: string, options?: WorkItemReadOptions): Promise<WorkItemsGetOutput | null> {
  const container = getContainer();
  // Doltgres-first: legacy markdown IDs (e.g. bug.0002) can also live in Doltgres
  // after the markdown→Doltgres import (task.5002). Fall back to markdown only when
  // Doltgres returns null, so unimported legacy IDs still resolve during transition.
  try {
    const item = await container.doltgresWorkItems.get(toWorkItemId(id));
    if (item) return await withItemEnvelope(toDto(item, container.workItemRankPolicy), options);
  } catch (e) {
    if ((e as Error)?.name !== "DoltgresNotConfiguredError") {
      rethrowBackendError(e);
    }
  }
  const mdItem = await container.workItemQuery.get(id as WorkItemId);
  return mdItem ? withItemEnvelope(toDto(mdItem, container.workItemRankPolicy), options) : null;
}

/** `attribution` is the route's one host-built value (`routeAttribution(caller)`): the same object the route's terminal event names, so the record and the log cannot disagree. */
export async function createWorkItem(
  input: ContractCreateInput,
  sessionUser: WorkItemActor,
  attribution: WriteAttribution,
): Promise<WorkItemDto> {
  await assertPriorityAuthority(input.priority, sessionUser);
  const container = getContainer();
  try {
    const created = await container.doltgresWorkItems.create(
      toWorkItemsCreateInput(input),
      attribution,
    );
    return await withMoveReadings(toDto(created, container.workItemRankPolicy));
  } catch (e) {
    rethrowBackendError(e);
  }
}

export async function patchWorkItem(
  input: ContractPatchInput,
  sessionUser: WorkItemActor,
  attribution: WriteAttribution,
): Promise<WorkItemDto> {
  await assertPriorityAuthority(input.set.priority, sessionUser);
  const container = getContainer();
  try {
    const patched = await container.doltgresWorkItems.patch(
      toWorkItemsPatchInput(input),
      attribution,
    );
    if (!patched) throw new WorkItemNotFoundError(input.id);
    return await withMoveReadings(toDto(patched, container.workItemRankPolicy));
  } catch (e) {
    rethrowBackendError(e);
  }
}

export async function deleteWorkItem(id: string, sessionUser: { id: string }): Promise<boolean> {
  const container = getContainer();
  try {
    return await container.doltgresWorkItems.delete(toWorkItemId(id), routeAttribution(sessionUser.id));
  } catch (e) {
    rethrowBackendError(e);
  }
}

export async function claimWorkItem(input: {
  id: string;
  runId: string;
  command: string;
  principalId: string;
}): Promise<WorkItemLease> {
  const container = getContainer();
  try {
    const item = await container.doltgresWorkItems.claim({
      id: toWorkItemId(input.id),
      runId: input.runId,
      command: input.command,
      principalId: input.principalId,
    });
    return item;
  } catch (error) {
    rethrowBackendError(error);
  }
}

export async function releaseWorkItem(input: {
  id: string;
  runId: string;
  leaseToken: string;
  principalId: string;
}): Promise<WorkItemLease> {
  const container = getContainer();
  try {
    const item = await container.doltgresWorkItems.release({
      id: toWorkItemId(input.id),
      runId: input.runId,
      leaseToken: input.leaseToken,
      principalId: input.principalId,
    });
    return item;
  } catch (error) {
    rethrowBackendError(error);
  }
}

export async function heartbeatWorkItem(input: {
  id: string;
  runId: string;
  leaseToken: string;
  command?: string;
  principalId: string;
}): Promise<WorkItemLease> {
  const container = getContainer();
  try {
    const item = await container.doltgresWorkItems.heartbeat({
      id: toWorkItemId(input.id),
      runId: input.runId,
      leaseToken: input.leaseToken,
      ...(input.command !== undefined && { command: input.command }),
      principalId: input.principalId,
    });
    return item;
  } catch (error) {
    rethrowBackendError(error);
  }
}

export async function getWorkItemCoordination(id: string): Promise<WorkItemCoordinationOutput> {
  const container = getContainer();
  try {
    const current = await container.doltgresWorkItems.get(toWorkItemId(id));
    if (!current) throw new WorkItemNotFoundError(id);
    return {
      nextAction: nextActionForWorkItem(current),
      session: {
        status: current.claimedByRun ? "active" : "none",
        claimedByRun: current.claimedByRun ?? null,
        claimedByDisplayName: current.claimedByRun ?? null,
        claimedAt: current.claimedAt ?? null,
        lastCommand: current.lastCommand ?? null,
      },
    };
  } catch (error) {
    if (error instanceof WorkItemNotFoundError) throw error;
    rethrowBackendError(error);
  }
}
