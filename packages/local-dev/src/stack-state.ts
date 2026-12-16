// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/local-dev/stack-state`
 * Purpose: Durable local-stack PID/PGID state tracking, `down` / `status` commands, and pipe-EOF orphan watchdog.
 * Scope: Prevents stranded processes when `dev:stack`, `dev:app`, or `langgraph:dev` stops, backgrounds, or receives `SIGKILL`.
 * Invariants:
 *   - SCOPED_OWNERSHIP_ONLY: verifies recorded PID/start-time/command or `postmaster.pid` before signaling any process.
 *   - ZERO_POLL_WATCHDOG: pipe-EOF reaper sleeps with 0% CPU and tears down recorded process groups immediately if parent dies hard.
 *   - SAFE_IDEMPOTENT_DOWN: `down` succeeds cleanly even when no stack is running or `.env.local` is partial.
 * Side-effects: IO (reads/writes lock/state JSON files, inspects `ps`, signals owned process groups, stops owned Postgres).
 * Links: local-dev-package-design
 * @public
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	loadRepoIdentity,
	readOptionalLocalEnv,
	resolvePrimaryCheckout,
} from "./config";
import {
	listDockerComposeServices,
	stopAllLabeledDockerContainers,
	stopDockerInfra,
} from "./docker-infra";

export interface StackChildRecord {
	name: string;
	pid: number;
	pgid: number;
	command: string;
	port?: number;
}

export interface StackStateRecord {
	version: 1;
	slug: string;
	mode: "stack" | "app" | "graph";
	backend?: "docker" | "native";
	studioEnabled?: boolean;
	dockerProject?: string;
	dockerComposeFile?: string;
	ownerPid: number;
	ownerStartTime?: string;
	lockToken: string;
	workspace: string;
	primary: string;
	appPort: number;
	graphPort: number;
	pgDataDir?: string;
	pgCtl?: string;
	pgPid?: string;
	startedPostgres: boolean;
	watchdogPid?: number;
	children: StackChildRecord[];
	updatedAt: string;
}

export interface TeardownReport {
	ownerStopped: boolean;
	stoppedChildren: string[];
	stoppedPostgres: boolean;
	stoppedDocker: boolean;
}

export interface StackServiceStatus {
	name: string;
	pid?: number;
	pgid?: number;
	port?: number;
	alive: boolean;
}

export interface StackStatusReport {
	slug: string;
	active: boolean;
	mode?: "stack" | "app" | "graph";
	backend?: "docker" | "native";
	studioEnabled?: boolean;
	workspace?: string;
	ownerPid?: number;
	ownerAlive?: boolean;
	dockerProject?: string;
	containers?: Array<{ Service?: string; State?: string; Status?: string }>;
	postgres: {
		dataDir?: string;
		pid?: number;
		alive: boolean;
		ownedByStack: boolean;
	};
	services: StackServiceStatus[];
}

const KNOWN_RUNTIME_TOKENS = new Set([
	"node",
	"pnpm",
	"redis-server",
	"temporal",
	"uv",
	"uvx",
	"python",
	"python3",
	"litellm",
	"next",
	"next-server",
	"langgraphjs",
	"postgres",
	"pg_ctl",
]);

/** Return `true` when PID exists (`EPERM` still counts as alive) and is not a `<defunct>` zombie (`Z`). */
export function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") {
			return false;
		}
		return true;
	}
	const stat = readPsField(pid, "stat");
	if (stat?.toUpperCase().startsWith("Z")) {
		return false;
	}
	return true;
}

