#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `scripts/agent/audit-agent-alignment.mjs`
 * Purpose: Zero-server CLI that inspects local harness, LangGraph, and sandbox
 *   surfaces (plus optional `--live` hub orientation) and prints a 3-plane,
 *   10-principle alignment scorecard via `@cogni-dao/knowledge-base/alignment-audit`.
 * Scope: Read-only filesystem inspection and optional read-only HTTP GET.
 * Invariants:
 *   - DUAL_RESOLUTION: resolves `@cogni-dao/knowledge-base/alignment-audit`,
 *     then `@cogni/knowledge-base/alignment-audit`, then the local workspace dist build.
 *   - SECRET_SAFETY: never prints or embeds `COGNI_NODE_API_KEY`.
 *   - BOUNDED_LIVE_FETCH: `--live` enforces an 8s timeout and exits 2 on fetch/config error.
 *   - EXIT_CODES: 0 pass, 1 threshold or critical failure, 2 fetch/config/input error.
 * Side-effects: Read-only FS and optional HTTP GET (`--live`).
 * Links: task.0315; https://node-template.cognidao.org/knowledge/agent-alignment-audit-design
 */

import { execSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const LIVE_FETCH_TIMEOUT_MS = 8_000;
const COMMAND_BLOAT_BYTES = 3_000;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

async function loadScorecardModule() {
	const candidates = [
		"@cogni-dao/knowledge-base/alignment-audit",
		"@cogni/knowledge-base/alignment-audit",
		new URL(
			"../../packages/knowledge-base/dist/agent-alignment-scorecard.js",
			import.meta.url,
		).href,
	];
	let lastError = null;
	for (const specifier of candidates) {
		try {
			return await import(specifier);
		} catch (err) {
			lastError = err;
		}
	}
	const detail =
		lastError instanceof Error ? lastError.message : String(lastError);
	console.error(
		`Unable to load alignment-audit module (run pnpm --filter @cogni-dao/knowledge-base build first): ${detail}`,
	);
	process.exit(2);
}

function parseArgs(argv) {
	const args = argv[0] === "--" ? argv.slice(1) : argv.slice();
	let json = false;
	let live = false;
	let failOnCritical = false;
	let minScore = 0;

	for (let i = 0; i < args.length; i += 1) {
		const token = args[i];
		if (token === "--") continue;
		if (token === "--json") {
			json = true;
			continue;
		}
		if (token === "--live") {
			live = true;
			continue;
		}
		if (token === "--fail-on-critical") {
			failOnCritical = true;
			continue;
		}
		if (token === "--min-score" || token.startsWith("--min-score=")) {
			const raw =
				token === "--min-score"
					? args[++i]
					: token.slice("--min-score=".length);
			if (raw === undefined || !/^\d+$/.test(raw)) {
				console.error(
					`Invalid --min-score value: ${String(raw)} (expected integer 0..100).`,
				);
				process.exit(2);
			}
			const parsed = Number(raw);
			if (!Number.isInteger(parsed) || parsed < 0 || parsed > 100) {
				console.error(
					`Invalid --min-score value: ${parsed} (expected integer 0..100).`,
				);
				process.exit(2);
			}
			minScore = parsed;
			continue;
		}
		console.error(`Unknown argument: ${token}`);
		process.exit(2);
	}

	return { json, live, failOnCritical, minScore };
}

function resolveRepoRoot() {
	try {
		return execSync("git rev-parse --show-toplevel", {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	} catch {
		return process.cwd();
	}
}

function readTextOrNull(filePath) {
	try {
		return existsSync(filePath) ? readFileSync(filePath, "utf8") : null;
	} catch {
		return null;
	}
}

function readJsonOrNull(filePath) {
	const raw = readTextOrNull(filePath);
	if (!raw) return null;
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
}

function readEnvFileValue(envPath, key) {
	const raw = readTextOrNull(envPath);
	if (!raw) return null;
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const eq = trimmed.indexOf("=");
		if (eq <= 0) continue;
		if (trimmed.slice(0, eq).trim() !== key) continue;
		let value = trimmed.slice(eq + 1).trim();
		if (
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1);
		}
		return value.length > 0 ? value : null;
	}
	return null;
}

function parseRepoSpecName(repoRoot) {
	const spec = readTextOrNull(path.join(repoRoot, ".cogni/repo-spec.yaml"));
	if (!spec) return null;
	let inIntent = false;
	for (const line of spec.split(/\r?\n/)) {
		if (/^intent:\s*$/.test(line)) {
			inIntent = true;
			continue;
		}
		if (inIntent && /^\S/.test(line)) {
			inIntent = false;
		}
		if (inIntent) {
			const match = /^\s+name:\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))/.exec(line);
			const raw = match?.[1] ?? match?.[2] ?? match?.[3];
			if (raw !== undefined && raw.trim().length > 0) return raw.trim();
		}
	}
	return null;
}

