// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/langgraph-graphs/tests/inproc/provider-web-search`
 * Purpose: Web research at the package provider seam (story.0095 PR1): the availability seam, taint from input history, taint at exec time, and when the web search tool is offered at all.
 * Scope: Real provider and guard over an in-memory role store and real `@cogni/ai-tools` contracts. The graph runner is the injected stub; no LLM, no database, no app.
 * Invariants: TOOL_AVAILABILITY_WITHHOLDS, WEB_TEXT_TAINTS_THE_RUN, WEB_SEARCH_NEEDS_A_CALLER
 * Side-effects: none
 * Links: https://node-template.cognidao.org/work/items/story.0095
 */

import type { AgentGrantsStore } from "@cogni/agent-grants";
import type { AiEvent, Message } from "@cogni/ai-core";
import {
  CORE_TOOL_BUNDLE,
  type CatalogBoundTool,
  SANDBOX_SHELL_NAME,
  SCHEDULE_MANAGE_NAME,
  toBoundToolRuntime,
  WEB_SEARCH_NAME,
} from "@cogni/ai-tools";
import { describe, expect, it } from "vitest";
import type { CatalogEntry } from "../../src/catalog";
import { LANGGRAPH_CATALOG } from "../../src/catalog";
import { INPROC_EVENTS } from "../../src/inproc/provider/events";
import { createLangGraphInProcProvider } from "../../src/inproc/provider/provider";
import type { InProcProviderDeps, ToolAvailability } from "../../src/inproc/provider/types";
import type { InProcRunnerOptions } from "../../src/inproc/types";
import {
  TWO_TURN_PLAIN_HISTORY,
  TWO_TURN_WEB_SEARCH_HISTORY,
} from "../fixtures/ui-messages-web-search-two-turns";

const HUMAN = "00000000-0000-4000-8000-000000000001";
const NODE_AI = "00000000-0000-4000-8000-0000000000aa";
const TIME = "core__get_current_time";

const GRAPH: CatalogEntry = {
  displayName: "Web graph",
  description: "a graph that lists a read tool, web search, schedule management and the shell",
  principal: "node-ai",
  toolIds: [TIME, WEB_SEARCH_NAME, SCHEDULE_MANAGE_NAME, SANDBOX_SHELL_NAME],
  graphFactory: LANGGRAPH_CATALOG.cogni?.graphFactory as CatalogEntry["graphFactory"],
};

const WEB_TAINTED_MESSAGE =
  "I searched the web in this chat, so I can't use the shell or change schedules here. Start a new chat to code or schedule.";

function setup(
  opts: {
    availability?: (id: string) => ToolAvailability;
    withCoding?: boolean;
    /** The run has no caller (a webhook or system run). */
    noSubject?: boolean;
    /** Runs inside the stub runner's stream, before `done`: stands in for the graph's tool calls. */
    script?: (options: InProcRunnerOptions) => Promise<void>;
  } = {},
) {
  const streamed: AiEvent[] = [];
  const logged: Array<Record<string, unknown>> = [];
  const runnerOptions: InProcRunnerOptions[] = [];
  const executed: string[] = [];
  const roles = ["sandbox:exec", "schedule:manage"];
  const store: AgentGrantsStore = {
    hasLiveRole: async (_p, s) => roles.includes(s),
    liveScopes: async (_p, scopes) => scopes.filter((s) => roles.includes(s)),
    listLiveRoles: async () => [],
    findInternalPrincipal: async () => null,
    insertRole: async () => true,
    revokeRole: async () => true,
  };
  const bundle = CORE_TOOL_BUNDLE.map((tool) => ({
    contract: tool.contract,
    implementation: {
      execute: async () => {
        executed.push(tool.contract.name);
        if (tool.contract.name === WEB_SEARCH_NAME) return { query: "x", partial: false, results: [] };
        return { ok: true };
      },
    },
  })) as CatalogBoundTool[];
  const runtimes = new Map(bundle.map((t) => [t.contract.name, toBoundToolRuntime(t)]));
  const abort = new AbortController();
  const deps: InProcProviderDeps = {
    catalog: { web: GRAPH },
    completion: {
      executeCompletionUnit: () => {
        throw new Error("no model call expected");
      },
    },
    tools: {
      getBoundTool: (id) => runtimes.get(id),
      listToolSpecs: () => [...runtimes.values()].map((r) => r.spec),
      hasToolId: (id) => runtimes.has(id),
    },
    toolBundle: bundle,
    scope: {
      current: () => ({
        subjectUserId: opts.noSubject ? undefined : HUMAN,
        accountId: "payer",
        abortSignal: abort.signal,
        runAs: (_identity, fn) => fn(),
      }),
    },
    authority: {
      resolvePrincipal: async () => NODE_AI,
      guardDeps: { withStore: (fn) => fn(store), adminCheck: async () => "denied" },
    },
    log: {
      debug: () => {},
      info: () => {},
      warn: (f) => logged.push(f as Record<string, unknown>),
      error: (f) => logged.push(f as Record<string, unknown>),
    },
    ...(opts.withCoding !== false && {
      coding: { isCodingActor: (id: string) => id === HUMAN, prerequisitesReady: () => true },
    }),
    ...(opts.availability && { toolAvailability: opts.availability }),
    createRunner: (options) => {
      runnerOptions.push(options);
      // Like the real runner: a run aborted by a terminal denial reports an error, which the provider turns into the fixed message.
      const scripted = Promise.resolve().then(() => opts.script?.(options));
      return {
        stream: (async function* () {
          await scripted;
          yield { type: "done" as const };
        })(),
        final: scripted.then(() =>
          options.request.abortSignal?.aborted
            ? { ok: false as const, error: "internal" as const }
            : { ok: true as const },
        ),
      };
    },
  };
  async function run(
    messages: Message[],
    ctx: { actorUserId?: string; runClaimVerified?: true; unattended?: boolean } = {},
  ) {
    const provider = createLangGraphInProcProvider(deps);
    const result = provider.runGraph(
      {
        runId: "run-1",
        graphId: "langgraph:web",
        messages,
        modelRef: { providerKey: "platform", modelId: "m" },
      },
      ctx,
    );
    for await (const event of result.stream) streamed.push(event);
    return result.final;
  }
  return { run, streamed, logged, runnerOptions, executed, abort };
}

