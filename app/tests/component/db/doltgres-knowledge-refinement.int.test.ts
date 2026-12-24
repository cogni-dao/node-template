// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
/** Real Doltgres proof for readRefinementHistory (task.0286): the three history reads parse on
 * native Doltgres, one reviewed inbox revision carries its added citation, a direct write stays
 * unreviewed, a validated spec use attaches, and goals drop out. An inbox merged with its own
 * merge commit (main moved meanwhile) counts once, reviewed, at merge time. The replay then
 * classes them. */
import postgres, { type Sql } from "postgres";
import {
	GenericContainer,
	type StartedTestContainer,
	Wait,
} from "testcontainers";
import { afterAll, beforeAll, expect, it } from "vitest";
import { readRefinementHistory } from "../../../../packages/knowledge-store/src/adapters/doltgres/refinement-history";
import { replayAtom } from "../../../../packages/knowledge-store/src/domain/refinement-standard";

let container: StartedTestContainer | undefined;
let db: Sql;

const V1 = "alpha rule\nbeta guard\ngamma recovery";
const V2 = "alpha rule\nbeta guard, tightened\ngamma recovery";
const V3 = "alpha rule\nbeta guard, tightened\ngamma recovery!";
const B1 = "bravo rule\nbravo guard";
const B2 = "bravo rule\nbravo guard, tightened";
let mergeAt = 0;

function firstValue(value: unknown): string {
	return Array.isArray(value) ? String(value[0]) : String(value);
}

async function commit(message: string): Promise<string> {
	const rows = await db.unsafe(`SELECT dolt_commit('-Am', '${message}')`);
	const text = firstValue(rows[0]?.dolt_commit);
	expect(text).toMatch(/^[a-z0-9]{32}$/);
	return text;
}

