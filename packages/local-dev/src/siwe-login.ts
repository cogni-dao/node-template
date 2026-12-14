// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/local-dev/siwe-login`
 * Purpose: Headless SIWE login — mint an authed NextAuth session and export Playwright `storageState` under `.local-auth/`.
 * Scope: Talks only to `/api/auth/*` endpoints on `<base-url>`. Resolves `viem/accounts` lazily from the workspace.
 * Invariants:
 *   - NO_HARDCODED_PK_ENV: `--pk-env <NAME>` accepts any developer-specified variable and refuses missing env keys.
 *   - SAFE_STORAGE_MODE: `.local-auth/` is `0700` and `storageState.json` is `0600`.
 * Side-effects: IO (HTTP to target env; writes `.local-auth/<slug>.storageState.json`).
 * Links: local-dev-package-design, app/src/auth.ts
 * @public
 */

import { chmod, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

interface ViemAccount {
	address: string;
	signMessage(args: { message: string }): Promise<string>;
}

interface ViemAccountsApi {
	generatePrivateKey(): `0x${string}`;
	privateKeyToAccount(pk: `0x${string}`): ViemAccount;
}

async function loadViemAccounts(repoRoot: string): Promise<ViemAccountsApi> {
	const candidates = [
		process.env.SIWE_VIEM_DIR,
		path.resolve(repoRoot, "app"),
		repoRoot,
		path.resolve(process.cwd(), "app"),
		process.cwd(),
	].filter((entry): entry is string => Boolean(entry));

	for (const dir of candidates) {
		try {
			const req = createRequire(path.join(dir, "package.json"));
			const entry = req.resolve("viem/accounts");
			const mod = (await import(
				pathToFileURL(entry).href
			)) as Partial<ViemAccountsApi> & {
				default?: Partial<ViemAccountsApi>;
			};
			const api = mod.privateKeyToAccount ? mod : (mod.default ?? mod);
			if (api.privateKeyToAccount && api.generatePrivateKey) {
				return api as ViemAccountsApi;
			}
		} catch {
			// Try next candidate.
		}
	}
	throw new Error(
		"Could not resolve `viem` — run from a checkout with app/ deps installed, or set SIWE_VIEM_DIR=/path/to/dir-with-node_modules",
	);
}

function buildSiweMessage(params: {
	domain: string;
	address: string;
	statement: string;
	uri: string;
	chainId: number;
	nonce: string;
	issuedAt: string;
}): string {
	return [
		`${params.domain} wants you to sign in with your Ethereum account:`,
		params.address,
		"",
		params.statement,
		"",
		`URI: ${params.uri}`,
		"Version: 1",
		`Chain ID: ${params.chainId}`,
		`Nonce: ${params.nonce}`,
		`Issued At: ${params.issuedAt}`,
	].join("\n");
}

export async function runSiweLoginCli(
	argv: string[],
	repoRoot = process.cwd(),
): Promise<number> {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			slug: { type: "string" },
			pk: { type: "string" },
			"pk-env": { type: "string" },
			"chain-id": { type: "string" },
		},
	});

	const baseUrl = positionals[0];
	if (!baseUrl) {
		console.error(
			"Usage: cogni-local-dev siwe-login <base-url> [--slug name] [--pk 0x... | --pk-env NAME] [--chain-id 8453]",
		);
		return 1;
	}
	if (values.pk && values["pk-env"]) {
		throw new Error("Choose --pk or --pk-env, not both");
	}

	const base = new URL(baseUrl);
	const origin = base.origin;
	const chainId = Number(values["chain-id"] ?? 8453);
	const slug = values.slug ?? base.hostname.replaceAll(".", "-");

	const envKeyName = values["pk-env"];
	const envKey = envKeyName ? process.env[envKeyName] : undefined;
	if (envKeyName && !envKey) {
		throw new Error(`Missing ${envKeyName}; refusing a throwaway login`);
	}

	const { generatePrivateKey, privateKeyToAccount } =
		await loadViemAccounts(repoRoot);
	const pk = (values.pk ?? envKey ?? generatePrivateKey()) as `0x${string}`;
	if (!values.pk && !envKey) {
		console.log(
			"Generated THROWAWAY key (not persisted anywhere). Fresh empty user.",
		);
	}

	const account = privateKeyToAccount(pk);
	const jar = new Map<
		string,
		{ value: string; attrs: Record<string, string | true> }
	>();

	const absorbSetCookies = (res: Response) => {
		for (const raw of res.headers.getSetCookie()) {
			const [pair, ...attrParts] = raw.split(";");
			if (!pair) continue;
			const eq = pair.indexOf("=");
			if (eq <= 0) continue;
			const name = pair.slice(0, eq).trim();
			const value = pair.slice(eq + 1).trim();
			const attrs: Record<string, string | true> = {};
			for (const p of attrParts) {
				const [k, ...v] = p.trim().split("=");
				if (k) attrs[k.toLowerCase()] = v.length ? v.join("=") : true;
			}
			if (value === "" || attrs["max-age"] === "0") jar.delete(name);
			else jar.set(name, { value, attrs });
		}
	};

	const cookieHeader = () =>
		[...jar.entries()].map(([name, c]) => `${name}=${c.value}`).join("; ");

	const csrfRes = await fetch(`${origin}/api/auth/csrf`, {
		headers: { accept: "application/json" },
	});
	absorbSetCookies(csrfRes);
	if (!csrfRes.ok) {
		throw new Error(
			`GET /api/auth/csrf -> ${csrfRes.status}: ${await csrfRes.text()}`,
		);
	}
	const { csrfToken } = (await csrfRes.json()) as { csrfToken?: string };
	if (!csrfToken) throw new Error("No csrfToken in /api/auth/csrf response");

	const message = buildSiweMessage({
		domain: base.host,
		address: account.address,
		statement: "Sign in with Ethereum",
		uri: origin,
		chainId,
		nonce: csrfToken,
		issuedAt: new Date().toISOString(),
	});
	const signature = await account.signMessage({ message });

	const body = new URLSearchParams({
		message,
		signature,
		csrfToken,
		callbackUrl: `${origin}/`,
		json: "true",
	});
	const loginRes = await fetch(`${origin}/api/auth/callback/credentials`, {
		method: "POST",
		redirect: "manual",
		headers: {
			"content-type": "application/x-www-form-urlencoded",
			cookie: cookieHeader(),
		},
		body: body.toString(),
	});
	absorbSetCookies(loginRes);

	const sessionCookieName = [...jar.keys()].find(
		(k) =>
			k.endsWith("authjs.session-token") ||
			k.endsWith("next-auth.session-token"),
	);
	if (!sessionCookieName) {
		throw new Error(
			`SIWE login did not yield a session cookie (HTTP ${loginRes.status}). Check domain=${base.host}, chainId=${chainId}.`,
		);
	}

	const sessRes = await fetch(`${origin}/api/auth/session`, {
		headers: { cookie: cookieHeader(), accept: "application/json" },
	});
	const session = (await sessRes.json()) as {
		user?: { id?: string; walletAddress?: string };
	};
	if (!session?.user?.id) {
		throw new Error(
			`/api/auth/session returned empty after login: ${JSON.stringify(session)}`,
		);
	}

	const isHttps = base.protocol === "https:";
	const cookies = [...jar.entries()].map(([name, c]) => ({
		name,
		value: c.value,
		domain: base.hostname,
		path: typeof c.attrs.path === "string" ? c.attrs.path : "/",
		expires: -1,
		httpOnly: Boolean(c.attrs.httponly),
		secure: isHttps || Boolean(c.attrs.secure),
		sameSite: "Lax",
	}));

	const outDir = path.join(repoRoot, ".local-auth");
	const outFile = path.join(outDir, `${slug}.storageState.json`);
	await mkdir(outDir, { recursive: true, mode: 0o700 });
	await writeFile(outFile, JSON.stringify({ cookies, origins: [] }, null, 2), {
		mode: 0o600,
	});
	await chmod(outFile, 0o600);

	console.log(`Saved:    ${outFile}`);
	console.log(`Address:  ${account.address}`);
	console.log(`User ID:  ${session.user.id}`);
	console.log(`Session:  ${sessionCookieName}`);
	return 0;
}
