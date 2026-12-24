// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

export class WorkItemLeaseConflictError extends Error {
  constructor(public readonly id: string) {
    super(`Work item is claimed by another principal or lease: ${id}`);
    this.name = "WorkItemLeaseConflictError";
  }
}

/**
 * Why the store answered busy (task.0162): the closed set a node logs and returns as the 503 `code`.
 * Every `WorkItemsBusyError` names one; `backendUnavailableReason` reads it back by error name.
 */
export type WorkItemsBusyReason =
  | "capacity_held"
  | "queue_timeout"
  | "writer_settling"
  /** Any transport failure before the first writer-lock request (timeout, reset, EPIPE): retryable, no native effect. */
  | "connect_timeout"
  | "lock_contended"
  | "writer_admission"
  | "evidence_preserved"
  | "reconcile_unavailable"
  | "read_timeout"
  | "read_connection_lost"
  | "not_configured"
  | "outcome_unknown";

export class WorkItemsBusyError extends Error {
  constructor(
    message: string,
    readonly reason: WorkItemsBusyReason
  ) {
    super(message);
    this.name = "WorkItemsBusyError";
  }
}

/** Native work still owns capacity; caller retries must not create a replacement. */
export class WorkItemsCapacityError extends WorkItemsBusyError {
  readonly code = "work_items_native_capacity_held" as const;
  constructor(readonly nativeState: "pending" | "unknown") {
    super(
      `Work-item native capacity is ${nativeState}; retry after settlement`,
      "capacity_held"
    );
  }
}

/** Durable identities are never reused; cancel the versioned row instead. */
export class WorkItemDeletionRetiredError extends Error {
  constructor() {
    super(
      "Work-item hard deletion is retired; PATCH status=cancelled to preserve identity and provenance"
    );
    this.name = "WorkItemDeletionRetiredError";
  }
}

/** Current intent may have committed; inspect its durable branch before any replay. */
export class WorkItemWriteOutcomeUnknownError extends Error {
  readonly code = "work_item_write_outcome_unknown" as const;
  readonly retryable = false;
  constructor(
    readonly operationId: string,
    readonly branch: string,
    readonly commitHash?: string,
    readonly itemId?: string
  ) {
    super(
      `Work-item write outcome requires inspection; do not replay ${operationId}. Inspect main and ${branch} using the operation receipt.`
    );
    this.name = "WorkItemWriteOutcomeUnknownError";
  }
  get receipt(): {
    code: string;
    retryable: false;
    lookup: Readonly<Record<string, string | null>>;
  } {
    return {
      code: this.code,
      retryable: false,
      lookup: {
        operationId: this.operationId,
        branch: this.branch,
        commitHash: this.commitHash ?? null,
        itemId: this.itemId ?? null,
      },
    };
  }
}

/** A requested revision no longer matches; no content commit was made. */
export class WorkItemRevisionConflictError extends Error {
  constructor(
    public readonly id: string,
    public readonly expectedRevision: number,
    public readonly currentRevision: number
  ) {
    super(
      `Work item revision conflict: ${id} expected revision ${expectedRevision}, current ${currentRevision}`
    );
    this.name = "WorkItemRevisionConflictError";
  }
}

/** A `scores` write broke the package bounds (`parseWorkItemScores`); nothing was written. */
export class WorkItemScoresInvalidError extends Error {
  readonly code = "work_item_scores_invalid" as const;
  constructor(
    readonly issues: ReadonlyArray<{
      readonly code: string;
      readonly path: readonly string[];
      readonly message: string;
    }>
  ) {
    super(
      `Invalid work-item scores: ${issues
        .map((issue) =>
          issue.path.length
            ? `${issue.path.join(".")}: ${issue.message}`
            : issue.message
        )
        .join("; ")}`
    );
    this.name = "WorkItemScoresInvalidError";
  }
}

/**
 * A move is refused (task.0122): the exit artifact or fact it needs is missing or stale, or the move is
 * not allowed at all (a jump, an exit from done or cancelled, into a legacy status). Nothing was written. `missing` is the
 * artifact kind or fact (`GateMissing`).
 */
export class WorkItemGateUnmetError extends Error {
  readonly code = "gate_unmet" as const;
  constructor(
    readonly id: string,
    readonly from: string,
    readonly to: string,
    readonly missing: string
  ) {
    super(
      `Work item ${id} cannot move from ${from} to ${to}: gate unmet (${missing})`
    );
    this.name = "WorkItemGateUnmetError";
  }
}

/** A fact the gate needs (the PR's head and merge state, an inbox head) could not be read. Nothing was written; retry. */
export class WorkItemGateFactsUnavailableError extends Error {
  readonly code = "gate_facts_unavailable" as const;
  constructor(
    readonly id: string,
    readonly from: string,
    readonly to: string,
    readonly missing: string
  ) {
    super(
      `Work item ${id} cannot move from ${from} to ${to}: could not read ${missing}; retry shortly`
    );
    this.name = "WorkItemGateFactsUnavailableError";
  }
}

/** A write introduced or duplicated a human chat quote or authority stamp (`NO_HUMAN_QUOTES`). Nothing was written. */
export class WorkItemHumanQuoteForbiddenError extends Error {
  readonly code = "human_quote_forbidden" as const;
  constructor(readonly fields: readonly ("title" | "summary" | "outcome")[]) {
    super(
      "Human chat quotes and authority stamps are forbidden in work items. Distill goal and invariants; put requester provenance in commit history."
    );
    this.name = "WorkItemHumanQuoteForbiddenError";
  }
}
