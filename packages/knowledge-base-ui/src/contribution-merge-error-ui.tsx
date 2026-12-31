// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/knowledge-base-ui` (contribution merge error UI)
 * Purpose: Shared, truthful recovery UI for knowledge contribution merge errors.
 *   Only a real 409 merge conflict shows "Conflict" and the conflict-only
 *   "Copy for AI" prompt; retryable 503s reassure the reviewer the branch is
 *   intact and offer "Retry merge".
 * Scope: Presentation + clipboard write only. Semantic theme tokens; min-h-8
 *   controls; stops click propagation inside clickable table rows.
 * Invariants: ZERO_RAW_PALETTE, MOBILE_360_FIRST, CONFLICT_ONLY_HANDOFF.
 * Side-effects: clipboard write on Copy for AI click.
 * Links: https://node-template.cognidao.org/knowledge/knowledge-branch-design
 * @public
 */

"use client";

import {
	Check,
	Clock,
	Copy,
	RefreshCw,
	ShieldAlert,
	TriangleAlert,
} from "lucide-react";
import {
	type MouseEvent,
	type ReactElement,
	useEffect,
	useRef,
	useState,
} from "react";

import { cn } from "./cn.js";
import {
	buildMergeConflictHandoff,
	type ContributionMergeHandoffItem,
	classifyContributionMergeError,
} from "./contribution-merge-error.js";

export interface CopyForAiButtonProps {
	readonly item: ContributionMergeHandoffItem;
	readonly reason: string;
	readonly className?: string;
}

/** Conflict-only button copying a paste-ready branch-recreation prompt for the authoring AI. */
export function CopyForAiButton({
	item,
	reason,
	className,
}: CopyForAiButtonProps): ReactElement {
	const [copied, setCopied] = useState(false);
	const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(
		() => () => {
			if (resetTimerRef.current !== null) clearTimeout(resetTimerRef.current);
		},
		[],
	);

	const onCopy = async (e: MouseEvent) => {
		e.stopPropagation();
		e.preventDefault();
		try {
			await navigator.clipboard.writeText(
				buildMergeConflictHandoff(item, reason),
			);
			setCopied(true);
			if (resetTimerRef.current !== null) clearTimeout(resetTimerRef.current);
			resetTimerRef.current = setTimeout(() => {
				resetTimerRef.current = null;
				setCopied(false);
			}, 1800);
		} catch {
			// clipboard unavailable (insecure context / denied) — no-op
		}
	};

	return (
		<button
			type="button"
			onClick={onCopy}
			title="Copy a fix message for your AI contributor"
			aria-label="Copy a fix message for your AI contributor"
			className={cn(
				"inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-md border border-destructive/40 px-2.5 font-medium text-destructive text-xs transition-colors hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
				className,
			)}
		>
			{copied ? (
				<Check aria-hidden="true" className="size-3.5 text-success" />
			) : (
				<Copy aria-hidden="true" className="size-3.5" />
			)}
			{copied ? "Copied" : "Copy for AI"}
		</button>
	);
}

export interface ContributionMergeErrorActionProps {
	readonly item: ContributionMergeHandoffItem;
	readonly error: unknown;
	readonly onRetry?: (() => void) | undefined;
	readonly onRefresh?: (() => void) | undefined;
	readonly busy?: boolean | undefined;
	readonly className?: string;
}

function ActionButton({
	label,
	onClick,
	disabled,
	icon,
	tone = "default",
}: {
	readonly label: string;
	readonly onClick: () => void;
	readonly disabled?: boolean | undefined;
	readonly icon: ReactElement;
	readonly tone?: "default" | "warning" | "destructive";
}): ReactElement {
	return (
		<button
			type="button"
			disabled={disabled}
			onClick={(e) => {
				e.stopPropagation();
				e.preventDefault();
				onClick();
			}}
			className={cn(
				"inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-md border px-2.5 font-medium text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
				tone === "warning"
					? "border-warning/40 text-warning hover:bg-warning/10"
					: tone === "destructive"
						? "border-destructive/40 text-destructive hover:bg-destructive/10"
						: "border-border bg-background text-foreground hover:bg-accent hover:text-accent-foreground",
			)}
		>
			{icon}
			{label}
		</button>
	);
}