function isSafeOriginUrl(raw) {
	try {
		const u = new URL(raw);
		if (u.username || u.password) return false;
		if (u.protocol === "https:") return true;
		return (
			u.protocol === "http:" &&
			(u.hostname === "localhost" ||
				u.hostname === "127.0.0.1" ||
				u.hostname === "[::1]")
		);
	} catch {
		return false;
	}
}

function repoSpecOriginFor(nodeSlug) {
	if (!nodeSlug || nodeSlug === "operator" || nodeSlug === "cogni-template") {
		return "https://cognidao.org";
	}
	if (!DNS_LABEL_RE.test(nodeSlug)) {
		return null;
	}
	return `https://${nodeSlug}.cognidao.org`;
}

function deriveNodeOrigin(repoRoot, nodeSlug) {
	const envUrl =
		process.env.COGNI_NODE_URL?.trim() ||
		readEnvFileValue(path.join(repoRoot, ".env.cogni"), "COGNI_NODE_URL");
	if (envUrl) {
		return envUrl.replace(/\/+$/, "");
	}
	return repoSpecOriginFor(nodeSlug);
}

function extractSeedOrientation(seedFileText) {
	if (!seedFileText) return null;
	const startIdx = seedFileText.indexOf('id: "cogni-agent-orientation"');
	if (startIdx === -1) return null;
	const slice = seedFileText.slice(startIdx);
	const contentIdx = slice.indexOf("content: [");
	if (contentIdx === -1) return null;
	const arrayStart = slice.indexOf("[", contentIdx);
	const arrayEnd = slice.indexOf('].join("\\n")', arrayStart);
	if (arrayStart === -1 || arrayEnd === -1) return null;
	const body = slice.slice(arrayStart + 1, arrayEnd);
	const lines = [];
	const linePattern = /"((?:\\.|[^"\\])*)"/g;
	for (const match of body.matchAll(linePattern)) {
		const raw = match[1];
		if (raw === undefined) continue;
		try {
			lines.push(JSON.parse(`"${raw}"`));
		} catch {
			lines.push(raw);
		}
	}
	return lines.length > 0 ? lines.join("\n") : null;
}

function hasDependency(pkgJson, names) {
	if (!pkgJson || typeof pkgJson !== "object") return false;
	const buckets = [
		pkgJson.dependencies,
		pkgJson.devDependencies,
		pkgJson.peerDependencies,
	];
	return buckets.some(
		(bucket) =>
			bucket &&
			typeof bucket === "object" &&
			names.some((name) => Object.hasOwn(bucket, name)),
	);
}

function listFilesRecursive(dir) {
	if (!existsSync(dir)) return [];
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const out = [];
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			out.push(...listFilesRecursive(full));
		} else if (entry.isFile()) {
			out.push(full);
		}
	}
	return out;
}

function inspectCommands(repoRoot) {
	const dir = path.join(repoRoot, ".claude/commands");
	if (!existsSync(dir))
		return { commandCount: 0, hasInlineCommandBloat: false };
	let files;
	try {
		files = readdirSync(dir).filter((name) => name.endsWith(".md"));
	} catch {
		return { commandCount: 0, hasInlineCommandBloat: false };
	}
	let hasInlineCommandBloat = false;
	for (const name of files) {
		try {
			if (statSync(path.join(dir, name)).size > COMMAND_BLOAT_BYTES) {
				hasInlineCommandBloat = true;
			}
		} catch {
			// Skip unreadable entry.
		}
	}
	return { commandCount: files.length, hasInlineCommandBloat };
}

