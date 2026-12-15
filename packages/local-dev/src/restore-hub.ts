// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/local-dev/restore-hub`
 * Purpose: Restore authenticated node read snapshots into this node's local Doltgres (`cogni-local-dev restore-hub`).
 * Scope: Uses `@cogni-dao/doltgres-admission` (bundled via tsup) and `postgres`; verifies an isolated operation branch before merging into main.
 * Invariants:
 *   - LOOPBACK_ONLY: restores only into this node's loopback `knowledge_<slug>` database.
 *   - ZERO_REMOTE_SIDE_EFFECTS: makes no network requests, copies no work items, never pushes a remote.
 * Side-effects: IO (local Doltgres branch/merge; evidence receipt in `.context/local-hub-restore/`).
 * Links: local-dev-package-design, https://cognidao.org/knowledge/local-agent-development
 * @public
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual, parseArgs, parseEnv } from "node:util";
import {
	acquireDoltWriterLocks,
	type DoltWriterLock,
	runDoltBranchMutation,
} from "@cogni-dao/doltgres-admission";
import postgres from "postgres";
import { loadRepoIdentity } from "./config";

interface KnowledgeSnapshotItem {
	id: string;
	domain: string;
	entityId?: string | null;
	title: string;
	content: string;
	entryType: string;
	metricSpec?: unknown;
	kpiBindings?: unknown;
	confidencePct?: number | null;
	sourceType: string;
	sourceRef?: string | null;
	tags?: unknown;
	evaluateAt?: string | null;
	resolutionStrategy?: string | null;
	createdAt?: string | null;
	useWhen?: string | null;
}

interface SnapshotBundle {
	items: KnowledgeSnapshotItem[];
}

interface CognitionSnapshot {
	node: string;
	name: string;
	generatedAt?: string;
	domainPointers: Array<{ domain: string; description: string }>;
}

