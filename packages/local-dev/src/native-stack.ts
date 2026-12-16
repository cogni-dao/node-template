// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/local-dev/native-stack`
 * Purpose: Manage one owned loopback native local stack (`stack`, `app`, `graph`, `check`, `migrate`).
 * Scope: Validates config, acquires primary-clone lock, refuses occupied foreign ports, ensures dependencies & built packages,
 *   starts/verifies native Postgres + Redis + Temporal + LiteLLM + shared scheduler worker + migrations + LangGraph + Next.js.
 * Invariants:
 *   - ONE_STACK_PER_MACHINE: lock at `<primary>/.context/tmp/cogni-native-stack.lock` prevents competing stacks.
 *   - NEVER_KILL_SIBLING: refuses occupied ports; verifies Postgres PID/port/data-root before reuse.
 *   - OWNED_TEARDOWN_ONLY: signals only process groups it spawned (`SIGTERM` -> `SIGKILL` after 5s); stops Postgres only if it started Postgres.
 * Side-effects: IO (spawns local processes, writes `.context/dev-logs/*` and `.context/tmp/native-runtime/*`).
 * Links: local-dev-package-design
 * @public
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
	createWriteStream,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createConnection, createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import {
	DEFAULT_GRAPH_MAX_OLD_SPACE_MB,
	loadAndValidateLocalConfig,
	readDeclaredStudioGraphs,
	resolveGitHeadSha,
	resolvePrimaryCheckout,
	sanitizeAppChildEnv,
	sanitizeGatewayChildEnv,
	sanitizeWorkerChildEnv,
	syncWorktreeEnvFiles,
	type ValidatedLocalConfig,
} from "./config";
import {
	buildDockerComposeArtifacts,
	parseRequestedBackend,
	type RequestedInfraBackend,
	resolveInfraBackend,
	startDockerInfra,
	writeDockerComposeArtifacts,
} from "./docker-infra";
import { resolveLitellmConfigPath } from "./litellm-config";
import { runLocalMigrations } from "./migrate";
import {
	prepareSharedWorker,
	resolveSharedWorkerSource,
} from "./shared-worker";
import {
	discoverStackStates,
	isOwnedProcessAlive,
	readPidStartTime,
	resolveStateFilePaths,
	type StackStateRecord,
	spawnStackWatchdog,
	teardownRecordedStack,
	writeStackState,
} from "./stack-state";

export type StackMode = "stack" | "app" | "graph" | "check" | "migrate";

export interface StackRunOptions {
	/** Force running `pnpm packages:build` even when built package `dist` outputs already exist. */
	build?: boolean;
	/** Backing infra mode: `auto` (prefers Docker Compose when daemon is running), `docker`, or `native`. */
	backend?: RequestedInfraBackend;
	/** Start LangGraph Studio (`langgraphjs dev`). Defaults to `false` for `stack`/`app` (in-process mode), always `false` when `graphs: {}`. */
	studio?: boolean;
}

/** Decide whether `langgraphjs dev` should be spawned for the requested stack mode and repository. */
export function resolveShouldStartStudio(
	mode: StackMode,
	root: string,
	studioOption?: boolean,
	ambientEnv: Record<string, string | undefined> = {},
): boolean {
	if (mode === "check" || mode === "migrate") return false;
	if (mode === "graph") return studioOption !== false;
	const declared = readDeclaredStudioGraphs(root);
	if (declared !== undefined && declared.length === 0) return false;
	if (studioOption !== undefined) return studioOption;
	const envVal = ambientEnv.LOCAL_DEV_STUDIO?.trim().toLowerCase();
	return envVal === "1" || envVal === "true";
}

function collectDistTargets(value: unknown, out: Set<string>): void {
	if (typeof value === "string") {
		if (
			(value.startsWith("./dist/") || value.startsWith("dist/")) &&
			!value.includes("*")
		) {
			out.add(value);
		}
		return;
	}
	if (value && typeof value === "object") {
		for (const nested of Object.values(value)) {
			collectDistTargets(nested, out);
		}
	}
}

/**
 * Inspect `<root>/packages/<pkg>` and return package names whose declared build outputs are missing.
 * Allows `dev:stack` to build once on a cold checkout and start immediately during normal edits.
 */