async function fetchLiveOrientation(repoRoot, nodeSlug) {
	const envApiKey = process.env.COGNI_NODE_API_KEY?.trim() || null;
	const fileApiKey = readEnvFileValue(
		path.join(repoRoot, ".env.cogni"),
		"COGNI_NODE_API_KEY",
	);
	const apiKey = envApiKey || fileApiKey;
	if (!apiKey) {
		console.error(
			"Live audit requires COGNI_NODE_API_KEY in the environment or .env.cogni.",
		);
		process.exit(2);
	}
	const origin = deriveNodeOrigin(repoRoot, nodeSlug);
	if (!origin || !isSafeOriginUrl(origin)) {
		console.error(
			"Invalid or unsafe node origin configured (expected https:// or localhost/127.0.0.1/[::1] http:// without embedded credentials).",
		);
		process.exit(2);
	}
	const parsedOrigin = new URL(origin);
	const envOverrideUrl = process.env.COGNI_NODE_URL?.trim() || null;
	if (envOverrideUrl && !envApiKey && fileApiKey) {
		const fileNodeUrl = readEnvFileValue(
			path.join(repoRoot, ".env.cogni"),
			"COGNI_NODE_URL",
		);
		const expectedRaw = fileNodeUrl || repoSpecOriginFor(nodeSlug);
		const expectedOrigin =
			expectedRaw && isSafeOriginUrl(expectedRaw)
				? new URL(expectedRaw).origin
				: null;
		if (!expectedOrigin || parsedOrigin.origin !== expectedOrigin) {
			console.error(
				`Refusing to send .env.cogni COGNI_NODE_API_KEY to overridden COGNI_NODE_URL origin ${parsedOrigin.origin} (expected ${expectedOrigin ?? "valid paired origin"}). Set COGNI_NODE_API_KEY in the environment for cross-origin audits.`,
			);
			process.exit(2);
		}
	}

	const targetIds = nodeSlug
		? [`${nodeSlug}-agent-orientation`, "cogni-agent-orientation"]
		: ["cogni-agent-orientation"];
	let lastStatus = null;

	for (const id of targetIds) {
		const url = `${parsedOrigin.origin}/api/v1/knowledge/${encodeURIComponent(id)}`;
		let response;
		try {
			response = await fetch(url, {
				method: "GET",
				redirect: "error",
				headers: {
					Authorization: `Bearer ${apiKey}`,
					Accept: "application/json",
				},
				signal: AbortSignal.timeout(LIVE_FETCH_TIMEOUT_MS),
			});
		} catch (err) {
			const reason = err instanceof Error ? err.message : String(err);
			console.error(`Live orientation fetch failed for ${url}: ${reason}`);
			process.exit(2);
		}
		if (response.status === 404) {
			await response.body?.cancel().catch(() => {});
			lastStatus = 404;
			continue;
		}
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			console.error(
				`Live orientation fetch failed for ${url}: HTTP ${response.status}`,
			);
			process.exit(2);
		}
		let body;
		try {
			body = await response.json();
		} catch {
			console.error(
				`Live orientation fetch returned invalid JSON from ${url}.`,
			);
			process.exit(2);
		}
		if (
			!body ||
			typeof body.content !== "string" ||
			body.content.trim().length === 0
		) {
			console.error(
				`Live orientation payload from ${url} is missing non-empty content.`,
			);
			process.exit(2);
		}
		return body.content;
	}

	console.error(
		`Live orientation not found on ${parsedOrigin.origin} (checked ${targetIds.join(", ")}, last HTTP ${String(lastStatus)}).`,
	);
	process.exit(2);
}

function extractExportedStringConstant(source, name) {
	const templateMatch = new RegExp(
		`export const ${name}(?:\\s*:\\s*string)?\\s*=\\s*\`([\\s\\S]*?)\`;`,
	).exec(source);
	if (templateMatch?.[1] !== undefined) return templateMatch[1];
	const quotedMatch = new RegExp(
		`export const ${name}(?:\\s*:\\s*string)?\\s*=\\s*(["'])((?:\\\\.|(?!\\1)[\\s\\S])*)\\1;`,
	).exec(source);
	if (quotedMatch?.[2] !== undefined) {
		const raw = quotedMatch[2];
		try {
			const normalized = raw.replace(/\\(.)|"/g, (match, escaped) => {
				if (match === '"') return '\\"';
				if (escaped === "'") return "'";
				return match;
			});
			return JSON.parse(`"${normalized}"`);
		} catch {
			return raw;
		}
	}
	return null;
}

function extractCogniSystemPrompt(promptsFileText) {
	if (!promptsFileText) return null;
	const prompt = extractExportedStringConstant(
		promptsFileText,
		"COGNI_SYSTEM_PROMPT",
	);
	if (prompt === null) return null;
	const swarmCore = extractExportedStringConstant(
		promptsFileText,
		"SWARM_IDENTITY_CORE",
	);
	if (swarmCore === null) return prompt;
	// biome-ignore lint/suspicious/noTemplateCurlyInString: matches literal interpolation in prompts.ts
	return prompt.replaceAll("${SWARM_IDENTITY_CORE}", () => swarmCore);
}

