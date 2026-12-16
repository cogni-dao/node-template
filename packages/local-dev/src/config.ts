// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/local-dev/config`
 * Purpose: Load, validate, and isolate local-development environment configuration and git worktree paths.
 * Scope: Reads `.cogni/repo-spec.yaml` and `.env.local`; validates loopback URLs, role DSNs, tokens, and ports; builds isolated child process envs.
 * Invariants:
 *   - LOOPBACK_ONLY: every service endpoint must target localhost, 127.0.0.1, or [::1].
 *   - SECRET_ISOLATION: `DATABASE_MIGRATION_URL` stays out of app/graph/worker; `OPENROUTER_API_KEY` stays gateway-only.
 *   - PRESERVE_EXISTING_ENV: never overwrites an existing `.env.local`, `.env.cogni`, or symlink.
 *   - DOLTGRES_OPTIONAL: `DOLTGRES_URL` is optional; when present it must target loopback `/knowledge_<slug>`.
 * Side-effects: IO (reads repo-spec and `.env.local`; optionally copies missing worktree env files from primary clone).
 * Links: local-dev-package-design
 * @public
 */

import { execFileSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	readFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { parse } from "yaml";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const PLACEHOLDER_PATTERN = /replace-me|pending/;

export interface RepoIdentity {
	node_id: string;
	intent: {
		name: string;
	};
}

export interface ValidatedLocalConfig {
	root: string;
	primary: string;
	identity: RepoIdentity;
	slug: string;
	dbSlug: string;
	appPort: number;
	graphPort: number;
	urls: {
		app: URL;
		graph: URL;
		db: URL;
		doltgres?: URL;
		redis: URL;
		gateway: URL;
		worker: URL;
		temporal: URL;
	};
	migrationUrl: string;
	doltgresUrl?: string;
	baseEnv: Record<string, string>;
	localDataDir?: string;
	openrouterApiKey?: string;
	litellmVersion: string;
}

function hasPathEntry(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}

/** Resolve the canonical primary checkout for a git worktree via `--git-common-dir`. */
export function resolvePrimaryCheckout(root: string): string {
	try {
		const common = execFileSync(
			"git",
			["rev-parse", "--path-format=absolute", "--git-common-dir"],
			{ cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
		).trim();
		if (common) {
			return dirname(common);
		}
	} catch {
		// Non-git temp fixture directories fall back to `root`.
	}
	return root;
}

/**
 * Copy missing `.env.local` or `.env.cogni` from the primary checkout into a worktree.
 * Never replaces an existing file or symlink (e.g. Conductor `.env.cogni` symlinks).
 */
export function syncWorktreeEnvFiles(
	root: string,
	primary: string,
	names: readonly string[] = [".env.local", ".env.cogni"],
): string[] {
	if (resolve(root) === resolve(primary)) {
		return [];
	}
	const copied: string[] = [];
	for (const name of names) {
		const target = join(root, name);
		const source = join(primary, name);
		if (!hasPathEntry(target) && existsSync(source)) {
			copyFileSync(source, target);
			chmodSync(target, 0o600);
			copied.push(name);
		}
	}
	return copied;
}

/** Load and validate `.cogni/repo-spec.yaml` identity. */
export function loadRepoIdentity(root: string): RepoIdentity {
	const specPath = resolve(root, ".cogni/repo-spec.yaml");
	if (!existsSync(specPath)) {
		throw new Error(`Missing .cogni/repo-spec.yaml in ${root}`);
	}
	const parsed = parse(
		readFileSync(specPath, "utf8"),
	) as Partial<RepoIdentity> | null;
	const slug = parsed?.intent?.name?.trim();
	const nodeId = parsed?.node_id?.trim();
	if (!slug || !nodeId) {
		throw new Error(
			".cogni/repo-spec.yaml must declare node_id and intent.name",
		);
	}
	return { node_id: nodeId, intent: { name: slug } };
}

function parseLoopbackUrl(
	env: Record<string, string | undefined>,
	name: string,
	protocols: readonly string[],
): URL {
	const raw = env[name];
	if (!raw) {
		throw new Error(`${name} is required in .env.local`);
	}
	const url = new URL(raw);
	if (!LOOPBACK_HOSTS.has(url.hostname) || !protocols.includes(url.protocol)) {
		throw new Error(`${name} must use a loopback local service`);
	}
	return url;
}

function parsePort(
	env: Record<string, string | undefined>,
	name: string,
): number {
	const value = Number(env[name]);
	if (!Number.isInteger(value) || value < 1024 || value > 65535) {
		throw new Error(`${name} must be an integer from 1024 through 65535`);
	}
	return value;
}

function validateSecret(
	env: Record<string, string | undefined>,
	name: string,
	prefix?: string,
): string {
	const value = env[name];
	if (prefix) {
		if (!value?.startsWith(prefix) || PLACEHOLDER_PATTERN.test(value)) {
			throw new Error(
				`${name} must be the configured ${prefix} local gateway key`,
			);
		}
		return value;
	}
	if (!value || value.length < 32 || PLACEHOLDER_PATTERN.test(value)) {
		throw new Error(
			`${name} must be a configured local token with at least 32 characters`,
		);
	}
	return value;
}

function cleanEnvRecord(
	base: NodeJS.ProcessEnv | Record<string, string | undefined>,
): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(base)) {
		if (typeof value === "string") {
			result[key] = value;
		}
	}
	return result;
}

