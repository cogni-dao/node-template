// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/work-items/no-human-quotes`
 * Purpose: Pure `NO_HUMAN_QUOTES` predicate for work-item create and PATCH preflight.
 * Scope: Checks written `title`, `summary`, and `outcome`; PATCH uses trimmed matching-line multisets so legacy checklist edits pass when quote counts do not rise. Zero I/O or external package dependencies.
 * Invariants:
 *   - PARITY_WITH_METRICS_V2: mirrors `humanQuoteAttributionLines` from `@cogni-dao/metrics` (`no-inline-history-rules@2`); golden fixtures pin both copies identically.
 *   - LEGACY_PATCH_NON_INCREASING: updating an existing item rejects only newly introduced or duplicated matching lines on the written fields.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-write-contract, https://node-template.cognidao.org/knowledge/inline-history-kpis
 * @public
 */

export const WORK_ITEM_QUOTED_FIELDS = ["title", "summary", "outcome"] as const;
export type WorkItemQuotedField = (typeof WORK_ITEM_QUOTED_FIELDS)[number];

export interface WorkItemNoHumanQuotesOptions {
  /** Optional node-specific human speaker names (never hardcoded in defaults). */
  readonly names?: readonly string[];
}

const LINE_BREAKS = /\r\n?/g;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function nonFencedLines(text: string): string[] {
  const raw = text.replace(LINE_BREAKS, "\n").split("\n");
  const keep: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const line = raw[i] ?? "";
    const open = FENCE_OPEN.exec(line);
    if (open) {
      const marks = open[1] ?? "";
      const info = open[2] ?? "";
      if (!(marks[0] === "`" && info.includes("`"))) {
        const closer = new RegExp(`^ {0,3}\\${marks[0]}{${marks.length},}[ \\t]*$`);
        let close = -1;
        for (let j = i + 1; j < raw.length; j += 1) {
          if (closer.test(raw[j] ?? "")) {
            close = j;
            break;
          }
        }
        if (close >= 0) {
          i = close;
          continue;
        }
      }
    }
    keep.push(line);
  }
  return keep;
}

/** Exact-length CommonMark inline backtick-run scanner; replaces spans with one space. */
function stripInlineCode(line: string): string {
  let out = "";
  for (let i = 0; i < line.length; ) {
    if (line[i] !== "`") {
      out += line[i] as string;
      i += 1;
      continue;
    }
    let ticks = 0;
    while (i + ticks < line.length && line[i + ticks] === "`") ticks += 1;
    const contentStart = i + ticks;
    let closeIndex = -1;
    for (let j = contentStart; j < line.length; ) {
      if (line[j] !== "`") {
        j += 1;
        continue;
      }
      let run = 0;
      while (j + run < line.length && line[j + run] === "`") run += 1;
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
      out += line.slice(i, contentStart);
      i = contentStart;
    }
  }
  return out;
}

