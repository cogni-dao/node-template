// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const PKG_DIR = resolve(dirname(new URL(import.meta.url).pathname), "..");
const REPO_ROOT = resolve(PKG_DIR, "../..");
const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("@cogni-dao/local-dev packed tarball", () => {
	it("packs cleanly, loads under plain Node ESM, and runs `check` on a fixture workspace", async () => {
		const requiredOutputs = [
			join(PKG_DIR, "dist/index.js"),
			join(PKG_DIR, "dist/index.d.ts"),
			join(PKG_DIR, "dist/cli.js"),
		];
		if (requiredOutputs.some((file) => !existsSync(file))) {
			execFileSync(
				"pnpm",
				["--filter", "@cogni-dao/doltgres-admission", "build"],
				{
					cwd: REPO_ROOT,
					stdio: "pipe",
				},
			);
			execFileSync("pnpm", ["build"], { cwd: PKG_DIR, stdio: "pipe" });
			execFileSync(
				"pnpm",
				[
					"exec",
					"tsc",
					"-b",
					"--force",
					"packages/doltgres-admission/tsconfig.json",
					"packages/local-dev/tsconfig.json",
				],
				{ cwd: REPO_ROOT, stdio: "pipe" },
			);
		}

		const packDir = mkdtempSync(join(tmpdir(), "local-dev-pack-"));
		tempDirs.push(packDir);

		execFileSync("npm", ["pack", "--pack-destination", packDir], {
			cwd: PKG_DIR,
			stdio: "pipe",
		});
		const tgz = readdirSync(packDir).find((f) => f.endsWith(".tgz"));
		expect(tgz).toBeTruthy();

		execFileSync("tar", ["xzf", join(packDir, tgz as string), "-C", packDir], {
			stdio: "pipe",
		});
		const unpackedPkg = join(packDir, "package");
		expect(existsSync(join(unpackedPkg, "LICENSE"))).toBe(true);
		expect(existsSync(join(unpackedPkg, "bin/cogni-local-dev.mjs"))).toBe(true);
		expect(existsSync(join(unpackedPkg, "dist/index.js"))).toBe(true);
		expect(existsSync(join(unpackedPkg, "dist/index.d.ts"))).toBe(true);
		expect(existsSync(join(unpackedPkg, "dist/cli.js"))).toBe(true);

		// Mirror publish-packages.yml: supply declared external deps (`esbuild`, `postgres`, `yaml`).
		symlinkSync(
			join(PKG_DIR, "node_modules"),
			join(unpackedPkg, "node_modules"),
			"dir",
		);

		const modUrl = pathToFileURL(join(unpackedPkg, "dist/index.js")).href;
		execFileSync(
			process.execPath,
			["--input-type=module", "-e", `await import(${JSON.stringify(modUrl)});`],
			{
				stdio: "pipe",
			},
		);

		const helpOut = execFileSync(
			process.execPath,
			[join(unpackedPkg, "bin/cogni-local-dev.mjs"), "--help"],
			{
				encoding: "utf8",
			},
		);
		expect(helpOut).toContain("Usage: cogni-local-dev");

		const fixtureDir = mkdtempSync(join(tmpdir(), "local-dev-fixture-"));
		tempDirs.push(fixtureDir);
		mkdirSync(join(fixtureDir, ".cogni"), { recursive: true });
		writeFileSync(
			join(fixtureDir, ".cogni/repo-spec.yaml"),
			'node_id: "b927a9dd-6132-4fc9-a51e-e3cee2568e3c"\nintent:\n  name: node-template\n',
		);
		writeFileSync(
			join(fixtureDir, ".env.local"),
			[
				"TZ=UTC",
				"APP_ENV=production",
				"DEPLOY_ENVIRONMENT=local",
				"PORT=3200",
				"LANGGRAPH_PORT=2025",
				"APP_BASE_URL=http://127.0.0.1:3200",
				"LANGGRAPH_DEV_URL=http://127.0.0.1:2025",
				"DATABASE_URL=postgresql://app_node_template:pw@127.0.0.1:55432/cogni_node_template",
				"DATABASE_SERVICE_URL=postgresql://service_node_template:pw@127.0.0.1:55432/cogni_node_template",
				"DATABASE_MIGRATION_URL=postgresql://migration_node_template:pw@127.0.0.1:55432/cogni_node_template",
				"REDIS_URL=redis://127.0.0.1:6379",
				"TEMPORAL_ADDRESS=127.0.0.1:7233",
				"TEMPORAL_NAMESPACE=cogni-local",
				"SCHEDULER_WORKER_HEALTH_URL=http://127.0.0.1:9001",
				"SCHEDULER_API_TOKEN=11111111111111111111111111111111",
				"AUTH_SECRET=22222222222222222222222222222222",
				"BILLING_INGEST_TOKEN=33333333333333333333333333333333",
				"LITELLM_BASE_URL=http://127.0.0.1:4001",
				"LITELLM_MASTER_KEY=sk-local-valid-key-0123456789abcdef",
			].join("\n"),
		);

		const checkOut = execFileSync(
			process.execPath,
			[join(unpackedPkg, "bin/cogni-local-dev.mjs"), "check"],
			{
				cwd: fixtureDir,
				encoding: "utf8",
			},
		);
		expect(checkOut).toContain(
			"Local node-template (b927a9dd-6132-4fc9-a51e-e3cee2568e3c)",
		);

		const statusOut = JSON.parse(
			execFileSync(
				process.execPath,
				[join(unpackedPkg, "bin/cogni-local-dev.mjs"), "status", "--json"],
				{
					cwd: fixtureDir,
					encoding: "utf8",
				},
			),
		) as { slug: string; active: boolean };
		expect(statusOut.slug).toBe("node-template");
		expect(statusOut.active).toBe(false);

		const downOut = JSON.parse(
			execFileSync(
				process.execPath,
				[join(unpackedPkg, "bin/cogni-local-dev.mjs"), "down", "--json"],
				{
					cwd: fixtureDir,
					encoding: "utf8",
				},
			),
		) as { slug: string; stopped: boolean };
		expect(downOut.slug).toBe("node-template");
		expect(downOut.stopped).toBe(false);
	}, 60_000);
});
