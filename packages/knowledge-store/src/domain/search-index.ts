// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/domain/search-index`
 * Purpose: Pure revision-cacheable 5-field BM25F search engine, degree-normalized 1-hop citation-graph expansion,
 *   threshold-gated 404 `didYouMean` suggestions, and projected index filtering.
 * Scope: Pure functions over projected documents and citation edges. Zero I/O, zero database access, ES2020-compatible.
 * Invariants:
 *   - NO_HUB_GRAVITY_POLLUTION: primary `items` rank purely by lexical BM25F + field/governing priors; graph expansion populates separate `related`.
 *   - SUPERSEDED_REDIRECT_NOT_RANKED: inbound `supersedes` targets drop from ranked results by default; exact-ID lookup returns the row with `supersededBy`.
 *   - THRESHOLD_GATED_DID_YOU_MEAN: suggestions read `id`, `title`, and `useWhen` only (never `content`) and require threshold + lexical/edit evidence.
 *   - INDEX_CARRIES_NO_CONTENT: `filterKnowledgeIndexRows` operates strictly on routing columns without `content`.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-recall-path, https://node-template.cognidao.org/knowledge/knowledge-search-research
 * @public
 */

import {
	KNOWLEDGE_SEARCH_LIMIT_MAX,
	KNOWLEDGE_SEARCH_RELATED_MAX,
	KNOWLEDGE_SEARCH_SNIPPET_MAX_CHARS,
	KNOWLEDGE_SUGGEST_ID_MAX_CHARS,
	KNOWLEDGE_SUGGESTIONS_MAX,
	type KnowledgeIndexEntry,
	type KnowledgeSearchHit,
	type KnowledgeSearchInput,
	type KnowledgeSearchRelated,
	type KnowledgeSearchResponse,
} from "../contracts.js";
import { isGoverningEntryType } from "./governing.js";

/** Fleet event name for search zero-result telemetry (kept separate from `KNOWLEDGE_READ_EVENTS`). */
export const KNOWLEDGE_SEARCH_EVENT = "knowledge.search" as const;

export interface KnowledgeSearchDocument {
	readonly id: string;
	readonly domain: string;
	readonly title: string;
	readonly content: string;
	readonly useWhen: string | null;
	readonly entryType: string;
	readonly tags: readonly string[] | null;
	/** Optional creation timestamp (ms since epoch) used for newest-first tie-breaks. */
	readonly createdAtMs?: number;
}

export interface KnowledgeSearchCitationEdge {
	readonly citingId: string;
	readonly citedId: string;
	readonly citationType: string;
}

interface FieldStats {
	readonly termFreqs: Map<string, number>;
	readonly length: number;
}

interface IndexedDoc {
	readonly doc: KnowledgeSearchDocument;
	readonly idLower: string;
	readonly titleLower: string;
	readonly useWhenLower: string;
	readonly idTokens: ReadonlySet<string>;
	readonly titleTokens: ReadonlySet<string>;
	readonly useWhenTokens: ReadonlySet<string>;
	readonly fields: {
		readonly id: FieldStats;
		readonly title: FieldStats;
		readonly useWhen: FieldStats;
		readonly tags: FieldStats;
		readonly content: FieldStats;
	};
	readonly prior: number;
}

interface NeighborEdge {
	readonly neighborId: string;
	readonly citationType: string;
	readonly direction: "out" | "in";
	readonly weight: number;
}

export interface KnowledgeSearchIndex {
	readonly docs: readonly IndexedDoc[];
	readonly docsById: ReadonlyMap<string, IndexedDoc>;
	readonly docFreq: ReadonlyMap<string, number>;
	readonly avgFieldLens: {
		readonly id: number;
		readonly title: number;
		readonly useWhen: number;
		readonly tags: number;
		readonly content: number;
	};
	readonly supersededBy: ReadonlyMap<string, string>;
	readonly adjacency: ReadonlyMap<string, readonly NeighborEdge[]>;
	readonly degrees: ReadonlyMap<string, number>;
}

const BM25F_K1 = 1.2;
const FIELD_PARAMS = {
	id: { weight: 5.0, b: 0.25 },
	title: { weight: 3.2, b: 0.5 },
	useWhen: { weight: 3.0, b: 0.5 },
	tags: { weight: 2.2, b: 0.25 },
	content: { weight: 1.0, b: 0.75 },
} as const;

