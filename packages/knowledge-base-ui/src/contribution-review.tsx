// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/knowledge-base-ui/contribution-review`
 * Purpose: Pure presentational review primitives for knowledge contributions:
 *   zero-dep LCS unified line diff, parity banner, commit log + audit strip,
 *   and entry diff cards with metadata diffs and HTML/Markdown preview toggles.
 * Scope: Presentation only. Hosts own fetching, auth, Markdown/HTML renderers,
 *   and router link components. Uses semantic theme tokens only; browser-safe.
 * Invariants: PURE_PRESENTATIONAL, ZERO_RAW_PALETTE, MOBILE_360_FIRST.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-write-contract, https://node-template.cognidao.org/knowledge/frontend-development
 * @public
 */

"use client";

import {
	type ReactElement,
	type ReactNode,
	useEffect,
	useMemo,
	useState,
} from "react";

import {
	type CitationDiffEdge,
	CitationEdgeList,
	type CitationLinkComponent,
	type ContributionDiffRowLike,
	DefaultCitationLink,
	groupContributionChanges,
} from "./citation-links.js";
import { cn } from "./cn.js";
import { KnowledgeUseWhen } from "./knowledge-use-when.js";
import { RelativeTime } from "./relative-time.js";

/** One line in a unified diff or collapsed context gap. */
export interface DiffLine {
	readonly kind: "context" | "added" | "removed" | "gap";
	readonly text: string;
	readonly oldLine?: number | undefined;
	readonly newLine?: number | undefined;
	readonly omittedCount?: number | undefined;
	readonly key?: string | undefined;
}

/** Structural parity issue shape matching `TocParityIssue` without runtime dep. */
export interface ParityIssueLike {
	readonly entryId: string;
	readonly targetId: string;
	readonly code: "missing_target" | "missing_citation" | "unlinked_citation";
	readonly severity: "error" | "warning";
	readonly inTable: boolean;
	readonly introducedByDiff?: boolean | undefined;
	readonly message: string;
}

/** Structural parity report shape matching `TocCitationParityReport`. */
export interface ParityReportLike {
	readonly ok: boolean;
	readonly checkedEntries: number;
	readonly sameHubLinks: number;
	readonly missingCitations: number;
	readonly missingTargets: number;
	readonly unlinkedCitations: number;
	readonly truncated?: boolean | undefined;
	readonly issues: readonly ParityIssueLike[];
}

/** Structural commit record shape matching `ContributionCommitRecord`. */
export interface ContributionCommitLike {
	readonly contributionId: string;
	readonly seq: number;
	readonly commitHash: string;
	readonly principalKind: "agent" | "user";
	readonly principalId: string;
	readonly authSource: "bearer" | "session";
	readonly message: string;
	readonly editCount: number;
	readonly sourceRef: string;
	readonly createdAt: string;
}

/** Structural audit metadata matching `ContributionRecord` fields. */
export interface ContributionAuditLike {
	readonly branch: string;
	readonly baseCommit: string;
	readonly headCommit: string | null;
	readonly mergedCommit: string | null;
	readonly closedReason: string | null;
	readonly resolvedAt: string | null;
	readonly resolvedBy: string | null;
	readonly idempotencyKey?: string | null | undefined;
}

const MAX_LCS_CELLS = 160_000;

/**
 * Zero-dependency LCS line diff with context folding. Falls back to a linear
 * prefix/suffix split when inputs exceed `MAX_LCS_CELLS` so huge docs never
 * freeze the browser thread.
 */
export function computeLineDiff(
	before: string,
	after: string,
	contextLines = 3,
): DiffLine[] {
	if (before === after) return [];
	const a =
		before.length === 0 ? [] : before.replace(/\r\n?/g, "\n").split("\n");
	const b = after.length === 0 ? [] : after.replace(/\r\n?/g, "\n").split("\n");
	if (a.length === b.length && a.every((line, idx) => line === b[idx])) {
		return [];
	}

	const raw: DiffLine[] = [];

	if (a.length * b.length > MAX_LCS_CELLS) {
		let prefix = 0;
		while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
			prefix += 1;
		}
		let suffix = 0;
		while (
			suffix < a.length - prefix &&
			suffix < b.length - prefix &&
			a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
		) {
			suffix += 1;
		}
		for (let i = 0; i < prefix; i += 1) {
			raw.push({
				kind: "context",
				text: a[i] ?? "",
				oldLine: i + 1,
				newLine: i + 1,
			});
		}
		for (let i = prefix; i < a.length - suffix; i += 1) {
			raw.push({ kind: "removed", text: a[i] ?? "", oldLine: i + 1 });
		}
		for (let j = prefix; j < b.length - suffix; j += 1) {
			raw.push({ kind: "added", text: b[j] ?? "", newLine: j + 1 });
		}
		for (let k = 0; k < suffix; k += 1) {
			const ai = a.length - suffix + k;
			const bi = b.length - suffix + k;
			raw.push({
				kind: "context",
				text: a[ai] ?? "",
				oldLine: ai + 1,
				newLine: bi + 1,
			});
		}
	} else {
		const n = a.length;
		const m = b.length;
		const dp = new Int32Array((n + 1) * (m + 1));
		const stride = m + 1;
		for (let i = n - 1; i >= 0; i -= 1) {
			for (let j = m - 1; j >= 0; j -= 1) {
				dp[i * stride + j] =
					a[i] === b[j]
						? (dp[(i + 1) * stride + (j + 1)] ?? 0) + 1
						: Math.max(
								dp[(i + 1) * stride + j] ?? 0,
								dp[i * stride + (j + 1)] ?? 0,
							);
			}
		}
		let i = 0;
		let j = 0;
		while (i < n && j < m) {
			if (a[i] === b[j]) {
				raw.push({
					kind: "context",
					text: a[i] ?? "",
					oldLine: i + 1,
					newLine: j + 1,
				});
				i += 1;
				j += 1;
			} else if (
				(dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + (j + 1)] ?? 0)
			) {
				raw.push({ kind: "removed", text: a[i] ?? "", oldLine: i + 1 });
				i += 1;
			} else {
				raw.push({ kind: "added", text: b[j] ?? "", newLine: j + 1 });
				j += 1;
			}
		}
		while (i < n) {
			raw.push({ kind: "removed", text: a[i] ?? "", oldLine: i + 1 });
			i += 1;
		}
		while (j < m) {
			raw.push({ kind: "added", text: b[j] ?? "", newLine: j + 1 });
			j += 1;
		}
	}

	return foldContext(raw, contextLines);
}

