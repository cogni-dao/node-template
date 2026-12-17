// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/domain/toc-citation-parity`
 * Purpose: Pure Markdown ToC-link extractor, undirected Dolt-citation parity checker, and uncommitted edit-batch overlay.
 * Scope: Shared pure library logic consumed by `ContributionService` (`diffParity` and opt-in write preflight) and sibling syntropy linters (`task.0261`).
 *   Zero I/O, zero database access, ES2020-compatible.
 * Invariants:
 *   - ZERO_CODE_LINK_FALSE_POSITIVES: strips fenced code blocks and inline code spans linearly before scanning links.
 *   - CROSS_HUB_SAFE: cross-hub URLs and HTML visuals (`entryType === "html"`) never emit missing local citation errors.
 *   - UNDIRECTED_NON_TRACKS: any non-`tracks` knowledge citation edge connecting `(entryId, targetId)` satisfies parity.
 *   - BOUNDED_REPORT: parity issues cap at `TOC_PARITY_MAX_ISSUES` (200) while total counts remain exact.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-citation-read-design, https://node-template.cognidao.org/knowledge/knowledge-syntropy-protocol
 * @public
 */

import {
  TOC_PARITY_MAX_ISSUES,
  type TocCitationParityReport,
  type TocParityIssue,
} from "../contracts.js";
import type { KnowledgeContributionEdit } from "./contribution-schemas.js";
import type { GateError } from "./gates/types.js";

/** Non-entry routes nested under `/knowledge/*` that must never be treated as atom slugs. */
export const RESERVED_KNOWLEDGE_SUBROUTES: ReadonlySet<string> = new Set([
  "inbox",
  "domains",
  "graph",
  "browse",
  "new",
  "contributions",
  "index",
]);

/** Safe `WHERE id IN (...)` chunk size for `AS OF` parity context queries without `LIMIT` truncation. */
export const TOC_PARITY_QUERY_CHUNK_SIZE = 200;

/** Non-`tracks` Dolt citation types that satisfy ToC-to-citations parity between two knowledge entries. */
export const SATISFYING_PARITY_CITATION_TYPES: ReadonlySet<string> = new Set([
  "supports",
  "contradicts",
  "extends",
  "supersedes",
  "evidence_for",
  "derives_from",
  "validates",
  "invalidates",
]);

const UNLINKED_CITATION_EXCLUDED_TYPES: ReadonlySet<string> = new Set([
  "tracks",
  "evidence_for",
  "derives_from",
  "validates",
  "invalidates",
]);

export interface ParityCitationEdge {
  readonly citingId: string;
  readonly citedId: string;
  readonly citationType: string;
}

export interface MarkdownKnowledgeLink {
  readonly targetId: string;
  readonly kind: "same_hub" | "cross_hub";
  readonly inTable: boolean;
  readonly origin?: string | undefined;
}

export interface ExtractMarkdownLinksResult {
  readonly sameHub: readonly MarkdownKnowledgeLink[];
  readonly crossHub: readonly MarkdownKnowledgeLink[];
  readonly hasTable: boolean;
}

export interface ParityCheckEntryInput {
  readonly id: string;
  readonly entryType?: string | null | undefined;
  readonly content: string;
  readonly beforeContent?: string | null | undefined;
  readonly isAdded?: boolean | undefined;
}

export interface CheckTocCitationParityInput {
  readonly entries: readonly ParityCheckEntryInput[];
  readonly citations: readonly ParityCitationEdge[];
  /** Optional base citations prior to current edits so `introducedByDiff` reflects removed edges too. */
  readonly baseCitations?: readonly ParityCitationEdge[] | undefined;
  readonly knownEntryIds?: ReadonlySet<string> | undefined;
  readonly baseKnownEntryIds?: ReadonlySet<string> | undefined;
  readonly hubOrigin?: string | undefined;
  readonly reportUnlinkedCitations?: boolean | undefined;
}

const WORK_ITEM_ID_RE = /^(task|bug|spike|story|subtask)\.\d+$/;
const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})/;

