// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/_lib/auth/session-origin`
 * Purpose: The one canonical-Origin check for a session write on a route that takes a session or a bearer (SAME_DOOR). A cookie rides on any request the
 *   browser sends, so a session write must prove it came from this node's own page; a bearer carries its own proof and skips the check.
 * Scope: Pure request check plus the configured origin. Does not read the session.
 * Invariants:
 *   - SESSION_POST_ORIGIN (task.0211, bug.0112): a write (any method but GET, HEAD, OPTIONS) by any caller that is not `via: "bearer"` needs an `Origin`
 *     header equal to the configured canonical origin (`APP_BASE_URL`). A missing, `null`, foreign or malformed Origin is 403 `invalid_origin`.
 *   - FAIL_CLOSED: a missing or malformed `APP_BASE_URL` refuses every session write.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/node-capability-grants-standard (SAME_DOOR for credentials)
 * @public
 */

import { NextResponse } from "next/server";

import { serverEnv } from "@/shared/env/server-env";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Returns the 403 response for a session write whose Origin is not this node's canonical origin, else null. */
export function sessionWriteOriginRefusal(request: Request, caller: { via?: string | undefined }): NextResponse | null {
  if (caller.via === "bearer" || SAFE_METHODS.has(request.method.toUpperCase())) return null;
  let canonical: string | undefined;
  try {
    const configured = serverEnv().APP_BASE_URL;
    canonical = configured ? new URL(configured).origin : undefined;
  } catch {
    // A missing or malformed configured origin fails closed.
  }
  if (canonical && request.headers.get("origin") === canonical) return null;
  return NextResponse.json({ error: "invalid_origin" }, { status: 403, headers: { "cache-control": "no-store" } });
}
