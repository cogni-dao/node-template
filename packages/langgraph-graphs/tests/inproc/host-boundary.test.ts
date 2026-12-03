// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Package seam: real provider, runner, grants and runtime adapter; no node or paid model. */
import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentGrantsStore } from "@cogni/agent-grants";
import type { AiEvent } from "@cogni/ai-core";
import {
  type CatalogBoundTool,
  CORE_TOOL_BUNDLE,
  toBoundToolRuntime,
} from "@cogni/ai-tools";
import { AIMessage, HumanMessage } from "@langchain/core/messages";
import { convertToOpenAITool } from "@langchain/core/utils/function_calling";
import { describe, expect, it, vi } from "vitest";
import type { CatalogEntry } from "../../src/catalog";
import { createLangGraphInProcProvider } from "../../src/inproc/provider/provider";
import { requiresInProcess } from "../../src/inproc/provider/routing";
import type {
  HostCompletionPort,
  InProcProviderDeps,
  RemoteSourceDeps,
  RemoteSourceEvent,
  RunScope,
} from "../../src/inproc/provider/types";
import type { CreateGraphFn, CreateGraphOptions } from "../../src/inproc/types";
import { CogniCompletionAdapter } from "../../src/runtime/cogni/completion-adapter";
import { getCogniExecContext } from "../../src/runtime/cogni/exec-context";
import { deniedStore } from "../packed-consumer/grants";

const READ = "core__get_current_time";
const WRITE = "core__edo_decide";
const request = {
  runId: "run",
  graphId: "langgraph:probe" as const,
  messages: [{ role: "user" as const, content: "go" }],
  modelRef: { providerKey: "platform" as const, modelId: "model" },
};
const source = {
  nodeId: "reviewed",
  origin: "https://reviewed.example",
  mission: {
    content: "mission",
    sourceRef: "repo@base",
    buildSha: "host-build",
  },
  architect: {
    id: "reviewed-architect",
    content: "rules",
    sourceRef: "hub@head",
  },
};

function setup() {
  let granted = true;
  let receipt: unknown;
  const order: string[] = [];
  const storage = new AsyncLocalStorage<{
    principalId?: string;
    subjectUserId?: string;
    accountId: string;
  }>();
  const effects = vi.fn(async () => {
    order.push("effect");
    if (receipt) throw Object.assign(new Error("product refused"), { receipt });
    return { currentTime: "2026-11-30T00:00:00Z" };
  });
  const store: AgentGrantsStore = {
    ...deniedStore,
    hasLiveRole: async () => granted,
    liveScopes: async (_p, ids) => (granted ? [...ids] : []),
    listLiveRoles: async () => [],
    findInternalPrincipal: async () => null,
    insertRole: async () => true,
    revokeRole: async () => true,
  };
  const bundle: CatalogBoundTool[] = CORE_TOOL_BUNDLE.filter((t) =>
    [READ, WRITE].includes(t.contract.name),
  ).map((t) => ({
    contract: t.contract,
    implementation: { execute: effects },
  }));
  const runtimes = new Map(
    bundle.map((t) => {
      const runtime = toBoundToolRuntime(t);
      return [
        t.contract.name,
        {
          ...runtime,
          validateInput: (args: unknown) => {
            order.push("validate");
            return runtime.validateInput(args);
          },
        },
      ];
    }),
  );
  const scope: RunScope = {
    accountId: "payer",
    subjectUserId: "requester",
    runAs: (identity, fn) =>
      storage.run({ accountId: "payer", ...identity }, fn),
  };
  const complete = vi.fn(() => ({
    stream: (async function* (): AsyncIterable<AiEvent> {
      yield {
        type: "usage_report",
        fact: {
          runId: "run",
          attempt: 0,
          usageUnitId: "paid-call",
          graphId: "langgraph:probe",
          source: "litellm",
          executorType: "inproc",
          inputTokens: 11,
          outputTokens: 7,
        },
      };
    })(),
    final: Promise.resolve({ ok: true as const, content: "paid answer" }),
  }));
  let action: (o: CreateGraphOptions) => Promise<void> = async () => {};
  const constructed = vi.fn();
  const factory: CreateGraphFn = (o) => {
    constructed(o);
    return {
      invoke: async () => {
        await action(o);
        return { messages: [new AIMessage("done")] };
      },
    };
  };
  const entry: CatalogEntry = {
    displayName: "Probe",
    description: "host seams",
    toolIds: [READ, WRITE],
    principal: "principal",
    graphFactory: factory,
  };
  const deps: InProcProviderDeps = {
    catalog: { probe: entry },
    completion: { executeCompletionUnit: complete },
    tools: {
      getBoundTool: (id) => runtimes.get(id),
      hasToolId: (id) => runtimes.has(id),
      listToolSpecs: () => [...runtimes.values()].map((t) => t.spec),
    },
    toolBundle: bundle,
    scope: { current: () => scope },
    authority: {
      resolvePrincipal: async () => "agent",
      guardDeps: {
        withStore: (fn) => fn(store),
        adminCheck: async () => "allow",
      },
    },
    log: { debug() {}, info() {}, warn() {}, error() {} },
    sourceContext: async () => source,
  };
  async function run(
    d: InProcProviderDeps | RemoteSourceDeps = deps,
    toolIds?: readonly string[],
    unattended = false,
  ) {
    // Both ordinary and host dependencies fit the explicit host surface without changing the ordinary overload.
    const host: RemoteSourceDeps = {
      ...d,
      sourceContext: d.sourceContext ?? (async () => source),
    };
    const r = createLangGraphInProcProvider(host).runGraph(
      { ...request, ...(toolIds ? { toolIds } : {}) },
      { requestId: "ingress", unattended },
    );
    const events: RemoteSourceEvent[] = [];
    for await (const e of r.stream) events.push(e);
    return { events, final: await r.final };
  }
  return {
    deps,
    entry,
    factory,
    run,
    effects,
    complete,
    constructed,
    order,
    storage,
    setAction(fn: typeof action) {
      action = fn;
    },
    revoke() {
      granted = false;
    },
    receipt(r: unknown) {
      receipt = r;
    },
  };
}
const pay = async (o: CreateGraphOptions) => {
  if (typeof o.llm === "string") throw new Error("expected supplied model");
  await o.llm.invoke([new HumanMessage("paid")]);
};

