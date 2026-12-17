// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/domain/citation-links-read`
 * Purpose: Bounded depth-1 citation formatting and single-entry HTTP read orchestration (`?include=links`).
 * Scope: Pure envelope assembly over injected read/link callbacks. No Doltgres SQL or framework imports.
 * Invariants:
 *   - ONE_LINKS_READ: formats `CitationLinkPage` identically for `/api/v1/citations/{id}`, `/api/v1/knowledge/{id}?include=links`, and `core__knowledge_read`.
 *   - LINKS_BOUNDED: caps returned links at `KNOWLEDGE_LINKS_PAGE_MAX` (5) under `KNOWLEDGE_LINKS_DEADLINE_MS` (3000ms, aligned with `MOVES_DEADLINE_MS`).
 *   - UNAVAILABLE_NOT_EMPTY: failed or timed-out link reads return `UNAVAILABLE_KNOWLEDGE_LINKS` and log once via `onLinksDegraded` unless suppressed for 404 cancellation.
 *   - UNKNOWN_INCLUDE_REFUSED: unknown `include` query tokens return HTTP 400 `invalid_input`.
 * Side-effects: none (delegates I/O to callbacks)
 * Links: https://node-template.cognidao.org/knowledge/knowledge-citation-read-design, https://node-template.cognidao.org/knowledge/bounded-data-reads
 * @public
 */

import { z } from "zod";
import {
  KNOWLEDGE_LINKS_PAGE_MAX,
  type KnowledgeCitationLink,
  KnowledgeCitationLinkSchema,
  type KnowledgeLinks,
  UNAVAILABLE_KNOWLEDGE_LINKS,
} from "../contracts.js";
import type { CitationLinkPage } from "../port/knowledge-store.port.js";
import { describeCitation, isWorkItemEndpointId } from "./schemas.js";

/** Aligned with `MOVES_DEADLINE_MS` in `@cogni-dao/work-items`. */
export const KNOWLEDGE_LINKS_DEADLINE_MS = 3_000;

export const KNOWLEDGE_GET_INCLUDES = ["links"] as const;
export type KnowledgeGetInclude = (typeof KNOWLEDGE_GET_INCLUDES)[number];

export const KnowledgeGetInputSchema = z.object({
  id: z.string(),
  include: z.array(z.enum(KNOWLEDGE_GET_INCLUDES)).optional(),
});
export type KnowledgeGetInput = z.infer<typeof KnowledgeGetInputSchema>;

export const KNOWLEDGE_READ_EVENTS = {
  getSuccess: "knowledge.get_success",
  getRefused: "knowledge.get_refused",
  linksDegraded: "knowledge.get_links_degraded",
} as const;

export interface KnowledgeLinksDegradedEvent {
  readonly part: "links";
  readonly entryId: string;
  readonly reason: string;
}

export interface KnowledgeGetEvent {
  readonly event:
    | typeof KNOWLEDGE_READ_EVENTS.getSuccess
    | typeof KNOWLEDGE_READ_EVENTS.getRefused;
  readonly routeId: "knowledge.get";
  readonly outcome: "success" | "refused";
  readonly status: number;
  readonly entryId: string;
  readonly errorCode?: string;
  readonly include?: readonly KnowledgeGetInclude[];
}

export interface KnowledgeGetResult<TOut> {
  readonly status: number;
  readonly body: TOut | { readonly error: string; readonly issues?: unknown };
  readonly event: KnowledgeGetEvent;
  /** True only when entry existed (`status === 200`), allowing caller to record read-miss vs ok. */
  readonly found: boolean;
}

export interface FormatCitationLinksOptions {
  readonly workItemHref?: (id: string) => string;
  readonly knowledgeHref?: (id: string) => string;
}

function defaultEndpointHref(
  id: string,
  options?: FormatCitationLinksOptions,
): { readonly kind: "knowledge" | "work"; readonly href: string } {
  const isWork = isWorkItemEndpointId(id);
  const href = isWork
    ? (options?.workItemHref?.(id) ?? `/work/items/${encodeURIComponent(id)}`)
    : (options?.knowledgeHref?.(id) ?? `/knowledge/${encodeURIComponent(id)}`);
  return { kind: isWork ? "work" : "knowledge", href };
}