function readPsField(
	pid: number,
	field: "lstart" | "comm" | "stat",
): string | undefined {
	if (!Number.isInteger(pid) || pid <= 0) return undefined;
	try {
		const raw = execFileSync("ps", ["-p", String(pid), "-o", `${field}=`], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return raw || undefined;
	} catch {
		return undefined;
	}
}

export function readPidStartTime(pid: number): string | undefined {
	return readPsField(pid, "lstart");
}

function matchesExpectedCommand(
	liveComm: string | undefined,
	expectedCommand: string | undefined,
): boolean {
	if (!liveComm || !expectedCommand) return true;
	const liveBase = basename(liveComm).toLowerCase();
	const expectedBase = basename(expectedCommand).toLowerCase();
	if (liveBase === expectedBase || liveBase.includes(expectedBase)) {
		return true;
	}
	if (
		(expectedBase === "pnpm" ||
			expectedBase === "uvx" ||
			expectedBase === "node" ||
			expectedBase.startsWith("python")) &&
		([...KNOWN_RUNTIME_TOKENS].some((tok) => liveBase.includes(tok)) ||
			liveBase.includes("litellm"))
	) {
		return true;
	}
	return false;
}

/** Verify a recorded PID is alive and matches optional start-time or command expectations. */
export function isOwnedProcessAlive(
	pid: number,
	expectedCommand?: string,
	expectedStartTime?: string,
): boolean {
	if (!isPidAlive(pid)) return false;
	if (expectedStartTime) {
		const liveStart = readPidStartTime(pid);
		if (liveStart && liveStart !== expectedStartTime) {
			return false;
		}
	}
	if (expectedCommand) {
		const liveComm = readPsField(pid, "comm");
		if (!matchesExpectedCommand(liveComm, expectedCommand)) {
			return false;
		}
	}
	return true;
}

function isProcessGroupAlive(pgid: number): boolean {
	if (!Number.isInteger(pgid) || pgid <= 0) return false;
	try {
		process.kill(-pgid, 0);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
	try {
		const stats = execFileSync("ps", ["-g", String(pgid), "-o", "stat="], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		})
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean);
		if (
			stats.length > 0 &&
			stats.every((s) => s.toUpperCase().startsWith("Z"))
		) {
			return false;
		}
	} catch {
		// Fall back to kill(0) result if ps is unavailable.
	}
	return true;
}

function signalProcessGroup(
	pid: number,
	pgid: number,
	signal: NodeJS.Signals,
): boolean {
	let signaled = false;
	if (Number.isInteger(pgid) && pgid > 0) {
		try {
			process.kill(-pgid, signal);
			signaled = true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
				signaled = true;
			}
		}
	}
	if (Number.isInteger(pid) && pid > 0) {
		try {
			process.kill(pid, signal);
			signaled = true;
		} catch {
			// Process already exited.
		}
	}
	return signaled;
}

export function resolveStackLockDir(primary: string): string {
	return join(resolve(primary), ".context/tmp/cogni-native-stack.lock");
}

export function resolveStateFilePaths(params: {
	mode: "stack" | "app" | "graph";
	workspace: string;
	primary: string;
	pgDataDir?: string;
}): [string, ...string[]] {
	const resolvedWorkspace = resolve(params.workspace);
	const resolvedPrimary = resolve(params.primary);
	const primaryPath =
		params.mode === "stack"
			? join(resolveStackLockDir(resolvedPrimary), "state.json")
			: join(resolvedWorkspace, `.context/tmp/cogni-${params.mode}-state.json`);
	if (!params.pgDataDir) {
		return [primaryPath];
	}
	const durablePath = join(
		resolve(params.pgDataDir),
		`stack-${params.mode}-state.json`,
	);
	return durablePath === primaryPath
		? [primaryPath]
		: [primaryPath, durablePath];
}

function writeJsonAtomic(filePath: string, value: unknown): void {
	mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
	const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
	writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
	renameSync(tmp, filePath);
}

/** Atomically persist stack state to runtime and durable node-data paths. */
export function writeStackState(
	paths: readonly string[],
	state: StackStateRecord,
): void {
	const payload: StackStateRecord = {
		...state,
		updatedAt: new Date().toISOString(),
	};
	for (const filePath of paths) {
		writeJsonAtomic(filePath, payload);
	}
}

export function readStackStateFile(
	filePath: string,
): StackStateRecord | undefined {
	if (!existsSync(filePath)) return undefined;
	try {
		const parsed = JSON.parse(
			readFileSync(filePath, "utf8"),
		) as Partial<StackStateRecord>;
		if (parsed && parsed.version === 1 && typeof parsed.ownerPid === "number") {
			return parsed as StackStateRecord;
		}
	} catch {
		// Ignore corrupted/partial state file.
	}
	return undefined;
}

function removeStackStateFiles(
	paths: readonly string[],
	expectedToken?: string,
): void {
	for (const filePath of paths) {
		if (!existsSync(filePath)) continue;
		const existing = readStackStateFile(filePath);
		if (!existing || !expectedToken || existing.lockToken === expectedToken) {
			rmSync(filePath, { force: true });
		}
	}
}

