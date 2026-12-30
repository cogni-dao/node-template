// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/(app)/profile/view`
 * Purpose: Client component for user profile settings — display name, avatar color, and linked accounts.
 * Scope: Reads/updates user profile via /api/v1/users/me; does not handle OAuth flow directly or manage session persistence. Also handles the operator attestation return leg (#attestation=<jwt> → POST /api/v1/identity/bindings/import) and the "Verify GitHub via hub" fallback when node-local GitHub OAuth is unconfigured (task.5024).
 * Invariants: Requires authenticated session (enforced by parent layout); avatar color updates reflected in session via update(). Link results finish in place (task.5451): no full reload, the URL is cleaned with history.replaceState, and outcomes stay on the provider row until the next action — never a flashing banner.
 * Side-effects: IO (fetch API, session update, history.replaceState, navigation to start OAuth linking)
 * Links: src/contracts/users.profile.v1.contract.ts, src/app/api/v1/users/me/route.ts
 * @public
 */

"use client";

import { Spinner } from "@cogni/node-ui-kit/shadcn/spinner";
import { useConnectModal } from "@rainbow-me/rainbowkit";
import { QueryClientContext } from "@tanstack/react-query";
import { ArrowRight, Check, Server as ServerIcon } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { signIn, useSession } from "next-auth/react";
import type { ReactElement, ReactNode } from "react";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import type { AiProviderStatuses } from "@/app/_facades/users/profile.server";
import {
	Avatar,
	AvatarFallback,
	Button,
	DiscordIcon,
	EthereumIcon,
	GitHubIcon,
	GoogleIcon,
	PageContainer,
} from "@/components";
import { BYO_STATUS_QUERY_KEY } from "@/features/ai/hooks/useByoConnectionStatuses";
import { OpenAIIcon } from "@/features/ai/icons/providers/OpenAIIcon";

import { AiAccessProfile } from "./AiAccessProfile.client";

/* ─── Types ────────────────────────────────────────────────────────── */

interface LinkedProvider {
	provider: "wallet" | "discord" | "github" | "google";
	providerLogin: string | null;
}

interface ProfileData {
	displayName: string | null;
	avatarColor: string | null;
	resolvedDisplayName: string;
	linkedProviders: LinkedProvider[];
}

/* ─── Preset avatar color palette ─────────────────────────────────── */

const AVATAR_COLORS = [
	"#6366f1", // indigo
	"#8b5cf6", // violet
	"#a855f7", // purple
	"#ec4899", // pink
	"#ef4444", // red
	"#f97316", // orange
	"#eab308", // yellow
	"#22c55e", // green
	"#14b8a6", // teal
	"#06b6d4", // cyan
	"#3b82f6", // blue
	"#6b7280", // gray
] as const;

/* ─── OAuth provider config for linked accounts ───────────────────── */

const OAUTH_PROVIDERS = [
	{
		id: "github" as const,
		label: "GitHub",
		description: "Link your GitHub account.",
		Icon: GitHubIcon,
	},
	{
		id: "discord" as const,
		label: "Discord",
		description: "Link your Discord account.",
		Icon: DiscordIcon,
	},
	{
		id: "google" as const,
		label: "Google",
		description: "Link your Google account.",
		Icon: GoogleIcon,
	},
];

/* ─── Layout primitives ───────────────────────────────────────────── */

function SectionHeading({ children }: { children: ReactNode }): ReactElement {
	return (
		<div className="pt-8 pb-2 first:pt-0">
			<h2 className="font-semibold text-foreground text-lg">{children}</h2>
			<div className="mt-2 border-border border-b" />
		</div>
	);
}

function SettingRow({
	icon,
	label,
	description,
	note,
	children,
}: {
	icon?: ReactNode;
	label: string;
	description?: string;
	/** Row-level outcome (e.g. a link result) rendered under the description. */
	note?: ReactNode;
	children: ReactNode;
}): ReactElement {
	return (
		<>
			<div className="flex flex-col gap-3 py-5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
				<div className="flex min-w-0 items-center gap-3">
					{icon && (
						<div className="flex shrink-0 items-center justify-center text-muted-foreground">
							{icon}
						</div>
					)}
					<div className="min-w-0">
						<div className="font-medium text-foreground text-sm">{label}</div>
						{description && (
							<div className="text-muted-foreground text-sm">{description}</div>
						)}
						{note}
					</div>
				</div>
				<div className="flex shrink-0 items-center gap-2">{children}</div>
			</div>
			<div className="border-border border-b last:border-b-0" />
		</>
	);
}

function ConnectedBadge({ login }: { login: string }): ReactElement {
	return (
		<div className="flex items-center gap-2">
			<span className="text-muted-foreground text-sm">{login}</span>
			<span className="flex size-5 items-center justify-center rounded-full bg-primary/15 text-primary">
				<Check className="size-3" strokeWidth={3} />
			</span>
		</div>
	);
}

/* ─── Link feedback ────────────────────────────────────────────────── */

const FEEDBACK_MESSAGES: Record<string, string> = {
	already_linked: "That account is already linked to a different user.",
	link_failed: "Account linking failed. Please try again.",
	invalid_token:
		"GitHub verification token was invalid or expired. Please try again.",
	jwks_unavailable:
		"Could not reach the verification hub. Please try again later.",
};

/** Attestation error codes surfaced verbatim; anything else maps to link_failed. */
const ATTESTATION_ERROR_CODES = new Set([
	"invalid_token",
	"jwks_unavailable",
	"already_linked",
]);

type OAuthProviderId = "github" | "discord" | "google";

/**
 * Outcome of a link attempt, shown on that provider's row until the next action.
 * Never auto-dismissed: an outcome the user cannot read is no outcome at all.
 */
type LinkFeedback =
	| { phase: "pending" }
	| { phase: "linked" }
	| { phase: "error"; code: string };

function isOAuthProviderId(value: string): value is OAuthProviderId {
	return value === "github" || value === "discord" || value === "google";
}

function LinkFeedbackNote({
	feedback,
}: {
	feedback: LinkFeedback | undefined;
}): ReactElement | null {
	if (feedback?.phase === "linked") {
		return <div className="text-primary text-xs">Linked just now</div>;
	}
	if (feedback?.phase === "error") {
		return (
			<div role="alert" className="text-destructive text-sm">
				{FEEDBACK_MESSAGES[feedback.code] ?? FEEDBACK_MESSAGES.link_failed}
			</div>
		);
	}
	return null;
}

function LinkPending(): ReactElement {
	return (
		<span
			role="status"
			className="flex items-center gap-2 text-muted-foreground text-sm"
		>
			{/* The row label is the live status; the icon is decoration here. */}
			<Spinner role="presentation" aria-hidden="true" />
			Linking…
		</span>
	);
}

/**
 * Persistent notice for a legacy OAuth link error (auth.ts returns
 * /profile?error=<code> with no provider, so it cannot sit on a row).
 */
function LinkErrorNotice({
	code,
}: {
	code: string | null;
}): ReactElement | null {
	const text = code ? FEEDBACK_MESSAGES[code] : undefined;
	if (!text) return null;
	return (
		<div
			role="alert"
			className="rounded-md border border-destructive/30 bg-destructive/5 px-4 py-3 text-foreground text-sm"
		>
			{text}
		</div>
	);
}

/* ─── Color picker swatch ─────────────────────────────────────────── */

function ColorPickerSwatch({
	colors,
	selected,
	onSelect,
}: {
	colors: readonly string[];
	selected: string;
	onSelect: (color: string) => void;
}): ReactElement {
	const [open, setOpen] = useState(false);
	const ref = useRef<HTMLDivElement>(null);

	const handleClickOutside = useCallback((e: MouseEvent) => {
		if (ref.current && !ref.current.contains(e.target as Node)) {
			setOpen(false);
		}
	}, []);

	useEffect(() => {
		if (open) {
			document.addEventListener("mousedown", handleClickOutside);
			return () =>
				document.removeEventListener("mousedown", handleClickOutside);
		}
	}, [open, handleClickOutside]);

	return (
		<div ref={ref} className="relative">
			<button
				type="button"
				onClick={() => setOpen((prev) => !prev)}
				className="size-8 cursor-pointer rounded-full outline outline-2 outline-ring outline-offset-2 transition-transform hover:scale-110"
				style={{ backgroundColor: selected }}
				aria-label="Change avatar color"
			/>
			{open && (
				<div className="absolute top-full right-0 z-50 mt-2 rounded-lg border border-border bg-popover p-3 shadow-md">
					<div className="grid grid-cols-6 gap-3">
						{colors.map((color) => (
							<button
								key={color}
								type="button"
								onClick={() => {
									onSelect(color);
									setOpen(false);
								}}
								className={`size-8 cursor-pointer rounded-full transition-all ${
									selected === color
										? "outline outline-2 outline-ring outline-offset-2"
										: "hover:scale-110"
								}`}
								style={{ backgroundColor: color }}
								aria-label={`Select color ${color}`}
							/>
						))}
					</div>
				</div>
			)}
		</div>
	);
}

/* ─── ChatGPT Connect Flow (Device Code) ─────────────────────────── */

/**
 * ChatGPT Device Code connect flow.
 *
 * Immediately starts the device code flow on mount (no idle phase).
 * Shows a stepped walkthrough: get code → open OpenAI → enter code → wait.
 */
function ChatGptConnectFlow({
	onComplete,
	onCancel,
}: {
	onComplete: () => void;
	onCancel: () => void;
}): ReactElement {
	const [phase, setPhase] = useState<"loading" | "code" | "error">("loading");
	const [deviceAuth, setDeviceAuth] = useState<{
		deviceAuthId: string;
		userCode: string;
		interval: number;
		verificationUrl: string;
	} | null>(null);
	const [errorMsg, setErrorMsg] = useState("");
	const [codeCopied, setCodeCopied] = useState(false);
	const startedRef = useRef(false);

	// Start device code flow immediately on mount
	const startFlow = useCallback(async () => {
		setPhase("loading");
		setErrorMsg("");
		setCodeCopied(false);
		try {
			const res = await fetch("/api/v1/auth/openai-codex/authorize", {
				method: "POST",
			});
			if (!res.ok) {
				setPhase("error");
				setErrorMsg("Failed to start authentication");
				return;
			}
			const data = await res.json();
			setDeviceAuth(data);
			setPhase("code");
		} catch {
			setPhase("error");
			setErrorMsg("Failed to connect to server");
		}
	}, []);

	useEffect(() => {
		if (startedRef.current) return;
		startedRef.current = true;
		void startFlow();
	}, [startFlow]);

	// Poll for authorization when in "code" phase
	useEffect(() => {
		if (phase !== "code" || !deviceAuth) return;

		let cancelled = false;
		const pollInterval = (deviceAuth.interval || 5) * 1000;
		let elapsed = 0;
		const maxWait = 15 * 60 * 1000; // 15 minutes

		const poll = async () => {
			if (cancelled) return;
			try {
				const res = await fetch("/api/v1/auth/openai-codex/exchange", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						deviceAuthId: deviceAuth.deviceAuthId,
						userCode: deviceAuth.userCode,
					}),
				});
				const data = await res.json();
				if (cancelled) return;

				if (data.status === "connected") {
					onComplete();
					return;
				}
				if (data.status === "pending") {
					elapsed += pollInterval;
					if (elapsed >= maxWait) {
						setPhase("error");
						setErrorMsg("Timed out waiting for authorization");
						return;
					}
					timer = setTimeout(poll, pollInterval);
					return;
				}
				// Error
				setPhase("error");
				setErrorMsg(data.error || "Authorization failed");
			} catch {
				if (!cancelled) {
					setPhase("error");
					setErrorMsg("Connection error");
				}
			}
		};

		let timer: ReturnType<typeof setTimeout> = setTimeout(poll, pollInterval);
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [phase, deviceAuth, onComplete]);

	if (phase === "error") {
		return (
			<div className="space-y-3 rounded-lg border border-border bg-card p-4">
				{errorMsg && <div className="text-destructive text-sm">{errorMsg}</div>}
				<div className="flex gap-2">
					<Button
						variant="outline"
						size="sm"
						onClick={() => {
							startedRef.current = false;
							void startFlow();
						}}
					>
						Try again
					</Button>
					<Button variant="ghost" size="sm" onClick={onCancel}>
						Cancel
					</Button>
				</div>
			</div>
		);
	}

	if (phase === "loading") {
		return (
			<div className="flex items-center gap-2 rounded-lg border border-border bg-card p-4">
				<span className="animate-pulse text-muted-foreground">●</span>
				<span className="text-muted-foreground text-sm">
					Starting authentication...
				</span>
				<Button variant="ghost" size="sm" onClick={onCancel}>
					Cancel
				</Button>
			</div>
		);
	}

	// phase === "code" — stepped walkthrough
	return (
		<div className="space-y-4 rounded-lg border border-border bg-card p-4">
			{/* Warning */}
			<div className="flex gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2">
				<span className="shrink-0 text-warning">&#9888;</span>
				<span className="text-muted-foreground text-sm">
					You may need to enable <strong>Device Code Authorization</strong> in
					your{" "}
					<a
						href="https://platform.openai.com/settings/authentication"
						target="_blank"
						rel="noopener noreferrer"
						className="underline"
					>
						OpenAI account settings
					</a>{" "}
					first.
				</span>
			</div>

			{/* Step 1: Open OpenAI */}
			<div className="space-y-2">
				<div className="font-medium text-muted-foreground text-xs uppercase tracking-wider">
					Step 1 — Open OpenAI
				</div>
				<Button variant="outline" size="sm" asChild>
					<a
						href={deviceAuth?.verificationUrl}
						target="_blank"
						rel="noopener noreferrer"
					>
						Open OpenAI sign-in page &#8599;
					</a>
				</Button>
			</div>

			{/* Step 2: Copy & enter code */}
			<div className="space-y-2">
				<div className="font-medium text-muted-foreground text-xs uppercase tracking-wider">
					Step 2 — Enter this code
				</div>
				<div className="flex items-center gap-3">
					<code className="rounded-md border border-border bg-muted px-4 py-2 font-mono text-xl tracking-widest">
						{deviceAuth?.userCode}
					</code>
					<Button
						variant="outline"
						size="sm"
						onClick={() => {
							if (deviceAuth?.userCode) {
								navigator.clipboard.writeText(deviceAuth.userCode);
								setCodeCopied(true);
								setTimeout(() => setCodeCopied(false), 2000);
							}
						}}
					>
						{codeCopied ? "Copied!" : "Copy"}
					</Button>
				</div>
			</div>

			{/* Step 3: Waiting */}
			<div className="space-y-1.5">
				<div className="font-medium text-muted-foreground text-xs uppercase tracking-wider">
					Step 3 — Wait for confirmation
				</div>
				<div className="flex items-center gap-2">
					<span className="animate-pulse text-primary">●</span>
					<span className="text-muted-foreground text-sm">
						Waiting for authorization...
					</span>
				</div>
			</div>

			<div className="border-border border-t pt-3">
				<Button variant="ghost" size="sm" onClick={onCancel}>
					Cancel
				</Button>
			</div>
		</div>
	);
}