/** Read `.env.local` values without failing on missing optional fields (checks worktree, then primary checkout). */
export function readOptionalLocalEnv(
	root: string,
	primary = resolvePrimaryCheckout(resolve(root)),
): Record<string, string> {
	const candidates = [resolve(root, ".env.local")];
	if (resolve(primary) !== resolve(root)) {
		candidates.push(resolve(primary, ".env.local"));
	}
	for (const candidate of candidates) {
		if (existsSync(candidate)) {
			return cleanEnvRecord(parseEnv(readFileSync(candidate, "utf8")));
		}
	}
	return {};
}

/** Validate `.env.local` + `.cogni/repo-spec.yaml` and return normalized local stack configuration. */
export function loadAndValidateLocalConfig(
	root: string,
	ambientEnv: NodeJS.ProcessEnv = process.env,
): ValidatedLocalConfig {
	const resolvedRoot = resolve(root);
	const primary = resolvePrimaryCheckout(resolvedRoot);
	const envPath = resolve(resolvedRoot, ".env.local");
	if (!existsSync(envPath)) {
		throw new Error(
			`Missing ${envPath}. Copy .env.local.example to .env.local or run \`cogni-local-dev init\` once.`,
		);
	}

	const parsedFile = parseEnv(readFileSync(envPath, "utf8"));
	const env = cleanEnvRecord({ ...ambientEnv, ...parsedFile });

	if (env.TZ && env.TZ !== "UTC") {
		throw new Error("Local development requires TZ=UTC");
	}
	env.TZ = "UTC";

	const identity = loadRepoIdentity(resolvedRoot);
	const slug = identity.intent.name;
	const dbSlug = slug.replaceAll("-", "_");

	const appPort = parsePort(env, "PORT");
	const graphPort = parsePort(env, "LANGGRAPH_PORT");
	if (appPort === graphPort) {
		throw new Error("App and LangGraph ports must differ");
	}

	if (env.APP_ENV !== "production" || env.DEPLOY_ENVIRONMENT !== "local") {
		throw new Error(
			"Use APP_ENV=production and DEPLOY_ENVIRONMENT=local for real local adapters",
		);
	}

	const db = parseLoopbackUrl(env, "DATABASE_URL", [
		"postgres:",
		"postgresql:",
	]);
	parseLoopbackUrl(env, "DATABASE_SERVICE_URL", ["postgres:", "postgresql:"]);
	parseLoopbackUrl(env, "DATABASE_MIGRATION_URL", ["postgres:", "postgresql:"]);
	const doltgres = env.DOLTGRES_URL
		? parseLoopbackUrl(env, "DOLTGRES_URL", ["postgres:", "postgresql:"])
		: undefined;
	const redis = parseLoopbackUrl(env, "REDIS_URL", ["redis:"]);
	const gateway = parseLoopbackUrl(env, "LITELLM_BASE_URL", ["http:"]);
	const worker = parseLoopbackUrl(env, "SCHEDULER_WORKER_HEALTH_URL", [
		"http:",
	]);

	const app = parseLoopbackUrl(env, "APP_BASE_URL", ["http:"]);
	if (Number(app.port) !== appPort || app.pathname !== "/") {
		throw new Error("APP_BASE_URL must match its local process port");
	}
	const graph = parseLoopbackUrl(env, "LANGGRAPH_DEV_URL", ["http:"]);
	if (Number(graph.port) !== graphPort || graph.pathname !== "/") {
		throw new Error("LANGGRAPH_DEV_URL must match its local process port");
	}

	if (!env.TEMPORAL_ADDRESS) {
		throw new Error("TEMPORAL_ADDRESS is required in .env.local");
	}
	const temporal = new URL(`http://${env.TEMPORAL_ADDRESS}`);
	if (!LOOPBACK_HOSTS.has(temporal.hostname)) {
		throw new Error("TEMPORAL_ADDRESS must use the local Temporal server");
	}
	if (!env.TEMPORAL_NAMESPACE?.startsWith("cogni-local")) {
		throw new Error(
			"TEMPORAL_NAMESPACE must be an explicit cogni-local namespace",
		);
	}

	validateSecret(env, "AUTH_SECRET");
	validateSecret(env, "BILLING_INGEST_TOKEN");
	validateSecret(env, "SCHEDULER_API_TOKEN");
	validateSecret(env, "LITELLM_MASTER_KEY", "sk-");

	if (env.DOLTHUB_REMOTE_URL) {
		throw new Error("Local development must not push a DoltHub remote");
	}

	const dbName = `cogni_${dbSlug}`;
	const dsnKeys = [
		"DATABASE_URL",
		"DATABASE_SERVICE_URL",
		"DATABASE_MIGRATION_URL",
	] as const;
	const postgresTargets = dsnKeys.map((name) => {
		const url = new URL(env[name] as string);
		return `${url.hostname}:${url.port || "5432"}${url.pathname}`;
	});
	if (new Set(postgresTargets).size !== 1) {
		throw new Error(
			"PostgreSQL app, service and migration DSNs must use the same local host, port and database",
		);
	}

	const roles = ["app", "service", "migration"] as const;
	for (const [index, name] of dsnKeys.entries()) {
		const url = new URL(env[name] as string);
		const expectedUser = `${roles[index]}_${dbSlug}`;
		if (
			url.pathname !== `/${dbName}` ||
			decodeURIComponent(url.username) !== expectedUser
		) {
			throw new Error(
				`${name} must name this node's own database and consumer role`,
			);
		}
	}

	if (doltgres && doltgres.pathname !== `/knowledge_${dbSlug}`) {
		throw new Error(
			"DOLTGRES_URL must name this node's own knowledge database",
		);
	}

	return {
		root: resolvedRoot,
		primary,
		identity,
		slug,
		dbSlug,
		appPort,
		graphPort,
		urls: { app, graph, db, doltgres, redis, gateway, worker, temporal },
		migrationUrl: env.DATABASE_MIGRATION_URL as string,
		doltgresUrl: env.DOLTGRES_URL,
		baseEnv: env,
		localDataDir: env.LOCAL_DATA_DIR,
		openrouterApiKey: env.OPENROUTER_API_KEY,
		litellmVersion: env.LOCAL_LITELLM_VERSION ?? "1.113.4",
	};
}