/** Map one `CitationLinkPage` from `listCitationLinks` into validated depth-1 DTOs. */
export function formatCitationLinksPage(
  endpointId: string,
  page: CitationLinkPage,
  options?: FormatCitationLinksOptions,
): { readonly links: KnowledgeCitationLink[]; readonly nextCursor: string | null } {
  const links = page.links.slice(0, KNOWLEDGE_LINKS_PAGE_MAX).map((c) => {
    const direction = c.citingId === endpointId ? ("out" as const) : ("in" as const);
    const sourceMeta = defaultEndpointHref(c.citingId, options);
    const targetMeta = defaultEndpointHref(c.citedId, options);
    return KnowledgeCitationLinkSchema.parse({
      id: c.id,
      direction,
      citationType: c.citationType,
      source: {
        id: c.citingId,
        kind: sourceMeta.kind,
        title: c.sourceTitle,
        href: sourceMeta.href,
      },
      target: {
        id: c.citedId,
        kind: targetMeta.kind,
        title: c.targetTitle,
        href: targetMeta.href,
      },
      context: c.context,
      ...describeCitation(c.citationType, direction),
    });
  });
  return { links, nextCursor: page.nextCursor };
}

function errorReason(error: unknown): string {
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === "string" && /^[A-Za-z0-9_]{1,64}$/.test(name)
    ? name
    : "error";
}

function toAbortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  if (
    typeof reason === "object" &&
    reason !== null &&
    typeof (reason as { name?: unknown }).name === "string"
  ) {
    const err = new Error(
      String((reason as { message?: unknown }).message ?? "aborted"),
    );
    err.name = (reason as { name: string }).name;
    return err;
  }
  const err = new Error("aborted");
  err.name = "AbortError";
  return err;
}

export interface ReadKnowledgeLinksOptions {
  readonly signal?: AbortSignal | undefined;
  readonly deadlineMs?: number | undefined;
  /** Signal used solely to suppress `log` when parent 404 aborts a concurrent link read. */
  readonly suppressLogSignal?: AbortSignal | undefined;
  readonly log?: ((event: KnowledgeLinksDegradedEvent) => void) | undefined;
  readonly workItemHref?: ((id: string) => string) | undefined;
  readonly knowledgeHref?: ((id: string) => string) | undefined;
}

/** Read one depth-1 page with deadline + abort enforcement; degrades cleanly to `UNAVAILABLE_KNOWLEDGE_LINKS`. */
export async function readKnowledgeLinksBounded(
  id: string,
  readPage: (id: string, signal: AbortSignal) => Promise<CitationLinkPage>,
  options: ReadKnowledgeLinksOptions = {},
): Promise<KnowledgeLinks> {
  const rawDeadline = options.deadlineMs;
  const budgetMs =
    typeof rawDeadline === "number" && Number.isFinite(rawDeadline)
      ? Math.max(1, rawDeadline)
      : KNOWLEDGE_LINKS_DEADLINE_MS;
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(options.signal?.reason);
  if (options.signal) {
    if (options.signal.aborted) {
      controller.abort(options.signal.reason);
    } else {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  const onSuppressAbort = () => controller.abort(options.suppressLogSignal?.reason);
  if (options.suppressLogSignal) {
    if (options.suppressLogSignal.aborted) {
      controller.abort(options.suppressLogSignal.reason);
    } else {
      options.suppressLogSignal.addEventListener("abort", onSuppressAbort, {
        once: true,
      });
    }
  }

  const safeEmit = (event: KnowledgeLinksDegradedEvent) => {
    if (options.suppressLogSignal?.aborted) return;
    try {
      options.log?.(event);
    } catch {
      // A logger never breaks a read.
    }
  };

  if (controller.signal.aborted) {
    options.signal?.removeEventListener("abort", onExternalAbort);
    options.suppressLogSignal?.removeEventListener("abort", onSuppressAbort);
    safeEmit({
      part: "links",
      entryId: id,
      reason: errorReason(toAbortError(controller.signal.reason)),
    });
    return UNAVAILABLE_KNOWLEDGE_LINKS;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    const onAbort = () => {
      reject(toAbortError(controller.signal.reason));
    };
    controller.signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      controller.signal.removeEventListener("abort", onAbort);
      const err = new Error("timeout");
      err.name = "TimeoutError";
      // Reject before aborting so TimeoutError wins Promise.race even if readPage throws synchronously in an abort listener.
      reject(err);
      controller.abort(err);
    }, budgetMs);
  });

  try {
    const rawPromise = readPage(id, controller.signal);
    // Attach no-op catch so a rejected underlying promise never leaks if timeout wins first.
    rawPromise.catch(() => undefined);
    const page = await Promise.race([rawPromise, timeoutPromise]);
    const formatted = formatCitationLinksPage(id, page, {
      workItemHref: options.workItemHref,
      knowledgeHref: options.knowledgeHref,
    });
    return {
      items: formatted.links,
      nextCursor: formatted.nextCursor,
    };
  } catch (error) {
    safeEmit({
      part: "links",
      entryId: id,
      reason: errorReason(error),
    });
    return UNAVAILABLE_KNOWLEDGE_LINKS;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    options.signal?.removeEventListener("abort", onExternalAbort);
    options.suppressLogSignal?.removeEventListener("abort", onSuppressAbort);
  }
}