function removeLockDirIfOwned(primary: string, expectedToken?: string): void {
	const lockDir = resolveStackLockDir(primary);
	if (!existsSync(lockDir)) return;
	const ownerPath = join(lockDir, "owner.json");
	if (existsSync(ownerPath)) {
		try {
			const owner = JSON.parse(readFileSync(ownerPath, "utf8")) as {
				pid?: number;
				startTime?: string;
				token?: string;
			};
			const tokenMatches = !expectedToken || owner.token === expectedToken;
			const ownerDead =
				typeof owner.pid !== "number" ||
				!isOwnedProcessAlive(owner.pid, undefined, owner.startTime);
			if (!tokenMatches && !ownerDead) {
				return;
			}
		} catch {
			// Fall through and clear corrupt owner file.
		}
	}
	rmSync(lockDir, { recursive: true, force: true });
}

function readPostgresPid(pgDataDir: string): number | undefined {
	const pidFile = join(resolve(pgDataDir), "pg/postmaster.pid");
	if (!existsSync(pidFile)) return undefined;
	try {
		const rawPid = Number(readFileSync(pidFile, "utf8").split("\n")[0]?.trim());
		return Number.isInteger(rawPid) && rawPid > 0 ? rawPid : undefined;
	} catch {
		return undefined;
	}
}

/** Cleanly stop Postgres in `pgDataDir` only when its `postmaster.pid` matches ownership rules. */
export function stopOwnedPostgres(
	pgDataDir: string,
	pgCtl = "pg_ctl",
	expectedPgPid?: string,
	requireExpectedMatch = true,
): boolean {
	const pid = readPostgresPid(pgDataDir);
	if (!pid || !isPidAlive(pid)) return false;
	if (requireExpectedMatch && expectedPgPid && String(pid) !== expectedPgPid) {
		return false;
	}
	try {
		execFileSync(
			pgCtl,
			["-D", join(resolve(pgDataDir), "pg"), "-m", "fast", "-w", "stop"],
			{ stdio: "pipe" },
		);
		return true;
	} catch {
		return false;
	}
}

/** Reap a recorded stack (`owner`, `children` process groups, owned Postgres, state files & lock). */
export async function teardownRecordedStack(
	state: StackStateRecord,
	options: {
		stopOwnerFirst?: boolean;
		signalTimeoutMs?: number;
		stopUnownedPostgres?: boolean;
		removeVolumes?: boolean;
	} = {},
): Promise<TeardownReport> {
	const timeoutMs = options.signalTimeoutMs ?? 4000;
	let ownerStopped = false;

	if (
		options.stopOwnerFirst &&
		state.ownerPid !== process.pid &&
		isOwnedProcessAlive(state.ownerPid, undefined, state.ownerStartTime)
	) {
		try {
			process.kill(state.ownerPid, "SIGTERM");
		} catch {
			// Already exited.
		}
		const ownerDeadline = Date.now() + timeoutMs;
		while (
			Date.now() < ownerDeadline &&
			isOwnedProcessAlive(state.ownerPid, undefined, state.ownerStartTime)
		) {
			await new Promise((r) => setTimeout(r, 100));
		}
		ownerStopped = !isOwnedProcessAlive(
			state.ownerPid,
			undefined,
			state.ownerStartTime,
		);
	}

	const stoppedChildren: string[] = [];
	const targeted: StackChildRecord[] = [];
	for (const child of [...state.children].reverse()) {
		const alive =
			isOwnedProcessAlive(child.pid, child.command) ||
			(!isPidAlive(child.pid) && isProcessGroupAlive(child.pgid));
		if (!alive) continue;
		signalProcessGroup(child.pid, child.pgid, "SIGTERM");
		targeted.push(child);
		stoppedChildren.push(child.name);
	}

	if (targeted.length > 0) {
		const childDeadline = Date.now() + timeoutMs;
		while (
			Date.now() < childDeadline &&
			targeted.some(
				(c) =>
					isOwnedProcessAlive(c.pid, c.command) ||
					(!isPidAlive(c.pid) && isProcessGroupAlive(c.pgid)),
			)
		) {
			await new Promise((r) => setTimeout(r, 100));
		}
		for (const child of targeted) {
			if (
				isOwnedProcessAlive(child.pid, child.command) ||
				(!isPidAlive(child.pid) && isProcessGroupAlive(child.pgid))
			) {
				signalProcessGroup(child.pid, child.pgid, "SIGKILL");
			}
		}
	}

	if (
		state.watchdogPid &&
		state.watchdogPid !== process.pid &&
		isOwnedProcessAlive(state.watchdogPid, "node")
	) {
		try {
			process.kill(state.watchdogPid, "SIGTERM");
		} catch {
			// Already exited.
		}
	}

	let stoppedPostgres = false;
	if (
		state.pgDataDir &&
		(state.startedPostgres || options.stopUnownedPostgres)
	) {
		stoppedPostgres = stopOwnedPostgres(
			state.pgDataDir,
			state.pgCtl ?? "pg_ctl",
			state.startedPostgres ? state.pgPid : undefined,
			state.startedPostgres && !options.stopUnownedPostgres,
		);
	}

	let stoppedDocker = false;
	if (state.dockerProject && state.dockerComposeFile) {
		stoppedDocker = stopDockerInfra(
			state.dockerProject,
			state.dockerComposeFile,
			{
				removeVolumes: options.removeVolumes,
			},
		);
	}

	const paths = resolveStateFilePaths({
		mode: state.mode,
		workspace: state.workspace,
		primary: state.primary,
		pgDataDir: state.pgDataDir,
	});
	removeStackStateFiles(paths, state.lockToken);
	if (state.mode === "stack") {
		removeLockDirIfOwned(state.primary, state.lockToken);
	}

	return { ownerStopped, stoppedChildren, stoppedPostgres, stoppedDocker };
}

