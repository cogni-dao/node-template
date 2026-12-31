// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/unit/app/_facades/ai/completion.server`
 * Purpose: Contract test to ensure completion facade returns exact chatCompletionsContract.output shape.
 * Scope: Validates facade output matches contract schema to prevent drift between API/UI/tests. Does not test HTTP routing or real LLM calls.
 * Invariants: Facade output must always satisfy chatCompletionsContract.output.parse()
 * Side-effects: none
 * Notes: Uses reusable fixtures to ensure consistent test setup
 * Links: src/app/_facades/ai/completion.server.ts, src/contracts/ai.completions.v1.contract.ts
 * @public
 */

import { chatCompletionsContract } from "@cogni/node-contracts";
import { TEST_MODEL_ID, TEST_SESSION_USER_1 } from "@tests/_fakes";
import {
  createContainerMock,
  createGraphExecutorFactoryMock,
  createMockAiAdapterDeps,
  createTemporalClientMock,
  setupCompletionFacadeTest,
} from "@tests/_fixtures/ai/completion-facade-setup";
import { describe, expect, it, vi } from "vitest";
import type { RequestContext } from "@/shared/observability";
import { makeNoopLogger } from "@/shared/observability";

// Mock serverEnv (following pattern from completion.test.ts)
vi.mock("@/shared/env", () => ({
  serverEnv: () => ({
    AUTH_SECRET: "test-auth-secret-at-least-32-characters",
    USER_PRICE_MARKUP_FACTOR: 1.5,
  }),
}));

vi.mock("@/shared/config", () => ({
  getNodeId: () => "node_template",
}));

describe("completion facade contract", () => {
  it("should return exact shape matching chatCompletionsContract.output (OpenAI ChatCompletion)", async () => {
    // Arrange - Use reusable fixture
    const { mockBillingAccount, clock } = setupCompletionFacadeTest();
    const mockDeps = createMockAiAdapterDeps();

    // Mock bootstrap container with proper AiAdapterDeps shape
    vi.doMock("@/bootstrap/container", () => createContainerMock(mockDeps));

    // Mock graph executor factory to avoid real LangGraph execution
    vi.doMock("@/bootstrap/graph-executor.factory", () =>
      createGraphExecutorFactoryMock()
    );

    // Mock auth mapping
    vi.doMock("@/lib/auth/mapping", () => ({
      getOrCreateBillingAccountForUser: vi
        .fn()
        .mockResolvedValue(mockBillingAccount),
    }));

    // Import after mocks are set up
    const { chatCompletion } = await import(
      "@/app/_facades/ai/completion.server"
    );

    const testCtx: RequestContext = {
      log: makeNoopLogger(),
      reqId: "test-req-123",
      traceId: "00000000000000000000000000000000",
      routeId: "test.route",
      clock,
    };

    // Act
    const result = await chatCompletion(
      {
        messages: [{ role: "user", content: "test" }],
        modelRef: { providerKey: "platform", modelId: TEST_MODEL_ID },
        sessionUser: TEST_SESSION_USER_1,
        graphName: "langgraph:cogni",
      },
      testCtx
    );

    // Assert - Result matches OpenAI ChatCompletion schema exactly
    expect(() => chatCompletionsContract.output.parse(result)).not.toThrow();

    // Assert - Validate structure
    expect(result.object).toBe("chat.completion");
    expect(result.choices).toHaveLength(1);
    expect(result.choices[0]?.message.role).toBe("assistant");
    expect(result.choices[0]?.message.content).toBeTruthy();
    expect(result.usage.total_tokens).toBeGreaterThanOrEqual(0);
  });

  it("should provide type safety via contract inference", async () => {
    // Arrange - Use reusable fixture
    const { mockBillingAccount, clock } = setupCompletionFacadeTest();
    const mockDeps = createMockAiAdapterDeps();

    // Mock bootstrap container with proper AiAdapterDeps shape
    vi.doMock("@/bootstrap/container", () => createContainerMock(mockDeps));

    // Mock graph executor factory to avoid real LangGraph execution
    vi.doMock("@/bootstrap/graph-executor.factory", () =>
      createGraphExecutorFactoryMock()
    );

    vi.doMock("@/lib/auth/mapping", () => ({
      getOrCreateBillingAccountForUser: vi
        .fn()
        .mockResolvedValue(mockBillingAccount),
    }));

    const { chatCompletion } = await import(
      "@/app/_facades/ai/completion.server"
    );

    const testCtx: RequestContext = {
      log: makeNoopLogger(),
      reqId: "test-req-456",
      traceId: "00000000000000000000000000000000",
      routeId: "test.route",
      clock,
    };

    // Act
    const result = await chatCompletion(
      {
        messages: [{ role: "user", content: "test" }],
        modelRef: { providerKey: "platform", modelId: TEST_MODEL_ID },
        sessionUser: TEST_SESSION_USER_1,
        graphName: "langgraph:cogni",
      },
      testCtx
    );

    // Assert - This should compile without errors - facade return type matches contract
    const _typeCheck: import("@/contracts/ai.completions.v1.contract").ChatCompletionOutput =
      result;

    // If this compiles, the facade signature is correct
    expect(_typeCheck).toBeDefined();
  });

  it("defaults graphName to langgraph:cogni for both chatCompletion and chatCompletionStream when omitted (bug.0110)", async () => {
    const start = vi.fn().mockResolvedValue({});
    const { mockBillingAccount, clock } = setupCompletionFacadeTest();
    const mockDeps = createMockAiAdapterDeps();

    vi.resetModules();
    vi.doMock("@/bootstrap/container", () => ({
      ...createContainerMock(mockDeps),
      getTemporalWorkflowClient: async () => createTemporalClientMock({ start }),
    }));
    vi.doMock("@/bootstrap/graph-executor.factory", () =>
      createGraphExecutorFactoryMock()
    );
    vi.doMock("@/lib/auth/mapping", () => ({
      getOrCreateBillingAccountForUser: vi
        .fn()
        .mockResolvedValue(mockBillingAccount),
    }));

    const { chatCompletion, chatCompletionStream } = await import(
      "@/app/_facades/ai/completion.server"
    );
    const testCtx: RequestContext = {
      log: makeNoopLogger(),
      reqId: "test-req-default-graph",
      traceId: "00000000000000000000000000000000",
      routeId: "test.route",
      clock,
    };

    await chatCompletion(
      {
        messages: [{ role: "user", content: "test" }],
        modelRef: { providerKey: "platform", modelId: TEST_MODEL_ID },
        sessionUser: TEST_SESSION_USER_1,
      },
      testCtx
    );
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0]?.[1]?.args?.[0]?.graphId).toBe("langgraph:cogni");

    const streamed = await chatCompletionStream(
      {
        messages: [{ role: "user", content: "test" }],
        modelRef: { providerKey: "platform", modelId: TEST_MODEL_ID },
        sessionUser: TEST_SESSION_USER_1,
      },
      testCtx
    );
    for await (const _event of streamed.stream) {
      // Drain stream
    }
    await streamed.final;
    expect(start).toHaveBeenCalledTimes(2);
    expect(start.mock.calls[1]?.[1]?.args?.[0]?.graphId).toBe("langgraph:cogni");
  });
});
