// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/work-items/merge-readiness`
 * Purpose: Work-item and artifact merge-readiness evaluation contract, pure evaluator, deterministic SHA-256 digest,
 *   and framework-agnostic HTTP handler.
 * Scope: Pure contract/evaluation over injected ports. No web framework, container, auth, or `node:*` imports
 *   (platform-neutral so root barrel re-exports remain browser-safe).
 * Invariants:
 *   - CONTRACT_VERSIONED: every receipt carries `contractVersion: "work.merge-readiness.v1"`.
 *   - DETERMINISTIC_DIGEST: `readinessDigest` is the SHA-256 hex of canonical sorted-key JSON over the receipt payload
 *     without `readinessDigest`.
 *   - FAIL_CLOSED: missing PR links, incomplete triage, missing design link/review, stale SHAs, `request_changes`
 *     overriding earlier approvals, or validations that predate the approving review all yield `ok: false`.
 *   - SHARED_DESIGN_INHERITANCE: a child item without a direct `design_review` may inherit its parent's approving
 *     `design_review` only when `facts.sharedDesign.specAtomExistsOnMain` confirms a `knowledge:<id>` atom in `specRefs`
 *     exists on `main`.
 *   - NEVER_THROWS: `handleWorkItemMergeReadiness` converts invalid queries to 400, missing items to 404, and store
 *     failures to 503; `resolveWorkAuthor` failures degrade gracefully to `null`.
 * Side-effects: IO only through injected ports inside `handleWorkItemMergeReadiness`.
 * Links: hub work-status-ladder, work-item-artifacts, work-item-design-links
 * @public
 */

import { z } from "zod";

import {
  type ArtifactKind,
  ARTIFACTS_LIST_MAX,
  isPassGrade,
  parseArtifactSubject,
  type WorkItemArtifact,
} from "./artifacts.js";
import { canonicalizeJson, sha256Hex } from "./canonical-sha256.js";
import { parsePullRequestUrl } from "./gates.js";
import {
  resolveWorkItemRankPolicy,
  type WorkItemRankPolicyInput,
} from "./rank-policy.js";
import { parseSpecRef } from "./spec-refs.js";
import { isLegacyStatus, statusRank } from "./transitions.js";
import {
  type ExternalRef,
  toWorkItemId,
  type WorkItemId,
  type WorkItemScore,
  type WorkItemStatus,
  type WorkItemType,
} from "./types.js";

/** Wire contract version for work-item merge-readiness receipts. */
export const MERGE_READINESS_CONTRACT_VERSION = "work.merge-readiness.v1" as const;

/** Max backward `artifacts.refs()` pages scanned when `list()` hits `ARTIFACTS_LIST_MAX`. */
export const MAX_ARTIFACT_REF_PAGES = 10;

/** Max sequential `knowledgeExists` lookups performed for shared design inheritance. */
export const MAX_SPEC_REF_LOOKUPS = 16;

const GIT_SHA_40 = /^[0-9a-f]{40}$/i;
const ALL_NA_OVERALL = "⚪ N/A";

// ---------------------------------------------------------------------------
// Zod schemas & types
// ---------------------------------------------------------------------------

export const MergeReadinessArtifactRefSchema = z.object({
  id: z.string(),
  seq: z.number().int(),
  verdict: z.string(),
  subject: z.string().optional(),
  passGrade: z.boolean().optional(),
  allRowsNa: z.boolean().optional(),
  author: z.string(),
  runId: z.string().optional(),
  runKind: z.string().optional(),
  createdAt: z.string(),
  inheritedFromItemId: z.string().optional(),
});
export type MergeReadinessArtifactRef = z.infer<typeof MergeReadinessArtifactRefSchema>;

export const MergeReadinessMissingSchema = z.object({
  code: z.string(),
  detail: z.string(),
});
export type MergeReadinessMissing = z.infer<typeof MergeReadinessMissingSchema>;

export const MergeReadinessWorkAuthorSchema = z.object({
  actor: z.string(),
  actorKind: z.string().optional(),
  runId: z.string().optional(),
  runKind: z.string().optional(),
});
export type MergeReadinessWorkAuthor = z.infer<typeof MergeReadinessWorkAuthorSchema>;