function inspectRepo(repoRoot, liveOrientation) {
	const nodeSlug = parseRepoSpecName(repoRoot);
	const agentsMd = readTextOrNull(path.join(repoRoot, "AGENTS.md"));
	const codexToml = readTextOrNull(path.join(repoRoot, ".codex/config.toml"));
	const sessionLoader = readTextOrNull(
		path.join(repoRoot, "scripts/agent/session-cognition.sh"),
	);
	const seedFileText = readTextOrNull(
		path.join(repoRoot, "packages/knowledge-base/src/seeds/base.ts"),
	);
	const seedOrientation = extractSeedOrientation(seedFileText);
	const orientationContent = liveOrientation ?? seedOrientation;
	const orientationSource = liveOrientation
		? "live"
		: seedOrientation
			? "seed"
			: "none";

	const rootPkg = readJsonOrNull(path.join(repoRoot, "package.json"));
	const appPkg = readJsonOrNull(path.join(repoRoot, "app/package.json"));
	const { commandCount, hasInlineCommandBloat } = inspectCommands(repoRoot);

	const hasAuditScript = Boolean(
		rootPkg?.scripts && Object.hasOwn(rootPkg.scripts, "audit:agent-alignment"),
	);
	const hasMcpInstaller =
		existsSync(path.join(repoRoot, "scripts/agent/install-node-mcp.sh")) ||
		existsSync(path.join(repoRoot, "scripts/agent/configure-node-mcp.sh"));

	const graphsDir = path.join(repoRoot, "packages/langgraph-graphs/src/graphs");
	const graphFiles = listFilesRecursive(graphsDir);
	const promptFiles = graphFiles
		.filter((file) => /prompts?\.ts$/.test(path.basename(file)))
		.map((file) => ({
			path: path.relative(repoRoot, file),
			content: readTextOrNull(file) ?? "",
		}));

	const cogniPromptsFile = readTextOrNull(
		path.join(graphsDir, "cogni/prompts.ts"),
	);
	const cogniGraphFile = readTextOrNull(path.join(graphsDir, "cogni/graph.ts"));
	const cogniSystemPrompt = extractCogniSystemPrompt(cogniPromptsFile);
	const hasHostClock = Boolean(
		cogniGraphFile?.includes("CogniHostClock") &&
			cogniGraphFile.includes("hostClockPrompt"),
	);
	const hasHubSkillBackend = existsSync(
		path.join(graphsDir, "cogni/skill-backend.ts"),
	);
	const hasWorkPrioritizerPreflight = existsSync(
		path.join(graphsDir, "work-prioritizer/preflight.ts"),
	);
	const hasCoordinatorLazyPreflight = existsSync(
		path.join(graphsDir, "coordinator/guidance.ts"),
	);
	const hasCogniBasePreflight = existsSync(
		path.join(graphsDir, "cogni/preflight.ts"),
	);
	const hasWriteGuards =
		existsSync(path.join(graphsDir, "work-prioritizer/triage-guard.ts")) ||
		existsSync(path.join(graphsDir, "work-closeout/closeout-guard.ts"));
	const hasAlignmentValidator = existsSync(
		path.join(graphsDir, "alignment-checklist.ts"),
	);
	const hasDeadChatPrompt = existsSync(
		path.join(repoRoot, "app/src/features/ai/prompts/chat.prompt.ts"),
	);

	const executorPath = path.join(
		repoRoot,
		"packages/sandbox/src/sandbox-agent-executor.ts",
	);
	const executorContent = readTextOrNull(executorPath);
	const executorPresent = executorContent !== null;
	const shellContent = readTextOrNull(
		path.join(repoRoot, "packages/sandbox/src/sandbox-shell.ts"),
	);
	const hasSandboxPackage = existsSync(
		path.join(repoRoot, "packages/sandbox/src/index.ts"),
	);
	const execText = executorContent ?? "";

	return {
		node: nodeSlug,
		generatedAt: new Date().toISOString(),
		external: {
			agentsMd,
			hooks: {
				claude: existsSync(path.join(repoRoot, ".claude/settings.json")),
				codex: codexToml !== null,
				agy: existsSync(path.join(repoRoot, ".agents/hooks.json")),
				opencode: existsSync(
					path.join(repoRoot, ".opencode/plugin/cogni-cognition.js"),
				),
			},
			codexUnlimitedContext: Boolean(
				codexToml && /additionalContextLimit\s*=\s*0/.test(codexToml),
			),
			sessionLoader,
			orientationContent,
			orientationSource,
			commandCount,
			hasInlineCommandBloat,
			hasMcpInstaller,
			hasAuditScript,
			packages: {
				knowledgeBase:
					existsSync(
						path.join(repoRoot, "packages/knowledge-base/package.json"),
					) ||
					hasDependency(rootPkg, [
						"@cogni-dao/knowledge-base",
						"@cogni/knowledge-base",
					]) ||
					hasDependency(appPkg, [
						"@cogni-dao/knowledge-base",
						"@cogni/knowledge-base",
					]),
				langgraphGraphs:
					existsSync(
						path.join(repoRoot, "packages/langgraph-graphs/package.json"),
					) ||
					hasDependency(rootPkg, [
						"@cogni-dao/langgraph-graphs",
						"@cogni/langgraph-graphs",
					]) ||
					hasDependency(appPkg, [
						"@cogni-dao/langgraph-graphs",
						"@cogni/langgraph-graphs",
					]),
				sandbox:
					hasSandboxPackage ||
					hasDependency(rootPkg, ["@cogni-dao/sandbox", "@cogni/sandbox"]) ||
					hasDependency(appPkg, ["@cogni-dao/sandbox", "@cogni/sandbox"]),
			},
		},
		langgraph: {
			cogniSystemPrompt,
			promptFiles,
			hasHostClock,
			hasHubSkillBackend,
			hasWorkPrioritizerPreflight,
			hasCoordinatorLazyPreflight,
			hasCogniBasePreflight,
			hasWriteGuards,
			hasAlignmentValidator,
			hasDeadChatPrompt,
		},
		sandboxCli: {
			executorPresent,
			executorContent,
			shellContent,
			hasSandboxPackage,
			bootstrapsCognition:
				executorPresent &&
				/COGNI_NODE_API_KEY/.test(execText) &&
				/\/api\/v1\/cognition|cognition-bundle|session-cognition/.test(
					execText,
				),
			bootstrapsMcp: executorPresent && /cogni-node/.test(execText),
			separatesRoles:
				executorPresent &&
				/<(system|developer)>/.test(execText) &&
				!/formatMessagesAsPrompt/.test(execText),
			scrubsSecrets: Boolean(shellContent?.includes("scrubSecrets")),
			skipsPermissions:
				executorPresent &&
				/(?<![\w-])(?:--dangerously-skip-permissions|--dangerously-bypass-approvals-and-sandbox|--yolo)(?![\w-])/.test(
					execText,
				),
			hasIdentityTelemetry:
				executorPresent &&
				/agent_alignment|identity_core|cognition_loaded|orientation_id/i.test(
					execText,
				),
		},
	};
}