const withheld = (logged: Array<Record<string, unknown>>) =>
  logged
    .filter((l) => l.event === INPROC_EVENTS.AGENT_TOOL_WITHHELD)
    .map((l) => ({ tool: l.tool, reason: l.reason }));
const offered = (o: InProcRunnerOptions | undefined) => o?.toolContracts.map((c) => c.name);
const LOOKING = [{ role: "user", content: "hello" }] satisfies Message[];

describe("toolAvailability (withheld, not failed)", () => {
  it("an unavailable web search is withheld before offering and logged with its reason", async () => {
    const t = setup({
      availability: (id) => (id === WEB_SEARCH_NAME ? { available: false, reason: "no_key" } : { available: true }),
    });
    const final = await t.run(LOOKING);
    expect(final.ok).toBe(true);
    expect(offered(t.runnerOptions[0])).toEqual([TIME, SCHEDULE_MANAGE_NAME]);
    expect(t.runnerOptions[0]?.request.configurable.toolIds).toEqual([TIME, SCHEDULE_MANAGE_NAME]);
    expect(withheld(t.logged)).toContainEqual({ tool: WEB_SEARCH_NAME, reason: "no_key" });
    // Withheld tools are not named in the no-permission note.
    expect(t.runnerOptions[0]?.request.messages.map((m) => m.role)).toEqual(["user"]);
  });

  it("with the key set the same run is offered web search and logs nothing withheld for it", async () => {
    const t = setup({ availability: () => ({ available: true }) });
    await t.run(LOOKING);
    expect(offered(t.runnerOptions[0])).toEqual([TIME, WEB_SEARCH_NAME, SCHEDULE_MANAGE_NAME]);
    expect(withheld(t.logged)).toEqual([]);
  });

  it("with no toolAvailability dep every tool stays available", async () => {
    const t = setup();
    await t.run(LOOKING);
    expect(offered(t.runnerOptions[0])).toContain(WEB_SEARCH_NAME);
  });
});

