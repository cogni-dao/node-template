// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
/**
 * `no-inline-history-rules@1`: a pure, deterministic marker scorer. A work item or a
 * knowledge atom states the current record; the story of how we got here lives
 * in history. A line that carries inline history is a marker line. It
 * detects marker lines only and cannot tell whether a record is true. It reads
 * text only; no SQL, no clock, no NLP library. A change to any marker, list or limit
 * here is a version bump of the rule set and of the `no-inline-history@1` calculator.
 *
 * Fenced code, checklist lines and link-only lines never match. A `dated_line`
 * counts only when one field holds two or more, so one deadline or approval
 * date passes. `Status`, `State`, `Due` and `Owner` are never labels.
 */
export const NO_INLINE_HISTORY_RULES_VERSION = "no-inline-history-rules@1";
export type NoInlineHistorySubject = "work-items" | "atoms";

/** Marker codes in reporting order. */
export const NO_INLINE_HISTORY_RULES = [
	"dated_line",
	"label_line",
	"revision_tag",
	"caps_marker",
	"review_transcript",
	"strikethrough",
] as const;
export type NoInlineHistoryRule = (typeof NO_INLINE_HISTORY_RULES)[number];

/** Scored fields of each subject. */
export const NO_INLINE_HISTORY_FIELDS = {
	"work-items": ["title", "summary", "outcome"],
	atoms: ["title", "use_when", "content"],
} as const;

/** A scored field longer than this many characters fails its row. */
export const NO_INLINE_HISTORY_MAX_FIELD_CHARS = 100_000;
/** A line of 100 characters or fewer that ends with `:` and holds a date is a dated line. */
const DATED_HEADER_MAX_CHARS = 100;

const LINE_BREAKS = /\r\n?/g;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** One line of a field, with whether a fence covers it. */
interface Line {
	text: string;
	fenced: boolean;
}

/** Split a field into lines and mark the ones a closed code fence covers. */
function toLines(text: string): Line[] {
	const raw = text.replace(LINE_BREAKS, "\n").split("\n");
	const lines: Line[] = raw.map((t) => ({ text: t, fenced: false }));
	for (let i = 0; i < raw.length; i++) {
		const open = FENCE_OPEN.exec(raw[i] ?? "");
		if (!open) continue;
		const marks = open[1] ?? "";
		const info = open[2] ?? "";
		// A backtick fence never carries a backtick in its info string.
		if (marks[0] === "`" && info.includes("`")) continue;
		const closer = new RegExp(`^ {0,3}\\${marks[0]}{${marks.length},}\\s*$`);
		let close = -1;
		for (let j = i + 1; j < raw.length; j++)
			if (closer.test(raw[j] ?? "")) {
				close = j;
				break;
			}
		// An unclosed fence is not a fence; its opening line stays prose.
		if (close < 0) continue;
		for (let k = i; k <= close; k++) (lines[k] as Line).fenced = true;
		i = close;
	}
	return lines;
}

const DATE = /\d{4}-\d{2}-\d{2}/;
/** A label is a whole word, then optional spaces, then `:`, `(` or a digit: `Update 3` yes, `Log4j` no. */
const LABEL =
	/^(?:Update|Progress|Changelog|Revision|Review|Pivot|Log)\b *(?::|\(|\d)/;
const REVISION_WORD = /\brev(?:ision)?\s+\d+\b/i;
/** A bare `r7`: never part of a path, an identifier or a decimal. */
const REVISION_BARE = /(?<![\w/.#:@-])r\d{1,3}(?![\w/-]|\.\d)/;
const DESIGN_VERSION = /\bDESIGN v\d+\b/;
const CAPS = /\b(?:DESIGN REVIEW|PROPOSED PIVOT|PIVOT|CHECKPOINT)\b/;
const VERDICT = /^(?:Verdict|APPROVE|REQUEST CHANGES)[.:]/;
const REVIEWER_OPENER = /^(?:Independent|Fresh|Third)\b/;
const STRIKE = /~~[^~\n]+?~~/;
const CHECKLIST = /^\[[ xX]\](?:\s|$)/;
const LINK = /!?\[[^\]]*\]\([^)]*\)|<?https?:\/\/[^\s>)]+>?/g;
const LINK_LEFTOVER = /^[\s,;:.·|•()[\]–—-]*$/;

