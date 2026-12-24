// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/work/items/[id]/merge-readiness/_pre-train-seam`
 * Purpose: Temporary pre-train seam (created 2026-12-24, owner: work-merge-gate) allowing the merge-readiness
 *   route to run against `@cogni/work-items@0.35.0` before `train-v0.36.0` is published and adopted.
 * Scope: Runtime-dispatches to `@cogni/work-items`'s `handleWorkItemMergeReadiness` once exported; until then,
 *   executes the identical `work.merge-readiness.v1` contract reusing all `@cogni/work-items@0.35.0` helpers.
 * Removal trigger: Delete this file and import `handleWorkItemMergeReadiness` directly from `@cogni/work-items`
 *   in the PR that bumps `app/package.json` to `work-items-v0.36.0` (or later).
 * Invariants: PARITY_TESTED against `packages/work-items/src/merge-readiness.ts` in `work-item-merge-readiness.route.test.ts`.
 * Side-effects: IO only through injected store ports.
 * @internal
 */

import { createHash } from "node:crypto";
import * as workItemsPkg from "@cogni/work-items";
import {
  ARTIFACTS_LIST_MAX,
  type ExternalRef,
  isLegacyStatus,
  isPassGrade,
  parseArtifactSubject,
  parsePullRequestUrl,
  parseSpecRef,
  rankScore,
  statusRank,
  TRIAGE_SCORE_AXES,
  toWorkItemId,
  type WorkItemArtifact,
  type WorkItemId,
  type WorkItemScore,
  type WorkItemStatus,
} from "@cogni/work-items";
import { z } from "zod";

export const MERGE_READINESS_CONTRACT_VERSION = "work.merge-readiness.v1" as const;
export const MAX_ARTIFACT_REF_PAGES = 10;
export const MAX_SPEC_REF_LOOKUPS = 16;

const GIT_SHA_40 = /^[0-9a-f]{40}$/i;
const ALL_NA_OVERALL = "⚪ N/A";
const EVENT = "work.items.merge_readiness_read" as const;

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

export interface MergeReadinessItem {
  readonly id: string;
  readonly status: WorkItemStatus;
  readonly revision: number;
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
  readonly specAtomExistsOnMain: boolean;
  readonly parentArtifacts?: readonly WorkItemArtifact[] | undefined;
}

export interface MergeReadinessDeps {
  readonly nodeId: string;
  readonly items: { get(id: WorkItemId): Promise<MergeReadinessItem | null> };
  readonly artifacts: {
    list(itemId: string): Promise<readonly WorkItemArtifact[]>;
    latest?(itemId: string): Promise<readonly WorkItemArtifact[]>;
    refs?(
      itemId: string,
      options: { readonly before?: number; readonly limit: number }
    ): Promise<readonly WorkItemArtifact[]>;
    get?(itemId: string, artifactId: string): Promise<WorkItemArtifact | null>;
  };
  readonly knowledgeExists?: ((atomId: string) => Promise<boolean>) | undefined;
  readonly resolveWorkAuthor?: ((itemId: string) => Promise<MergeReadinessWorkAuthor | null>) | undefined;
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

function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => (entry === undefined ? "null" : canonicalizeJson(entry))).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const entries: string[] = [];
  for (const key of Object.keys(record).sort()) {
    const entry = record[key];
    if (entry === undefined) continue;
    entries.push(`${JSON.stringify(key)}:${canonicalizeJson(entry)}`);
  }
  return `{${entries.join(",")}}`;
}

function computeReadinessDigestFallback(
  payloadWithoutDigest: Omit<MergeReadinessReceipt, "readinessDigest">
): string {
  return createHash("sha256").update(canonicalizeJson(payloadWithoutDigest), "utf8").digest("hex");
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
  kind: WorkItemArtifact["kind"],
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

export function evaluateMergeReadinessFallback(input: {
  readonly item: MergeReadinessItem;
  readonly artifacts: readonly WorkItemArtifact[];
  readonly facts: {
    readonly nodeId: string;
    readonly prUrl: string;
    readonly headSha: string;
    readonly workAuthor?: MergeReadinessWorkAuthor | null | undefined;
    readonly sharedDesign?: MergeReadinessSharedDesignFacts | undefined;
  };
}): MergeReadinessReceipt {
  const { item, artifacts, facts } = input;
  const prUrl = normalizePrUrl(facts.prUrl);
  const headSha = facts.headSha.trim().toLowerCase();
  const missing: MergeReadinessMissing[] = [];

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

  const missingAxes = TRIAGE_SCORE_AXES.filter((axis) => !((item.scores?.[axis]?.v ?? 0) > 0));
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
    item.rankScore != null
      ? item.rankScore
      : (rankScore(item.scores ?? undefined) ?? null);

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
    readinessDigest: computeReadinessDigestFallback(payloadWithoutDigest),
  };
}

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

async function fallbackHandleWorkItemMergeReadiness(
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

  const receipt = evaluateMergeReadinessFallback({
    item,
    artifacts,
    facts: {
      nodeId: deps.nodeId,
      prUrl,
      headSha: parsedQuery.data.headSha,
      workAuthor,
      ...(sharedDesign ? { sharedDesign } : {}),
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

/** True once `@cogni/work-items` exports `handleWorkItemMergeReadiness` (signals this seam can be removed). */
export function hasPackageMergeReadiness(): boolean {
  const pkg = workItemsPkg as { readonly handleWorkItemMergeReadiness?: unknown };
  return typeof pkg.handleWorkItemMergeReadiness === "function";
}

/** Delegates to `@cogni/work-items.handleWorkItemMergeReadiness` when present, otherwise runs the pre-train fallback. */
export function resolveWorkItemMergeReadiness(
  deps: MergeReadinessDeps,
  itemId: string,
  query: { readonly prUrl?: string | null | undefined; readonly headSha?: string | null | undefined }
): Promise<MergeReadinessResult> {
  const pkg = workItemsPkg as {
    readonly handleWorkItemMergeReadiness?: typeof fallbackHandleWorkItemMergeReadiness;
  };
  if (typeof pkg.handleWorkItemMergeReadiness === "function") {
    return pkg.handleWorkItemMergeReadiness(deps, itemId, query);
  }
  return fallbackHandleWorkItemMergeReadiness(deps, itemId, query);
}