function foldContext(
	lines: readonly DiffLine[],
	contextLines: number,
): DiffLine[] {
	const keep = new Uint8Array(lines.length);
	for (let i = 0; i < lines.length; i += 1) {
		if (lines[i]?.kind !== "context") {
			const start = Math.max(0, i - contextLines);
			const end = Math.min(lines.length - 1, i + contextLines);
			for (let k = start; k <= end; k += 1) keep[k] = 1;
		}
	}
	const out: DiffLine[] = [];
	let i = 0;
	let seq = 0;
	while (i < lines.length) {
		if (keep[i]) {
			const line = lines[i];
			if (line)
				out.push({
					...line,
					key: `l:${line.kind}:${line.oldLine ?? "-"}:${line.newLine ?? "-"}:${seq}`,
				});
			seq += 1;
			i += 1;
		} else {
			let end = i;
			while (end < lines.length && !keep[end]) end += 1;
			const omitted = end - i;
			if (omitted === 1) {
				const line = lines[i];
				if (line)
					out.push({
						...line,
						key: `l:${line.kind}:${line.oldLine ?? "-"}:${line.newLine ?? "-"}:${seq}`,
					});
			} else {
				out.push({
					kind: "gap",
					text: `… ${omitted} unchanged lines …`,
					omittedCount: omitted,
					key: `g:${i}:${omitted}`,
				});
			}
			seq += 1;
			i = end;
		}
	}
	return out;
}

/** Added/removed line counts computed with the same algorithm as `computeLineDiff`. */
export interface DiffStats {
	readonly added: number;
	readonly removed: number;
}

/** Count added and removed lines between `before` and `after`. */
export function computeDiffStats(before: string, after: string): DiffStats {
	const lines = computeLineDiff(before, after, 0);
	let added = 0;
	let removed = 0;
	for (const line of lines) {
		if (line.kind === "added") added += 1;
		else if (line.kind === "removed") removed += 1;
	}
	return { added, removed };
}

export interface ContributionParityBannerProps {
	readonly parity?: ParityReportLike | null | undefined;
	readonly className?: string;
}