beforeAll(async () => {
	container = await new GenericContainer("dolthub/doltgresql:0.57.3")
		.withEnvironment({ DOLTGRES_PASSWORD: "native-test" })
		.withExposedPorts(5432)
		.withWaitStrategy(Wait.forLogMessage(/server (started|listening)/i, 1))
		.start();
	db = postgres(
		`postgresql://postgres:native-test@${container.getHost()}:${container.getMappedPort(5432)}/postgres`,
		{ max: 1, fetch_types: false },
	);
	// The columns the reader touches, named as in doltgres-migrations.
	await db.unsafe(
		"CREATE TABLE knowledge (id text PRIMARY KEY, entry_type text NOT NULL, content text NOT NULL)",
	);
	await db.unsafe(
		"CREATE TABLE citations (id text PRIMARY KEY, citing_id text NOT NULL, cited_id text NOT NULL, citation_type text NOT NULL)",
	);
	await db.unsafe(
		"CREATE TABLE knowledge_contributions (id text PRIMARY KEY, state text NOT NULL, principal_id text NOT NULL, resolved_by text, merged_commit text)",
	);
	await db.unsafe(
		"CREATE TABLE knowledge_contribution_commits (contribution_id text NOT NULL, seq integer NOT NULL, commit_hash text NOT NULL, PRIMARY KEY (contribution_id, seq))",
	);
	await db.unsafe(
		"CREATE TABLE work_items (id text PRIMARY KEY, status text NOT NULL, spec_refs jsonb NOT NULL)",
	);
	await db.unsafe(
		"CREATE TABLE work_item_artifacts (item_id text NOT NULL, seq integer NOT NULL, kind text NOT NULL, verdict text NOT NULL, created_at timestamp with time zone DEFAULT now() NOT NULL, PRIMARY KEY (item_id, seq))",
	);
	await commit("schema");

	await db.unsafe(
		`INSERT INTO knowledge VALUES ('a', 'guide', '${V1}'), ('b', 'guide', '${B1}'), ('g', 'goal', 'a goal')`,
	);
	await commit("seed direct write");

	// One inbox: the edit and its new citation land in one commit, then merge by another principal.
	await db.unsafe(`UPDATE knowledge SET content = '${V2}' WHERE id = 'a'`);
	await db.unsafe(
		"INSERT INTO citations VALUES ('a->g:supports', 'a', 'g', 'supports')",
	);
	const inbox = await commit("inbox edit");
	await db.unsafe(
		`INSERT INTO knowledge_contribution_commits VALUES ('c1', 1, '${inbox}')`,
	);
	await db.unsafe(
		"INSERT INTO knowledge_contributions VALUES ('c1', 'merged', 'alice', 'bob', NULL)",
	);
	await commit("inbox bookkeeping");

	await db.unsafe(`UPDATE knowledge SET content = '${V3}' WHERE id = 'a'`);
	await commit("unreviewed direct write");

	await db.unsafe(
		`INSERT INTO work_items VALUES ('task.1', 'done', '["knowledge:a"]'::jsonb), ('task.2', 'done', '["knowledge:a"]'::jsonb)`,
	);
	await db.unsafe(
		"INSERT INTO work_item_artifacts (item_id, seq, kind, verdict) VALUES ('task.1', 1, 'validation', 'pass'), ('task.2', 1, 'validation', 'pass'), ('task.2', 2, 'validation', 'fail')",
	);
	await commit("validated use");

	// A second inbox on its own branch; main moves before the merge, so the merge makes a commit.
	await db.unsafe("SELECT dolt_checkout('-b', 'contrib/c2', 'main')");
	await db.unsafe(`UPDATE knowledge SET content = '${B2}' WHERE id = 'b'`);
	await db.unsafe(
		"INSERT INTO citations VALUES ('b->g:supports', 'b', 'g', 'supports')",
	);
	const branchCommit = await commit("c2 inbox edit");
	await db.unsafe("SELECT dolt_checkout('main')");
	await db.unsafe("UPDATE knowledge SET content = 'a goal, moved' WHERE id = 'g'");
	await commit("main moves");
	const merged = await db.unsafe(
		"SELECT hash, fast_forward, conflicts FROM dolt_merge('contrib/c2')",
	);
	const mergeCommit = String(merged[0]?.hash);
	expect(Number(merged[0]?.conflicts)).toBe(0);
	expect(String(merged[0]?.fast_forward)).toMatch(/^(0|f|false)$/);
	expect(mergeCommit).toMatch(/^[a-z0-9]{32}$/);
	expect(mergeCommit).not.toBe(branchCommit);
	const logged = await db.unsafe(
		`SELECT CAST(date AS TEXT) AS at FROM dolt_log WHERE commit_hash = '${mergeCommit}'`,
	);
	mergeAt = Date.parse(`${String(logged[0]?.at).replace(" ", "T")}Z`);
	await db.unsafe(
		`INSERT INTO knowledge_contribution_commits VALUES ('c2', 1, '${branchCommit}')`,
	);
	await db.unsafe(
		`INSERT INTO knowledge_contributions VALUES ('c2', 'merged', 'alice', 'bob', '${mergeCommit}')`,
	);
	await commit("c2 bookkeeping");
}, 120000);

afterAll(async () => {
	if (db) await db.end({ timeout: 3 });
	if (container) await container.stop();
});

it("reads full revisions, review, citations and validated uses natively", async () => {
	const end = new Date(Date.now() + 86_400_000);
	const result = await readRefinementHistory((text) => db.unsafe(text), end);
	expect(result.capped).toBe(false);
	expect(result.histories.has("g")).toBe(false);
	const a = result.histories.get("a");
	expect(
		a?.revisions.map((r) => [r.content, r.reviewed, r.addsCitation]),
	).toEqual([
		[V1, false, false],
		[V2, true, true],
		[V3, false, false],
	]);
	expect(a?.uses).toHaveLength(1);
	const classes = replayAtom(a ?? { revisions: [], uses: [] }).revisions.map(
		(r) => r.class,
	);
	expect(classes).toEqual(["create", "refinement", "churn"]);
});

it("counts a merge-commit inbox once, reviewed, at merge time", async () => {
	const end = new Date(Date.now() + 86_400_000);
	const result = await readRefinementHistory((text) => db.unsafe(text), end);
	const b = result.histories.get("b");
	expect(
		b?.revisions.map((r) => [r.content, r.reviewed, r.addsCitation]),
	).toEqual([
		[B1, false, false],
		[B2, true, true],
	]);
	expect(b?.revisions[1]?.at).toBe(mergeAt);
});
