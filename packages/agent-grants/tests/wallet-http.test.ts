// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it, vi } from "vitest";
import { WALLET_EVENTS, walletBindHttp, walletChallengeHttp } from "../src/wallet";

const actor = { userId: "user-1", via: "bearer" };
const input = { json: true as const, body: { message: "private-payload-message", signature: "private-payload-signature" } };

describe("wallet HTTP boundary", () => {
  it("returns a safe challenge event without its response payload", async () => {
    const result = await walletChallengeHttp(async () => ({ nonce: "secret", expiresAt: new Date(0), message: { domain: "node", uri: "https://node", chainId: 1, version: "1", nonce: "secret", statement: "sign", issuedAt: "now", expirationTime: "later" } }), actor);
    expect(result.status).toBe(200);
    expect(result.event).toEqual({ name: WALLET_EVENTS.challenge, ...actor, status: 200, outcome: "success" });
    expect(JSON.stringify(result.event)).not.toContain("secret");
  });
  it("returns one safe terminal event for every handled bind result", async () => {
    const cases = [
      ["invalid_signature", 401], ["invalid_nonce", 400], ["already_linked", 409],
      ["created", 200], ["already_bound", 200],
    ] as const;
    for (const [status, code] of cases) {
      const bind = vi.fn(async () => status === "invalid_signature" ? { status, error: "private error" } : { status, address: "0xwallet" });
      const result = await walletBindHttp(bind, actor, input, () => ({}));
      expect(result.status).toBe(code);
      expect(result.event).toMatchObject({ name: WALLET_EVENTS.bind, ...actor, status: code, outcome: code === 200 ? "success" : "error" });
      if (code !== 200) expect(result.event).toHaveProperty("errorCode", status);
      expect(JSON.stringify(result.event)).not.toMatch(/private-payload|private error|0xwallet/);
    }
  });
  it("handles malformed input and propagates unexpected failures", async () => {
    const bind = vi.fn(async () => { throw new Error("unexpected"); });
    expect((await walletBindHttp(bind, actor, { json: false }, () => ({}))).event).toMatchObject({ errorCode: "invalid_json", status: 400 });
    expect((await walletBindHttp(bind, actor, { json: true, body: {} }, () => ({}))).event).toMatchObject({ errorCode: "invalid_body", status: 400 });
    expect(bind).not.toHaveBeenCalled();
    await expect(walletBindHttp(bind, actor, input, () => ({}))).rejects.toThrow("unexpected");
    await expect(walletChallengeHttp(async () => { throw new Error("unexpected"); }, actor)).rejects.toThrow("unexpected");
  });
});