function normalizeOrigin(origin: string | undefined): string | undefined {
  if (!origin) return undefined;
  try {
    return new URL(origin).origin;
  } catch {
    return undefined;
  }
}

function stripInlineCode(line: string): string {
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      out += line[i];
      i += 1;
      continue;
    }
    let ticks = 0;
    while (i + ticks < line.length && line[i + ticks] === "`") {
      ticks += 1;
    }
    const contentStart = i + ticks;
    let closeIndex = -1;
    let j = contentStart;
    while (j < line.length) {
      if (line[j] !== "`") {
        j += 1;
        continue;
      }
      let run = 0;
      while (j + run < line.length && line[j + run] === "`") {
        run += 1;
      }
      if (run === ticks) {
        closeIndex = j;
        break;
      }
      j += run;
    }
    if (closeIndex !== -1) {
      out += " ";
      i = closeIndex + ticks;
    } else {
      out += line.slice(i, i + ticks);
      i += ticks;
    }
  }
  return out;
}

function stripMarkdownCodeLines(
  markdown: string,
): { readonly lines: readonly { readonly text: string; readonly inTable: boolean }[]; readonly hasTable: boolean } {
  const rawLines = markdown.split(/\r?\n/);
  const cleaned: { text: string; inTable: boolean }[] = [];
  let activeFenceChar: "`" | "~" | null = null;
  let activeFenceLen = 0;
  let hasTable = false;

  for (const raw of rawLines) {
    const fence = FENCE_RE.exec(raw);
    if (fence?.[1]) {
      const marker = fence[1];
      const ch = marker[0] as "`" | "~";
      if (!activeFenceChar) {
        activeFenceChar = ch;
        activeFenceLen = marker.length;
        cleaned.push({ text: "", inTable: false });
        continue;
      }
      if (
        ch === activeFenceChar &&
        marker.length >= activeFenceLen &&
        /^\s*$/.test(raw.slice(fence[0].length))
      ) {
        activeFenceChar = null;
        activeFenceLen = 0;
        cleaned.push({ text: "", inTable: false });
        continue;
      }
    }
    if (activeFenceChar) {
      cleaned.push({ text: "", inTable: false });
      continue;
    }
    const text = stripInlineCode(raw);
    const trimmed = text.trim();
    const inTable = isMarkdownTableLine(trimmed);
    if (inTable) hasTable = true;
    cleaned.push({ text, inTable });
  }
  return { lines: cleaned, hasTable };
}

function isMarkdownTableLine(trimmed: string): boolean {
  if (trimmed.startsWith("|")) return true;
  if (!trimmed.includes("|") || !trimmed.includes("---")) return false;
  const cells = trimmed.split("|");
  if (cells.length < 2) return false;
  let delimiterCells = 0;
  for (let idx = 0; idx < cells.length; idx += 1) {
    const c = (cells[idx] ?? "").trim();
    if (!c) {
      if (idx !== 0 && idx !== cells.length - 1) return false;
      continue;
    }
    if (!/^:?-{3,}:?$/.test(c)) return false;
    delimiterCells += 1;
  }
  return delimiterCells >= 1;
}

function parseLinkTarget(rawDestination: string): string {
  let target = rawDestination.trim();
  if (!target) return "";
  if (target[0] === "<") {
    const end = target.indexOf(">");
    target = end > 0 ? target.slice(1, end).trim() : target;
  } else {
    const spaceIdx = target.search(/\s/);
    if (spaceIdx !== -1) {
      target = target.slice(0, spaceIdx);
    }
  }
  const hashIdx = target.indexOf("#");
  if (hashIdx !== -1) target = target.slice(0, hashIdx);
  const queryIdx = target.indexOf("?");
  if (queryIdx !== -1) target = target.slice(0, queryIdx);
  let end = target.length;
  while (end > 0 && target[end - 1] === "/") {
    end -= 1;
  }
  return end === target.length ? target : target.slice(0, end);
}