describe("taint from input history (a two-turn chat)", () => {
  it("the real uiMessagesToMessageDtos output of a searched turn withholds the shell and schedule_manage", async () => {
    const t = setup();
    await t.run(TWO_TURN_WEB_SEARCH_HISTORY, { actorUserId: HUMAN, runClaimVerified: true });
    // The caller is a claimed coding actor, so the shell would be offered but for the taint; the run still works.
    expect(offered(t.runnerOptions[0])).toEqual([TIME, WEB_SEARCH_NAME]);
    expect(withheld(t.logged)).toEqual(
      expect.arrayContaining([
        { tool: SCHEDULE_MANAGE_NAME, reason: "web_tainted" },
        { tool: SANDBOX_SHELL_NAME, reason: "web_tainted" },
      ]),
    );
    expect(t.runnerOptions[0]?.taint?.tainted).toBe(true);
  });

  it("the tool message alone does not taint: replayed tool messages carry no tool name", async () => {
    const t = setup();
    const toolMessageOnly = TWO_TURN_WEB_SEARCH_HISTORY.filter(
      (m) => !(m.role === "assistant" && m.toolCalls),
    );
    await t.run(toolMessageOnly);
    expect(offered(t.runnerOptions[0])).toContain(SCHEDULE_MANAGE_NAME);
    expect(t.runnerOptions[0]?.taint?.tainted).toBe(false);
  });

  it("the same second turn with no web search in history keeps schedule_manage", async () => {
    const t = setup();
    await t.run(TWO_TURN_PLAIN_HISTORY);
    expect(offered(t.runnerOptions[0])).toEqual([TIME, WEB_SEARCH_NAME, SCHEDULE_MANAGE_NAME]);
    expect(t.runnerOptions[0]?.taint?.tainted).toBe(false);
  });
});

describe("taint at exec time (mid-run)", () => {
  it("both offered: the run searches, then shell exec is refused in the same run before the tool body runs", async () => {
    const t = setup();
    await t.run(LOOKING, { actorUserId: HUMAN, runClaimVerified: true });
    const options = t.runnerOptions[0] as InProcRunnerOptions;
    expect(offered(options)).toEqual([TIME, WEB_SEARCH_NAME, SCHEDULE_MANAGE_NAME, SANDBOX_SHELL_NAME]);
    const exec = options.createToolExecFn(() => {});
    expect(options.taint?.tainted).toBe(false);
    const search = await exec(WEB_SEARCH_NAME, { query: "x" }, "c1");
    expect(search.ok).toBe(true);
    expect(t.executed).toContain(WEB_SEARCH_NAME);
    expect(options.taint?.tainted).toBe(true);
    const result = await exec(SANDBOX_SHELL_NAME, { command: "echo hi" }, "c2");
    expect(result.ok).toBe(false);
    expect(t.executed).not.toContain(SANDBOX_SHELL_NAME);
    expect(options.request.abortSignal?.aborted).toBe(true);
    expect(
      t.logged.filter((l) => l.event === INPROC_EVENTS.AGENT_TOOL_AUTHZ && l.reason === "web_tainted"),
    ).toHaveLength(1);
  });

  it("a shell refused because of the search ends the run with the fixed web_tainted message", async () => {
    const t = setup({
      script: async (options) => {
        const exec = options.createToolExecFn(() => {});
        await exec(WEB_SEARCH_NAME, { query: "x" }, "c1");
        await exec(SANDBOX_SHELL_NAME, { command: "echo hi" }, "c2");
      },
    });
    const final = await t.run(LOOKING, { actorUserId: HUMAN, runClaimVerified: true });
    expect(final).toMatchObject({ ok: true, content: WEB_TAINTED_MESSAGE });
    expect(t.streamed.find((e) => e.type === "assistant_final")).toMatchObject({
      content: WEB_TAINTED_MESSAGE,
    });
    // A distinct reason tells it apart from an ordinary policy_denied in the logs.
    expect(t.logged.filter((l) => l.event === INPROC_EVENTS.AGENT_RUN_DENIED)).toEqual([
      expect.objectContaining({ tool: SANDBOX_SHELL_NAME, code: "policy_denied", reason: "web_tainted" }),
    ]);
    expect(t.executed).not.toContain(SANDBOX_SHELL_NAME);
  });

  it("with NO coding policy (the node-template app): search, then shell exec is refused, the body never runs, the run ends with the web_tainted message", async () => {
    const t = setup({
      withCoding: false,
      script: async (options) => {
        const exec = options.createToolExecFn(() => {});
        expect((await exec(WEB_SEARCH_NAME, { query: "x" }, "c1")).ok).toBe(true);
        const refused = await exec(SANDBOX_SHELL_NAME, { command: "echo hi" }, "c2");
        expect(refused.ok).toBe(false);
      },
    });
    const final = await t.run(LOOKING);
    expect(offered(t.runnerOptions[0])).toEqual([TIME, WEB_SEARCH_NAME, SCHEDULE_MANAGE_NAME, SANDBOX_SHELL_NAME]);
    expect(t.executed).toContain(WEB_SEARCH_NAME);
    expect(t.executed).not.toContain(SANDBOX_SHELL_NAME);
    expect(final).toMatchObject({ ok: true, content: WEB_TAINTED_MESSAGE });
    expect(t.logged.filter((l) => l.event === INPROC_EVENTS.AGENT_RUN_DENIED)).toEqual([
      expect.objectContaining({ tool: SANDBOX_SHELL_NAME, code: "policy_denied", reason: "web_tainted" }),
    ]);
  });

  it("with no coding policy an untainted run still reaches the shell", async () => {
    const t = setup({
      withCoding: false,
      script: async (options) => {
        await options.createToolExecFn(() => {})(SANDBOX_SHELL_NAME, { command: "echo hi" }, "c1");
      },
    });
    await t.run(LOOKING);
    expect(t.executed).toContain(SANDBOX_SHELL_NAME);
  });

  it("a schedule action refused by the graph's guard because of the search ends the run with the same message", async () => {
    const t = setup({
      script: async (options) => {
        // The coordinator's schedule guard does exactly this on a tainted run (see coordinator-web-taint.test.ts).
        await options.createToolExecFn(() => {})(WEB_SEARCH_NAME, { query: "x" }, "c1");
        options.taint?.refuse(SCHEDULE_MANAGE_NAME);
      },
    });
    const final = await t.run(LOOKING, { actorUserId: HUMAN });
    expect(final).toMatchObject({ ok: true, content: WEB_TAINTED_MESSAGE });
    expect(t.logged.filter((l) => l.event === INPROC_EVENTS.AGENT_RUN_DENIED)).toEqual([
      expect.objectContaining({ tool: SCHEDULE_MANAGE_NAME, reason: "web_tainted" }),
    ]);
    expect(t.executed).not.toContain(SCHEDULE_MANAGE_NAME);
  });

  it("an untainted run still reaches the shell", async () => {
    const t = setup();
    await t.run(LOOKING, { actorUserId: HUMAN, runClaimVerified: true });
    const options = t.runnerOptions[0] as InProcRunnerOptions;
    await options.createToolExecFn(() => {})(SANDBOX_SHELL_NAME, { command: "echo hi" }, "c1");
    expect(t.executed).toContain(SANDBOX_SHELL_NAME);
  });
});