/** Displays static link-check issues (not a quality review); renders nothing when clean. */
export function ContributionParityBanner({
	parity,
	className,
}: ContributionParityBannerProps): ReactElement | null {
	if (!parity) return null;
	const introduced = parity.issues.filter(
		(issue) => issue.severity === "error" && issue.introducedByDiff !== false,
	);
	const preexisting = parity.issues.filter(
		(issue) => issue.introducedByDiff === false,
	);
	const warnings = parity.issues.filter(
		(issue) => issue.severity === "warning" && issue.introducedByDiff !== false,
	);

	if (
		parity.ok &&
		introduced.length === 0 &&
		preexisting.length === 0 &&
		warnings.length === 0
	) {
		return null;
	}

	return (
		<div className={cn("flex min-w-0 flex-col gap-2", className)}>
			{!parity.ok && introduced.length === 0 && (
				<div
					role="alert"
					className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive text-xs"
				>
					Static link check failed (not a quality review)
					{parity.missingCitations > 0 || parity.missingTargets > 0
						? ` (${parity.missingCitations} missing citations, ${parity.missingTargets} missing targets)`
						: "."}
				</div>
			)}
			{parity.truncated && (
				<p className="text-muted-foreground text-xs">
					Static link check report truncated; inspect the full diff via API.
				</p>
			)}
			{introduced.length > 0 && (
				<div
					role="alert"
					className="flex min-w-0 flex-col gap-1.5 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive text-xs"
				>
					<p className="font-medium">
						{introduced.length} new missing link
						{introduced.length === 1 ? "" : "s"} found by static link check
						(blocking, not a quality review)
					</p>
					<ul className="flex flex-col gap-1 font-mono">
						{introduced.map((issue) => (
							<li
								key={`new:${issue.entryId}:${issue.targetId}:${issue.code}`}
								className="break-words"
							>
								{issue.entryId} → {issue.targetId} ({issue.code})
							</li>
						))}
					</ul>
				</div>
			)}
			{preexisting.length > 0 && (
				<details className="min-w-0 rounded-md border border-border/60 bg-muted/40 px-3 py-2 text-muted-foreground text-xs">
					<summary className="min-h-8 cursor-pointer font-medium leading-8">
						{preexisting.length} pre-existing static link issue
						{preexisting.length === 1 ? "" : "s"} (non-blocking, not a quality
						review)
					</summary>
					<ul className="mt-1 flex flex-col gap-1 font-mono">
						{preexisting.map((issue) => (
							<li
								key={`old:${issue.entryId}:${issue.targetId}:${issue.code}`}
								className="break-words"
							>
								{issue.entryId} → {issue.targetId} ({issue.code})
							</li>
						))}
					</ul>
				</details>
			)}
			{warnings.length > 0 && (
				<details className="min-w-0 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-warning text-xs">
					<summary className="min-h-8 cursor-pointer font-medium leading-8">
						{warnings.length} static link warning
						{warnings.length === 1 ? "" : "s"} (not a quality review)
					</summary>
					<ul className="mt-1 flex flex-col gap-1 font-mono">
						{warnings.map((issue) => (
							<li
								key={`warn:${issue.entryId}:${issue.targetId}:${issue.code}`}
								className="break-words"
							>
								{issue.entryId} → {issue.targetId} ({issue.code})
							</li>
						))}
					</ul>
				</details>
			)}
		</div>
	);
}

export interface ContributionCommitsListProps {
	readonly audit?: ContributionAuditLike | null | undefined;
	readonly commits?: readonly ContributionCommitLike[] | null | undefined;
	readonly isLoading?: boolean | undefined;
	readonly error?: string | null | undefined;
	readonly className?: string;
}

/** Keeps rejection reasons and errors visible; collapses technical metadata and commit rows into one disclosure. */
export function ContributionCommitsList({
	audit,
	commits,
	isLoading = false,
	error = null,
	className,
}: ContributionCommitsListProps): ReactElement {
	const commitCount = commits?.length ?? 0;
	const summaryLabel = isLoading
		? "Details · loading commits…"
		: commitCount > 0
			? `Details · ${commitCount} commit${commitCount === 1 ? "" : "s"}`
			: "Details";
	const cleanMerged = audit?.mergedCommit
		? audit.mergedCommit
				.trim()
				.replace(/^[({]+/, "")
				.replace(/[)}]+$/, "")
		: null;
	const hasMeta = Boolean(
		audit &&
			(audit.headCommit ||
				audit.baseCommit ||
				cleanMerged ||
				audit.resolvedBy ||
				audit.idempotencyKey),
	);
	const showDetails = hasMeta || isLoading || !error;

	return (
		<div className={cn("flex min-w-0 flex-col gap-2", className)}>
			{audit?.closedReason && (
				<div className="min-w-0 rounded-md border border-border/60 bg-muted/30 px-3 py-2 text-xs">
					<span className="font-medium text-muted-foreground uppercase tracking-wider">
						Closed reason:{" "}
					</span>
					<span className="break-words text-foreground">
						{audit.closedReason}
					</span>
				</div>
			)}
			{error && (
				<p className="text-destructive text-xs" role="alert">
					{error}
				</p>
			)}
			{showDetails && (
				<details className="min-w-0 rounded-md border border-border/60 bg-muted/20 text-xs">
					<summary className="min-h-8 cursor-pointer select-none px-3 font-medium text-muted-foreground leading-8 hover:text-foreground">
						{summaryLabel}
					</summary>
					<div className="flex min-w-0 flex-col gap-2 border-border/50 border-t px-3 py-2.5">
						{hasMeta && audit && (
							<dl className="grid min-w-0 grid-cols-1 gap-x-4 gap-y-1.5 sm:grid-cols-2">
								<AuditField
									label="Head"
									value={(audit.headCommit ?? audit.baseCommit).slice(0, 10)}
									fullValue={audit.headCommit ?? audit.baseCommit}
									mono
								/>
								{cleanMerged && (
									<AuditField
										label="Merged"
										value={cleanMerged.slice(0, 10)}
										fullValue={cleanMerged}
										mono
									/>
								)}
								{audit.resolvedBy && (
									<AuditField
										label="Resolved by"
										value={audit.resolvedBy}
										mono
									/>
								)}
								{audit.idempotencyKey && (
									<AuditField
										label="Idempotency"
										value={audit.idempotencyKey}
										mono
									/>
								)}
							</dl>
						)}
						{isLoading ? (
							<p className="text-muted-foreground text-xs" role="status">
								Loading commits…
							</p>
						) : !commits || commits.length === 0 ? (
							!error && (
								<p className="text-muted-foreground text-xs">
									No commits recorded.
								</p>
							)
						) : (
							<ol
								aria-label="Contribution commits"
								className="flex min-w-0 flex-col divide-y divide-border/50 rounded-md border border-border/60 bg-card"
							>
								{commits.map((commit) => (
									<li
										key={`${commit.contributionId}:${commit.seq}:${commit.commitHash}`}
										className="flex min-w-0 flex-col gap-0.5 px-3 py-2 text-xs sm:flex-row sm:items-center sm:justify-between sm:gap-3"
									>
										<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
											<span className="font-mono text-muted-foreground">
												#{commit.seq}
											</span>
											<span className="break-words font-medium text-foreground">
												{commit.message}
											</span>
											<span className="rounded bg-muted px-1.5 py-0.5 font-mono text-muted-foreground">
												{commit.editCount} edit
												{commit.editCount === 1 ? "" : "s"}
											</span>
										</div>
										<div className="flex shrink-0 flex-wrap items-center gap-x-2 text-muted-foreground">
											<span
												className="font-mono"
												title={`${commit.commitHash} · ${commit.principalId}`}
											>
												{commit.commitHash.slice(0, 8)}
											</span>
											<RelativeTime iso={commit.createdAt} />
										</div>
									</li>
								))}
							</ol>
						)}
					</div>
				</details>
			)}
		</div>
	);
}