/* ─── Antigravity Connect Flow (Headless CLI OAuth) ────────────────── */

function AntigravityConnectFlow({
	onComplete,
	onCancel,
}: {
	onComplete: () => void;
	onCancel: () => void;
}): ReactElement {
	const [phase, setPhase] = useState<
		"loading" | "code" | "select_plan" | "submitting" | "error"
	>("loading");
	const [loginId, setLoginId] = useState<string | null>(null);
	const [authorizeUrl, setAuthorizeUrl] = useState<string | null>(null);
	const [codeInput, setCodeInput] = useState("");
	const [plans, setPlans] = useState<Array<{ index: string; label: string }>>(
		[],
	);
	const [errorMsg, setErrorMsg] = useState("");
	const startedRef = useRef(false);

	const startFlow = useCallback(async () => {
		setPhase("loading");
		setErrorMsg("");
		setCodeInput("");
		setPlans([]);
		try {
			const res = await fetch("/api/v1/auth/antigravity/authorize", {
				method: "POST",
			});
			const data = (await res.json().catch(() => ({}))) as {
				loginId?: string;
				authorizeUrl?: string;
				error?: string;
			};
			if (!res.ok || !data.loginId || !data.authorizeUrl) {
				setPhase("error");
				setErrorMsg(data.error || "Failed to start Antigravity sign-in.");
				return;
			}
			setLoginId(data.loginId);
			setAuthorizeUrl(data.authorizeUrl);
			setPhase("code");
		} catch {
			setPhase("error");
			setErrorMsg("Failed to connect to server.");
		}
	}, []);

	useEffect(() => {
		if (startedRef.current) return;
		startedRef.current = true;
		void startFlow();
	}, [startFlow]);

	const submitInput = async (value: string) => {
		if (!loginId || !value.trim()) return;
		setPhase("submitting");
		setErrorMsg("");
		try {
			const res = await fetch("/api/v1/auth/antigravity/exchange", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ loginId, input: value.trim() }),
			});
			const data = (await res.json().catch(() => ({}))) as {
				status?: string;
				plans?: Array<{ index: string; label: string }>;
				error?: string;
			};
			if (data.status === "connected") {
				setCodeInput("");
				onComplete();
				return;
			}
			if (data.status === "select_plan" && Array.isArray(data.plans)) {
				setCodeInput("");
				setPlans(data.plans);
				setPhase("select_plan");
				return;
			}
			setCodeInput("");
			setPhase("error");
			setErrorMsg(data.error || "Antigravity sign-in failed.");
		} catch {
			setCodeInput("");
			setPhase("error");
			setErrorMsg("Failed to complete Antigravity sign-in.");
		}
	};

	if (phase === "loading" || phase === "submitting") {
		return (
			<div className="flex items-center gap-2 rounded-lg border border-border bg-card p-4">
				<Spinner role="presentation" aria-hidden="true" />
				<span className="text-muted-foreground text-sm">
					{phase === "loading"
						? "Starting Antigravity sign-in…"
						: "Verifying sign-in…"}
				</span>
				{phase === "loading" && (
					<Button variant="ghost" size="sm" onClick={onCancel}>
						Cancel
					</Button>
				)}
			</div>
		);
	}

	if (phase === "error") {
		return (
			<div className="space-y-3 rounded-lg border border-border bg-card p-4">
				{errorMsg && (
					<div role="alert" className="text-destructive text-sm">
						{errorMsg}
					</div>
				)}
				<div className="flex flex-wrap gap-2">
					<Button
						variant="outline"
						size="sm"
						onClick={() => {
							startedRef.current = false;
							void startFlow();
						}}
					>
						Try again
					</Button>
					<Button variant="ghost" size="sm" onClick={onCancel}>
						Cancel
					</Button>
				</div>
			</div>
		);
	}

	if (phase === "select_plan") {
		return (
			<div className="space-y-3 rounded-lg border border-border bg-card p-4">
				<div className="font-medium text-muted-foreground text-xs uppercase tracking-wider">
					Choose your Antigravity plan
				</div>
				<div className="space-y-2">
					{plans.map((plan) => (
						<Button
							key={plan.index}
							variant="outline"
							size="sm"
							className="w-full justify-start"
							onClick={() => void submitInput(plan.index)}
						>
							{plan.label}
						</Button>
					))}
				</div>
				<div className="border-border border-t pt-3">
					<Button
						variant="ghost"
						size="sm"
						onClick={() => {
							setCodeInput("");
							onCancel();
						}}
					>
						Cancel
					</Button>
				</div>
			</div>
		);
	}

	return (
		<div className="space-y-4 rounded-lg border border-border bg-card p-4">
			<div className="space-y-2">
				<div className="font-medium text-muted-foreground text-xs uppercase tracking-wider">
					Step 1 — Open Google sign-in
				</div>
				{authorizeUrl && (
					<Button variant="outline" size="sm" asChild>
						<a href={authorizeUrl} target="_blank" rel="noopener noreferrer">
							Open Google sign-in page &#8599;
						</a>
					</Button>
				)}
			</div>

			<form
				className="space-y-2"
				onSubmit={(event) => {
					event.preventDefault();
					void submitInput(codeInput);
				}}
			>
				<label
					htmlFor="antigravity-auth-code"
					className="block font-medium text-muted-foreground text-xs uppercase tracking-wider"
				>
					Step 2 — Paste your authentication code
				</label>
				<input
					id="antigravity-auth-code"
					type="password"
					autoComplete="off"
					placeholder="Paste the code from Google Antigravity"
					value={codeInput}
					onChange={(e) => setCodeInput(e.target.value)}
					className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-ring/50"
				/>
				<div className="flex flex-wrap gap-2 pt-1">
					<Button type="submit" size="sm" disabled={!codeInput.trim()}>
						Complete Sign-In
					</Button>
					<Button
						type="button"
						variant="ghost"
						size="sm"
						onClick={() => {
							setCodeInput("");
							onCancel();
						}}
					>
						Cancel
					</Button>
				</div>
			</form>
		</div>
	);
}