function classifyKnowledgeUrl(
  destination: string,
  normalizedHubOrigin: string | undefined,
): { readonly kind: "same_hub" | "cross_hub"; readonly targetId: string; readonly origin?: string } | null {
  if (!destination) return null;
  const extractFromPathname = (pathname: string): string | null => {
    const prefix = "/knowledge/";
    if (!pathname.startsWith(prefix)) return null;
    const rest = pathname.slice(prefix.length);
    if (!rest || rest.includes("/")) return null;
    let decoded = rest;
    try {
      decoded = decodeURIComponent(rest);
    } catch {
      decoded = rest;
    }
    if (!decoded || RESERVED_KNOWLEDGE_SUBROUTES.has(decoded)) return null;
    return decoded;
  };

  if (destination.startsWith("/")) {
    const targetId = extractFromPathname(destination);
    return targetId ? { kind: "same_hub", targetId } : null;
  }
  if (/^https?:\/\//i.test(destination)) {
    try {
      const parsed = new URL(destination);
      const targetId = extractFromPathname(parsed.pathname);
      if (!targetId) return null;
      if (normalizedHubOrigin && parsed.origin === normalizedHubOrigin) {
        return { kind: "same_hub", targetId, origin: parsed.origin };
      }
      return { kind: "cross_hub", targetId, origin: parsed.origin };
    } catch {
      return null;
    }
  }
  return null;
}

