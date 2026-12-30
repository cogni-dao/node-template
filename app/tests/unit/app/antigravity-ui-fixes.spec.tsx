// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/antigravity-ui-fixes.spec`
 * Purpose: Regression tests for Derek's candidate-a Antigravity UI findings.
 * Scope:
 *   1. ChatComposerExtras shows the Antigravity tab when a `cli` agent is advertised,
 *      switches to a compatible `cli` agent (`cli:developer`) when selecting Antigravity,
 *      and hides Antigravity when no `cli` agent is advertised.
 *   2. Sharing one QueryClient between ChatComposerExtras and CreateScheduleForm
 *      never collides on agent cache shape and renders only real agents (no runtimes).
 *   3. ProfileView with initialAiProviders renders final provider states on first
 *      paint with zero loading flash and zero mount fetches to /api/v1/auth/*\/status,
 *      and AntigravityConnectFlow asks for an authentication code (not callback URL).
 * Invariants: Zero real network requests; mocks confined to external UI/next boundaries.
 * Side-effects: none
 * Links: ChatComposerExtras.tsx, ModelPicker.tsx, create-form.tsx, profile/view.tsx
 * @vitest-environment happy-dom
 * @internal
 */

import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import type React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
	useSearchParams: () => new URLSearchParams(),
}));

vi.mock("next-auth/react", () => ({
	signIn: vi.fn(),
	useSession: () => ({
		data: { user: { walletAddress: null, displayName: "Tester" } },
		update: vi.fn(),
	}),
}));

vi.mock("@rainbow-me/rainbowkit", () => ({
	useConnectModal: () => ({ openConnectModal: vi.fn() }),
}));

vi.mock("@/components", () => {
	const Icon = () => null;
	return {
		Avatar: (props: { children: React.ReactNode }) => (
			<div>{props.children}</div>
		),
		AvatarFallback: (props: { children: React.ReactNode }) => (
			<span>{props.children}</span>
		),
		Button: ({
			asChild: _asChild,
			...props
		}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
			asChild?: boolean;
		}) => <button type="button" {...props} />,
		DiscordIcon: Icon,
		EthereumIcon: Icon,
		GitHubIcon: Icon,
		GoogleIcon: Icon,
		Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => (
			<input {...props} />
		),
		PageContainer: (props: { children: React.ReactNode }) => (
			<main>{props.children}</main>
		),
		Select: (props: {
			value?: string;
			onValueChange?: (v: string) => void;
			children: React.ReactNode;
		}) => <div data-testid="select">{props.children}</div>,
		SelectContent: (props: { children: React.ReactNode }) => (
			<div data-testid="select-content">{props.children}</div>
		),
		SelectItem: (props: { value: string; children: React.ReactNode }) => (
			<div data-testid={`agent-item-${props.value}`}>{props.children}</div>
		),
		SelectTrigger: (props: { id?: string; children: React.ReactNode }) => (
			<div id={props.id}>{props.children}</div>
		),
		SelectValue: (props: { placeholder?: string }) => (
			<span>{props.placeholder ?? ""}</span>
		),
	};
});

vi.mock("@/components/kit/overlays/Dialog", () => ({
	Dialog: (props: {
		open: boolean;
		onOpenChange?: (open: boolean) => void;
		children: React.ReactNode;
	}) => <div data-open={props.open ? "true" : "false"}>{props.children}</div>,
	DialogContent: (props: { children: React.ReactNode }) => (
		<div data-testid="dialog-content">{props.children}</div>
	),
	DialogHeader: (props: { children: React.ReactNode }) => (
		<div>{props.children}</div>
	),
	DialogTitle: (props: { children: React.ReactNode }) => (
		<h2>{props.children}</h2>
	),
	DialogTrigger: (props: { children: React.ReactNode }) => (
		<>{props.children}</>
	),
}));

vi.mock("@/features/ai/icons/providers/OpenAIIcon", () => ({
	OpenAIIcon: () => null,
}));

vi.mock("@/app/(app)/profile/AiAccessProfile.client", () => ({
	AiAccessProfile: () => null,
}));

import { ProfileView } from "@/app/(app)/profile/view";
import { CreateScheduleForm } from "@/app/(app)/schedules/create-form";
import { ChatComposerExtras } from "@/features/ai/components/ChatComposerExtras";
import { CHATGPT_MODELS } from "@/features/ai/components/ModelPicker";
import { pickCompatibleModelRef } from "@/features/ai/harness-compatibility";
import { setPreferredModelId } from "@/features/ai/preferences/model-preference";

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

