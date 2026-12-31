// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
//
// Hermetic tests for scripts/agent/cogni-mcp-bridge.mjs and
// scripts/agent/install-node-mcp.sh. Run with:
//   node --test scripts/ci/tests/cogni-mcp-bridge.test.mjs

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const BRIDGE_SCRIPT = path.join(
	REPO_ROOT,
	"scripts/agent/cogni-mcp-bridge.mjs",
);
const INSTALL_SCRIPT = path.join(
	REPO_ROOT,
	"scripts/agent/install-node-mcp.sh",
);

function mkTempDir(prefix) {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeRepoFixture(dir, slug = "demo") {
	fs.mkdirSync(path.join(dir, ".cogni"), { recursive: true });
	fs.writeFileSync(
		path.join(dir, ".cogni/repo-spec.yaml"),
		`schema_version: "0.1.4"\nintent:\n  name: ${slug}\n`,
	);
}

function cleanEnv(overrides = {}) {
	const env = { ...process.env };
	for (const k of [
		"CONDUCTOR_WORKSPACE_PATH",
		"CONDUCTOR_ROOT_PATH",
		"COGNI_MCP_TARGET",
		"COGNI_MCP_URL",
		"COGNI_NODE_API_KEY",
		"COGNI_CANDIDATE_NODE_API_KEY",
		"COGNI_NODE_API_KEY_LOCAL",
		"PORT",
	]) {
		delete env[k];
	}
	return { ...env, ...overrides };
}

function runBridgeWarm({ cwd, env }) {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [BRIDGE_SCRIPT, "--warm"], {
			cwd,
			env: cleanEnv(env),
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk.toString("utf8");
		});
		child.on("error", reject);
		child.on("close", (code) => resolve({ code, stdout, stderr }));
	});
}

function sendRpcLines(lines, { cwd, env }) {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [BRIDGE_SCRIPT], {
			cwd,
			env: cleanEnv(env),
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk.toString("utf8");
		});
		child.on("error", reject);
		child.on("close", (code) => {
			const messages = stdout
				.split(/\r?\n/)
				.filter(Boolean)
				.map((line) => JSON.parse(line));
			resolve({ code, messages, stderr });
		});
		for (const msg of lines) {
			child.stdin.write(`${JSON.stringify(msg)}\n`);
		}
		child.stdin.end();
	});
}

async function startMockMcpServer(handler, host = "127.0.0.1") {
	const requests = [];
	const server = http.createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk.toString("utf8");
		const parsed = body ? JSON.parse(body) : null;
		requests.push({ auth: req.headers.authorization || "", body: parsed });
		await handler(parsed, req, res);
	});
	await new Promise((resolve) => server.listen(0, host, resolve));
	const { port } = server.address();
	const formattedHost = host.includes(":") ? `[${host}]` : host;
	return {
		url: `http://${formattedHost}:${port}/api/v1/mcp`,
		port,
		requests,
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}

