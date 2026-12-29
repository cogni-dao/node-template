// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/admin/agent-credentials/[userId]/stop`
 * Purpose: Emergency admin stop (`POST`) and lift stop (`DELETE`) on an external agent principal (task.0283).
 * Scope: Thin Admin-area wrapper over `adminCredentialRoute`. Requires `requireAdminSession()` (browser session or admin bearer).
 * Side-effects: IO (service-role DB via `NodeAdminPort`)
 * @public
 */

import { adminCredentialRoute } from "@/app/api/v1/admin/_lib/agent-credentials-route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = adminCredentialRoute("admin.agent-credentials.stop", "agent_credentials.stop", "stop");
export const DELETE = adminCredentialRoute("admin.agent-credentials.lift-stop", "agent_credentials.lift_stop", "lift-stop");
