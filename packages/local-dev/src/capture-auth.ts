// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/local-dev/capture-auth`
 * Purpose: Capture authed Playwright `storageState` from a running CDP-debuggable Chrome into `.local-auth/<slug>.storageState.json`.
 * Scope: Resolves `@playwright/test` lazily at runtime from the workspace so plain ESM package imports never require Playwright.
 * Invariants: Reads only; never mutates the Chrome profile; writes mode `0600` under `.local-auth/`.
 * Side-effects: IO (CDP connection and `.local-auth/` write).
 * Links: local-dev-package-design, https://cognidao.org/knowledge/candidate-auth-bootstrap
 * @public
 */

import { chmod, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

interface PlaywrightModule {
	chromium: {
		connectOverCDP(url: string): Promise<{
			contexts(): Array<{
				pages(): Array<{ url(): string }>;
				storageState(): Promise<{
					cookies: Array<{ domain: string }>;
					origins: unknown[];
				}>;
			}>;
			close(): Promise<void>;
		}>;
	};
}

async function loadPlaywright(repoRoot: string): Promise<PlaywrightModule> {
	const candidates = [
		process.env.PLAYWRIGHT_DIR,
		path.resolve(repoRoot, "app"),
		repoRoot,
		path.resolve(process.cwd(), "app"),
		process.cwd(),
	].filter((entry): entry is string => Boolean(entry));

	for (const dir of candidates) {
		try {
			const req = createRequire(path.join(dir, "package.json"));
			const entry = req.resolve("@playwright/test");
			const mod = (await import(
				pathToFileURL(entry).href
			)) as Partial<PlaywrightModule> & {
				default?: Partial<PlaywrightModule>;
			};
			const api = mod.chromium ? mod : (mod.default ?? mod);
			if (api.chromium) return api as PlaywrightModule;
		} catch {
			// Try next candidate.
		}
	}
	throw new Error(
		"Could not resolve `@playwright/test` — install workspace deps or set PLAYWRIGHT_DIR=/path/to/dir-with-node_modules",
	);
}

export async function runCaptureAuthCli(
	argv: string[],
	repoRoot = process.cwd(),
): Promise<number> {
	const [slug, targetUrl] = argv;
	if (!slug || !targetUrl) {
		console.error("Usage: cogni-local-dev capture-auth <env-slug> <url>");
		return 1;
	}

	const cdpUrl = process.env.CDP_URL ?? "http://localhost:9222";
	const outDir = path.join(repoRoot, ".local-auth");
	const outFile = path.join(outDir, `${slug}.storageState.json`);

	const { chromium } = await loadPlaywright(repoRoot);
	const browser = await chromium.connectOverCDP(cdpUrl);
	try {
		const contexts = browser.contexts();
		if (contexts.length === 0) {
			console.error(
				`No browser contexts found at ${cdpUrl}. Is Chrome running with --remote-debugging-port=9222?`,
			);
			return 2;
		}

		const targetHost = new URL(targetUrl).host;
		let matchedContext: ReturnType<typeof contexts.at> | undefined;
		let matchedUrl = "";
		for (const ctx of contexts) {
			for (const page of ctx.pages()) {
				try {
					if (new URL(page.url()).host === targetHost) {
						matchedContext = ctx;
						matchedUrl = page.url();
						break;
					}
				} catch {
					// Ignore about:blank / chrome:// pages.
				}
			}
			if (matchedContext) break;
		}

		if (!matchedContext) {
			console.error(
				`No open tab found for host ${targetHost}. Open ${targetUrl} in Chrome, sign in, then retry.`,
			);
			return 3;
		}

		const state = await matchedContext.storageState();
		await mkdir(outDir, { recursive: true, mode: 0o700 });
		await writeFile(outFile, JSON.stringify(state, null, 2), { mode: 0o600 });
		await chmod(outFile, 0o600);

		const cookieDomains = [
			...new Set(state.cookies.map((c) => c.domain)),
		].sort();
		console.log(`Saved storageState -> ${outFile}`);
		console.log(`Tab URL:  ${matchedUrl}`);
		console.log(
			`Cookies:  ${state.cookies.length} across ${cookieDomains.length} domains`,
		);
		return 0;
	} finally {
		await browser.close();
	}
}