/** Full-width alert rendered inside contribution detail/view surfaces. */
export function ContributionMergeErrorAlert({
	item,
	error,
	onRetry,
	onRefresh,
	busy = false,
	className,
}: ContributionMergeErrorActionProps): ReactElement {
	const classified = classifyContributionMergeError(error);

	if (classified.kind === "conflict") {
		return (
			<div
				role="alert"
				className={cn(
					"flex min-w-0 flex-col items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-destructive text-sm",
					className,
				)}
			>
				<div className="flex items-center gap-1.5 font-medium">
					<TriangleAlert aria-hidden="true" className="size-4 shrink-0" />
					<span>Merge conflict</span>
				</div>
				<p className="break-words text-xs leading-relaxed">
					{classified.message}
				</p>
				<CopyForAiButton item={item} reason={classified.message} />
			</div>
		);
	}

	if (classified.kind === "retryable") {
		return (
			<div
				role="alert"
				className={cn(
					"flex min-w-0 flex-col items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-foreground text-sm",
					className,
				)}
			>
				<div className="flex items-center gap-1.5 font-medium text-warning">
					<Clock aria-hidden="true" className="size-4 shrink-0" />
					<span>Hub temporarily busy</span>
				</div>
				<p className="break-words text-muted-foreground text-xs leading-relaxed">
					Your contribution branch is intact — no need to recreate it.{" "}
					{classified.message}
					{classified.retryAfterSeconds !== undefined
						? ` Try again in about ${classified.retryAfterSeconds}s.`
						: ""}
				</p>
				{onRetry && (
					<ActionButton
						label={busy ? "Retrying…" : "Retry merge"}
						onClick={onRetry}
						disabled={busy}
						tone="warning"
						icon={<RefreshCw aria-hidden="true" className="size-3.5" />}
					/>
				)}
			</div>
		);
	}

	if (classified.kind === "outcome_unknown") {
		return (
			<div
				role="alert"
				className={cn(
					"flex min-w-0 flex-col items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-foreground text-sm",
					className,
				)}
			>
				<div className="flex items-center gap-1.5 font-medium text-warning">
					<TriangleAlert aria-hidden="true" className="size-4 shrink-0" />
					<span>Merge outcome uncertain — refresh inbox before retrying</span>
				</div>
				<p className="break-words text-muted-foreground text-xs leading-relaxed">
					{classified.message}
				</p>
				{onRefresh && (
					<ActionButton
						label="Refresh inbox"
						onClick={onRefresh}
						disabled={busy}
						tone="warning"
						icon={<RefreshCw aria-hidden="true" className="size-3.5" />}
					/>
				)}
			</div>
		);
	}

	if (classified.kind === "state_changed") {
		return (
			<div
				role="alert"
				className={cn(
					"flex min-w-0 flex-col items-start gap-2 rounded-lg border border-border bg-muted/40 p-3 text-foreground text-sm",
					className,
				)}
			>
				<div className="flex items-center gap-1.5 font-medium">
					<RefreshCw aria-hidden="true" className="size-4 shrink-0" />
					<span>Contribution state changed — refresh inbox</span>
				</div>
				<p className="break-words text-muted-foreground text-xs leading-relaxed">
					{classified.message}
				</p>
				{onRefresh && (
					<ActionButton
						label="Refresh inbox"
						onClick={onRefresh}
						disabled={busy}
						icon={<RefreshCw aria-hidden="true" className="size-3.5" />}
					/>
				)}
			</div>
		);
	}

	if (classified.kind === "auth") {
		const title =
			classified.authKind === "unauthenticated"
				? "Sign in required"
				: "Admin permission required";
		return (
			<div
				role="alert"
				className={cn(
					"flex min-w-0 flex-col items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-destructive text-sm",
					className,
				)}
			>
				<div className="flex items-center gap-1.5 font-medium">
					<ShieldAlert aria-hidden="true" className="size-4 shrink-0" />
					<span>{title}</span>
				</div>
				<p className="break-words text-xs leading-relaxed">
					{classified.message}
				</p>
			</div>
		);
	}

	return (
		<div
			role="alert"
			className={cn(
				"flex min-w-0 flex-col items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-destructive text-sm",
				className,
			)}
		>
			<div className="flex items-center gap-1.5 font-medium">
				<TriangleAlert aria-hidden="true" className="size-4 shrink-0" />
				<span>
					{classified.status !== undefined
						? `Couldn't merge (HTTP ${classified.status})`
						: "Couldn't merge"}
				</span>
			</div>
			<p className="break-words text-xs leading-relaxed">
				{classified.message}
			</p>
			{onRetry && (
				<ActionButton
					label={busy ? "Retrying…" : "Retry merge"}
					onClick={onRetry}
					disabled={busy}
					tone="destructive"
					icon={<RefreshCw aria-hidden="true" className="size-3.5" />}
				/>
			)}
		</div>
	);
}

