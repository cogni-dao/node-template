// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSelectionClient,
  type SelectionClientOptions,
  type SelectionEvent,
  selectionOptionsFromEnv,
} from "../src/index.ts";

const SELF = "11111111-1111-4111-8111-111111111111";
const OLD = "22222222-2222-4222-8222-222222222222";
const URL_ = "https://cognidao.org/api/v1/deploy/workloads/selection";
const TOKEN = "cogni_wl_v1_secret-token-value.mac";

const answer = (seq: number, selectedAttemptId: string | null, over: Record<string, unknown> = {}) => ({
  nodeId: "b927a9dd-6132-4fc9-a51e-e3cee2568e3c",
  env: "candidate-a",
  workload: "canary",
  attemptId: SELF,
  seq,
  selectedAttemptId,
  selected: selectedAttemptId === SELF,
  ...over,
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

type Fetch = typeof fetch;

function setup(fetchImpl: Fetch, over: Partial<SelectionClientOptions> = {}) {
  const events: SelectionEvent[] = [];
  const client = createSelectionClient({
    attemptId: SELF,
    url: URL_,
    token: TOKEN,
    fetch: fetchImpl,
    random: () => 0.5,
    onEvent: (e) => events.push(e),
    ...over,
  });
  return { client, events };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("request", () => {
  it("is a GET of the exact url with the bearer and no query", async () => {
    const fetchMock = vi.fn<Fetch>(async () => json(answer(1, SELF)));
    const { client } = setup(fetchMock);
    await client.refreshNow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(URL_);
    expect(init?.method).toBe("GET");
    expect((init?.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
    expect(init?.body).toBeUndefined();
    expect(init?.redirect).toBe("error");
  });
});

describe("apply and derive", () => {
  it("applies the first answer (seq 0, null) once and reports unselected but known", async () => {
    const fetchMock = vi.fn<Fetch>(async () => json(answer(0, null)));
    const { client, events } = setup(fetchMock);
    await client.refreshNow();
    await client.refreshNow();
    expect(client.state()).toEqual({ seq: 0, selectedAttemptId: null, known: true });
    expect(client.selected()).toBe(false);
    expect(events.filter((e) => e.type === "applied")).toHaveLength(1);
  });

  it("derives selected locally and ignores a lying operator flag", async () => {
    const fetchMock = vi.fn<Fetch>(async () => json(answer(5, OLD, { selected: true })));
    const { client, events } = setup(fetchMock);
    await client.refreshNow();
    expect(client.selected()).toBe(false);
    expect(events.some((e) => e.type === "flag_mismatch")).toBe(true);
  });

  it("applies a select, then a higher deselect, and fires onChange with prev", async () => {
    const answers = [answer(10, SELF), answer(11, OLD)];
    const fetchMock = vi.fn<Fetch>(async () => json(answers.shift() ?? answer(11, OLD)));
    const changes: Array<[number, number]> = [];
    const { client } = setup(fetchMock, { onChange: (n, p) => changes.push([n.seq, p.seq]) });
    await client.refreshNow();
    expect(client.selected()).toBe(true);
    await client.refreshNow();
    expect(client.selected()).toBe(false);
    expect(changes).toEqual([
      [10, -1],
      [11, 10],
    ]);
  });

  it("refuses an equal or lower seq and keeps state", async () => {
    const answers = [answer(10, SELF), answer(10, OLD), answer(9, OLD)];
    const fetchMock = vi.fn<Fetch>(async () => json(answers.shift() ?? answer(9, OLD)));
    const { client, events } = setup(fetchMock);
    await client.refreshNow();
    await client.refreshNow();
    await client.refreshNow();
    expect(client.state().seq).toBe(10);
    expect(client.selected()).toBe(true);
    expect(events.filter((e) => e.type === "refused")).toHaveLength(2);
  });

  it("applied events carry seq, previousSeq, selected and cause", async () => {
    const fetchMock = vi.fn<Fetch>(async () => json(answer(7, SELF)));
    const { client, events } = setup(fetchMock);
    await client.refreshNow();
    expect(events.find((e) => e.type === "applied")).toEqual({
      type: "applied",
      attemptId: SELF,
      seq: 7,
      previousSeq: -1,
      selectedAttemptId: SELF,
      selected: true,
      cause: "refresh",
    });
  });
});

describe("keep state on every error", () => {
  const failures: Array<[string, () => Promise<Response>, string]> = [
    ["transport error", async () => Promise.reject(new TypeError("fetch failed")), "transport"],
    ["401", async () => json({ error: "workload_unauthorized" }, 401), "http_401"],
    ["503", async () => json({ error: "selection_unavailable" }, 503), "http_503"],
    ["500", async () => json({}, 500), "http_other"],
    ["invalid json", async () => new Response("not json", { status: 200 }), "shape"],
    ["wrong shape", async () => json({ seq: "x" }), "shape"],
    ["foreign attempt", async () => json(answer(99, SELF, { attemptId: OLD })), "shape"],
  ];

  it.each(failures)("%s keeps the held selected state", async (_n, bad, reason) => {
    let fail = false;
    const fetchMock = vi.fn<Fetch>(async () => (fail ? bad() : json(answer(10, SELF))));
    const { client, events } = setup(fetchMock);
    await client.refreshNow();
    expect(client.selected()).toBe(true);
    fail = true;
    await client.refreshNow();
    expect(client.state()).toEqual({ seq: 10, selectedAttemptId: SELF, known: true });
    expect(client.selected()).toBe(true);
    expect(events.find((e) => e.type === "read_failed")).toMatchObject({ reason });
  });

  it("aborts a stalled read at timeoutMs and keeps state", async () => {
    let aborted = false;
    const fetchMock = vi.fn<Fetch>(
      (_u, init) =>
        new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            rej(new DOMException("aborted", "AbortError"));
          });
        }),
    );
    const { client, events } = setup(fetchMock, { timeoutMs: 3000 });
    const p = client.refreshNow();
    await vi.advanceTimersByTimeAsync(2999);
    expect(aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(aborted).toBe(true);
    expect(client.state().known).toBe(false);
    expect(events[0]).toMatchObject({ type: "read_failed", reason: "transport" });
  });

  it("times out a fetch that ignores the abort signal", async () => {
    const fetchMock = vi.fn<Fetch>(() => new Promise<Response>(() => {}));
    const { client } = setup(fetchMock, { timeoutMs: 3000 });
    const p = client.refreshNow();
    await vi.advanceTimersByTimeAsync(3000);
    await p;
    expect(client.selected()).toBe(false);
  });

  it("logs read_failed on episode start and every 12th, then read_recovered once", async () => {
    let fail = true;
    const fetchMock = vi.fn<Fetch>(async () => (fail ? json({}, 503) : json(answer(1, SELF))));
    const { client, events } = setup(fetchMock);
    for (let i = 0; i < 25; i++) await client.refreshNow();
    const failed = events.filter((e) => e.type === "read_failed");
    expect(failed.map((e) => (e as { consecutive: number }).consecutive)).toEqual([1, 12, 24]);
    expect(events.filter((e) => e.type === "read_recovered")).toHaveLength(0);
    fail = false;
    await client.refreshNow();
    await client.refreshNow();
    const rec = events.filter((e) => e.type === "read_recovered");
    expect(rec).toEqual([{ type: "read_recovered", attemptId: SELF, afterFailures: 25 }]);
  });

  it("a fresh client with a failing fetch is not selected and not known (restart rule)", async () => {
    const fetchMock = vi.fn<Fetch>(async () => Promise.reject(new TypeError("down")));
    const { client } = setup(fetchMock);
    client.start();
    await vi.advanceTimersByTimeAsync(20_000);
    client.stop();
    expect(client.selected()).toBe(false);
    expect(client.state().known).toBe(false);
  });

  it("never puts the token in an event", async () => {
    const answers: Array<() => Promise<Response>> = [
      async () => json(answer(1, SELF, { selected: false })),
      async () => Promise.reject(new Error(`boom ${TOKEN}`)),
      async () => json({}, 401),
      async () => json(answer(2, OLD)),
    ];
    const fetchMock = vi.fn<Fetch>(async () => (answers.shift() ?? answers[0] ?? (async () => json({}, 401)))());
    const { client, events } = setup(fetchMock);
    for (let i = 0; i < 4; i++) await client.refreshNow();
    expect(events.length).toBeGreaterThan(2);
    expect(JSON.stringify(events)).not.toContain(TOKEN);
    expect(JSON.stringify(events)).not.toContain("secret-token-value");
  });
});

describe("polling", () => {
  it("polls within pollMs * (1 +/- jitter) and never overlaps reads", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const starts: number[] = [];
    const fetchMock = vi.fn<Fetch>(async () => {
      starts.push(Date.now());
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 1000));
      inFlight--;
      return json(answer(1, SELF));
    });
    const randoms = [0, 1, 0.5, 0, 1];
    let i = 0;
    const { client } = setup(fetchMock, { random: () => randoms[i++ % randoms.length] ?? 0.5 });
    client.start();
    await vi.advanceTimersByTimeAsync(40_000);
    client.stop();
    expect(maxInFlight).toBe(1);
    expect(starts.length).toBeGreaterThan(4);
    for (let k = 1; k < starts.length; k++) {
      const gap = (starts[k] ?? 0) - (starts[k - 1] ?? 0) - 1000; // read took 1000 ms
      expect(gap).toBeGreaterThanOrEqual(4000 - 1);
      expect(gap).toBeLessThanOrEqual(6000 + 1);
    }
  });

  it("start is idempotent and stop cancels the timer", async () => {
    const fetchMock = vi.fn<Fetch>(async () => json(answer(1, SELF)));
    const { client } = setup(fetchMock);
    client.start();
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    client.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("refreshNow", () => {
  it("never resolves from a read that started before the call", async () => {
    // Read 1 leaves before the row is written and answers the OLD row late.
    // The caller needs the new row, so refreshNow must run a fresh read.
    const gates: Array<(r: Response) => void> = [];
    const fetchMock = vi.fn<Fetch>(
      () => new Promise<Response>((res) => gates.push(res)),
    );
    const { client, events } = setup(fetchMock);
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    let done = false;
    const p = client.refreshNow().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1); // waits for the stale read, no overlap

    gates[0]?.(json(answer(5, OLD))); // stale: old row
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2); // fresh read started
    expect(done).toBe(false);
    expect(client.selected()).toBe(false);

    gates[1]?.(json(answer(6, SELF))); // the row written at edge_moved
    await p;
    expect(done).toBe(true);
    expect(client.selected()).toBe(true);
    expect(client.state().seq).toBe(6);
    expect(events.filter((e) => e.type === "applied")).toHaveLength(2);
    client.stop();
  });

  it("a second caller waits for the earlier read, then runs one fresh read", async () => {
    const gates: Array<(r: Response) => void> = [];
    const fetchMock = vi.fn<Fetch>(() => new Promise<Response>((res) => gates.push(res)));
    const { client } = setup(fetchMock);
    const a = client.refreshNow();
    await vi.advanceTimersByTimeAsync(0);
    const b = client.refreshNow(); // read of a started before b: b waits, then runs one fresh read
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    gates[0]?.(json(answer(1, OLD)));
    await a;
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    gates[1]?.(json(answer(2, SELF)));
    await b;
    expect(client.selected()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("two concurrent callers waiting on one stale read share the single fresh read", async () => {
    const gates: Array<(r: Response) => void> = [];
    const fetchMock = vi.fn<Fetch>(() => new Promise<Response>((res) => gates.push(res)));
    const { client } = setup(fetchMock);
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    const a = client.refreshNow();
    const b = client.refreshNow();
    gates[0]?.(json(answer(1, OLD)));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    gates[1]?.(json(answer(2, SELF)));
    await Promise.all([a, b]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(client.selected()).toBe(true);
    client.stop();
  });

  it("resolves and keeps state when the fresh read fails", async () => {
    let n = 0;
    const fetchMock = vi.fn<Fetch>(async () => (n++ === 0 ? json(answer(3, SELF)) : json({}, 503)));
    const { client } = setup(fetchMock);
    await client.refreshNow();
    await client.refreshNow();
    expect(client.selected()).toBe(true);
  });
});

describe("selectionOptionsFromEnv", () => {
  const full = {
    COGNI_ATTEMPT_ID: SELF,
    COGNI_SELECTION_URL: URL_,
    COGNI_WORKLOAD_TOKEN: TOKEN,
  };
  it("returns the three values verbatim", () => {
    expect(selectionOptionsFromEnv(full)).toEqual({ attemptId: SELF, url: URL_, token: TOKEN });
  });
  it.each(Object.keys(full))("is undefined when %s is missing or blank", (key) => {
    expect(selectionOptionsFromEnv({ ...full, [key]: undefined })).toBeUndefined();
    expect(selectionOptionsFromEnv({ ...full, [key]: "  " })).toBeUndefined();
  });
  it("is undefined for an empty env", () => {
    expect(selectionOptionsFromEnv({})).toBeUndefined();
  });
});
