// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
	buildDockerComposeArtifacts,
	buildLocalEnvContent,
	buildPostgresInitScript,
	DEFAULT_APP_MAX_OLD_SPACE_MB,
	DEFAULT_GRAPH_MAX_OLD_SPACE_MB,
	DEFAULT_WORKER_MAX_OLD_SPACE_MB,
	discoverStackStates,
	findFreeLoopbackPort,
	findMissingWorkspacePackageBuilds,
	generateLocalSecrets,
	isOwnedProcessAlive,
	isPidAlive,
	loadAndValidateLocalConfig,
	parseRequestedBackend,
	planNativeInit,
	resolveInfraBackend,
	resolveLitellmConfigPath,
	resolveMigrationRunnerEntry,
	resolveSharedWorkerSource,
	resolveShouldStartStudio,
	runSiweLoginCli,
	runStackDownCli,
	runStackStatusCli,
	sanitizeAppChildEnv,
	sanitizeGatewayChildEnv,
	sanitizeWorkerChildEnv,
	syncWorktreeEnvFiles,
	verifyLocalStack,
	withNodeMemoryLimit,
	writeDockerComposeArtifacts,
} from "../src/index";
import {
	readPidStartTime,
	resolveStateFilePaths,
	writeStackState,
} from "../src/stack-state";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof createServer>> = [];
const trackedTestPids: number[] = [];

function makeTempDir(prefix = "local-dev-test-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function writeRepoSpec(
	dir: string,
	slug = "beacon",
	nodeId = "f97f68f2-8406-4a3b-b5a9-d579b779f19d",
) {
	mkdirSync(join(dir, ".cogni"), { recursive: true });
	writeFileSync(
		join(dir, ".cogni/repo-spec.yaml"),
		`node_id: "${nodeId}"\nintent:\n  name: ${slug}\n`,
	);
}

function writeValidEnv(
	dir: string,
	slug = "beacon",
	extras: Record<string, string> = {},
) {
	const dbSlug = slug.replaceAll("-", "_");
	const base: Record<string, string> = {
		NODE_ENV: "development",
		TZ: "UTC",
		APP_ENV: "production",
		DEPLOY_ENVIRONMENT: "local",
		PORT: "3200",
		LANGGRAPH_PORT: "2025",
		APP_BASE_URL: "http://127.0.0.1:3200",
		NEXTAUTH_URL: "http://127.0.0.1:3200",
		LANGGRAPH_DEV_URL: "http://127.0.0.1:2025",
		DATABASE_URL: `postgresql://app_${dbSlug}:secret-pass@127.0.0.1:55432/cogni_${dbSlug}`,
		DATABASE_SERVICE_URL: `postgresql://service_${dbSlug}:secret-pass@127.0.0.1:55432/cogni_${dbSlug}`,
		DATABASE_MIGRATION_URL: `postgresql://migration_${dbSlug}:secret-pass@127.0.0.1:55432/cogni_${dbSlug}`,
		REDIS_URL: "redis://127.0.0.1:6379",
		TEMPORAL_ADDRESS: "127.0.0.1:7233",
		TEMPORAL_NAMESPACE: "cogni-local",
		TEMPORAL_TASK_QUEUE: `${slug}-local-scheduler`,
		SCHEDULER_WORKER_HEALTH_URL: "http://127.0.0.1:9001",
		SCHEDULER_API_TOKEN: "a".repeat(32),
		AUTH_SECRET: "b".repeat(32),
		BILLING_INGEST_TOKEN: "c".repeat(32),
		LITELLM_BASE_URL: "http://127.0.0.1:4001",
		LITELLM_MASTER_KEY: "sk-local-valid-gateway-key-1234567890",
		OPENROUTER_API_KEY: "sk-or-v1-secret-upstream",
		...extras,
	};
	writeFileSync(
		join(dir, ".env.local"),
		Object.entries(base)
			.filter(([, v]) => v !== "")
			.map(([k, v]) => `${k}=${v}`)
			.join("\n"),
	);
}

