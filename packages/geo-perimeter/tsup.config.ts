// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { defineConfig } from "tsup";

// Two separate builds keep root `.` free of Node builtins and `geoip-country`.
// `build` cleans `dist/` once before tsup runs, so `clean: false` preserves both entries.
export default defineConfig([
  {
    entry: ["src/index.ts"],
    format: ["esm"],
    splitting: false,
    dts: false,
    clean: false,
    sourcemap: true,
    platform: "neutral",
    target: "es2020",
    external: [],
  },
  {
    entry: ["src/server.ts"],
    format: ["esm"],
    splitting: false,
    dts: false,
    clean: false,
    sourcemap: true,
    platform: "node",
    target: "node22",
    external: ["geoip-country", "node:net", "node:module"],
  },
]);