export function findMissingWorkspacePackageBuilds(root: string): string[] {
	const packagesDir = resolve(root, "packages");
	if (!existsSync(packagesDir)) return [];

	const missing: string[] = [];
	for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const pkgDir = join(packagesDir, entry.name);
		const pkgPath = join(pkgDir, "package.json");
		if (!existsSync(pkgPath)) continue;

		const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
			name?: string;
			scripts?: Record<string, string>;
			exports?: unknown;
			main?: unknown;
			module?: unknown;
			types?: unknown;
		};
		if (!pkg.scripts?.build) continue;

		const targets = new Set<string>();
		collectDistTargets(pkg.exports, targets);
		collectDistTargets(pkg.main, targets);
		collectDistTargets(pkg.module, targets);
		collectDistTargets(pkg.types, targets);
		if (targets.size === 0 && existsSync(join(pkgDir, "src/index.ts"))) {
			targets.add("dist/index.js");
		}

		const pkgLabel = pkg.name ?? entry.name;
		if ([...targets].some((rel) => !existsSync(join(pkgDir, rel)))) {
			missing.push(pkgLabel);
		}
	}
	return missing;
}

function ensureWorkspacePackagesBuilt(
	root: string,
	env: Record<string, string>,
	forceBuild = false,
): void {
	const force = forceBuild || env.COGNI_LOCAL_BUILD === "1";
	const missing = force ? [] : findMissingWorkspacePackageBuilds(root);
	if (!force && missing.length === 0) {
		console.log(
			"Workspace package builds present; skipping full rebuild (pass --build to force).",
		);
		return;
	}
	execFileSync("pnpm", ["packages:build"], {
		cwd: root,
		env,
		stdio: "inherit",
	});
}

async function isPortListening(host: string, port: number): Promise<boolean> {
	const normalizedHost = host.replace(/^\[|\]$/g, "");
	return new Promise((accept) => {
		const socket = createConnection({ host: normalizedHost, port });
		socket.setTimeout(500);
		socket.once("connect", () => {
			socket.destroy();
			accept(true);
		});
		socket.once("error", () => accept(false));
		socket.once("timeout", () => {
			socket.destroy();
			accept(false);
		});
	});
}

async function assertPortFree(name: string, port: number): Promise<void> {
	await new Promise<void>((accept, reject) => {
		const server = createServer();
		server.once("error", () =>
			reject(
				new Error(
					`${name} port ${port} is occupied; preserve its owning process and coordinate a handoff`,
				),
			),
		);
		server.listen(port, "127.0.0.1", () => server.close(() => accept()));
	});
}

async function waitPort(
	name: string,
	url: URL,
	isStopping: () => boolean,
): Promise<void> {
	const deadline = Date.now() + 30_000;
	const port = Number(url.port);
	while (Date.now() < deadline) {
		if (isStopping()) throw new Error("Stack stopped during startup");
		if (await isPortListening(url.hostname, port)) return;
		await new Promise((r) => setTimeout(r, 500));
	}
	throw new Error(
		`${name} did not start within 30 seconds; inspect .context/dev-logs`,
	);
}

async function waitHttp(
	name: string,
	url: URL,
	headers: Record<string, string>,
	isStopping: () => boolean,
	options: { timeoutMs?: number; probeTimeoutMs?: number } = {},
): Promise<void> {
	const timeoutMs = options.timeoutMs ?? 120_000;
	const probeTimeoutMs = options.probeTimeoutMs ?? 10_000;
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (isStopping()) throw new Error("Stack stopped during startup");
		const remaining = Math.max(1000, deadline - Date.now());
		try {
			const response = await fetch(url, {
				headers,
				signal: AbortSignal.timeout(Math.min(probeTimeoutMs, remaining)),
			});
			if (response.ok) return;
		} catch {
			// Service is still booting.
		}
		await new Promise((r) => setTimeout(r, 500));
	}
	throw new Error(
		`${name} did not become ready within ${Math.round(timeoutMs / 1000)} seconds; inspect .context/dev-logs`,
	);
}

function ensureWorkspaceDependencies(
	root: string,
	env: Record<string, string>,
): void {
	if (
		existsSync(join(root, "node_modules/yaml")) &&
		existsSync(join(root, "app/node_modules/next"))
	) {
		return;
	}
	try {
		execFileSync("pnpm", ["install", "--offline", "--frozen-lockfile"], {
			cwd: root,
			env,
			stdio: "inherit",
		});
	} catch {
		execFileSync("pnpm", ["install", "--frozen-lockfile"], {
			cwd: root,
			env,
			stdio: "inherit",
		});
	}
}