const MODELS_RESPONSE = {
	models: [
		{
			ref: { providerKey: "platform", modelId: "deepseek/free" },
			label: "DeepSeek Free",
			requiresPlatformCredits: false,
			providerLabel: "Platform",
			capabilities: {
				streaming: true,
				tools: true,
				structuredOutput: true,
				vision: false,
			},
		},
		{
			ref: { providerKey: "antigravity", modelId: "default" },
			label: "Antigravity Default",
			requiresPlatformCredits: false,
			providerLabel: "Antigravity",
			capabilities: {
				streaming: true,
				tools: true,
				structuredOutput: false,
				vision: false,
			},
		},
	],
	defaultRef: { providerKey: "platform", modelId: "deepseek/free" },
};

const AGENTS_RESPONSE = {
	agents: [
		{
			agentId: "cli:developer",
			graphId: "cli:developer",
			name: "Developer",
			description: "Autonomous node developer",
			supportedHarnesses: ["cli"],
		},
		{
			agentId: "cli:knowledge-reviewer",
			graphId: "cli:knowledge-reviewer",
			name: "Knowledge Reviewer",
			description: "Fresh-context knowledge & design reviewer",
			supportedHarnesses: ["cli"],
		},
		{
			agentId: "langgraph:cogni",
			graphId: "langgraph:cogni",
			name: "Cogni",
			description: "Default operator",
			supportedHarnesses: ["langgraph"],
		},
		{
			agentId: "langgraph:work-prioritizer",
			graphId: "langgraph:work-prioritizer",
			name: "Work Prioritizer",
			description: "Triages open work",
			supportedHarnesses: ["langgraph"],
		},
		{
			agentId: "langgraph:work-closeout",
			graphId: "langgraph:work-closeout",
			name: "Work Closeout",
			description: "Closes live shipped work",
			supportedHarnesses: ["langgraph"],
		},
	],
	defaultAgentId: "langgraph:cogni",
};

function stubCatalogFetch() {
	return vi.fn((input: string) => {
		if (input === "/api/v1/ai/models") {
			return Promise.resolve(json(MODELS_RESPONSE));
		}
		if (input === "/api/v1/ai/agents") {
			return Promise.resolve(json(AGENTS_RESPONSE));
		}
		if (input === "/api/v1/auth/antigravity/status") {
			return Promise.resolve(
				json({
					connected: true,
					available: true,
					connectionId: "conn-agy-1",
				}),
			);
		}
		if (input === "/api/v1/auth/antigravity/authorize") {
			return Promise.resolve(
				json({
					loginId: "22222222-2222-4222-8222-222222222222",
					authorizeUrl:
						"https://accounts.google.com/o/oauth2/auth?client_id=test",
				}),
			);
		}
		if (input === "/api/v1/auth/openai-codex/status") {
			return Promise.resolve(json({ connected: false }));
		}
		if (input === "/api/v1/auth/openai-compatible/status") {
			return Promise.resolve(json({ connected: false }));
		}
		return Promise.resolve(json({ connected: false }));
	});
}

