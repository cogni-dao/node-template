// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/unit/app/chat-page-zero-credits.spec`
 * Purpose: Validate zero-credit model selection and requested-thread readiness.
 * Scope: Chat rendering gates with real query hooks; no payment/auth flows.
 * Invariants: INV-UI-NO-PAID-DEFAULT-WHEN-ZERO - UI must not display paid model when credits are 0 or loading.
 * Side-effects: none (mocked dependencies)
 * Links: src/app/(app)/chat/page.tsx, tests/_fixtures/ai/fixtures.ts, src/core/chat/rules.ts
 * @vitest-environment jsdom
 * @internal
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SessionProvider } from "next-auth/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import {
  createModelsPaidOnly,
  createModelsWithFree,
} from "@tests/_fixtures/ai/fixtures";
import { clearOrgsCache, setActiveScope } from "@cogni/knowledge-base-ui/orgs";
import { ChatView as ChatPage } from "@/app/(app)/chat/view";

const threadRequest = vi.hoisted(() => ({ key: null as string | null }));
vi.mock("next/navigation", () => ({
  useSearchParams: () =>
    new URLSearchParams(threadRequest.key ? { thread: threadRequest.key } : {}),
}));

// Mock components and localStorage utilities (use real hooks with seeded QueryClient)
vi.mock("@/features/ai/public", async () => {
  const actual = await vi.importActual("@/features/ai/public");
  return {
    ...actual,
    getPreferredModelId: vi.fn(() => null),
    setPreferredModelId: vi.fn(),
    ChatComposerExtras: (props: {
      selectedModel: string;
      defaultModelId: string;
      balance?: number;
    }) => (
      <div data-testid="composer-extras">
        <div data-testid="selected-model">{props.selectedModel}</div>
        <div data-testid="default-model">{props.defaultModelId}</div>
        <div data-testid="composer-balance">{String(props.balance)}</div>
      </div>
    ),
  };
});

vi.mock("@/features/ai/chat/providers/ChatRuntimeProvider.client", () => ({
  ChatRuntimeProvider: (props: {
    children: React.ReactNode;
    modelRef: { providerKey: string; modelId: string; connectionId?: string };
    defaultModelId: string;
    disabled: boolean;
    billTo?: string | null;
  }) => (
    <div data-testid="runtime-provider">
      <div data-testid="provider-bill-to">{props.billTo ?? ""}</div>
      <div data-testid="provider-selected-model">{props.modelRef.modelId}</div>
      <div data-testid="provider-default-model">{props.defaultModelId}</div>
      <div data-testid="provider-disabled">{String(props.disabled)}</div>
      {props.children}
    </div>
  ),
}));

vi.mock("@/components", () => ({
  Button: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props} />
  ),
  Sheet: (props: { children: React.ReactNode }) => <div>{props.children}</div>,
  SheetContent: (props: { children: React.ReactNode }) => (
    <div>{props.children}</div>
  ),
  SheetTitle: (props: { children: React.ReactNode }) => (
    <div>{props.children}</div>
  ),
  Thread: (props: { composerLeft: React.ReactNode }) => (
    <div data-testid="thread">{props.composerLeft}</div>
  ),
  ErrorAlert: (props: { code: string; message: string }) => (
    <div data-testid="error-alert">
      <div data-testid="error-code">{props.code}</div>
      <div data-testid="error-message">{props.message}</div>
    </div>
  ),
  Tooltip: (props: { children: React.ReactNode }) => <>{props.children}</>,
  TooltipTrigger: (props: { children: React.ReactNode }) => (
    <>{props.children}</>
  ),
  TooltipContent: (props: { children: React.ReactNode }) => (
    <span>{props.children}</span>
  ),
}));

vi.mock("next-auth/react", () => ({
  SessionProvider: (props: { children: React.ReactNode }) => props.children,
  signOut: vi.fn(),
  useSession: () => ({ data: { user: { id: "u1" } } }),
}));

vi.mock("next/link", () => ({
  default: (props: { href: string; className?: string; children: React.ReactNode }) => (
    <a href={props.href} className={props.className}>
      {props.children}
    </a>
  ),
}));

// Mock payments feature boundary - controls useCreditsSummary behavior per test
const mockUseCreditsSummary = vi.fn();
vi.mock("@/features/payments/public", () => ({
  useCreditsSummary: () => mockUseCreditsSummary(),
}));