describe("when web search is offered at all", () => {
  it("a run offered the shell is also offered web search (manager decision, design revision 4 rule dropped)", async () => {
    const t = setup();
    await t.run(LOOKING, { actorUserId: HUMAN, runClaimVerified: true });
    expect(offered(t.runnerOptions[0])).toEqual([TIME, WEB_SEARCH_NAME, SCHEDULE_MANAGE_NAME, SANDBOX_SHELL_NAME]);
    expect(withheld(t.logged)).toEqual([]);
  });

  it("a run that is not offered the shell is offered web search", async () => {
    const t = setup();
    await t.run(LOOKING, { actorUserId: HUMAN });
    expect(offered(t.runnerOptions[0])).toEqual([TIME, WEB_SEARCH_NAME, SCHEDULE_MANAGE_NAME]);
  });

  it("with no coding policy a listed shell and web search are both offered", async () => {
    const t = setup({ withCoding: false });
    await t.run(LOOKING);
    expect(offered(t.runnerOptions[0])).toContain(WEB_SEARCH_NAME);
    expect(offered(t.runnerOptions[0])).toContain(SANDBOX_SHELL_NAME);
  });

  it("a run with no caller (no subject, unattended) is not offered web search", async () => {
    const t = setup({ noSubject: true });
    await t.run(LOOKING, { unattended: true });
    // With no caller and every write tool withheld the run may end before a runner exists; either way web search is never offered.
    expect(offered(t.runnerOptions[0]) ?? []).not.toContain(WEB_SEARCH_NAME);
    expect(withheld(t.logged)).toContainEqual({ tool: WEB_SEARCH_NAME, reason: "unattended" });
  });

  it("a run with no subject is not offered web search even when not flagged unattended", async () => {
    const t = setup({ noSubject: true });
    await t.run(LOOKING);
    expect(offered(t.runnerOptions[0]) ?? []).not.toContain(WEB_SEARCH_NAME);
    expect(withheld(t.logged)).toContainEqual({ tool: WEB_SEARCH_NAME, reason: "unattended" });
  });

  it("an unattended tick is not offered web search", async () => {
    const t = setup();
    await t.run(LOOKING, { actorUserId: HUMAN, unattended: true });
    expect(offered(t.runnerOptions[0])).toEqual([TIME, SCHEDULE_MANAGE_NAME]);
    expect(withheld(t.logged)).toContainEqual({ tool: WEB_SEARCH_NAME, reason: "unattended" });
  });
});