afterEach(async () => {
	while (trackedTestPids.length) {
		const pid = trackedTestPids.pop();
		if (pid) {
			try {
				process.kill(-pid, "SIGKILL");
			} catch {
				// Process group already exited.
			}
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// Process already exited.
			}
		}
	}
	while (servers.length) {
		const srv = servers.pop();
		if (srv) {
			await new Promise<void>((resolve) => srv.close(() => resolve()));
		}
	}
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("@cogni-dao/local-dev config & env isolation", () => {
	it("validates a generic node without DOLTGRES_URL and isolates secrets per child process", () => {
		const dir = makeTempDir();
		writeRepoSpec(dir, "my-node", "11111111-2222-3333-4444-555555555555");
		writeValidEnv(dir, "my-node");

		const cfg = loadAndValidateLocalConfig(dir, {});
		expect(cfg.slug).toBe("my-node");
		expect(cfg.dbSlug).toBe("my_node");
		expect(cfg.doltgresUrl).toBeUndefined();

		const appEnv = sanitizeAppChildEnv(cfg, "deadbeef");
		expect(appEnv.DATABASE_MIGRATION_URL).toBeUndefined();
		expect(appEnv.OPENROUTER_API_KEY).toBeUndefined();
		expect(appEnv.APP_BUILD_SHA).toBe("deadbeef");
		expect(appEnv.COGNI_REPO_SHA).toBe("deadbeef");
		expect(appEnv.COGNI_LOCAL_INPROC).toBe("true");
		expect(appEnv.COGNI_REPO_PATH).toBe(cfg.root);
		expect(appEnv.TZ).toBe("UTC");
		expect(appEnv.NODE_OPTIONS).toContain(
			"--network-family-autoselection-attempt-timeout=2000",
		);
		expect(appEnv.NODE_OPTIONS).toContain(
			`--max-old-space-size=${DEFAULT_APP_MAX_OLD_SPACE_MB}`,
		);
		expect(appEnv.LANGGRAPH_DEV_URL).toBe("http://127.0.0.1:2025");

		const inprocAppEnv = sanitizeAppChildEnv(cfg, "deadbeef", {
			studioEnabled: false,
		});
		expect(inprocAppEnv.LANGGRAPH_DEV_URL).toBeUndefined();

		const graphEnv = sanitizeAppChildEnv(cfg, "deadbeef", {
			maxOldSpaceMb: DEFAULT_GRAPH_MAX_OLD_SPACE_MB,
			studioEnabled: true,
		});
		expect(graphEnv.NODE_OPTIONS).toContain(
			`--max-old-space-size=${DEFAULT_GRAPH_MAX_OLD_SPACE_MB}`,
		);

		expect(withNodeMemoryLimit("--max-old-space-size=4096", 2048)).toBe(
			"--max-old-space-size=4096",
		);

		const workerEnv = sanitizeWorkerChildEnv(cfg, {
			tsconfig: "/tmp/worker.tsconfig.json",
		});
		expect(workerEnv.OPENROUTER_API_KEY).toBeUndefined();
		expect(workerEnv.DATABASE_MIGRATION_URL).toBeUndefined();
		expect(workerEnv.NODE_OPTIONS).toContain(
			"--network-family-autoselection-attempt-timeout=2000",
		);
		expect(workerEnv.NODE_OPTIONS).toContain(
			`--max-old-space-size=${DEFAULT_WORKER_MAX_OLD_SPACE_MB}`,
		);
		expect(workerEnv.COGNI_NODE_ENDPOINTS).toBe(
			"11111111-2222-3333-4444-555555555555=http://127.0.0.1:3200",
		);
		expect(workerEnv.SERVICE_NAME).toBe("my-node-local-scheduler");

		const gatewayEnv = sanitizeGatewayChildEnv(cfg);
		expect(gatewayEnv.OPENROUTER_API_KEY).toBe("sk-or-v1-secret-upstream");
		expect(gatewayEnv.LITELLM_MASTER_KEY).toBe(
			"sk-local-valid-gateway-key-1234567890",
		);
		expect(gatewayEnv.DATABASE_URL).toBeUndefined();
		expect(gatewayEnv.AUTH_SECRET).toBeUndefined();
	});

	it("rejects mismatched node database roles, non-UTC TZ, remote URLs, and DoltHub remote", () => {
		const dir = makeTempDir();
		writeRepoSpec(dir, "toks5");

		writeValidEnv(dir, "node-template");
		expect(() => loadAndValidateLocalConfig(dir, {})).toThrow(
			/database and consumer role/,
		);

		writeValidEnv(dir, "toks5", { TZ: "America/Los_Angeles" });
		expect(() => loadAndValidateLocalConfig(dir, {})).toThrow(/TZ=UTC/);

		writeValidEnv(dir, "toks5", { LITELLM_BASE_URL: "https://example.com" });
		expect(() => loadAndValidateLocalConfig(dir, {})).toThrow(/loopback/);

		writeValidEnv(dir, "toks5", {
			DOLTHUB_REMOTE_URL: "https://doltremoteapi.dolthub.com/foo/bar",
		});
		expect(() => loadAndValidateLocalConfig(dir, {})).toThrow(/DoltHub remote/);
	});

	it("copies missing worktree env files without overwriting existing files or symlinks", () => {
		const primary = makeTempDir("primary-");
		const worktree = makeTempDir("worktree-");
		writeFileSync(join(primary, ".env.local"), "PORT=3200\n", { mode: 0o600 });
		writeFileSync(
			join(primary, ".env.cogni"),
			"COGNI_NODE_API_KEY=primary-key\n",
			{ mode: 0o600 },
		);

		symlinkSync(join(primary, ".env.cogni"), join(worktree, ".env.cogni"));
		const copied = syncWorktreeEnvFiles(worktree, primary);
		expect(copied).toEqual([".env.local"]);
		expect(readFileSync(join(worktree, ".env.local"), "utf8")).toBe(
			"PORT=3200\n",
		);
		expect(lstatSync(join(worktree, ".env.cogni")).isSymbolicLink()).toBe(true);
		expect(readlinkSync(join(worktree, ".env.cogni"))).toBe(
			join(primary, ".env.cogni"),
		);

		// Existing file in worktree is never clobbered on rerun.
		writeFileSync(join(worktree, ".env.local"), "PORT=3299\n");
		chmodSync(join(worktree, ".env.local"), 0o600);
		expect(syncWorktreeEnvFiles(worktree, primary)).toEqual([]);
		expect(readFileSync(join(worktree, ".env.local"), "utf8")).toBe(
			"PORT=3299\n",
		);
	});
});

describe("@cogni-dao/local-dev shared worker & litellm resolution", () => {
	it("resolves sibling cogni-template when explicit env is absent and fails closed if missing", () => {
		const parent = makeTempDir("fleet-");
		const primary = join(parent, "node-template");
		const sibling = join(parent, "cogni-template");
		mkdirSync(primary, { recursive: true });
		expect(() => resolveSharedWorkerSource(undefined, primary)).toThrow(
			/LOCAL_SHARED_WORKER_SOURCE is required/,
		);

		mkdirSync(join(sibling, "services/scheduler-worker/src"), {
			recursive: true,
		});
		mkdirSync(join(sibling, "packages/temporal-workflows/src"), {
			recursive: true,
		});
		mkdirSync(join(sibling, "packages/temporal-workflows/node_modules"), {
			recursive: true,
		});
		writeFileSync(join(sibling, "services/scheduler-worker/src/main.ts"), "");
		writeFileSync(
			join(sibling, "packages/temporal-workflows/src/scheduler.ts"),
			"",
		);

		expect(resolveSharedWorkerSource(undefined, primary)).toBe(sibling);
	});

	it("prefers repo config/local-litellm.yaml and falls back to bundled default", () => {
		const dir = makeTempDir();
		const runtimeDir = join(dir, ".context/tmp/native-runtime");
		const fallback = resolveLitellmConfigPath(dir, runtimeDir);
		expect(fallback).toBe(join(runtimeDir, "local-litellm.yaml"));
		expect(readFileSync(fallback, "utf8")).toContain("local-dev-mini");

		mkdirSync(join(dir, "config"), { recursive: true });
		const repoOverride = join(dir, "config/local-litellm.yaml");
		writeFileSync(repoOverride, "model_list: []\n");
		expect(resolveLitellmConfigPath(dir, runtimeDir)).toBe(repoOverride);
	});
});

describe("@cogni-dao/local-dev verify skip semantics", () => {
	async function startMockServer(knowledgeStatus: number): Promise<string> {
		const srv = createServer((req, res) => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			if (url.pathname === "/") {
				res
					.writeHead(200, { "content-type": "text/html" })
					.end("<html><body>ok</body></html>");
				return;
			}
			if (url.pathname === "/version") {
				res
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ version: "0.1.0", buildSha: "abc123" }));
				return;
			}
			if (url.pathname === "/readyz") {
				const deep = url.searchParams.get("deep") === "1";
				if (deep) {
					res
						.writeHead(200, { "content-type": "application/json" })
						.end(JSON.stringify({ status: "healthy" }));
				} else {
					res.writeHead(200, { "content-type": "text/plain" }).end("ok");
				}
				return;
			}
			if (url.pathname === "/v1/models") {
				res
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ data: [{ id: "local-dev-mini" }] }));
				return;
			}
			if (url.pathname === "/info") {
				res
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ version: "0.1", flags: { langsmith: false } }));
				return;
			}
			if (url.pathname === "/assistants/search") {
				res
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify([{ graph_id: "cogni" }]));
				return;
			}
			if (url.pathname === "/api/v1/ai/agents") {
				res
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ agents: [{ agentId: "langgraph:cogni" }] }));
				return;
			}
			if (url.pathname.startsWith("/api/v1/knowledge")) {
				res
					.writeHead(knowledgeStatus, { "content-type": "application/json" })
					.end(JSON.stringify({ error: "knowledge store not configured" }));
				return;
			}
			if (url.pathname === "/api/v1/work/items") {
				res
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ items: [] }));
				return;
			}
			res.writeHead(404).end();
		});
		servers.push(srv);
		await new Promise<void>((resolve) =>
			srv.listen(0, "127.0.0.1", () => resolve()),
		);
		const address = srv.address();
		if (!address || typeof address === "string")
			throw new Error("Expected numeric port");
		return `http://127.0.0.1:${address.port}`;
	}

	it("skips knowledge check on HTTP 503 when DOLTGRES_URL is unset, and fails when DOLTGRES_URL is set", async () => {
		const base = await startMockServer(503);
		const dir = makeTempDir();
		writeValidEnv(dir, "beacon");

		const skippedReport = await verifyLocalStack({
			root: dir,
			app: base,
			worker: base,
			langgraph: base,
			gateway: base,
			apiKey: "test-key",
			litellmMasterKey: "sk-test",
			doltgresConfigured: false,
		});
		expect(skippedReport.ok).toBe(true);
		const knowledgeSkip = skippedReport.checks.find(
			(c) => c.name === "authenticated knowledge body",
		);
		expect(knowledgeSkip?.ok).toBe(true);
		expect(knowledgeSkip?.skipped).toBe("DOLTGRES_URL unset");

		const failedReport = await verifyLocalStack({
			root: dir,
			app: base,
			worker: base,
			langgraph: base,
			gateway: base,
			apiKey: "test-key",
			litellmMasterKey: "sk-test",
			doltgresConfigured: true,
		});
		expect(failedReport.ok).toBe(false);
		const knowledgeFail = failedReport.checks.find(
			(c) => c.name === "authenticated knowledge body",
		);
		expect(knowledgeFail?.ok).toBe(false);
		expect(knowledgeFail?.reason).toBe("HTTP 503");
	});

	it("skips knowledge check on HTTP 403 when DOLTGRES_URL is unset, and fails when DOLTGRES_URL is set or explicit id is provided", async () => {
		const base = await startMockServer(403);
		const dir = makeTempDir();
		writeValidEnv(dir, "beacon");

		const skippedReport = await verifyLocalStack({
			root: dir,
			app: base,
			worker: base,
			langgraph: base,
			gateway: base,
			apiKey: "test-key",
			litellmMasterKey: "sk-test",
			doltgresConfigured: false,
		});
		expect(skippedReport.ok).toBe(true);
		const knowledgeSkip = skippedReport.checks.find(
			(c) => c.name === "authenticated knowledge body",
		);
		expect(knowledgeSkip?.ok).toBe(true);
		expect(knowledgeSkip?.skipped).toBe(
			"DOLTGRES_URL unset (read scope not granted to fresh local identity)",
		);

		const failedDoltgresReport = await verifyLocalStack({
			root: dir,
			app: base,
			worker: base,
			langgraph: base,
			gateway: base,
			apiKey: "test-key",
			litellmMasterKey: "sk-test",
			doltgresConfigured: true,
		});
		expect(failedDoltgresReport.ok).toBe(false);
		expect(
			failedDoltgresReport.checks.find(
				(c) => c.name === "authenticated knowledge body",
			)?.reason,
		).toBe("HTTP 403");

		const failedExplicitReport = await verifyLocalStack({
			root: dir,
			app: base,
			worker: base,
			langgraph: base,
			gateway: base,
			apiKey: "test-key",
			litellmMasterKey: "sk-test",
			doltgresConfigured: false,
			knowledge: "sample-atom",
		});
		expect(failedExplicitReport.ok).toBe(false);
		expect(
			failedExplicitReport.checks.find(
				(c) => c.name === "authenticated knowledge body",
			)?.reason,
		).toBe("HTTP 403");
	});
});