/* ─── View ─────────────────────────────────────────────────────────── */

/** Linked state is unknown: say so instead of offering a misleading "Link". */
function AccountsUnknown({
	state,
}: {
	state: "loading" | "error";
}): ReactElement {
	return (
		<span className="text-muted-foreground text-sm">
			{state === "error" ? "Couldn't load. Reload the page." : "Checking…"}
		</span>
	);
}

export function ProfileView({
	initialProfile = null,
	initialProviders = null,
	initialAiProviders = null,
}: {
	/** Read on the server for this request, so linked accounts render correct on first paint. */
	initialProfile?: ProfileData | null;
	/** Configured OAuth provider ids (excluding SIWE credentials), also server-read. */
	initialProviders?: readonly string[] | null;
	/** BYO-AI provider connection and availability states, server-read for FIRST_PAINT_IS_TRUE. */
	initialAiProviders?: AiProviderStatuses | null;
} = {}): ReactElement {
	const { data: session, update: updateSession } = useSession();
	const { openConnectModal } = useConnectModal();
	const searchParams = useSearchParams();
	const queryClient = useContext(QueryClientContext);

	const [profile, setProfile] = useState<ProfileData | null>(initialProfile);
	// Linked accounts are unknown until /users/me answers; never render "Link" for them before then.
	const [profileState, setProfileState] = useState<
		"loading" | "ready" | "error"
	>(initialProfile ? "ready" : "loading");
	const [selectedColor, setSelectedColor] = useState(
		initialProfile?.avatarColor ?? "#6366f1",
	);
	const [configuredProviders, setConfiguredProviders] = useState<Set<string>>(
		() => new Set(initialProviders ?? []),
	);
	const [providersLoaded, setProvidersLoaded] = useState(
		initialProviders !== null,
	);
	const [chatGptConnected, setChatGptConnected] = useState(
		initialAiProviders?.chatGptConnected ?? false,
	);
	const [chatGptLoading, setChatGptLoading] = useState(false);
	const [antigravityConnected, setAntigravityConnected] = useState(
		initialAiProviders?.antigravityConnected ?? false,
	);
	const [antigravityAvailable, setAntigravityAvailable] = useState(
		initialAiProviders?.antigravityAvailable ?? false,
	);
	const [antigravityExpanded, setAntigravityExpanded] = useState(false);
	const [antigravityDisconnecting, setAntigravityDisconnecting] =
		useState(false);
	const [antigravityError, setAntigravityError] = useState("");
	const [ollamaConnected, setOllamaConnected] = useState(
		initialAiProviders?.localConnected ?? false,
	);
	const [ollamaLoading, setOllamaLoading] = useState(false);
	const [ollamaExpanded, setOllamaExpanded] = useState(false);
	const [ollamaUrl, setOllamaUrl] = useState("");
	const [ollamaApiKey, setOllamaApiKey] = useState("");
	const [ollamaError, setOllamaError] = useState("");
	const [attestationStarting, setAttestationStarting] = useState(false);

	// Legacy OAuth link return (auth.ts): /profile?linked=<provider> or
	// /profile?error=<code>. Read once into state so the outcome persists after the
	// URL is cleaned; it is never re-derived from the (now stripped) query string.
	const [legacyError] = useState(() =>
		searchParams.get("linked") ? null : searchParams.get("error"),
	);
	const [linkFeedback, setLinkFeedback] = useState<
		Partial<Record<OAuthProviderId, LinkFeedback>>
	>(() => {
		const linked = searchParams.get("linked")?.toLowerCase() ?? "";
		return isOAuthProviderId(linked) ? { [linked]: { phase: "linked" } } : {};
	});
	const setProviderFeedback = useCallback(
		(provider: OAuthProviderId, feedback: LinkFeedback | undefined) =>
			setLinkFeedback((prev) => ({ ...prev, [provider]: feedback })),
		[],
	);

	const refetchProfile = useCallback(async (): Promise<void> => {
		try {
			const res = await fetch("/api/v1/users/me");
			if (!res.ok) {
				setProfileState((prev) => (prev === "ready" ? prev : "error"));
				return;
			}
			const data = (await res.json()) as ProfileData;
			setProfile(data);
			setSelectedColor(data.avatarColor ?? "#6366f1");
			setProfileState("ready");
		} catch {
			// Profile fetch failed — page still renders with session data
			setProfileState((prev) => (prev === "ready" ? prev : "error"));
		}
	}, []);

	const legacyParamsHandled = useRef(false);
	useEffect(() => {
		if (legacyParamsHandled.current) return;
		legacyParamsHandled.current = true;
		if (!searchParams.has("linked") && !searchParams.has("error")) return;
		if (searchParams.has("linked")) {
			// Re-validate session so RainbowKit picks up the still-valid SIWE auth
			void updateSession();
		}
		// Clean the URL in place so a refresh/back does not replay the outcome.
		window.history.replaceState(null, "", "/profile");
	}, [searchParams, updateSession]);

	// Operator attestation return leg (task.5024): the hub redirects back with
	// #attestation=<jwt>. Drop the token from the URL immediately, POST it to the
	// import route, and finish in place on the GitHub row (task.5451) — no reload.
	const attestationHandled = useRef(false);
	useEffect(() => {
		if (attestationHandled.current) return;
		const hash = window.location.hash;
		if (!hash.startsWith("#attestation=")) return;
		attestationHandled.current = true;
		const encoded = hash.slice("#attestation=".length);
		window.history.replaceState(null, "", "/profile");
		setProviderFeedback("github", { phase: "pending" });

		void (async () => {
			try {
				const token = decodeURIComponent(encoded);
				const res = await fetch("/api/v1/identity/bindings/import", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ token }),
				});
				if (res.ok) {
					// The row then names the account that was actually bound (from the
					// refetched profile) — a generic "verified" is exactly what hid the
					// wrong-account bug on the 2026-08-19 candidate.
					await refetchProfile();
					void updateSession();
					setProviderFeedback("github", { phase: "linked" });
					return;
				}
				const data: { errorCode?: string } | null = await res
					.json()
					.catch(() => null);
				const code = data?.errorCode ?? "";
				setProviderFeedback("github", {
					phase: "error",
					code: ATTESTATION_ERROR_CODES.has(code) ? code : "link_failed",
				});
			} catch {
				setProviderFeedback("github", { phase: "error", code: "link_failed" });
			}
		})();
	}, [refetchProfile, setProviderFeedback, updateSession]);

	// Fetch profile data + configured providers in parallel
	useEffect(() => {
		// Server-read data is authoritative for first paint; fetch only what it lacked.
		if (!initialProfile) void refetchProfile();

		if (initialProviders === null) {
			fetch("/api/auth/providers")
				.then((res) => res.json())
				.then((providers: Record<string, { id: string }>) => {
					const ids = new Set(
						Object.keys(providers).filter((id) => id !== "credentials"),
					);
					setConfiguredProviders(ids);
					setProvidersLoaded(true);
				})
				.catch(() => {
					// Provider fetch failed — show nothing rather than broken links
				});
		}

		if (initialAiProviders === null) {
			// Fallback client fetches only when SSR did not supply initialAiProviders.
			fetch("/api/v1/auth/openai-codex/status")
				.then((res) => (res.ok ? res.json() : null))
				.then((data: { connected: boolean } | null) => {
					if (data) setChatGptConnected(data.connected);
				})
				.catch(() => {});

			fetch("/api/v1/auth/antigravity/status")
				.then((res) => (res.ok ? res.json() : null))
				.then((data: { connected: boolean; available?: boolean } | null) => {
					if (data) {
						setAntigravityConnected(data.connected);
						setAntigravityAvailable(Boolean(data.available));
					}
				})
				.catch(() => {
					setAntigravityError("Couldn't check Antigravity status.");
				});

			fetch("/api/v1/auth/openai-compatible/status")
				.then((res) => (res.ok ? res.json() : null))
				.then((data: { connected: boolean } | null) => {
					if (data) setOllamaConnected(data.connected);
				})
				.catch(() => {});
		}
	}, [refetchProfile, initialProfile, initialProviders, initialAiProviders]);

	const walletAddress = session?.user?.walletAddress ?? null;
	const displayName =
		profile?.resolvedDisplayName ?? session?.user?.displayName ?? "User";
	const avatarLetter = displayName.charAt(0).toUpperCase();

	// Build set of linked provider IDs for quick lookup. A link that just
	// succeeded counts even if the profile refetch has not reflected it yet.
	const linkedProviderIds = new Set<string>(
		profile?.linkedProviders.map((p) => p.provider) ?? [],
	);
	for (const [provider, feedback] of Object.entries(linkFeedback)) {
		if (feedback?.phase === "linked") linkedProviderIds.add(provider);
	}

	// Get provider login by provider ID
	const getProviderLogin = (providerId: string): string | null =>
		profile?.linkedProviders.find((p) => p.provider === providerId)
			?.providerLogin ?? null;

	const initiateProviderLink = async (providerId: string) => {
		const res = await fetch(`/api/auth/link/${providerId}`, {
			method: "POST",
		});
		if (!res.ok) return;
		signIn(providerId, {
			callbackUrl: `/profile?linked=${providerId}`,
		});
	};

	// Start (or retry) GitHub linking through the operator hub. A failure to start
	// stays on the GitHub row — no navigation, no reload.
	const startHubGithubLink = () => {
		setAttestationStarting(true);
		setProviderFeedback("github", undefined);
		void fetch("/api/v1/identity/bindings/import/start", {
			method: "POST",
		})
			.then(async (res) => {
				if (!res.ok) throw new Error("start failed");
				const data = (await res.json()) as { authorizeUrl: string };
				window.location.assign(data.authorizeUrl);
			})
			.catch(() => {
				setAttestationStarting(false);
				setProviderFeedback("github", { phase: "error", code: "link_failed" });
			});
	};

	const githubFeedback = linkFeedback.github;

	return (
		<PageContainer maxWidth="2xl">
			{/* Page heading */}
			<h1 className="font-semibold text-2xl text-foreground">Profile</h1>
			<div className="border-border border-b" />

			{/* Legacy OAuth link error with no provider to attach it to */}
			<LinkErrorNotice code={legacyError} />

			{/* ── Profile section (display name + avatar color, no divider between) ── */}

			<div className="py-3">
				<div className="flex items-center justify-between gap-4 py-2">
					<div className="font-medium text-foreground text-sm">
						Display Name
					</div>
					<div className="flex items-center gap-3">
						<Avatar
							className="size-8"
							style={{ "--avatar-bg": selectedColor } as React.CSSProperties}
						>
							<AvatarFallback className="bg-[var(--avatar-bg)] font-semibold text-primary-foreground text-sm">
								{avatarLetter}
							</AvatarFallback>
						</Avatar>
						<span className="rounded-md border border-input bg-background px-3 py-1.5 text-foreground text-sm">
							{displayName}
						</span>
					</div>
				</div>
				<div className="flex items-center justify-between gap-4 py-2">
					<div className="font-medium text-foreground text-sm">
						Avatar Color
					</div>
					<ColorPickerSwatch
						colors={AVATAR_COLORS}
						selected={selectedColor}
						onSelect={setSelectedColor}
					/>
				</div>
			</div>
			<div className="border-border border-b" />

			{/* ── Wallet & Connected Accounts ── */}

			<SectionHeading>Wallet &amp; Connected Accounts</SectionHeading>

			<SettingRow
				icon={<EthereumIcon className="size-5" />}
				label="Ethereum"
				{...(walletAddress
					? {}
					: { description: "Connect wallet to enable payments." })}
			>
				{walletAddress ? (
					<ConnectedBadge
						login={`${walletAddress.slice(0, 6)}...${walletAddress.slice(-4)}`}
					/>
				) : (
					<Button
						variant="outline"
						size="sm"
						onClick={() => openConnectModal?.()}
					>
						Connect
					</Button>
				)}
			</SettingRow>

			{OAUTH_PROVIDERS.filter(
				({ id }) => configuredProviders.has(id) || linkedProviderIds.has(id),
			).map(({ id, label, description, Icon }) => {
				const isLinked = linkedProviderIds.has(id);
				const login = getProviderLogin(id);
				const feedback = linkFeedback[id];

				return (
					<SettingRow
						key={id}
						icon={<Icon className="size-5" />}
						label={label}
						description={description}
						note={<LinkFeedbackNote feedback={feedback} />}
					>
						{feedback?.phase === "pending" ? (
							<LinkPending />
						) : !isLinked && !feedback && profileState !== "ready" ? (
							<AccountsUnknown state={profileState} />
						) : isLinked ? (
							<div className="flex items-center gap-2">
								<ConnectedBadge login={login ?? "Connected"} />
								{walletAddress &&
								id === "github" &&
								configuredProviders.has(id) ? (
									<Button
										variant="outline"
										size="sm"
										onClick={() => initiateProviderLink(id)}
									>
										Link another GitHub
									</Button>
								) : null}
							</div>
						) : (
							<Button
								variant="outline"
								size="sm"
								onClick={() => initiateProviderLink(id)}
							>
								{feedback?.phase === "error" ? "Retry" : "Link"}
							</Button>
						)}
					</SettingRow>
				);
			})}

			{/* GitHub when node-local OAuth is not configured (task.5024): the operator
          hub runs the authorization and redirects back with #attestation=<jwt> for the
          auto-import effect above. Copy deliberately matches OAUTH_PROVIDERS above —
          "Link your GitHub account." / "Link" — because the operator hop is OUR
          plumbing, not something a contributor should have to understand. Any wording
          that leaks it ("verify via this environment's operator hub") is a bug. */}
			{(providersLoaded || githubFeedback !== undefined) &&
				!configuredProviders.has("github") &&
				!linkedProviderIds.has("github") && (
					<SettingRow
						icon={<GitHubIcon className="size-5" />}
						label="GitHub"
						description="Link your GitHub account."
						note={<LinkFeedbackNote feedback={githubFeedback} />}
					>
						{githubFeedback?.phase === "pending" ? (
							<LinkPending />
						) : !githubFeedback && profileState !== "ready" ? (
							<AccountsUnknown state={profileState} />
						) : (
							<Button
								variant="outline"
								size="sm"
								disabled={attestationStarting}
								onClick={startHubGithubLink}
							>
								{attestationStarting ? (
									<>
										<Spinner />
										Redirecting to GitHub…
									</>
								) : githubFeedback?.phase === "error" ? (
									"Retry"
								) : (
									"Link"
								)}
							</Button>
						)}
					</SettingRow>
				)}

			{/* ── AI Providers (BYO-AI) ── */}

			<SectionHeading>AI Providers</SectionHeading>

			<SettingRow
				icon={<OpenAIIcon className="size-5" />}
				label="ChatGPT"
				description={
					chatGptConnected
						? "Your ChatGPT subscription is linked."
						: "Connect your ChatGPT subscription for $0 AI usage."
				}
			>
				{chatGptConnected ? (
					<div className="flex items-center gap-2">
						<ConnectedBadge login="Connected" />
						<Button
							variant="ghost"
							size="sm"
							disabled={chatGptLoading}
							onClick={async () => {
								setChatGptLoading(true);
								try {
									const res = await fetch(
										"/api/v1/auth/openai-codex/disconnect",
										{ method: "POST" },
									);
									if (res.ok) {
										setChatGptConnected(false);
										void queryClient?.invalidateQueries({
											queryKey: BYO_STATUS_QUERY_KEY,
										});
									}
								} finally {
									setChatGptLoading(false);
								}
							}}
						>
							Disconnect
						</Button>
					</div>
				) : !chatGptLoading ? (
					<Button
						variant="outline"
						size="sm"
						onClick={() => setChatGptLoading(true)}
					>
						Connect
					</Button>
				) : null}
			</SettingRow>

			{/* Expanded connect flow — renders below the setting row */}
			{chatGptLoading && !chatGptConnected && (
				<ChatGptConnectFlow
					onComplete={() => {
						setChatGptConnected(true);
						setChatGptLoading(false);
						void queryClient?.invalidateQueries({
							queryKey: BYO_STATUS_QUERY_KEY,
						});
					}}
					onCancel={() => setChatGptLoading(false)}
				/>
			)}

			<SettingRow
				icon={<GoogleIcon className="size-5" />}
				label="Antigravity"
				description={
					antigravityConnected
						? "Your Google Antigravity account is linked."
						: antigravityAvailable
							? "Connect your Google Antigravity account to run headless CLI sessions."
							: "Sandbox access is required to connect Antigravity."
				}
				note={
					antigravityError ? (
						<div role="alert" className="text-destructive text-sm">
							{antigravityError}
						</div>
					) : undefined
				}
			>
				{antigravityConnected ? (
					<div className="flex items-center gap-2">
						<ConnectedBadge login="Connected" />
						<Button
							variant="ghost"
							size="sm"
							disabled={antigravityDisconnecting}
							onClick={async () => {
								setAntigravityDisconnecting(true);
								setAntigravityError("");
								try {
									const res = await fetch(
										"/api/v1/auth/antigravity/disconnect",
										{ method: "POST" },
									);
									if (res.ok) {
										setAntigravityConnected(false);
										void queryClient?.invalidateQueries({
											queryKey: BYO_STATUS_QUERY_KEY,
										});
									} else {
										setAntigravityError("Failed to disconnect Antigravity.");
									}
								} catch {
									setAntigravityError("Failed to disconnect Antigravity.");
								} finally {
									setAntigravityDisconnecting(false);
								}
							}}
						>
							Disconnect
						</Button>
					</div>
				) : antigravityAvailable && !antigravityExpanded ? (
					<Button
						variant="outline"
						size="sm"
						onClick={() => {
							setAntigravityError("");
							setAntigravityExpanded(true);
						}}
					>
						Connect
					</Button>
				) : !antigravityAvailable ? (
					<span className="text-muted-foreground text-xs">Unavailable</span>
				) : null}
			</SettingRow>

			{antigravityExpanded && !antigravityConnected && (
				<AntigravityConnectFlow
					onComplete={() => {
						setAntigravityConnected(true);
						setAntigravityExpanded(false);
						void queryClient?.invalidateQueries({
							queryKey: BYO_STATUS_QUERY_KEY,
						});
					}}
					onCancel={() => setAntigravityExpanded(false)}
				/>
			)}

			<SettingRow
				icon={<ServerIcon className="size-5" />}
				label="Local LLM"
				description={
					ollamaConnected
						? "Your endpoint is connected."
						: "Connect Ollama, vLLM, or any OpenAI-compatible server."
				}
			>
				{ollamaConnected ? (
					<div className="flex items-center gap-2">
						<ConnectedBadge login="Connected" />
						<Button
							variant="ghost"
							size="sm"
							disabled={ollamaLoading}
							onClick={async () => {
								setOllamaLoading(true);
								try {
									const res = await fetch(
										"/api/v1/auth/openai-compatible/disconnect",
										{ method: "POST" },
									);
									if (res.ok) {
										setOllamaConnected(false);
										void queryClient?.invalidateQueries({
											queryKey: BYO_STATUS_QUERY_KEY,
										});
									}
								} finally {
									setOllamaLoading(false);
								}
							}}
						>
							Disconnect
						</Button>
					</div>
				) : (
					<Button
						variant="outline"
						size="sm"
						onClick={() => setOllamaExpanded(!ollamaExpanded)}
					>
						Connect
					</Button>
				)}
			</SettingRow>

			{/* Expanded connect form */}
			{ollamaExpanded && !ollamaConnected && (
				<div className="space-y-3 rounded-lg border border-border bg-card p-4">
					<div className="space-y-2">
						<label
							htmlFor="ollama-url"
							className="font-medium text-foreground text-sm"
						>
							Endpoint URL
						</label>
						<input
							id="ollama-url"
							type="url"
							placeholder="http://localhost:11434"
							value={ollamaUrl}
							onChange={(e) => {
								setOllamaUrl(e.target.value);
								setOllamaError("");
							}}
							className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-ring/50"
						/>
						<p className="text-muted-foreground text-xs">
							Use a{" "}
							<a
								href="https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/"
								target="_blank"
								rel="noopener noreferrer"
								className="underline"
							>
								Cloudflare Tunnel
							</a>{" "}
							for remote access.{" "}
							<a
								href="https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/guides/connect-local-llm.md"
								target="_blank"
								rel="noopener noreferrer"
								className="underline"
							>
								Setup guide
							</a>
						</p>
					</div>
					<div className="space-y-2">
						<label
							htmlFor="ollama-key"
							className="font-medium text-foreground text-sm"
						>
							API Key
						</label>
						<input
							id="ollama-key"
							type="password"
							placeholder="sk-..."
							value={ollamaApiKey}
							onChange={(e) => {
								setOllamaApiKey(e.target.value);
								setOllamaError("");
							}}
							className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-ring/50"
						/>
					</div>
					{ollamaError && (
						<p className="text-destructive text-sm">{ollamaError}</p>
					)}
					<div className="flex gap-2">
						<Button
							size="sm"
							disabled={ollamaLoading || !ollamaUrl || !ollamaApiKey}
							onClick={async () => {
								setOllamaLoading(true);
								setOllamaError("");
								try {
									const res = await fetch(
										"/api/v1/auth/openai-compatible/connect",
										{
											method: "POST",
											headers: { "Content-Type": "application/json" },
											body: JSON.stringify({
												endpointUrl: ollamaUrl,
												apiKey: ollamaApiKey,
											}),
										},
									);
									const data = await res.json();
									if (res.ok) {
										setOllamaConnected(true);
										setOllamaExpanded(false);
										setOllamaUrl("");
										setOllamaApiKey("");
										void queryClient?.invalidateQueries({
											queryKey: BYO_STATUS_QUERY_KEY,
										});
									} else {
										setOllamaError(data.error ?? "Connection failed");
									}
								} catch {
									setOllamaError("Failed to connect");
								} finally {
									setOllamaLoading(false);
								}
							}}
						>
							{ollamaLoading ? "Testing..." : "Test & Connect"}
						</Button>
						<Button
							variant="ghost"
							size="sm"
							onClick={() => {
								setOllamaExpanded(false);
								setOllamaError("");
							}}
						>
							Cancel
						</Button>
					</div>
				</div>
			)}

			{/* ── Ownership ── */}

			<AiAccessProfile />

			<SectionHeading>Ownership</SectionHeading>

			<div className="py-5">
				<Button variant="outline" asChild>
					<Link href="/gov/holdings">
						View Ownership
						<ArrowRight className="size-4" aria-hidden="true" />
					</Link>
				</Button>
			</div>
		</PageContainer>
	);
}
