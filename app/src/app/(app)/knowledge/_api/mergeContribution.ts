// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/(app)/knowledge/_api/mergeContribution`
 * Purpose: Client-side POST to merge a contribution branch into main.
 * Scope: Cookie-session only — server-side authSource() checks for Bearer header and rejects.
 * Side-effects: IO; mutates Doltgres knowledge_<node> main branch.
 * @internal
 */

import {
  ContributionMergeHttpError,
  parseRetryAfterSeconds,
} from "@cogni/knowledge-base-ui";

export interface MergeResult {
  contributionId: string;
  commitHash: string;
}

export async function mergeContribution(
  contributionId: string,
  confidencePct?: number
): Promise<MergeResult> {
  const response = await fetch(
    `/api/v1/knowledge/contributions/${encodeURIComponent(contributionId)}/merge`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      cache: "no-store",
      body: JSON.stringify(confidencePct != null ? { confidencePct } : {}),
    }
  );
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    const message =
      typeof body?.error === "string" && body.error.trim() !== ""
        ? body.error
        : `HTTP ${response.status}`;
    const code =
      typeof body?.code === "string" && body.code.trim() !== ""
        ? body.code
        : typeof body?.errorCode === "string" && body.errorCode.trim() !== ""
          ? body.errorCode
          : undefined;
    const reason =
      typeof body?.reason === "string" && body.reason.trim() !== ""
        ? body.reason
        : undefined;
    throw new ContributionMergeHttpError({
      status: response.status,
      message,
      code,
      reason,
      retryable: body?.retryable === true,
      retryAfterSeconds: parseRetryAfterSeconds(
        response.headers.get("Retry-After")
      ),
    });
  }
  return response.json() as Promise<MergeResult>;
}
