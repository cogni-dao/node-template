// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/local-dev/tsup.config`
 * Purpose: Build configuration for the shared local-dev CLI and library package.
 * Scope: Build tooling only; bundles `@cogni-dao/doltgres-admission` while keeping runtime deps external.
 * Invariants: Output is Node 22 ESM; `cli.ts` keeps its shebang; no static imports of optional node workspace deps (`viem`, `@playwright/test`).
 * Side-effects: IO
 * Links: packages/knowledge-store/tsup.config.ts, local-dev-package-design
 * @internal
 */

import { defineConfig } from "tsup";

export default defineConfig({
	entry: ["src/index.ts", "src/cli.ts"],
	format: ["esm"],
	splitting: false,
	dts: false,
	clean: false,
	sourcemap: true,
	platform: "node",
	target: "node22",
	noExternal: ["@cogni-dao/doltgres-admission"],
	external: ["esbuild", "postgres", "yaml"],
});