describe("ChatPage - Zero Credits Invariant", () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    vi.clearAllMocks();
    clearOrgsCache();
    threadRequest.key = null;
  });

  it("MUST NOT show paid model label during loading phase", async () => {
    // Simulate loading state
    mockUseCreditsSummary.mockReturnValue({
      data: undefined,
      isLoading: true,
    });

    const { container } = render(
      <SessionProvider session={null}>
        <QueryClientProvider client={queryClient}>
          <ChatPage />
        </QueryClientProvider>
      </SessionProvider>
    );

    // Should show loading state, NOT render chat with any model
    expect(screen.queryByTestId("runtime-provider")).toBeNull();
    expect(screen.queryByTestId("composer-extras")).toBeNull();
    expect(screen.getByRole("status", { name: "Loading" }).textContent).toBe("");

    // Verify no paid model names appear anywhere in DOM
    expect(container.textContent).not.toContain("GPT-5 Nano");
    expect(container.textContent).not.toContain("gpt-5-nano");
  });

  it("MUST NOT pass paid defaultModelId when user has zero credits", async () => {
    // Mock zero credits state
    mockUseCreditsSummary.mockReturnValue({
      data: { balanceCredits: 0, ledger: [] },
      isLoading: false,
    });

    const modelsData = createModelsWithFree();
    queryClient.setQueryData(["ai-models"], modelsData);

    render(
      <SessionProvider session={null}>
        <QueryClientProvider client={queryClient}>
          <ChatPage />
        </QueryClientProvider>
      </SessionProvider>
    );

    await waitFor(() => {
      expect(screen.queryByTestId("runtime-provider")).toBeInTheDocument();
    });

    // CRITICAL: defaultModelId prop passed to components MUST NOT be the paid model
    const defaultModelElement = screen.queryByTestId("provider-default-model");
    expect(defaultModelElement?.textContent).toBe("free-model-123");
    expect(defaultModelElement?.textContent).not.toBe("paid-model-456");

    const composerDefaultElement = screen.queryByTestId("default-model");
    expect(composerDefaultElement?.textContent).toBe("free-model-123");
    expect(composerDefaultElement?.textContent).not.toBe("paid-model-456");

    // Verify free model is selected
    const selectedModelElement = screen.getByTestId("provider-selected-model");
    expect(selectedModelElement.textContent).toBe("free-model-123");
  });

  it("MUST block interaction when zero credits and no free models", async () => {
    // Mock zero credits state
    mockUseCreditsSummary.mockReturnValue({
      data: { balanceCredits: 0, ledger: [] },
      isLoading: false,
    });

    const modelsData = createModelsPaidOnly();
    queryClient.setQueryData(["ai-models"], modelsData);

    render(
      <SessionProvider session={null}>
        <QueryClientProvider client={queryClient}>
          <ChatPage />
        </QueryClientProvider>
      </SessionProvider>
    );

    await waitFor(() => {
      expect(screen.queryByTestId("error-alert")).toBeInTheDocument();
    });

    // Should NOT render chat provider at all in blocked state
    expect(screen.queryByTestId("runtime-provider")).toBeNull();

    // Should show error
    expect(screen.getByTestId("error-code").textContent).toBe("NO_FREE_MODELS");
  });

  const orgsAnswer = {
    orgs: [{ orgUserId: "o1", billingAccountId: "acct-org", name: "toks5.example.com", role: "spend", balance: 5000, status: "connected" }],
    next: null,
  };
  const answerOrgs = (answer: unknown) =>
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => new Response(JSON.stringify(String(url).includes("/api/v1/orgs") ? answer : {}), { status: 200 }));

  it("a spender with no credits of their own opens paid models by switching to an org that has credits: the page is no longer blocked, the chip returns to Personal, the composer gates on the ORG's balance and the run is billed to it", async () => {
    mockUseCreditsSummary.mockReturnValue({ data: { balanceCredits: 0, ledger: [] }, isLoading: false });
    queryClient.setQueryData(["ai-models"], createModelsPaidOnly());
    answerOrgs(orgsAnswer);
    render(
      <SessionProvider session={null}>
        <QueryClientProvider client={queryClient}>
          <ChatPage />
        </QueryClientProvider>
      </SessionProvider>
    );
    // Own balance 0 and no free model, Personal scope: blocked, exactly as before, and no chip.
    await waitFor(() => expect(screen.getByTestId("error-code").textContent).toBe("NO_FREE_MODELS"));
    expect(screen.queryByRole("button", { name: "Back to Personal" })).toBeNull();
    // Personal: the chip leaves no empty wrapper or padding behind.
    expect(screen.getByTestId("error-alert").parentElement?.children).toHaveLength(1);
    expect(screen.queryByTestId("runtime-provider")).toBeNull();
    await act(async () => setActiveScope("u1", "o1"));
    await waitFor(() => expect(screen.getByTestId("runtime-provider")).toBeInTheDocument());
    expect(screen.queryByTestId("error-alert")).toBeNull();
    expect(screen.getByTestId("composer-balance").textContent).toBe("5000");
    expect(screen.getByTestId("provider-bill-to").textContent).toBe("acct-org");
    expect(screen.getByTestId("selected-model").textContent).not.toBe("");
  });

  it("sends billTo only for an org scope: Personal and a stale stored org send none", async () => {
    mockUseCreditsSummary.mockReturnValue({ data: { balanceCredits: 100, ledger: [] }, isLoading: false });
    queryClient.setQueryData(["ai-models"], createModelsWithFree());
    answerOrgs(orgsAnswer);
    setActiveScope("u1", "removed-org");
    render(
      <SessionProvider session={null}>
        <QueryClientProvider client={queryClient}>
          <ChatPage />
        </QueryClientProvider>
      </SessionProvider>
    );
    await waitFor(() => expect(screen.getByTestId("runtime-provider")).toBeInTheDocument());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByTestId("provider-bill-to").textContent).toBe("");
    expect(screen.getByTestId("composer-balance").textContent).toBe("100");
    await act(async () => setActiveScope("u1", "o1"));
    await waitFor(() => expect(screen.getByTestId("provider-bill-to").textContent).toBe("acct-org"));
    expect(screen.getByTestId("composer-balance").textContent).toBe("5000");
    await act(async () => setActiveScope("u1", null));
    await waitFor(() => expect(screen.getByTestId("provider-bill-to").textContent).toBe(""));
    expect(screen.getByTestId("composer-balance").textContent).toBe("100");
  });

  it("keeps one indicator while initialization hands off to a pending thread", async () => {
    threadRequest.key = "requested-thread";
    mockUseCreditsSummary.mockReturnValue({ data: undefined, isLoading: true });
    queryClient.setQueryData(["ai-models"], createModelsWithFree());
    let finishThread!: (response: Response) => void;
    const pendingThread = new Promise<Response>((resolve) => {
      finishThread = resolve;
    });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (url) => {
        if (String(url).includes("/ai/threads/requested-thread")) {
          return pendingThread;
        }
        return new Response(JSON.stringify({ threads: [] }), { status: 200 });
      });
    const view = () => (
      <QueryClientProvider client={queryClient}>
        <ChatPage />
      </QueryClientProvider>
    );
    try {
      const { rerender } = render(view());
      const indicator = screen.getByRole("status", { name: "Loading" });
      mockUseCreditsSummary.mockReturnValue({
        data: { balanceCredits: 0 },
        isLoading: false,
      });
      await act(async () => rerender(view()));
      expect(screen.getByRole("status", { name: "Loading" })).toBe(indicator);
      expect(screen.queryByTestId("runtime-provider")).toBeNull();

      await act(async () => {
        finishThread(
          new Response(
            JSON.stringify({
              messages: [
                {
                  id: "saved-answer",
                  role: "assistant",
                  parts: [{ type: "text", text: "Saved answer" }],
                },
              ],
            }),
            { status: 200 }
          )
        );
      });
      await waitFor(() => {
        expect(screen.getByTestId("runtime-provider")).toBeInTheDocument();
      });
      expect(screen.queryByRole("status", { name: "Loading" })).toBeNull();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it.each([
    "error",
    "empty",
    "empty-new",
    "loaded",
  ] as const)("gates a requested %s thread and retries its load", async (state) => {
    threadRequest.key = "requested-thread";
    mockUseCreditsSummary.mockReturnValue({
      data: { balanceCredits: 0 },
      isLoading: false,
    });
    queryClient.setQueryData(["ai-models"], createModelsWithFree());
    queryClient.setQueryData(["ai-threads", {}], { threads: [] });
    const messages = [
      {
        id: "assistant-run",
        role: "assistant",
        parts: [{ type: "text", text: "Saved answer" }],
      },
    ];
    const fetchThread = vi
      .fn()
      .mockImplementationOnce(async () => {
        if (state === "error") throw new Error("Storage unavailable");
        return { messages: state === "loaded" ? messages : [] };
      })
      .mockResolvedValue({ messages });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (url) => {
        if (String(url).includes("/ai/threads/requested-thread")) {
          const result = await fetchThread();
          return new Response(JSON.stringify(result), { status: 200 });
        }
        return new Response(JSON.stringify({ threads: [] }), { status: 200 });
      });
    try {
      render(
        <QueryClientProvider client={queryClient}>
          <ChatPage />
        </QueryClientProvider>
      );
      if (state === "loaded") {
        await waitFor(() =>
          expect(screen.getByTestId("runtime-provider")).toBeInTheDocument()
        );
      } else {
        await screen.findByText(
          state === "error"
            ? "Unable to load conversation"
            : "Conversation unavailable"
        );
        expect(screen.queryByTestId("runtime-provider")).toBeNull();
        expect(screen.queryByTestId("thread")).toBeNull();
        fireEvent.click(
          screen.getByRole("button", {
            name: state === "empty-new" ? "New conversation" : "Try again",
          })
        );
        await waitFor(() =>
          expect(screen.getByTestId("runtime-provider")).toBeInTheDocument()
        );
        expect(fetchThread).toHaveBeenCalledTimes(
          state === "empty-new" ? 1 : 2
        );
      }
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