function AuditField({
	label,
	value,
	fullValue,
	mono = false,
}: {
	readonly label: string;
	readonly value: string;
	readonly fullValue?: string;
	readonly mono?: boolean;
}): ReactElement {
	return (
		<div className="flex min-w-0 flex-col gap-0.5">
			<dt className="font-medium text-muted-foreground uppercase tracking-wider">
				{label}
			</dt>
			<dd
				title={fullValue ?? value}
				className={cn("break-all text-foreground", mono && "font-mono")}
			>
				{value}
			</dd>
		</div>
	);
}

export interface ContributionDiffViewProps {
	readonly entries: readonly ContributionDiffRowLike[] | null;
	readonly citations?: readonly CitationDiffEdge[] | undefined;
	readonly parity?: ParityReportLike | null | undefined;
	readonly isLoading?: boolean | undefined;
	readonly error?: string | null | undefined;
	readonly defaultExpanded?: boolean | undefined;
	readonly hrefFor: (id: string) => string;
	readonly LinkComponent?: CitationLinkComponent | undefined;
	readonly renderMarkdown: (content: string) => ReactNode;
	readonly renderHtml: (html: string, title: string) => ReactNode;
	readonly className?: string;
}

function DiffSquareMeter({ added, removed }: DiffStats): ReactElement | null {
	const total = added + removed;
	if (total === 0) return null;
	let addSquares =
		added === 0 ? 0 : Math.min(5, Math.max(1, Math.round((added / total) * 5)));
	let remSquares =
		removed === 0
			? 0
			: Math.min(5, Math.max(1, Math.round((removed / total) * 5)));
	while (addSquares + remSquares > 5) {
		if (addSquares >= remSquares && addSquares > 1) addSquares -= 1;
		else if (remSquares > 1) remSquares -= 1;
		else break;
	}
	const neutralSquares = Math.max(0, 5 - addSquares - remSquares);
	const squares = [
		...Array.from({ length: addSquares }, (_, idx) => ({
			key: `a${idx}`,
			cls: "bg-success",
		})),
		...Array.from({ length: remSquares }, (_, idx) => ({
			key: `r${idx}`,
			cls: "bg-destructive",
		})),
		...Array.from({ length: neutralSquares }, (_, idx) => ({
			key: `n${idx}`,
			cls: "bg-muted",
		})),
	];
	return (
		<span
			aria-hidden="true"
			className="inline-flex shrink-0 items-center gap-0.5"
		>
			{squares.map((sq) => (
				<span key={sq.key} className={cn("size-2 rounded-[2px]", sq.cls)} />
			))}
		</span>
	);
}

function formatPercent(value: unknown): string {
	return value == null ? "—" : `${String(value)}%`;
}

function toStringArray(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string")
		: [];
}

function TagDiffPills({
	before,
	after,
}: {
	readonly before: unknown;
	readonly after: unknown;
}): ReactElement | null {
	const prev = new Set(toStringArray(before));
	const next = new Set(toStringArray(after));
	const added = [...next].filter((t) => !prev.has(t));
	const removed = [...prev].filter((t) => !next.has(t));
	if (added.length === 0 && removed.length === 0) return null;
	return (
		<div className="flex flex-wrap items-center gap-1.5 text-xs">
			<span className="font-medium text-muted-foreground">Tags:</span>
			{removed.map((tag) => (
				<span
					key={`rem:${tag}`}
					className="rounded-md bg-destructive/15 px-1.5 py-0.5 font-mono text-destructive line-through"
				>
					−{tag}
				</span>
			))}
			{added.map((tag) => (
				<span
					key={`add:${tag}`}
					className="rounded-md bg-success/15 px-1.5 py-0.5 font-mono text-success"
				>
					+{tag}
				</span>
			))}
		</div>
	);
}

