// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/sandbox-origin`
 * Purpose: Pure derivation of a node's sandbox service origin from server env and node slug.
 * Scope: Zero execution dependencies — safe for discovery-only modules (`agent-discovery.ts`)
 *   and execution composition (`sandbox-workspace.ts`) to share one origin rule.
 * Invariants:
 *   - DERIVED_HOST: origin = SANDBOX_BASE_URL override, else derived from APP_BASE_URL + node slug.
 *   - UNCONFIGURED_IS_NULL: returns null when neither override nor derivable origin is available.
 * Side-effects: none
 * Links: packages/sandbox, app/src/bootstrap/agent-discovery.ts, app/src/bootstrap/capabilities/sandbox-workspace.ts
 * @internal
 */

import {
	deriveIsolatedServiceOrigin,
	SANDBOX_SERVICE_NAME,
} from "@cogni/sandbox";
import type { ServerEnv } from "@/shared/env";

/** Resolve the sandbox origin this node's app should call, or null when unknown. */
export function resolveSandboxWorkspaceOrigin(
	env: Pick<ServerEnv, "SANDBOX_BASE_URL" | "APP_BASE_URL">,
	nodeSlug: string,
): string | null {
	if (env.SANDBOX_BASE_URL) return env.SANDBOX_BASE_URL;
	if (!env.APP_BASE_URL) return null;
	return deriveIsolatedServiceOrigin({
		appBaseUrl: env.APP_BASE_URL,
		nodeSlug,
		service: SANDBOX_SERVICE_NAME,
	});
}
