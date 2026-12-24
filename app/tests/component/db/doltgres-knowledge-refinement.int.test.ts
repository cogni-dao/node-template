// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
/** Real Doltgres proof for readRefinementHistory (task.0286): the three history reads parse on
 * native Doltgres, one reviewed inbox revision carries its added citation, a direct write stays
 * unreviewed, a validated spec use attaches, and goals drop out. The replay then classes them. */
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

async function commit(message: string): Promise<string> {
	const rows = await db.unsafe(`SELECT dolt_commit('-Am', '${message}')`);
	const hash = rows[0]?.dolt_commit;
	const text = Array.isArray(hash) ? String(hash[0]) : String(hash);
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
		"CREATE TABLE knowledge_contributions (id text PRIMARY KEY, state text NOT NULL, principal_id text NOT NULL, resolved_by text)",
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
		`INSERT INTO knowledge VALUES ('a', 'guide', '${V1}'), ('g', 'goal', 'a goal')`,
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
		"INSERT INTO knowledge_contributions VALUES ('c1', 'merged', 'alice', 'bob')",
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