/**
 * The text of one line after its list, quote, heading and bold marks, or null
 * when the line can never match: a checklist line or a link-only line.
 */
function bodyOf(text: string): string | null {
	let body = text.trimStart();
	for (let pass = 0; pass < 6; pass++) {
		const next = body
			.replace(/^(?:>\s?|#{1,6}\s+)/, "")
			.replace(/^(?:[-*+]|\d{1,9}[.)])\s+/, "")
			.trimStart();
		if (next === body) break;
		body = next;
	}
	if (CHECKLIST.test(body)) return null;
	const links = body.match(LINK);
	if (links && LINK_LEFTOVER.test(body.replace(LINK, ""))) return null;
	return body
		.replace(/\*+/g, "")
		// Paired `__bold__` at word boundaries only; `__init__` stays whole.
		.replace(/(?<!\w)__(?=\S)([^_]*\s[^_]*?)(?<=\S)__(?!\w)/g, "$1")
		// A line that opens with bold underscores around a single word.
		.replace(/^__+(?=\S)/, "")
		.trim();
}

/** Codes one line matches before the dated-line count is applied. */
function codesOf(body: string): NoInlineHistoryRule[] {
	const codes: NoInlineHistoryRule[] = [];
	if (/^\d{4}-\d{2}-\d{2}/.test(body)) codes.push("dated_line");
	else if (
		body.length <= DATED_HEADER_MAX_CHARS &&
		body.endsWith(":") &&
		DATE.test(body)
	)
		codes.push("dated_line");
	if (LABEL.test(body)) codes.push("label_line");
	if (
		REVISION_WORD.test(body) ||
		REVISION_BARE.test(body) ||
		DESIGN_VERSION.test(body)
	)
		codes.push("revision_tag");
	if (CAPS.test(body)) codes.push("caps_marker");
	if (
		VERDICT.test(body) ||
		(REVIEWER_OPENER.test(body) && /reviewer/i.test(body.slice(0, 40)))
	)
		codes.push("review_transcript");
	if (STRIKE.test(body)) codes.push("strikethrough");
	return codes;
}

/** One marker line of a field: its position and the codes it matches. */
export interface MarkerLine {
	/** Zero-based line index in the field. */
	line: number;
	codes: NoInlineHistoryRule[];
}

/** Every marker line of one field. A lone dated line is a date, not a marker. */
export function markerLines(text: string | null | undefined): MarkerLine[] {
	const found: MarkerLine[] = [];
	const lines = toLines(text ?? "");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (!line || line.fenced) continue;
		const body = bodyOf(line.text);
		if (body === null || body === "") continue;
		const codes = codesOf(body);
		if (codes.length) found.push({ line: i, codes });
	}
	const dated = found.filter((m) => m.codes.includes("dated_line")).length;
	if (dated >= 2) return found;
	return found
		.map((m) => ({ ...m, codes: m.codes.filter((c) => c !== "dated_line") }))
		.filter((m) => m.codes.length > 0);
}

/** Scored text of one row. Absent fields are null or undefined. */
export interface NoInlineHistoryFields {
	title?: string | null | undefined;
	/** Work items only. */
	summary?: string | null | undefined;
	/** Work items only. */
	outcome?: string | null | undefined;
	/** Atoms only. */
	use_when?: string | null | undefined;
	/** Atoms only. */
	content?: string | null | undefined;
	/** A source flagged a field over the cap and sent it absent. */
	oversize?: boolean | undefined;
}
export interface NoInlineHistoryScore {
	/** Every marker code the row holds, in reporting order. */
	broken: NoInlineHistoryRule[];
	/** The row holds a field over the cap, which fails it. */
	oversize: boolean;
	/** Marker lines across every scored field. */
	markerLines: number;
}