export const MergeReadinessReceiptSchema = z.object({
  contractVersion: z.literal(MERGE_READINESS_CONTRACT_VERSION),
  ok: z.boolean(),
  nodeId: z.string(),
  workItemId: z.string(),
  workItemRevision: z.number().int(),
  status: z.string(),
  prUrl: z.string(),
  headSha: z.string(),
  workAuthor: MergeReadinessWorkAuthorSchema.nullable(),
  evaluation: z.object({
    scores: z.record(z.string(), z.unknown()).nullable(),
    rankScore: z.number().nullable(),
    movesCount: z.number().int().nonnegative(),
  }),
  artifacts: z.object({
    triage: MergeReadinessArtifactRefSchema.optional(),
    design_review: MergeReadinessArtifactRefSchema.optional(),
    implementation_review: MergeReadinessArtifactRefSchema.optional(),
    validation: MergeReadinessArtifactRefSchema.optional(),
  }),
  missing: z.array(MergeReadinessMissingSchema),
  readinessDigest: z.string().regex(/^[0-9a-f]{64}$/),
});
export type MergeReadinessReceipt = z.infer<typeof MergeReadinessReceiptSchema>;

export const MergeReadinessQuerySchema = z.object({
  prUrl: z
    .string()
    .trim()
    .transform((value) => value.replace(/\/+$/, ""))
    .refine((value) => parsePullRequestUrl(value) !== undefined, {
      message: "prUrl must be a valid https://github.com/<owner>/<repo>/pull/<number> URL",
    }),
  headSha: z
    .string()
    .trim()
    .regex(GIT_SHA_40, "headSha must be a 40-hex commit SHA")
    .transform((value) => value.toLowerCase()),
});
export type MergeReadinessQuery = z.infer<typeof MergeReadinessQuerySchema>;

// ---------------------------------------------------------------------------
// Deterministic canonical JSON + pure SHA-256 (shared internal helper)
// ---------------------------------------------------------------------------

/** Deterministic SHA-256 hex digest over a receipt payload excluding `readinessDigest`. */
export function computeReadinessDigest(
  payloadWithoutDigest: Omit<MergeReadinessReceipt, "readinessDigest">
): string {
  return sha256Hex(canonicalizeJson(payloadWithoutDigest));
}

// ---------------------------------------------------------------------------
// Evaluator input types & helpers
// ---------------------------------------------------------------------------

export interface MergeReadinessItem {
  readonly id: string;
  readonly type?: WorkItemType | undefined;
  readonly status: WorkItemStatus;
  readonly revision: number;
  readonly priority?: number | undefined;
  readonly parentId?: string | undefined;
  readonly pr?: string | null | undefined;
  readonly externalRefs?: readonly ExternalRef[] | undefined;
  readonly labels?: readonly string[] | undefined;
  readonly scores?: Readonly<Record<string, WorkItemScore>> | null | undefined;
  readonly rankScore?: number | null | undefined;
  readonly moves?: readonly unknown[] | undefined;
  readonly specRefs?: readonly string[] | undefined;
}

export interface MergeReadinessSharedDesignFacts {
  /** Whether at least one `knowledge:<id>` atom in `item.specRefs` exists on `main`. */
  readonly specAtomExistsOnMain: boolean;
  /** Parent item's artifacts (when `item.parentId` is set and direct design review is absent). */
  readonly parentArtifacts?: readonly WorkItemArtifact[] | undefined;
}

export interface MergeReadinessFacts {
  readonly nodeId: string;
  readonly prUrl: string;
  readonly headSha: string;
  readonly workAuthor?: MergeReadinessWorkAuthor | null | undefined;
  readonly sharedDesign?: MergeReadinessSharedDesignFacts | undefined;
  readonly rankPolicy?: WorkItemRankPolicyInput | undefined;
}

export interface EvaluateMergeReadinessInput {
  readonly item: MergeReadinessItem;
  readonly artifacts: readonly WorkItemArtifact[];
  readonly facts: MergeReadinessFacts;
}

function normalizePrUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function prUrlsMatch(left: string, right: string): boolean {
  const normLeft = normalizePrUrl(left);
  const normRight = normalizePrUrl(right);
  const parsedLeft = parsePullRequestUrl(normLeft);
  const parsedRight = parsePullRequestUrl(normRight);
  if (parsedLeft && parsedRight) {
    return (
      parsedLeft.owner.toLowerCase() === parsedRight.owner.toLowerCase() &&
      parsedLeft.repo.toLowerCase() === parsedRight.repo.toLowerCase() &&
      parsedLeft.number === parsedRight.number
    );
  }
  return normLeft === normRight;
}