test("inert mode outside Cogni repo returns 0 tools with no network", async () => {
	const tmp = mkTempDir("cogni-mcp-inert-");
	const cogniHome = mkTempDir("cogni-home-inert-");
	try {
		const { code, messages } = await sendRpcLines(
			[
				{
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: { protocolVersion: "2025-11-25" },
				},
				{ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
				{ jsonrpc: "2.0", id: 3, method: "ping", params: {} },
				{
					jsonrpc: "2.0",
					id: 4,
					method: "tools/call",
					params: { name: "node_whoami" },
				},
			],
			{
				cwd: tmp,
				env: {
					COGNI_HOME: cogniHome,
					COGNI_MCP_URL: "http://127.0.0.1:1/unreachable",
				},
			},
		);
		assert.equal(code, 0);
		assert.equal(
			messages.find((m) => m.id === 1).result.serverInfo.name,
			"cogni-node-inactive",
		);
		assert.deepEqual(messages.find((m) => m.id === 2).result.tools, []);
		assert.deepEqual(messages.find((m) => m.id === 3).result, {});
		assert.equal(messages.find((m) => m.id === 4).error.code, -32601);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
		fs.rmSync(cogniHome, { recursive: true, force: true });
	}
});

test("rejects malicious slug, invalid PORT, embedded credentials, and non-HTTPS remote URLs", async () => {
	const tmp = mkTempDir("cogni-mcp-sec-");
	const cogniHome = mkTempDir("cogni-home-sec-");
	try {
		// Malicious slug
		writeRepoFixture(tmp, "evil.example/#");
		fs.writeFileSync(
			path.join(tmp, ".env.cogni"),
			"COGNI_NODE_API_KEY=secret-1\n",
			{
				mode: 0o600,
			},
		);
		const badSlug = await sendRpcLines(
			[{ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }],
			{ cwd: tmp, env: { COGNI_HOME: cogniHome } },
		);
		assert.deepEqual(badSlug.messages[0].result.tools, []);
		assert.match(badSlug.stderr, /refusing invalid or unsafe/);

		// Invalid PORT
		writeRepoFixture(tmp, "demo");
		fs.writeFileSync(
			path.join(tmp, ".env.cogni"),
			"COGNI_NODE_API_KEY_LOCAL=secret-2\n",
			{
				mode: 0o600,
			},
		);
		const badPort = await sendRpcLines(
			[{ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }],
			{
				cwd: tmp,
				env: {
					COGNI_HOME: cogniHome,
					COGNI_MCP_TARGET: "local",
					PORT: "3200@evil",
				},
			},
		);
		assert.deepEqual(badPort.messages[0].result.tools, []);
		assert.match(badPort.stderr, /refusing invalid or unsafe/);

		// Embedded URL credentials and plain HTTP remote URL
		for (const url of [
			"https://user:pass@example.com/api/v1/mcp",
			"http://example.com/api/v1/mcp",
		]) {
			const res = await sendRpcLines(
				[{ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }],
				{
					cwd: tmp,
					env: {
						COGNI_HOME: cogniHome,
						COGNI_MCP_URL: url,
						COGNI_NODE_API_KEY: "k",
					},
				},
			);
			assert.deepEqual(res.messages[0].result.tools, []);
		}
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
		fs.rmSync(cogniHome, { recursive: true, force: true });
	}
});

test("live proxy forwards Bearer auth, supports SSE, SWR stale refresh, caches non-secret metadata, and invalidates on -32601", async () => {
	const tmp = mkTempDir("cogni-mcp-live-");
	const cogniHome = mkTempDir("cogni-home-live-");
	const secretKey = "test-secret-key-do-not-cache-9911";
	let returnMethodNotFound = false;
	let serverVersion = "1.0.0";
	let useSse = false;

	const mock = await startMockMcpServer((msg, req, res) => {
		if (req.headers.authorization !== `Bearer ${secretKey}`) {
			res.writeHead(401, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "unauthorized" }));
			return;
		}
		if (msg.method === "initialize") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						protocolVersion: "2025-11-25",
						capabilities: { tools: {} },
						serverInfo: { name: "mock-hub", version: serverVersion },
					},
				}),
			);
		} else if (msg.method === "tools/list") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						tools: [{ name: "node_whoami", inputSchema: { type: "object" } }],
					},
				}),
			);
		} else if (msg.method === "tools/call") {
			const payload = returnMethodNotFound
				? {
						jsonrpc: "2.0",
						id: msg.id,
						error: { code: -32601, message: "Tool not found" },
					}
				: {
						jsonrpc: "2.0",
						id: msg.id,
						result: { content: [{ type: "text", text: "ok-live" }] },
					};
			if (useSse) {
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.end(
					`event: message\ndata: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`,
				);
			} else {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify(payload));
			}
		}
	});

	try {
		writeRepoFixture(tmp, "demo");
		fs.writeFileSync(
			path.join(tmp, ".env.cogni"),
			`COGNI_NODE_API_KEY=${secretKey}\n`,
			{
				mode: 0o600,
			},
		);

		const warmRes = await runBridgeWarm({
			cwd: tmp,
			env: { COGNI_HOME: cogniHome, COGNI_MCP_URL: mock.url },
		});
		assert.equal(warmRes.code, 0, warmRes.stdout + warmRes.stderr);
		assert.match(warmRes.stdout, /warm ok:.*tools=1/);

		const cacheDir = path.join(cogniHome, "cache");
		const cacheFiles = fs.readdirSync(cacheDir);
		assert.equal(cacheFiles.length, 1);
		const cacheFile = path.join(cacheDir, cacheFiles[0]);
		assert.equal(fs.statSync(cacheDir).mode & 0o777, 0o700);
		assert.equal(fs.statSync(cacheFile).mode & 0o777, 0o600);
		assert.equal(fs.readFileSync(cacheFile, "utf8").includes(secretKey), false);

		// Cache hit for initialize + tools/list; live SSE for tools/call
		useSse = true;
		const countBefore = mock.requests.length;
		const hit = await sendRpcLines(
			[
				{
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: { protocolVersion: "2025-11-25" },
				},
				{ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
				{
					jsonrpc: "2.0",
					id: 3,
					method: "tools/call",
					params: { name: "node_whoami" },
				},
			],
			{ cwd: tmp, env: { COGNI_HOME: cogniHome, COGNI_MCP_URL: mock.url } },
		);
		assert.equal(hit.code, 0);
		assert.equal(
			hit.messages.find((m) => m.id === 1).result.serverInfo.name,
			"mock-hub",
		);
		assert.equal(hit.messages.find((m) => m.id === 2).result.tools.length, 1);
		assert.equal(
			hit.messages.find((m) => m.id === 3).result.content[0].text,
			"ok-live",
		);
		assert.equal(mock.requests.length - countBefore, 1);
		assert.equal(mock.requests.at(-1).body.method, "tools/call");

		// Stale cache triggers background SWR refresh awaited before exit
		const stale = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
		stale.cachedAt = Date.now() - 10 * 60 * 1000;
		fs.writeFileSync(cacheFile, JSON.stringify(stale), { mode: 0o600 });
		serverVersion = "2.0.0";
		const swr = await sendRpcLines(
			[
				{
					jsonrpc: "2.0",
					id: 5,
					method: "initialize",
					params: { protocolVersion: "2025-11-25" },
				},
			],
			{ cwd: tmp, env: { COGNI_HOME: cogniHome, COGNI_MCP_URL: mock.url } },
		);
		assert.equal(swr.messages[0].result.serverInfo.version, "1.0.0");
		const refreshed = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
		assert.equal(refreshed.initializeResult.serverInfo.version, "2.0.0");

		// -32601 invalidates cache
		useSse = false;
		returnMethodNotFound = true;
		const inv = await sendRpcLines(
			[
				{
					jsonrpc: "2.0",
					id: 9,
					method: "tools/call",
					params: { name: "removed_tool" },
				},
			],
			{ cwd: tmp, env: { COGNI_HOME: cogniHome, COGNI_MCP_URL: mock.url } },
		);
		assert.equal(inv.messages[0].error.code, -32601);
		assert.equal(fs.existsSync(cacheFile), false);

		// HTTP 401 returns error without leaking the bearer key
		const bad = await sendRpcLines(
			[
				{
					jsonrpc: "2.0",
					id: 10,
					method: "tools/call",
					params: { name: "node_whoami" },
				},
			],
			{
				cwd: tmp,
				env: {
					COGNI_HOME: cogniHome,
					COGNI_MCP_URL: mock.url,
					COGNI_NODE_API_KEY: "wrong-secret-xyz",
				},
			},
		);
		assert.equal(bad.messages[0].error.code, -32000);
		assert.match(bad.messages[0].error.message, /HTTP 401/);
		assert.equal(
			bad.messages[0].error.message.includes("wrong-secret-xyz"),
			false,
		);
	} finally {
		await mock.close();
		fs.rmSync(tmp, { recursive: true, force: true });
		fs.rmSync(cogniHome, { recursive: true, force: true });
	}
});

