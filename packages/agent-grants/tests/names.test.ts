// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
  agentNameKey,
  hasHiddenCharacters,
  isValidAgentName,
  isValidRequesterIdentity,
  isValidServicePrincipalName,
} from "../src";

describe("agent name key (same name to a person = same key)", () => {
  it("ignores case, spacing and compatibility look-alikes", () => {
    const key = agentNameKey("General assistant");
    expect(agentNameKey("  general   ASSISTANT ")).toBe(key);
    expect(agentNameKey("General\tassistant")).toBe(key);
    expect(agentNameKey("Ｇeneral assistant")).toBe(key); // fullwidth G
    expect(agentNameKey("Priority scorer")).not.toBe(key);
  });
  it("sees through hidden and direction characters", () => {
    expect(agentNameKey("General​ assistant")).toBe("general assistant");
    expect(agentNameKey("‮General assistant")).toBe("general assistant");
  });
  it("refuses a name that carries hidden or direction characters", () => {
    for (const bad of ["Gen​eral", "‮evil", "a\u0000b", "line break", "iso⁦late"]) expect(hasHiddenCharacters(bad), JSON.stringify(bad)).toBe(true);
    for (const ok of ["Helper bot", "Review agent 2", "Zoë's agent"]) expect(hasHiddenCharacters(ok), ok).toBe(false);
  });
});

describe("NAME_SAYS_WHO validation", () => {
  it("accepts conforming <github>-<for> names and rejects everything else", () => {
    for (const ok of ["alice-ops", "flock-leader-derek", "a-b", `${"a".repeat(23)}-${"b".repeat(24)}`]) {
      expect(isValidAgentName(ok), ok).toBe(true);
    }
    for (const bad of [
      "",
      "bot",
      "Helper bot",
      "Unnamed agent",
      "Alice-Ops",
      "alice--ops",
      "-alice-ops",
      "alice-ops-",
      "alice_ops",
      "alice\u200b-ops",
      `${"a".repeat(24)}-${"b".repeat(24)}`, // 49 chars
    ]) {
      expect(isValidAgentName(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it("accepts canonical service@host names including :port and IPv6 literals", () => {
    for (const ok of ["org-connect@node-template.cognidao.org", "svc_1.a@example.test:8443", "sync@[::1]:443"]) {
      expect(isValidServicePrincipalName(ok), ok).toBe(true);
    }
    for (const bad of ["Bad@host", "svc@HOST.TEST", "svc@host\u200b.test", `${"a".repeat(250)}@host.test`, "no-at-sign"]) {
      expect(isValidServicePrincipalName(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it("validates requester identities across principal classes", () => {
    expect(isValidRequesterIdentity({ kind: "external", name: "alice-ops", hasBinding: false })).toBe(true);
    expect(isValidRequesterIdentity({ kind: "external", name: "org-connect@node.cognidao.org", hasBinding: false })).toBe(true);
    expect(isValidRequesterIdentity({ kind: "external", name: "Helper bot", hasBinding: true })).toBe(false);
    expect(isValidRequesterIdentity({ kind: "external", name: null, hasBinding: true })).toBe(false);
    expect(isValidRequesterIdentity({ kind: "internal", name: "cli-developer", hasBinding: false })).toBe(true);
    expect(isValidRequesterIdentity({ kind: "internal", name: " ", hasBinding: false })).toBe(false);
    expect(isValidRequesterIdentity({ kind: "human", name: "Alice", hasBinding: false })).toBe(true);
    expect(isValidRequesterIdentity({ kind: "human", name: null, hasBinding: true })).toBe(true);
    expect(isValidRequesterIdentity({ kind: "human", name: null, hasBinding: false })).toBe(false);
    expect(isValidRequesterIdentity({ kind: "human", name: "Ali\u200bce", hasBinding: true })).toBe(false);
    expect(isValidRequesterIdentity({ kind: "org", name: "dao-org", hasBinding: true })).toBe(false);
    expect(isValidRequesterIdentity({ kind: "system", name: "cogni_system", hasBinding: false })).toBe(false);
    expect(isValidRequesterIdentity({ kind: "unclassified", name: "alice-ops", hasBinding: true })).toBe(false);
  });
});