function latestArtifactOfKind(
  artifacts: readonly WorkItemArtifact[],
  kind: ArtifactKind,
  itemId: string,
  predicate?: (artifact: WorkItemArtifact) => boolean
): WorkItemArtifact | undefined {
  let best: WorkItemArtifact | undefined;
  for (const artifact of artifacts) {
    if (artifact.kind !== kind || artifact.itemId !== itemId) continue;
    if (predicate && !predicate(artifact)) continue;
    if (!best || artifact.seq > best.seq) best = artifact;
  }
  return best;
}

function toArtifactRef(
  artifact: WorkItemArtifact,
  extra?: {
    readonly passGrade?: boolean | undefined;
    readonly allRowsNa?: boolean | undefined;
    readonly inheritedFromItemId?: string | undefined;
  }
): MergeReadinessArtifactRef {
  return {
    id: artifact.id,
    seq: artifact.seq,
    verdict: artifact.verdict,
    subject: artifact.subject,
    ...(extra?.passGrade !== undefined ? { passGrade: extra.passGrade } : {}),
    ...(extra?.allRowsNa !== undefined ? { allRowsNa: extra.allRowsNa } : {}),
    author: artifact.author,
    ...(artifact.runId !== undefined ? { runId: artifact.runId } : {}),
    ...(artifact.runKind !== undefined ? { runKind: artifact.runKind } : {}),
    createdAt: artifact.createdAt,
    ...(extra?.inheritedFromItemId !== undefined
      ? { inheritedFromItemId: extra.inheritedFromItemId }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Pure evaluator
// ---------------------------------------------------------------------------

/** Evaluate whether a work item and PR satisfy every merge-readiness prerequisite. Pure. */
export function evaluateMergeReadiness(input: EvaluateMergeReadinessInput): MergeReadinessReceipt {
  const { item, artifacts, facts } = input;
  const prUrl = normalizePrUrl(facts.prUrl);
  const headSha = facts.headSha.trim().toLowerCase();
  const missing: MergeReadinessMissing[] = [];

  // 1. PR pairing (primary `item.pr` or secondary `externalRefs` entry).
  const isPrimaryPr = typeof item.pr === "string" && prUrlsMatch(item.pr, prUrl);
  const isSecondaryPr =
    !isPrimaryPr &&
    (item.externalRefs ?? []).some(
      (ref) =>
        ref.system.toLowerCase() === "github" &&
        ref.kind.toLowerCase() === "pr" &&
        typeof ref.url === "string" &&
        prUrlsMatch(ref.url, prUrl)
    );
  if (!isPrimaryPr && !isSecondaryPr) {
    missing.push({
      code: "pr_not_linked",
      detail: `PR ${prUrl} is not linked as item.pr or a github/pr entry in item.externalRefs`,
    });
  }

  // 2. Status check (only when the PR is actually linked as primary or secondary).
  if (isSecondaryPr) {
    const rank = statusRank(item.status);
    const ready =
      !isLegacyStatus(item.status) &&
      item.status !== "done" &&
      item.status !== "cancelled" &&
      rank >= statusRank("needs_implement");
    if (!ready) {
      missing.push({
        code: "status_not_ready",
        detail: `secondary PR requires status needs_implement or later before done/cancelled (got ${item.status})`,
      });
    }
  } else if (isPrimaryPr && item.status !== "needs_merge") {
    missing.push({
      code: "status_not_ready",
      detail: `primary PR requires status needs_merge (got ${item.status})`,
    });
  }

  // 3. Triage check: latest triage artifact on work:<item.id>, all 6 axes nonzero, goal: label, moves or note.
  const triage = latestArtifactOfKind(artifacts, "triage", item.id);
  const triageSubject = triage ? parseArtifactSubject(triage.subject) : undefined;
  const triageOnItem =
    triage !== undefined && triageSubject?.form === "work" && triageSubject.itemId === item.id;
  if (!triageOnItem) {
    missing.push({
      code: "triage_missing",
      detail: `no triage artifact recorded for work:${item.id}`,
    });
  }

  const compiledPolicy = resolveWorkItemRankPolicy(facts.rankPolicy);
  const missingAxes = compiledPolicy.requiredAxes.filter((axis) => {
    const v = item.scores?.[axis]?.v;
    return !(typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 5);
  });
  if (missingAxes.length > 0) {
    missing.push({
      code: "scores_incomplete",
      detail: `missing nonzero triage score axes: ${missingAxes.join(", ")}`,
    });
  }

  const hasGoalLabel = (item.labels ?? []).some((label) => label.startsWith("goal:"));
  if (!hasGoalLabel) {
    missing.push({
      code: "goal_label_missing",
      detail: "item requires a goal: label",
    });
  }

  const movesCount = item.moves?.length ?? 0;
  const triageNote = triageOnItem ? triage.note?.trim() : undefined;
  if (movesCount === 0 && !triageNote) {
    missing.push({
      code: "moves_or_gap_missing",
      detail: "item requires declared moves or a measurement-gap note on the triage artifact",
    });
  }

  // 4. Design check (legacy `triage.verdict === "implement"` is grandfathered).
  const isLegacyImplement = triageOnItem && triage.verdict === "implement";
  const directDesignReview = latestArtifactOfKind(artifacts, "design_review", item.id);
  let resolvedDesignReviewRef: MergeReadinessArtifactRef | undefined = directDesignReview
    ? toArtifactRef(directDesignReview)
    : undefined;

  if (!isLegacyImplement) {
    const hasDesignLink = (item.specRefs ?? []).some((ref) => parseSpecRef(ref) !== null);
    if (!hasDesignLink) {
      missing.push({
        code: "design_link_missing",
        detail: "item specRefs must include at least one knowledge:<id> design link",
      });
    }

    if (directDesignReview?.verdict === "approve") {
      // Direct approval satisfies the design review requirement.
    } else if (!directDesignReview && item.parentId && facts.sharedDesign?.specAtomExistsOnMain) {
      const parentDesignReview = latestArtifactOfKind(
        facts.sharedDesign.parentArtifacts ?? [],
        "design_review",
        item.parentId
      );
      if (parentDesignReview?.verdict === "approve") {
        resolvedDesignReviewRef = toArtifactRef(parentDesignReview, {
          inheritedFromItemId: item.parentId,
        });
      } else {
        missing.push({
          code: "design_review_missing",
          detail: parentDesignReview
            ? `parent ${item.parentId} latest design_review verdict is ${parentDesignReview.verdict}`
            : `no approving design_review found on item or parent ${item.parentId}`,
        });
      }
    } else {
      missing.push({
        code: "design_review_missing",
        detail: directDesignReview
          ? `latest design_review verdict is ${directDesignReview.verdict}`
          : "no approving design_review artifact recorded for this item or eligible parent design",
      });
    }
  }

  // 5. Implementation review check (latest on matching PR URL).
  const matchesThisPr = (artifact: WorkItemArtifact): boolean => {
    const subject = parseArtifactSubject(artifact.subject);
    return subject?.form === "pr" && prUrlsMatch(subject.url, prUrl);
  };
  const implReview = latestArtifactOfKind(artifacts, "implementation_review", item.id, matchesThisPr);
  if (!implReview) {
    missing.push({
      code: "implementation_review_missing",
      detail: `no implementation_review artifact recorded for ${prUrl}`,
    });
  } else if (implReview.verdict !== "approve") {
    missing.push({
      code: "implementation_review_not_approved",
      detail: `latest implementation_review verdict for ${prUrl} is ${implReview.verdict}`,
    });
  } else {
    const subject = parseArtifactSubject(implReview.subject);
    const reviewedHead = subject?.form === "pr" ? subject.head.toLowerCase() : undefined;
    if (reviewedHead !== headSha) {
      missing.push({
        code: "implementation_review_stale_sha",
        detail: `implementation_review judged ${reviewedHead ?? "unknown"}, expected ${headSha}`,
      });
    }
  }

  // 6. Validation check (latest on matching PR URL).
  const validation = latestArtifactOfKind(artifacts, "validation", item.id, matchesThisPr);
  const passGrade = validation ? isPassGrade(validation.rows, validation.verdict) : undefined;
  const allRowsNa = validation
    ? (validation.rows?.length ?? 0) > 0 &&
      (validation.rows ?? []).every((row) => row.overall === ALL_NA_OVERALL)
    : undefined;
  if (!validation) {
    missing.push({
      code: "validation_missing",
      detail: `no validation artifact recorded for ${prUrl}`,
    });
  } else {
    if (!passGrade) {
      missing.push({
        code: "validation_not_pass_grade",
        detail: `latest validation verdict (${validation.verdict}) and rows are not PASS-grade`,
      });
    }
    const subject = parseArtifactSubject(validation.subject);
    const validatedHead = subject?.form === "pr" ? subject.head.toLowerCase() : undefined;
    if (validatedHead !== headSha) {
      missing.push({
        code: "validation_stale_sha",
        detail: `validation judged ${validatedHead ?? "unknown"}, expected ${headSha}`,
      });
    }
    if (implReview && implReview.verdict === "approve" && validation.seq <= implReview.seq) {
      missing.push({
        code: "validation_predates_review",
        detail: `validation seq ${validation.seq} must be greater than approving implementation_review seq ${implReview.seq}`,
      });
    }
  }

  const computedRank =
    item.rankScore !== undefined
      ? item.rankScore
      : (compiledPolicy.evaluate(item) ?? null);

  const payloadWithoutDigest: Omit<MergeReadinessReceipt, "readinessDigest"> = {
    contractVersion: MERGE_READINESS_CONTRACT_VERSION,
    ok: missing.length === 0,
    nodeId: facts.nodeId,
    workItemId: item.id,
    workItemRevision: item.revision,
    status: item.status,
    prUrl,
    headSha,
    workAuthor: facts.workAuthor ?? null,
    evaluation: {
      scores: item.scores ? { ...item.scores } : null,
      rankScore: computedRank,
      movesCount,
    },
    artifacts: {
      ...(triage ? { triage: toArtifactRef(triage) } : {}),
      ...(resolvedDesignReviewRef ? { design_review: resolvedDesignReviewRef } : {}),
      ...(implReview ? { implementation_review: toArtifactRef(implReview) } : {}),
      ...(validation ? { validation: toArtifactRef(validation, { passGrade, allRowsNa }) } : {}),
    },
    missing,
  };

  return {
    ...payloadWithoutDigest,
    readinessDigest: computeReadinessDigest(payloadWithoutDigest),
  };
}

// ---------------------------------------------------------------------------
// Framework-agnostic HTTP handler
// ---------------------------------------------------------------------------

export interface MergeReadinessItemStore {
  get(id: WorkItemId): Promise<MergeReadinessItem | null>;
}

export interface MergeReadinessArtifactStore {
  /** Highest `seq` first, at most `ARTIFACTS_LIST_MAX`, including `rows` for `isPassGrade` and `allRowsNa`. */
  list(itemId: string): Promise<readonly WorkItemArtifact[]>;
  /** Optional per-kind latest read (avoids cross-kind `ARTIFACTS_LIST_MAX` truncation). */
  latest?(itemId: string): Promise<readonly WorkItemArtifact[]>;
  /** Optional backward refs paging (highest `seq` first, `seq < before`, no `rows`/`body`). */
  refs?(
    itemId: string,
    options: { readonly before?: number; readonly limit: number }
  ): Promise<readonly WorkItemArtifact[]>;
  /** Optional single-artifact full read (includes `rows` for validation). */
  get?(itemId: string, artifactId: string): Promise<WorkItemArtifact | null>;
}

export interface MergeReadinessDeps {
  readonly nodeId: string;
  readonly items: MergeReadinessItemStore;
  readonly artifacts: MergeReadinessArtifactStore;
  /** Optional check whether a `knowledge:<id>` atom exists on `main` (enables shared design inheritance). */
  readonly knowledgeExists?: ((atomId: string) => Promise<boolean>) | undefined;
  /** Optional bounded lookup of the work item's primary author; errors degrade gracefully to `null`. */
  readonly resolveWorkAuthor?: ((itemId: string) => Promise<MergeReadinessWorkAuthor | null>) | undefined;
  /** Optional active ranking policy governing `requiredAxes` and fallback rank evaluation. */
  readonly rankPolicy?: WorkItemRankPolicyInput | undefined;
}

export interface MergeReadinessLog {
  readonly event: "work.items.merge_readiness_read";
  readonly status: 200 | 400 | 404 | 503;
  readonly outcome: "success" | "refused" | "error";
  readonly workItemId: string;
  readonly ok?: boolean;
  readonly missingCodes?: readonly string[];
  readonly workAuthorDegraded?: true;
  readonly errorCode?:
    | "invalid_input"
    | "not_found"
    | "merge_readiness_unavailable"
    | "artifacts_truncated";
  readonly errorName?: string;
}

export interface MergeReadinessResult {
  readonly status: 200 | 400 | 404 | 503;
  readonly body: unknown;
  readonly log: MergeReadinessLog;
}

const EVENT = "work.items.merge_readiness_read" as const;

function mergeArtifactsById(
  primary: readonly WorkItemArtifact[],
  secondary: readonly WorkItemArtifact[]
): WorkItemArtifact[] {
  const byId = new Map<string, WorkItemArtifact>();
  for (const artifact of primary) byId.set(artifact.id, artifact);
  for (const artifact of secondary) {
    const existing = byId.get(artifact.id);
    if (!existing || (existing.rows === undefined && artifact.rows !== undefined)) {
      byId.set(artifact.id, artifact);
    }
  }
  return [...byId.values()];
}

function minSeqOf(artifacts: readonly WorkItemArtifact[]): number | undefined {
  let min: number | undefined;
  for (const artifact of artifacts) {
    if (min === undefined || artifact.seq < min) min = artifact.seq;
  }
  return min;
}

function artifactsTruncated(itemId: string): MergeReadinessResult {
  return {
    status: 503,
    body: {
      error: "artifacts_truncated",
      errorCode: "artifacts_truncated",
    },
    log: {
      event: EVENT,
      status: 503,
      outcome: "error",
      workItemId: itemId,
      errorCode: "artifacts_truncated",
    },
  };
}

/** Framework-agnostic GET handler for work-item merge readiness. Never throws. */
export async function handleWorkItemMergeReadiness(
  deps: MergeReadinessDeps,
  itemId: string,
  query: { readonly prUrl?: string | null | undefined; readonly headSha?: string | null | undefined }
): Promise<MergeReadinessResult> {
  const parsedQuery = MergeReadinessQuerySchema.safeParse({
    prUrl: query.prUrl ?? "",
    headSha: query.headSha ?? "",
  });
  if (!parsedQuery.success) {
    return {
      status: 400,
      body: {
        error: "invalid input",
        errorCode: "invalid_input",
        issues: parsedQuery.error.issues,
      },
      log: {
        event: EVENT,
        status: 400,
        outcome: "refused",
        workItemId: itemId,
        errorCode: "invalid_input",
      },
    };
  }

  const prUrl = parsedQuery.data.prUrl;
  const matchesPr = (artifact: WorkItemArtifact): boolean => {
    const subject = parseArtifactSubject(artifact.subject);
    return subject?.form === "pr" && prUrlsMatch(subject.url, prUrl);
  };

  let item: MergeReadinessItem | null;
  let artifacts: WorkItemArtifact[];
  let sharedDesign: MergeReadinessSharedDesignFacts | undefined;
  let workAuthor: MergeReadinessWorkAuthor | null = null;
  let workAuthorDegraded = false;

  try {
    item = await deps.items.get(toWorkItemId(itemId));
    if (!item) {
      return {
        status: 404,
        body: { error: `Work item not found: ${itemId}`, errorCode: "not_found" },
        log: {
          event: EVENT,
          status: 404,
          outcome: "refused",
          workItemId: itemId,
          errorCode: "not_found",
        },
      };
    }

    const listed = await deps.artifacts.list(item.id);
    const latestRows =
      typeof deps.artifacts.latest === "function" ? await deps.artifacts.latest(item.id) : [];
    artifacts = mergeArtifactsById(listed, latestRows);

    if (listed.length >= ARTIFACTS_LIST_MAX) {
      let hasImpl =
        latestArtifactOfKind(artifacts, "implementation_review", item.id, matchesPr) !== undefined;
      let hasValidation =
        latestArtifactOfKind(artifacts, "validation", item.id, matchesPr) !== undefined;

      if (!hasImpl || !hasValidation) {
        if (
          typeof deps.artifacts.refs !== "function" ||
          typeof deps.artifacts.get !== "function"
        ) {
          return artifactsTruncated(item.id);
        }
        let before = minSeqOf(listed);
        for (let pageIndex = 0; pageIndex < MAX_ARTIFACT_REF_PAGES; pageIndex++) {
          if (before === undefined) return artifactsTruncated(item.id);
          const page = await deps.artifacts.refs(item.id, { before, limit: ARTIFACTS_LIST_MAX });
          for (const ref of page) {
            if (
              !hasImpl &&
              ref.kind === "implementation_review" &&
              ref.itemId === item.id &&
              matchesPr(ref)
            ) {
              const full = await deps.artifacts.get(item.id, ref.id);
              if (full) {
                artifacts = mergeArtifactsById(artifacts, [full]);
                hasImpl = true;
              }
            }
            if (
              !hasValidation &&
              ref.kind === "validation" &&
              ref.itemId === item.id &&
              matchesPr(ref)
            ) {
              const full = await deps.artifacts.get(item.id, ref.id);
              if (full) {
                artifacts = mergeArtifactsById(artifacts, [full]);
                hasValidation = true;
              }
            }
            if (hasImpl && hasValidation) break;
          }
          if (hasImpl && hasValidation) break;
          if (page.length < ARTIFACTS_LIST_MAX) break;
          const nextBefore = minSeqOf(page);
          if (nextBefore === undefined || nextBefore >= before) {
            return artifactsTruncated(item.id);
          }
          if (pageIndex === MAX_ARTIFACT_REF_PAGES - 1) {
            return artifactsTruncated(item.id);
          }
          before = nextBefore;
        }
      }
    }

    const directDesignReview = latestArtifactOfKind(artifacts, "design_review", item.id);
    const triage = latestArtifactOfKind(artifacts, "triage", item.id);
    const triageSubject = triage ? parseArtifactSubject(triage.subject) : undefined;
    const isLegacyImplement =
      triage !== undefined &&
      triageSubject?.form === "work" &&
      triageSubject.itemId === item.id &&
      triage.verdict === "implement";

    if (!isLegacyImplement && !directDesignReview && item.parentId && deps.knowledgeExists) {
      const atomIds = (item.specRefs ?? [])
        .map((ref) => parseSpecRef(ref))
        .filter((id): id is string => id !== null)
        .slice(0, MAX_SPEC_REF_LOOKUPS);
      let specAtomExistsOnMain = false;
      for (const atomId of atomIds) {
        if (await deps.knowledgeExists(atomId)) {
          specAtomExistsOnMain = true;
          break;
        }
      }
      if (specAtomExistsOnMain) {
        if (typeof deps.artifacts.latest === "function") {
          const parentArtifacts = await deps.artifacts.latest(item.parentId);
          sharedDesign = { specAtomExistsOnMain: true, parentArtifacts };
        } else {
          const parentArtifacts = await deps.artifacts.list(item.parentId);
          if (
            parentArtifacts.length >= ARTIFACTS_LIST_MAX &&
            latestArtifactOfKind(parentArtifacts, "design_review", item.parentId) === undefined
          ) {
            return artifactsTruncated(item.id);
          }
          sharedDesign = { specAtomExistsOnMain: true, parentArtifacts };
        }
      } else {
        sharedDesign = { specAtomExistsOnMain: false };
      }
    }
  } catch (error) {
    return {
      status: 503,
      body: {
        error: "merge_readiness_unavailable",
        errorCode: "merge_readiness_unavailable",
      },
      log: {
        event: EVENT,
        status: 503,
        outcome: "error",
        workItemId: itemId,
        errorCode: "merge_readiness_unavailable",
        errorName: (error as Error | undefined)?.name ?? "Error",
      },
    };
  }

  if (deps.resolveWorkAuthor) {
    try {
      workAuthor = await deps.resolveWorkAuthor(item.id);
    } catch {
      workAuthor = null;
      workAuthorDegraded = true;
    }
  }

  const receipt = evaluateMergeReadiness({
    item,
    artifacts,
    facts: {
      nodeId: deps.nodeId,
      prUrl,
      headSha: parsedQuery.data.headSha,
      workAuthor,
      ...(sharedDesign ? { sharedDesign } : {}),
      ...(deps.rankPolicy !== undefined ? { rankPolicy: deps.rankPolicy } : {}),
    },
  });

  return {
    status: 200,
    body: receipt,
    log: {
      event: EVENT,
      status: 200,
      outcome: "success",
      workItemId: item.id,
      ok: receipt.ok,
      missingCodes: receipt.missing.map((m) => m.code),
      ...(workAuthorDegraded ? { workAuthorDegraded: true } : {}),
    },
  };
}
