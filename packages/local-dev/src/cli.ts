#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/local-dev/cli`
 * Purpose: Unified `cogni-local-dev` executable dispatching local development commands across every Cogni node.
 * Scope: Dispatches `stack | app | graph | down | status | check | migrate | verify | siwe-login | restore-hub | capture-auth | init`.
 * Invariants: Guarded by direct execution check so accidental ESM imports do not spawn services.
 * Side-effects: IO (delegates to the selected command).
 * Links: local-dev-package-design
 * @public
 */

import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { runCaptureAuthCli } from "./capture-auth";
import { runInitCli } from "./init";
import { runLocalStack } from "./native-stack";
import { runRestoreHubCli } from "./restore-hub";
import { runSiweLoginCli } from "./siwe-login";
import {
	runStackDownCli,
	runStackStatusCli,
	runStackWatchdog,
} from "./stack-state";
import { runVerifyCli } from "./verify";

const HELP_TEXT = `Usage: cogni-local-dev <command> [options]

Commands:
  stack         Validate, build missing packages, start backing infra (Docker Compose default or --backend native) + migrations + Next.js (add --studio for LangGraph Studio)
  app           Build missing packages, migrate, and run Next.js against existing infra (--build to force rebuild, --studio / --no-studio)
  graph         Build missing packages and run LangGraph dev server only (--build to force rebuild)
  down          Cleanly stop active or orphaned local stack processes, Docker infra, and owned Postgres (--all, --volumes, --stop-pg, --json)
  status        Show PID, container, port, and Postgres liveness for this node's local stack (--json, --require-running)
  check         Validate .env.local and .cogni/repo-spec.yaml without starting services
  migrate       Build missing packages and run Postgres (and optional Doltgres) migrations (--build to force rebuild)
  verify        Run read-only HTTP checks against a running local stack (--no-studio to skip Studio probes)
  siwe-login    Mint a NextAuth storageState in .local-auth/ (--pk or --pk-env)
  restore-hub   Restore knowledge, cognition, and graph JSON snapshots into local Doltgres
  capture-auth  Capture Playwright storageState from a CDP-debuggable Chrome tab
  init          Opt-in: generate .env.local for Docker Compose (default) or initialize native Postgres (--backend native)
`;

function parseBackendFlag(
	rest: string[],
): "auto" | "docker" | "native" | undefined {
	const eq = rest.find((arg) => arg.startsWith("--backend="));
	if (eq) {
		const val = eq.slice("--backend=".length).toLowerCase();
		if (val === "docker" || val === "native" || val === "auto") return val;
		throw new Error(
			`Invalid backend "${val}". Expected "docker", "native", or "auto".`,
		);
	}
	const idx = rest.indexOf("--backend");
	if (idx !== -1 && rest[idx + 1]) {
		const val = rest[idx + 1]?.toLowerCase();
		if (val === "docker" || val === "native" || val === "auto") return val;
		throw new Error(
			`Invalid backend "${val}". Expected "docker", "native", or "auto".`,
		);
	}
	return undefined;
}

export async function main(
	argv: string[],
	root = process.cwd(),
): Promise<number> {
	const [command = "stack", ...rest] = argv;
	if (command === "--help" || command === "-h" || command === "help") {
		console.log(HELP_TEXT);
		return 0;
	}
	switch (command) {
		case "stack":
		case "app":
		case "graph":
		case "check":
		case "migrate": {
			const build = rest.includes("--build");
			const backend = parseBackendFlag(rest);
			const hasStudio = rest.includes("--studio");
			const hasNoStudio = rest.includes("--no-studio");
			if (hasStudio && hasNoStudio) {
				throw new Error("Cannot combine --studio and --no-studio");
			}
			const studio = hasStudio ? true : hasNoStudio ? false : undefined;
			return await runLocalStack(root, command, { build, backend, studio });
		}
		case "down":
			return await runStackDownCli(rest, root);
		case "status":
			return await runStackStatusCli(rest, root);
		case "_watchdog": {
			const [statePath] = rest;
			if (!statePath) return 2;
			return await runStackWatchdog(statePath);
		}
		case "verify":
			return await runVerifyCli(rest, root);
		case "siwe-login":
			return await runSiweLoginCli(rest, root);
		case "restore-hub":
			return await runRestoreHubCli(rest, root);
		case "capture-auth":
			return await runCaptureAuthCli(rest, root);
		case "init":
			return await runInitCli(rest, root);
		default:
			console.error(`Unknown command: ${command}\n\n${HELP_TEXT}`);
			return 2;
	}
}

const isMain =
	typeof process.argv[1] === "string" &&
	import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;

if (isMain) {
	process.exitCode = await main(process.argv.slice(2));
}
