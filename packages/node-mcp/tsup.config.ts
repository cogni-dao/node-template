// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { defineConfig } from "tsup";

// Two builds, so the browser entry can never share a chunk with the server SDK (CLIENT_BUNDLE_ZERO_SERVER_SDK).
// esbuild keeps the source's "use client" directive at the top of dist/webmcp.js.
// biome-ignore lint/style/noDefaultExport: build tool configuration entrypoint
export default defineConfig([
  {
    entry: ["src/index.ts"],
    format: ["esm"],
    splitting: false,
    dts: false,
    clean: false,
    sourcemap: true,
    platform: "node",
    external: ["@modelcontextprotocol/server", "zod"],
  },
  {
    entry: ["src/webmcp.tsx"],
    format: ["esm"],
    splitting: false,
    dts: false,
    clean: false,
    sourcemap: true,
    platform: "browser",
    external: ["react", "react/jsx-runtime", "zod"],
  },
]);