describe("Antigravity live-test UI fixes", () => {
	beforeEach(() => {
		window.localStorage.clear();
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("shows Antigravity tab in ChatComposerExtras on langgraph:cogni and selects compatible cli:developer agent", async () => {
		vi.stubGlobal("fetch", stubCatalogFetch());
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const onModelChange = vi.fn();
		const onGraphChange = vi.fn();

		render(
			<QueryClientProvider client={queryClient}>
				<ChatComposerExtras
					selectedModel="deepseek/free"
					onModelChange={onModelChange}
					defaultModelId="deepseek/free"
					selectedGraph="langgraph:cogni"
					onGraphChange={onGraphChange}
				/>
			</QueryClientProvider>,
		);

		const agyTab = await screen.findByRole("button", { name: "Antigravity" });
		expect(agyTab).toBeInTheDocument();

		// Wait for BYO status and agents cache to hydrate so clicking Antigravity selects cli:developer.
		await waitFor(() => {
			expect(queryClient.getQueryData(["ai-byo-statuses"])).toMatchObject({
				antigravityConnectionId: "conn-agy-1",
			});
			expect(queryClient.getQueryData(["ai-agents"])).toEqual(AGENTS_RESPONSE);
		});

		fireEvent.click(agyTab);
		expect(onGraphChange).toHaveBeenCalledWith("cli:developer");
		expect(onModelChange).toHaveBeenCalledWith({
			providerKey: "antigravity",
			modelId: "default",
			connectionId: "conn-agy-1",
		});
	});

	it("keeps cli:developer selected when switching between Antigravity and ChatGPT", async () => {
		vi.stubGlobal("fetch", stubCatalogFetch());
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const onGraphChange = vi.fn();

		render(
			<QueryClientProvider client={queryClient}>
				<ChatComposerExtras
					selectedModel="default"
					onModelChange={vi.fn()}
					defaultModelId="default"
					selectedGraph="cli:developer"
					onGraphChange={onGraphChange}
				/>
			</QueryClientProvider>,
		);

		const chatGptTab = await screen.findByRole("button", { name: "ChatGPT" });
		await waitFor(() => {
			expect(queryClient.getQueryData(["ai-agents"])).toEqual(AGENTS_RESPONSE);
		});
		fireEvent.click(chatGptTab);
		expect(onGraphChange).not.toHaveBeenCalled();
	});

	it("shares QueryClient between ChatComposerExtras and CreateScheduleForm without cache collision or fake runtime agents", async () => {
		vi.stubGlobal("fetch", stubCatalogFetch());
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});

		const chatView = render(
			<QueryClientProvider client={queryClient}>
				<ChatComposerExtras
					selectedModel="deepseek/free"
					onModelChange={vi.fn()}
					defaultModelId="deepseek/free"
					selectedGraph="langgraph:cogni"
					onGraphChange={vi.fn()}
				/>
			</QueryClientProvider>,
		);
		await waitFor(() => {
			expect(queryClient.getQueryData(["ai-agents"])).toEqual(AGENTS_RESPONSE);
		});
		chatView.unmount();

		render(
			<QueryClientProvider client={queryClient}>
				<CreateScheduleForm onClose={vi.fn()} onPendingChange={vi.fn()} />
			</QueryClientProvider>,
		);

		expect(
			await screen.findByTestId("agent-item-cli:developer"),
		).toHaveTextContent("Developer");
		expect(
			screen.getByTestId("agent-item-cli:knowledge-reviewer"),
		).toHaveTextContent("Knowledge Reviewer");
		expect(screen.getByTestId("agent-item-langgraph:cogni")).toHaveTextContent(
			"Cogni",
		);
		expect(
			screen.getByTestId("agent-item-langgraph:work-prioritizer"),
		).toHaveTextContent("Work Prioritizer");
		expect(
			screen.getByTestId("agent-item-langgraph:work-closeout"),
		).toHaveTextContent("Work Closeout");
		expect(
			screen.queryByTestId("agent-item-antigravity:agent"),
		).not.toBeInTheDocument();
		expect(
			screen.queryByTestId("agent-item-codex:agent"),
		).not.toBeInTheDocument();
	});

	it("renders ProfileView AI providers from SSR props with zero status fetches and crisp OAuth copy", async () => {
		const fetchMock = stubCatalogFetch();
		vi.stubGlobal("fetch", fetchMock);

		render(
			<ProfileView
				initialProfile={{
					displayName: "Derek",
					avatarColor: "#6366f1",
					resolvedDisplayName: "Derek",
					linkedProviders: [],
				}}
				initialProviders={[]}
				initialAiProviders={{
					chatGptConnected: true,
					antigravityConnected: false,
					antigravityAvailable: true,
					localConnected: false,
				}}
			/>,
		);

		expect(
			screen.queryByText("Loading sandbox sign-in availability…"),
		).not.toBeInTheDocument();
		expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
		expect(screen.getByText("Connected")).toBeInTheDocument();
		await act(async () => {});
		expect(fetchMock).not.toHaveBeenCalledWith(
			"/api/v1/auth/openai-codex/status",
		);
		expect(fetchMock).not.toHaveBeenCalledWith(
			"/api/v1/auth/antigravity/status",
		);
		expect(fetchMock).not.toHaveBeenCalledWith(
			"/api/v1/auth/openai-compatible/status",
		);

		// Open Antigravity connect flow and verify Step 2 copy asks for authentication code only.
		const antigravityRow = screen
			.getByText("Antigravity")
			.closest(".flex.flex-col") as HTMLElement | null;
		expect(antigravityRow).not.toBeNull();
		if (antigravityRow) {
			fireEvent.click(
				within(antigravityRow).getByRole("button", { name: "Connect" }),
			);
		}

		expect(
			await screen.findByLabelText("Step 2 — Paste your authentication code"),
		).toBeInTheDocument();
		expect(screen.queryByText(/callback URL/i)).not.toBeInTheDocument();
	});

	it("pickCompatibleModelRef prefers connected codex over disconnected antigravity on cli agents and keeps platform on langgraph", () => {
		const apiModels = MODELS_RESPONSE.models.map((m) => ({
			ref: m.ref,
		}));
		expect(
			pickCompatibleModelRef({
				supportedHarnesses: ["cli"],
				apiModels,
				connections: { chatGptConnectionId: "conn-gpt-1" },
				chatGptModels: CHATGPT_MODELS,
			}),
		).toEqual({
			providerKey: "codex",
			modelId: CHATGPT_MODELS[0].id,
			connectionId: "conn-gpt-1",
		});
		expect(
			pickCompatibleModelRef({
				supportedHarnesses: ["cli"],
				apiModels,
				connections: {
					antigravityConnectionId: "conn-agy-1",
					chatGptConnectionId: "conn-gpt-1",
				},
				chatGptModels: CHATGPT_MODELS,
			}),
		).toEqual({
			providerKey: "antigravity",
			modelId: "default",
			connectionId: "conn-agy-1",
		});
		expect(
			pickCompatibleModelRef({
				supportedHarnesses: ["langgraph"],
				apiModels,
				connections: { chatGptConnectionId: "conn-gpt-1" },
				chatGptModels: CHATGPT_MODELS,
			}),
		).toEqual({
			providerKey: "platform",
			modelId: "deepseek/free",
		});
	});

	it("hides Antigravity tab in ChatComposerExtras when no cli agent is advertised", async () => {
		const langgraphOnlyAgents = {
			agents: AGENTS_RESPONSE.agents.filter(
				(a) => !a.supportedHarnesses?.includes("cli"),
			),
			defaultAgentId: "langgraph:cogni",
		};
		vi.stubGlobal(
			"fetch",
			vi.fn((input: string) => {
				if (input === "/api/v1/ai/models") {
					return Promise.resolve(json(MODELS_RESPONSE));
				}
				if (input === "/api/v1/ai/agents") {
					return Promise.resolve(json(langgraphOnlyAgents));
				}
				return Promise.resolve(json({ connected: false }));
			}),
		);
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});

		render(
			<QueryClientProvider client={queryClient}>
				<ChatComposerExtras
					selectedModel="deepseek/free"
					onModelChange={vi.fn()}
					defaultModelId="deepseek/free"
					selectedGraph="langgraph:cogni"
					onGraphChange={vi.fn()}
				/>
			</QueryClientProvider>,
		);

		expect(
			await screen.findByRole("button", { name: "ChatGPT" }),
		).toBeInTheDocument();
		await waitFor(() => {
			expect(queryClient.getQueryData(["ai-agents"])).toEqual(
				langgraphOnlyAgents,
			);
			expect(queryClient.getQueryData(["ai-models"])).toEqual(MODELS_RESPONSE);
		});
		expect(
			screen.queryByRole("button", { name: "Antigravity" }),
		).not.toBeInTheDocument();
	});

	it("hydrates a saved ChatGPT preference as codex with connectionId instead of platform", async () => {
		setPreferredModelId("gpt-5.4");
		vi.stubGlobal(
			"fetch",
			vi.fn((input: string) => {
				if (input === "/api/v1/ai/models") {
					return Promise.resolve(json(MODELS_RESPONSE));
				}
				if (input === "/api/v1/ai/agents") {
					return Promise.resolve(json(AGENTS_RESPONSE));
				}
				if (input === "/api/v1/auth/openai-codex/status") {
					return Promise.resolve(
						json({ connected: true, connectionId: "conn-gpt-1" }),
					);
				}
				return Promise.resolve(json({ connected: false }));
			}),
		);
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const onModelChange = vi.fn();

		render(
			<QueryClientProvider client={queryClient}>
				<ChatComposerExtras
					selectedModel="deepseek/free"
					onModelChange={onModelChange}
					defaultModelId="deepseek/free"
					selectedGraph="langgraph:cogni"
					onGraphChange={vi.fn()}
				/>
			</QueryClientProvider>,
		);

		await waitFor(() => {
			expect(onModelChange).toHaveBeenCalledWith({
				providerKey: "codex",
				modelId: "gpt-5.4",
				connectionId: "conn-gpt-1",
			});
		});
		expect(onModelChange).not.toHaveBeenCalledWith({
			providerKey: "platform",
			modelId: "gpt-5.4",
		});
	});
});