type FieldName = keyof typeof FIELD_PARAMS;
const FIELD_NAMES: readonly FieldName[] = [
	"id",
	"title",
	"useWhen",
	"tags",
	"content",
];

const EXACT_ID_BOOST = 40;
const PREFIX_ID_BOOST = 14;
const SUBSTR_ID_BOOST = 8;
const TITLE_PHRASE_BOOST = 6;
const USE_WHEN_PHRASE_BOOST = 5;
const GOVERNING_PRIOR = 1.15;
const HTML_VISUAL_PRIOR = 0.8;
const MAX_RELATED_SEEDS = 5;

const STOPWORDS: ReadonlySet<string> = new Set([
	"a",
	"all",
	"an",
	"and",
	"any",
	"are",
	"as",
	"at",
	"be",
	"by",
	"can",
	"do",
	"does",
	"each",
	"for",
	"from",
	"how",
	"i",
	"if",
	"in",
	"into",
	"is",
	"it",
	"its",
	"may",
	"must",
	"my",
	"no",
	"not",
	"of",
	"on",
	"one",
	"or",
	"our",
	"should",
	"so",
	"that",
	"the",
	"their",
	"them",
	"then",
	"there",
	"these",
	"this",
	"to",
	"up",
	"versus",
	"vs",
	"was",
	"we",
	"were",
	"what",
	"when",
	"where",
	"which",
	"who",
	"why",
	"will",
	"with",
	"without",
	"you",
	"your",
]);

function edgeWeight(citationType: string): number {
	switch (citationType) {
		case "extends":
		case "supports":
		case "contradicts":
			return 1.0;
		case "supersedes":
			return 0.6;
		case "tracks":
			return 0.35;
		default:
			return 0.5;
	}
}

const STEM_SUFFIXES = [
	"ations",
	"ation",
	"ments",
	"ment",
	"ings",
	"ing",
	"ities",
	"ity",
	"ies",
	"ied",
	"ers",
	"er",
	"ed",
	"es",
	"s",
] as const;

/** Deterministic suffix stemmer preserving short technical acronyms and numbers. */
function stemToken(token: string): string {
	if (token.length <= 3 || /^\d+$/.test(token)) return token;
	for (const suf of STEM_SUFFIXES) {
		if (token.endsWith(suf) && token.length - suf.length >= 3) {
			if (suf === "ies" || suf === "ied") {
				return `${token.slice(0, -3)}y`;
			}
			return token.slice(0, -suf.length);
		}
	}
	return token;
}

function splitRawTerms(text: string): string[] {
	if (!text) return [];
	const camelExpanded = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
	return camelExpanded
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter((t) => t.length > 0);
}

/** Tokenize and stem text, keeping raw tokens only if stopword/length filtering empties it. */
export function tokenizeSearchText(text: string): string[] {
	const raw = splitRawTerms(text);
	if (raw.length === 0) return [];
	const kept = raw
		.filter((t) => t.length >= 2 && !STOPWORDS.has(t))
		.map(stemToken);
	if (kept.length > 0) return kept;
	return raw.map(stemToken);
}