function resolveWatchdogInvocation(statePath: string): {
	command: string;
	args: string[];
} {
	const thisFile = fileURLToPath(import.meta.url);
	const thisDir = dirname(thisFile);
	if (basename(thisDir) === "dist") {
		return {
			command: process.execPath,
			args: [resolve(thisDir, "cli.js"), "_watchdog", statePath],
		};
	}
	const cliTs = resolve(thisDir, "cli.ts");
	const require = createRequire(import.meta.url);
	const tsxEntry = require.resolve("tsx");
	return {
		command: process.execPath,
		args: ["--import", tsxEntry, cliTs, "_watchdog", statePath],
	};
}

/**
 * Spawn a zero-CPU pipe-EOF watchdog tied to the parent process.
 * If the parent receives `SIGKILL`, the kernel closes stdin EOF and the watchdog tears down every child + owned Postgres.
 */
export function spawnStackWatchdog(
	statePath: string,
): ChildProcess | undefined {
	try {
		const { command, args } = resolveWatchdogInvocation(statePath);
		const child = spawn(command, args, {
			detached: true,
			stdio: ["pipe", "ignore", "ignore"],
			env: { ...process.env },
		});
		child.unref();
		return child;
	} catch {
		return undefined;
	}
}

/** Watch parent pipe EOF; reap stranded children from `statePath` if parent died without removing state. */
export async function runStackWatchdog(
	statePath: string,
	stdin: NodeJS.ReadableStream = process.stdin,
): Promise<number> {
	await new Promise<void>((resolveWait) => {
		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			resolveWait();
		};
		stdin.once("end", finish);
		stdin.once("close", finish);
		stdin.once("error", finish);
		stdin.resume();
	});

	await new Promise((r) => setTimeout(r, 250));
	const initial = readStackStateFile(statePath);
	if (!initial) return 0;

	const waitUntil = Date.now() + 2000;
	while (
		Date.now() < waitUntil &&
		isOwnedProcessAlive(initial.ownerPid, undefined, initial.ownerStartTime)
	) {
		await new Promise((r) => setTimeout(r, 200));
	}

	const current = readStackStateFile(statePath);
	if (!current) return 0;
	if (
		isOwnedProcessAlive(current.ownerPid, undefined, current.ownerStartTime)
	) {
		return 0;
	}
	await teardownRecordedStack(current);
	return 0;
}

function resolveNodeContext(root: string): {
	workspace: string;
	primary: string;
	slug: string;
	localDataDir?: string;
	pgCtl: string;
} {
	const workspace = resolve(root);
	const primary = resolvePrimaryCheckout(workspace);
	const env = readOptionalLocalEnv(workspace, primary);
	let slug = basename(primary);
	try {
		slug = loadRepoIdentity(workspace).intent.name;
	} catch {
		// Fall back to primary folder name outside full repo checkout.
	}
	return {
		workspace,
		primary,
		slug,
		localDataDir: env.LOCAL_DATA_DIR?.trim() || undefined,
		pgCtl: env.LOCAL_PG_CTL?.trim() || "pg_ctl",
	};
}