test("IPv6 loopback [::1] URL is allowed and CONDUCTOR_WORKSPACE_PATH resolves git-common-dir .env.cogni when cwd=/", async () => {
	const mainRepo = mkTempDir("cogni-mcp-main-");
	const wtDir = path.join(mkTempDir("cogni-mcp-wt-"), "wt");
	const cogniHome = mkTempDir("cogni-home-wt-");
	const secretKey = "wt-common-key-4422";

	let mock;
	try {
		mock = await startMockMcpServer((msg, req, res) => {
			assert.equal(req.headers.authorization, `Bearer ${secretKey}`);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						tools: [{ name: "node_whoami", inputSchema: { type: "object" } }],
					},
				}),
			);
		}, "::1");
	} catch {
		// Skip only IPv6 bind if host kernel disables ::1
		mock = await startMockMcpServer((msg, req, res) => {
			assert.equal(req.headers.authorization, `Bearer ${secretKey}`);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						tools: [{ name: "node_whoami", inputSchema: { type: "object" } }],
					},
				}),
			);
		}, "127.0.0.1");
	}

	try {
		execFileSync("git", ["init", "-q", mainRepo]);
		execFileSync("git", [
			"-C",
			mainRepo,
			"config",
			"user.email",
			"test@example.com",
		]);
		execFileSync("git", ["-C", mainRepo, "config", "user.name", "Test"]);
		writeRepoFixture(mainRepo, "demo");
		execFileSync("git", ["-C", mainRepo, "add", "."]);
		execFileSync("git", ["-C", mainRepo, "commit", "-q", "-m", "init"]);
		fs.writeFileSync(
			path.join(mainRepo, ".env.cogni"),
			`COGNI_NODE_API_KEY=${secretKey}\n`,
			{
				mode: 0o600,
			},
		);
		execFileSync("git", [
			"-C",
			mainRepo,
			"worktree",
			"add",
			"-q",
			"-b",
			"wt",
			wtDir,
		]);

		const res = await sendRpcLines(
			[{ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }],
			{
				cwd: "/",
				env: {
					COGNI_HOME: cogniHome,
					COGNI_MCP_URL: mock.url,
					CONDUCTOR_WORKSPACE_PATH: wtDir,
				},
			},
		);
		assert.equal(res.code, 0);
		assert.equal(res.messages[0].result.tools[0].name, "node_whoami");
	} finally {
		await mock.close();
		try {
			execFileSync("git", [
				"-C",
				mainRepo,
				"worktree",
				"remove",
				"--force",
				wtDir,
			]);
		} catch {}
		fs.rmSync(mainRepo, { recursive: true, force: true });
		fs.rmSync(path.dirname(wtDir), { recursive: true, force: true });
		fs.rmSync(cogniHome, { recursive: true, force: true });
	}
});

