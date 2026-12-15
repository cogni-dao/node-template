// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/local-dev/vitest.config`
 * Purpose: Vitest configuration for `@cogni-dao/local-dev` unit and packed-tarball tests.
 * Scope: Package-local tests; does not require Docker or a running node stack.
 * Invariants: Runs in Node environment.
 * Side-effects: none
 * Links: packages/local-dev/package.json
 * @internal
 */

import { defineProject } from "vitest/config";

export default defineProject({
	test: {
		name: "local-dev",
		globals: true,
		environment: "node",
		include: ["tests/**/*.{test,spec}.ts"],
		exclude: ["node_modules", "dist"],
	},
});