/** Discover active or stranded stack state files for the current node across worktrees and `LOCAL_DATA_DIR`. */
export function discoverStackStates(root: string): {
	states: StackStateRecord[];
	context: ReturnType<typeof resolveNodeContext>;
} {
	const context = resolveNodeContext(root);
	const candidates = new Set<string>([
		join(resolveStackLockDir(context.primary), "state.json"),
		join(context.workspace, ".context/tmp/cogni-app-state.json"),
		join(context.workspace, ".context/tmp/cogni-graph-state.json"),
		join(context.primary, ".context/tmp/cogni-app-state.json"),
		join(context.primary, ".context/tmp/cogni-graph-state.json"),
	]);
	if (context.localDataDir) {
		for (const mode of ["stack", "app", "graph"] as const) {
			candidates.add(
				join(resolve(context.localDataDir), `stack-${mode}-state.json`),
			);
		}
	}

	const dedup = new Map<string, StackStateRecord>();
	for (const candidate of candidates) {
		const state = readStackStateFile(candidate);
		if (!state) continue;
		const key = `${state.mode}:${state.lockToken}`;
		if (!dedup.has(key)) {
			dedup.set(key, state);
		}
	}

	// Support legacy lock owner.json without state.json cleanly.
	const legacyOwnerPath = join(
		resolveStackLockDir(context.primary),
		"owner.json",
	);
	if (existsSync(legacyOwnerPath)) {
		try {
			const owner = JSON.parse(readFileSync(legacyOwnerPath, "utf8")) as {
				pid?: number;
				workspace?: string;
				token?: string;
				startTime?: string;
			};
			if (owner.pid && owner.token && !dedup.has(`stack:${owner.token}`)) {
				dedup.set(`stack:${owner.token}`, {
					version: 1,
					slug: context.slug,
					mode: "stack",
					ownerPid: owner.pid,
					ownerStartTime: owner.startTime,
					lockToken: owner.token,
					workspace: owner.workspace ?? context.workspace,
					primary: context.primary,
					appPort: 0,
					graphPort: 0,
					pgDataDir: context.localDataDir,
					pgCtl: context.pgCtl,
					startedPostgres: false,
					children: [],
					updatedAt: new Date().toISOString(),
				});
			}
		} catch {
			// Ignore malformed owner file.
		}
	}

	return { states: [...dedup.values()], context };
}

/** Stop active or stranded processes and containers belonging to the current node (`cogni-local-dev down`). */
export async function runStackDownCli(
	argv: string[],
	root = process.cwd(),
): Promise<number> {
	const jsonOutput = argv.includes("--json");
	const stopPg = argv.includes("--stop-pg");
	const removeVolumes = argv.includes("--volumes");
	const stopAll = argv.includes("--all");
	const { states, context } = discoverStackStates(root);

	let stoppedAny = false;
	const reports: Array<TeardownReport & { mode: string }> = [];

	for (const state of states) {
		const report = await teardownRecordedStack(state, {
			stopOwnerFirst: true,
			stopUnownedPostgres: stopPg,
			removeVolumes,
		});
		reports.push({ mode: state.mode, ...report });
		if (
			report.ownerStopped ||
			report.stoppedChildren.length > 0 ||
			report.stoppedPostgres ||
			report.stoppedDocker
		) {
			stoppedAny = true;
		}
	}

	// Ensure standalone compose stack is torn down even if state.json was lost.
	let fallbackDockerStopped = false;
	for (const composeBase of [context.workspace, context.primary]) {
		const composeFile = join(
			composeBase,
			".context/tmp/docker-infra/compose.yml",
		);
		if (
			existsSync(composeFile) &&
			stopDockerInfra(`cogni-${context.slug}`, composeFile, { removeVolumes })
		) {
			fallbackDockerStopped = true;
			stoppedAny = true;
		}
	}

	const sweptContainers = stopAll ? stopAllLabeledDockerContainers() : 0;
	if (sweptContainers > 0) stoppedAny = true;

	let orphanPgStopped = false;
	if (stopPg && context.localDataDir) {
		orphanPgStopped = stopOwnedPostgres(
			context.localDataDir,
			context.pgCtl,
			undefined,
			false,
		);
		if (orphanPgStopped) stoppedAny = true;
	}

	if (jsonOutput) {
		console.log(
			JSON.stringify(
				{
					slug: context.slug,
					stopped: stoppedAny,
					reports,
					fallbackDockerStopped,
					sweptContainers,
					orphanPgStopped,
				},
				null,
				2,
			),
		);
		return 0;
	}

	if (!stoppedAny && states.length === 0) {
		console.log(`No active local stack found for ${context.slug}.`);
		return 0;
	}

	const names = reports.flatMap((r) => r.stoppedChildren);
	const pgStopped = reports.some((r) => r.stoppedPostgres) || orphanPgStopped;
	const dockerStopped =
		reports.some((r) => r.stoppedDocker) || fallbackDockerStopped;
	const extras = [
		pgStopped ? "Postgres" : "",
		dockerStopped ? "Docker infra" : "",
		sweptContainers > 0 ? `${sweptContainers} labeled containers` : "",
	]
		.filter(Boolean)
		.join(" + ");
	console.log(
		`Stopped ${context.slug} local stack (${names.length} services${extras ? ` + ${extras}` : ""}).`,
	);
	return 0;
}

