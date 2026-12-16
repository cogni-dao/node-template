// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/local-dev/migrate`
 * Purpose: Delegate local PostgreSQL and optional Doltgres migrations to the consuming node's `scripts/db/migrate*.mjs`.
 * Scope: Runs Postgres migrations with `DATABASE_MIGRATION_URL` mapped to `DATABASE_URL` and `NODE_NAME` set to `intent.name`; reconciles local `app`/`service` grants after migrations when `migration_<slug>` differs from `app_<slug>`. Skips Doltgres cleanly when `DOLTGRES_URL` is unset.
 * Invariants:
 *   - NODE_OWNS_JOURNALS: never ships migration SQL inside `@cogni-dao/local-dev`.
 *   - RLS_PRESERVED: only grants table/sequence/function privileges to `app_<slug>` and `service_<slug>`, never `BYPASSRLS` to `app_<slug>`.
 * Side-effects: IO (executes node migration scripts and optional grant reconciliation SQL).
 * Links: local-dev-package-design, app/tests/unit/app/migration-role.test.ts
 * @public
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import postgres from "postgres";
import type { ValidatedLocalConfig } from "./config";

function quoteIdent(ident: string): string {
	return `"${ident.replaceAll('"', '""')}"`;
}

/**
 * Migration 0041/0042 grant `EXECUTE ON FUNCTION agent_has_scope(text, text) TO CURRENT_USER`.
 * When local dev runs migrations with `migration_<slug>` while the app runtime connects with
 * `app_<slug>`, reconcile schema/table/sequence/function grants to `app_<slug>` and `service_<slug>`.
 */
export async function reconcileLocalPostgresGrants(
	config: ValidatedLocalConfig,
): Promise<void> {
	const migrationUrl = new URL(config.migrationUrl);
	const appUrl = new URL(config.baseEnv.DATABASE_URL as string);
	const serviceUrl = new URL(config.baseEnv.DATABASE_SERVICE_URL as string);

	const migrationRole = decodeURIComponent(migrationUrl.username);
	const appRole = decodeURIComponent(appUrl.username);
	const serviceRole = decodeURIComponent(serviceUrl.username);

	if (migrationRole === appRole && migrationRole === serviceRole) {
		return;
	}

	const sql = postgres(config.migrationUrl, {
		max: 1,
		prepare: false,
		onnotice: () => {},
	});
	try {
		const targets = [...new Set([appRole, serviceRole])]
			.map(quoteIdent)
			.join(", ");
		await sql.unsafe(`GRANT USAGE ON SCHEMA public TO ${targets}`);
		await sql.unsafe(
			`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${targets}`,
		);
		await sql.unsafe(
			`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${targets}`,
		);
		await sql.unsafe(
			`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO ${targets}`,
		);
	} finally {
		await sql.end({ timeout: 2 });
	}
}

/**
 * Resolve the runnable script entrypoint for a node migration wrapper.
 * `scripts/db/migrate.mjs` only imports `@cogni-dao/node-migrator/cli`, which is
 * typically declared inside `app/package.json` rather than root `node_modules`.
 */
export function resolveMigrationRunnerEntry(
	root: string,
	scriptPath: string,
): string {
	const source = readFileSync(scriptPath, "utf8");
	if (source.includes("@cogni-dao/node-migrator/cli")) {
		const appPackageJson = resolve(root, "app/package.json");
		if (existsSync(appPackageJson)) {
			const appRequire = createRequire(appPackageJson);
			return appRequire.resolve("@cogni-dao/node-migrator/cli");
		}
	}
	return scriptPath;
}

async function ensureDoltgresDatabase(doltgresUrl: string): Promise<void> {
	const parsed = new URL(doltgresUrl);
	const dbName = parsed.pathname.replace(/^\//, "");
	if (!dbName || dbName === "postgres") return;
	const adminUrl = new URL(doltgresUrl);
	adminUrl.pathname = "/postgres";
	const sql = postgres(adminUrl.toString(), {
		max: 1,
		prepare: false,
		onnotice: () => {},
	});
	try {
		await sql.unsafe(`CREATE DATABASE ${quoteIdent(dbName)}`);
	} catch (error) {
		if (!/already exists/i.test(String(error))) {
			throw error;
		}
	} finally {
		await sql.end({ timeout: 2 });
	}
}

/** Run this node's PostgreSQL migrations and, when `DOLTGRES_URL` is configured, Doltgres migrations. */
export async function runLocalMigrations(
	config: ValidatedLocalConfig,
	childEnv: Record<string, string>,
): Promise<void> {
	const targets: Array<[string, string, string]> = [
		["migrate.mjs", "migrations", config.migrationUrl],
	];
	if (config.doltgresUrl) {
		await ensureDoltgresDatabase(config.doltgresUrl);
		targets.push([
			"migrate-doltgres.mjs",
			"doltgres-migrations",
			config.doltgresUrl,
		]);
	}

	for (const [script, folder, databaseUrl] of targets) {
		const scriptPath = resolve(config.root, "scripts/db", script);
		const folderPath = resolve(
			config.root,
			"app/src/adapters/server/db",
			folder,
		);
		if (!existsSync(scriptPath) || !existsSync(folderPath)) {
			throw new Error(
				`Expected node migration runner and journal at ${scriptPath} and ${folderPath}`,
			);
		}
		const runnerEntry = resolveMigrationRunnerEntry(config.root, scriptPath);
		execFileSync(process.execPath, [runnerEntry, folderPath], {
			cwd: config.root,
			env: {
				...childEnv,
				NODE_NAME: config.slug,
				DATABASE_URL: databaseUrl,
			},
			stdio: "inherit",
		});
	}

	await reconcileLocalPostgresGrants(config);
}