function ScalarMetaDiff({
	label,
	before,
	after,
	mono = false,
}: {
	readonly label: string;
	readonly before: unknown;
	readonly after: unknown;
	readonly mono?: boolean;
}): ReactElement | null {
	const b = before == null || before === "" ? null : String(before);
	const a = after == null || after === "" ? null : String(after);
	if (b === a) return null;
	return (
		<div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs">
			<span className="font-medium text-muted-foreground">{label}:</span>
			{b !== null && (
				<span
					className={cn(
						"break-words rounded bg-destructive/10 px-1 py-0.5 text-destructive line-through",
						mono && "font-mono",
					)}
				>
					{b}
				</span>
			)}
			{b !== null && a !== null && (
				<span aria-hidden="true" className="text-muted-foreground">
					→
				</span>
			)}
			{a !== null && (
				<span
					className={cn(
						"break-words rounded bg-success/10 px-1 py-0.5 text-success",
						mono && "font-mono",
					)}
				>
					{a}
				</span>
			)}
		</div>
	);
}

function UnifiedDiffBlock({
	before,
	after,
}: {
	readonly before: string;
	readonly after: string;
}): ReactElement {
	const [expanded, setExpanded] = useState(false);
	const lines = useMemo(
		() => computeLineDiff(before, after, expanded ? 1_000_000 : 3),
		[before, after, expanded],
	);
	const hasGaps = lines.some((l) => l.kind === "gap");

	if (lines.length === 0) {
		return (
			<p className="text-muted-foreground text-xs">No content line changes.</p>
		);
	}

	return (
		<div className="flex min-w-0 flex-col gap-1.5">
			<div className="min-w-0 overflow-x-auto rounded-md border border-border/60 bg-background">
				<pre className="w-max min-w-full font-mono text-xs leading-5">
					{lines.map((line) => {
						if (line.kind === "gap") {
							return (
								<div
									key={line.key ?? line.text}
									className="bg-muted/50 px-3 py-0.5 text-muted-foreground italic"
								>
									{line.text}
								</div>
							);
						}
						const prefix =
							line.kind === "added" ? "+" : line.kind === "removed" ? "−" : " ";
						return (
							<div
								key={
									line.key ??
									`${line.kind}:${line.oldLine ?? "-"}:${line.newLine ?? "-"}`
								}
								className={cn(
									"flex px-2",
									line.kind === "added" && "bg-success/10 text-foreground",
									line.kind === "removed" &&
										"bg-destructive/10 text-foreground",
								)}
							>
								<span
									aria-hidden="true"
									className="w-9 shrink-0 select-none pr-2 text-right text-muted-foreground tabular-nums"
								>
									{line.oldLine ?? ""}
								</span>
								<span
									aria-hidden="true"
									className="w-9 shrink-0 select-none pr-2 text-right text-muted-foreground tabular-nums"
								>
									{line.newLine ?? ""}
								</span>
								<span
									aria-hidden="true"
									className={cn(
										"w-4 shrink-0 select-none",
										line.kind === "added" && "text-success",
										line.kind === "removed" && "text-destructive",
									)}
								>
									{prefix}
								</span>
								<span className="whitespace-pre pr-3">{line.text}</span>
							</div>
						);
					})}
				</pre>
			</div>
			{(hasGaps || expanded) && (
				<button
					type="button"
					onClick={() => setExpanded((prev) => !prev)}
					className="inline-flex min-h-8 w-fit items-center rounded-md border border-border/60 bg-muted/40 px-2.5 text-muted-foreground text-xs hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
				>
					{expanded ? "Collapse unchanged lines" : "Show full diff"}
				</button>
			)}
		</div>
	);
}

