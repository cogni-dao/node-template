// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/domain/contribution-schemas`
 * Purpose: Zod schemas for the external-agent knowledge contribution flow.
 * Scope: Pure validation schemas used by port, adapter, service, and HTTP contracts. Does not contain I/O, business logic, or framework dependencies.
 * Invariants:
 *   - EXTERNAL_CONTRIB_VIA_BRANCH (per knowledge-data-plane spec).
 *   - PATCH_CARRIES_ONLY_UNGATED_FIELDS: the `patch` op's partial carries
 *     `useWhen`, `entryType`, and `evaluateAt`. Every shape/provenance-governed
 *     field (`title`, `tags`, `content`, `id`, `sourceType`, `sourceRef`) and
 *     `domain` are absent from the shape, so `patch` cannot route around those
 *     gates. When `useWhen` is patched, `noHumanQuotesGate` still runs on
 *     `entry.useWhen`. See `KnowledgeEntryPatchSchema`.
 *   - PATCH_IS_NOT_EMPTY: a `patch` with no settable field is a typed
 *     validation error, never a silent no-op write.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-contribution-flow
 * @public
 */

import { z } from "zod";

import { ResolutionStrategySchema } from "./schemas.js";

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export const ContributionMessageSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine(
    (s) => !hasControlCharacter(s),
    "message must be a single line without control characters"
  );

export const PrincipalKindSchema = z.enum(["agent", "user"]);
export type PrincipalKind = z.infer<typeof PrincipalKindSchema>;

export const PrincipalSchema = z.object({
  id: z.string().min(1),
  kind: PrincipalKindSchema,
  role: z.string().optional(),
  name: z.string().optional(),
});
export type Principal = z.infer<typeof PrincipalSchema>;

/**
 * Stable atom address. Retrieval semantics belong in domain/title/useWhen/
 * tags/citations; the id provides durable exact lookup and edge identity.
 * Knowledge writes never synthesize one because a generated id hides the
 * recall/dedup decision that must happen before a new atom is created.
 */
const KNOWLEDGE_ENTRY_ID_GUIDANCE =
  "id is required; choose a stable atom address: 2–40 characters, 1–4 lowercase alphanumeric segments joined by hyphens; see knowledge-atom-identity";

export const KnowledgeEntryIdSchema = z
  .string({ error: KNOWLEDGE_ENTRY_ID_GUIDANCE })
  .min(2, KNOWLEDGE_ENTRY_ID_GUIDANCE)
  .max(40, KNOWLEDGE_ENTRY_ID_GUIDANCE)
  .regex(/^[a-z0-9]+(-[a-z0-9]+){0,3}$/, KNOWLEDGE_ENTRY_ID_GUIDANCE);

export const KnowledgeEntryInputSchema = z.object({
  id: KnowledgeEntryIdSchema,
  domain: z.string().min(1).max(64),
  entityId: z.string().max(128).optional(),
  title: z.string().min(1).max(256),
  content: z.string().min(1).max(65536),
  useWhen: z.string().min(1).max(320).optional(),
  entryType: z.string().min(1).max(64).optional(),
  /**
   * Optional confidence, chosen by the hub guide `knowledge-confidence-guide`.
   * Range-checked here; the other guards live in `resolveContributionConfidence`.
   */
  confidencePct: z.number().int().min(1).max(95).optional(),
  tags: z.array(z.string().max(64)).max(32).optional(),
  /**
   * ISO datetime — a hypothesis's appointment with truth or a goal's `By:`
   * deadline. Required by the adapter when `entryType` is `hypothesis` or
   * `goal` (HYPOTHESIS_HAS_EVALUATE_AT). Lets a goal or bet be
   * proposed through a focused inbox (bug.5504). Kept a string on the wire;
   * the adapter converts it to a timestamp at write.
   */
  evaluateAt: z.string().datetime({ offset: true }).optional(),
  /** Namespaced resolver id on hypothesis rows (`agent`, `metric:<kpi-id>`, …). */
  resolutionStrategy: ResolutionStrategySchema.optional(),
  metricSpec: z.record(z.string(), z.unknown()).nullable().optional(),
  kpiBindings: z.array(z.record(z.string(), z.unknown())).max(20).nullable().optional(),
});
export type KnowledgeEntryInput = z.infer<typeof KnowledgeEntryInputSchema>;

