#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = resolve(pkgRoot, "dist/cli.js");

if (!existsSync(cliPath)) {
	execFileSync("pnpm", ["--filter", "@cogni-dao/local-dev...", "build"], {
		cwd: resolve(pkgRoot, "../.."),
		stdio: "inherit",
	});
}

const { main } = await import(pathToFileURL(cliPath).href);
process.exitCode = await main(process.argv.slice(2));