function tokenizeSlugRaw(slug: string): string[] {
	return splitRawTerms(slug).filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

function buildFieldStats(text: string): FieldStats {
	const tokens = tokenizeSearchText(text);
	const termFreqs = new Map<string, number>();
	for (const token of tokens) {
		termFreqs.set(token, (termFreqs.get(token) ?? 0) + 1);
	}
	return { termFreqs, length: tokens.length };
}

function docPrior(entryType: string): number {
	if (entryType === "html") return HTML_VISUAL_PRIOR;
	if (isGoverningEntryType(entryType)) return GOVERNING_PRIOR;
	return 1.0;
}

/** Build an immutable revision-cached 5-field BM25F search index over projected documents and citations. */
export function buildKnowledgeSearchIndex(
	docs: readonly KnowledgeSearchDocument[],
	citations: readonly KnowledgeSearchCitationEdge[],
): KnowledgeSearchIndex {
	const indexedDocs: IndexedDoc[] = [];
	const docsById = new Map<string, IndexedDoc>();
	const docFreq = new Map<string, number>();
	const totalLens = { id: 0, title: 0, useWhen: 0, tags: 0, content: 0 };
	let nonHtmlCount = 0;

	for (const doc of docs) {
		const isHtml = doc.entryType === "html";
		const storedDoc =
			isHtml && doc.content.length > 0 ? { ...doc, content: "" } : doc;
		if (!isHtml) nonHtmlCount += 1;
		const idStats = buildFieldStats(storedDoc.id);
		const titleStats = buildFieldStats(storedDoc.title);
		const useWhenStats = buildFieldStats(storedDoc.useWhen ?? "");
		const tagsStats = buildFieldStats((storedDoc.tags ?? []).join(" "));
		const contentStats: FieldStats = isHtml
			? { termFreqs: new Map(), length: 0 }
			: buildFieldStats(storedDoc.content);

		const indexed: IndexedDoc = {
			doc: storedDoc,
			idLower: storedDoc.id.toLowerCase(),
			titleLower: storedDoc.title.toLowerCase(),
			useWhenLower: (storedDoc.useWhen ?? "").toLowerCase(),
			idTokens: new Set(tokenizeSlugRaw(storedDoc.id)),
			titleTokens: new Set(tokenizeSlugRaw(storedDoc.title)),
			useWhenTokens: new Set(tokenizeSlugRaw(storedDoc.useWhen ?? "")),
			fields: {
				id: idStats,
				title: titleStats,
				useWhen: useWhenStats,
				tags: tagsStats,
				content: contentStats,
			},
			prior: docPrior(storedDoc.entryType),
		};
		indexedDocs.push(indexed);
		docsById.set(storedDoc.id, indexed);

		const seenTerms = new Set<string>();
		for (const field of FIELD_NAMES) {
			totalLens[field] += indexed.fields[field].length;
			for (const term of indexed.fields[field].termFreqs.keys()) {
				seenTerms.add(term);
			}
		}
		for (const term of seenTerms) {
			docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
		}
	}

	const count = Math.max(indexedDocs.length, 1);
	const contentCount = Math.max(nonHtmlCount, 1);
	const avgFieldLens = {
		id: Math.max(totalLens.id / count, 1),
		title: Math.max(totalLens.title / count, 1),
		useWhen: Math.max(totalLens.useWhen / count, 1),
		tags: Math.max(totalLens.tags / count, 1),
		content: Math.max(totalLens.content / contentCount, 1),
	};

	const supersededBy = new Map<string, string>();
	const adjacency = new Map<string, NeighborEdge[]>();
	const degrees = new Map<string, number>();

	for (const edge of citations) {
		const citingExists = docsById.has(edge.citingId);
		const citedExists = docsById.has(edge.citedId);
		if (
			edge.citationType === "supersedes" &&
			citingExists &&
			citedExists &&
			!supersededBy.has(edge.citedId)
		) {
			supersededBy.set(edge.citedId, edge.citingId);
		}
		if (!citingExists || !citedExists || edge.citingId === edge.citedId) {
			continue;
		}
		const weight = edgeWeight(edge.citationType);
		let outList = adjacency.get(edge.citingId);
		if (!outList) {
			outList = [];
			adjacency.set(edge.citingId, outList);
		}
		outList.push({
			neighborId: edge.citedId,
			citationType: edge.citationType,
			direction: "out",
			weight,
		});
		let inList = adjacency.get(edge.citedId);
		if (!inList) {
			inList = [];
			adjacency.set(edge.citedId, inList);
		}
		inList.push({
			neighborId: edge.citingId,
			citationType: edge.citationType,
			direction: "in",
			weight,
		});
		degrees.set(edge.citingId, (degrees.get(edge.citingId) ?? 0) + 1);
		degrees.set(edge.citedId, (degrees.get(edge.citedId) ?? 0) + 1);
	}

	return {
		docs: indexedDocs,
		docsById,
		docFreq,
		avgFieldLens,
		supersededBy,
		adjacency,
		degrees,
	};
}

/** Extract a clean <=180-char snippet centered on the densest matched query region. */
export function extractSearchSnippet(
	content: string,
	queryTokens: readonly string[],
	maxLen: number = KNOWLEDGE_SEARCH_SNIPPET_MAX_CHARS,
): string {
	const flat = content.replace(/\s+/g, " ").trim();
	if (flat.length <= maxLen) return flat;

	const lower = flat.toLowerCase();
	let bestPos = -1;
	let bestScore = -1;
	const candidates = [...new Set(queryTokens.filter((t) => t.length >= 2))];

	for (const token of candidates) {
		let from = 0;
		let scanned = 0;
		while (from < lower.length && scanned < 6) {
			const idx = lower.indexOf(token, from);
			if (idx === -1) break;
			scanned += 1;
			const winStart = Math.max(0, idx - Math.floor(maxLen / 3));
			const winEnd = Math.min(lower.length, winStart + maxLen);
			const windowText = lower.slice(winStart, winEnd);
			let hits = 0;
			for (const other of candidates) {
				if (windowText.includes(other)) hits += 1;
			}
			if (hits > bestScore || (hits === bestScore && idx < bestPos)) {
				bestScore = hits;
				bestPos = idx;
			}
			from = idx + token.length;
		}
	}

	if (bestPos === -1) {
		return `${flat.slice(0, Math.max(0, maxLen - 3)).trimEnd()}...`;
	}

	const budget = Math.max(0, maxLen - 6);
	let start = Math.max(0, bestPos - Math.floor(budget / 3));
	let end = Math.min(flat.length, start + budget);
	if (end - start < budget && start > 0) {
		start = Math.max(0, end - budget);
	}
	if (start > 0) {
		const nextSpace = flat.indexOf(" ", start);
		if (nextSpace !== -1 && nextSpace < bestPos) start = nextSpace + 1;
	}
	if (end < flat.length) {
		const prevSpace = flat.lastIndexOf(" ", end);
		if (prevSpace > start + 20) end = prevSpace;
	}

	const prefix = start > 0 ? "..." : "";
	const suffix = end < flat.length ? "..." : "";
	const slice = flat.slice(start, end).trim();
	const combined = `${prefix}${slice}${suffix}`;
	return combined.length <= maxLen ? combined : combined.slice(0, maxLen);
}

/**
 * Internal ranking engine supporting an explicit `maxLimit` so `searchKnowledge` honors
 * caller `limit + 1` pagination probes (e.g. `21`) while `searchKnowledgeIndex` caps at `20`.
 */
export function rankKnowledgeIndex(
	index: KnowledgeSearchIndex,
	input: KnowledgeSearchInput,
	maxLimit: number = KNOWLEDGE_SEARCH_LIMIT_MAX,
): KnowledgeSearchResponse {
	const rawLimit = input.limit ?? KNOWLEDGE_SEARCH_LIMIT_MAX;
	if (!Number.isFinite(rawLimit) || rawLimit <= 0) {
		return { items: [], related: [], hasMore: false, totalMatches: 0 };
	}
	const limit = Math.min(Math.floor(rawLimit), maxLimit);
	const queryTrimmed = input.query.trim();
	if (!queryTrimmed) {
		return { items: [], related: [], hasMore: false, totalMatches: 0 };
	}

	const queryLower = queryTrimmed.toLowerCase();
	const queryTokens = [...new Set(tokenizeSearchText(queryTrimmed))];
	const rawQueryTokens = [...new Set(splitRawTerms(queryTrimmed))];
	const snippetTokens = queryTokens.length > 0 ? queryTokens : rawQueryTokens;
	const entryTypeFilter =
		input.entryTypes && input.entryTypes.length > 0
			? new Set(input.entryTypes)
			: null;
	const includeSuperseded = input.includeSuperseded ?? false;
	const includeRelated = input.includeRelated ?? true;
	const docCount = Math.max(index.docs.length, 1);

	const scored: Array<{
		entry: IndexedDoc;
		score: number;
		supersededBy?: string;
	}> = [];

	for (const entry of index.docs) {
		if (input.domain && entry.doc.domain !== input.domain) continue;
		if (entryTypeFilter && !entryTypeFilter.has(entry.doc.entryType)) continue;

		const replacement = index.supersededBy.get(entry.doc.id);
		const isExactIdMatch = entry.idLower === queryLower;
		if (replacement && !includeSuperseded && !isExactIdMatch) continue;

		let lexicalScore = 0;
		let matchedTermCount = 0;

		for (const term of queryTokens) {
			let pseudoTf = 0;
			for (const field of FIELD_NAMES) {
				const stats = entry.fields[field];
				const tf = stats.termFreqs.get(term) ?? 0;
				if (tf === 0) continue;
				const { weight, b } = FIELD_PARAMS[field];
				const avgLen = index.avgFieldLens[field];
				const norm = 1 - b + b * (stats.length / avgLen);
				pseudoTf += (weight * tf) / norm;
			}
			if (pseudoTf <= 0) continue;
			matchedTermCount += 1;
			const df = index.docFreq.get(term) ?? 0;
			const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5));
			lexicalScore += (idf * pseudoTf * (BM25F_K1 + 1)) / (BM25F_K1 + pseudoTf);
		}

		let boost = 0;
		if (isExactIdMatch) {
			boost += EXACT_ID_BOOST;
		} else if (queryLower.length >= 3 && entry.idLower.startsWith(queryLower)) {
			boost += PREFIX_ID_BOOST;
		} else if (queryLower.length >= 4 && entry.idLower.includes(queryLower)) {
			boost += SUBSTR_ID_BOOST;
		}
		if (queryLower.length >= 4 && entry.titleLower.includes(queryLower)) {
			boost += TITLE_PHRASE_BOOST;
		}
		if (
			queryLower.length >= 4 &&
			entry.useWhenLower.length > 0 &&
			entry.useWhenLower.includes(queryLower)
		) {
			boost += USE_WHEN_PHRASE_BOOST;
		}

		if (lexicalScore <= 0 && boost <= 0) continue;

		const coverage =
			queryTokens.length > 1
				? 0.75 + 0.5 * (matchedTermCount / queryTokens.length)
				: 1.0;
		const totalScore = (lexicalScore + boost) * coverage * entry.prior;
		scored.push({
			entry,
			score: totalScore,
			...(replacement ? { supersededBy: replacement } : {}),
		});
	}

	scored.sort(
		(a, b) =>
			b.score - a.score ||
			(b.entry.doc.createdAtMs ?? 0) - (a.entry.doc.createdAtMs ?? 0) ||
			a.entry.doc.domain.localeCompare(b.entry.doc.domain) ||
			a.entry.doc.id.localeCompare(b.entry.doc.id),
	);

	const primary = scored.slice(0, limit);
	const primaryIds = new Set(primary.map((r) => r.entry.doc.id));
	const items: KnowledgeSearchHit[] = primary.map((r) => ({
		id: r.entry.doc.id,
		domain: r.entry.doc.domain,
		entryType: r.entry.doc.entryType,
		title: r.entry.doc.title,
		useWhen: r.entry.doc.useWhen,
		score: Number(r.score.toFixed(4)),
		snippet: extractSearchSnippet(r.entry.doc.content, snippetTokens),
		...(r.supersededBy ? { supersededBy: r.supersededBy } : {}),
	}));

	const related: KnowledgeSearchRelated[] = [];
	if (includeRelated && primary.length > 0) {
		const candidates = new Map<
			string,
			{
				score: number;
				bestVia: string;
				bestType: string;
				bestDirection: "out" | "in";
				bestContribution: number;
			}
		>();
		const seeds = primary.slice(0, MAX_RELATED_SEEDS);
		for (const seed of seeds) {
			const edges = index.adjacency.get(seed.entry.doc.id) ?? [];
			for (const edge of edges) {
				if (primaryIds.has(edge.neighborId)) continue;
				const neighbor = index.docsById.get(edge.neighborId);
				if (!neighbor) continue;
				if (!includeSuperseded && index.supersededBy.has(edge.neighborId)) {
					continue;
				}
				const degree = index.degrees.get(edge.neighborId) ?? 1;
				const contribution = (seed.score * edge.weight) / Math.sqrt(1 + degree);
				const existing = candidates.get(edge.neighborId);
				if (!existing) {
					candidates.set(edge.neighborId, {
						score: contribution,
						bestVia: seed.entry.doc.id,
						bestType: edge.citationType,
						bestDirection: edge.direction,
						bestContribution: contribution,
					});
				} else {
					existing.score += contribution;
					if (contribution > existing.bestContribution) {
						existing.bestContribution = contribution;
						existing.bestVia = seed.entry.doc.id;
						existing.bestType = edge.citationType;
						existing.bestDirection = edge.direction;
					}
				}
			}
		}

		const rankedRelated = [...candidates.entries()].sort(
			(a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]),
		);
		for (const [neighborId, info] of rankedRelated.slice(
			0,
			KNOWLEDGE_SEARCH_RELATED_MAX,
		)) {
			const doc = index.docsById.get(neighborId)?.doc;
			if (!doc) continue;
			related.push({
				id: doc.id,
				domain: doc.domain,
				entryType: doc.entryType,
				title: doc.title,
				useWhen: doc.useWhen,
				via: info.bestVia,
				citationType: info.bestType,
				direction: info.bestDirection,
			});
		}
	}

	return {
		items,
		related,
		hasMore: scored.length > limit,
		totalMatches: scored.length,
	};
}