test("install-node-mcp.sh is idempotent, dedups unmarked TOML tables, handles failed --warm, and cleans legacy plugin files", () => {
	const tmp = mkTempDir("cogni-install-");
	const cogniHome = path.join(tmp, ".cogni");
	const geminiHome = path.join(tmp, ".gemini");
	const codexHome = path.join(tmp, ".codex");
	const claudeConfig = path.join(tmp, ".claude.json");
	const fakeRepo = path.join(tmp, "repo");

	try {
		fs.mkdirSync(path.join(geminiHome, "config"), { recursive: true });
		fs.mkdirSync(
			path.join(geminiHome, "antigravity-cli/mcp/cogni-node_cogni-node"),
			{
				recursive: true,
			},
		);
		fs.mkdirSync(codexHome, { recursive: true });
		fs.mkdirSync(path.join(fakeRepo, ".agents/plugins/cogni-node"), {
			recursive: true,
		});
		fs.writeFileSync(
			path.join(fakeRepo, ".agents/plugins/cogni-node/mcp_config.json"),
			"{}",
		);
		writeRepoFixture(fakeRepo, "demo");
		fs.writeFileSync(
			path.join(fakeRepo, ".env.cogni"),
			"COGNI_NODE_API_KEY=dummy\n",
			{
				mode: 0o600,
			},
		);

		fs.writeFileSync(
			path.join(geminiHome, "config/mcp_config.json"),
			JSON.stringify(
				{ mcpServers: { other: { command: "echo", args: ["ok"] } } },
				null,
				2,
			),
		);
		fs.writeFileSync(
			claudeConfig,
			JSON.stringify(
				{ mcpServers: { other: { type: "stdio", command: "echo" } } },
				null,
				2,
			),
		);
		// Include a pre-existing unmarked [mcp_servers."cogni-node"] table, stray marker,
		// [[hooks.SessionStart]] array table, and a commented [mcp_servers.other] header.
		fs.writeFileSync(
			path.join(codexHome, "config.toml"),
			'# BEGIN COGNI CODEX MCP\n[mcp_servers."cogni-node"]\ncommand = "old"\n\n[[hooks.SessionStart]]\nmatcher = "startup"\n\n[mcp_servers.other] # keep me\ncommand = "echo"\nargs = ["hi"]\n',
		);

		const env = cleanEnv({
			COGNI_HOME: cogniHome,
			GEMINI_HOME: geminiHome,
			CODEX_HOME: codexHome,
			CLAUDE_CONFIG_PATH: claudeConfig,
			COGNI_MCP_URL: "http://127.0.0.1:1/unreachable",
		});

		// Run twice; non-fatal --warm failure must still exit 0
		execFileSync("bash", [INSTALL_SCRIPT], { cwd: fakeRepo, env });
		execFileSync("bash", [INSTALL_SCRIPT], { cwd: fakeRepo, env });

		const bridgePath = path.join(cogniHome, "bin/cogni-mcp-bridge.mjs");
		assert.equal(fs.existsSync(bridgePath), true);
		assert.equal(fs.statSync(bridgePath).mode & 0o777, 0o755);

		const agy = JSON.parse(
			fs.readFileSync(path.join(geminiHome, "config/mcp_config.json"), "utf8"),
		);
		assert.deepEqual(agy.mcpServers.other, { command: "echo", args: ["ok"] });
		assert.deepEqual(agy.mcpServers["cogni-node"], {
			command: "node",
			args: [bridgePath],
		});

		const claude = JSON.parse(fs.readFileSync(claudeConfig, "utf8"));
		assert.deepEqual(claude.mcpServers.other, {
			type: "stdio",
			command: "echo",
		});
		assert.deepEqual(claude.mcpServers["cogni-node"], {
			type: "stdio",
			command: "node",
			args: [bridgePath],
		});

		const codexToml = fs.readFileSync(
			path.join(codexHome, "config.toml"),
			"utf8",
		);
		assert.equal((codexToml.match(/# BEGIN COGNI CODEX MCP/g) || []).length, 1);
		assert.equal(
			(codexToml.match(/\[mcp_servers\.cogni-node\]/g) || []).length,
			1,
		);
		assert.match(codexToml, /\[\[hooks\.SessionStart\]\]/);
		assert.match(codexToml, /\[mcp_servers\.other\] # keep me/);
		assert.equal(codexToml.includes('command = "old"'), false);
		assert.equal(
			fs.existsSync(
				path.join(geminiHome, "antigravity-cli/mcp/cogni-node_cogni-node"),
			),
			false,
		);
		assert.equal(
			fs.existsSync(
				path.join(fakeRepo, ".agents/plugins/cogni-node/mcp_config.json"),
			),
			false,
		);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("live proxy avoids head-of-line blocking when an earlier tools/call stalls", async () => {
	const tmp = mkTempDir("cogni-mcp-hol-");
	const cogniHome = mkTempDir("cogni-home-hol-");
	let releaseFirst = null;
	const firstArrived = new Promise((resolve) => {
		releaseFirst = resolve;
	});
	const completionOrder = [];

	const mock = await startMockMcpServer(async (msg, _req, res) => {
		if (msg.id === 1) {
			await firstArrived;
			completionOrder.push(1);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					result: { content: [{ type: "text", text: "slow-released" }] },
				}),
			);
			return;
		}
		completionOrder.push(msg.id);
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({
				jsonrpc: "2.0",
				id: msg.id,
				result: { content: [{ type: "text", text: "fast-done" }] },
			}),
		);
		releaseFirst();
	});

	try {
		writeRepoFixture(tmp, "demo");
		fs.writeFileSync(
			path.join(tmp, ".env.cogni"),
			"COGNI_NODE_API_KEY=hol-secret-1\n",
			{ mode: 0o600 },
		);

		const res = await sendRpcLines(
			[
				{
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "slow_tool" },
				},
				{
					jsonrpc: "2.0",
					id: 2,
					method: "tools/call",
					params: { name: "fast_tool" },
				},
			],
			{ cwd: tmp, env: { COGNI_HOME: cogniHome, COGNI_MCP_URL: mock.url } },
		);
		assert.equal(res.code, 0, res.stderr);
		assert.deepEqual(completionOrder, [2, 1]);
		assert.equal(
			res.messages.find((m) => m.id === 2).result.content[0].text,
			"fast-done",
		);
		assert.equal(
			res.messages.find((m) => m.id === 1).result.content[0].text,
			"slow-released",
		);
	} finally {
		releaseFirst?.();
		await mock.close();
		fs.rmSync(tmp, { recursive: true, force: true });
		fs.rmSync(cogniHome, { recursive: true, force: true });
	}
});

test("live proxy caps concurrent upstream tools/call requests at 6 and drains all 10 cleanly", async () => {
	const tmp = mkTempDir("cogni-mcp-cap-");
	const cogniHome = mkTempDir("cogni-home-cap-");
	let inFlight = 0;
	let maxInFlight = 0;
	const pending = [];
	let allSixReached = false;
	let saturatedResolve = null;
	const saturated = new Promise((resolve) => {
		saturatedResolve = resolve;
	});
	let released = false;

	const mock = await startMockMcpServer(async (msg, _req, res) => {
		if (msg.method === "initialize") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						protocolVersion: "2025-11-25",
						capabilities: { tools: {} },
						serverInfo: { name: "mock-hub", version: "1.0.0" },
					},
				}),
			);
			return;
		}
		if (msg.method === "tools/list") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						tools: [{ name: "node_whoami", inputSchema: { type: "object" } }],
					},
				}),
			);
			return;
		}
		inFlight += 1;
		maxInFlight = Math.max(maxInFlight, inFlight);
		if (!released) {
			await new Promise((resolve) => {
				pending.push(resolve);
				if (pending.length === 6 && !allSixReached) {
					allSixReached = true;
					saturatedResolve();
				}
			});
		}
		inFlight -= 1;
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({
				jsonrpc: "2.0",
				id: msg.id,
				result: { content: [{ type: "text", text: `ok-${msg.id}` }] },
			}),
		);
	});

	let child = null;
	let raceTimer = null;
	try {
		writeRepoFixture(tmp, "demo");
		fs.writeFileSync(
			path.join(tmp, ".env.cogni"),
			"COGNI_NODE_API_KEY=cap-secret-1\n",
			{ mode: 0o600 },
		);

		const warmRes = await runBridgeWarm({
			cwd: tmp,
			env: { COGNI_HOME: cogniHome, COGNI_MCP_URL: mock.url },
		});
		assert.equal(warmRes.code, 0, warmRes.stdout + warmRes.stderr);

		child = spawn(process.execPath, [BRIDGE_SCRIPT], {
			cwd: tmp,
			env: cleanEnv({ COGNI_HOME: cogniHome, COGNI_MCP_URL: mock.url }),
			stdio: ["pipe", "pipe", "pipe"],
		});
		const messages = [];
		let stderr = "";
		let buffer = "";
		let sentinelResolve = null;
		const sentinelReceived = new Promise((resolve) => {
			sentinelResolve = resolve;
		});
		const closed = new Promise((resolve, reject) => {
			child.on("error", reject);
			child.on("close", (code) => resolve(code));
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk.toString("utf8");
		});
		child.stdout.on("data", (chunk) => {
			buffer += chunk.toString("utf8");
			const lines = buffer.split(/\r?\n/);
			buffer = lines.pop() ?? "";
			for (const line of lines) {
				if (!line) continue;
				const parsed = JSON.parse(line);
				messages.push(parsed);
				if (parsed.id === 999) sentinelResolve(parsed);
			}
		});

		for (let i = 1; i <= 10; i += 1) {
			child.stdin.write(
				`${JSON.stringify({
					jsonrpc: "2.0",
					id: i,
					method: "tools/call",
					params: { name: "node_whoami" },
				})}\n`,
			);
		}
		await saturated;
		// Send a cached tools/list sentinel after all 10 calls; its reply proves
		// stdin already processed every line while only 6 upstream calls entered.
		child.stdin.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: 999,
				method: "tools/list",
				params: {},
			})}\n`,
		);
		await Promise.race([
			sentinelReceived,
			new Promise((_, reject) => {
				raceTimer = setTimeout(
					() => reject(new Error("cached sentinel blocked behind upstream")),
					5000,
				);
				raceTimer.unref?.();
			}),
		]);
		clearTimeout(raceTimer);
		raceTimer = null;
		assert.equal(allSixReached, true);
		assert.equal(maxInFlight, 6);
		assert.equal(pending.length, 6);

		released = true;
		while (pending.length > 0) pending.shift()();
		child.stdin.end();
		const code = await closed;
		assert.equal(code, 0, stderr);
		const toolReplies = messages.filter((m) => m.id >= 1 && m.id <= 10);
		assert.equal(toolReplies.length, 10);
		for (let i = 1; i <= 10; i += 1) {
			assert.equal(
				toolReplies.find((m) => m.id === i).result.content[0].text,
				`ok-${i}`,
			);
		}
	} finally {
		if (raceTimer) clearTimeout(raceTimer);
		released = true;
		while (pending.length > 0) pending.shift()();
		if (child && child.exitCode === null && child.signalCode === null) {
			child.kill("SIGKILL");
		}
		await mock.close();
		fs.rmSync(tmp, { recursive: true, force: true });
		fs.rmSync(cogniHome, { recursive: true, force: true });
	}
});

test("cached tools/list responds immediately while all 6 upstream slots are saturated", async () => {
	const tmp = mkTempDir("cogni-mcp-fastpath-");
	const cogniHome = mkTempDir("cogni-home-fastpath-");
	let releaseAll = null;
	const hold = new Promise((resolve) => {
		releaseAll = resolve;
	});
	let saturatedResolve = null;
	const saturated = new Promise((resolve) => {
		saturatedResolve = resolve;
	});
	let activeToolsCalls = 0;

	const mock = await startMockMcpServer(async (msg, _req, res) => {
		if (msg.method === "initialize") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						protocolVersion: "2025-11-25",
						capabilities: { tools: {} },
						serverInfo: { name: "mock-hub", version: "1.0.0" },
					},
				}),
			);
			return;
		}
		if (msg.method === "tools/list") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						tools: [{ name: "node_whoami", inputSchema: { type: "object" } }],
					},
				}),
			);
			return;
		}
		activeToolsCalls += 1;
		if (activeToolsCalls === 6) saturatedResolve();
		await hold;
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({
				jsonrpc: "2.0",
				id: msg.id,
				result: { content: [{ type: "text", text: `done-${msg.id}` }] },
			}),
		);
	});

	let child = null;
	let raceTimer = null;
	try {
		writeRepoFixture(tmp, "demo");
		fs.writeFileSync(
			path.join(tmp, ".env.cogni"),
			"COGNI_NODE_API_KEY=fastpath-secret-1\n",
			{ mode: 0o600 },
		);

		const warmRes = await runBridgeWarm({
			cwd: tmp,
			env: { COGNI_HOME: cogniHome, COGNI_MCP_URL: mock.url },
		});
		assert.equal(warmRes.code, 0, warmRes.stdout + warmRes.stderr);

		child = spawn(process.execPath, [BRIDGE_SCRIPT], {
			cwd: tmp,
			env: cleanEnv({ COGNI_HOME: cogniHome, COGNI_MCP_URL: mock.url }),
			stdio: ["pipe", "pipe", "pipe"],
		});
		const received = [];
		let buffer = "";
		let listReceivedResolve = null;
		const listReceived = new Promise((resolve) => {
			listReceivedResolve = resolve;
		});
		const closed = new Promise((resolve, reject) => {
			child.on("error", reject);
			child.on("close", (code) => resolve(code));
		});
		child.stdout.on("data", (chunk) => {
			buffer += chunk.toString("utf8");
			const lines = buffer.split(/\r?\n/);
			buffer = lines.pop() ?? "";
			for (const line of lines) {
				if (!line) continue;
				const parsed = JSON.parse(line);
				received.push(parsed);
				if (parsed.id === 99) listReceivedResolve(parsed);
			}
		});

		for (let i = 1; i <= 6; i += 1) {
			child.stdin.write(
				`${JSON.stringify({
					jsonrpc: "2.0",
					id: i,
					method: "tools/call",
					params: { name: "slow_tool" },
				})}\n`,
			);
		}
		await saturated;
		assert.equal(received.length, 0);

		child.stdin.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: 99,
				method: "tools/list",
				params: {},
			})}\n`,
		);
		let listReply;
		try {
			listReply = await Promise.race([
				listReceived,
				new Promise((_, reject) => {
					raceTimer = setTimeout(
						() =>
							reject(new Error("cached tools/list blocked behind upstream")),
						5000,
					);
					raceTimer.unref?.();
				}),
			]);
		} finally {
			if (raceTimer) {
				clearTimeout(raceTimer);
				raceTimer = null;
			}
		}
		assert.equal(listReply.result.tools[0].name, "node_whoami");
		// None of the 6 upstream calls have finished yet.
		assert.equal(received.filter((m) => m.id >= 1 && m.id <= 6).length, 0);

		releaseAll();
		child.stdin.end();
		const code = await closed;
		assert.equal(code, 0);
		assert.equal(received.length, 7);
	} finally {
		if (raceTimer) clearTimeout(raceTimer);
		releaseAll?.();
		if (child && child.exitCode === null && child.signalCode === null) {
			child.kill("SIGKILL");
		}
		await mock.close();
		fs.rmSync(tmp, { recursive: true, force: true });
		fs.rmSync(cogniHome, { recursive: true, force: true });
	}
});