/** Resolve git HEAD SHA cleanly, or undefined if not a git checkout. */
export function resolveGitHeadSha(root: string): string | undefined {
	try {
		const sha = execFileSync("git", ["rev-parse", "HEAD"], {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return sha || undefined;
	} catch {
		return undefined;
	}
}

export const DEFAULT_APP_MAX_OLD_SPACE_MB = 2048;
export const DEFAULT_GRAPH_MAX_OLD_SPACE_MB = 1024;
export const DEFAULT_WORKER_MAX_OLD_SPACE_MB = 512;

const NODE_FAMILY_TIMEOUT_FLAG =
	"--network-family-autoselection-attempt-timeout=2000";

function withHappyEyeballsTimeout(existing: string | undefined): string {
	const base = existing?.trim() ?? "";
	if (
		base.includes("network-family-autoselection") ||
		base.includes("no-network-family-autoselection")
	) {
		return base;
	}
	return base
		? `${base} ${NODE_FAMILY_TIMEOUT_FLAG}`
		: NODE_FAMILY_TIMEOUT_FLAG;
}

/** Append `--max-old-space-size=<mb>` to `NODE_OPTIONS` unless already configured. */
export function withNodeMemoryLimit(
	existing: string | undefined,
	maxOldSpaceMb: number,
): string {
	const base = existing?.trim() ?? "";
	if (base.includes("--max-old-space-size")) {
		return base;
	}
	const flag = `--max-old-space-size=${maxOldSpaceMb}`;
	return base ? `${base} ${flag}` : flag;
}

/** Return declared Studio graph keys from `packages/langgraph-graphs/langgraph.json`, or undefined when absent/invalid. */
export function readDeclaredStudioGraphs(root: string): string[] | undefined {
	const langgraphPath = resolve(
		root,
		"packages/langgraph-graphs/langgraph.json",
	);
	if (!existsSync(langgraphPath)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(langgraphPath, "utf8")) as {
			graphs?: unknown;
		};
		return parsed.graphs &&
			typeof parsed.graphs === "object" &&
			!Array.isArray(parsed.graphs)
			? Object.keys(parsed.graphs as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

/** Build the sanitized environment passed to `next dev` and `langgraphjs dev`. */
export function sanitizeAppChildEnv(
	config: ValidatedLocalConfig,
	headSha?: string,
	options: { maxOldSpaceMb?: number; studioEnabled?: boolean } = {},
): Record<string, string> {
	const childEnv: Record<string, string> = { ...config.baseEnv };
	// Migration authority and upstream gateway credentials stay out of app/graph runtime processes.
	delete childEnv.DATABASE_MIGRATION_URL;
	delete childEnv.OPENROUTER_API_KEY;
	if (options.studioEnabled === false) {
		delete childEnv.LANGGRAPH_DEV_URL;
	}

	childEnv.TZ = "UTC";
	childEnv.NODE_ENV = "development";
	childEnv.COGNI_REPO_PATH = config.root;
	childEnv.MCP_CONFIG_PATH = resolve(config.root, "config/mcp.servers.json");
	childEnv.NEXT_TELEMETRY_DISABLED = "1";
	childEnv.COGNI_LOCAL_INPROC = "true";
	childEnv.NODE_OPTIONS = withNodeMemoryLimit(
		withHappyEyeballsTimeout(childEnv.NODE_OPTIONS),
		options.maxOldSpaceMb ?? DEFAULT_APP_MAX_OLD_SPACE_MB,
	);

	const sha = headSha ?? childEnv.APP_BUILD_SHA ?? childEnv.COGNI_REPO_SHA;
	if (sha) {
		childEnv.APP_BUILD_SHA = sha;
		childEnv.COGNI_REPO_SHA = sha;
	}
	return childEnv;
}

/** Build an allowlisted environment for the local shared scheduler worker. */
export function sanitizeWorkerChildEnv(
	config: ValidatedLocalConfig,
	prepared: { tsconfig: string },
): Record<string, string> {
	return {
		...(config.baseEnv.PATH ? { PATH: config.baseEnv.PATH } : {}),
		...(config.baseEnv.HOME ? { HOME: config.baseEnv.HOME } : {}),
		NODE_OPTIONS: withNodeMemoryLimit(
			withHappyEyeballsTimeout(config.baseEnv.NODE_OPTIONS),
			DEFAULT_WORKER_MAX_OLD_SPACE_MB,
		),
		TZ: "UTC",
		NODE_ENV: "development",
		LOG_LEVEL: "info",
		SERVICE_NAME: `${config.slug}-local-scheduler`,
		HEALTH_PORT: String(config.urls.worker.port),
		TEMPORAL_ADDRESS: config.baseEnv.TEMPORAL_ADDRESS as string,
		TEMPORAL_NAMESPACE: config.baseEnv.TEMPORAL_NAMESPACE as string,
		TEMPORAL_TASK_QUEUE:
			config.baseEnv.TEMPORAL_TASK_QUEUE || "scheduler-tasks",
		SCHEDULER_API_TOKEN: config.baseEnv.SCHEDULER_API_TOKEN as string,
		COGNI_NODE_ENDPOINTS: `${config.identity.node_id}=${config.urls.app.origin}`,
		TSX_TSCONFIG_PATH: prepared.tsconfig,
	};
}

/** Build an allowlisted environment for the local LiteLLM gateway. */
export function sanitizeGatewayChildEnv(
	config: ValidatedLocalConfig,
): Record<string, string> {
	if (!config.openrouterApiKey) {
		throw new Error(
			"OPENROUTER_API_KEY is required in .env.local for the local LiteLLM gateway",
		);
	}
	return {
		...(config.baseEnv.PATH ? { PATH: config.baseEnv.PATH } : {}),
		...(config.baseEnv.HOME ? { HOME: config.baseEnv.HOME } : {}),
		TZ: "UTC",
		OPENROUTER_API_KEY: config.openrouterApiKey,
		LITELLM_MASTER_KEY: config.baseEnv.LITELLM_MASTER_KEY as string,
		LITELLM_LOG: "ERROR",
	};
}
