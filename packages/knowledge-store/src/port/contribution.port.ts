// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/port/contribution.port`
 * Purpose: Port interface for external-agent knowledge contributions backed by Dolt branches.
 * Scope: Interface + typed error classes. Does not contain implementation, I/O, or framework dependencies.
 * Invariants: EXTERNAL_CONTRIB_VIA_BRANCH, EDO_BEARER_VIA_CONTRIB_BRANCH, ONE_ADMIN_CHECK, PATCH_CARRIES_NO_CONTENT.
 *   Appending is gated at the route by the `knowledge:contribute` authorize() check, not by author equality (bug.0019); closing is allowed for the contribution owner or an admin; merge requires an admin session.
 *   Bearer-authenticated EDO writes (hypothesis/decision/outcome) MUST open a
 *   contrib branch — the dedicated `createEdo*` methods apply the multi-row
 *   atomic batch on that branch with one Dolt commit per batch.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-contribution-flow, https://node-template.cognidao.org/knowledge/knowledge-write-contract
 * @public
 */

import type {
  ContributionCitationDiffEntry,
  ContributionMergePreview,
  ContributionCommitRecord,
  ContributionDiffEntry,
  ContributionRecord,
  ContributionState,
  KnowledgeContributionEdit,
  Principal,
  WrittenRowConfidence,
} from "../domain/contribution-schemas.js";
import type { ParityCitationEdge } from "../domain/toc-citation-parity.js";

/**
 * Inputs for a hypothesis atomic batch (hypothesis row + N evidence_for
 * citations + commit), applied on a fresh contrib branch.
 * Mirrors `HypothesizeParams` minus principal-derived source fields, which
 * the adapter stamps from the contribution context.
 */
export interface CreateEdoHypothesisInput {
  principal: Principal;
  message: string;
  idempotencyKey?: string;
  entry: {
    id: string;
    domain: string;
    title: string;
    content: string;
    evaluateAt: Date;
    resolutionStrategy?: string | null;
    tags?: string[];
    confidencePct?: number;
  };
  evidenceForIds?: string[];
}

/**
 * Inputs for a decision atomic batch (decision row + 1 derives_from citation
 * + commit), applied on a fresh contrib branch.
 */
export interface CreateEdoDecisionInput {
  principal: Principal;
  message: string;
  idempotencyKey?: string;
  entry: {
    id: string;
    domain: string;
    title: string;
    content: string;
    tags?: string[];
    confidencePct?: number;
  };
  derivesFromHypothesisId: string;
}

/**
 * Inputs for an outcome atomic batch (outcome row + 1 validates/invalidates
 * citation + hypothesis confidence recompute + commit), applied on a fresh
 * contrib branch.
 */
export interface CreateEdoOutcomeInput {
  principal: Principal;
  message: string;
  idempotencyKey?: string;
  entry: {
    id: string;
    domain: string;
    title: string;
    content: string;
    tags?: string[];
    confidencePct?: number;
  };
  hypothesisId: string;
  edge: "validates" | "invalidates";
}

/** A created inbox plus the confidence each written row stored (empty on an idempotent replay). */
export type ContributionWriteResult = ContributionRecord & {
  writtenRows?: WrittenRowConfidence[];
};

/** An appended commit plus the confidence each written row stored. */
export type ContributionAppendResult = ContributionCommitRecord & {
  writtenRows?: WrittenRowConfidence[];
};

export interface KnowledgeContributionPort {
  create(input: {
    principal: Principal;
    message: string;
    edits?: KnowledgeContributionEdit[];
    idempotencyKey?: string;
  }): Promise<ContributionWriteResult>;

  appendCommit(input: {
    contributionId: string;
    principal: Principal;
    message: string;
    edits: KnowledgeContributionEdit[];
  }): Promise<ContributionAppendResult>;

  /**
   * Open a contrib branch and apply a hypothesis + N evidence_for citations
   * + single Dolt commit on that branch. Enforces the same adapter-layer
   * invariants as `EdoCapability.hypothesize` (HYPOTHESIS_HAS_EVALUATE_AT,
   * CITATION_TARGET_EXISTS_AT_WRITE, EDGE_TYPE_MATCHES_CITED_ENTRY_TYPE).
   * Returns the open `ContributionRecord`; main is unmodified until merge.
   */
  createEdoHypothesis(
    input: CreateEdoHypothesisInput
  ): Promise<ContributionRecord>;

  /**
   * Open a contrib branch and apply a decision + derives_from citation +
   * single Dolt commit on that branch. The citation target (hypothesisId)
   * must already exist on `main` (the branch base) — cross-branch lookups
   * are not yet supported.
   */
  createEdoDecision(input: CreateEdoDecisionInput): Promise<ContributionRecord>;

  /**
   * Open a contrib branch and apply an outcome + validates/invalidates
   * citation + hypothesis confidence recompute + single Dolt commit on that
   * branch. The cited hypothesis must already exist on `main`. Confidence
   * recompute is performed inside the branch so the reviewer sees the new
   * value pre-merge.
   */
  createEdoOutcome(input: CreateEdoOutcomeInput): Promise<ContributionRecord>;

  /**
   * Returns an existing open contribution for the principal, or null. Used by
   * the service to decide append-to-existing vs open-new on EDO writes so a
   * hypothesize -> decide -> record-outcome chain compounds onto one branch
   * when an open contribution exists. Does not cap open contributions
   * (NO_OPEN_CONTRIBUTION_CAP, bug.0061).
   */
  findOpenForPrincipal(principalId: string): Promise<ContributionRecord | null>;