describe("@cogni-dao/local-dev opt-in init planner", () => {
	it("generates a valid .env.local config and refuses to overwrite existing files or PG_VERSION", () => {
		const dir = makeTempDir();
		const dataDir = join(dir, "data");
		writeRepoSpec(dir, "red", "921b1d1d-4ded-4a6d-b3f1-f7d6affa406a");

		const plan = planNativeInit(
			dir,
			{ dataDir, openrouterKey: "sk-or-v1-dev" },
			{},
		);
		const secrets = generateLocalSecrets();
		const content = buildLocalEnvContent(plan, secrets);
		writeFileSync(join(dir, ".env.local"), content, { mode: 0o600 });

		const validated = loadAndValidateLocalConfig(dir, {});
		expect(validated.slug).toBe("red");
		expect(validated.appPort).toBe(3200);
		expect(existsSync(join(dir, ".env.local"))).toBe(true);

		expect(() => planNativeInit(dir, { dataDir }, {})).toThrow(
			/already exists/,
		);

		rmSync(join(dir, ".env.local"));
		mkdirSync(join(dataDir, "pg"), { recursive: true });
		writeFileSync(join(dataDir, "pg/PG_VERSION"), "15\n");
		expect(() => planNativeInit(dir, { dataDir }, {})).toThrow(
			/Persistent Postgres cluster/,
		);
	});
});