interface GraphSnapshot {
	nodes: Array<{ id: string }>;
	edges: Array<{ source: string; target: string; citationType: string }>;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const literal = (value: unknown): string =>
	value == null ? "NULL" : `'${String(value).replaceAll("'", "''")}'`;
const hash = (text: string): string =>
	createHash("sha256").update(text).digest("hex");

function fieldsFor(row: KnowledgeSnapshotItem): Record<string, unknown> {
	return {
		id: row.id,
		domain: row.domain,
		entity_id: row.entityId,
		title: row.title,
		content: row.content,
		entry_type: row.entryType,
		metric_spec: row.metricSpec == null ? null : JSON.stringify(row.metricSpec),
		kpi_bindings:
			row.kpiBindings == null ? null : JSON.stringify(row.kpiBindings),
		confidence_pct: row.confidencePct,
		source_type: row.sourceType,
		source_ref: row.sourceRef,
		tags: row.tags == null ? null : JSON.stringify(row.tags),
		evaluate_at: row.evaluateAt,
		resolution_strategy: row.resolutionStrategy,
		created_at: row.createdAt,
		use_when: row.useWhen,
	};
}

function equivalentTo(
	old: Record<string, unknown> | undefined,
	row: KnowledgeSnapshotItem,
): boolean {
	if (!old) return false;
	return Object.entries(fieldsFor(row)).every(([key, value]) => {
		if (key === "tags")
			return isDeepStrictEqual(old.tags ?? null, row.tags ?? null);
		if (key === "metric_spec") {
			return isDeepStrictEqual(old.metric_spec ?? null, row.metricSpec ?? null);
		}
		if (key === "kpi_bindings") {
			return isDeepStrictEqual(
				old.kpi_bindings ?? null,
				row.kpiBindings ?? null,
			);
		}
		if (key === "created_at" || key === "evaluate_at") {
			return (
				(old[key] == null && value == null) ||
				(old[key] != null &&
					value != null &&
					new Date(String(old[key])).getTime() ===
						new Date(String(value)).getTime())
			);
		}
		return (old[key] ?? null) === (value ?? null);
	});
}

export async function runRestoreHubCli(
	argv: string[],
	root = process.cwd(),
): Promise<number> {
	const { values } = parseArgs({
		args: argv,
		options: {
			knowledge: { type: "string" },
			cognition: { type: "string" },
			graph: { type: "string" },
		},
	});

	for (const key of ["knowledge", "cognition", "graph"] as const) {
		if (!values[key]) throw new Error(`--${key} snapshot is required`);
	}

	const resolvedRoot = resolve(root);
	const read = <T>(file: string): T =>
		JSON.parse(readFileSync(resolve(resolvedRoot, file), "utf8")) as T;
	const snapshot = read<SnapshotBundle>(values.knowledge as string);
	const cognition = read<CognitionSnapshot>(values.cognition as string);
	const graph = read<GraphSnapshot>(values.graph as string);
	const spec = loadRepoIdentity(resolvedRoot);
	const env = parseEnv(
		readFileSync(resolve(resolvedRoot, ".env.local"), "utf8"),
	);

	if (!env.DOLTGRES_URL) {
		throw new Error(
			"DOLTGRES_URL is required in .env.local to restore a local Doltgres hub",
		);
	}
	const target = new URL(env.DOLTGRES_URL);
	if (
		!LOOPBACK_HOSTS.has(target.hostname) ||
		!["postgres:", "postgresql:"].includes(target.protocol) ||
		target.pathname !== `/knowledge_${spec.intent.name.replaceAll("-", "_")}`
	) {
		throw new Error("Restore requires this node's loopback knowledge database");
	}
	if (cognition.node !== spec.node_id || cognition.name !== spec.intent.name) {
		throw new Error("Snapshot belongs to a different node");
	}
	if (
		!Array.isArray(snapshot.items) ||
		!snapshot.items.length ||
		snapshot.items.length > 500 ||
		!Array.isArray(cognition.domainPointers) ||
		!Array.isArray(graph.nodes) ||
		!Array.isArray(graph.edges)
	) {
		throw new Error(
			"Expected complete nonempty knowledge, cognition and graph snapshots",
		);
	}

	const ids = new Set<string>();
	for (const row of snapshot.items) {
		const valid = (
			["id", "domain", "title", "content", "entryType", "sourceType"] as const
		).every(
			(key) => typeof row[key] === "string" && row[key].trim().length > 0,
		);
		if (!valid || ids.has(row.id)) {
			throw new Error("Invalid or duplicate knowledge row");
		}
		ids.add(row.id);
	}
	if (
		graph.nodes.length !== ids.size ||
		new Set(graph.nodes.map((row) => row.id)).size !== ids.size ||
		graph.nodes.some((row) => !ids.has(row.id)) ||
		graph.edges.some((edge) => !ids.has(edge.source) || !ids.has(edge.target))
	) {
		throw new Error(
			"Graph and knowledge snapshots differ; fetch them again before restoring",
		);
	}

	const db = postgres(env.DOLTGRES_URL, {
		max: 1,
		prepare: false,
		onnotice: () => {},
	});
	const branch = `local-hub-backup-${Date.now()}-${randomUUID().slice(0, 8)}`;
	const evidenceDir = resolve(
		resolvedRoot,
		".context/local-hub-restore",
		branch,
	);
	mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });

	const connection = await db.reserve();
	const native = {
		unsafe: <T = Record<string, unknown>>(query: string) =>
			connection.unsafe(query) as unknown as Promise<T[]>,
	};

	let guard: DoltWriterLock | undefined;
	let uncertain = false;
	try {
		guard = await acquireDoltWriterLocks(native);
		const active = await native.unsafe<{ branch?: string }>(
			"SELECT active_branch() AS branch",
		);
		if (active[0]?.branch !== "main") {
			throw new Error("Local hub restoration requires clean main entry");
		}
		const dirty = await native.unsafe("SELECT * FROM dolt.status");
		if (dirty.length) {
			throw new Error(
				"Local hub has uncommitted changes; preserve them before restoring",
			);
		}

		await native.unsafe(`SELECT DOLT_BRANCH(${literal(branch)})`);

		const backup: Record<string, Array<Record<string, unknown>>> = {};
		const projections: Record<string, string> = {};
		for (const table of ["knowledge", "domains", "citations"] as const) {
			const columns = await native.unsafe<{
				column_name: string;
				data_type: string;
			}>(
				`SELECT column_name,data_type FROM information_schema.columns WHERE table_name=${literal(table)} ORDER BY ordinal_position`,
			);
			const projection = columns
				.map(({ column_name: name, data_type: type }) =>
					type === "text"
						? `substring("${name}"::text from 1 for 1048576) AS "${name}"`
						: `"${name}"`,
				)
				.join(",");
			projections[table] = projection;
			backup[table] = await native.unsafe(`SELECT ${projection} FROM ${table}`);
		}

		writeFileSync(
			resolve(evidenceDir, "before.json"),
			JSON.stringify(backup, null, 2),
			{
				mode: 0o600,
			},
		);

		const result = await runDoltBranchMutation(native, {
			guard,
			operationId: `local-hub-restore:${branch}`,
			message: `Local snapshot restore for ${spec.intent.name}`,
			onSessionUncertain: async () => {
				uncertain = true;
			},
			run: async (tx) => {
				const domainMap = new Map(
					(backup.domains ?? []).map((row) => [String(row.id), row]),
				);
				for (const row of cognition.domainPointers) {
					const existing = domainMap.get(row.domain);
					if (!existing) {
						await tx.unsafe(
							`INSERT INTO domains (id,name,description) VALUES (${literal(row.domain)},${literal(row.domain)},${literal(row.description)})`,
						);
					} else if (existing.description !== row.description) {
						await tx.unsafe(
							`UPDATE domains SET description=${literal(row.description)} WHERE id=${literal(row.domain)}`,
						);
					}
				}

				const existingKnowledge = backup.knowledge ?? [];
				for (const row of snapshot.items) {
					const fields = fieldsFor(row);
					const old = existingKnowledge.find(
						(previous) => previous.id === row.id,
					);
					if (equivalentTo(old, row)) continue;
					if (old) {
						const setSql = Object.entries(fields)
							.filter(([key]) => key !== "id")
							.map(([key, value]) => `${key}=${literal(value)}`)
							.join(",");
						await tx.unsafe(
							`UPDATE knowledge SET ${setSql} WHERE id=${literal(row.id)}`,
						);
					} else {
						await tx.unsafe(
							`INSERT INTO knowledge (${Object.keys(fields).join(",")}) VALUES (${Object.values(fields).map(literal).join(",")})`,
						);
					}
				}

				let addedEdges = 0;
				const existingCitations = backup.citations ?? [];
				for (const edge of graph.edges) {
					const exists = existingCitations.some(
						(old) =>
							old.citing_id === edge.source &&
							old.cited_id === edge.target &&
							old.citation_type === edge.citationType,
					);
					if (!exists) {
						await tx.unsafe(
							`INSERT INTO citations (id,citing_id,cited_id,citation_type) VALUES (${literal(randomUUID())},${literal(edge.source)},${literal(edge.target)},${literal(edge.citationType)})`,
						);
						addedEdges++;
					}
				}

				const changed =
					(await tx.unsafe("SELECT * FROM dolt.status")).length > 0;
				const after = (await tx.unsafe(
					`SELECT ${projections.knowledge} FROM knowledge`,
				)) as Array<Record<string, unknown>>;
				for (const row of snapshot.items) {
					if (
						!equivalentTo(
							after.find((actual) => actual.id === row.id),
							row,
						)
					) {
						throw new Error(`Readback mismatch: ${row.id}`);
					}
				}

				const restoredDomains = (await tx.unsafe(
					`SELECT ${projections.domains} FROM domains`,
				)) as Array<Record<string, unknown>>;
				for (const row of cognition.domainPointers) {
					if (
						restoredDomains.find((actual) => actual.id === row.domain)
							?.description !== row.description
					) {
						throw new Error(`Domain readback mismatch: ${row.domain}`);
					}
				}

				const citations = (await tx.unsafe(
					"SELECT citing_id,cited_id,citation_type FROM citations",
				)) as Array<Record<string, unknown>>;
				for (const edge of graph.edges) {
					if (
						!citations.some(
							(row) =>
								row.citing_id === edge.source &&
								row.cited_id === edge.target &&
								row.citation_type === edge.citationType,
						)
					) {
						throw new Error(
							`Citation readback mismatch: ${edge.source} -> ${edge.target}`,
						);
					}
				}
				for (const edge of existingCitations) {
					if (
						!citations.some(
							(row) =>
								row.citing_id === edge.citing_id &&
								row.cited_id === edge.cited_id &&
								row.citation_type === edge.citation_type,
						)
					) {
						throw new Error(
							`Preserved local citation mismatch: ${String(edge.id)}`,
						);
					}
				}
				for (const row of existingKnowledge.filter(
					(item) => !ids.has(String(item.id)),
				)) {
					if (
						after.find((actual) => actual.id === row.id)?.content !==
						row.content
					) {
						throw new Error(`Preserved local body mismatch: ${String(row.id)}`);
					}
				}

				return { changed, addedEdges, localRows: after.length };
			},
		});

		const receipt = {
			node: spec.node_id,
			observedAt: new Date().toISOString(),
			backupBranch: branch,
			commit: result.commitHash,
			cleanupUncertain: result.cleanupUncertain,
			imported: snapshot.items.length,
			localRows: result.value.localRows,
			sourceEdges: graph.edges.length,
			addedEdges: result.value.addedEdges,
			changed: result.value.changed,
			sourceGeneratedAt: cognition.generatedAt,
			bodies: snapshot.items.map((row) => ({
				id: row.id,
				sha256: hash(row.content),
			})),
		};
		writeFileSync(
			resolve(evidenceDir, "receipt.json"),
			JSON.stringify(receipt, null, 2),
			{
				mode: 0o600,
			},
		);
		console.log(
			JSON.stringify({ ...receipt, bodies: undefined, evidenceDir }, null, 2),
		);
		return 0;
	} catch (error) {
		const err = error as Error & {
			operationId?: string;
			branch?: string;
			reason?: string;
			commitHash?: string;
		};
		writeFileSync(
			resolve(evidenceDir, "failure.json"),
			JSON.stringify(
				{
					observedAt: new Date().toISOString(),
					message: err.message,
					operationId: err.operationId,
					operationBranch: err.branch,
					reason: err.reason,
					commitHash: err.commitHash,
					uncertain,
				},
				null,
				2,
			),
			{ mode: 0o600 },
		);
		throw error;
	} finally {
		try {
			if (guard && !uncertain) await guard.release();
		} finally {
			await db.end({ timeout: 0 });
		}
	}
}
