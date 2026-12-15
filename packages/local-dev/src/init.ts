// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/local-dev/init`
 * Purpose: Opt-in, non-destructive native local bootstrap (`cogni-local-dev init`).
 * Scope: Initializes a new native PostgreSQL 15 cluster under `LOCAL_DATA_DIR/pg` (`app_<slug>`, `service_<slug>`,
 *   `migration_<slug>`, `cogni_<slug>`) and writes the primary checkout's `.env.local` (mode `0600`) ONLY when absent.
 * Invariants:
 *   - NEVER_OVERWRITES: refuses if `.env.local` or `LOCAL_DATA_DIR/pg/PG_VERSION` already exists.
 *   - NEVER_TOUCHES_ENV_COGNI: leaves `.env.cogni` and `.local-auth` untouched.
 *   - RLS_PRESERVED: creates separate `app_<slug>` (`NOBYPASSRLS`) and `service_<slug>` (`BYPASSRLS`) roles.
 * Side-effects: IO (runs `initdb`/`pg_ctl`, creates roles/DB, writes `.env.local` mode 0600 in primary checkout).
 * Links: local-dev-package-design
 * @public
 */

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import postgres from "postgres";
import {
	loadRepoIdentity,
	resolvePrimaryCheckout,
	syncWorktreeEnvFiles,
} from "./config";
import { resolveSharedWorkerSource } from "./shared-worker";

export interface InitPlan {
	slug: string;
	dbSlug: string;
	nodeId: string;
	primaryRoot: string;
	envPath: string;
	dataDir: string;
	pgDir: string;
	appPort: number;
	graphPort: number;
	pgPort: number;
	redisPort: number;
	temporalPort: number;
	gatewayPort: number;
	workerPort: number;
	workerSource?: string;
	openrouterApiKey: string;
	evmRpcUrl: string;
}

export interface GeneratedSecrets {
	appDbPassword: string;
	serviceDbPassword: string;
	migrationDbPassword: string;
	authSecret: string;
	billingIngestToken: string;
	schedulerApiToken: string;
	litellmMasterKey: string;
}

const quoteIdent = (ident: string): string =>
	`"${ident.replaceAll('"', '""')}"`;
const quoteLit = (value: string): string => `'${value.replaceAll("'", "''")}'`;

function parseInitPort(
	raw: string | undefined,
	fallback: number,
	name: string,
): number {
	const val = raw === undefined ? fallback : Number(raw);
	if (!Number.isInteger(val) || val < 1024 || val > 65535) {
		throw new Error(`${name} must be an integer from 1024 through 65535`);
	}
	return val;
}

export function generateLocalSecrets(): GeneratedSecrets {
	const hex32 = () => randomBytes(32).toString("hex");
	const pw = () => randomBytes(24).toString("base64url");
	return {
		appDbPassword: pw(),
		serviceDbPassword: pw(),
		migrationDbPassword: pw(),
		authSecret: hex32(),
		billingIngestToken: hex32(),
		schedulerApiToken: hex32(),
		litellmMasterKey: `sk-local-${randomBytes(24).toString("hex")}`,
	};
}