describe("@cogni-dao/local-dev migration runner resolution", () => {
	it("resolves @cogni-dao/node-migrator/cli from app/package.json when migrate.mjs imports it, and preserves plain scripts", () => {
		const dir = makeTempDir();
		mkdirSync(join(dir, "scripts/db"), { recursive: true });
		mkdirSync(join(dir, "app/node_modules/@cogni-dao/node-migrator/dist"), {
			recursive: true,
		});
		writeFileSync(
			join(dir, "app/package.json"),
			JSON.stringify({ name: "app" }),
		);
		writeFileSync(
			join(dir, "app/node_modules/@cogni-dao/node-migrator/package.json"),
			JSON.stringify({
				name: "@cogni-dao/node-migrator",
				exports: { "./cli": "./dist/cli.js" },
			}),
		);
		const cliPath = join(
			dir,
			"app/node_modules/@cogni-dao/node-migrator/dist/cli.js",
		);
		writeFileSync(cliPath, "export {};\n");

		const migrateWrapper = join(dir, "scripts/db/migrate.mjs");
		writeFileSync(migrateWrapper, 'import "@cogni-dao/node-migrator/cli";\n');
		expect(resolveMigrationRunnerEntry(dir, migrateWrapper)).toBe(
			realpathSync(cliPath),
		);

		const plainScript = join(dir, "scripts/db/migrate-doltgres.mjs");
		writeFileSync(plainScript, "console.log('custom runner');\n");
		expect(resolveMigrationRunnerEntry(dir, plainScript)).toBe(plainScript);
	});
});

describe("@cogni-dao/local-dev siwe-login", () => {
	it("saves storageState for both next-auth.session-token (NextAuth v4) and authjs.session-token (Auth.js v5)", async () => {
		for (const cookieName of [
			"next-auth.session-token",
			"authjs.session-token",
		]) {
			const dir = makeTempDir("siwe-");
			mkdirSync(join(dir, "node_modules/viem/accounts"), { recursive: true });
			writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "t" }));
			writeFileSync(
				join(dir, "node_modules/viem/package.json"),
				JSON.stringify({
					name: "viem",
					exports: { "./accounts": "./accounts/index.mjs" },
				}),
			);
			writeFileSync(
				join(dir, "node_modules/viem/accounts/index.mjs"),
				[
					"export function generatePrivateKey() { return '0x' + '11'.repeat(32); }",
					"export function privateKeyToAccount() { return { address: '0x0000000000000000000000000000000000000001', async signMessage({ message }) { return '0xsig-' + message.length; } }; }",
				].join("\n"),
			);

			const srv = createServer((req, res) => {
				if (req.url === "/api/auth/csrf") {
					res
						.writeHead(200, { "content-type": "application/json" })
						.end(JSON.stringify({ csrfToken: "nonce-123" }));
					return;
				}
				if (req.url === "/api/auth/callback/credentials") {
					res.setHeader(
						"set-cookie",
						`${cookieName}=sess-tok-abc; Path=/; HttpOnly; SameSite=Lax`,
					);
					res.writeHead(200, { "content-type": "application/json" }).end("{}");
					return;
				}
				if (req.url === "/api/auth/session") {
					res
						.writeHead(200, { "content-type": "application/json" })
						.end(JSON.stringify({ user: { id: "user-1" } }));
					return;
				}
				res.writeHead(404).end();
			});
			servers.push(srv);
			await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
			const addr = srv.address();
			if (!addr || typeof addr === "string") throw new Error("No port");

			const prev = process.env.SIWE_VIEM_DIR;
			process.env.SIWE_VIEM_DIR = dir;
			try {
				const code = await runSiweLoginCli(
					[`http://127.0.0.1:${addr.port}`, "--slug", "test-node"],
					dir,
				);
				expect(code).toBe(0);
			} finally {
				if (prev === undefined) delete process.env.SIWE_VIEM_DIR;
				else process.env.SIWE_VIEM_DIR = prev;
			}
			const saved = JSON.parse(
				readFileSync(
					join(dir, ".local-auth/test-node.storageState.json"),
					"utf8",
				),
			) as { cookies: Array<{ name: string; value: string }> };
			expect(saved.cookies[0]).toMatchObject({
				name: cookieName,
				value: "sess-tok-abc",
			});
		}
	});
});