function EntryDiffCard({
	entry,
	rowId,
	authored,
	confidence,
	edges,
	stats,
	expanded,
	onToggle,
	hrefFor,
	LinkComponent,
	renderMarkdown,
	renderHtml,
}: {
	readonly entry: ContributionDiffRowLike | null;
	readonly rowId: string;
	readonly authored: boolean;
	readonly confidence: { readonly from: unknown; readonly to: unknown } | null;
	readonly edges: readonly CitationDiffEdge[];
	readonly stats: DiffStats;
	readonly expanded: boolean;
	readonly onToggle: () => void;
	readonly hrefFor: (id: string) => string;
	readonly LinkComponent: CitationLinkComponent;
	readonly renderMarkdown: (content: string) => ReactNode;
	readonly renderHtml: (html: string, title: string) => ReactNode;
}): ReactElement {
	const row = (entry?.after ?? entry?.before ?? null) as Record<
		string,
		unknown
	> | null;
	const beforeRow = entry?.before ?? null;
	const afterRow = entry?.after ?? null;
	const isHtml = row?.entryType === "html";
	const isModified = entry?.changeType === "modified";
	const beforeContent =
		typeof beforeRow?.content === "string" ? beforeRow.content : "";
	const afterContent =
		typeof afterRow?.content === "string" ? afterRow.content : "";
	const title = typeof row?.title === "string" ? row.title : undefined;
	const domain = typeof row?.domain === "string" ? row.domain : undefined;
	const entryType =
		typeof row?.entryType === "string" ? row.entryType : undefined;
	const changedFields = (entry?.changedFields ?? []).filter(
		(field) => field !== "confidencePct",
	);
	const hasLineStats = authored && (stats.added > 0 || stats.removed > 0);
	const metaOnlyHint =
		authored &&
		isModified &&
		!hasLineStats &&
		changedFields.length > 0 &&
		changedFields.filter((f) => f !== "content").length > 0
			? changedFields.filter((f) => f !== "content").join(", ")
			: null;
	const badgeLabel =
		entry && authored
			? entry.changeType
			: edges.length > 0
				? "links"
				: confidence && confidence.from !== confidence.to
					? "confidence"
					: null;
	const badgeClass =
		entry && authored
			? entry.changeType === "added"
				? "bg-success/15 text-success"
				: entry.changeType === "removed"
					? "bg-destructive/15 text-destructive"
					: "bg-warning/15 text-warning"
			: edges.length > 0
				? "bg-primary/10 text-primary"
				: "bg-muted text-muted-foreground";

	// Unified diff is default on modified text entries; HTML defaults to After preview with toggle.
	const defaultMode: "diff" | "preview" | "before" =
		isModified && !isHtml ? "diff" : "preview";
	const [viewMode, setViewMode] = useState<"diff" | "preview" | "before">(
		defaultMode,
	);
	useEffect(() => {
		setViewMode(defaultMode);
	}, [defaultMode]);

	const hasBody = authored || edges.length > 0;
	const showExpandedBody = hasBody && expanded;

	return (
		<article className="min-w-0 overflow-hidden rounded-md border border-border/60 bg-card">
			<div
				className={cn(
					"flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-2 py-1.5 text-xs",
					showExpandedBody && "border-border/50 border-b bg-muted/30",
				)}
			>
				<div className="flex min-w-0 flex-wrap items-center gap-1.5">
					{hasBody ? (
						<button
							type="button"
							aria-expanded={expanded}
							aria-label={`${expanded ? "Collapse" : "Expand"} ${rowId}`}
							onClick={onToggle}
							className="inline-flex min-h-8 min-w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
						>
							<svg
								aria-hidden="true"
								viewBox="0 0 16 16"
								fill="none"
								stroke="currentColor"
								strokeWidth="1.75"
								strokeLinecap="round"
								strokeLinejoin="round"
								className={cn(
									"size-3.5 transition-transform",
									expanded && "rotate-90",
								)}
							>
								<path d="M6 3.5L10.5 8L6 12.5" />
							</svg>
						</button>
					) : (
						<span aria-hidden="true" className="inline-flex size-8 shrink-0" />
					)}
					{badgeLabel && (
						<span
							className={cn(
								"inline-flex rounded-md px-1.5 py-0.5 font-mono text-xs uppercase tracking-wider",
								badgeClass,
							)}
						>
							{badgeLabel}
						</span>
					)}
					<LinkComponent
						href={hrefFor(rowId)}
						entityId={rowId}
						className="inline-flex min-h-8 items-center break-all font-medium font-mono text-foreground hover:underline"
					>
						{rowId}
					</LinkComponent>
					{domain && (
						<span className="inline-flex rounded-md bg-primary/10 px-1.5 py-0.5 font-mono text-primary text-xs">
							{domain}
						</span>
					)}
					{entryType && (
						<span className="font-mono text-muted-foreground text-xs">
							{entryType}
						</span>
					)}
				</div>

				<div className="flex min-w-0 flex-wrap items-center justify-end gap-2 pl-9 sm:pl-0">
					{metaOnlyHint && (
						<span className="font-mono text-muted-foreground">
							{metaOnlyHint}
						</span>
					)}
					{entry?.changeType === "added" && row?.confidencePct != null && (
						<span className="text-muted-foreground tabular-nums">
							confidence {formatPercent(row.confidencePct)}
						</span>
					)}
					{confidence && confidence.from !== confidence.to && (
						<span className="text-muted-foreground tabular-nums">
							confidence {formatPercent(confidence.from)} →{" "}
							{formatPercent(confidence.to)}
						</span>
					)}
					{edges.length > 0 && (
						<span className="font-mono text-muted-foreground tabular-nums">
							{edges.length} link{edges.length === 1 ? "" : "s"}
						</span>
					)}
					{hasLineStats && (
						<span className="inline-flex items-center gap-1.5 font-mono tabular-nums">
							{stats.added > 0 && (
								<span className="text-success">+{stats.added}</span>
							)}
							{stats.removed > 0 && (
								<span className="text-destructive">−{stats.removed}</span>
							)}
							<DiffSquareMeter added={stats.added} removed={stats.removed} />
						</span>
					)}
				</div>
			</div>

			{showExpandedBody && (
				<div className="min-w-0 px-3 py-2.5">
					{isModified && authored && (
						<p className="text-muted-foreground text-xs">
							Changed:{" "}
							{changedFields.length > 0
								? changedFields.join(", ")
								: "fields not reported"}
						</p>
					)}

					{authored &&
						title &&
						(!isModified || beforeRow?.title === afterRow?.title) && (
							<p className="mt-1 line-clamp-2 font-medium text-sm">{title}</p>
						)}

					{isModified && authored && (
						<div className="mt-1.5 flex min-w-0 flex-col gap-1">
							<ScalarMetaDiff
								label="Title"
								before={beforeRow?.title}
								after={afterRow?.title}
							/>
							<ScalarMetaDiff
								label="Use when"
								before={beforeRow?.useWhen}
								after={afterRow?.useWhen}
							/>
							<TagDiffPills before={beforeRow?.tags} after={afterRow?.tags} />
							<ScalarMetaDiff
								label="Evaluate at"
								before={beforeRow?.evaluateAt}
								after={afterRow?.evaluateAt}
								mono
							/>
							<ScalarMetaDiff
								label="Entity"
								before={beforeRow?.entityId}
								after={afterRow?.entityId}
								mono
							/>
							<ScalarMetaDiff
								label="Resolution"
								before={beforeRow?.resolutionStrategy}
								after={afterRow?.resolutionStrategy}
								mono
							/>
						</div>
					)}

					{(!isModified || !authored) && authored && (
						<KnowledgeUseWhen
							useWhen={typeof row?.useWhen === "string" ? row.useWhen : null}
							className="text-muted-foreground text-sm leading-relaxed [&>span]:font-medium"
						/>
					)}

					{entry?.changeType === "added" &&
						toStringArray(afterRow?.tags).length > 0 && (
							<div className="mt-1.5 flex flex-wrap gap-1">
								{toStringArray(afterRow?.tags).map((tag) => (
									<span
										key={tag}
										className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-muted-foreground text-xs"
									>
										{tag}
									</span>
								))}
							</div>
						)}

					{entry &&
						authored &&
						(entry.before?.metricSpec != null ||
							entry.after?.metricSpec != null ||
							entry.before?.kpiBindings != null ||
							entry.after?.kpiBindings != null) && (
							<details
								className="mt-3 rounded border border-border/60 p-3 text-xs"
								open
							>
								<summary className="min-h-8 cursor-pointer font-medium leading-8">
									Metric configuration and KPI targets
								</summary>
								<div className="mt-2 grid min-w-0 gap-3 md:grid-cols-2">
									{(
										[
											["Before", entry.before],
											["After", entry.after],
										] as const
									).map(([label, value]) => (
										<div key={label} className="min-w-0">
											<p className="font-medium text-muted-foreground">
												{label}
											</p>
											<pre className="overflow-x-auto whitespace-pre-wrap break-words">
												{JSON.stringify(
													value && typeof value === "object"
														? {
																metricSpec: value.metricSpec ?? null,
																kpiBindings: value.kpiBindings ?? null,
															}
														: null,
													null,
													2,
												)}
											</pre>
										</div>
									))}
								</div>
							</details>
						)}

					{authored && isModified && (beforeContent || afterContent) && (
						<div className="mt-2 flex flex-wrap items-center gap-1 rounded-md border border-border/60 bg-muted/40 p-0.5">
							<button
								type="button"
								aria-pressed={viewMode === "diff"}
								onClick={() => setViewMode("diff")}
								className={cn(
									"inline-flex min-h-8 items-center rounded px-2.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
									viewMode === "diff"
										? "bg-background font-medium text-foreground shadow-sm"
										: "text-muted-foreground hover:text-foreground",
								)}
							>
								{isHtml ? "Source diff" : "Unified diff"}
							</button>
							<button
								type="button"
								aria-pressed={viewMode === "preview"}
								onClick={() => setViewMode("preview")}
								className={cn(
									"inline-flex min-h-8 items-center rounded px-2.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
									viewMode === "preview"
										? "bg-background font-medium text-foreground shadow-sm"
										: "text-muted-foreground hover:text-foreground",
								)}
							>
								{isHtml ? "After preview" : "Rendered preview"}
							</button>
							{isHtml && beforeContent && (
								<button
									type="button"
									aria-pressed={viewMode === "before"}
									onClick={() => setViewMode("before")}
									className={cn(
										"inline-flex min-h-8 items-center rounded px-2.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
										viewMode === "before"
											? "bg-background font-medium text-foreground shadow-sm"
											: "text-muted-foreground hover:text-foreground",
									)}
								>
									Before preview
								</button>
							)}
						</div>
					)}

					{authored && isModified && viewMode === "diff" && (
						<div className="mt-2 min-w-0">
							<UnifiedDiffBlock before={beforeContent} after={afterContent} />
						</div>
					)}

					{authored && isHtml && viewMode === "before" && beforeContent && (
						<div className="mt-2 min-w-0">
							{renderHtml(beforeContent, `${title ?? "preview"} (before)`)}
						</div>
					)}

					{authored &&
						isHtml &&
						(!isModified || viewMode === "preview") &&
						typeof row?.content === "string" && (
							<div className="mt-2 min-w-0">
								{renderHtml(row.content, title ?? "preview")}
							</div>
						)}

					{authored &&
						!isHtml &&
						(!isModified || viewMode === "preview") &&
						typeof row?.content === "string" && (
							<div className="mt-2 min-w-0 overflow-x-auto rounded bg-background/60 px-2.5 py-2">
								{renderMarkdown(row.content)}
							</div>
						)}

					<CitationEdgeList
						edges={edges}
						entryId={rowId}
						hrefFor={hrefFor}
						LinkComponent={LinkComponent}
						className="mt-1.5"
					/>
				</div>
			)}
		</article>
	);
}

