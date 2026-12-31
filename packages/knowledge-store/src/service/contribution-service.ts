// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/service/contribution-service`
 * Purpose: Framework-agnostic typed handlers for the knowledge contribution flow.
 * Scope: Pure business logic — idempotency lookup, role gating, confidence cap. Does not contain HTTP, env, or lifecycle code; per-node `route.ts` files adapt these to Next.
 * Invariants: ONE_ADMIN_CHECK (any credential); MERGE_IS_NODE_ADMIN (bug.0044: merge, and close of another's inbox, need the node-admin authority); APPEND_AUTHORITY_IS_THE_DOOR (bug.0019: append is gated by authorize() at the route, never by author equality); CONTRIBUTION_OWNER_CAN_CLOSE; NO_OPEN_CONTRIBUTION_CAP (bug.0061: no per-principal open-contribution limit or pre-create open-count query).
 * Side-effects: none (delegates I/O to KnowledgeContributionPort)
 * Links: https://node-template.cognidao.org/knowledge/knowledge-contribution-flow
 * @public
 */

import type { TocCitationParityReport } from "../contracts.js";
import type {
  ContributionMergePreview,
  ContributionCitationDiffEntry,
  ContributionCommitRecord,
  ContributionDiffEntry,
  ContributionRecord,
  ContributionState,
  KnowledgeContributionEdit,
  KnowledgeEntryInput,
  Principal,
} from "../domain/contribution-schemas.js";
import {
  type KnowledgeGate,
  KnowledgeGateError,
  runGateChain,
} from "../domain/gates/index.js";
import {
  checkNodeAdmin,
  type NodeAdminActor,
  type NodeAdminAuthority,
  NodeAdminRequiredError,
} from "../domain/node-admin.js";
import { isWorkItemEndpointId } from "../domain/schemas.js";
import {
  checkContributionBatchTocParity,
  checkTocCitationParity,
  extractMarkdownKnowledgeLinks,
  type ParityCheckEntryInput,
  toTocParityGateErrors,
} from "../domain/toc-citation-parity.js";
import {
  type ContributionAppendResult,
  ContributionConflictError,
  ContributionForbiddenError,
  ContributionNotFoundError,
  ContributionStateError,
  type ContributionWriteResult,
  type CreateEdoDecisionInput,
  type CreateEdoHypothesisInput,
  type CreateEdoOutcomeInput,
  type KnowledgeContributionPort
} from "../port/contribution.port.js";

export interface CreateBody {
  message: string;
  edits: KnowledgeContributionEdit[];
  idempotencyKey?: string;
}

export interface AppendCommitBody {
  message: string;
  edits: KnowledgeContributionEdit[];
}

/**
 * Body shape for the EDO atomic-batch service methods. Mirrors the existing
 * `CreateBody` shape (message + idempotencyKey) so handlers can use the same
 * routing pattern; the entry/payload-specific fields come from the
 * route's Zod-validated request body.
 */
export type CreateEdoHypothesisBody = Omit<
  CreateEdoHypothesisInput,
  "principal"
>;
export type CreateEdoDecisionBody = Omit<CreateEdoDecisionInput, "principal">;
export type CreateEdoOutcomeBody = Omit<CreateEdoOutcomeInput, "principal">;

export interface ListQuery {
  state?: ContributionState | "all";
  principalId?: string;
  limit?: number;
}

export interface ContributionServiceDeps {
  port: KnowledgeContributionPort;
  canMergeKnowledge: (p: Principal) => boolean;
  /**
   * @deprecated Open-inbox quota enforcement was removed (bug.0061).
   * Accepted and ignored so existing node containers lift the cap on pin-only train adoption.
   */
  rateLimit?: { maxOpenPerPrincipal?: number };
  /**
   * Write-pipeline gates run against every insert/update edit before it is
   * forwarded to the port. Throws `KnowledgeGateError` on failure; the HTTP
   * handler maps that to 400 with structured field-level issues.
   *
   * v0: shape gate only (provenance is stamped by the adapter for the
   * external-contribution path, so cross-field provenance enforcement lives
   * on the internal-write path instead).
   *
   * @default [] (callers pass `V0_CONTRIBUTION_EDIT_GATES` for shape + no_human_quotes)
   */
  gates?: readonly KnowledgeGate[];
  /**
   * Optional fire-and-forget hook invoked after a successful merge. Used by
   * the operator container to mirror the canonical knowledge branch to a
   * Dolt remote (typically DoltHub). The caller MUST own its own error
   * handling — this service deliberately does not await and does not catch.
   * Per task.5069 + https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/runbooks/dolthub-remote-bootstrap.md.
   */
  pushMainOnMerge?: () => Promise<void>;
  /**
   * MERGE_IS_NODE_ADMIN (bug.0044, subsumes GOAL_CHANGE_IS_NODE_ADMIN): the
   * node's one admin authority (OpenFGA `node.administer` on the operator,
   * repo-spec admin wallets on a node without OpenFGA). Every first merge, and
   * a close of another principal's contribution, needs it; absent ⇒ both fail
   * closed with `authz_unavailable` (503). A terminal-merge readback does not.
   *
   * REQUIRED (task.5508): a node that bumps this package without wiring an
   * authority fails typecheck instead of returning 503 on every merge in
   * production (bug.5677). A node with no real authority passes an explicit
   * fail-closed one, e.g. `{ check: async () => ({ ok: false, errorCode:
   * "authz_unavailable", reason: "no_node_admin_authority" }) }`. The runtime
   * undefined guard in `checkNodeAdmin` stays for untyped JS callers.
   */
  nodeAdmin: NodeAdminAuthority;
  /** Canonical public origin of this hub (used to distinguish same-hub vs cross-hub Markdown links). */
  readonly hubOrigin?: string;
  /**
   * When true, `create` and `appendCommit` preflight uncommitted `edits[]` for newly introduced
   * same-hub ToC-to-citations parity errors and reject with `KnowledgeGateError` (`toc_parity`).
   * Default `false` (reporting-only via `diffParity` / `/diff`).
   */
  readonly enforceTocParity?: boolean;
}

export interface ContributionService {
  create(args: {
    principal: Principal;
    body: CreateBody;
  }): Promise<ContributionWriteResult>;
  /**
   * Open a contrib branch and apply a hypothesis atomic batch on it.
   * Mirrors `create()`: idempotency replay, then forwards to the port's
   * `createEdoHypothesis` (or appends to an existing open contribution). Used by the bearer-auth path of
   * `POST /api/v1/edo/hypothesize` to satisfy EDO_BEARER_VIA_CONTRIB_BRANCH.
   */
  createEdoHypothesisContribution(args: {
    principal: Principal;
    body: CreateEdoHypothesisBody;
  }): Promise<ContributionRecord>;
  /** Decision atomic batch on a fresh contrib branch. See `createEdoHypothesisContribution`. */
  createEdoDecisionContribution(args: {
    principal: Principal;
    body: CreateEdoDecisionBody;
  }): Promise<ContributionRecord>;
  /** Outcome atomic batch (+ hypothesis confidence recompute) on a fresh contrib branch. */
  createEdoOutcomeContribution(args: {
    principal: Principal;
    body: CreateEdoOutcomeBody;
  }): Promise<ContributionRecord>;
  appendCommit(args: {
    principal: Principal;
    contributionId: string;
    body: AppendCommitBody;
  }): Promise<ContributionAppendResult>;
  list(args: {
    principal: Principal;
    query: ListQuery;
  }): Promise<ContributionRecord[]>;
  getById(contributionId: string): Promise<ContributionRecord | null>;
  listCommits(contributionId: string): Promise<ContributionCommitRecord[]>;
  diff(contributionId: string): Promise<ContributionDiffEntry[]>;
  /** Native check of the immutable pair (main, branch head); `unavailable` when the port has none. */
  previewMerge(contributionId: string): Promise<ContributionMergePreview>;
  diffCitations(
    contributionId: string
  ): Promise<ContributionCitationDiffEntry[]>;
  /** Compute bounded same-hub ToC-to-citation parity for a contribution's branch diff. */
  diffParity(
    contributionId: string,
    preloaded?: {
      readonly entries?: readonly ContributionDiffEntry[];
      readonly citations?: readonly ContributionCitationDiffEntry[];
    }
  ): Promise<TocCitationParityReport>;
  merge(args: {
    principal: Principal;
    contributionId: string;
    confidencePct?: number;
    /** The acting session for the node-admin check (wallet when it has one). */
    actor?: NodeAdminActor;
  }): Promise<{ commitHash: string }>;
  close(args: {
    principal: Principal;
    contributionId: string;
    reason: string;
    /** The acting session for the node-admin check on another principal's inbox. */
    actor?: NodeAdminActor;
  }): Promise<void>;
}

export function createContributionService(
  deps: ContributionServiceDeps
): ContributionService {
  const gates = deps.gates ?? [];
  const quoteGates = gates.filter((g) => g.name === "no_human_quotes");

  async function gateQuoteText(input: {
    id: string;
    domain: string;
    title: string;
    content: string;
    useWhen?: string | undefined;
    entryType?: string | undefined;
  }): Promise<void> {
    if (quoteGates.length === 0) return;
    const result = await runGateChain(quoteGates, input, {});
    if (!result.ok) {
      throw new KnowledgeGateError(result.errors);
    }
  }

  async function gateEdits(
    edits: KnowledgeContributionEdit[] | undefined
  ): Promise<KnowledgeContributionEdit[] | undefined> {
    if (!edits || edits.length === 0 || gates.length === 0) return edits;
    const out: KnowledgeContributionEdit[] = [];
    for (const edit of edits) {
      // delete + cite + uncite carry no entry payload. Patch carries only
      // useWhen / entryType / evaluateAt; run no_human_quotes when useWhen is set.
      if (
        edit.op === "delete" ||
        edit.op === "cite" ||
        edit.op === "uncite"
      ) {
        out.push(edit);
        continue;
      }
      if (edit.op === "patch") {
        if (edit.entry.useWhen !== undefined) {
          await gateQuoteText({
            id: edit.targetRowId,
            domain: "patch",
            title: "patch",
            content: "patch",
            useWhen: edit.entry.useWhen,
            ...(edit.entry.entryType ? { entryType: edit.entry.entryType } : {}),
          });
        }
        out.push(edit);
        continue;
      }
      const result = await runGateChain(gates, edit.entry, {});
      if (!result.ok) {
        throw new KnowledgeGateError(result.errors);
      }
      // runGateChain widens to KnowledgeWriteCandidate (which extends
      // KnowledgeEntryInput with optional source fields). Strip the
      // candidate-only fields before re-packing the edit.
      const sanitized: KnowledgeEntryInput = {
        ...edit.entry,
        ...result.candidate,
      };
      if (edit.op === "insert") {
        out.push({ op: "insert", entry: sanitized });
      } else {
        out.push({
          op: "update",
          targetRowId: edit.targetRowId,
          entry: sanitized,
        });
      }
    }
    return out;
  }

  async function idempotencyReplay(
    principal: Principal,
    idempotencyKey: string | undefined
  ): Promise<ContributionRecord | null> {
    if (!idempotencyKey) return null;
    const prior = await deps.port.list({
      state: "all",
      principalId: principal.id,
      limit: 100,
    });
    return prior.find((r) => r.idempotencyKey === idempotencyKey) ?? null;
  }

  async function requireNodeAdmin(
    actor: NodeAdminActor,
    action: string
  ): Promise<void> {
    const decision = await checkNodeAdmin(deps.nodeAdmin, actor);
    if (!decision.ok) throw new NodeAdminRequiredError(decision, action);
  }

  async function preflightBatchTocParity(
    ref: string,
    edits: readonly KnowledgeContributionEdit[] | undefined
  ): Promise<void> {
    if (!deps.enforceTocParity || !deps.port.readParityContext || !edits?.length) {
      return;
    }
    const entryIds = new Set<string>();
    const targetIds = new Set<string>();
    const contentIds = new Set<string>();

    for (const edit of edits) {
      if (edit.op === "insert") {
        entryIds.add(edit.entry.id);
        for (const link of extractMarkdownKnowledgeLinks(edit.entry.content, {
          hubOrigin: deps.hubOrigin,
          selfId: edit.entry.id,
        }).sameHub) {
          targetIds.add(link.targetId);
        }
      } else if (edit.op === "update") {
        entryIds.add(edit.entry.id);
        entryIds.add(edit.targetRowId);
        contentIds.add(edit.targetRowId);
        targetIds.add(edit.targetRowId);
        for (const link of extractMarkdownKnowledgeLinks(edit.entry.content, {
          hubOrigin: deps.hubOrigin,
          selfId: edit.entry.id,
        }).sameHub) {
          targetIds.add(link.targetId);
        }
      } else if (edit.op === "patch") {
        entryIds.add(edit.targetRowId);
        contentIds.add(edit.targetRowId);
        targetIds.add(edit.targetRowId);
      } else if (edit.op === "delete") {
        targetIds.add(edit.targetRowId);
      } else if (edit.op === "uncite") {
        entryIds.add(edit.citingId);
        entryIds.add(edit.citedId);
        targetIds.add(edit.citingId);
        targetIds.add(edit.citedId);
        contentIds.add(edit.citingId);
        contentIds.add(edit.citedId);
      }
    }

    const baseCtx = await deps.port.readParityContext({
      ref,
      entryIds: Array.from(entryIds),
      targetIds: Array.from(targetIds),
      includeContentsForIds: Array.from(contentIds),
    });

    // If an untouched entry surfaced via `uncite` links additional targets, load their existence cleanly.
    const extraTargets = new Set<string>();
    if (baseCtx.entriesById) {
      for (const snap of baseCtx.entriesById.values()) {
        for (const link of extractMarkdownKnowledgeLinks(snap.content, {
          hubOrigin: deps.hubOrigin,
          selfId: snap.id,
        }).sameHub) {
          if (!targetIds.has(link.targetId)) extraTargets.add(link.targetId);
        }
      }
    }
    let knownEntryIds = baseCtx.knownEntryIds;
    if (extraTargets.size > 0) {
      const extraCtx = await deps.port.readParityContext({
        ref,
        entryIds: [],
        targetIds: Array.from(extraTargets),
      });
      knownEntryIds = new Set([
        ...baseCtx.knownEntryIds,
        ...extraCtx.knownEntryIds,
      ]);
    }

    const report = checkContributionBatchTocParity({
      edits,
      baseKnownEntryIds: knownEntryIds,
      baseCitations: baseCtx.citations,
      baseEntriesById: baseCtx.entriesById,
      hubOrigin: deps.hubOrigin,
    });
    const gateErrors = toTocParityGateErrors(report);
    if (gateErrors.length > 0) {
      throw new KnowledgeGateError(gateErrors);
    }
  }

  return {
    async create({ principal, body }) {
      const replayed = await idempotencyReplay(principal, body.idempotencyKey);
      if (replayed) return replayed;
      if (!Array.isArray(body.edits) || body.edits.length === 0) {
        throw new KnowledgeGateError([
          {
            gate: "shape",
            field: "edits",
            code: "edits_required",
            message: "contribution create requires at least 1 edit",
          },
        ]);
      }
      const gated = await gateEdits(body.edits);
      await preflightBatchTocParity("main", gated);
      return deps.port.create({
        principal,
        message: body.message,
        edits: gated,
        idempotencyKey: body.idempotencyKey,
      });
    },

    async createEdoHypothesisContribution({ principal, body }) {
      const replayed = await idempotencyReplay(principal, body.idempotencyKey);
      if (replayed) return replayed;
      await gateQuoteText({
        id: body.entry.id,
        domain: body.entry.domain,
        title: body.entry.title,
        content: body.entry.content,
        entryType: "hypothesis",
      });
      // COMPOUNDING_VIA_ONE_OPEN_CONTRIBUTION_PER_PRINCIPAL: if this principal
      // already has an open contribution, append the EDO batch onto its
      // branch so a hypothesize -> decide -> record-outcome chain compounds
      // into one reviewable unit instead of sprawling into N contributions.
      // When no open contribution exists, open a new branch with no cap check.
      const existing = await deps.port.findOpenForPrincipal(principal.id);
      if (existing) {
        return deps.port.appendEdoHypothesis({
          principal,
          contributionId: existing.contributionId,
          ...body,
        });
      }
      return deps.port.createEdoHypothesis({ principal, ...body });
    },

    async createEdoDecisionContribution({ principal, body }) {
      const replayed = await idempotencyReplay(principal, body.idempotencyKey);
      if (replayed) return replayed;
      await gateQuoteText({
        id: body.entry.id,
        domain: body.entry.domain,
        title: body.entry.title,
        content: body.entry.content,
        entryType: "decision",
      });
      const existing = await deps.port.findOpenForPrincipal(principal.id);
      if (existing) {
        return deps.port.appendEdoDecision({
          principal,
          contributionId: existing.contributionId,
          ...body,
        });
      }
      return deps.port.createEdoDecision({ principal, ...body });
    },

    async createEdoOutcomeContribution({ principal, body }) {
      const replayed = await idempotencyReplay(principal, body.idempotencyKey);
      if (replayed) return replayed;
      await gateQuoteText({
        id: body.entry.id,
        domain: body.entry.domain,
        title: body.entry.title,
        content: body.entry.content,
        entryType: "outcome",
      });
      const existing = await deps.port.findOpenForPrincipal(principal.id);
      if (existing) {
        return deps.port.appendEdoOutcome({
          principal,
          contributionId: existing.contributionId,
          ...body,
        });
      }
      return deps.port.createEdoOutcome({ principal, ...body });
    },

    async appendCommit({ principal, contributionId, body }) {
      const record = await deps.port.getById(contributionId);
      if (!record) {
        throw new ContributionNotFoundError(contributionId);
      }
      if (record.state !== "open") {
        throw new ContributionStateError(
          `contribution ${contributionId} is ${record.state}`
        );
      }
      // AUTHORITY_IS_NOT_KIND (bug.0019): who may append is decided at the route
      // door by the one `authorize()` check (scope `knowledge:contribute`), not by
      // comparing the caller to the contribution's author. The author stays as
      // attribution on the record; a re-registered agent is a new principal for
      // the same actor and must not lose its open inboxes.
      const gated = await gateEdits(body.edits);
      await preflightBatchTocParity(record.headCommit ?? record.baseCommit, gated);
      // gateEdits returns undefined only when input was undefined/empty; for
      // appendCommit the schema requires at least 1 edit, so non-null assert.
      return deps.port.appendCommit({
        contributionId,
        principal,
        message: body.message,
        edits: gated ?? body.edits,
      });
    },

    async list({ query }) {
      return deps.port.list({
        state: query.state ?? "open",
        principalId: query.principalId,
        limit: query.limit ?? 20,
      });
    },

    async getById(contributionId) {
      return deps.port.getById(contributionId);
    },

    async listCommits(contributionId) {
      return deps.port.listCommits(contributionId);
    },

    async diff(contributionId) {
      return deps.port.diff(contributionId);
    },

    async previewMerge(contributionId) {
      if (deps.port.previewMerge) return deps.port.previewMerge(contributionId);
      return {
        contributionId,
        status: "unavailable",
        mainCommit: null,
        contributionCommit: null,
        checkedAt: new Date().toISOString(),
        reason: "native_unavailable",
        conflicts: [],
      };
    },

    async diffCitations(contributionId) {
      return deps.port.diffCitations(contributionId);
    },

    async diffParity(contributionId, preloaded) {
      const record = await deps.port.getById(contributionId);
      if (!record) {
        throw new ContributionNotFoundError(contributionId);
      }
      const [entries, citationDiff] = await Promise.all([
        preloaded?.entries
          ? Promise.resolve(preloaded.entries)
          : deps.port.diff(contributionId),
        preloaded?.citations
          ? Promise.resolve(preloaded.citations)
          : deps.port.diffCitations(contributionId),
      ]);

      const entryMap = new Map<string, ParityCheckEntryInput>();
      const targetIds = new Set<string>();

      for (const e of entries) {
        if (e.changeType === "removed") continue;
        const content = e.after?.content;
        if (typeof content !== "string") continue;
        const beforeContent =
          e.before &&
          typeof e.before.content === "string" &&
          e.before.entryType !== "html"
            ? e.before.content
            : null;
        entryMap.set(e.rowId, {
          id: e.rowId,
          entryType:
            typeof e.after?.entryType === "string" ? e.after.entryType : null,
          content,
          beforeContent,
          isAdded: e.changeType === "added",
        });
        for (const link of extractMarkdownKnowledgeLinks(content, {
          hubOrigin: deps.hubOrigin,
          selfId: e.rowId,
        }).sameHub) {
          targetIds.add(link.targetId);
        }
        if (beforeContent !== null) {
          for (const link of extractMarkdownKnowledgeLinks(beforeContent, {
            hubOrigin: deps.hubOrigin,
            selfId: e.rowId,
          }).sameHub) {
            targetIds.add(link.targetId);
          }
        }
      }

      const removedEdgeEndpoints = new Set<string>();
      for (const c of citationDiff) {
        if (c.changeType !== "removed" || c.citationType === "tracks") continue;
        if (!entryMap.has(c.citingId) && !isWorkItemEndpointId(c.citingId)) {
          removedEdgeEndpoints.add(c.citingId);
        }
        if (!entryMap.has(c.citedId) && !isWorkItemEndpointId(c.citedId)) {
          removedEdgeEndpoints.add(c.citedId);
        }
      }

      if (!deps.port.readParityContext) {
        const diffActiveCitations = citationDiff
          .filter((c) => c.changeType !== "removed")
          .map((c) => ({
            citingId: c.citingId,
            citedId: c.citedId,
            citationType: c.citationType,
          }));
        return checkTocCitationParity({
          entries: Array.from(entryMap.values()),
          citations: diffActiveCitations,
          hubOrigin: deps.hubOrigin,
        });
      }

      const toRef = record.headCommit ?? record.baseCommit;
      const allEntryIds = Array.from(
        new Set([...entryMap.keys(), ...removedEdgeEndpoints])
      );
      const allTargetIds = Array.from(
        new Set([...targetIds, ...removedEdgeEndpoints])
      );
      const uncitedIds = Array.from(removedEdgeEndpoints);

      const [toCtx, baseCtx] = await Promise.all([
        deps.port.readParityContext({
          ref: toRef,
          entryIds: allEntryIds,
          targetIds: allTargetIds,
          includeContentsForIds: uncitedIds,
        }),
        toRef !== record.baseCommit
          ? deps.port.readParityContext({
              ref: record.baseCommit,
              entryIds: allEntryIds,
              targetIds: allTargetIds,
            })
          : Promise.resolve(undefined),
      ]);

      const allTargetIdSet = new Set(allTargetIds);
      const extraTargets = new Set<string>();
      if (toCtx.entriesById) {
        for (const snap of toCtx.entriesById.values()) {
          if (entryMap.has(snap.id)) continue;
          entryMap.set(snap.id, {
            id: snap.id,
            entryType: snap.entryType,
            content: snap.content,
            beforeContent: snap.content,
            isAdded: false,
          });
          for (const link of extractMarkdownKnowledgeLinks(snap.content, {
            hubOrigin: deps.hubOrigin,
            selfId: snap.id,
          }).sameHub) {
            if (!allTargetIdSet.has(link.targetId)) {
              extraTargets.add(link.targetId);
            }
          }
        }
      }

      let knownAfter = toCtx.knownEntryIds;
      let knownBefore = baseCtx?.knownEntryIds ?? toCtx.knownEntryIds;
      if (extraTargets.size > 0) {
        const extraIdList = Array.from(extraTargets);
        const [extraTo, extraBase] = await Promise.all([
          deps.port.readParityContext({
            ref: toRef,
            entryIds: [],
            targetIds: extraIdList,
          }),
          toRef !== record.baseCommit
            ? deps.port.readParityContext({
                ref: record.baseCommit,
                entryIds: [],
                targetIds: extraIdList,
              })
            : Promise.resolve(undefined),
        ]);
        knownAfter = new Set([...knownAfter, ...extraTo.knownEntryIds]);
        knownBefore = new Set([
          ...knownBefore,
          ...(extraBase?.knownEntryIds ?? extraTo.knownEntryIds),
        ]);
      }

      return checkTocCitationParity({
        entries: Array.from(entryMap.values()),
        citations: toCtx.citations,
        baseCitations: baseCtx?.citations,
        knownEntryIds: knownAfter,
        baseKnownEntryIds: knownBefore,
        hubOrigin: deps.hubOrigin,
      });
    },

    async merge({ principal, contributionId, confidencePct, actor }) {
      if (!deps.canMergeKnowledge(principal)) {
        throw new ContributionForbiddenError("merge requires node admin");
      }
      // A terminal receipt is readback of an already-authorized durable write.
      // Its branch may be reaped and its node-admin authority unavailable now.
      const record = await deps.port.getById(contributionId);
      if (record?.state === "merged" && record.mergedCommit) {
        return deps.port.merge({ contributionId, principal, confidencePct });
      }
      // MERGE_GATE_ON_RAW_DIFF + MERGE_EXPECTED_HEAD: gate on the raw ids at
      // the current head, then merge only if that head is still the branch head.
      const touched = await deps.port.touchedIds(contributionId);
      if (
        !touched ||
        typeof touched.headCommit !== "string" ||
        !touched.headCommit.trim() ||
        !Array.isArray(touched.knowledgeIds) ||
        !Array.isArray(touched.citations) ||
        touched.knowledgeIds.some(
          (id) => typeof id !== "string" || !id.trim()
        ) ||
        touched.citations.some(
          (edge) =>
            !edge ||
            [edge.citingId, edge.citedId, edge.citationType].some(
              (value) => typeof value !== "string" || !value.trim()
            )
        )
      ) {
        throw new ContributionConflictError(
          "Contribution authorization diff is unproven",
          "CONTRIBUTION_MERGE_FAILED"
        );
      }
      // MERGE_IS_NODE_ADMIN (bug.0044): a signed-in human is not enough. Every
      // first merge needs the node's admin authority, goal-layer or not; absent
      // authority fails closed 503. Runs after the raw-diff read pins the head
      // and before the merge, so a head that moves during the check is rejected
      // by expectedHeadCommit. This subsumes the goal-layer check.
      await requireNodeAdmin(
        actor ?? { userId: principal.id },
        "knowledge.contributions.merge"
      );
      const result = await deps.port.merge({
        contributionId,
        principal,
        confidencePct,
        expectedHeadCommit: touched.headCommit,
      });
      // Best-effort mirror. Caller wraps with its own .catch — service stays
      // framework-agnostic and never blocks the merge response on the push.
      if (deps.pushMainOnMerge) {
        void deps.pushMainOnMerge();
      }
      return result;
    },

    async close({ principal, contributionId, reason, actor }) {
      const record = await deps.port.getById(contributionId);
      if (!record) {
        throw new ContributionNotFoundError(contributionId);
      }
      // The owner is the user id, whatever the credential: a session and a bearer on one user own the same inbox (SAME_DOOR).
      const ownsContribution = record.principalId === principal.id;
      if (!ownsContribution) {
        if (!deps.canMergeKnowledge(principal)) {
          throw new ContributionForbiddenError("close requires node admin");
        }
        // MERGE_IS_NODE_ADMIN (bug.0044): closing another principal's inbox
        // is a reviewer act, so it needs the node-admin authority too.
        await requireNodeAdmin(
          actor ?? { userId: principal.id },
          "knowledge.contributions.close"
        );
      }
      return deps.port.close({ contributionId, principal, reason });
    }
  };
}

/**
 * @deprecated Kind-based v0 merge gate (`p.kind === "user"`). Violates
 * `AUTHORITY_IS_NOT_KIND` for AI-only nodes and scoped merge roles. Callers
 * should pass `canMergeKnowledge: () => true` and wire `nodeAdmin`
 * (`MERGE_IS_NODE_ADMIN`) instead. Retained for backward source compatibility.
 */
export function defaultCanMergeKnowledge(p: Principal): boolean {
  return p.kind === "user";
}