describe("provider host composition", () => {
  it("binds the acting identity and real call ID before validation; host denial is terminal", async () => {
    const t = setup();
    t.setAction(async (o) => {
      await pay(o);
      const tool = o.tools.find((tool) => tool.name === READ);
      if (!tool) throw new Error("wrapper missing");
      // This is the actual wrapper given to the model, including its advertised
      // schema. A direct ToolExecFn call would miss LangChain's validation seam.
      expect(convertToOpenAITool(tool).function.parameters).toMatchObject({
        type: "object",
        additionalProperties: false,
      });
      await tool.invoke(
        {
          type: "tool_call",
          name: READ,
          id: "model-call",
          args: { malformed: true },
        },
        { configurable: { toolIds: [READ] } },
      );
      await tool.invoke({}, { configurable: { toolIds: [READ] } });
    });
    const authorizeTool: NonNullable<InProcProviderDeps["authorizeTool"]> =
      vi.fn(async (call) => {
        t.order.push("host");
        expect(call).toEqual({
          toolId: READ,
          effect: "read_only",
          runId: "run",
          toolCallId: "model-call",
        });
        expect(t.storage.getStore()).toEqual({
          principalId: "agent",
          subjectUserId: "requester",
          accountId: "payer",
          runId: "run",
        });
        return { decision: "deny", code: "authz_denied" };
      });
    const r = await t.run({ ...t.deps, authorizeTool });
    expect(t.order).toEqual(["host"]);
    expect(t.effects).not.toHaveBeenCalled();
    expect(t.complete).toHaveBeenCalledTimes(1);
    expect(r.final).toMatchObject({
      ok: true,
      usage: { promptTokens: 11, completionTokens: 7 },
      structuredOutput: {
        receipt: {
          code: "policy_denied",
          retryable: false,
          lookup: { tool: READ, scope: null },
        },
      },
    });
    expect(r.events.filter((e) => e.type === "assistant_final")).toEqual([
      { type: "assistant_final", content: r.final.content },
    ]);
    expect(r.events.filter((e) => e.type === "done")).toHaveLength(1);
    expect(JSON.parse(r.final.content ?? "")).toEqual(r.final.structuredOutput);
  });

  it("forwards genuine valid-call IDs and validates original wrapper input only after host allow", async () => {
    const t = setup();
    const ids: string[] = [];
    const original: unknown[] = [];
    const runtime = t.deps.tools.getBoundTool(READ);
    if (!runtime) throw new Error("fixture runtime absent");
    const tools = {
      ...t.deps.tools,
      getBoundTool: (id: string) =>
        id === READ
          ? {
              ...runtime,
              validateInput: (args: unknown) => {
                original.push(args);
                return runtime.validateInput(args);
              },
            }
          : t.deps.tools.getBoundTool(id),
    };
    t.setAction(async (o) => {
      const tool = o.tools.find((tool) => tool.name === READ);
      if (!tool) throw new Error("wrapper missing");
      for (const [id, args] of [
        ["invalid-original", { malformed: true }],
        ["genuine-valid", {}],
      ] as const) {
        const result = await tool.invoke(
          { type: "tool_call", name: READ, id, args },
          { configurable: { toolIds: [READ] } },
        );
        expect(result).toMatchObject({ tool_call_id: id });
      }
    });
    const r = await t.run({
      ...t.deps,
      tools,
      authorizeTool: async (call) => {
        t.order.push("host");
        ids.push(call.toolCallId);
        return { decision: "allow" };
      },
    });
    expect(ids).toEqual(["invalid-original", "genuine-valid"]);
    expect(original).toEqual([{ malformed: true }, {}]);
    expect(t.order).toEqual(["host", "validate", "host", "validate", "effect"]);
    expect(t.effects).toHaveBeenCalledOnce();
    expect(r.events.filter((e) => e.type === "tool_call_start")).toHaveLength(
      1,
    );
    expect(r.events.find((e) => e.type === "tool_call_result")).toMatchObject({
      toolCallId: "invalid-original",
      isError: true,
    });
    expect(r.final.ok).toBe(true);
  });

  for (const cancel of ["denial", "caller"] as const) {
    it(`does not start billing after paused child admission (${cancel})`, async () => {
      const t = setup();
      let entered!: () => void;
      let release!: (allowed: boolean) => void;
      const admission = new Promise<boolean>((resolve) => {
        release = resolve;
      });
      const paused = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const caller = new AbortController();
      t.setAction(async (o) => {
        await pay(o); // Preserve genuine usage collected before the race.
        if (!(o.llm instanceof CogniCompletionAdapter))
          throw new Error("shared model missing");
        const drain = o.llm
          .withModel("deepseek-v4-flash")
          .invoke("queued child");
        // Observe rejection immediately, including a result that settles before release.
        const settled = Promise.allSettled([drain]);
        await paused;
        if (cancel === "denial")
          await getCogniExecContext().toolExecFn(READ, {}, "denier");
        else caller.abort(new DOMException("caller cancelled", "AbortError"));
        release(true);
        const [result] = await settled;
        if (result?.status === "rejected") throw result.reason;
      });
      const r = await t.run({
        ...t.deps,
        scope: {
          current: () => ({
            ...t.deps.scope.current(),
            abortSignal: caller.signal,
          }),
        },
        isChildModelAllowed: async () => {
          entered();
          return admission;
        },
        authorizeTool: async () => ({
          decision: "deny",
          code: "policy_denied",
        }),
      });
      expect(t.complete).toHaveBeenCalledTimes(1);
      expect(t.effects).not.toHaveBeenCalled();
      expect(r.final.usage).toEqual({ promptTokens: 11, completionTokens: 7 });
      expect(r.events.filter((e) => e.type === "done")).toHaveLength(1);
      if (cancel === "denial") {
        expect(r.final.structuredOutput).toMatchObject({
          receipt: { code: "policy_denied" },
        });
        expect(
          r.events.filter((e) => e.type === "assistant_final"),
        ).toHaveLength(1);
      } else {
        expect(r.final).toMatchObject({ ok: false, error: "aborted" });
        expect(
          r.events.filter((e) => e.type === "assistant_final"),
        ).toHaveLength(0);
      }
    });
  }

  it("uses generated IDs and fails closed when the host callback throws", async () => {
    const t = setup();
    let actualId = "";
    t.setAction(async () => {
      await getCogniExecContext().toolExecFn(READ, {});
    });
    const r = await t.run({
      ...t.deps,
      authorizeTool: async (call) => {
        actualId = call.toolCallId;
        throw new Error("host outage");
      },
    });
    expect(actualId).toMatch(/^[a-zA-Z0-9]{9}$/);
    expect(r.events.find((e) => e.type === "tool_call_result")).toMatchObject({
      toolCallId: actualId,
    });
    expect(r.final.structuredOutput).toMatchObject({
      receipt: { code: "authz_unavailable" },
    });
    expect(t.order).toEqual([]);
  });

  for (const unattended of [false, true]) {
    for (const mode of [
      "denied",
      "runtime",
      "omission",
      "principal",
      "store",
    ] as const) {
      it(`admits required writers before construction (${mode}, unattended=${unattended})`, async () => {
        const t = setup();
        if (mode === "denied") t.revoke();
        const d: InProcProviderDeps = {
          ...t.deps,
          catalog: {
            probe: { ...t.entry, requiredToolIds: [WRITE], program: "cogni" },
          },
        };
        if (!d.authority) throw new Error("fixture authority absent");
        const modified: InProcProviderDeps =
          mode === "runtime"
            ? { ...d, tools: { ...d.tools, getBoundTool: () => undefined } }
            : mode === "principal"
              ? {
                  ...d,
                  authority: {
                    ...d.authority,
                    resolvePrincipal: async () => null,
                  },
                }
              : mode === "store"
                ? {
                    ...d,
                    authority: {
                      ...d.authority,
                      resolvePrincipal: async () => {
                        throw new Error("down");
                      },
                    },
                  }
                : d;
        const r = await t.run(
          modified,
          mode === "omission" ? [READ] : undefined,
          unattended,
        );
        expect(t.constructed).not.toHaveBeenCalled();
        expect(t.complete).not.toHaveBeenCalled();
        expect(t.effects).not.toHaveBeenCalled();
        expect(r.final).toMatchObject({
          ok: true,
          structuredOutput: {
            receipt: {
              code: ["runtime", "store"].includes(mode)
                ? "authz_unavailable"
                : "policy_denied",
              lookup: { tool: WRITE, scope: "edo:write" },
            },
          },
        });
        expect(r.events.map((e) => e.type)).toEqual([
          "text_delta",
          "assistant_final",
          "done",
        ]);
      });
    }
  }

  it("keeps the shared exec guard authoritative after host allow and admission", async () => {
    const t = setup();
    t.setAction(async (o) => {
      await pay(o);
      t.revoke();
      await getCogniExecContext().toolExecFn(
        WRITE,
        { decision: "accept", reason: "test" },
        "revoked",
      );
    });
    // Let valid input through without relying on the EDO writer's application-specific input.
    const tools = {
      ...t.deps.tools,
      getBoundTool(id: string) {
        const rt = t.deps.tools.getBoundTool(id);
        return rt ? { ...rt, validateInput: () => ({}) } : undefined;
      },
    };
    const r = await t.run({
      ...t.deps,
      tools,
      catalog: { probe: { ...t.entry, requiredToolIds: [WRITE] } },
      authorizeTool: async () => ({ decision: "allow" }),
    });
    expect(t.constructed).toHaveBeenCalledOnce();
    expect(t.effects).not.toHaveBeenCalled();
    expect(r.final.structuredOutput).toMatchObject({
      receipt: {
        code: "policy_denied",
        lookup: { tool: WRITE, scope: "edo:write" },
      },
    });
  });

  for (const code of ["policy_denied", "authz_unavailable"] as const) {
    it(`recognizes a cross-copy product receipt with usage (${code})`, async () => {
      const t = setup();
      t.receipt({
        code,
        retryable: false,
        lookup: { tool: READ, scope: "account:read", ignored: "bounded" },
      });
      t.setAction(async (o) => {
        await pay(o);
        await getCogniExecContext().toolExecFn(READ, {});
      });
      const r = await t.run();
      expect(r.final).toMatchObject({
        ok: true,
        usage: { promptTokens: 11, completionTokens: 7 },
        structuredOutput: {
          receipt: { code, lookup: { tool: READ, scope: "account:read" } },
        },
      });
      expect(r.events.filter((e) => e.type === "assistant_final")).toHaveLength(
        1,
      );
      expect(r.events.filter((e) => e.type === "done")).toHaveLength(1);
    });
  }

  it("does not normalize an unrelated error beside a verified denial", async () => {
    const t = setup();
    t.setAction(async (o) => {
      await pay(o);
      await getCogniExecContext().toolExecFn(READ, {});
      throw new Error("checkpoint corruption");
    });
    const r = await t.run({
      ...t.deps,
      authorizeTool: async () => ({ decision: "deny", code: "policy_denied" }),
    });
    expect(r.final).toMatchObject({
      ok: false,
      error: "internal",
      usage: { promptTokens: 11, completionTokens: 7 },
    });
    expect(r.events.filter((e) => e.type === "error")).toEqual([
      { type: "error", error: "internal" },
    ]);
    expect(r.events.filter((e) => e.type === "assistant_final")).toEqual([]);
  });

  for (const code of [
    "remote_access_requested",
    "remote_policy_denied",
    "remote_unavailable",
  ] as const) {
    it(`bridges only an explicit source failure (${code})`, async () => {
      const t = setup();
      const d: RemoteSourceDeps = {
        ...t.deps,
        catalog: { probe: { ...t.entry, sourceContextRequired: true } },
        sourceContext: async () => ({ kind: "source_context_failure", code }),
      };
      const r = await t.run(d);
      expect(r.events).toEqual([
        { type: "error", error: code },
        { type: "done" },
      ]);
      expect(r.final).toMatchObject({
        ok: false,
        runId: "run",
        requestId: "ingress",
        error: code,
      });
      expect(t.constructed).not.toHaveBeenCalled();
      expect(t.complete).not.toHaveBeenCalled();
    });
  }

  it("requires grounding for a plain graph, preserves architect and no fake program", async () => {
    const t = setup();
    const entry = { ...t.entry, sourceContextRequired: true as const };
    await t.run({ ...t.deps, catalog: { probe: entry } });
    expect(t.constructed.mock.calls[0]?.[0]).toMatchObject({
      sourceContext: source,
    });
    expect(t.constructed.mock.calls[0]?.[0]).not.toHaveProperty("program");
    expect(requiresInProcess(entry, t.deps.toolBundle)).toBe(true);
    expect(requiresInProcess({ toolIds: [READ] }, t.deps.toolBundle)).toBe(
      false,
    );
  });

  it("rejects mixed source failures and preserves a bounded cross-copy setup error", async () => {
    const t = setup();
    const entry = { ...t.entry, sourceContextRequired: true as const };
    const bad = await t.run({
      ...t.deps,
      catalog: { probe: entry },
      sourceContext: async () =>
        JSON.parse(
          '{"kind":"source_context_failure","code":"remote_unavailable","nodeId":"secret"}',
        ),
    });
    expect(bad.final.error).toBe("internal");
    const original = await t.run({
      ...t.deps,
      catalog: { probe: entry },
      sourceContext: async () => {
        throw Object.assign(new Error("private payload"), {
          name: "AiExecutionError",
          code: "invalid_request",
        });
      },
    });
    expect(original.events).toEqual([
      { type: "error", error: "invalid_request" },
      { type: "done" },
    ]);
    expect(t.constructed).not.toHaveBeenCalled();
  });

  for (const code of [
    "provider_unfunded",
    "rate_limit",
    "policy_denied",
    "authz_unavailable",
    "authz_denied",
    "remote_access_requested",
    "remote_policy_denied",
    "remote_unavailable",
    "forged",
  ] as const) {
    it(`bounds completion errors in stream and final (${code})`, async () => {
      const t = setup();
      t.setAction(pay);
      const completion: HostCompletionPort = {
        executeCompletionUnit: () => ({
          stream: (async function* () {
            yield JSON.parse(JSON.stringify({ type: "error", error: code }));
          })(),
          final: Promise.resolve(
            JSON.parse(JSON.stringify({ ok: false, error: code })),
          ),
        }),
      };
      const r = await t.run({
        ...t.deps,
        completion,
        sourceContext: async () => source,
      });
      const expected =
        code === "provider_unfunded" || code === "rate_limit"
          ? code
          : "internal";
      expect(r.events).toEqual([
        { type: "error", error: expected },
        { type: "done" },
      ]);
      expect(r.final).toMatchObject({ ok: false, error: expected });
    });
  }
  it("prevents queued effects and later model calls after the first host denial", async () => {
    const t = setup();
    let release: () => void = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    t.setAction(async (o) => {
      await pay(o);
      const exec = getCogniExecContext().toolExecFn;
      await Promise.allSettled([
        exec(READ, {}, "first"),
        exec(WRITE, {}, "queued"),
      ]);
      await pay(o);
    });
    const r = await t.run({
      ...t.deps,
      authorizeTool: async (call) => {
        if (call.toolId === READ) {
          release();
          return { decision: "deny", code: "policy_denied" };
        }
        await pending;
        return { decision: "allow" };
      },
    });
    expect(t.effects).not.toHaveBeenCalled();
    expect(t.complete).toHaveBeenCalledTimes(1);
    expect(r.final.usage).toEqual({ promptTokens: 11, completionTokens: 7 });
    expect(r.events.filter((e) => e.type === "assistant_final")).toHaveLength(
      1,
    );
    expect(r.events.filter((e) => e.type === "done")).toHaveLength(1);
  });

  it("does not turn a mismatched product receipt into an authority outcome", async () => {
    const t = setup();
    t.receipt({
      code: "policy_denied",
      retryable: false,
      lookup: { tool: "another-tool", scope: null },
    });
    t.setAction(async (o) => {
      await pay(o);
      await getCogniExecContext().toolExecFn(READ, {});
    });
    const r = await t.run();
    expect(r.final.content).toBe("done");
    expect(r.final.structuredOutput).toBeUndefined();
    expect(r.events.find((e) => e.type === "tool_call_result")).toMatchObject({
      isError: true,
    });
  });
});
