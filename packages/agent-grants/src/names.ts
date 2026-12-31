// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/agent-grants/names`
 * Purpose: One key for "the same name" so an outside agent cannot register a name that looks like this node's AI (or another agent)
 *   on the screen where an admin says yes.
 * Scope: Pure string functions. No I/O.
 * Invariants:
 *   - NAME_KEY: NFKC-normalized, hidden and direction characters removed, whitespace collapsed, lower-cased. Two names that look
 *     the same to a person have the same key.
 *   - A name that carries hidden or direction characters is refused, never cleaned and stored.
 * Side-effects: none
 * @public
 */

/** Control, format (zero-width, direction marks and overrides, isolates), and line or paragraph separators. */
const HIDDEN = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const HIDDEN_ALL = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;

export const AGENT_NAME_MIN_LENGTH = 3;
export const AGENT_NAME_MAX_LENGTH = 48;
/** External registered agent name (`NAME_SAYS_WHO`): `<github>-<for>`, lowercase ASCII letters/digits/hyphens, at least two segments. */
export const AGENT_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)+$/;
export const SERVICE_PRINCIPAL_NAME_MAX_LENGTH = 256;
/** Enrolled cross-node service principal name (`service-auth.ts`: `SERVICE_SLUG` + `@` + lowercased `new URL(issuer).host`). */
export const SERVICE_PRINCIPAL_NAME_PATTERN =
  /^[a-z0-9][a-z0-9._-]{0,63}@(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::[0-9]{1,5})?$/;

export interface RequesterIdentity {
  readonly kind: "internal" | "external" | "human" | "org" | "system" | "unclassified";
  readonly name: string | null;
  readonly hasBinding: boolean;
}

export function hasHiddenCharacters(name: string): boolean {
  return HIDDEN.test(name.normalize("NFKC"));
}

/** True when `name` satisfies the external registered agent rule (`<github>-<for>`, 3–48 chars, no hidden chars). */
export function isValidAgentName(name: string): boolean {
  return (
    name.length >= AGENT_NAME_MIN_LENGTH &&
    name.length <= AGENT_NAME_MAX_LENGTH &&
    !hasHiddenCharacters(name) &&
    AGENT_NAME_PATTERN.test(name)
  );
}

/** True when `name` matches an enrolled cross-node service principal (`service@host`, max 256 chars, no hidden chars). */
export function isValidServicePrincipalName(name: string): boolean {
  return (
    name.length <= SERVICE_PRINCIPAL_NAME_MAX_LENGTH &&
    !hasHiddenCharacters(name) &&
    SERVICE_PRINCIPAL_NAME_PATTERN.test(name)
  );
}

/**
 * True when an authenticated caller has a truthful, conforming identity for `POST /api/v1/agent/access-requests` (`NAME_SAYS_WHO`).
 * Rejects `org`, `system`, `unclassified`, invalid external names, hidden chars (even on bound humans), and nameless unbound humans.
 */
export function isValidRequesterIdentity(identity: RequesterIdentity): boolean {
  if (identity.kind === "external") {
    return (
      typeof identity.name === "string" &&
      (isValidAgentName(identity.name) || isValidServicePrincipalName(identity.name))
    );
  }
  if (identity.kind === "internal") {
    return (
      typeof identity.name === "string" &&
      identity.name.trim().length > 0 &&
      !hasHiddenCharacters(identity.name)
    );
  }
  if (identity.kind === "human") {
    if (typeof identity.name === "string" && identity.name.trim().length > 0) {
      return !hasHiddenCharacters(identity.name);
    }
    return identity.hasBinding;
  }
  return false;
}

/** The comparison key. Case, spacing and look-alike (compatibility) forms do not make a new name. */
export function agentNameKey(name: string): string {
  return name
    .normalize("NFKC")
    .replace(/\s+/gu, " ") // tabs, newlines and separators are spaces, not nothing
    .replace(HIDDEN_ALL, "")
    .trim()
    .toLowerCase();
}