/** Execute pure 5-field BM25F search capped at `KNOWLEDGE_SEARCH_LIMIT_MAX` (20) with 1-hop `related`. */
export function searchKnowledgeIndex(
	index: KnowledgeSearchIndex,
	input: KnowledgeSearchInput,
): KnowledgeSearchResponse {
	return rankKnowledgeIndex(index, input, KNOWLEDGE_SEARCH_LIMIT_MAX);
}

/** Ukkonen-banded Levenshtein distance in O(n * maxDist) worst-case time. */
function boundedEditDistance(a: string, b: string, maxDist: number): number {
	if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;
	const sentinel = maxDist + 1;
	const cols = b.length + 1;
	let prev = new Array<number>(cols).fill(sentinel);
	let curr = new Array<number>(cols).fill(sentinel);
	for (let j = 0; j <= Math.min(b.length, maxDist); j += 1) prev[j] = j;
	for (let i = 1; i <= a.length; i += 1) {
		const jStart = Math.max(1, i - maxDist);
		const jEnd = Math.min(b.length, i + maxDist);
		curr.fill(sentinel);
		if (i <= maxDist) curr[0] = i;
		let rowMin = curr[0] ?? sentinel;
		for (let j = jStart; j <= jEnd; j += 1) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			const up = prev[j] ?? sentinel;
			const left = curr[j - 1] ?? sentinel;
			const diag = prev[j - 1] ?? sentinel;
			const val = Math.min(up + 1, left + 1, diag + cost);
			curr[j] = val;
			if (val < rowMin) rowMin = val;
		}
		if (rowMin > maxDist) return sentinel;
		const swap = prev;
		prev = curr;
		curr = swap;
	}
	return prev[b.length] ?? sentinel;
}