/**
 * The `patch` op's partial.
 *
 * **`PATCH_CARRIES_ONLY_UNGATED_FIELDS` — the rule that decides what is in
 * here: a field may be patched only if no write gate governs it.** The gate
 * chain (`V0_DETERMINISTIC_GATES`) validates a COMPLETE `KnowledgeEntryInput`,
 * so it cannot run against a partial. Rather than let `patch` bypass it, the
 * partial is narrowed to the fields the chain has no opinion about:
 *
 *   - `useWhen` — governed by `noHumanQuotesGate` when patched (other rules are
 *     tracked separately in task.5204); shape/provenance rules do not run on partials.
 *   - `entryType` — governed by nothing in the v0 gates.
 *
 * Everything the gates do govern is ABSENT FROM THE SHAPE, not merely optional:
 *
 *   - **`content` (shape gate: `CONTENT_MIN`).** Refining a retrieval trigger is
 *     the most frequent intended edit; before this op the only way to do it was
 *     `op:'update'`, which requires a full `KnowledgeEntryInputSchema` and
 *     therefore replays up to 64 KiB of body — so any drift or truncation in
 *     that resend silently clobbered `content`. Keeping the field out of the
 *     type means no `patch`, however stale or malformed, can reach the `content`
 *     column.
 *   - **`title` (shape gate: 3–60 chars, no trailing punctuation, no ` · ` /
 *     ` — ` / ` -- ` section separator).** Those rules keep a title an atomic
 *     claim; a patch that skipped them would be a hole in the floor.
 *   - **`tags` (shape gate: ≤16 tags, each 1–32 chars).**
 *   - **`id` (shape gate: kebab slug, 1–4 segments) and `sourceType` /
 *     `sourceRef` (provenance gate).** The adapter stamps provenance itself.
 *   - **`domain`** — ungated, but still excluded: moving an entry between
 *     shelves is a separately reviewable decision, not a side-effect of
 *     sharpening a trigger.
 *
 * Editing any of those stays `op:'update'`, where the caller states that intent
 * explicitly and the gate chain runs.
 *
 * `z.strictObject` so an unknown key — a hopeful `content`, `title`, or `tags` —
 * is a loud 400 instead of being dropped, which would let a caller believe a
 * write landed when it structurally could not.
 */
export const KnowledgeEntryPatchSchema = z.strictObject({
  useWhen: z.string().min(1).max(320).optional(),
  entryType: z.string().min(1).max(64).optional(),
  /** ISO datetime — a goal's `By:` deadline / a hypothesis's resolution date. */
  evaluateAt: z.string().datetime({ offset: true }).optional(),
});
export type KnowledgeEntryPatch = z.infer<typeof KnowledgeEntryPatchSchema>;

/** The fields a `patch` may set. Single source for the empty-partial check. */
export const KNOWLEDGE_ENTRY_PATCH_FIELDS = [
  "useWhen",
  "entryType",
  "evaluateAt",
] as const satisfies readonly (keyof KnowledgeEntryPatch)[];

/** True when a parsed patch names at least one field to set. */
export function knowledgeEntryPatchIsEmpty(
  patch: KnowledgeEntryPatch
): boolean {
  return KNOWLEDGE_ENTRY_PATCH_FIELDS.every(
    (field) => patch[field] === undefined
  );
}

/**
 * Citation edge types writable through the generic contribution flow. These
 * are the non-temporal knowledge edges from `CitationTypeSchema` (domain
 * `schemas.ts`); the hypothesis-loop edges (`evidence_for`, `derives_from`,
 * `validates`, `invalidates`) are deliberately excluded — those carry the
 * `EDGE_TYPE_MATCHES_CITED_ENTRY_TYPE` hypothesis-target invariant and stay
 * behind the dedicated `/api/v1/edo/*` endpoints. Keeping the primitive
 * (a typed `citing → cited` edge) and only widening which types a generic
 * contribution may write is the reuse-over-bespoke choice.
 */
export const ContributionCitationTypeSchema = z.enum([
  "supports",
  "contradicts",
  "extends",
  "supersedes",
  "tracks",
]);
export type ContributionCitationType = z.infer<
  typeof ContributionCitationTypeSchema
>;

export const KnowledgeContributionEditSchema = z
  .discriminatedUnion("op", [
    z.object({ op: z.literal("insert"), entry: KnowledgeEntryInputSchema }),
    z.object({
      op: z.literal("update"),
      targetRowId: z.string().min(1).max(256),
      entry: KnowledgeEntryInputSchema,
    }),
    z.object({
      op: z.literal("patch"),
      targetRowId: z.string().min(1).max(256),
      entry: KnowledgeEntryPatchSchema,
    }),
    z.object({
      op: z.literal("delete"),
      targetRowId: z.string().min(1).max(256),
      reason: z.string().min(1).max(512),
    }),
    z.object({
      op: z.literal("cite"),
      citingId: z.string().min(1).max(256),
      citedId: z.string().min(1).max(256),
      citationType: ContributionCitationTypeSchema,
      context: z.string().max(512).optional(),
    }),
    z.object({
      op: z.literal("uncite"),
      citingId: z.string().min(1).max(256),
      citedId: z.string().min(1).max(256),
      citationType: ContributionCitationTypeSchema,
      reason: z.string().min(1).max(512),
    }),
  ])
  .superRefine((edit, ctx) => {
    // PATCH_IS_NOT_EMPTY: `{op:'patch', entry:{}}` parses structurally (every
    // field is optional) but would issue an UPDATE with no SET clause. Reject
    // it at the wire so the caller gets a typed 400 naming the settable
    // fields, rather than a 200 for a write that never happened.
    if (edit.op === "patch" && knowledgeEntryPatchIsEmpty(edit.entry)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `patch must set at least one of: ${KNOWLEDGE_ENTRY_PATCH_FIELDS.join(", ")}. A patch deliberately carries only ungated fields — use op:'update' for content, title, tags or domain, which the write gates govern.`,
        path: ["entry"],
      });
    }
    // A self-referential edge would let a row support/contradict its own
    // confidence — reject at the wire rather than in the adapter.
    if (edit.op === "cite" && edit.citingId === edit.citedId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "cite edge cannot be self-referential (citingId === citedId)",
        path: ["citedId"],
      });
    }
    // Reject mismatched update target ids before reaching the adapter so callers
    // never think they renamed a row when only targetRowId is updated.
    if (edit.op === "update" && edit.entry.id !== edit.targetRowId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "update entry.id must match targetRowId",
        path: ["entry", "id"],
      });
    }
  });
