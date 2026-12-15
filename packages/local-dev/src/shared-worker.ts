// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/local-dev/shared-worker`
 * Purpose: Discover the shared scheduler worker checkout, compile its Temporal workflows, and resolve `tsx` cleanly.
 * Scope: Reads `LOCAL_SHARED_WORKER_SOURCE` (or sibling `../cogni-template` / `../cogni`), builds the CJS workflow bundle with `esbuild`, and writes `worker.tsconfig.json`.
 * Invariants:
 *   - FAIL_CLOSED_DISCOVERY: refuses startup if no valid shared worker checkout exists.
 *   - NO_SOURCE_CHECKOUT_EDITS: symlinks and compiles only into `.context/tmp/native-runtime/worker`.
 * Side-effects: IO (writes compiled CJS workflow bundle, tsconfig, and `node_modules` symlink in `runtimeDir`).
 * Links: local-dev-package-design
 * @public
 */

import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

export interface PreparedSharedWorker {
	sourceRoot: string;
	entry: string;
	tsconfig: string;
	tsxImport: string;
}

function isValidWorkerCheckout(candidate: string): boolean {
	return (
		existsSync(join(candidate, "services/scheduler-worker/src/main.ts")) &&
		existsSync(
			join(candidate, "packages/temporal-workflows/src/scheduler.ts"),
		) &&
		existsSync(join(candidate, "packages/temporal-workflows/node_modules"))
	);
}

/**
 * Resolve `LOCAL_SHARED_WORKER_SOURCE`: explicit env value wins, else sibling `../cogni-template` or `../cogni`
 * relative to the primary checkout. Fails closed if none satisfies the worker checkout contract.
 */
export function resolveSharedWorkerSource(
	explicitSource: string | undefined,
	primaryRoot: string,
): string {
	const trimmed = explicitSource?.trim();
	if (trimmed) {
		const resolved = resolve(trimmed);
		if (!isValidWorkerCheckout(resolved)) {
			throw new Error(
				`LOCAL_SHARED_WORKER_SOURCE (${resolved}) must contain services/scheduler-worker/src/main.ts, packages/temporal-workflows/src/scheduler.ts, and installed node_modules`,
			);
		}
		return resolved;
	}

	const candidates = [
		resolve(primaryRoot, "../cogni-template"),
		resolve(primaryRoot, "../cogni"),
	];
	for (const candidate of candidates) {
		if (isValidWorkerCheckout(candidate)) {
			return candidate;
		}
	}

	throw new Error(
		"LOCAL_SHARED_WORKER_SOURCE is required in .env.local (checked sibling ../cogni-template and ../cogni; none contained installed scheduler-worker and temporal-workflows)",
	);
}

/** Resolve a Node `--import` URL/specifier for `tsx` from the worker checkout or consuming repo. */
export function resolveTsxImportSpecifier(
	sourceRoot: string,
	repoRoot: string,
): string {
	const anchorManifests = [
		join(sourceRoot, "services/scheduler-worker/package.json"),
		join(sourceRoot, "packages/temporal-workflows/package.json"),
		join(sourceRoot, "package.json"),
		join(repoRoot, "package.json"),
	];
	for (const manifest of anchorManifests) {
		if (!existsSync(manifest)) continue;
		try {
			const req = createRequire(manifest);
			const resolved = req.resolve("tsx");
			return pathToFileURL(resolved).href;
		} catch {
			// Try next anchor.
		}
	}
	throw new Error(
		"Could not resolve `tsx` in LOCAL_SHARED_WORKER_SOURCE or the consuming workspace; run `pnpm install` there first",
	);
}

/** Prepare the shared scheduler worker bundle and tsconfig inside `runtimeDir` without touching `sourceRoot`. */
export async function prepareSharedWorker(
	sourceRoot: string,
	runtimeDir: string,
	repoRoot: string,
): Promise<PreparedSharedWorker> {
	const entry = join(sourceRoot, "services/scheduler-worker/src/main.ts");
	const workflows = join(
		sourceRoot,
		"packages/temporal-workflows/src/scheduler.ts",
	);
	const expectedModules = join(
		sourceRoot,
		"packages/temporal-workflows/node_modules",
	);

	if (!isValidWorkerCheckout(sourceRoot)) {
		throw new Error(
			"LOCAL_SHARED_WORKER_SOURCE must contain the shared scheduler worker, workflows, and node_modules",
		);
	}

	mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
	const modules = join(runtimeDir, "node_modules");
	let modulesStat: ReturnType<typeof lstatSync> | undefined;
	try {
		modulesStat = lstatSync(modules);
	} catch {
		modulesStat = undefined;
	}
	if (modulesStat) {
		if (
			!modulesStat.isSymbolicLink() ||
			resolve(runtimeDir, readlinkSync(modules)) !== resolve(expectedModules)
		) {
			throw new Error(
				"Worker runtime belongs to another source checkout; remove only .context/tmp/native-runtime/worker and retry",
			);
		}
	} else {
		symlinkSync(expectedModules, modules, "dir");
	}

	const paths: Record<string, string[]> = {};
	for (const dir of readdirSync(join(sourceRoot, "packages"), {
		withFileTypes: true,
	})) {
		if (!dir.isDirectory()) continue;
		const pkgRoot = join(sourceRoot, "packages", dir.name);
		const manifestPath = join(pkgRoot, "package.json");
		if (!existsSync(manifestPath)) continue;
		const pkg = JSON.parse(readFileSync(manifestPath, "utf8")) as {
			name?: string;
			exports?: Record<string, string | { import?: string; default?: string }>;
		};
		if (!pkg.name?.startsWith("@cogni/")) continue;
		for (const [key, value] of Object.entries(pkg.exports ?? {})) {
			const target =
				typeof value === "string" ? value : (value.import ?? value.default);
			if (typeof target !== "string") continue;
			const src = resolve(
				pkgRoot,
				target.replace(/^\.\/dist\//, "./src/").replace(/\.js$/, ".ts"),
			);
			if (existsSync(src)) {
				paths[pkg.name + (key === "." ? "" : key.slice(1))] = [src];
			}
		}
	}

	const bundle = join(runtimeDir, "scheduler-workflows.cjs");
	await build({
		entryPoints: [workflows],
		outfile: bundle,
		bundle: true,
		format: "cjs",
		platform: "neutral",
		target: "es2022",
		external: ["@temporalio/workflow"],
		tsconfigRaw: { compilerOptions: { baseUrl: sourceRoot, paths } },
		logLevel: "warning",
	});

	const tsconfig = join(runtimeDir, "worker.tsconfig.json");
	writeFileSync(
		tsconfig,
		JSON.stringify({
			compilerOptions: {
				baseUrl: sourceRoot,
				paths: {
					"@cogni/temporal-workflows/scheduler": [bundle],
					"@cogni/scheduler-core": [
						join(sourceRoot, "packages/scheduler-core/src/index.ts"),
					],
				},
			},
		}),
		{ mode: 0o600 },
	);

	const tsxImport = resolveTsxImportSpecifier(sourceRoot, repoRoot);
	return { sourceRoot, entry, tsconfig, tsxImport };
}