/** Compact inline error cell rendered inside the contribution inbox table row. */
export function ContributionMergeRowError({
	item,
	error,
	onRetry,
	onRefresh,
	busy = false,
	className,
}: ContributionMergeErrorActionProps): ReactElement {
	const classified = classifyContributionMergeError(error);

	if (classified.kind === "conflict") {
		return (
			<div
				className={cn(
					"flex flex-wrap items-center justify-end gap-1.5",
					className,
				)}
			>
				<span
					className="inline-flex items-center gap-1 text-destructive text-xs"
					title={classified.message}
				>
					<TriangleAlert aria-hidden="true" className="size-3.5 shrink-0" />
					Conflict
				</span>
				<CopyForAiButton item={item} reason={classified.message} />
			</div>
		);
	}

	if (classified.kind === "retryable") {
		return (
			<div
				className={cn(
					"flex flex-wrap items-center justify-end gap-1.5",
					className,
				)}
			>
				<span
					className="inline-flex items-center gap-1 text-warning text-xs"
					title={`Your branch is intact — no need to recreate it. ${classified.message}`}
				>
					<Clock aria-hidden="true" className="size-3.5 shrink-0" />
					Hub temporarily busy
				</span>
				{onRetry && (
					<ActionButton
						label={busy ? "Retrying…" : "Retry merge"}
						onClick={onRetry}
						disabled={busy}
						tone="warning"
						icon={<RefreshCw aria-hidden="true" className="size-3.5" />}
					/>
				)}
			</div>
		);
	}

	if (classified.kind === "outcome_unknown") {
		return (
			<div
				className={cn(
					"flex flex-wrap items-center justify-end gap-1.5",
					className,
				)}
			>
				<span
					className="inline-flex items-center gap-1 text-warning text-xs"
					title={classified.message}
				>
					<TriangleAlert aria-hidden="true" className="size-3.5 shrink-0" />
					Merge outcome uncertain
				</span>
				{onRefresh && (
					<ActionButton
						label="Refresh inbox"
						onClick={onRefresh}
						disabled={busy}
						tone="warning"
						icon={<RefreshCw aria-hidden="true" className="size-3.5" />}
					/>
				)}
			</div>
		);
	}

	if (classified.kind === "state_changed") {
		return (
			<div
				className={cn(
					"flex flex-wrap items-center justify-end gap-1.5",
					className,
				)}
			>
				<span
					className="inline-flex items-center gap-1 text-muted-foreground text-xs"
					title={classified.message}
				>
					Contribution state changed
				</span>
				{onRefresh && (
					<ActionButton
						label="Refresh inbox"
						onClick={onRefresh}
						disabled={busy}
						icon={<RefreshCw aria-hidden="true" className="size-3.5" />}
					/>
				)}
			</div>
		);
	}

	if (classified.kind === "auth") {
		const label =
			classified.authKind === "unauthenticated"
				? "Sign in required"
				: "Admin permission required";
		return (
			<div
				className={cn(
					"flex flex-wrap items-center justify-end gap-1.5",
					className,
				)}
			>
				<span
					className="inline-flex items-center gap-1 text-destructive text-xs"
					title={classified.message}
				>
					<ShieldAlert aria-hidden="true" className="size-3.5 shrink-0" />
					{label}
				</span>
			</div>
		);
	}

	return (
		<div
			className={cn(
				"flex flex-wrap items-center justify-end gap-1.5",
				className,
			)}
		>
			<span
				className="inline-flex items-center gap-1 text-destructive text-xs"
				title={classified.message}
			>
				<TriangleAlert aria-hidden="true" className="size-3.5 shrink-0" />
				{classified.status !== undefined
					? `Couldn't merge (${classified.status})`
					: "Couldn't merge"}
			</span>
			{onRetry && (
				<ActionButton
					label={busy ? "Retrying…" : "Retry merge"}
					onClick={onRetry}
					disabled={busy}
					tone="destructive"
					icon={<RefreshCw aria-hidden="true" className="size-3.5" />}
				/>
			)}
		</div>
	);
}
