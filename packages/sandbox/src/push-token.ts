// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/sandbox` push-token
 * Purpose: Give each sandbox call a 1-hour GH_TOKEN for the node's own repo (hub node-ai-push-token).
 * Scope: Asks the operator's POST /api/v1/vcs/push-token with the node AI's operator key (role developer); the operator mints from its App,
 *   narrowed to this repo and contents + pull_requests write. Caches the token. The node passes the result as `callEnv` to
 *   `createSandboxShellCapability`. Leaf: reads no env, imports no logger; the node passes values and an `onWarn` callback.
 * Invariants:
 *   - ONE_REPO_ONLY: the operator narrows every token to this node's repo and contents + pull_requests write.
 *   - WARN_NEVER_BLOCK: no key, or a failed mint, calls `onWarn` and returns any validated non-secret `fallbackRepo` as `{ GH_REPO }` (without `GH_TOKEN`), else `{}`; the call still runs and only git push fails.
 *   - CACHE_UNTIL_NEAR_EXPIRY: one mint serves every call until 20 minutes before expiry, longer than any call (15 min).
 *   - BACK_OFF_ON_FAILURE: after a failed mint, calls skip minting for 60 seconds and keep any unexpired cached token, else return any validated non-secret `fallbackRepo` (`{ GH_REPO }`).
 *   - TOKEN_NEVER_REPORTED: `onWarn` carries the adapter and error code only.
 *   - REPO_FROM_OPERATOR: on 200, GH_REPO is the operator-minted owner/repo when valid, falling back to a validated non-secret `fallbackRepo` (no `.` or `..` segments); never guessed.
 *   - EVENT_NAMES_HERE: the node's event registry repeats `SANDBOX_PUSH_TOKEN_EVENT` as this value; a parity test pins it.
 * Side-effects: IO (HTTPS to the operator)
 * Links: https://node-template.cognidao.org/knowledge/node-ai-push-token
 * @public
 */

/** The event name a node logs a failed or missing mint under. */
export const SANDBOX_PUSH_TOKEN_EVENT = "adapter.sandbox.push_token" as const;

// Longer than the longest sandbox call (15 min), so a token never expires mid-call.
const REFRESH_BEFORE_MS = 20 * 60_000;
const FAILURE_BACKOFF_MS = 60_000;
const MINT_TIMEOUT_MS = 15_000;

export type SandboxCallEnv = Readonly<Record<string, string>>;
type CallEnv = SandboxCallEnv;
type Minted = { token: string; expiresAt: string; repo?: string };
/** Valid GitHub `owner/repo` without `.` or `..` path traversal segments. */
export const SANDBOX_REPO_REF_RE = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._-]*\/(?!\.$)[A-Za-z0-9._-]+$/;
/** One mint attempt: a token, or the error code to log. */
type Mint = () => Promise<Minted | { errorCode: string }>;

export interface SandboxPushTokenConfig {
  /** The node AI's operator principal key (`NODE_AI_OPERATOR_KEY`); absent means no token. */
  readonly operatorKey?: string | undefined;
  /** The operator's origin (`COGNI_OPERATOR_URL`); absent means no token. */
  readonly operatorUrl?: string | undefined;
  readonly nodeSlug: string;
  /** Optional non-secret `owner/repo` fallback used as `{ GH_REPO }` (without `GH_TOKEN`) when minting fails or is unconfigured. */
  readonly fallbackRepo?: string | undefined;
  /** Called on a missing key or a failed mint. Carries the adapter name and an error code, never a token. */
  readonly onWarn: (report: { readonly adapter: string; readonly errorCode: string }) => void;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

/** Returns the per-call env provider for the sandbox: `{ GH_TOKEN, GH_REPO }` on mint (or `{ GH_TOKEN }` with no repo), else validated `{ GH_REPO }` without `GH_TOKEN`, else `{}`. */
export function createSandboxPushTokenEnv(config: SandboxPushTokenConfig): () => Promise<CallEnv> {
  const fetchImpl = config.fetch ?? fetch;
  const now = config.now ?? Date.now;
  const adapter = selectAdapter(config, fetchImpl);
  const fallbackEnv: CallEnv =
    config.fallbackRepo && SANDBOX_REPO_REF_RE.test(config.fallbackRepo) ? { GH_REPO: config.fallbackRepo } : {};
  let cached: { env: CallEnv; expiresAtMs: number } | null = null;
  let inFlight: Promise<CallEnv> | null = null;
  let failedAtMs = Number.NEGATIVE_INFINITY;
  let warnedUnset = false;

  const warn = (errorCode: string): CallEnv => {
    failedAtMs = now();
    config.onWarn({ adapter: adapter?.name ?? "none", errorCode });
    return stillValid();
  };
  // A failed refresh keeps handing out the cached token while it has not expired, else the non-secret fallbackRepo.
  const stillValid = (): CallEnv => (cached && cached.expiresAtMs > now() ? cached.env : fallbackEnv);

  const refresh = async (): Promise<CallEnv> => {
    if (!adapter) {
      if (warnedUnset) return fallbackEnv;
      warnedUnset = true;
      return warn("no_push_credential");
    }
    try {
      const result = await adapter.mint();
      if ("errorCode" in result) return warn(result.errorCode);
      const expiresAtMs = Date.parse(result.expiresAt);
      if (!Number.isFinite(expiresAtMs)) return warn("bad_expiry");
      const repo = result.repo ?? fallbackEnv.GH_REPO;
      const env: CallEnv = repo ? { GH_TOKEN: result.token, GH_REPO: repo } : { GH_TOKEN: result.token };
      cached = { env, expiresAtMs };
      return env;
    } catch {
      return warn("mint_failed");
    }
  };

  return async () => {
    if (cached && cached.expiresAtMs - now() > REFRESH_BEFORE_MS) {
      return cached.env;
    }
    if (now() - failedAtMs < FAILURE_BACKOFF_MS) return stillValid();
    inFlight ??= refresh().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };
}

function selectAdapter(
  config: SandboxPushTokenConfig,
  fetchImpl: typeof fetch
): { name: "operator"; mint: Mint } | null {
  if (!config.operatorKey || !config.operatorUrl) return null;
  return {
    name: "operator",
    mint: operatorMint(config.operatorUrl.replace(/\/+$/, ""), config.operatorKey, config.nodeSlug, fetchImpl),
  };
}

/** The operator mints from its App after checking this principal is a developer on this node. */
function operatorMint(operatorUrl: string, apiKey: string, nodeSlug: string, fetchImpl: typeof fetch): Mint {
  return async () => {
    const res = await fetchImpl(`${operatorUrl}/api/v1/vcs/push-token`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ nodeId: nodeSlug }),
      signal: AbortSignal.timeout(MINT_TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => ({}))) as Partial<Minted> & {
      errorCode?: string;
      owner?: string;
      repo?: string;
    };
    if (!res.ok || !body.token || !body.expiresAt) {
      return { errorCode: body.errorCode ?? `operator_${res.status}` };
    }
    const repo = body.owner && body.repo ? `${body.owner}/${body.repo}` : "";
    return { token: body.token, expiresAt: body.expiresAt, ...(SANDBOX_REPO_REF_RE.test(repo) ? { repo } : {}) };
  };
}