function scanLineLinks(lineText: string): string[] {
  const destinations: string[] = [];
  const closeParenFor = new Map<number, number>();
  const parenStack: number[] = [];

  // Single linear pass pairs every `(` with its matching `)` so unclosed parens never cause backtracking.
  for (let p = 0; p < lineText.length; p += 1) {
    const ch = lineText[p];
    if (ch === "\\") {
      p += 1;
      continue;
    }
    if (ch === "(") {
      parenStack.push(p);
    } else if (ch === ")" && parenStack.length > 0) {
      const openIdx = parenStack.pop();
      if (openIdx !== undefined) closeParenFor.set(openIdx, p);
    }
  }

  const openBrackets: { readonly isImage: boolean }[] = [];
  let i = 0;

  while (i < lineText.length) {
    const ch = lineText[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[") {
      const isImage = i > 0 && lineText[i - 1] === "!" && (i < 2 || lineText[i - 2] !== "\\");
      openBrackets.push({ isImage });
      i += 1;
      continue;
    }
    if (ch === "]" && openBrackets.length > 0) {
      const open = openBrackets.pop();
      if (!open) {
        i += 1;
        continue;
      }
      const closeParen =
        lineText[i + 1] === "(" ? closeParenFor.get(i + 1) : undefined;
      if (closeParen !== undefined) {
        if (!open.isImage) {
          destinations.push(lineText.slice(i + 2, closeParen));
        }
        i = closeParen + 1;
        continue;
      }
      i += 1;
      continue;
    }
    i += 1;
  }

  return destinations;
}

/** Extract deduplicated same-hub and cross-hub `/knowledge/<slug>` links from Markdown. */
export function extractMarkdownKnowledgeLinks(
  markdown: string,
  options: { readonly hubOrigin?: string | undefined; readonly selfId?: string | undefined } = {},
): ExtractMarkdownLinksResult {
  const hubOrigin = normalizeOrigin(options.hubOrigin);
  const { lines, hasTable } = stripMarkdownCodeLines(markdown);
  const sameHubMap = new Map<string, MarkdownKnowledgeLink>();
  const crossHubMap = new Map<string, MarkdownKnowledgeLink>();

  for (const line of lines) {
    if (!line.text.includes("](")) continue;
    for (const rawDest of scanLineLinks(line.text)) {
      const dest = parseLinkTarget(rawDest);
      const classified = classifyKnowledgeUrl(dest, hubOrigin);
      if (!classified) continue;
      if (classified.kind === "same_hub") {
        if (options.selfId && classified.targetId === options.selfId) continue;
        const prev = sameHubMap.get(classified.targetId);
        if (!prev || (!prev.inTable && line.inTable)) {
          sameHubMap.set(classified.targetId, {
            targetId: classified.targetId,
            kind: "same_hub",
            inTable: line.inTable,
            ...(classified.origin ? { origin: classified.origin } : {}),
          });
        }
      } else {
        const key = `${classified.origin ?? ""}\u0000${classified.targetId}`;
        const prev = crossHubMap.get(key);
        if (!prev || (!prev.inTable && line.inTable)) {
          crossHubMap.set(key, {
            targetId: classified.targetId,
            kind: "cross_hub",
            inTable: line.inTable,
            ...(classified.origin ? { origin: classified.origin } : {}),
          });
        }
      }
    }
  }

  return {
    sameHub: Array.from(sameHubMap.values()).sort((a, b) =>
      a.targetId.localeCompare(b.targetId),
    ),
    crossHub: Array.from(crossHubMap.values()).sort((a, b) =>
      a.targetId.localeCompare(b.targetId),
    ),
    hasTable,
  };
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

function buildUndirectedSatisfyingPairs(
  citations: readonly ParityCitationEdge[],
): Set<string> {
  const pairs = new Set<string>();
  for (const c of citations) {
    if (!SATISFYING_PARITY_CITATION_TYPES.has(c.citationType)) continue;
    pairs.add(pairKey(c.citingId, c.citedId));
  }
  return pairs;
}

/**
 * Verify that same-hub Markdown `/knowledge/<slug>` references match Dolt `citations` (undirected non-`tracks` edges).
 * Skips `entryType === "html"`, skips cross-hub links, and bounds returned issues to 200.
 */
export function checkTocCitationParity(
  input: CheckTocCitationParityInput,
): TocCitationParityReport {
  const afterPairs = buildUndirectedSatisfyingPairs(input.citations);
  const beforePairs = input.baseCitations
    ? buildUndirectedSatisfyingPairs(input.baseCitations)
    : undefined;
  const knownBefore = input.baseKnownEntryIds ?? input.knownEntryIds;

  const sortedEntries = [...input.entries].sort((a, b) =>
    a.id.localeCompare(b.id),
  );
  const outgoingByCitingId = new Map<string, ParityCitationEdge[]>();
  if (input.reportUnlinkedCitations) {
    const sortedEdges = [...input.citations].sort((a, b) =>
      a.citedId.localeCompare(b.citedId),
    );
    for (const edge of sortedEdges) {
      if (UNLINKED_CITATION_EXCLUDED_TYPES.has(edge.citationType)) continue;
      if (WORK_ITEM_ID_RE.test(edge.citedId)) continue;
      const bucket = outgoingByCitingId.get(edge.citingId);
      if (bucket) bucket.push(edge);
      else outgoingByCitingId.set(edge.citingId, [edge]);
    }
  }

  let checkedEntries = 0;
  let sameHubLinks = 0;
  let missingCitations = 0;
  let missingTargets = 0;
  let unlinkedCitations = 0;
  let truncated = false;
  const issues: TocParityIssue[] = [];

  const recordIssue = (issue: TocParityIssue) => {
    if (issues.length < TOC_PARITY_MAX_ISSUES) {
      issues.push(issue);
    } else {
      truncated = true;
    }
  };

  for (const entry of sortedEntries) {
    if (entry.entryType === "html") continue;
    checkedEntries += 1;

    const extracted = extractMarkdownKnowledgeLinks(entry.content, {
      hubOrigin: input.hubOrigin,
      selfId: entry.id,
    });
    const beforeExtracted =
      typeof entry.beforeContent === "string"
        ? extractMarkdownKnowledgeLinks(entry.beforeContent, {
            hubOrigin: input.hubOrigin,
            selfId: entry.id,
          })
        : null;
    const beforeLinkSet = beforeExtracted
      ? new Set(beforeExtracted.sameHub.map((l) => l.targetId))
      : null;

    sameHubLinks += extracted.sameHub.length;
    const linkedTargets = new Set<string>();

    for (const link of extracted.sameHub) {
      linkedTargets.add(link.targetId);
      const targetMissing =
        input.knownEntryIds !== undefined &&
        !input.knownEntryIds.has(link.targetId);

      const wasErrorBefore = (): boolean => {
        if (entry.isAdded || entry.beforeContent === null) return false;
        if (!beforeLinkSet?.has(link.targetId)) return false;
        if (knownBefore !== undefined && !knownBefore.has(link.targetId)) {
          return true;
        }
        if (beforePairs && !beforePairs.has(pairKey(entry.id, link.targetId))) {
          return true;
        }
        return false;
      };

      const introducedByDiff =
        entry.beforeContent !== undefined || entry.isAdded
          ? !wasErrorBefore()
          : undefined;

      if (targetMissing) {
        missingTargets += 1;
        recordIssue({
          entryId: entry.id,
          targetId: link.targetId,
          code: "missing_target",
          severity: "error",
          inTable: link.inTable,
          ...(introducedByDiff !== undefined ? { introducedByDiff } : {}),
          message: `Entry '${entry.id}' links to '/knowledge/${link.targetId}', which does not exist on this branch or main.`,
        });
      } else if (!afterPairs.has(pairKey(entry.id, link.targetId))) {
        missingCitations += 1;
        recordIssue({
          entryId: entry.id,
          targetId: link.targetId,
          code: "missing_citation",
          severity: "error",
          inTable: link.inTable,
          ...(introducedByDiff !== undefined ? { introducedByDiff } : {}),
          message: `Entry '${entry.id}' links to '/knowledge/${link.targetId}' without a matching Dolt citation edge.`,
        });
      }
    }

    if (input.reportUnlinkedCitations && extracted.hasTable) {
      const seenOutgoing = new Set<string>();
      for (const edge of outgoingByCitingId.get(entry.id) ?? []) {
        if (linkedTargets.has(edge.citedId) || seenOutgoing.has(edge.citedId)) {
          continue;
        }
        seenOutgoing.add(edge.citedId);
        unlinkedCitations += 1;
        recordIssue({
          entryId: entry.id,
          targetId: edge.citedId,
          code: "unlinked_citation",
          severity: "warning",
          inTable: true,
          message: `Entry '${entry.id}' cites '${edge.citedId}' (${edge.citationType}) without linking '/knowledge/${edge.citedId}' in its ToC body.`,
        });
      }
    }
  }

  return {
    ok: missingTargets === 0 && missingCitations === 0,
    checkedEntries,
    sameHubLinks,
    missingCitations,
    missingTargets,
    unlinkedCitations,
    ...(truncated ? { truncated: true } : {}),
    issues,
  };
}

export interface UncommittedParityOverlayInput {
  readonly edits: readonly KnowledgeContributionEdit[];
  readonly baseKnownEntryIds: ReadonlySet<string>;
  readonly baseCitations: readonly ParityCitationEdge[];
  readonly baseEntriesById?:
    | ReadonlyMap<string, { readonly id: string; readonly entryType: string; readonly content: string }>
    | undefined;
}

export interface UncommittedParityOverlayResult {
  readonly afterKnownEntryIds: Set<string>;
  readonly afterCitations: ParityCitationEdge[];
  readonly entriesToCheck: ParityCheckEntryInput[];
}

/** Apply an uncommitted `edits[]` batch in memory over `AS OF` base state for pre-write ToC parity checks. */
export function applyContributionEditsOverlay(
  input: UncommittedParityOverlayInput,
): UncommittedParityOverlayResult {
  const known = new Set(input.baseKnownEntryIds);
  const edgeMap = new Map<string, ParityCitationEdge>();
  const edgeKey = (e: ParityCitationEdge) =>
    `${e.citingId}\u0000${e.citedId}\u0000${e.citationType}`;

  for (const edge of input.baseCitations) {
    edgeMap.set(edgeKey(edge), edge);
  }

  const staged = new Map<string, ParityCheckEntryInput>();
  const deletedIds = new Set<string>();
  const unciteTouchedIds = new Set<string>();

  for (const edit of input.edits) {
    switch (edit.op) {
      case "insert": {
        const id = edit.entry.id;
        deletedIds.delete(id);
        known.add(id);
        staged.set(id, {
          id,
          entryType: edit.entry.entryType ?? "finding",
          content: edit.entry.content,
          beforeContent: null,
          isAdded: true,
        });
        break;
      }
      case "update": {
        const id = edit.entry.id;
        const base = input.baseEntriesById?.get(edit.targetRowId);
        if (edit.targetRowId !== id) {
          known.delete(edit.targetRowId);
        }
        deletedIds.delete(id);
        known.add(id);
        const existing = staged.get(id);
        staged.set(id, {
          id,
          entryType: edit.entry.entryType ?? base?.entryType ?? "finding",
          content: edit.entry.content,
          beforeContent: existing
            ? existing.beforeContent
            : base && base.entryType !== "html"
              ? base.content
              : null,
          isAdded: existing ? existing.isAdded : !base,
        });
        break;
      }
      case "patch": {
        const current = staged.get(edit.targetRowId);
        const base = input.baseEntriesById?.get(edit.targetRowId);
        if (current) {
          staged.set(edit.targetRowId, {
            ...current,
            ...(edit.entry.entryType !== undefined
              ? { entryType: edit.entry.entryType }
              : {}),
          });
        } else if (base && edit.entry.entryType !== undefined) {
          staged.set(edit.targetRowId, {
            id: base.id,
            entryType: edit.entry.entryType,
            content: base.content,
            beforeContent: base.entryType === "html" ? null : base.content,
            isAdded: false,
          });
        }
        break;
      }
      case "delete": {
        known.delete(edit.targetRowId);
        staged.delete(edit.targetRowId);
        deletedIds.add(edit.targetRowId);
        break;
      }
      case "cite": {
        const edge: ParityCitationEdge = {
          citingId: edit.citingId,
          citedId: edit.citedId,
          citationType: edit.citationType,
        };
        edgeMap.set(edgeKey(edge), edge);
        break;
      }
      case "uncite": {
        edgeMap.delete(
          edgeKey({
            citingId: edit.citingId,
            citedId: edit.citedId,
            citationType: edit.citationType,
          }),
        );
        unciteTouchedIds.add(edit.citingId);
        unciteTouchedIds.add(edit.citedId);
        break;
      }
    }
  }

  // Include base entries whose edges were removed by `uncite` so breaking an untouched entry's ToC fails.
  if (input.baseEntriesById) {
    for (const id of unciteTouchedIds) {
      if (deletedIds.has(id) || staged.has(id)) continue;
      const base = input.baseEntriesById.get(id);
      if (base) {
        staged.set(id, {
          id: base.id,
          entryType: base.entryType,
          content: base.content,
          beforeContent: base.content,
          isAdded: false,
        });
      }
    }
  }

  return {
    afterKnownEntryIds: known,
    afterCitations: Array.from(edgeMap.values()),
    entriesToCheck: Array.from(staged.values()),
  };
}

/** Preflight an uncommitted contribution edit batch against base state and `edits[]` overlay. */
export function checkContributionBatchTocParity(
  input: UncommittedParityOverlayInput & {
    readonly hubOrigin?: string | undefined;
    readonly reportUnlinkedCitations?: boolean | undefined;
  },
): TocCitationParityReport {
  const overlay = applyContributionEditsOverlay(input);
  return checkTocCitationParity({
    entries: overlay.entriesToCheck,
    citations: overlay.afterCitations,
    baseCitations: input.baseCitations,
    knownEntryIds: overlay.afterKnownEntryIds,
    baseKnownEntryIds: input.baseKnownEntryIds,
    hubOrigin: input.hubOrigin,
    reportUnlinkedCitations: input.reportUnlinkedCitations,
  });
}

/** Convert blocking parity issues (`error`, newly introduced when tracked) into `KnowledgeGateError` entries. */
export function toTocParityGateErrors(
  report: TocCitationParityReport,
): GateError[] {
  return report.issues
    .filter(
      (issue) =>
        issue.severity === "error" && issue.introducedByDiff !== false,
    )
    .map((issue) => ({
      gate: "toc_parity",
      field: "content",
      code: issue.code,
      message: issue.message,
    }));
}