function buildBigramCounts(raw: string): {
	readonly counts: Map<string, number>;
	readonly total: number;
} {
	const cleaned = raw.replace(/[^a-z0-9]/g, "");
	const counts = new Map<string, number>();
	if (cleaned.length < 2) return { counts, total: 0 };
	for (let i = 0; i < cleaned.length - 1; i += 1) {
		const g = cleaned.slice(i, i + 2);
		counts.set(g, (counts.get(g) ?? 0) + 1);
	}
	return { counts, total: cleaned.length - 1 };
}

function bigramDiceAgainst(
	slugBigrams: ReadonlyMap<string, number>,
	slugTotal: number,
	candidate: string,
): number {
	const s2 = candidate.replace(/[^a-z0-9]/g, "");
	if (slugTotal === 0 || s2.length < 2) return 0;
	const used = new Map<string, number>();
	let overlap = 0;
	for (let i = 0; i < s2.length - 1; i += 1) {
		const g = s2.slice(i, i + 2);
		const cap = slugBigrams.get(g) ?? 0;
		if (cap === 0) continue;
		const seen = used.get(g) ?? 0;
		if (seen < cap) {
			overlap += 1;
			used.set(g, seen + 1);
		}
	}
	return (2 * overlap) / (slugTotal + s2.length - 1);
}