/** Shared presentational contribution diff view for inbox sheets and permalink pages. */
export function ContributionDiffView({
	entries,
	citations = [],
	parity = null,
	isLoading = false,
	error = null,
	defaultExpanded = false,
	hrefFor,
	LinkComponent = DefaultCitationLink,
	renderMarkdown,
	renderHtml,
	className,
}: ContributionDiffViewProps): ReactElement {
	const [overrideState, setOverrideState] = useState<{
		readonly entries: typeof entries;
		readonly defaultExpanded: boolean;
		readonly values: Readonly<Record<string, boolean>>;
	}>({ entries, defaultExpanded, values: {} });
	const overrides =
		overrideState.entries === entries &&
		overrideState.defaultExpanded === defaultExpanded
			? overrideState.values
			: {};
	const changes = useMemo(
		() => (entries ? groupContributionChanges(entries, citations) : []),
		[entries, citations],
	);
	const changeStats = useMemo(
		() =>
			changes.map((change) => {
				if (!change.authored || !change.entry) {
					return { added: 0, removed: 0 };
				}
				const before =
					typeof change.entry.before?.content === "string"
						? change.entry.before.content
						: "";
				const after =
					typeof change.entry.after?.content === "string"
						? change.entry.after.content
						: "";
				return computeDiffStats(before, after);
			}),
		[changes],
	);

	if (error) {
		return (
			<p className="text-destructive text-xs" role="alert">
				{error}
			</p>
		);
	}
	if (isLoading || !entries) {
		return (
			<p className="text-muted-foreground text-xs" role="status">
				Loading diff…
			</p>
		);
	}
	if (entries.length === 0 && citations.length === 0) {
		return (
			<p className="text-muted-foreground text-xs">No changes detected.</p>
		);
	}

	const totalAdded = changeStats.reduce((sum, s) => sum + s.added, 0);
	const totalRemoved = changeStats.reduce((sum, s) => sum + s.removed, 0);
	const totalLinks = changes.reduce((sum, c) => sum + c.edges.length, 0);
	const expandableChanges = changes.filter(
		(change) => change.authored || change.edges.length > 0,
	);
	const isExpanded = (rowId: string) => overrides[rowId] ?? defaultExpanded;
	const allExpanded =
		expandableChanges.length > 0 &&
		expandableChanges.every((change) => isExpanded(change.rowId));

	const toggleRow = (rowId: string) => {
		setOverrideState((prev) => {
			const base =
				prev.entries === entries && prev.defaultExpanded === defaultExpanded
					? prev.values
					: {};
			return {
				entries,
				defaultExpanded,
				values: {
					...base,
					[rowId]: !(base[rowId] ?? defaultExpanded),
				},
			};
		});
	};
	const toggleAll = () => {
		const nextState = !allExpanded;
		const next: Record<string, boolean> = {};
		for (const change of expandableChanges) next[change.rowId] = nextState;
		setOverrideState({ entries, defaultExpanded, values: next });
	};

	return (
		<div className={cn("flex min-w-0 flex-col gap-2", className)}>
			<ContributionParityBanner parity={parity} />
			<div className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border border-border/50 bg-muted/20 px-2.5 py-1.5 text-xs">
				<div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5 text-muted-foreground tabular-nums">
					<span className="font-medium text-foreground">
						{changes.length} entr{changes.length === 1 ? "y" : "ies"}
					</span>
					{(totalAdded > 0 || totalRemoved > 0) && (
						<span className="inline-flex items-center gap-1.5 font-mono">
							{totalAdded > 0 && (
								<span className="text-success">+{totalAdded}</span>
							)}
							{totalRemoved > 0 && (
								<span className="text-destructive">−{totalRemoved}</span>
							)}
						</span>
					)}
					{totalLinks > 0 && (
						<span>
							{totalLinks} link change{totalLinks === 1 ? "" : "s"}
						</span>
					)}
				</div>
				{expandableChanges.length > 0 && (
					<button
						type="button"
						onClick={toggleAll}
						className="inline-flex min-h-8 items-center rounded-md border border-border/60 bg-background px-2.5 text-foreground text-xs hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
					>
						{allExpanded ? "Collapse all" : "Expand all"}
					</button>
				)}
			</div>
			{changes.map((change, index) => (
				<EntryDiffCard
					key={change.rowId}
					entry={change.entry}
					rowId={change.rowId}
					authored={change.authored}
					confidence={change.confidence}
					edges={change.edges}
					stats={changeStats[index] ?? { added: 0, removed: 0 }}
					expanded={isExpanded(change.rowId)}
					onToggle={() => toggleRow(change.rowId)}
					hrefFor={hrefFor}
					LinkComponent={LinkComponent}
					renderMarkdown={renderMarkdown}
					renderHtml={renderHtml}
				/>
			))}
		</div>
	);
}