/** Score one row: it passes when it has no marker line and no oversize field. */
export function scoreNoInlineHistory(
	subject: NoInlineHistorySubject,
	fields: NoInlineHistoryFields,
): NoInlineHistoryScore {
	const held = new Set<NoInlineHistoryRule>();
	let lines = 0;
	let oversize = fields.oversize === true;
	for (const name of NO_INLINE_HISTORY_FIELDS[subject]) {
		const value = fields[name] ?? "";
		if (value.length > NO_INLINE_HISTORY_MAX_FIELD_CHARS) {
			oversize = true;
			continue;
		}
		const found = markerLines(value);
		lines += found.length;
		for (const m of found) for (const c of m.codes) held.add(c);
	}
	return {
		broken: NO_INLINE_HISTORY_RULES.filter((r) => held.has(r)),
		oversize,
		markerLines: lines,
	};
}

/** True when the row has no marker line and no oversize field. */
export function passesNoInlineHistory(score: NoInlineHistoryScore): boolean {
	return score.broken.length === 0 && !score.oversize;
}

const APPROVED = /^(Goal|Done when) = (?=\S)/;
/** Whether an outcome holds an approved `Goal =` line and a `Done when =` line. Evidence only. */
export function approvedLines(outcome: string | null | undefined): {
	goal: boolean;
	doneWhen: boolean;
} {
	let goal = false;
	let doneWhen = false;
	for (const line of toLines(outcome ?? "")) {
		if (line.fenced) continue;
		const m = APPROVED.exec(line.text);
		if (m?.[1] === "Goal") goal = true;
		else if (m) doneWhen = true;
	}
	return { goal, doneWhen };
}

/** A scored row as the summary reads it. */
export interface NoInlineHistoryRow {
	id: string;
	broken: readonly NoInlineHistoryRule[];
	oversize: boolean;
	missingGoal?: boolean;
	missingDoneWhen?: boolean;
}
export interface NoInlineHistorySummary {
	subject: NoInlineHistorySubject;
	evaluated: number;
	passing: number;
	/** Rows holding each marker code. */
	ruleCounts: Array<{ rule: NoInlineHistoryRule; rows: number }>;
	oversize: number;
	/** Work items only; evidence, never part of the value. */
	missingGoal: number;
	missingDoneWhen: number;
	/** Up to 10 worst rows: most codes held, then id. */
	worst: Array<{ id: string; codes: string[] }>;
	/** 100 x passing / evaluated; null when nothing was evaluated. */
	percent: number | null;
}