test("concurrent upstream error isolation handles HTTP 500, dropped socket, -32601 cache invalidation, and healthy siblings without leaking secrets", async () => {
	const tmp = mkTempDir("cogni-mcp-iso-");
	const cogniHome = mkTempDir("cogni-home-iso-");
	const secretKey = "iso-secret-do-not-leak-7788";

	const mock = await startMockMcpServer((msg, req, res) => {
		if (msg.method === "initialize") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						protocolVersion: "2025-11-25",
						capabilities: { tools: {} },
						serverInfo: { name: "mock-hub", version: "1.0.0" },
					},
				}),
			);
			return;
		}
		if (msg.method === "tools/list") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						tools: [{ name: "node_whoami", inputSchema: { type: "object" } }],
					},
				}),
			);
			return;
		}
		const toolName = msg.params?.name;
		if (toolName === "http_500") {
			res.writeHead(500, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: `internal ${secretKey}` }));
			return;
		}
		if (toolName === "drop_socket") {
			req.socket.destroy();
			return;
		}
		if (toolName === "missing_tool") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					error: { code: -32601, message: "Tool not found" },
				}),
			);
			return;
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({
				jsonrpc: "2.0",
				id: msg.id,
				result: { content: [{ type: "text", text: `healthy-${msg.id}` }] },
			}),
		);
	});

	try {
		writeRepoFixture(tmp, "demo");
		fs.writeFileSync(
			path.join(tmp, ".env.cogni"),
			`COGNI_NODE_API_KEY=${secretKey}\n`,
			{ mode: 0o600 },
		);

		const warmRes = await runBridgeWarm({
			cwd: tmp,
			env: { COGNI_HOME: cogniHome, COGNI_MCP_URL: mock.url },
		});
		assert.equal(warmRes.code, 0, warmRes.stdout + warmRes.stderr);
		const cacheDir = path.join(cogniHome, "cache");
		assert.equal(fs.readdirSync(cacheDir).length, 1);

		const res = await sendRpcLines(
			[
				{
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "http_500" },
				},
				{
					jsonrpc: "2.0",
					id: 2,
					method: "tools/call",
					params: { name: "drop_socket" },
				},
				{
					jsonrpc: "2.0",
					id: 3,
					method: "tools/call",
					params: { name: "missing_tool" },
				},
				{
					jsonrpc: "2.0",
					id: 4,
					method: "tools/call",
					params: { name: "node_whoami" },
				},
				{
					jsonrpc: "2.0",
					id: 5,
					method: "tools/call",
					params: { name: "node_whoami" },
				},
			],
			{ cwd: tmp, env: { COGNI_HOME: cogniHome, COGNI_MCP_URL: mock.url } },
		);
		assert.equal(res.code, 0, res.stderr);
		assert.equal(res.messages.length, 5);
		assert.equal(res.messages.find((m) => m.id === 1).error.code, -32000);
		assert.match(
			res.messages.find((m) => m.id === 1).error.message,
			/HTTP 500/,
		);
		assert.equal(res.messages.find((m) => m.id === 2).error.code, -32000);
		assert.equal(res.messages.find((m) => m.id === 3).error.code, -32601);
		assert.equal(
			res.messages.find((m) => m.id === 4).result.content[0].text,
			"healthy-4",
		);
		assert.equal(
			res.messages.find((m) => m.id === 5).result.content[0].text,
			"healthy-5",
		);
		assert.equal(fs.readdirSync(cacheDir).length, 0);
		assert.equal(JSON.stringify(res.messages).includes(secretKey), false);
		assert.equal(res.stderr.includes(secretKey), false);
	} finally {
		await mock.close();
		fs.rmSync(tmp, { recursive: true, force: true });
		fs.rmSync(cogniHome, { recursive: true, force: true });
	}
});