export function buildLocalEnvContent(
	plan: InitPlan,
	secrets: GeneratedSecrets,
): string {
	const dbName = `cogni_${plan.dbSlug}`;
	const lines = [
		`# Generated once by cogni-local-dev init for ${plan.slug} (${plan.nodeId}).`,
		"NODE_ENV=development",
		"TZ=UTC",
		"APP_ENV=production",
		"DEPLOY_ENVIRONMENT=local",
		`PORT=${plan.appPort}`,
		`LANGGRAPH_PORT=${plan.graphPort}`,
		`APP_BASE_URL=http://127.0.0.1:${plan.appPort}`,
		`NEXTAUTH_URL=http://127.0.0.1:${plan.appPort}`,
		`LANGGRAPH_DEV_URL=http://127.0.0.1:${plan.graphPort}`,
		`DATABASE_URL=postgresql://app_${plan.dbSlug}:${secrets.appDbPassword}@127.0.0.1:${plan.pgPort}/${dbName}`,
		`DATABASE_SERVICE_URL=postgresql://service_${plan.dbSlug}:${secrets.serviceDbPassword}@127.0.0.1:${plan.pgPort}/${dbName}`,
		`DATABASE_MIGRATION_URL=postgresql://migration_${plan.dbSlug}:${secrets.migrationDbPassword}@127.0.0.1:${plan.pgPort}/${dbName}`,
		`REDIS_URL=redis://127.0.0.1:${plan.redisPort}`,
		`TEMPORAL_ADDRESS=127.0.0.1:${plan.temporalPort}`,
		"TEMPORAL_NAMESPACE=cogni-local",
		`TEMPORAL_TASK_QUEUE=${plan.slug}-local-scheduler`,
		`SCHEDULER_WORKER_HEALTH_URL=http://127.0.0.1:${plan.workerPort}`,
		`SCHEDULER_API_TOKEN=${secrets.schedulerApiToken}`,
		`AUTH_SECRET=${secrets.authSecret}`,
		`BILLING_INGEST_TOKEN=${secrets.billingIngestToken}`,
		`LITELLM_BASE_URL=http://127.0.0.1:${plan.gatewayPort}`,
		`LITELLM_MASTER_KEY=${secrets.litellmMasterKey}`,
		`EVM_RPC_URL=${plan.evmRpcUrl}`,
		"DB_POOL_MAX=1",
		"DB_SERVICE_POOL_MAX=2",
		"GOVERNANCE_SCHEDULES_ENABLED=false",
		"LANGSMITH_TRACING=false",
		"MCP_CONFIG_PATH=./config/mcp.servers.json",
		`LOCAL_DATA_DIR=${plan.dataDir}`,
		`LOCAL_SHARED_WORKER_SOURCE=${plan.workerSource ?? ""}`,
		"LOCAL_LITELLM_VERSION=1.113.4",
		`OPENROUTER_API_KEY=${plan.openrouterApiKey}`,
		"",
	];
	return lines.join("\n");
}

export function planNativeInit(
	root: string,
	options: {
		appPort?: string;
		graphPort?: string;
		pgPort?: string;
		redisPort?: string;
		temporalPort?: string;
		gatewayPort?: string;
		workerPort?: string;
		dataDir?: string;
		workerSource?: string;
		openrouterKey?: string;
		evmRpcUrl?: string;
	} = {},
	ambientEnv: NodeJS.ProcessEnv = process.env,
): InitPlan {
	const resolvedRoot = resolve(root);
	const primaryRoot = resolvePrimaryCheckout(resolvedRoot);
	const identity = loadRepoIdentity(resolvedRoot);
	const slug = identity.intent.name;
	const dbSlug = slug.replaceAll("-", "_");
	const envPath = join(primaryRoot, ".env.local");
	const worktreeEnvPath = join(resolvedRoot, ".env.local");

	if (existsSync(worktreeEnvPath) || existsSync(envPath)) {
		throw new Error(
			`.env.local already exists (${existsSync(worktreeEnvPath) ? worktreeEnvPath : envPath}); refusing to overwrite existing local configuration`,
		);
	}

	const dataDir = resolve(
		options.dataDir ??
			ambientEnv.LOCAL_DATA_DIR ??
			join(homedir(), ".local/share", `cogni-${slug}`),
	);
	const pgDir = join(dataDir, "pg");
	if (existsSync(join(pgDir, "PG_VERSION"))) {
		throw new Error(
			`Persistent Postgres cluster already exists at ${pgDir}; refusing to overwrite or replace an existing database`,
		);
	}

	const appPort = parseInitPort(options.appPort, 3200, "--app-port");
	const graphPort = parseInitPort(options.graphPort, 2025, "--graph-port");
	const pgPort = parseInitPort(options.pgPort, 55432, "--pg-port");
	const redisPort = parseInitPort(options.redisPort, 6379, "--redis-port");
	const temporalPort = parseInitPort(
		options.temporalPort,
		7233,
		"--temporal-port",
	);
	const gatewayPort = parseInitPort(
		options.gatewayPort,
		4001,
		"--gateway-port",
	);
	const workerPort = parseInitPort(options.workerPort, 9001, "--worker-port");

	const distinctPorts = new Set([
		appPort,
		graphPort,
		pgPort,
		redisPort,
		temporalPort,
		gatewayPort,
		workerPort,
	]);
	if (distinctPorts.size !== 7) {
		throw new Error(
			"All local ports (app, graph, pg, redis, temporal, gateway, worker) must differ",
		);
	}

	let workerSource: string | undefined;
	try {
		workerSource = resolveSharedWorkerSource(
			options.workerSource ?? ambientEnv.LOCAL_SHARED_WORKER_SOURCE,
			primaryRoot,
		);
	} catch {
		workerSource =
			options.workerSource ?? ambientEnv.LOCAL_SHARED_WORKER_SOURCE;
	}

	return {
		slug,
		dbSlug,
		nodeId: identity.node_id,
		primaryRoot,
		envPath,
		dataDir,
		pgDir,
		appPort,
		graphPort,
		pgPort,
		redisPort,
		temporalPort,
		gatewayPort,
		workerPort,
		workerSource,
		openrouterApiKey:
			options.openrouterKey ?? ambientEnv.OPENROUTER_API_KEY ?? "",
		evmRpcUrl:
			options.evmRpcUrl ?? ambientEnv.EVM_RPC_URL ?? "https://mainnet.base.org",
	};
}