/** Fold scored rows into the KPI value and its evidence. Input order never matters. */
export function summarizeNoInlineHistory(
	subject: NoInlineHistorySubject,
	rows: ReadonlyArray<NoInlineHistoryRow>,
): NoInlineHistorySummary {
	const ruleCounts = NO_INLINE_HISTORY_RULES.map((rule) => ({ rule, rows: 0 }));
	let passing = 0;
	let oversize = 0;
	let missingGoal = 0;
	let missingDoneWhen = 0;
	const failing: Array<{ id: string; codes: string[] }> = [];
	for (const row of rows) {
		for (const entry of ruleCounts)
			if (row.broken.includes(entry.rule)) entry.rows++;
		if (row.oversize) oversize++;
		if (row.missingGoal) missingGoal++;
		if (row.missingDoneWhen) missingDoneWhen++;
		const codes: string[] = NO_INLINE_HISTORY_RULES.filter((r) => row.broken.includes(r));
		if (row.oversize) codes.push("oversize");
		if (codes.length === 0) passing++;
		else failing.push({ id: row.id, codes });
	}
	failing.sort(
		(a, b) =>
			b.codes.length - a.codes.length ||
			(a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
	);
	return {
		subject,
		evaluated: rows.length,
		passing,
		ruleCounts,
		oversize,
		missingGoal,
		missingDoneWhen,
		worst: failing.slice(0, 10),
		percent: rows.length === 0 ? null : (100 * passing) / rows.length,
	};
}

/** An id is a label here; keep the line format stable for any stored value. */
export function evidenceLabel(id: string): string {
	return id.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
}

/** Evidence strings of one summary. They carry ids and counts, never row text. */
export function noInlineHistoryEvidenceRefs(summary: NoInlineHistorySummary): string[] {
	return [
		`rules:${NO_INLINE_HISTORY_RULES_VERSION}`,
		`counts:evaluated=${summary.evaluated};passing=${summary.passing}`,
		...summary.ruleCounts.map((r) => `rule:${r.rule}=${r.rows}`),
		`rule:oversize=${summary.oversize}`,
		...(summary.subject === "work-items"
			? [
					`missing_goal=${summary.missingGoal};missing_done_when=${summary.missingDoneWhen}`,
				]
			: []),
		...summary.worst.map(
			(w) => `worst:${evidenceLabel(w.id)}:${w.codes.join("+")}`,
		),
	];
}

// ---------------------------------------------------------------------------
// no-inline-history-rules@2: adds `human_quote_attribution` while keeping @1
// untouched for overlap comparisons (metrics-expert §6).
// ---------------------------------------------------------------------------

export const NO_INLINE_HISTORY_RULES_V2_VERSION = "no-inline-history-rules@2";
export const NO_INLINE_HISTORY_RULES_V2 = [
	...NO_INLINE_HISTORY_RULES,
	"human_quote_attribution",
] as const;
export type NoInlineHistoryRuleV2 = (typeof NO_INLINE_HISTORY_RULES_V2)[number];

export interface NoInlineHistoryV2Options {
	/** Optional node-specific human speaker names (never hardcoded in defaults). */
	names?: readonly string[] | undefined;
}

export interface HumanQuoteAttributionMatch {
	/** Zero-based line index in the field. */
	line: number;
	/** Original trimmed line text (for multiset comparison in callers). */
	text: string;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Exact-length CommonMark inline backtick-run scanner; replaces spans with one space. */
function stripInlineCode(line: string): string {
	let out = "";
	for (let i = 0; i < line.length; ) {
		if (line[i] !== "`") {
			out += line[i] as string;
			i += 1;
			continue;
		}
		let ticks = 0;
		while (i + ticks < line.length && line[i + ticks] === "`") ticks += 1;
		const contentStart = i + ticks;
		let closeIndex = -1;
		for (let j = contentStart; j < line.length; ) {
			if (line[j] !== "`") {
				j += 1;
				continue;
			}
			let run = 0;
			while (j + run < line.length && line[j + run] === "`") run += 1;
			if (run === ticks) {
				closeIndex = j;
				break;
			}
			j += run;
		}
		if (closeIndex !== -1) {
			out += " ";
			i = closeIndex + ticks;
		} else {
			out += line.slice(i, contentStart);
			i = contentStart;
		}
	}
	return out;
}

/** Strip Markdown link destinations first, then delimiter-safe bare URLs. */
function stripUrls(line: string): string {
	return line
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "[$1]()")
		.replace(/https?:\/\/[^\s"“”<>)\]]+/gi, " ");
}

/**
 * Normalize line-leading Markdown wrappers without skipping checklists or link lines
 * (unlike `bodyOf` for @1). Strips paired `**...**` and non-identifier `__...__`.
 */
function normalizeQuoteLine(line: string): string {
	let s = line.trimStart();
	for (let pass = 0; pass < 6; pass++) {
		const next = s
			.replace(/^(?:>\s?|#{1,6}\s+)/, "")
			.replace(/^(?:[-*+]|\d{1,9}[.)])\s+/, "")
			.replace(/^\[[ xX]\](?:[ \t]+|$)/, "")
			.replace(/^\*\*([^*]+)\*\*/, "$1")
			.replace(/^__([^_\s](?:[^_]*\s[^_]*|[^_\s]*:))__(?!\w)/, "$1")
			.trimStart();
		if (next === s) break;
		s = next;
	}
	return s
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/(?<!\w)__([^_\s](?:[^_]*\s[^_]*|[^_\s]*:))__(?!\w)/g, "$1")
		.trimStart();
}

function buildQuotePatterns(names: readonly string[] | undefined): {
	lineStart: RegExp[];
	anywhere: RegExp[];
} {
	const escapedNames = (names ?? [])
		.map((n) => n.trim())
		.filter((n) => n.length > 0)
		.map(escapeRegExp);
	const speakers = [...escapedNames, "CEO", "human", "user"].join("|");
	const colonSpeakers = [...escapedNames, "CEO"].join("|");
	return {
		lineStart: [
			new RegExp(
				`^(?:${speakers})[ \\t]*(?:\\([ \\t]*\\d{4}-\\d{2}-\\d{2}[^)]*\\)|\\d{4}-\\d{2}-\\d{2})[ \\t]*:?`,
				"i",
			),
			new RegExp(`^(?:${colonSpeakers}):[ \\t]`, "i"),
			new RegExp(
				`^Goal[ \\t]*\\([ \\t]*(?:${speakers})\\b[^)]*(?:\\d{4}-\\d{2}-\\d{2}|:)`,
				"i",
			),
			/^User[ \t]+scope[ \t]*=/i,
		],
		anywhere: [
			/\b(?:his|her|their|your)[ \t]+latest[ \t]+words\b/i,
			/\bwith[ \t]+your[ \t]+words[ \t]+written\b/i,
			new RegExp(`\\bper[ \\t]+(?:${colonSpeakers})\\b`, "i"),
		],
	};
}

function hasQuotedGoalPair(norm: string): boolean {
	if (!/^Goal\b/i.test(norm)) return false;
	const pair = /["“]([^"”]*)["”]/g;
	for (let m = pair.exec(norm); m !== null; m = pair.exec(norm)) {
		const inner = m[1] ?? "";
		if (
			inner.length >= 20 &&
			inner.trim().split(/\s+/).filter(Boolean).length >= 3
		) {
			return true;
		}
	}
	return false;
}

/**
 * Pure detector for `human_quote_attribution` under `no-inline-history-rules@2`.
 * Skips closed fenced code blocks and exact-length inline code spans; does not
 * skip checklists or link-bearing speaker lines.
 */
export function humanQuoteAttributionLines(
	text: string | null | undefined,
	options?: NoInlineHistoryV2Options,
): HumanQuoteAttributionMatch[] {
	const patterns = buildQuotePatterns(options?.names);
	const matches: HumanQuoteAttributionMatch[] = [];
	const lines = toLines(text ?? "");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (!line || line.fenced) continue;
		const cleaned = stripUrls(stripInlineCode(line.text));
		const norm = normalizeQuoteLine(cleaned);
		if (
			patterns.lineStart.some((re) => re.test(norm)) ||
			hasQuotedGoalPair(norm) ||
			patterns.anywhere.some((re) => re.test(cleaned))
		) {
			matches.push({ line: i, text: line.text.trim() });
		}
	}
	return matches;
}

export interface MarkerLineV2 {
	line: number;
	codes: NoInlineHistoryRuleV2[];
}

/** All @1 marker lines plus `human_quote_attribution` (fires on >=1 match per field). */
export function markerLinesV2(
	text: string | null | undefined,
	options?: NoInlineHistoryV2Options,
): MarkerLineV2[] {
	const byLine = new Map<number, Set<NoInlineHistoryRuleV2>>();
	for (const m of markerLines(text)) {
		byLine.set(m.line, new Set(m.codes));
	}
	for (const q of humanQuoteAttributionLines(text, options)) {
		const existing = byLine.get(q.line) ?? new Set<NoInlineHistoryRuleV2>();
		existing.add("human_quote_attribution");
		byLine.set(q.line, existing);
	}
	return [...byLine.entries()]
		.sort(([a], [b]) => a - b)
		.map(([line, set]) => ({
			line,
			codes: NO_INLINE_HISTORY_RULES_V2.filter((r) => set.has(r)),
		}));
}

export interface NoInlineHistoryScoreV2 {
	broken: NoInlineHistoryRuleV2[];
	oversize: boolean;
	markerLines: number;
}

export function scoreNoInlineHistoryV2(
	subject: NoInlineHistorySubject,
	fields: NoInlineHistoryFields,
	options?: NoInlineHistoryV2Options,
): NoInlineHistoryScoreV2 {
	const held = new Set<NoInlineHistoryRuleV2>();
	let lines = 0;
	let oversize = fields.oversize === true;
	for (const name of NO_INLINE_HISTORY_FIELDS[subject]) {
		const value = fields[name] ?? "";
		if (value.length > NO_INLINE_HISTORY_MAX_FIELD_CHARS) {
			oversize = true;
			continue;
		}
		const found = markerLinesV2(value, options);
		lines += found.length;
		for (const m of found) for (const c of m.codes) held.add(c);
	}
	return {
		broken: NO_INLINE_HISTORY_RULES_V2.filter((r) => held.has(r)),
		oversize,
		markerLines: lines,
	};
}

export function passesNoInlineHistoryV2(score: NoInlineHistoryScoreV2): boolean {
	return score.broken.length === 0 && !score.oversize;
}

export interface NoInlineHistoryRowV2 {
	id: string;
	broken: readonly NoInlineHistoryRuleV2[];
	oversize: boolean;
	missingGoal?: boolean;
	missingDoneWhen?: boolean;
}

export interface NoInlineHistorySummaryV2 {
	subject: NoInlineHistorySubject;
	evaluated: number;
	passing: number;
	ruleCounts: Array<{ rule: NoInlineHistoryRuleV2; rows: number }>;
	oversize: number;
	missingGoal: number;
	missingDoneWhen: number;
	worst: Array<{ id: string; codes: string[] }>;
	percent: number | null;
}

export function summarizeNoInlineHistoryV2(
	subject: NoInlineHistorySubject,
	rows: ReadonlyArray<NoInlineHistoryRowV2>,
): NoInlineHistorySummaryV2 {
	const ruleCounts = NO_INLINE_HISTORY_RULES_V2.map((rule) => ({ rule, rows: 0 }));
	let passing = 0;
	let oversize = 0;
	let missingGoal = 0;
	let missingDoneWhen = 0;
	const failing: Array<{ id: string; codes: string[] }> = [];
	for (const row of rows) {
		for (const entry of ruleCounts)
			if (row.broken.includes(entry.rule)) entry.rows++;
		if (row.oversize) oversize++;
		if (row.missingGoal) missingGoal++;
		if (row.missingDoneWhen) missingDoneWhen++;
		const codes: string[] = NO_INLINE_HISTORY_RULES_V2.filter((r) =>
			row.broken.includes(r),
		);
		if (row.oversize) codes.push("oversize");
		if (codes.length === 0) passing++;
		else failing.push({ id: row.id, codes });
	}
	failing.sort(
		(a, b) =>
			b.codes.length - a.codes.length ||
			(a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
	);
	return {
		subject,
		evaluated: rows.length,
		passing,
		ruleCounts,
		oversize,
		missingGoal,
		missingDoneWhen,
		worst: failing.slice(0, 10),
		percent: rows.length === 0 ? null : (100 * passing) / rows.length,
	};
}

export function noInlineHistoryEvidenceRefsV2(
	summary: NoInlineHistorySummaryV2,
): string[] {
	return [
		`rules:${NO_INLINE_HISTORY_RULES_V2_VERSION}`,
		`counts:evaluated=${summary.evaluated};passing=${summary.passing}`,
		...summary.ruleCounts.map((r) => `rule:${r.rule}=${r.rows}`),
		`rule:oversize=${summary.oversize}`,
		...(summary.subject === "work-items"
			? [
					`missing_goal=${summary.missingGoal};missing_done_when=${summary.missingDoneWhen}`,
				]
			: []),
		...summary.worst.map(
			(w) => `worst:${evidenceLabel(w.id)}:${w.codes.join("+")}`,
		),
	];
}