function verifyExistingPostgres(
	dataDir: string,
	dbPort: number,
	pgCtl: string,
): void {
	execFileSync(pgCtl, ["-D", join(dataDir, "pg"), "status"], {
		stdio: "ignore",
	});
	const running = readFileSync(
		join(dataDir, "pg/postmaster.pid"),
		"utf8",
	).split("\n");
	if (Number(running[3]) !== dbPort) {
		throw new Error(
			"Postgres listener port does not match LOCAL_DATA_DIR/pg/postmaster.pid",
		);
	}
	const pids = execFileSync(
		"lsof",
		["-t", "-nP", `-iTCP:${dbPort}`, "-sTCP:LISTEN"],
		{
			encoding: "utf8",
		},
	)
		.trim()
		.split("\n")
		.filter(Boolean);
	if (!running[0] || !pids.includes(running[0])) {
		throw new Error("Postgres listener belongs to another data directory");
	}
}

async function acquireStackLock(
	primary: string,
	root: string,
	token: string,
): Promise<string> {
	const lock = join(primary, ".context/tmp/cogni-native-stack.lock");
	mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
	if (existsSync(lock)) {
		const ownerPath = join(lock, "owner.json");
		if (existsSync(ownerPath)) {
			const owner = JSON.parse(readFileSync(ownerPath, "utf8")) as {
				pid: number;
				startTime?: string;
				workspace: string;
			};
			if (isOwnedProcessAlive(owner.pid, undefined, owner.startTime)) {
				throw new Error(
					`Local stack already belongs to ${owner.workspace} (PID ${owner.pid}). Run \`pnpm dev:down\` to stop it first.`,
				);
			}
			const { states } = discoverStackStates(root);
			for (const stale of states) {
				if (
					stale.mode === "stack" &&
					!isOwnedProcessAlive(stale.ownerPid, undefined, stale.ownerStartTime)
				) {
					console.warn(
						`Found stale stack from dead PID ${stale.ownerPid}; reaping stranded processes...`,
					);
					await teardownRecordedStack(stale);
				}
			}
		} else if (Date.now() - statSync(lock).mtimeMs < 5000) {
			throw new Error(
				"Local stack lock is currently being initialized by another process",
			);
		}
		rmSync(lock, { recursive: true, force: true });
	}
	mkdirSync(lock, { mode: 0o700 });
	writeFileSync(
		join(lock, "owner.json"),
		JSON.stringify({
			pid: process.pid,
			startTime: readPidStartTime(process.pid),
			workspace: root,
			token,
		}),
		{ mode: 0o600 },
	);
	return lock;
}

