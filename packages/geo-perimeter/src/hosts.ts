// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/geo-perimeter/hosts`
 * Purpose: Pure hostname sanitization, untrusted forwarded-host defense, `APP_ALIAS_HOSTS` parsing, and dynamic alias host pairing.
 * Scope: Client/server safe; zero Node.js or IO imports.
 * Invariants:
 *   - CLOSED_REDIRECT_HOSTS: never echoes untrusted `X-Forwarded-Host` values when `allowedHosts` is given.
 *   - NO_HARDCODED_ENV_TABLES: derives pairs strictly from `baseUrl` and `aliasHosts`, handling `-test`/`-preview`/`-dev` dynamically.
 * Side-effects: none
 * @public
 */

import type { AliasHostPairs } from "./types";

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PORT_RE = /^[0-9]{1,5}$/;
const ALIAS_LABEL_RE = /^[a-z0-9]{1,32}$/;
const ENV_SUFFIX_RE = /-(test|preview|dev)$/;
const IPV4_LITERAL_RE = /^[0-9]{1,3}(?:\.[0-9]{1,3}){3}$/;
const NUMERIC_TLD_RE = /^[0-9]+$/;
const FORBIDDEN_HOST_CHAR_RE = /[\s/\\@?#]/;

function hasForbiddenHostChar(value: string): boolean {
  if (FORBIDDEN_HOST_CHAR_RE.test(value)) return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

const INTERNAL_BIND_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1"]);

function isValidDnsHostname(value: string): boolean {
  if (value.length === 0 || value.length > 253) return false;
  if (value.endsWith(".")) return false;
  const labels = value.split(".");
  for (const label of labels) {
    if (!DNS_LABEL_RE.test(label)) return false;
  }
  return true;
}

function isExternalDomainHost(value: string): boolean {
  if (INTERNAL_BIND_HOSTS.has(value)) return false;
  if (value.includes(":")) return false;
  if (IPV4_LITERAL_RE.test(value)) return false;
  const labels = value.split(".");
  if (labels.length < 2) return false;
  const tld = labels[labels.length - 1] ?? "";
  if (NUMERIC_TLD_RE.test(tld)) return false;
  return isValidDnsHostname(value);
}

/**
 * Sanitize a raw `Host` or `X-Forwarded-Host` value.
 * Returns null for malformed values, path/authority injection, invalid ports, or control characters.
 */
export function sanitizeHostname(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const first = raw.split(",")[0]?.trim().toLowerCase() ?? "";
  if (!first || hasForbiddenHostChar(first)) return null;

  let stripped = first;
  if (stripped.startsWith("[")) {
    const closeIdx = stripped.indexOf("]");
    if (closeIdx === -1) return null;
    const after = stripped.slice(closeIdx + 1);
    if (after.length > 0) {
      if (!after.startsWith(":") || !PORT_RE.test(after.slice(1))) return null;
    }
    stripped = stripped.slice(1, closeIdx);
  } else {
    const colonIdx = stripped.indexOf(":");
    if (colonIdx !== -1) {
      if (stripped.indexOf(":", colonIdx + 1) !== -1) {
        // Bare IPv6 literal (without brackets) is only accepted if exact internal loopback.
        return INTERNAL_BIND_HOSTS.has(stripped) ? stripped : null;
      }
      const port = stripped.slice(colonIdx + 1);
      if (!PORT_RE.test(port)) return null;
      stripped = stripped.slice(0, colonIdx);
    }
  }

  if (!stripped) return null;
  if (INTERNAL_BIND_HOSTS.has(stripped)) return stripped;
  return isValidDnsHostname(stripped) ? stripped : null;
}

function normalizeAllowedHostSet(
  allowedHosts: ReadonlySet<string> | readonly string[] | undefined,
): ReadonlySet<string> | null {
  if (!allowedHosts) return null;
  const out = new Set<string>();
  for (const entry of allowedHosts) {
    const clean = sanitizeHostname(entry);
    if (clean && !INTERNAL_BIND_HOSTS.has(clean)) {
      out.add(clean);
    }
  }
  return out;
}

/**
 * Resolve the request hostname safely.
 * Prefers a non-internal `Host` header. Falls back to `X-Forwarded-Host` only when
 * `allowedHosts` is omitted or explicitly contains the sanitized forwarded host.
 */
export function resolveRequestHostname(
  hostHeader: string | null | undefined,
  forwardedHostHeader?: string | null | undefined,
  options?: {
    readonly allowedHosts?: ReadonlySet<string> | readonly string[] | undefined;
  },
): string | null {
  const primary = sanitizeHostname(hostHeader);
  if (primary && !INTERNAL_BIND_HOSTS.has(primary)) return primary;

  const forwarded = sanitizeHostname(forwardedHostHeader);
  if (forwarded && !INTERNAL_BIND_HOSTS.has(forwarded)) {
    const allowed = normalizeAllowedHostSet(options?.allowedHosts);
    if (allowed === null || allowed.has(forwarded)) {
      return forwarded;
    }
  }
  return primary;
}

function parseHostnameList(raw: readonly string[] | string | undefined): readonly string[] {
  if (!raw) return [];
  const parts = typeof raw === "string" ? raw.split(",") : raw;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const clean = sanitizeHostname(part);
    if (!clean || !isExternalDomainHost(clean)) continue;
    if (seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/**
 * Parse a comma-separated `APP_ALIAS_HOSTS` env string into lowercase, trimmed,
 * deduplicated, validated DNS hostnames. Rejects internal bind hosts and raw IPs.
 */
export function parseAppAliasHosts(raw: string | undefined): readonly string[] {
  return parseHostnameList(raw);
}

function extractPrimaryHost(baseUrl: string | undefined): string | null {
  if (!baseUrl) return null;
  const trimmed = baseUrl.trim();
  if (!trimmed) return null;
  let candidate = trimmed;
  if (trimmed.includes("://")) {
    try {
      candidate = new URL(trimmed).hostname;
    } catch {
      return null;
    }
  }
  const clean = sanitizeHostname(candidate);
  if (!clean || !isExternalDomainHost(clean)) return null;
  return clean;
}

function splitHost(hostname: string): { readonly first: string; readonly zone: string } {
  const dot = hostname.indexOf(".");
  if (dot === -1) return { first: hostname, zone: "" };
  return { first: hostname.slice(0, dot), zone: hostname.slice(dot + 1) };
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchAliasForLabel(
  primaryHost: string,
  aliasHosts: readonly string[],
  rawLabel: string,
): string | null {
  const label = rawLabel.trim().toLowerCase();
  if (!ALIAS_LABEL_RE.test(label)) return null;

  const { first: pFirst, zone: pZone } = splitHost(primaryHost);
  const envMatch = ENV_SUFFIX_RE.exec(pFirst);
  const envSuffix = envMatch ? envMatch[0] : "";
  const baseSlug = envSuffix ? pFirst.slice(0, -envSuffix.length) : pFirst;
  const exactTarget = pZone ? `${baseSlug}-${label}${envSuffix}.${pZone}` : "";

  if (exactTarget && aliasHosts.includes(exactTarget)) {
    return exactTarget;
  }

  const labelBoundaryRe = new RegExp(`(?:^|-)${escapeRegExp(label)}(?:$|-)`);
  let crossZoneMatch: string | null = null;
  for (const candidate of aliasHosts) {
    const { first, zone } = splitHost(candidate);
    if (!labelBoundaryRe.test(first)) continue;
    const candidateEnvSuffix = ENV_SUFFIX_RE.exec(first)?.[0] ?? "";
    if (candidateEnvSuffix !== envSuffix) continue;
    if (zone === pZone) return candidate;
    if (crossZoneMatch === null) crossZoneMatch = candidate;
  }
  return crossZoneMatch;
}

/**
 * Derive closed `primary <-> alias` redirect pairs strictly from operator-injected
 * `APP_BASE_URL` and `APP_ALIAS_HOSTS`. Zero hardcoded environment tables.
 *
 * When `aliasLabel` is supplied (e.g. `"us"`), matches the alias whose first DNS label
 * carries `-<aliasLabel>`, preserving `-test`, `-preview`, or `-dev` suffixes automatically.
 * Fails closed to empty maps if no alias matches `aliasLabel`.
 */
export function createAliasHostPairs(input: {
  readonly baseUrl?: string | undefined;
  readonly aliasHosts?: readonly string[] | string | undefined;
  readonly aliasLabel?: string | undefined;
}): AliasHostPairs {
  const primaryHost = extractPrimaryHost(input.baseUrl);
  const parsedAliases = parseHostnameList(input.aliasHosts).filter((h) => h !== primaryHost);

  if (!primaryHost || parsedAliases.length === 0) {
    return {
      primaryHost,
      aliasHosts: parsedAliases,
      primaryToAlias: {},
      aliasToPrimary: {},
    };
  }

  if (input.aliasLabel !== undefined && input.aliasLabel.trim().length > 0) {
    const matched = matchAliasForLabel(primaryHost, parsedAliases, input.aliasLabel);
    if (!matched) {
      return {
        primaryHost,
        aliasHosts: parsedAliases,
        primaryToAlias: {},
        aliasToPrimary: {},
      };
    }
    return {
      primaryHost,
      aliasHosts: parsedAliases,
      primaryToAlias: { [primaryHost]: matched },
      aliasToPrimary: { [matched]: primaryHost },
    };
  }

  const firstAlias = parsedAliases[0] as string;
  const aliasToPrimary: Record<string, string> = {};
  for (const alias of parsedAliases) {
    aliasToPrimary[alias] = primaryHost;
  }
  return {
    primaryHost,
    aliasHosts: parsedAliases,
    primaryToAlias: { [primaryHost]: firstAlias },
    aliasToPrimary,
  };
}