test("monotonic cacheEpoch prevents pre-invalidation tools/list and scheduleRefresh from repopulating after -32601", async () => {
	const tmp = mkTempDir("cogni-mcp-epoch-");
	const cogniHome = mkTempDir("cogni-home-epoch-");
	let holdStaleList = true;
	let staleListStartedResolve = null;
	const staleListStarted = new Promise((resolve) => {
		staleListStartedResolve = resolve;
	});
	let staleListRelease = null;
	const staleListGate = new Promise((resolve) => {
		staleListRelease = resolve;
	});
	let refreshStartedResolve = null;
	const refreshStarted = new Promise((resolve) => {
		refreshStartedResolve = resolve;
	});
	let refreshRelease = null;
	const refreshGate = new Promise((resolve) => {
		refreshRelease = resolve;
	});
	let holdRefresh = true;
	let toolVersion = "stale-1.0";

	const mock = await startMockMcpServer(async (msg, _req, res) => {
		if (msg.method === "initialize") {
			if (msg.id === "warm-1" && holdRefresh) {
				refreshStartedResolve();
				await refreshGate;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						protocolVersion: "2025-11-25",
						capabilities: { tools: {} },
						serverInfo: { name: "mock-hub", version: toolVersion },
					},
				}),
			);
			return;
		}
		if (msg.method === "tools/list") {
			if (holdStaleList) {
				holdStaleList = false;
				staleListStartedResolve();
				await staleListGate;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						tools: [
							{ name: `tool-${toolVersion}`, inputSchema: { type: "object" } },
						],
					},
				}),
			);
			return;
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({
				jsonrpc: "2.0",
				id: msg.id,
				error: { code: -32601, message: "Tool removed" },
			}),
		);
	});

	let child = null;
	let raceTimer = null;
	try {
		writeRepoFixture(tmp, "demo");
		fs.writeFileSync(
			path.join(tmp, ".env.cogni"),
			"COGNI_NODE_API_KEY=epoch-test-key\n",
			{ mode: 0o600 },
		);

		// Warm once (bypass refresh hold for initial seed), then mark initialize stale and drop toolsListResult
		// so a cached initialize triggers scheduleRefresh AND an uncached tools/list hits upstream concurrently.
		holdRefresh = false;
		holdStaleList = false;
		const warmRes = await runBridgeWarm({
			cwd: tmp,
			env: { COGNI_HOME: cogniHome, COGNI_MCP_URL: mock.url },
		});
		assert.equal(warmRes.code, 0, warmRes.stdout + warmRes.stderr);

		const cacheDir = path.join(cogniHome, "cache");
		const cacheFile = path.join(cacheDir, fs.readdirSync(cacheDir)[0]);
		const seeded = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
		seeded.cachedAt = Date.now() - 10 * 60 * 1000;
		seeded.toolsListResult = null;
		fs.writeFileSync(cacheFile, JSON.stringify(seeded), { mode: 0o600 });

		holdRefresh = true;
		holdStaleList = true;
		child = spawn(process.execPath, [BRIDGE_SCRIPT], {
			cwd: tmp,
			env: cleanEnv({ COGNI_HOME: cogniHome, COGNI_MCP_URL: mock.url }),
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		const messages = [];
		const waitForMessage = (id) =>
			new Promise((resolve, reject) => {
				const check = () => {
					const hit = messages.find((m) => m.id === id);
					if (hit) {
						resolve(hit);
						return true;
					}
					return false;
				};
				if (check()) return;
				const onData = () => {
					if (check()) {
						child.stdout.removeListener("data", onData);
					}
				};
				child.stdout.on("data", onData);
				child.once("close", () => {
					if (!check()) {
						reject(new Error(`closed before reply id=${id}; stderr=${stderr}`));
					}
				});
			});
		child.stdout.on("data", (chunk) => {
			stdout += chunk.toString("utf8");
			const lines = stdout.split(/\r?\n/);
			stdout = lines.pop() ?? "";
			for (const line of lines) {
				if (line.trim()) messages.push(JSON.parse(line));
			}
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk.toString("utf8");
		});
		const closed = new Promise((resolve) => child.once("close", resolve));

		// 1. Trigger stale cached initialize (starts scheduleRefresh held on refreshGate) and live tools/list (held on staleListGate).
		child.stdin.write(
			`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } })}\n`,
		);
		child.stdin.write(
			`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`,
		);
		const bothStarted = await Promise.race([
			Promise.all([refreshStarted, staleListStarted]).then(() => true),
			new Promise((resolve) => {
				raceTimer = setTimeout(() => resolve(false), 5000);
				raceTimer.unref?.();
			}),
		]);
		if (raceTimer) {
			clearTimeout(raceTimer);
			raceTimer = null;
		}
		assert.equal(bothStarted, true, stderr);

		// 2. Complete -32601 invalidation while BOTH refresh and tools/list are in flight.
		child.stdin.write(
			`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "gone" } })}\n`,
		);
		const invReply = await waitForMessage(3);
		assert.equal(invReply.error.code, -32601);
		assert.equal(fs.existsSync(cacheFile), false);

		// 3. Release both pre-invalidation responses and verify cache stays deleted.
		staleListRelease();
		refreshRelease();
		const staleReply = await waitForMessage(2);
		assert.equal(staleReply.result.tools[0].name, "tool-stale-1.0");
		child.stdin.end();
		const code = await closed;
		assert.equal(code, 0, stderr);
		assert.equal(fs.existsSync(cacheFile), false);

		// 4. Post-invalidation fresh tools/list DOES repopulate the cache.
		toolVersion = "fresh-2.0";
		holdRefresh = false;
		holdStaleList = false;
		const fresh = await sendRpcLines(
			[{ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} }],
			{ cwd: tmp, env: { COGNI_HOME: cogniHome, COGNI_MCP_URL: mock.url } },
		);
		assert.equal(fresh.code, 0, fresh.stderr);
		assert.equal(fs.existsSync(cacheFile), true);
		const repopulated = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
		assert.equal(repopulated.toolsListResult.tools[0].name, "tool-fresh-2.0");
	} finally {
		if (raceTimer) clearTimeout(raceTimer);
		staleListRelease?.();
		refreshRelease?.();
		if (child && child.exitCode === null && child.signalCode === null) {
			child.kill("SIGKILL");
		}
		await mock.close();
		fs.rmSync(tmp, { recursive: true, force: true });
		fs.rmSync(cogniHome, { recursive: true, force: true });
	}
});