/**
 * Threshold-gated near-match ID suggestions for 404 recovery (`THRESHOLD_GATED_DID_YOU_MEAN`).
 * Reads `id`, `title`, and `useWhen` only (never `content`). Returns `[]` for unrelated/foreign IDs.
 */
export function suggestKnowledgeIdsFromIndex(
	index: KnowledgeSearchIndex,
	missingId: string,
	opts?: { limit?: number },
): string[] {
	const slug = missingId
		.trim()
		.toLowerCase()
		.replace(/^knowledge:/, "");
	if (slug.length < 3 || slug.length > KNOWLEDGE_SUGGEST_ID_MAX_CHARS) {
		return [];
	}

	const limit = Math.min(
		Math.max(1, opts?.limit ?? KNOWLEDGE_SUGGESTIONS_MAX),
		KNOWLEDGE_SUGGESTIONS_MAX,
	);
	const queryTokens = tokenizeSlugRaw(slug);
	const queryTokenSet = new Set(queryTokens);
	const { counts: slugBigrams, total: slugBigramTotal } =
		buildBigramCounts(slug);

	const scored: Array<{ id: string; score: number }> = [];
	for (const entry of index.docs) {
		if (entry.idLower === slug) continue;
		if (index.supersededBy.has(entry.doc.id)) continue;

		const maxLen = Math.max(slug.length, entry.idLower.length);
		const editCap = maxLen >= 10 ? 3 : maxLen >= 6 ? 2 : 1;
		const dist = boundedEditDistance(slug, entry.idLower, editCap);
		const editSim = dist <= editCap ? 1 - dist / maxLen : 0;

		const idPrefix =
			slug.length >= 6 && entry.idLower.startsWith(`${slug}-`)
				? slug.length / maxLen
				: 0;

		let sharedId = 0;
		let sharedTitle = 0;
		let sharedUseWhen = 0;
		for (const token of queryTokenSet) {
			if (entry.idTokens.has(token)) sharedId += 1;
			if (entry.titleTokens.has(token)) sharedTitle += 1;
			if (entry.useWhenTokens.has(token)) sharedUseWhen += 1;
		}

		const idDice =
			queryTokenSet.size + entry.idTokens.size > 0
				? (2 * sharedId) / (queryTokenSet.size + entry.idTokens.size)
				: 0;
		const titleRecall =
			queryTokenSet.size > 0 ? sharedTitle / queryTokenSet.size : 0;
		const titleDice =
			queryTokenSet.size + entry.titleTokens.size > 0
				? (2 * sharedTitle) / (queryTokenSet.size + entry.titleTokens.size)
				: 0;
		const useWhenRecall =
			queryTokenSet.size > 0 ? sharedUseWhen / queryTokenSet.size : 0;
		const bDice = bigramDiceAgainst(
			slugBigrams,
			slugBigramTotal,
			entry.idLower,
		);

		// Require strong lexical token overlap or tight edit distance on slug.
		const hasTightEdit = editSim >= 0.72;
		const hasStrongIdOverlap =
			sharedId >= 1 && (idDice >= 0.6 || (idPrefix >= 0.45 && sharedId >= 2));
		const hasStrongTitleOverlap =
			queryTokenSet.size >= 2 && titleRecall >= 0.75 && titleDice >= 0.6;
		if (!hasTightEdit && !hasStrongIdOverlap && !hasStrongTitleOverlap) {
			continue;
		}

		const slugScore = Math.max(
			editSim,
			bDice * 0.85,
			idDice * 0.92,
			idPrefix * 0.9,
		);
		const metaBoost =
			(sharedId > 0 || hasTightEdit || hasStrongTitleOverlap
				? titleRecall * 0.25 + useWhenRecall * 0.1
				: 0) + (titleDice >= 0.6 ? 0.1 : 0);
		const total = slugScore + metaBoost;

		if (total >= 0.5) {
			scored.push({ id: entry.doc.id, score: total });
		}
	}

	scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
	return scored.slice(0, limit).map((s) => s.id);
}

