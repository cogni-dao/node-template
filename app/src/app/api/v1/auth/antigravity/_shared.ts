// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/auth/antigravity/_shared`
 * Purpose: Same-origin CSRF check for Antigravity BYO-AI auth routes.
 * Scope: Rejects cross-origin browser requests when an Origin header is present and differs from host.
 * Side-effects: none
 * @internal
 */

import { NextResponse } from "next/server";

export function checkSameOrigin(request: Request): NextResponse | null {
	const origin = request.headers.get("origin");
	if (!origin) return null;
	const host =
		request.headers.get("x-forwarded-host") ?? request.headers.get("host");
	if (!host) return null;
	try {
		if (new URL(origin).host === host.split(",")[0]?.trim()) {
			return null;
		}
	} catch {
		// Malformed Origin header — reject below.
	}
	return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
}