export interface HandleKnowledgeGetDeps<TEntry, TOut> {
  readonly searchParams: URLSearchParams;
  readonly signal?: AbortSignal | undefined;
  readonly deadlineMs?: number | undefined;
  readonly readEntry: (id: string) => Promise<TEntry | null>;
  readonly readLinksPage?:
    | ((id: string, signal: AbortSignal) => Promise<CitationLinkPage>)
    | undefined;
  readonly formatEntry: (
    entry: TEntry,
    links: KnowledgeLinks | undefined,
  ) => Promise<TOut> | TOut;
  readonly onLinksDegraded?:
    | ((event: KnowledgeLinksDegradedEvent) => void)
    | undefined;
  readonly workItemHref?: ((id: string) => string) | undefined;
  readonly knowledgeHref?: ((id: string) => string) | undefined;
}

/** Execute `GET /api/v1/knowledge/{id}[?include=links]`: validate query, run parallel bounded reads, suppress 404 link degradation. */
export async function handleKnowledgeGet<TEntry, TOut>(
  id: string,
  deps: HandleKnowledgeGetDeps<TEntry, TOut>,
): Promise<KnowledgeGetResult<TOut>> {
  const requested = deps.searchParams
    .getAll("include")
    .flatMap((value) => value.split(","))
    .filter(Boolean);

  const parsed = KnowledgeGetInputSchema.safeParse({
    id,
    ...(requested.length > 0 ? { include: requested } : {}),
  });
  if (!parsed.success) {
    return {
      status: 400,
      found: false,
      body: { error: "invalid input", issues: parsed.error.issues },
      event: {
        event: KNOWLEDGE_READ_EVENTS.getRefused,
        routeId: "knowledge.get",
        outcome: "refused",
        status: 400,
        entryId: id,
        errorCode: "invalid_input",
      },
    };
  }

  const include = parsed.data.include ?? [];
  const wantLinks = include.includes("links");
  const notFoundCancel = new AbortController();
  let degradedEvent: KnowledgeLinksDegradedEvent | null = null;

  const linksPromise: Promise<KnowledgeLinks | undefined> = wantLinks
    ? deps.readLinksPage
      ? readKnowledgeLinksBounded(id, deps.readLinksPage, {
          signal: deps.signal,
          deadlineMs: deps.deadlineMs,
          suppressLogSignal: notFoundCancel.signal,
          workItemHref: deps.workItemHref,
          knowledgeHref: deps.knowledgeHref,
          log: (evt) => {
            degradedEvent = evt;
          },
        })
      : Promise.resolve().then(() => {
          degradedEvent = { part: "links", entryId: id, reason: "no_port" };
          return UNAVAILABLE_KNOWLEDGE_LINKS;
        })
    : Promise.resolve(undefined);

  linksPromise.catch(() => undefined);

  let entry: TEntry | null;
  try {
    entry = await deps.readEntry(id);
  } catch (error) {
    notFoundCancel.abort("entry_read_failed");
    throw error;
  }

  if (!entry) {
    // Missing entry must return 404 immediately and must never emit `knowledge.get_links_degraded`.
    notFoundCancel.abort("entry_not_found");
    return {
      status: 404,
      found: false,
      body: { error: "not found" },
      event: {
        event: KNOWLEDGE_READ_EVENTS.getRefused,
        routeId: "knowledge.get",
        outcome: "refused",
        status: 404,
        entryId: id,
        errorCode: "not_found",
        ...(include.length > 0 ? { include } : {}),
      },
    };
  }

  const links = await linksPromise;
  if (degradedEvent) {
    try {
      deps.onLinksDegraded?.(degradedEvent);
    } catch {
      // A logger never breaks a read.
    }
  }

  const body = await deps.formatEntry(entry, links);
  return {
    status: 200,
    found: true,
    body,
    event: {
      event: KNOWLEDGE_READ_EVENTS.getSuccess,
      routeId: "knowledge.get",
      outcome: "success",
      status: 200,
      entryId: id,
      ...(include.length > 0 ? { include } : {}),
    },
  };
}