export type KnowledgeContributionEdit = z.infer<
  typeof KnowledgeContributionEditSchema
>;

/** The confidence a contribution edit stored for one row, reported back to the writer. */
export const WrittenRowConfidenceSchema = z.object({
  rowId: z.string(),
  op: z.enum(["insert", "update"]),
  confidencePct: z.number().int(),
  /** Present only when the caller's value was not stored as sent. */
  requestedPct: z.number().int().optional(),
});
export type WrittenRowConfidence = z.infer<typeof WrittenRowConfidenceSchema>;

export const ContributionStateSchema = z.enum(["open", "merged", "closed"]);
export type ContributionState = z.infer<typeof ContributionStateSchema>;

export const ContributionRecordSchema = z.object({
  contributionId: z.string(),
  branch: z.string(),
  baseCommit: z.string(),
  headCommit: z.string().nullable(),
  commitCount: z.number().int(),
  state: ContributionStateSchema,
  principalKind: PrincipalKindSchema,
  principalId: z.string(),
  message: z.string(),
  mergedCommit: z.string().nullable(),
  closedReason: z.string().nullable(),
  idempotencyKey: z.string().nullable(),
  createdAt: z.string(),
  resolvedAt: z.string().nullable(),
  resolvedBy: z.string().nullable(),
});
export type ContributionRecord = z.infer<typeof ContributionRecordSchema>;

export const ContributionCommitRecordSchema = z.object({
  contributionId: z.string(),
  seq: z.number().int(),
  commitHash: z.string(),
  principalKind: PrincipalKindSchema,
  principalId: z.string(),
  authSource: z.enum(["bearer", "session"]),
  message: z.string(),
  editCount: z.number().int(),
  sourceRef: z.string(),
  createdAt: z.string(),
});
export type ContributionCommitRecord = z.infer<
  typeof ContributionCommitRecordSchema
>;

export const ContributionDiffEntrySchema = z.object({
  changeType: z.enum(["added", "modified", "removed"]),
  rowId: z.string(),
  before: z.record(z.string(), z.unknown()).nullable(),
  after: z.record(z.string(), z.unknown()).nullable(),
  /**
   * For a modified row: every knowledge column (camelCase) whose value differs,
   * read from the full row diff, not only the projected `before`/`after`
   * fields. `updatedAt` is excluded. `["confidencePct"]` alone means a cite edit
   * recomputed the row and nothing was authored on it.
   */
  changedFields: z.array(z.string()).optional(),
});
export type ContributionDiffEntry = z.infer<typeof ContributionDiffEntrySchema>;

/**
 * One citation edge a contribution adds, removes or re-contexts, read from the
 * branch's `citations` diff. `context` is the after-side text (before-side for
 * a removed edge). Reviewers see these beside the knowledge row diff.
 */
export const ContributionCitationDiffEntrySchema = z.object({
  changeType: z.enum(["added", "modified", "removed"]),
  citingId: z.string(),
  citedId: z.string(),
  citationType: z.string(),
  context: z.string().nullable(),
  /** The citing side's label and tone from CITATION_TYPE_DEFINITIONS. */
  label: z.string(),
  tone: z.enum(["positive", "negative", "warning", "neutral", "muted"]),
});
export type ContributionCitationDiffEntry = z.infer<
  typeof ContributionCitationDiffEntrySchema
>;

/** A native check of one immutable committed pair, never a future merge guarantee. */
export const ContributionMergePreviewSchema = z.object({
  contributionId: z.string(),
  status: z.enum(["clean", "conflicted", "changed", "unavailable"]),
  mainCommit: z
    .string()
    .regex(/^[0-9a-v]{32}$/)
    .nullable(),
  contributionCommit: z
    .string()
    .regex(/^[0-9a-v]{32}$/)
    .nullable(),
  checkedAt: z.string().datetime(),
  reason: z
    .enum([
      "empty",
      "not_open",
      "not_found",
      "head_changed",
      "dirty_main",
      "native_unavailable",
      "malformed_result",
    ])
    .nullable(),
  conflicts: z
    .array(
      z.object({
        table: z.string().min(1).max(256),
        dataConflicts: z
          .string()
          .regex(/^(0|[1-9][0-9]*)$/)
          .nullable(),
        schemaConflicts: z
          .string()
          .regex(/^(0|[1-9][0-9]*)$/)
          .nullable(),
      })
    )
    .max(50),
});
export type ContributionMergePreview = z.infer<
  typeof ContributionMergePreviewSchema
>;
