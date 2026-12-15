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
	loadAndValidateLocalConfig,
	resolveGitHeadSha,
	resolvePrimaryCheckout,
	sanitizeAppChildEnv,
	sanitizeGatewayChildEnv,
	sanitizeWorkerChildEnv,
	syncWorktreeEnvFiles,
	type ValidatedLocalConfig,
} from "./config";
import { resolveLitellmConfigPath } from "./litellm-config";
import { runLocalMigrations } from "./migrate";
import {
	prepareSharedWorker,
	resolveSharedWorkerSource,
} from "./shared-worker";

export type StackMode = "stack" | "app" | "graph" | "check" | "migrate";

export interface StackRunOptions {
	/** Force running `pnpm packages:build` even when built package `dist` outputs already exist. */
	build?: boolean;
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
): Promise<void> {
	const deadline = Date.now() + 120_000;
	while (Date.now() < deadline) {
		if (isStopping()) throw new Error("Stack stopped during startup");
		try {
			const response = await fetch(url, {
				headers,
				signal: AbortSignal.timeout(3000),
			});
			if (response.ok) return;
		} catch {
			// Service is still booting.
		}
		await new Promise((r) => setTimeout(r, 500));
	}
	throw new Error(
		`${name} did not become ready within 120 seconds; inspect .context/dev-logs`,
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

function acquireStackLock(
	primary: string,
	root: string,
	token: string,
): string {
	const lock = join(primary, ".context/tmp/cogni-native-stack.lock");
	mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
	if (existsSync(lock)) {
		const ownerPath = join(lock, "owner.json");
		if (existsSync(ownerPath)) {
			const owner = JSON.parse(readFileSync(ownerPath, "utf8")) as {
				pid: number;
				workspace: string;
			};
			let alive = true;
			try {
				process.kill(owner.pid, 0);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ESRCH") alive = false;
			}
			if (alive) {
				throw new Error(
					`Local stack already belongs to ${owner.workspace} (PID ${owner.pid})`,
				);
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
		JSON.stringify({ pid: process.pid, workspace: root, token }),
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

	const headSha = resolveGitHeadSha(resolvedRoot);
	const appEnv = sanitizeAppChildEnv(config, headSha);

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

	const owned: ChildProcess[] = [];
	const processGroups = new Set<number>();
	let pgStarted = false;
	let pgPid = "";
	let pgDataDir = "";
	let pgCtl = config.baseEnv.LOCAL_PG_CTL ?? "pg_ctl";
	let lockDir: string | undefined;
	let lockToken = "";
	let stopping: Promise<number> | undefined;

	const stop = (code: number): Promise<number> => {
		if (stopping) return stopping;
		stopping = (async () => {
			for (const group of [...processGroups].reverse()) {
				try {
					process.kill(-group, "SIGTERM");
				} catch {
					// Process group already exited.
				}
			}
			const deadline = Date.now() + 5000;
			while (
				Date.now() < deadline &&
				owned.some(
					(child) =>
						child.pid !== undefined &&
						child.exitCode === null &&
						child.signalCode === null,
				)
			) {
				await new Promise((r) => setTimeout(r, 100));
			}
			for (const group of processGroups) {
				try {
					process.kill(-group, "SIGKILL");
				} catch {
					// Process group already exited.
				}
			}
			if (pgStarted && pgDataDir) {
				const pidFile = join(pgDataDir, "pg/postmaster.pid");
				if (
					existsSync(pidFile) &&
					readFileSync(pidFile, "utf8").split("\n")[0] === pgPid
				) {
					try {
						execFileSync(
							pgCtl,
							["-D", join(pgDataDir, "pg"), "-m", "fast", "-w", "stop"],
							{
								stdio: "inherit",
							},
						);
					} catch {
						// Best-effort stop for owned Postgres.
					}
				}
			}
			if (lockDir && existsSync(join(lockDir, "owner.json"))) {
				try {
					const owner = JSON.parse(
						readFileSync(join(lockDir, "owner.json"), "utf8"),
					) as {
						token?: string;
					};
					if (owner.token === lockToken) {
						rmSync(lockDir, { recursive: true, force: true });
					}
				} catch {
					// Ignore stale lock cleanup errors.
				}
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
		if (child.pid) processGroups.add(child.pid);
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
		owned.push(child);
		return child;
	};

	try {
		if (mode === "stack") {
			if (
				!config.localDataDir ||
				!existsSync(join(config.localDataDir, "pg/PG_VERSION"))
			) {
				throw new Error(
					"LOCAL_DATA_DIR must name an existing persistent native Postgres data directory (run `cogni-local-dev init` once to create it; never replace an existing database)",
				);
			}
			pgDataDir = config.localDataDir;
			pgCtl = config.baseEnv.LOCAL_PG_CTL ?? "pg_ctl";
			const gatewayEnv = sanitizeGatewayChildEnv(config);
			const workerSource = resolveSharedWorkerSource(
				config.baseEnv.LOCAL_SHARED_WORKER_SOURCE,
				primary,
			);

			const { randomUUID } = await import("node:crypto");
			lockToken = randomUUID();
			lockDir = acquireStackLock(primary, resolvedRoot, lockToken);

			await Promise.all([
				assertPortFree("app", config.appPort),
				assertPortFree("graph", config.graphPort),
				assertPortFree("redis", Number(config.urls.redis.port || 6379)),
				assertPortFree("temporal", Number(config.urls.temporal.port || 7233)),
				assertPortFree("gateway", Number(config.urls.gateway.port || 4001)),
				assertPortFree("worker", Number(config.urls.worker.port || 9001)),
			]);

			ensureWorkspaceDependencies(resolvedRoot, appEnv);
			ensureWorkspacePackagesBuilt(resolvedRoot, appEnv, options.build);

			const dbPort = Number(config.urls.db.port || 5432);
			if (!(await isPortListening(config.urls.db.hostname, dbPort))) {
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
			} else {
				verifyExistingPostgres(pgDataDir, dbPort, pgCtl);
			}

			spawnTracked(
				"redis",
				"redis-server",
				[
					"--bind",
					"127.0.0.1",
					"--port",
					String(config.urls.redis.port || 6379),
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
					String(config.urls.temporal.port || 7233),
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
			);

			const litellmConfigPath = resolveLitellmConfigPath(
				resolvedRoot,
				runtimeDir,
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
					String(config.urls.gateway.port || 4001),
					"--num_workers",
					"1",
				],
				resolvedRoot,
				gatewayEnv,
				false,
			);

			await waitHttp(
				"gateway",
				new URL("/model/info", config.urls.gateway),
				{ Authorization: `Bearer ${config.baseEnv.LITELLM_MASTER_KEY}` },
				() => Boolean(stopping),
			);
			await waitPort("Temporal", config.urls.temporal, () => Boolean(stopping));
			await waitPort("Redis", config.urls.redis, () => Boolean(stopping));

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
			);
			await waitHttp(
				"scheduler worker",
				new URL("/readyz", config.urls.worker),
				{},
				() => Boolean(stopping),
			);

			await runLocalMigrations(config, appEnv);
		} else {
			const portsToCheck =
				mode === "graph"
					? [config.graphPort]
					: [config.appPort, config.graphPort];
			for (const port of portsToCheck) {
				await assertPortFree(port === config.appPort ? "app" : "graph", port);
			}
			ensureWorkspaceDependencies(resolvedRoot, appEnv);
			ensureWorkspacePackagesBuilt(resolvedRoot, appEnv, options.build);
			if (mode === "app") {
				await runLocalMigrations(config, appEnv);
			}
		}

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
			appEnv,
			true,
		);

		let primaryWaitTarget = graphChild;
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
			);
			primaryWaitTarget = appChild;
			await waitHttp("app", new URL("/livez", config.urls.app), {}, () =>
				Boolean(stopping),
			);
		}
		await waitHttp("graph", new URL("/ok", config.urls.graph), {}, () =>
			Boolean(stopping),
		);

		console.log(
			`${config.slug} native services listening at ${config.urls.app.origin}; run \`pnpm dev:verify\` to confirm readiness. Ctrl-C stops only processes started by this command.`,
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