async function main() {
	const options = parseArgs(process.argv.slice(2));
	const scorecard = await loadScorecardModule();
	const repoRoot = resolveRepoRoot();
	const nodeSlug = parseRepoSpecName(repoRoot);
	if (nodeSlug && !DNS_LABEL_RE.test(nodeSlug)) {
		console.error(
			`Invalid intent.name slug in .cogni/repo-spec.yaml: expected a valid DNS label.`,
		);
		process.exit(2);
	}
	const liveOrientation = options.live
		? await fetchLiveOrientation(repoRoot, nodeSlug)
		: null;

	const input = inspectRepo(repoRoot, liveOrientation);
	const report = scorecard.evaluateAgentAlignment(input);

	if (options.json) {
		process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
	} else {
		process.stdout.write(scorecard.renderAlignmentScorecardMarkdown(report));
	}

	const belowThreshold = report.overallScore < options.minScore;
	const criticalHit =
		options.failOnCritical && scorecard.hasCriticalAlignmentFailure(report);

	if (belowThreshold || criticalHit) {
		if (belowThreshold) {
			console.error(
				`Alignment gate failed: overallScore ${report.overallScore} < minScore ${options.minScore}.`,
			);
		}
		if (criticalHit) {
			console.error(
				`Alignment gate failed: critical failure detected (${report.criticalFailures.map((f) => `${f.plane}:${f.principleId}`).join(", ")}).`,
			);
		}
		process.exit(1);
	}
}

await main();
