// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/version/build-info`
 * Purpose: The one builder of the build-version payload, shared by /version and the selection probe route.
 * Scope: Pure read of build-time env; no IO.
 * Invariants: Output always satisfies metaVersionOperation.output.
 * Side-effects: none
 * @public
 */

import { metaVersionOperation } from "@cogni/node-contracts";
import { serverEnv } from "@/shared/env";

export function buildVersionPayload() {
  const env = serverEnv();
  return metaVersionOperation.output.parse({
    version:
      // biome-ignore lint/style/noProcessEnv: build-time constant from npm_package_version
      process.env.npm_package_version || "unknown",
    buildSha: env.APP_BUILD_SHA || undefined,
    // biome-ignore lint/style/noProcessEnv: build-time constant
    buildTime: process.env.BUILD_TIME || undefined,
  });
}