  /**
   * Append a hypothesis + N evidence_for citations + single Dolt commit to
   * an existing open contribution's branch. Same invariants as
   * createEdoHypothesis. Bumps commitCount + headCommit; the reviewer sees
   * the whole chain on one branch.
   */
  appendEdoHypothesis(
    input: CreateEdoHypothesisInput & { contributionId: string }
  ): Promise<ContributionRecord>;

  appendEdoDecision(
    input: CreateEdoDecisionInput & { contributionId: string }
  ): Promise<ContributionRecord>;

  appendEdoOutcome(
    input: CreateEdoOutcomeInput & { contributionId: string }
  ): Promise<ContributionRecord>;

  list(query: {
    state: ContributionState | "all";
    principalId?: string;
    limit: number;
  }): Promise<ContributionRecord[]>;

  getById(contributionId: string): Promise<ContributionRecord | null>;

  listCommits(contributionId: string): Promise<ContributionCommitRecord[]>;

  diff(contributionId: string): Promise<ContributionDiffEntry[]>;

  /**
   * Optional native check of the immutable committed pair (main, branch head).
   * A port without it makes the service answer `unavailable`. Never mutates.
   */
  previewMerge?(contributionId: string): Promise<ContributionMergePreview>;

  /**
   * CITATION_DIFF_FOR_REVIEW: every citation edge the contribution adds,
   * removes or re-contexts between its base and current head, ordered by
   * (citingId, citationType, citedId). The review surface shows these beside
   * `diff`, so an edge-only inbox is never shown as empty.
   */
  diffCitations(contributionId: string): Promise<ContributionCitationDiffEntry[]>;

  /**
   * MERGE_GATE_ON_RAW_DIFF: every knowledge row id and citation edge the
   * contribution changes between its base and current head, read from the raw
   * Dolt diff (not the display diff), plus that head. Feeds the merge gate and
   * its expected-head check.
   */
  touchedIds(contributionId: string): Promise<ContributionTouchedIds>;

  /**
   * Complete chunked `AS OF <ref>` snapshot of knowledge existence, optional entry contents,
   * and all incident citations for checked entries (no `LIMIT` truncation).
   */
  readParityContext?(input: ReadParityContextInput): Promise<ParityContext>;

  merge(input: {
    contributionId: string;
    principal: Principal;
    confidencePct?: number;
    /**
     * MERGE_EXPECTED_HEAD: refuse (ContributionConflictError) when the branch
     * head moved after the caller's review/gate read, so a commit appended
     * between the gate and the merge can never ride along.
     */
    expectedHeadCommit?: string;
  }): Promise<{ commitHash: string }>;

  close(input: {
    contributionId: string;
    principal: Principal;
    reason: string;
  }): Promise<void>;
}

/** Raw ids a contribution touches between its base and `headCommit`. */
export interface ContributionTouchedIds {
  readonly headCommit: string;
  readonly knowledgeIds: readonly string[];
  readonly citations: readonly {
    readonly citingId: string;
    readonly citedId: string;
    readonly citationType: string;
  }[];
}

export interface ParityEntrySnapshot {
  readonly id: string;
  readonly entryType: string;
  readonly content: string;
}

export interface ReadParityContextInput {
  readonly ref: string;
  readonly entryIds: readonly string[];
  readonly targetIds: readonly string[];
  readonly includeContentsForIds?: readonly string[] | undefined;
}

export interface ParityContext {
  readonly knownEntryIds: ReadonlySet<string>;
  readonly citations: readonly ParityCitationEdge[];
  readonly entriesById?: ReadonlyMap<string, ParityEntrySnapshot> | undefined;
}

export class ContributionConflictError extends Error {
  readonly code?: string | undefined;
  constructor(message: string, code?: string) {
    super(message);
    this.name = "ContributionConflictError";
    this.code = code;
  }
}

export class ContributionNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContributionNotFoundError";
  }
}

export class ContributionStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContributionStateError";
  }
}

/**
 * @deprecated `createContributionService` no longer enforces a per-principal
 * open-contribution cap or throws this error (bug.0061). Retained for source
 * compatibility with route error-mappers during pin-only fleet adoption.
 */
export class ContributionQuotaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContributionQuotaError";
  }
}

export class ContributionForbiddenError extends Error {
  constructor(message: string = "forbidden") {
    super(message);
    this.name = "ContributionForbiddenError";
  }
}

/**
 * PATCH_IS_NOT_EMPTY — an `op:'patch'` edit named no settable field.
 *
 * The wire schema already rejects this (`KnowledgeContributionEditSchema`
 * superRefine), so reaching the adapter means a caller bypassed the contract.
 * Thrown rather than issuing an UPDATE with an empty SET clause, so a no-op
 * can never be acknowledged as an applied write. Maps to HTTP 400.
 */
export class EmptyKnowledgePatchError extends Error {
  readonly targetRowId: string;
  constructor(targetRowId: string, settableFields: readonly string[]) {
    super(
      `patch for '${targetRowId}' set no fields; must set at least one of: ${settableFields.join(", ")}`
    );
    this.name = "EmptyKnowledgePatchError";
    this.targetRowId = targetRowId;
  }
}