describe("@cogni-dao/local-dev build detection and verify errors", () => {
	it("detects missing dist outputs and skips rebuild when built outputs exist", () => {
		const dir = makeTempDir("build-detect-");
		mkdirSync(join(dir, "packages/built-lib/dist"), { recursive: true });
		mkdirSync(join(dir, "packages/built-lib/src"), { recursive: true });
		writeFileSync(
			join(dir, "packages/built-lib/package.json"),
			JSON.stringify({
				name: "@cogni/built-lib",
				scripts: { build: "tsup" },
				exports: {
					".": { import: "./dist/index.js", types: "./dist/index.d.ts" },
				},
			}),
		);
		writeFileSync(
			join(dir, "packages/built-lib/dist/index.js"),
			"export {};\n",
		);

		mkdirSync(join(dir, "packages/source-only/src"), { recursive: true });
		writeFileSync(
			join(dir, "packages/source-only/package.json"),
			JSON.stringify({
				name: "@cogni/node-ui-kit",
				exports: { ".": "./src/index.ts" },
			}),
		);

		expect(findMissingWorkspacePackageBuilds(dir)).toEqual([
			"@cogni/built-lib",
		]);
		writeFileSync(
			join(dir, "packages/built-lib/dist/index.d.ts"),
			"export {};\n",
		);
		expect(findMissingWorkspacePackageBuilds(dir)).toEqual([]);
	});

	it("surfaces an actionable identity reason when no local identity is configured", async () => {
		const dir = makeTempDir("verify-no-id-");
		writeRepoSpec(dir);
		const srv = createServer((req, res) => {
			if (req.url === "/") {
				res
					.writeHead(200, { "content-type": "text/html" })
					.end("<html></html>");
				return;
			}
			if (req.url === "/version") {
				res
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ version: "0.1.0", buildSha: "abc" }));
				return;
			}
			if (req.url === "/readyz?deep=1") {
				res
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ status: "healthy" }));
				return;
			}
			if (req.url === "/readyz") {
				res.writeHead(200, { "content-type": "text/plain" }).end("ok");
				return;
			}
			if (req.url === "/v1/models") {
				res
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ data: [{ id: "local-dev-mini" }] }));
				return;
			}
			if (req.url === "/info") {
				res
					.writeHead(200, { "content-type": "application/json" })
					.end(
						JSON.stringify({ version: "1.4.1", flags: { langsmith: false } }),
					);
				return;
			}
			if (req.url === "/assistants/search") {
				res
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify([{ graph_id: "cogni" }]));
				return;
			}
			res.writeHead(404).end();
		});
		servers.push(srv);
		await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
		const addr = srv.address();
		if (!addr || typeof addr === "string") throw new Error("No port");
		const origin = `http://127.0.0.1:${addr.port}`;

		const report = await verifyLocalStack({
			root: dir,
			app: origin,
			worker: origin,
			langgraph: origin,
			gateway: origin,
		});
		expect(report.ok).toBe(false);
		const authCheck = report.checks.find(
			(c) => c.name === "authenticated node graph discovery",
		);
		expect(authCheck?.reason).toContain("Local identity required");
	});

	it("handles empty Studio graphs when langgraph.json declares graphs: {}, while failing when graphs are declared", async () => {
		const srv = createServer((req, res) => {
			if (req.url === "/") {
				res
					.writeHead(200, { "content-type": "text/html" })
					.end("<html></html>");
				return;
			}
			if (req.url === "/version") {
				res
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ version: "0.1.0", buildSha: "abc" }));
				return;
			}
			if (req.url === "/readyz?deep=1") {
				res
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ status: "healthy" }));
				return;
			}
			if (req.url === "/readyz") {
				res.writeHead(200, { "content-type": "text/plain" }).end("ok");
				return;
			}
			if (req.url === "/v1/models") {
				res
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ data: [{ id: "local-dev-mini" }] }));
				return;
			}
			if (req.url === "/info") {
				res
					.writeHead(200, { "content-type": "application/json" })
					.end(
						JSON.stringify({ version: "1.4.1", flags: { langsmith: false } }),
					);
				return;
			}
			if (req.url === "/assistants/search") {
				res.writeHead(200, { "content-type": "application/json" }).end("[]");
				return;
			}
			if (req.url === "/api/v1/ai/agents") {
				res
					.writeHead(200, { "content-type": "application/json" })
					.end(
						JSON.stringify({ agents: [{ agentId: "langgraph:poly-brain" }] }),
					);
				return;
			}
			if (req.url?.startsWith("/api/v1/knowledge")) {
				res.writeHead(503).end();
				return;
			}
			if (req.url?.startsWith("/api/v1/work/items")) {
				res.writeHead(503).end();
				return;
			}
			res.writeHead(404).end();
		});
		servers.push(srv);
		await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
		const addr = srv.address();
		if (!addr || typeof addr === "string") throw new Error("No port");
		const origin = `http://127.0.0.1:${addr.port}`;

		const polyDir = makeTempDir("verify-poly-empty-studio-");
		writeValidEnv(polyDir, "poly");
		mkdirSync(join(polyDir, "packages/langgraph-graphs"), { recursive: true });
		writeFileSync(
			join(polyDir, "packages/langgraph-graphs/langgraph.json"),
			JSON.stringify({ node_version: "20", graphs: {} }),
		);
		const polyReport = await verifyLocalStack({
			root: polyDir,
			app: origin,
			worker: origin,
			langgraph: origin,
			gateway: origin,
			apiKey: "test-key",
			doltgresConfigured: false,
		});
		expect(polyReport.ok).toBe(true);
		const polyStudio = polyReport.checks.find(
			(c) => c.name === "Studio graph discovery",
		);
		expect(polyStudio?.skipped).toBe(
			"langgraph.json declares no Studio graphs",
		);

		const strictDir = makeTempDir("verify-strict-studio-");
		writeValidEnv(strictDir, "beacon");
		mkdirSync(join(strictDir, "packages/langgraph-graphs"), {
			recursive: true,
		});
		writeFileSync(
			join(strictDir, "packages/langgraph-graphs/langgraph.json"),
			JSON.stringify({
				node_version: "22",
				graphs: { cogni: "./src/graphs/cogni/server.ts:cogni" },
			}),
		);
		const strictReport = await verifyLocalStack({
			root: strictDir,
			app: origin,
			worker: origin,
			langgraph: origin,
			gateway: origin,
			apiKey: "test-key",
			doltgresConfigured: false,
		});
		expect(strictReport.ok).toBe(false);
		const strictStudio = strictReport.checks.find(
			(c) => c.name === "Studio graph discovery",
		);
		expect(strictStudio?.ok).toBe(false);
	});

	it("skips bound loopback ports when selecting free init ports and omits bogus worker path placeholders", async () => {
		const occupied = createServer();
		servers.push(occupied);
		await new Promise<void>((r) => occupied.listen(0, "127.0.0.1", () => r()));
		const addr = occupied.address();
		if (!addr || typeof addr === "string") throw new Error("No port");

		const chosen = await findFreeLoopbackPort(
			addr.port,
			new Set([addr.port + 1]),
		);
		expect(chosen).toBeGreaterThanOrEqual(addr.port + 2);

		const dir = makeTempDir("init-blank-worker-");
		writeRepoSpec(dir, "beacon", "f97f68f2-8406-4a3b-b5a9-d579b779f19d");
		const plan = planNativeInit(dir, { dataDir: join(dir, "data") }, {});
		const content = buildLocalEnvContent(
			{ ...plan, workerSource: undefined },
			generateLocalSecrets(),
		);
		expect(content).toContain("LOCAL_SHARED_WORKER_SOURCE=\n");
		expect(content).not.toContain("/absolute/path/to");
	});

	it("tracks active children, reports status, and reaps orphaned stacks via down", async () => {
		const dir = makeTempDir("stack-down-");
		const dataDir = makeTempDir("stack-down-data-");
		writeRepoSpec(dir, "beacon", "f97f68f2-8406-4a3b-b5a9-d579b779f19d");
		writeValidEnv(dir, "beacon", { LOCAL_DATA_DIR: dataDir });

		const dummy = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 60000)"],
			{
				detached: true,
				stdio: "ignore",
			},
		);
		expect(dummy.pid).toBeTruthy();
		const childPid = dummy.pid as number;
		trackedTestPids.push(childPid);

		const statePaths = resolveStateFilePaths({
			mode: "stack",
			workspace: dir,
			primary: dir,
			pgDataDir: dataDir,
		});
		writeStackState(statePaths, {
			version: 1,
			slug: "beacon",
			mode: "stack",
			ownerPid: 999_999_991,
			lockToken: "tok-test-down",
			workspace: dir,
			primary: dir,
			appPort: 3200,
			graphPort: 2025,
			pgDataDir: dataDir,
			startedPostgres: false,
			children: [
				{
					name: "app",
					pid: childPid,
					pgid: childPid,
					command: process.execPath,
					port: 3200,
				},
			],
			updatedAt: new Date().toISOString(),
		});

		expect(discoverStackStates(dir).states).toHaveLength(1);
		expect(await runStackStatusCli(["--require-running"], dir)).toBe(0);
		expect(isOwnedProcessAlive(childPid, "totally-unrelated-binary")).toBe(
			false,
		);

		expect(await runStackDownCli([], dir)).toBe(0);
		expect(isPidAlive(childPid)).toBe(false);
		expect(statePaths.some((p) => existsSync(p))).toBe(false);
		expect(await runStackStatusCli(["--require-running"], dir)).toBe(1);
		expect(await runStackDownCli([], dir)).toBe(0);
	});

	it("reaps detached child process groups automatically via watchdog even if parent receives SIGKILL", async () => {
		const dir = makeTempDir("stack-watchdog-");
		const dataDir = makeTempDir("stack-watchdog-data-");
		writeRepoSpec(dir, "beacon", "f97f68f2-8406-4a3b-b5a9-d579b779f19d");
		writeValidEnv(dir, "beacon", { LOCAL_DATA_DIR: dataDir });

		const testDir = dirname(new URL(import.meta.url).pathname);
		const tsxImport = createRequire(import.meta.url).resolve("tsx");
		const stackStateModuleUrl = pathToFileURL(
			resolve(testDir, "../src/stack-state.ts"),
		).href;
		const runner = spawn(
			process.execPath,
			[
				"--import",
				tsxImport,
				"--input-type=module",
				"-e",
				`
import { spawn } from "node:child_process";
import { readPidStartTime, resolveStateFilePaths, spawnStackWatchdog, writeStackState } from ${JSON.stringify(stackStateModuleUrl)};
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { detached: true, stdio: "ignore" });
const statePaths = resolveStateFilePaths({ mode: "stack", workspace: ${JSON.stringify(dir)}, primary: ${JSON.stringify(dir)}, pgDataDir: ${JSON.stringify(dataDir)} });
writeStackState(statePaths, {
  version: 1,
  slug: "beacon",
  mode: "stack",
  ownerPid: process.pid,
  ownerStartTime: readPidStartTime(process.pid),
  lockToken: "tok-watchdog",
  workspace: ${JSON.stringify(dir)},
  primary: ${JSON.stringify(dir)},
  appPort: 3200,
  graphPort: 2025,
  pgDataDir: ${JSON.stringify(dataDir)},
  startedPostgres: false,
  children: [{ name: "app", pid: child.pid, pgid: child.pid, command: process.execPath, port: 3200 }],
  updatedAt: new Date().toISOString(),
});
const wd = spawnStackWatchdog(statePaths[0]);
console.log(JSON.stringify({ childPid: child.pid, watchdogPid: wd?.pid, statePath: statePaths[0] }));
setInterval(() => {}, 60000);
`,
			],
			{ cwd: dir, stdio: ["ignore", "pipe", "pipe"] },
		);

		expect(runner.pid).toBeTruthy();
		trackedTestPids.push(runner.pid as number);

		const info = await new Promise<{
			childPid: number;
			watchdogPid?: number;
			statePath: string;
		}>((resolveReady, rejectReady) => {
			let stdout = "";
			let stderr = "";
			const timer = setTimeout(
				() => rejectReady(new Error(`Watchdog harness timed out: ${stderr}`)),
				10_000,
			);
			runner.stderr?.on("data", (chunk) => {
				stderr += chunk.toString();
			});
			runner.stdout?.on("data", (chunk) => {
				stdout += chunk.toString();
				const line = stdout.split("\n").find((l) => l.includes("childPid"));
				if (line) {
					clearTimeout(timer);
					resolveReady(JSON.parse(line));
				}
			});
		});

		trackedTestPids.push(info.childPid);
		if (info.watchdogPid) trackedTestPids.push(info.watchdogPid);
		expect(isPidAlive(info.childPid)).toBe(true);
		expect(readPidStartTime(runner.pid as number)).toBeTruthy();

		// Hard SIGKILL bypasses parent signal handlers completely.
		process.kill(runner.pid as number, "SIGKILL");

		const deadline = Date.now() + 8000;
		while (
			Date.now() < deadline &&
			(isPidAlive(info.childPid) || existsSync(info.statePath))
		) {
			await new Promise((r) => setTimeout(r, 100));
		}

		expect(isPidAlive(info.childPid)).toBe(false);
		expect(existsSync(info.statePath)).toBe(false);
	}, 15_000);

	it("generates project-isolated Docker Compose infra with role/secret isolation and optional Doltgres", () => {
		const dir = makeTempDir("docker-infra-");
		writeRepoSpec(dir, "node-template", "b927a9dd-6132-4fc9-a51e-e3cee2568e3c");
		writeValidEnv(dir, "node-template", {
			OPENROUTER_API_KEY: "sk-or-test-key",
			DOLTGRES_URL:
				"postgresql://postgres:doltgres@127.0.0.1:5435/knowledge_node_template",
			COGNI_NODE_ENDPOINTS: "node-template=http://127.0.0.1:3200",
			BILLING_INGEST_TOKEN: "b".repeat(32),
		});

		const config = loadAndValidateLocalConfig(dir);
		const litellmConfigPath = resolveLitellmConfigPath(
			dir,
			join(dir, ".context/tmp/native-runtime"),
		);
		const artifacts = buildDockerComposeArtifacts(config, {
			composeDir: join(dir, ".context/tmp/docker-infra"),
			litellmConfigPath,
		});
		writeDockerComposeArtifacts(artifacts);

		expect(artifacts.project).toBe("cogni-node-template");
		expect(artifacts.withDoltgres).toBe(true);
		expect(existsSync(artifacts.composePath)).toBe(true);
		expect(existsSync(artifacts.initSqlPath)).toBe(true);

		const initSql = buildPostgresInitScript({
			dbSlug: "node_template",
			appDbPassword: "app_pw",
			serviceDbPassword: "svc_pw",
			migrationDbPassword: "mig_pw",
		});
		expect(initSql).toContain('CREATE ROLE "app_node_template"');
		expect(initSql).toContain("NOBYPASSRLS");
		expect(initSql).toContain('CREATE ROLE "service_node_template"');
		expect(initSql).toContain("BYPASSRLS");
		expect(initSql).toContain("\\connect cogni_node_template");

		const parsed = parseYaml(readFileSync(artifacts.composePath, "utf8")) as {
			name: string;
			services: Record<string, Record<string, unknown>>;
		};
		expect(parsed.name).toBe("cogni-node-template");
		expect(Object.keys(parsed.services)).toEqual([
			"postgres",
			"redis",
			"temporal",
			"litellm",
			"doltgres",
		]);
		for (const svc of Object.values(parsed.services)) {
			expect(svc.container_name).toBeUndefined();
			expect(svc.mem_limit).toBeTruthy();
			const labels = svc.labels as Record<string, string>;
			expect(labels["com.cogni.local-dev"]).toBe("true");
			expect(labels["com.cogni.node"]).toBe("node-template");
			const ports = svc.ports as string[];
			expect(ports.every((p) => p.startsWith("127.0.0.1:"))).toBe(true);
		}
		expect(parsed.services.postgres.shm_size).toBe("256mb");
		expect(parsed.services.postgres.mem_limit).toBe("384m");
		expect(parsed.services.redis.mem_limit).toBe("96m");
		expect(parsed.services.temporal.mem_limit).toBe("384m");
		expect(parsed.services.temporal.environment).toMatchObject({
			GOMAXPROCS: "2",
			GOMEMLIMIT: "256MiB",
		});
		expect(parsed.services.litellm.mem_limit).toBe("768m");
		expect(parsed.services.doltgres.shm_size).toBe("256mb");
		expect(parsed.services.doltgres.mem_limit).toBe("1g");
		expect(artifacts.env.OPENROUTER_API_KEY).toBe("sk-or-test-key");
		expect(artifacts.env.COGNI_NODE_ENDPOINTS).toBe(
			"node-template=http://host.docker.internal:3200",
		);
		expect(artifacts.composeYaml).not.toContain("sk-or-test-key");
	});

	it("resolves auto/docker/native infra backends explicitly without silent fallback ambiguity", () => {
		const dirWithPg = makeTempDir("backend-pg-");
		mkdirSync(join(dirWithPg, "pg"), { recursive: true });
		writeFileSync(join(dirWithPg, "pg/PG_VERSION"), "15\n");

		expect(parseRequestedBackend(undefined, {})).toBe("auto");
		expect(parseRequestedBackend("docker", {})).toBe("docker");
		expect(() => parseRequestedBackend("invalid", {})).toThrow(
			/Invalid backend/,
		);

		expect(
			resolveInfraBackend("auto", {
				localDataDir: dirWithPg,
				dockerAvailable: true,
			}),
		).toBe("docker");
		expect(
			resolveInfraBackend("auto", {
				localDataDir: dirWithPg,
				dockerAvailable: false,
			}),
		).toBe("native");
		expect(() =>
			resolveInfraBackend("docker", { dockerAvailable: false }),
		).toThrow(/Docker daemon is not running/);
		expect(() =>
			resolveInfraBackend("auto", { dockerAvailable: false }),
		).toThrow(/Neither Docker daemon|Docker daemon is not running/);

		const dockerInitDir = makeTempDir("init-docker-existing-pg-");
		writeRepoSpec(
			dockerInitDir,
			"beacon",
			"f97f68f2-8406-4a3b-b5a9-d579b779f19d",
		);
		const plan = planNativeInit(
			dockerInitDir,
			{ dataDir: dirWithPg, backend: "docker" },
			{},
		);
		expect(plan.backend).toBe("docker");
		expect(buildLocalEnvContent(plan, generateLocalSecrets())).toContain(
			"LOCAL_DEV_BACKEND=docker\n",
		);
	});

	it("skips LangGraph Studio by default for stack/app unless --studio or LOCAL_DEV_STUDIO=1 and always skips when graphs: {}", async () => {
		const emptyDir = makeTempDir("studio-empty-");
		mkdirSync(join(emptyDir, "packages/langgraph-graphs"), {
			recursive: true,
		});
		writeFileSync(
			join(emptyDir, "packages/langgraph-graphs/langgraph.json"),
			JSON.stringify({ node_version: "22", graphs: {} }),
		);
		expect(
			resolveShouldStartStudio("stack", emptyDir, true, {
				LOCAL_DEV_STUDIO: "1",
			}),
		).toBe(false);

		const normalDir = makeTempDir("studio-normal-");
		mkdirSync(join(normalDir, "packages/langgraph-graphs"), {
			recursive: true,
		});
		writeFileSync(
			join(normalDir, "packages/langgraph-graphs/langgraph.json"),
			JSON.stringify({ node_version: "22", graphs: { cogni: "./g.ts:cogni" } }),
		);
		expect(resolveShouldStartStudio("stack", normalDir)).toBe(false);
		expect(resolveShouldStartStudio("app", normalDir)).toBe(false);
		expect(resolveShouldStartStudio("stack", normalDir, true)).toBe(true);
		expect(
			resolveShouldStartStudio("stack", normalDir, undefined, {
				LOCAL_DEV_STUDIO: "1",
			}),
		).toBe(true);
		expect(
			resolveShouldStartStudio("stack", normalDir, false, {
				LOCAL_DEV_STUDIO: "1",
			}),
		).toBe(false);
		expect(resolveShouldStartStudio("graph", normalDir)).toBe(true);
		expect(resolveShouldStartStudio("check", normalDir, true)).toBe(false);
		expect(resolveShouldStartStudio("migrate", normalDir, true)).toBe(false);

		const srv = createServer((req, res) => {
			if (req.url === "/") {
				res
					.writeHead(200, { "content-type": "text/html" })
					.end("<html></html>");
				return;
			}
			if (req.url === "/version") {
				res
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ version: "0.1.0", buildSha: "abc" }));
				return;
			}
			if (req.url === "/readyz?deep=1") {
				res
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ status: "healthy" }));
				return;
			}
			if (req.url === "/readyz") {
				res.writeHead(200, { "content-type": "text/plain" }).end("ok");
				return;
			}
			if (req.url === "/v1/models") {
				res
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ data: [{ id: "local-dev-mini" }] }));
				return;
			}
			if (req.url === "/api/v1/ai/agents") {
				res
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ agents: [{ agentId: "langgraph:cogni" }] }));
				return;
			}
			if (
				req.url?.startsWith("/api/v1/knowledge") ||
				req.url?.startsWith("/api/v1/work/items")
			) {
				res.writeHead(503).end();
				return;
			}
			res.writeHead(404).end();
		});
		servers.push(srv);
		await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
		const addr = srv.address();
		if (!addr || typeof addr === "string") throw new Error("No port");
		const origin = `http://127.0.0.1:${addr.port}`;

		writeRepoSpec(normalDir, "beacon", "f97f68f2-8406-4a3b-b5a9-d579b779f19d");
		const dataDir = makeTempDir("studio-verify-data-");
		writeValidEnv(normalDir, "beacon", {
			LOCAL_DATA_DIR: dataDir,
			LANGGRAPH_DEV_URL: "http://127.0.0.1:19999",
		});
		const statePaths = resolveStateFilePaths({
			mode: "stack",
			workspace: normalDir,
			primary: normalDir,
			pgDataDir: dataDir,
		});
		writeStackState(statePaths, {
			version: 1,
			slug: "beacon",
			mode: "stack",
			studioEnabled: false,
			ownerPid: process.pid,
			ownerStartTime: readPidStartTime(process.pid),
			lockToken: "tok-no-studio",
			workspace: normalDir,
			primary: normalDir,
			appPort: 3200,
			graphPort: 2025,
			pgDataDir: dataDir,
			startedPostgres: false,
			children: [],
			updatedAt: new Date().toISOString(),
		});

		const report = await verifyLocalStack({
			root: normalDir,
			app: origin,
			worker: origin,
			gateway: origin,
			apiKey: "test-key",
			doltgresConfigured: false,
		});
		expect(report.ok).toBe(true);
		const studioCheck = report.checks.find(
			(c) => c.name === "Studio graph discovery",
		);
		expect(studioCheck?.skipped).toContain("in-process mode");
		const agentCheck = report.checks.find(
			(c) => c.name === "authenticated node graph discovery",
		);
		expect(agentCheck?.ok).toBe(true);
		expect(agentCheck?.exposedLanggraphAgents).toBe(1);
	});
});