function stripUrls(line: string): string {
  return line
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "[$1]()")
    .replace(/https?:\/\/[^\s"“”<>)\]]+/gi, " ");
}

function normalizeQuoteLine(line: string): string {
  let s = line.trimStart();
  for (let pass = 0; pass < 6; pass += 1) {
    const next = s
      .replace(/^(?:>\s?|#{1,6}\s+)/, "")
      .replace(/^(?:[-*+]|\d{1,9}[.)])\s+/, "")
      .replace(/^\[[ xX]\](?:[ \t]+|$)/, "")
      .replace(/^\*\*([^*]+)\*\*/, "$1")
      .replace(/^__([^_\s](?:[^_]*\s[^_]*|[^_\s]*:))__(?!\w)/, "$1")
      .trimStart();
    if (next === s) break;
    s = next;
  }
  return s
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/(?<!\w)__([^_\s](?:[^_]*\s[^_]*|[^_\s]*:))__(?!\w)/g, "$1")
    .trimStart();
}

function hasQuotedGoalPair(norm: string): boolean {
  if (!/^Goal\b/i.test(norm)) return false;
  const pair = /["“]([^"”]*)["”]/g;
  for (let m = pair.exec(norm); m !== null; m = pair.exec(norm)) {
    const inner = m[1] ?? "";
    if (
      inner.length >= 20 &&
      inner.trim().split(/\s+/).filter(Boolean).length >= 3
    ) {
      return true;
    }
  }
  return false;
}

export function findHumanQuoteAttributionLines(
  text: string | null | undefined,
  options?: WorkItemNoHumanQuotesOptions
): string[] {
  const escapedNames = (options?.names ?? [])
    .map((n) => n.trim())
    .filter((n) => n.length > 0)
    .map(escapeRegExp);
  const speakers = [...escapedNames, "CEO", "human", "user"].join("|");
  const colonSpeakers = [...escapedNames, "CEO"].join("|");
  const lineStart = [
    new RegExp(
      `^(?:${speakers})[ \\t]*(?:\\([ \\t]*\\d{4}-\\d{2}-\\d{2}[^)]*\\)|\\d{4}-\\d{2}-\\d{2})[ \\t]*:?`,
      "i"
    ),
    new RegExp(`^(?:${colonSpeakers}):[ \\t]`, "i"),
    new RegExp(
      `^Goal[ \\t]*\\([ \\t]*(?:${speakers})\\b[^)]*(?:\\d{4}-\\d{2}-\\d{2}|:)`,
      "i"
    ),
    /^User[ \t]+scope[ \t]*=/i,
  ];
  const anywhere = [
    /\b(?:his|her|their|your)[ \t]+latest[ \t]+words\b/i,
    /\bwith[ \t]+your[ \t]+words[ \t]+written\b/i,
    new RegExp(`\\bper[ \\t]+(?:${colonSpeakers})\\b`, "i"),
  ];

  const matched: string[] = [];
  for (const rawLine of nonFencedLines(text ?? "")) {
    const cleaned = stripUrls(stripInlineCode(rawLine));
    const norm = normalizeQuoteLine(cleaned);
    if (
      lineStart.some((re) => re.test(norm)) ||
      hasQuotedGoalPair(norm) ||
      anywhere.some((re) => re.test(cleaned))
    ) {
      matched.push(rawLine.trim());
    }
  }
  return matched;
}

function multiset(lines: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of lines) {
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
}

export function findHumanQuoteViolationsOnCreate(
  fields: Partial<Record<WorkItemQuotedField, string | null | undefined>>,
  options?: WorkItemNoHumanQuotesOptions
): WorkItemQuotedField[] {
  const violated: WorkItemQuotedField[] = [];
  for (const field of WORK_ITEM_QUOTED_FIELDS) {
    const value = fields[field];
    if (typeof value !== "string") continue;
    if (findHumanQuoteAttributionLines(value, options).length > 0) {
      violated.push(field);
    }
  }
  return violated;
}

export function findHumanQuoteViolationsOnPatch(
  before: Readonly<Record<string, unknown>>,
  set: Partial<Record<WorkItemQuotedField, string | null | undefined>>,
  options?: WorkItemNoHumanQuotesOptions
): WorkItemQuotedField[] {
  const violated: WorkItemQuotedField[] = [];
  for (const field of WORK_ITEM_QUOTED_FIELDS) {
    const afterValue = set[field];
    if (afterValue === undefined || afterValue === null) continue;
    const beforeValue = before[field];
    const beforeCounts = multiset(
      findHumanQuoteAttributionLines(
        typeof beforeValue === "string" ? beforeValue : "",
        options
      )
    );
    const afterCounts = multiset(
      findHumanQuoteAttributionLines(afterValue, options)
    );
    for (const [line, count] of afterCounts) {
      if (count > (beforeCounts.get(line) ?? 0)) {
        violated.push(field);
        break;
      }
    }
  }
  return violated;
}
