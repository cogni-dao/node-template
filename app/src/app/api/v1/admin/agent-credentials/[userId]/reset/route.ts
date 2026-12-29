// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/admin/agent-credentials/[userId]/reset`
 * Purpose: Admin one-time recovery key reset (`POST`) for an external agent principal on the same `users.id` (task.0283). Requires lifting any active stop first (`DELETE .../stop`).
 * Scope: Thin Admin-area wrapper over `adminCredentialRoute`. Requires `requireAdminSession()` (browser session or admin bearer). Never logs `apiKey`.
 * Side-effects: IO (service-role DB via `NodeAdminPort`)
 * @public
 */

import { adminCredentialRoute } from "@/app/api/v1/admin/_lib/agent-credentials-route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = adminCredentialRoute("admin.agent-credentials.reset", "agent_credentials.reset", "reset");
