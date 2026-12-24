// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/knowledge-store/domain/gates/no-human-quotes`
 * Purpose: Rejects verbatim human chat quotes and authority stamps at knowledge write boundaries (`NO_HUMAN_QUOTES`).
 * Scope: Pure deterministic check across `title`, `useWhen`, and `content` (skips `entryType === "html"`, fenced code, and inline code). Zero I/O or external package dependencies.
 * Invariants:
 *   - NO_HUMAN_QUOTES: durable knowledge holds mechanisms, evidence, and invariants — requester provenance belongs in commit history.
 *   - PARITY_WITH_METRICS_V2: mirrors `humanQuoteAttributionLines` from `@cogni-dao/metrics` (`no-inline-history-rules@2`); golden fixtures pin both copies identically.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-write-contract, https://node-template.cognidao.org/knowledge/inline-history-kpis
 * @public
 */

import type {
  GateError,
  GateResult,
  KnowledgeGate,
  KnowledgeWriteCandidate,
} from "./types.js";

export const HUMAN_QUOTE_FORBIDDEN_CODE = "human_quote_forbidden" as const;
export const HUMAN_QUOTE_FORBIDDEN_MESSAGE =
  "Human chat quotes and authority stamps are forbidden in durable knowledge. Distill mechanism, evidence, and invariants; put requester provenance in commit history.";

export interface NoHumanQuotesOptions {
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
  options?: NoHumanQuotesOptions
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

export function createNoHumanQuotesGate(
  options?: NoHumanQuotesOptions
): KnowledgeGate {
  return {
    name: "no_human_quotes",
    tier: "v0",
    async check(candidate: KnowledgeWriteCandidate): Promise<GateResult> {
      if (candidate.entryType === "html") {
        return { ok: true, candidate };
      }
      const errors: GateError[] = [];
      for (const [field, value] of [
        ["title", candidate.title],
        ["useWhen", candidate.useWhen],
        ["content", candidate.content],
      ] as const) {
        if (value === undefined) continue;
        if (findHumanQuoteAttributionLines(value, options).length > 0) {
          errors.push({
            gate: "no_human_quotes",
            field,
            code: HUMAN_QUOTE_FORBIDDEN_CODE,
            message: HUMAN_QUOTE_FORBIDDEN_MESSAGE,
          });
        }
      }
      if (errors.length > 0) {
        return { ok: false, errors };
      }
      return { ok: true, candidate };
    },
  };
}

export const noHumanQuotesGate: KnowledgeGate = createNoHumanQuotesGate();