/** Run `stack`, `app`, `graph`, `check`, or `migrate` for the repository at `root`. */
export async function runLocalStack(
	root: string,
	mode: StackMode = "stack",
	options: StackRunOptions = {},
): Promise<number> {
	const resolvedRoot = resolve(root);
	const primary = resolvePrimaryCheckout(resolvedRoot);
	if (mode !== "check") {
		syncWorktreeEnvFiles(resolvedRoot, primary);
	}

	const config: ValidatedLocalConfig = loadAndValidateLocalConfig(resolvedRoot);
	console.log(
		`Local ${config.slug} (${config.identity.node_id}): app=${config.appPort}, LangGraph=${config.graphPort}, Temporal=${config.baseEnv.TEMPORAL_NAMESPACE}`,
	);
	if (mode === "check") {
		return 0;
	}

	if (mode === "graph" && options.studio === false) {
		throw new Error("Cannot combine --no-studio with the `graph` command");
	}
	const startStudio = resolveShouldStartStudio(
		mode,
		resolvedRoot,
		options.studio,
		config.baseEnv,
	);
	const headSha = resolveGitHeadSha(resolvedRoot);
	const appEnv = sanitizeAppChildEnv(config, headSha, {
		studioEnabled: startStudio,
	});
	const graphEnv = sanitizeAppChildEnv(config, headSha, {
		maxOldSpaceMb: DEFAULT_GRAPH_MAX_OLD_SPACE_MB,
		studioEnabled: true,
	});

	if (mode === "migrate") {
		ensureWorkspaceDependencies(resolvedRoot, appEnv);
		ensureWorkspacePackagesBuilt(resolvedRoot, appEnv, options.build);
		await runLocalMigrations(config, appEnv);
		return 0;
	}

	const logDir = join(resolvedRoot, ".context/dev-logs");
	const runtimeDir = join(resolvedRoot, ".context/tmp/native-runtime");
	mkdirSync(logDir, { recursive: true, mode: 0o700 });
	mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });

	const { randomUUID } = await import("node:crypto");
	const lockToken = randomUUID();
	const runMode = mode;
	let pgStarted = false;
	let pgPid = "";
	let pgDataDir = config.localDataDir ?? "";
	let pgCtl = config.baseEnv.LOCAL_PG_CTL ?? "pg_ctl";
	let watchdogChild: ChildProcess | undefined;
	let stopping: Promise<number> | undefined;

	const statePaths = resolveStateFilePaths({
		mode: runMode,
		workspace: resolvedRoot,
		primary,
		pgDataDir: config.localDataDir,
	});
	const stateRecord: StackStateRecord = {
		version: 1,
		slug: config.slug,
		mode: runMode,
		studioEnabled: startStudio,
		ownerPid: process.pid,
		ownerStartTime: readPidStartTime(process.pid),
		lockToken,
		workspace: resolvedRoot,
		primary,
		appPort: config.appPort,
		graphPort: config.graphPort,
		pgDataDir: pgDataDir || undefined,
		pgCtl,
		startedPostgres: false,
		children: [],
		updatedAt: new Date().toISOString(),
	};

	const stop = (code: number): Promise<number> => {
		if (stopping) return stopping;
		stopping = (async () => {
			await teardownRecordedStack(
				{
					...stateRecord,
					startedPostgres: pgStarted,
					pgPid: pgPid || undefined,
					pgDataDir: pgDataDir || undefined,
					pgCtl,
				},
				{ stopOwnerFirst: false, signalTimeoutMs: 5000 },
			);
			try {
				watchdogChild?.stdin?.end();
			} catch {
				// Ignore watchdog pipe close errors.
			}
			return code;
		})();
		return stopping;
	};

	process.once("SIGINT", () => {
		void stop(130).then((c) => {
			process.exitCode = c;
		});
	});
	process.once("SIGTERM", () => {
		void stop(143).then((c) => {
			process.exitCode = c;
		});
	});

	const spawnTracked = (
		name: string,
		command: string,
		args: string[],
		cwd: string,
		childEnv: Record<string, string>,
		mirrorStdio: boolean,
		port?: number,
	): ChildProcess => {
		const log = createWriteStream(join(logDir, `${name}.log`), {
			flags: "a",
			mode: 0o600,
		});
		const child = spawn(command, args, {
			cwd,
			env: childEnv,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (mirrorStdio) {
			child.stdout.pipe(process.stdout, { end: false });
			child.stderr.pipe(process.stderr, { end: false });
		}
		child.stdout.pipe(log, { end: false });
		child.stderr.pipe(log, { end: false });
		child.once("close", () => log.end());
		if (child.pid) {
			stateRecord.children.push({
				name,
				pid: child.pid,
				pgid: child.pid,
				command,
				port,
			});
			writeStackState(statePaths, stateRecord);
		}
		child.once("error", (error) => {
			console.error(`${name}: ${error.message}`);
			void stop(1);
		});
		child.once("exit", (code, signal) => {
			if (!stopping) {
				console.error(
					`${name} exited (${signal ?? code ?? 1}); stopping owned stack`,
				);
				void stop(code || 1);
			}
		});
		return child;
	};

	try {
		if (mode === "stack") {
			const backend = resolveInfraBackend(
				parseRequestedBackend(options.backend, config.baseEnv),
				{ localDataDir: config.localDataDir },
			);
			const workerSource = resolveSharedWorkerSource(
				config.baseEnv.LOCAL_SHARED_WORKER_SOURCE,
				primary,
			);
			const litellmConfigPath = resolveLitellmConfigPath(
				resolvedRoot,
				runtimeDir,
			);
			const dockerArtifacts =
				backend === "docker"
					? buildDockerComposeArtifacts(config, {
							composeDir: join(resolvedRoot, ".context/tmp/docker-infra"),
							litellmConfigPath,
						})
					: undefined;

			if (backend === "native") {
				if (
					!config.localDataDir ||
					!existsSync(join(config.localDataDir, "pg/PG_VERSION"))
				) {
					throw new Error(
						"LOCAL_DATA_DIR must name an existing persistent native Postgres data directory (run `cogni-local-dev init --backend native` once, or start Docker Desktop)",
					);
				}
				pgDataDir = config.localDataDir;
				pgCtl = config.baseEnv.LOCAL_PG_CTL ?? "pg_ctl";
				stateRecord.pgDataDir = pgDataDir;
				stateRecord.pgCtl = pgCtl;
			}

			stateRecord.backend = backend;
			if (dockerArtifacts) {
				stateRecord.dockerProject = dockerArtifacts.project;
				stateRecord.dockerComposeFile = dockerArtifacts.composePath;
			}

			await acquireStackLock(primary, resolvedRoot, lockToken);
			writeStackState(statePaths, stateRecord);
			watchdogChild = spawnStackWatchdog(statePaths[0]);
			if (watchdogChild?.pid) {
				stateRecord.watchdogPid = watchdogChild.pid;
				writeStackState(statePaths, stateRecord);
			}

			const pgPort = Number(config.urls.db.port || 5432);
			const redisPort = Number(config.urls.redis.port || 6379);
			const temporalPort = Number(config.urls.temporal.port || 7233);
			const gatewayPort = Number(config.urls.gateway.port || 4001);
			const workerPort = Number(config.urls.worker.port || 9001);

			const portChecks = [
				assertPortFree("app", config.appPort),
				...(startStudio ? [assertPortFree("graph", config.graphPort)] : []),
				assertPortFree("redis", redisPort),
				assertPortFree("temporal", temporalPort),
				assertPortFree("gateway", gatewayPort),
				assertPortFree("worker", workerPort),
			];
			if (dockerArtifacts) {
				portChecks.push(assertPortFree("postgres", pgPort));
				if (config.urls.doltgres) {
					portChecks.push(
						assertPortFree(
							"doltgres",
							Number(config.urls.doltgres.port || 5435),
						),
					);
				}
			}
			await Promise.all(portChecks);

			ensureWorkspaceDependencies(resolvedRoot, appEnv);
			ensureWorkspacePackagesBuilt(resolvedRoot, appEnv, options.build);

			if (dockerArtifacts) {
				writeDockerComposeArtifacts(dockerArtifacts);
				startDockerInfra(dockerArtifacts);
				await waitHttp(
					"gateway",
					new URL("/model/info", config.urls.gateway),
					{ Authorization: `Bearer ${config.baseEnv.LITELLM_MASTER_KEY}` },
					() => Boolean(stopping),
				);
			} else {
				const gatewayEnv = sanitizeGatewayChildEnv(config);
				if (!(await isPortListening(config.urls.db.hostname, pgPort))) {
					execFileSync(
						pgCtl,
						[
							"-D",
							join(pgDataDir, "pg"),
							"-l",
							join(logDir, "postgres.log"),
							"-w",
							"start",
						],
						{ stdio: "inherit" },
					);
					pgStarted = true;
					pgPid =
						readFileSync(join(pgDataDir, "pg/postmaster.pid"), "utf8").split(
							"\n",
						)[0] ?? "";
					stateRecord.startedPostgres = true;
					stateRecord.pgPid = pgPid;
					writeStackState(statePaths, stateRecord);
				} else {
					verifyExistingPostgres(pgDataDir, pgPort, pgCtl);
				}

				spawnTracked(
					"redis",
					"redis-server",
					[
						"--bind",
						"127.0.0.1",
						"--port",
						String(redisPort),
						"--maxmemory",
						"64mb",
						"--maxmemory-policy",
						"noeviction",
						"--dir",
						pgDataDir,
						"--dbfilename",
						"dump.rdb",
					],
					resolvedRoot,
					{
						...(config.baseEnv.PATH ? { PATH: config.baseEnv.PATH } : {}),
						...(config.baseEnv.HOME ? { HOME: config.baseEnv.HOME } : {}),
					},
					false,
					redisPort,
				);

				spawnTracked(
					"temporal",
					"temporal",
					[
						"server",
						"start-dev",
						"--ip",
						"127.0.0.1",
						"--port",
						String(temporalPort),
						"--headless",
						"--namespace",
						config.baseEnv.TEMPORAL_NAMESPACE as string,
						"--db-filename",
						join(pgDataDir, "temporal.db"),
					],
					resolvedRoot,
					{
						...(config.baseEnv.PATH ? { PATH: config.baseEnv.PATH } : {}),
						...(config.baseEnv.HOME ? { HOME: config.baseEnv.HOME } : {}),
						GOMAXPROCS: "2",
						GOMEMLIMIT: "192MiB",
					},
					false,
					temporalPort,
				);

				spawnTracked(
					"gateway",
					"uvx",
					[
						"--python",
						"3.12",
						"--from",
						`litellm[proxy]==${config.litellmVersion}`,
						"litellm",
						"--config",
						litellmConfigPath,
						"--host",
						"127.0.0.1",
						"--port",
						String(gatewayPort),
						"--num_workers",
						"1",
					],
					resolvedRoot,
					gatewayEnv,
					false,
					gatewayPort,
				);

				await waitHttp(
					"gateway",
					new URL("/model/info", config.urls.gateway),
					{ Authorization: `Bearer ${config.baseEnv.LITELLM_MASTER_KEY}` },
					() => Boolean(stopping),
				);
				await waitPort("Temporal", config.urls.temporal, () =>
					Boolean(stopping),
				);
				await waitPort("Redis", config.urls.redis, () => Boolean(stopping));
			}

			const prepared = await prepareSharedWorker(
				workerSource,
				join(runtimeDir, "worker"),
				resolvedRoot,
			);
			spawnTracked(
				"scheduler-worker",
				process.execPath,
				["--import", prepared.tsxImport, prepared.entry],
				resolvedRoot,
				sanitizeWorkerChildEnv(config, prepared),
				false,
				workerPort,
			);
			await waitHttp(
				"scheduler worker",
				new URL("/readyz", config.urls.worker),
				{},
				() => Boolean(stopping),
			);

			await runLocalMigrations(config, appEnv);
		} else {
			writeStackState(statePaths, stateRecord);
			watchdogChild = spawnStackWatchdog(statePaths[0]);
			if (watchdogChild?.pid) {
				stateRecord.watchdogPid = watchdogChild.pid;
				writeStackState(statePaths, stateRecord);
			}
			const portsToCheck =
				mode === "graph"
					? [config.graphPort]
					: startStudio
						? [config.appPort, config.graphPort]
						: [config.appPort];
			for (const port of portsToCheck) {
				await assertPortFree(port === config.appPort ? "app" : "graph", port);
			}
			ensureWorkspaceDependencies(resolvedRoot, appEnv);
			ensureWorkspacePackagesBuilt(resolvedRoot, appEnv, options.build);
			if (mode === "app") {
				await runLocalMigrations(config, appEnv);
			}
		}

		let primaryWaitTarget: ChildProcess | undefined;
		if (startStudio) {
			const graphChild = spawnTracked(
				"langgraph",
				"pnpm",
				[
					"exec",
					"langgraphjs",
					"dev",
					"--host",
					"127.0.0.1",
					"--port",
					String(config.graphPort),
					"--no-browser",
				],
				resolve(resolvedRoot, "packages/langgraph-graphs"),
				graphEnv,
				true,
				config.graphPort,
			);
			primaryWaitTarget = graphChild;
		} else {
			const declared = readDeclaredStudioGraphs(resolvedRoot);
			console.log(
				declared !== undefined && declared.length === 0
					? "LangGraph Studio skipped (langgraph.json declares graphs: {}); running app graphs in-process."
					: "LangGraph Studio skipped (in-process mode; pass --studio or run `pnpm langgraph:dev` to start Studio).",
			);
		}

		if (mode === "stack" || mode === "app") {
			const appChild = spawnTracked(
				"app",
				"pnpm",
				[
					"exec",
					"next",
					"dev",
					"--hostname",
					"127.0.0.1",
					"--port",
					String(config.appPort),
				],
				resolve(resolvedRoot, "app"),
				appEnv,
				true,
				config.appPort,
			);
			primaryWaitTarget = appChild;
			await waitHttp(
				"app",
				new URL("/livez", config.urls.app),
				{},
				() => Boolean(stopping),
				{ timeoutMs: 240_000, probeTimeoutMs: 120_000 },
			);
		}
		if (startStudio) {
			await waitHttp("graph", new URL("/ok", config.urls.graph), {}, () =>
				Boolean(stopping),
			);
		}
		if (!primaryWaitTarget) {
			throw new Error("No primary process started for local stack");
		}

		console.log(
			`${config.slug} native services listening at ${config.urls.app.origin}; run \`pnpm dev:verify\` to confirm readiness. Ctrl-C or \`pnpm dev:down\` stops processes started by this command.`,
		);

		const exitCode = await new Promise<number>((accept) => {
			primaryWaitTarget.once("close", (code) => accept(code ?? 0));
		});
		return await stop(exitCode);
	} catch (error) {
		console.error((error as Error).message);
		return await stop(1);
	}
}