async function isLoopbackPortFree(port: number): Promise<boolean> {
	return new Promise<boolean>((accept) => {
		const server = createServer();
		server.once("error", () => accept(false));
		server.listen(port, "127.0.0.1", () => server.close(() => accept(true)));
	});
}

/** Find the first unbound loopback port starting at `preferred` not in `reserved`. */
export async function findFreeLoopbackPort(
	preferred: number,
	reserved: ReadonlySet<number> = new Set(),
): Promise<number> {
	for (let port = preferred; port <= 65535; port++) {
		if (!reserved.has(port) && (await isLoopbackPortFree(port))) {
			return port;
		}
	}
	throw new Error(`No free loopback port available starting at ${preferred}`);
}

async function assertPortFreeForInit(port: number): Promise<void> {
	if (!(await isLoopbackPortFree(port))) {
		throw new Error(
			`Postgres init port ${port} is occupied; pass a free --pg-port`,
		);
	}
}

export async function runInitCli(
	argv: string[],
	root = process.cwd(),
): Promise<number> {
	const { values } = parseArgs({
		args: argv,
		options: {
			"app-port": { type: "string" },
			"graph-port": { type: "string" },
			"pg-port": { type: "string" },
			"redis-port": { type: "string" },
			"temporal-port": { type: "string" },
			"gateway-port": { type: "string" },
			"worker-port": { type: "string" },
			"data-dir": { type: "string" },
			"worker-source": { type: "string" },
			"openrouter-key": { type: "string" },
			"evm-rpc-url": { type: "string" },
		},
	});

	const reserved = new Set<number>();
	const pickPort = async (
		explicit: string | undefined,
		fallback: number,
		flag: string,
	): Promise<string> => {
		if (explicit !== undefined) {
			const port = parseInitPort(explicit, fallback, flag);
			reserved.add(port);
			return String(port);
		}
		const chosen = await findFreeLoopbackPort(fallback, reserved);
		reserved.add(chosen);
		return String(chosen);
	};

	const appPort = await pickPort(values["app-port"], 3200, "--app-port");
	const graphPort = await pickPort(values["graph-port"], 2025, "--graph-port");
	const pgPort = await pickPort(values["pg-port"], 55432, "--pg-port");
	const redisPort = await pickPort(values["redis-port"], 6379, "--redis-port");
	const temporalPort = await pickPort(
		values["temporal-port"],
		7233,
		"--temporal-port",
	);
	const gatewayPort = await pickPort(
		values["gateway-port"],
		4001,
		"--gateway-port",
	);
	const workerPort = await pickPort(
		values["worker-port"],
		9001,
		"--worker-port",
	);

	const plan = planNativeInit(root, {
		appPort,
		graphPort,
		pgPort,
		redisPort,
		temporalPort,
		gatewayPort,
		workerPort,
		dataDir: values["data-dir"],
		workerSource: values["worker-source"],
		openrouterKey: values["openrouter-key"],
		evmRpcUrl: values["evm-rpc-url"],
	});

	await assertPortFreeForInit(plan.pgPort);
	const secrets = generateLocalSecrets();

	mkdirSync(plan.dataDir, { recursive: true, mode: 0o700 });
	const initdbBin = process.env.LOCAL_INITDB ?? "initdb";
	const pgCtl = process.env.LOCAL_PG_CTL ?? "pg_ctl";

	execFileSync(
		initdbBin,
		[
			"-D",
			plan.pgDir,
			"--username=postgres",
			"--auth=trust",
			"--encoding=UTF8",
			"--locale=C",
		],
		{
			env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
			stdio: "inherit",
		},
	);
	appendFileSync(
		join(plan.pgDir, "postgresql.conf"),
		`\nlisten_addresses = '127.0.0.1'\nport = ${plan.pgPort}\nmax_connections = 32\nshared_buffers = '64MB'\ntimezone = 'UTC'\n`,
	);

	const pgLog = join(plan.dataDir, "postgres-init.log");
	execFileSync(pgCtl, ["-D", plan.pgDir, "-l", pgLog, "-w", "start"], {
		stdio: "inherit",
	});

	try {
		const dbName = `cogni_${plan.dbSlug}`;
		const appRole = `app_${plan.dbSlug}`;
		const serviceRole = `service_${plan.dbSlug}`;
		const migrationRole = `migration_${plan.dbSlug}`;

		const adminSql = postgres(
			`postgresql://postgres@127.0.0.1:${plan.pgPort}/postgres`,
			{
				max: 1,
				prepare: false,
				onnotice: () => {},
			},
		);
		try {
			await adminSql.unsafe(
				`CREATE ROLE ${quoteIdent(appRole)} LOGIN PASSWORD ${quoteLit(secrets.appDbPassword)} NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`,
			);
			await adminSql.unsafe(
				`CREATE ROLE ${quoteIdent(serviceRole)} LOGIN PASSWORD ${quoteLit(secrets.serviceDbPassword)} NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS`,
			);
			await adminSql.unsafe(
				`CREATE ROLE ${quoteIdent(migrationRole)} LOGIN PASSWORD ${quoteLit(secrets.migrationDbPassword)} NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`,
			);
			await adminSql.unsafe(
				`CREATE DATABASE ${quoteIdent(dbName)} OWNER ${quoteIdent(migrationRole)}`,
			);
		} finally {
			await adminSql.end({ timeout: 2 });
		}

		const dbSql = postgres(
			`postgresql://postgres@127.0.0.1:${plan.pgPort}/${dbName}`,
			{
				max: 1,
				prepare: false,
				onnotice: () => {},
			},
		);
		try {
			await dbSql.unsafe(
				`GRANT USAGE ON SCHEMA public TO ${quoteIdent(appRole)}, ${quoteIdent(serviceRole)}`,
			);
			await dbSql.unsafe(
				`GRANT USAGE, CREATE ON SCHEMA public TO ${quoteIdent(migrationRole)}`,
			);
			await dbSql.unsafe(
				`ALTER DEFAULT PRIVILEGES FOR ROLE ${quoteIdent(migrationRole)} IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${quoteIdent(appRole)}, ${quoteIdent(serviceRole)}`,
			);
			await dbSql.unsafe(
				`ALTER DEFAULT PRIVILEGES FOR ROLE ${quoteIdent(migrationRole)} IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${quoteIdent(appRole)}, ${quoteIdent(serviceRole)}`,
			);
		} finally {
			await dbSql.end({ timeout: 2 });
		}
	} finally {
		execFileSync(pgCtl, ["-D", plan.pgDir, "-m", "fast", "-w", "stop"], {
			stdio: "inherit",
		});
	}

	writeFileSync(plan.envPath, buildLocalEnvContent(plan, secrets), {
		mode: 0o600,
	});
	syncWorktreeEnvFiles(resolve(root), plan.primaryRoot, [".env.local"]);

	console.log(
		JSON.stringify(
			{
				ok: true,
				slug: plan.slug,
				nodeId: plan.nodeId,
				envPath: plan.envPath,
				dataDir: plan.dataDir,
				pgPort: plan.pgPort,
				appPort: plan.appPort,
				graphPort: plan.graphPort,
				redisPort: plan.redisPort,
				temporalPort: plan.temporalPort,
				gatewayPort: plan.gatewayPort,
				workerPort: plan.workerPort,
				needsOpenRouterKey: !plan.openrouterApiKey,
				needsWorkerSource: !plan.workerSource,
			},
			null,
			2,
		),
	);
	return 0;
}