/** Inspect local stack PID/Postgres liveness (`cogni-local-dev status`). */
export async function runStackStatusCli(
	argv: string[],
	root = process.cwd(),
): Promise<number> {
	const jsonOutput = argv.includes("--json");
	const requireRunning = argv.includes("--require-running");
	const { states, context } = discoverStackStates(root);
	const primaryState = states.find((s) => s.mode === "stack") ?? states[0];

	const pgDataDir = primaryState?.pgDataDir ?? context.localDataDir;
	const pgPid = pgDataDir ? readPostgresPid(pgDataDir) : undefined;
	const pgAlive = pgPid ? isPidAlive(pgPid) : false;

	const services: StackServiceStatus[] = (primaryState?.children ?? []).map(
		(child) => ({
			name: child.name,
			pid: child.pid,
			pgid: child.pgid,
			port: child.port,
			alive:
				isOwnedProcessAlive(child.pid, child.command) ||
				(!isPidAlive(child.pid) && isProcessGroupAlive(child.pgid)),
		}),
	);

	const composeFile =
		primaryState?.dockerComposeFile ??
		[context.workspace, context.primary]
			.map((b) => join(b, ".context/tmp/docker-infra/compose.yml"))
			.find((p) => existsSync(p));
	const dockerProject =
		primaryState?.dockerProject ??
		(composeFile ? `cogni-${context.slug}` : undefined);
	const containers =
		dockerProject && composeFile
			? listDockerComposeServices(dockerProject, composeFile)
			: undefined;

	const ownerAlive = primaryState
		? isOwnedProcessAlive(
				primaryState.ownerPid,
				undefined,
				primaryState.ownerStartTime,
			)
		: false;
	const anyContainerRunning = Boolean(
		containers?.some((c) => c.State?.toLowerCase() === "running"),
	);
	const active = Boolean(
		ownerAlive || services.some((s) => s.alive) || anyContainerRunning,
	);

	const status: StackStatusReport = {
		slug: primaryState?.slug ?? context.slug,
		active,
		mode: primaryState?.mode,
		backend: primaryState?.backend ?? (composeFile ? "docker" : undefined),
		studioEnabled: primaryState?.studioEnabled,
		workspace: primaryState?.workspace,
		ownerPid: primaryState?.ownerPid,
		ownerAlive: primaryState ? ownerAlive : undefined,
		dockerProject,
		containers,
		postgres: {
			dataDir: pgDataDir,
			pid: pgPid,
			alive: pgAlive,
			ownedByStack: Boolean(primaryState?.startedPostgres),
		},
		services,
	};

	if (jsonOutput) {
		console.log(JSON.stringify(status, null, 2));
	} else if (!primaryState && !pgAlive && !anyContainerRunning) {
		console.log(`Local stack for ${status.slug}: stopped`);
	} else {
		console.log(
			`Local stack for ${status.slug}: ${active ? "running" : "stale/stopped"}${primaryState ? ` (mode=${primaryState.mode}, backend=${status.backend ?? "native"}${primaryState.studioEnabled !== undefined ? `, studio=${primaryState.studioEnabled ? "on" : "off"}` : ""}, owner=${primaryState.ownerPid}${ownerAlive ? "" : " dead"})` : ""}`,
		);
		if (containers && containers.length > 0) {
			for (const c of containers) {
				console.log(
					`  container/${c.Service ?? "unknown"}: ${c.State ?? "unknown"} (${c.Status ?? ""})`,
				);
			}
		} else {
			console.log(
				`  postgres: ${pgAlive ? `running (pid ${pgPid})` : "stopped"}${pgDataDir ? ` [${pgDataDir}]` : ""}`,
			);
		}
		for (const svc of services) {
			console.log(
				`  ${svc.name}: ${svc.alive ? `running (pid ${svc.pid})` : "stopped"}${svc.port ? ` :${svc.port}` : ""}`,
			);
		}
	}

	if (requireRunning && !active) {
		return 1;
	}
	return 0;
}
