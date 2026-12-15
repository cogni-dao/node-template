// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { defineConfig } from "tsup";

// biome-ignore lint/style/noDefaultExport: build tool configuration entrypoint
export default defineConfig({
  entry: { wallet: "src/wallet.ts", index: "src/index.ts", credentials: "src/credentials/index.ts", conformance: "src/credentials/conformance.ts", "grants-conformance": "src/grants-conformance.ts", orgs: "src/orgs.ts", "org-accounts": "src/org-accounts.ts", "org-statement": "src/org-statement.ts", "org-connect": "src/org-connect.ts", "service-auth": "src/service-auth.ts", schema: "src/schema.ts", host: "src/host.ts", http: "src/http.ts", "same-door-parity": "src/same-door-parity.ts", "internal-principals": "src/internal-principals.ts" },
  format: ["esm"],
  dts: false,
  clean: true,
  sourcemap: true,
  platform: "neutral",
});
