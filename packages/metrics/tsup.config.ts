// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { defineConfig } from "tsup";

// Shared chunks preserve error identity between root and adapter imports.
// biome-ignore lint/style/noDefaultExport: build tool configuration entrypoint
export default defineConfig({
	entry: [
		"src/index.ts",
		"src/adapters/postgres.ts",
		"src/contracts.ts",
		"src/progress.ts",
		"src/http.ts",
		"src/fleet-train-lag.ts",
		"src/knowledge.ts",
		"src/prometheus.ts",
		"src/schema.ts",
		"src/sources.ts",
		"src/no-inline-history.ts",
		"src/usage.ts",
	],
	format: ["esm"],
	splitting: true,
	dts: false,
	clean: true,
	sourcemap: true,
	platform: "neutral",
	external: ["zod", "postgres", "drizzle-orm"],
});