/**
 * Pure filter over projected routing rows (`listKnowledgeIndex`).
 * When `useWhenOnly` is true (default, matching `GET /api/v1/knowledge/index`), `q` matches
 * `useWhen` only and null triggers never match (`Q_MATCHES_USEWHEN_ONLY`).
 */
export function filterKnowledgeIndexRows(
	rows: readonly KnowledgeIndexEntry[],
	opts?: {
		domain?: string;
		q?: string;
		limit?: number;
		useWhenOnly?: boolean;
	},
): KnowledgeIndexEntry[] {
	const limit = opts?.limit ?? 500;
	if (!Number.isFinite(limit) || limit <= 0) return [];
	const domain = opts?.domain;
	const needle = opts?.q?.trim().toLowerCase() ?? "";
	const useWhenOnly = opts?.useWhenOnly ?? true;
	const queryTokens = !useWhenOnly && needle ? tokenizeSearchText(needle) : [];

	const matched: KnowledgeIndexEntry[] = [];
	for (const row of rows) {
		if (domain && row.domain !== domain) continue;
		if (needle) {
			if (useWhenOnly) {
				if (!row.useWhen?.toLowerCase().includes(needle)) continue;
			} else {
				const hay = `${row.id} ${row.title} ${row.useWhen ?? ""}`.toLowerCase();
				if (queryTokens.length > 0) {
					const hayTokens = new Set(tokenizeSearchText(hay));
					const allMatch = queryTokens.every(
						(t) => hayTokens.has(t) || hay.includes(t),
					);
					if (!allMatch) continue;
				} else if (!hay.includes(needle)) {
					continue;
				}
			}
		}
		matched.push(row);
		if (matched.length >= limit) break;
	}
	return matched;
}