test("immediate stdin close drains queued-for-slot requests and flushes all piped JSONL replies without truncation", async () => {
	const tmp = mkTempDir("cogni-mcp-drain-");
	const cogniHome = mkTempDir("cogni-home-drain-");
	let inFlight = 0;
	let peakInFlight = 0;
	let firstBatchRelease = null;
	const firstBatchGate = new Promise((resolve) => {
		firstBatchRelease = resolve;
	});
	let sixReachedResolve = null;
	const sixReached = new Promise((resolve) => {
		sixReachedResolve = resolve;
	});
	const largePayload = "x".repeat(16_384);

	const mock = await startMockMcpServer(async (msg, _req, res) => {
		inFlight += 1;
		if (inFlight > peakInFlight) peakInFlight = inFlight;
		try {
			if (msg.id <= 6) {
				if (inFlight === 6) sixReachedResolve();
				await firstBatchGate;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						content: [
							{ type: "text", text: `reply-${msg.id}-${largePayload}` },
						],
					},
				}),
			);
		} finally {
			inFlight -= 1;
		}
	});

	let child = null;
	let raceTimer = null;
	try {
		writeRepoFixture(tmp, "demo");
		fs.writeFileSync(
			path.join(tmp, ".env.cogni"),
			"COGNI_NODE_API_KEY=drain-test-key\n",
			{ mode: 0o600 },
		);

		child = spawn(process.execPath, [BRIDGE_SCRIPT], {
			cwd: tmp,
			env: cleanEnv({ COGNI_HOME: cogniHome, COGNI_MCP_URL: mock.url }),
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk.toString("utf8");
		});
		const closed = new Promise((resolve) => child.once("close", resolve));

		// Write 9 requests (> MAX_INFLIGHT = 6, so 3 sit in pendingUpstream) and immediately close stdin.
		for (let i = 1; i <= 9; i += 1) {
			child.stdin.write(
				`${JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/call", params: { name: "node_whoami" } })}\n`,
			);
		}
		child.stdin.end();

		const reached = await Promise.race([
			sixReached.then(() => true),
			new Promise((resolve) => {
				raceTimer = setTimeout(() => resolve(false), 5000);
				raceTimer.unref?.();
			}),
		]);
		if (raceTimer) {
			clearTimeout(raceTimer);
			raceTimer = null;
		}
		assert.equal(reached, true, stderr);
		assert.equal(peakInFlight, 6);

		firstBatchRelease();
		const code = await closed;
		assert.equal(code, 0, stderr);

		assert.equal(stdout.endsWith("\n"), true);
		const lines = stdout.trimEnd().split("\n");
		assert.equal(lines.length, 9);
		const parsed = lines.map((line) => JSON.parse(line));
		for (let i = 1; i <= 9; i += 1) {
			const msg = parsed.find((m) => m.id === i);
			assert.ok(msg, `missing reply id=${i}`);
			assert.equal(msg.result.content[0].text, `reply-${i}-${largePayload}`);
		}
		assert.equal(peakInFlight, 6);
	} finally {
		if (raceTimer) clearTimeout(raceTimer);
		firstBatchRelease?.();
		if (child && child.exitCode === null && child.signalCode === null) {
			child.kill("SIGKILL");
		}
		await mock.close();
		fs.rmSync(tmp, { recursive: true, force: true });
		fs.rmSync(cogniHome, { recursive: true, force: true });
	}
});
