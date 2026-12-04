// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/knowledge-base-ui/orgs`
 * Purpose: The org account pages (task.0181, `org-account-lifecycle`), every page a table of rows (name, badge, one number, one action) and no top-level tab:
 *   `YourOrgs` (account menu: Personal, then each org; a click switches the ONE active scope; only when the person holds a role), `ActiveScopeChip` (the composer's chip while an org scope is active),
 *   `useActiveScope` (the scope itself), `OrgAccountPage` (who spends, grant or remove `org:spend`, Fund, history),
 *   `OrgConnectionsPage` (the org's governance page: Connect by origin, Disconnect) and `AdminOrgAccounts` (`/admin`: Suspend and Restore with a reason).
 * Scope: Presentation over fetch. The node passes its endpoints, links and money formatter; the package decides nothing about authority (the routes do).
 * Invariants:
 *   - MINIMAL_TEXT: a row is a name, a badge, one number and one action; no subtitles, no sentences. A reason a person typed is the only free text shown.
 *   - NOTHING_FOR_NO_ROLE: `YourOrgs` and `ActiveScopeChip` render nothing while loading, on any failure and when the person has no org.
 *   - ONE_ACTIVE_SCOPE: Personal (the default) or one org, kept in localStorage per node origin. A stored org that is removed, suspended or unreadable is Personal. The server stays the authority: the chat
 *     sends the active org's billing account id as `billTo` and `resolveBillTo` decides.
 *   - ONE_CLICK_ONE_ACT: a click is one request; the row's button is disabled while it runs and the list is read again after.
 *   - NO_TOKEN_OR_ID_TEXT: the text carries names, wallets as short addresses, and the badge words only.
 * Side-effects: IO (fetch to the node's routes)
 * Links: https://node-template.cognidao.org/knowledge/org-account-lifecycle
 * @public
 */

"use client";

import type { AdminOrgRow, MyOrgRow, OrgAccountView, OrgEventRow, OrgPersonRow } from "@cogni/agent-grants/org-accounts";
import { Check, X } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { cn } from "./cn.js";
import { Button } from "./ui/button.js";
import { Input } from "./ui/input.js";
import { Skeleton } from "./ui/skeleton.js";

export type { AdminOrgRow, MyOrgRow, OrgAccountView, OrgEventRow, OrgPersonRow };

/** One connection of the org to another node, as the governance page lists it. */
export interface OrgConnectionRow {
  readonly origin: string;
  readonly name: string;
  readonly status: "connected" | "disconnected" | "suspended" | "unreachable";
  readonly reason: string | null;
}

const defaultBalance = (credits: number): string => credits.toLocaleString();

const short = (who: string): string => (/^0x[0-9a-f]{40}$/i.test(who) ? `${who.slice(0, 6)}…${who.slice(-4)}` : who);

const BADGE = "rounded border border-foreground/40 px-1 text-xs";

function Badge({ children, tone }: { children: ReactNode; tone?: "bad" }) {
  return <span className={cn(BADGE, tone === "bad" && "border-destructive text-destructive")}>{children}</span>;
}

const statusTone = (status: string) => (status === "suspended" || status === "unreachable" ? ("bad" as const) : undefined);

type Loaded<T> = { readonly status: "loading" } | { readonly status: "failed"; readonly code: number } | { readonly status: "ready"; readonly data: T };

/** One GET shared by every component that asks for the same URL inside `staleMs`, so the account menu and the composer make ONE request per freshness window, not one per mount. */
const shared = new Map<string, { at: number; read: Promise<{ ok: boolean; status: number; body: unknown }> }>();

/** Forget every shared read and the stored active scope (sign-out, or a test): both belong to the person who is leaving. */
export function clearOrgsCache(): void {
  shared.clear();
  setActiveScope(null);
}

function read(url: string, staleMs: number): Promise<{ ok: boolean; status: number; body: unknown }> {
  const hit = staleMs > 0 ? shared.get(url) : undefined;
  if (hit && Date.now() - hit.at < staleMs) return hit.read;
  const pending = fetch(url, { credentials: "same-origin", cache: "no-store" }).then(async (res) => ({ ok: res.ok, status: res.status, body: res.ok ? ((await res.json()) as unknown) : null }));
  if (staleMs > 0) {
    shared.set(url, { at: Date.now(), read: pending });
    // A failed read is never shared: the next mount asks again.
    pending.then((r) => r.ok || shared.delete(url), () => shared.delete(url));
  }
  return pending;
}

/** One GET, read again on demand (`reload` always asks the server). With `staleMs`, a mount reuses a read that fresh. A non-2xx answer or a network failure is `failed` with the status (0 for the network). */
function useGet<T>(url: string, staleMs = 0): { state: Loaded<T>; reload: () => Promise<void> } {
  const [state, setState] = useState<Loaded<T>>({ status: "loading" });
  const alive = useRef(true);
  const seq = useRef(0);
  const load = useCallback(
    async (freshFor: number) => {
      const mine = ++seq.current;
      try {
        const res = await read(url, freshFor);
        if (!alive.current || mine !== seq.current) return;
        setState(res.ok && res.body ? { status: "ready", data: res.body as T } : { status: "failed", code: res.status });
      } catch {
        if (alive.current && mine === seq.current) setState({ status: "failed", code: 0 });
      }
    },
    [url]
  );
  const reload = useCallback(() => load(0), [load]);
  useEffect(() => {
    alive.current = true;
    void load(staleMs);
    return () => {
      alive.current = false;
    };
  }, [load, staleMs]);
  return { state, reload };
}

/** One write. Resolves the status; never throws. */
type OrgStatus = MyOrgRow["status"];

/** Like `send`, and also the `status` field of a JSON answer when it carries a known one (the server's word, not the page's guess). */
async function sendRead(url: string, body: unknown): Promise<{ code: number; status: OrgStatus | null }> {
  try {
    const res = await fetch(url, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    let status: OrgStatus | null = null;
    try {
      const answer = (await res.json()) as { status?: unknown };
      if (answer.status === "connected" || answer.status === "disconnected" || answer.status === "suspended") status = answer.status;
    } catch {
      /* no JSON body: the caller falls back to what it asked for */
    }
    return { code: res.status, status };
  } catch {
    return { code: 0, status: null };
  }
}

async function send(url: string, method: "POST" | "DELETE", body: unknown): Promise<number> {
  try {
    const res = await fetch(url, { method, credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return res.status;
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * "My orgs", keyset-paged by origin: the first page is the shared read (the account menu and the composer make one request between them); `more` appends the next page. A first page with no org
 * but a cursor (candidates that held no role) keeps loading until it finds one or runs out, so the menu never hides orgs behind an empty first page. With `seek`, it also keeps loading until
 * that org is listed or the pages run out, so a stored scope on a later page is found before it is judged stale.
 */
function useMyOrgs(endpoint: string, seek: string | null = null) {
  const { state } = useGet<{ orgs: MyOrgRow[]; next?: string | null }>(endpoint, MINE_STALE_MS);
  const [extra, setExtra] = useState<MyOrgRow[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // A page that could not be read leaves the list half-read: it is not `complete`.
  const [broken, setBroken] = useState(false);
  // The read the cursor and pages above belong to: until it is this read, `next` is not yet its cursor and the list is not `complete`.
  const [synced, setSynced] = useState<unknown>(null);
  useEffect(() => {
    if (state.status !== "ready") return;
    setExtra([]);
    setBroken(false);
    setNext(state.data.next ?? null);
    setSynced(state);
  }, [state]);
  const more = useCallback(async () => {
    if (!next || busy) return;
    setBusy(true);
    try {
      const res = await fetch(`${endpoint}?after=${encodeURIComponent(next)}`, { credentials: "same-origin", cache: "no-store" });
      if (!res.ok) throw new Error("page");
      const page = (await res.json()) as { orgs: MyOrgRow[]; next?: string | null };
      setExtra((current) => [...current, ...page.orgs]);
      setNext(page.next ?? null);
    } catch {
      setBroken(true);
      setNext(null);
    }
    setBusy(false);
  }, [endpoint, next, busy]);
  // An answer without an org list is no list.
  const orgs = state.status === "ready" && Array.isArray(state.data.orgs) ? [...state.data.orgs, ...extra] : [];
  const needsPage = orgs.length === 0 || (seek !== null && !orgs.some((o) => o.orgUserId === seek));
  useEffect(() => {
    if (state.status === "ready" && next && needsPage) void more();
  }, [state.status, next, needsPage, more]);
  return { ready: state.status === "ready", failed: state.status === "failed", complete: state.status === "ready" && synced === state && !next && !busy && !broken, orgs, next, busy, more };
}

/** The account menu and the composer share one read of "my orgs" for this long. */
const MINE_STALE_MS = 30_000;

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// The active scope: ONE per browser and node origin, Personal or one org. A client choice only: the chat sends the org's billing account id as `billTo` and the server (`resolveBillTo`) decides.

const scopeListeners = new Set<() => void>();

/** One key per node origin, so two nodes on one browser never share a scope. */
const scopeKey = (): string => `cogni.activeScope:${window.location.origin}`;

function readScope(): string | null {
  try {
    return window.localStorage.getItem(scopeKey()) || null;
  } catch {
    return null;
  }
}

/** Switch the active scope: an org's `orgUserId`, or `null` for Personal. Every mounted scope view follows. */
export function setActiveScope(orgUserId: string | null): void {
  try {
    if (orgUserId) window.localStorage.setItem(scopeKey(), orgUserId);
    else window.localStorage.removeItem(scopeKey());
  } catch {
    /* storage is blocked: the choice cannot persist, and the person stays in Personal */
  }
  for (const listener of scopeListeners) listener();
}

function subscribeScope(listener: () => void): () => void {
  scopeListeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    scopeListeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

export interface ActiveScope {
  /** The org being paid from, or `null` for Personal (the default). */
  readonly org: MyOrgRow | null;
  /** Every org the person may switch to (the pages read so far). */
  readonly orgs: readonly MyOrgRow[];
  /** Switch to an org by `orgUserId`, or back to Personal with `null`. */
  readonly select: (orgUserId: string | null) => void;
  readonly next: string | null;
  readonly busy: boolean;
  readonly more: () => Promise<void>;
}

/**
 * The active scope. A stored org that the list no longer carries (removed), that is suspended, or that cannot be read is Personal. A stored org the list does not carry at all is forgotten once
 * every page has been read, never on a failed or half-read list.
 */
export function useActiveScope(endpoint: string): ActiveScope {
  const stored = useSyncExternalStore(subscribeScope, readScope, () => null);
  const mine = useMyOrgs(endpoint, stored);
  const found = stored ? (mine.orgs.find((o) => o.orgUserId === stored) ?? null) : null;
  useEffect(() => {
    if (stored && mine.complete && !found) setActiveScope(null);
  }, [stored, mine.complete, found]);
  return { org: found && found.status !== "suspended" ? found : null, orgs: mine.orgs, select: setActiveScope, next: mine.next, busy: mine.busy, more: mine.more };
}

const ROW_CLASS = "flex items-center justify-between gap-3 rounded px-2 py-1.5 text-sm hover:bg-accent";

export interface ScopeRowProps {
  /** This row is the active scope. */
  readonly active: boolean;
  /** A suspended org cannot be switched to. */
  readonly disabled?: boolean;
  readonly onSelect: () => void;
  readonly className?: string;
  readonly children: ReactNode;
}

/** The default row: a radio-like menu item button. The account menu passes its own item wrapper, so keyboard focus and roving behave like Profile and Sign out. */
function DefaultScopeRow({ active, disabled, onSelect, className, children }: ScopeRowProps) {
  return (
    <button type="button" role="menuitemradio" aria-checked={active} disabled={disabled} onClick={onSelect} className={cn(className, "w-full text-left", disabled && "opacity-50")}>
      {children}
    </button>
  );
}

export interface YourOrgsProps {
  /** `GET /api/v1/orgs`. */
  readonly endpoint: string;
  /** The host's own menu item for a row (default: a button). It receives the row's classes in `className`. */
  readonly Row?: (props: ScopeRowProps) => ReactNode;
  readonly formatBalance?: (credits: number) => string;
  readonly className?: string;
}

/**
 * Account menu, the scope switcher: Personal first, then each org as name · role badge · balance; a click switches the active scope and the active row shows a check.
 * Nothing at all while loading, on any failure and when the person holds no org.
 */
export function YourOrgs({ endpoint, Row, formatBalance = defaultBalance, className }: YourOrgsProps) {
  const scope = useActiveScope(endpoint);
  if (scope.orgs.length === 0) return null;
  const Item = Row ?? DefaultScopeRow;
  const check = (active: boolean) => <Check aria-hidden className={cn("size-4 shrink-0", !active && "invisible")} />;
  return (
    <div role="group" aria-label="Account" className={className}>
      <Item active={scope.org === null} onSelect={() => scope.select(null)} className={ROW_CLASS}>
        <span className="min-w-0 max-w-full truncate">Personal</span>
        {check(scope.org === null)}
      </Item>
      {scope.orgs.map((org) => {
        const active = scope.org?.orgUserId === org.orgUserId;
        return (
          <Item key={org.orgUserId} active={active} disabled={org.status === "suspended"} onSelect={() => scope.select(org.orgUserId)} className={ROW_CLASS}>
            <span className="min-w-0 max-w-full truncate">{org.name}</span>
            <span className="flex shrink-0 items-center gap-2">
              <Badge>{org.role}</Badge>
              {org.status === "suspended" && <Badge tone="bad">suspended</Badge>}
              <span className="tabular-nums text-muted-foreground">{formatBalance(org.balance)}</span>
              {check(active)}
            </span>
          </Item>
        );
      })}
      {scope.next && (
        <Button variant="ghost" size="sm" className="w-full" disabled={scope.busy} onClick={() => void scope.more()}>
          More
        </Button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------

export interface ActiveScopeChipProps {
  /** `GET /api/v1/orgs`. */
  readonly endpoint: string;
  /** Where the org's page is. */
  readonly href: (org: MyOrgRow) => string;
  /** The node's link component (default `<a>`). */
  readonly LinkComponent?: (props: { href: string; className?: string; children: ReactNode }) => ReactNode;
  readonly formatBalance?: (credits: number) => string;
  readonly className?: string;
}

function DefaultLink({ href, className, children }: { href: string; className?: string; children: ReactNode }) {
  return (
    <a href={href} className={className}>
      {children}
    </a>
  );
}

/** The composer's one chip while an org scope is active: the org's name (opens its page), its balance, and × back to Personal. Nothing in Personal. */
export function ActiveScopeChip({ endpoint, href, LinkComponent, formatBalance = defaultBalance, className }: ActiveScopeChipProps) {
  const { org, select } = useActiveScope(endpoint);
  if (!org) return null;
  const Link = LinkComponent ?? DefaultLink;
  return (
    <span className={cn("inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full border border-border px-2 py-0.5 text-sm", className)}>
      <Link href={href(org)} className="min-w-0 truncate hover:underline">
        {org.name}
      </Link>
      <span className="shrink-0 tabular-nums text-muted-foreground">{formatBalance(org.balance)}</span>
      <button type="button" aria-label="Back to Personal" className="shrink-0 rounded text-muted-foreground hover:text-foreground" onClick={() => select(null)}>
        <X aria-hidden className="size-3.5" />
      </button>
    </span>
  );
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------

export interface OrgAccountPageProps {
  /** `GET /api/v1/orgs/{orgId}` for this org. */
  readonly orgEndpoint: string;
  /** `/api/v1/orgs/{orgId}/spend` for this org (POST grants, DELETE removes). */
  readonly spendEndpoint: string;
  /** Billing's top-up link for THIS org account, given its billing account id. Absent = no Fund action. Fund shows only for an `org:admin` viewer whose view carries `billingAccountId`. */
  readonly fundHref?: (billingAccountId: string) => string;
  readonly formatBalance?: (credits: number) => string;
  readonly className?: string;
}

const ACT_WORDS: Readonly<Record<string, string>> = {
  "org.connected": "connected",
  "org.admins_changed": "admins changed",
  "org.services_changed": "services changed",
  "org.disconnected": "disconnected",
  "org.spend_granted": "spend granted",
  "org.spend_claimed": "spend claimed",
  "org.spend_removed": "spend removed",
  "org.suspended": "suspended",
  "org.restored": "restored",
  "org.funded": "funded",
};

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** The org account page: who acts and spends here (grant or remove `org:spend`), Fund, and the history. A person with no role sees nothing (the route's one 404). */
export function OrgAccountPage({ orgEndpoint, spendEndpoint, fundHref, formatBalance = defaultBalance, className }: OrgAccountPageProps) {
  const { state, reload } = useGet<{ org: OrgAccountView }>(orgEndpoint);
  const [wallet, setWallet] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The people and the history are paged (a complete view never truncates): More appends the next page to what the first read returned.
  const [morePeople, setMorePeople] = useState<OrgPersonRow[]>([]);
  const [peopleNext, setPeopleNext] = useState<string | null>(null);
  const [moreHistory, setMoreHistory] = useState<OrgEventRow[]>([]);
  const [historyNext, setHistoryNext] = useState<string | null>(null);
  useEffect(() => {
    if (state.status !== "ready") return;
    setMorePeople([]);
    setMoreHistory([]);
    setPeopleNext(state.data.org.peopleNext);
    setHistoryNext(state.data.org.historyNext);
  }, [state]);

  const more = async (list: "people" | "history") => {
    const query = list === "history" ? `historyBefore=${encodeURIComponent(historyNext ?? "")}` : `peopleAfter=${encodeURIComponent(peopleNext ?? "")}`;
    setBusy("more");
    setError(null);
    try {
      const res = await fetch(`${orgEndpoint}?${query}`, { credentials: "same-origin", cache: "no-store" });
      if (!res.ok) throw new Error("page");
      const page = ((await res.json()) as { org: OrgAccountView }).org;
      if (list === "history") {
        setMoreHistory((current) => [...current, ...page.history]);
        setHistoryNext(page.historyNext);
      } else {
        setMorePeople((current) => [...current, ...page.people]);
        setPeopleNext(page.peopleNext);
      }
    } catch {
      setError("Couldn't load more. Try again.");
    }
    setBusy(null);
  };

  const act = async (key: string, method: "POST" | "DELETE", address: string) => {
    setBusy(key);
    setError(null);
    const status = await send(spendEndpoint, method, { wallet: address });
    setBusy(null);
    if (status >= 200 && status < 300) {
      if (method === "POST") setWallet("");
      await reload();
    } else setError(status === 400 ? "Not a wallet address." : "Couldn't save. Try again.");
  };

  if (state.status === "loading") return <Skeleton className="h-24 w-full" />;
  if (state.status === "failed") return state.code === 404 ? null : <p className="text-destructive text-sm" role="alert">Can't load. Try again.</p>;
  const org = state.data.org;
  return (
    <section aria-label={org.name} className={className}>
      <header className="flex flex-wrap items-center justify-between gap-3 border-border border-b pb-3">
        <div className="flex items-center gap-2">
          <h1 className="font-semibold text-lg">{org.name}</h1>
          <Badge>{org.role}</Badge>
          {org.status !== "connected" && <Badge tone={statusTone(org.status)}>{org.status}</Badge>}
          {org.adminLapsed && <Badge tone="bad">admin lapsed</Badge>}
        </div>
        <div className="flex items-center gap-3">
          <span className="tabular-nums">{formatBalance(org.balance)}</span>
          {fundHref && org.role === "admin" && org.billingAccountId ? (
            <Button asChild size="sm">
              <a href={fundHref(org.billingAccountId)}>Fund</a>
            </Button>
          ) : null}
        </div>
      </header>
      {org.status === "suspended" && org.suspendReason && <p className="py-2 text-destructive text-sm">{org.suspendReason}</p>}
      {error && <p className="py-2 text-destructive text-sm" role="alert">{error}</p>}

      {org.canManage && (
        <>
          <div className="overflow-x-auto">
          <table className="mt-4 w-full text-left text-sm">
            <tbody className="divide-y divide-border">
              {[...org.people, ...morePeople].map((p) => (
                <tr key={`${p.kind}:${p.who}:${p.role}:${p.held}`}>
                  <td className="py-2 pr-3 font-mono">{short(p.who)}</td>
                  <td className="py-2 pr-3">
                    <Badge>{p.role}</Badge> {p.held && <Badge>waiting</Badge>}
                  </td>
                  <td className="py-2 text-right">
                    {p.removable && (
                      <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => void act(`rm:${p.who}`, "DELETE", p.who)}>
                        Remove
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
              <tr>
                <td className="py-2 pr-3" colSpan={2}>
                  <Input
                    className="min-w-0 font-mono"
                    placeholder="0x…"
                    aria-label="Wallet"
                    value={wallet}
                    onChange={(event) => setWallet(event.target.value.trim())}
                  />
                </td>
                <td className="py-2 text-right">
                  <Button size="sm" disabled={busy !== null || wallet === ""} onClick={() => void act("grant", "POST", wallet)}>
                    Grant spend
                  </Button>
                </td>
              </tr>
            </tbody>
          </table>
          </div>
          {peopleNext !== null && (
            <div className="pt-1 text-right">
              <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => void more("people")}>
                More
              </Button>
            </div>
          )}

          <div className="overflow-x-auto">
          <table className="mt-6 w-full text-left text-sm" aria-label="History">
            <tbody className="divide-y divide-border">
              {[...org.history, ...moreHistory].map((e, i) => (
                <tr key={`${e.at}:${i}`}>
                  <td className="py-1.5 pr-3">
                    {ACT_WORDS[e.act] ?? e.act}
                    {e.reason ? <span className="text-muted-foreground"> · {e.reason}</span> : null}
                  </td>
                  <td className="py-1.5 pr-3 font-mono text-muted-foreground">{short(e.actor)}</td>
                  <td className="whitespace-nowrap py-1.5 text-right text-muted-foreground">{when(e.at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
          {historyNext !== null && (
            <div className="pt-1 text-right">
              <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => void more("history")}>
                More
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------

export interface OrgConnectionsPageProps {
  /** `/api/v1/admin/org-connections` (GET lists, POST connects, DELETE disconnects). */
  readonly endpoint: string;
  readonly className?: string;
}

/** The org's own governance page: its accounts on other nodes, node · status · Disconnect, and Connect for an origin. */
export function OrgConnectionsPage({ endpoint, className }: OrgConnectionsPageProps) {
  const { state, reload } = useGet<{ connections: OrgConnectionRow[]; next?: string | null }>(endpoint);
  const [origin, setOrigin] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [moreRows, setMoreRows] = useState<OrgConnectionRow[]>([]);
  const [connectionsNext, setConnectionsNext] = useState<string | null>(null);
  useEffect(() => {
    if (state.status !== "ready") return;
    setMoreRows([]);
    setConnectionsNext(state.data.next ?? null);
  }, [state]);

  const moreConnections = async () => {
    if (!connectionsNext) return;
    setBusy("more");
    setError(null);
    try {
      const res = await fetch(`${endpoint}?after=${encodeURIComponent(connectionsNext)}`, { credentials: "same-origin", cache: "no-store" });
      if (!res.ok) throw new Error("page");
      const page = (await res.json()) as { connections: OrgConnectionRow[]; next?: string | null };
      setMoreRows((current) => [...current, ...page.connections]);
      setConnectionsNext(page.next ?? null);
    } catch {
      setError("Couldn't load more. Try again.");
    }
    setBusy(null);
  };

  const act = async (key: string, method: "POST" | "DELETE", target: string) => {
    setBusy(key);
    setError(null);
    const status = await send(endpoint, method, { origin: target });
    setBusy(null);
    if (status >= 200 && status < 300) {
      if (method === "POST") setOrigin("");
      await reload();
    } else
      setError(
        status === 400 ? "Not in the node directory." : status === 409 ? "Node id does not match the directory." : status === 503 ? "No signing key here." : "Couldn't reach it. Try again."
      );
  };

  if (state.status === "loading") return <Skeleton className="h-24 w-full" />;
  if (state.status === "failed") return <p className="text-destructive text-sm" role="alert">Can't load. Try again.</p>;
  return (
    <section aria-label="Connections" className={className}>
      {error && <p className="pb-2 text-destructive text-sm" role="alert">{error}</p>}
      <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <tbody className="divide-y divide-border">
          {[...state.data.connections, ...moreRows].map((c) => (
            <tr key={c.origin}>
              <td className="py-2 pr-3">{c.name}</td>
              <td className="py-2 pr-3">
                <Badge tone={statusTone(c.status)}>{c.status}</Badge>
                {c.status === "suspended" && c.reason ? <span className="text-muted-foreground"> · {c.reason}</span> : null}
              </td>
              <td className="py-2 text-right">
                {c.status === "disconnected" ? (
                  <Button size="sm" disabled={busy !== null} onClick={() => void act(`c:${c.origin}`, "POST", c.origin)}>Connect</Button>
                ) : (
                  <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => void act(`d:${c.origin}`, "DELETE", c.origin)}>Disconnect</Button>
                )}
              </td>
            </tr>
          ))}
          <tr>
            <td className="py-2 pr-3" colSpan={2}>
              <Input
                className="min-w-0"
                placeholder="https://node.example"
                aria-label="Node address"
                value={origin}
                onChange={(event) => setOrigin(event.target.value.trim())}
              />
            </td>
            <td className="py-2 text-right">
              <Button size="sm" disabled={busy !== null || origin === ""} onClick={() => void act("connect", "POST", origin)}>Connect</Button>
            </td>
          </tr>
        </tbody>
      </table>
      </div>
      {connectionsNext && (
        <div className="pt-1 text-right">
          <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => void moreConnections()}>
            More
          </Button>
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------

export interface AdminOrgAccountsProps {
  /** `GET /api/v1/admin/orgs`. */
  readonly endpoint: string;
  /** `POST /api/v1/admin/orgs/{orgId}/suspension` for an org. */
  readonly suspensionEndpoint: (orgUserId: string) => string;
  readonly className?: string;
}

/** `/admin` org accounts: name · status · Suspend or Restore, each with a reason. Pages of 50 with More. */
export function AdminOrgAccounts({ endpoint, suspensionEndpoint, className }: AdminOrgAccountsProps) {
  const { state } = useGet<{ orgs: AdminOrgRow[]; next: string | null }>(endpoint);
  const [rows, setRows] = useState<AdminOrgRow[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (state.status === "ready") {
      setRows(state.data.orgs);
      setNext(state.data.next);
    }
  }, [state]);

  const more = async () => {
    if (!next) return;
    setBusy(true);
    try {
      const res = await fetch(`${endpoint}?after=${encodeURIComponent(next)}`, { credentials: "same-origin", cache: "no-store" });
      if (!res.ok) throw new Error("page");
      const page = (await res.json()) as { orgs: AdminOrgRow[]; next: string | null };
      setRows((current) => [...(current ?? []), ...page.orgs]);
      setNext(page.next);
    } catch {
      setError("Couldn't load more. Try again.");
    }
    setBusy(false);
  };

  const submit = async (org: AdminOrgRow) => {
    setBusy(true);
    setError(null);
    const suspend = org.status !== "suspended";
    const answer = await sendRead(suspensionEndpoint(org.orgUserId), { suspend, reason });
    const status = answer.code;
    setBusy(false);
    if (status >= 200 && status < 300) {
      // The row shows the status the SERVER answered: a restored org that is still disconnected is not "connected".
      const shown: OrgStatus = answer.status ?? (suspend ? "suspended" : "connected");
      setRows((current) => (current ?? []).map((r) => (r.orgUserId === org.orgUserId ? { ...r, status: shown, reason: shown === "suspended" ? reason : null } : r)));
      setOpen(null);
      setReason("");
    } else setError(status === 400 ? "A reason is required." : "Couldn't save. Try again.");
  };

  if (state.status === "failed") return <p className="text-destructive text-sm" role="alert">Can't load. Try again.</p>;
  if (state.status === "loading" || rows === null) return <Skeleton className="h-16 w-full" />;
  if (rows.length === 0) return null;
  return (
    <section aria-label="Org accounts" className={className}>
      {error && <p className="pb-2 text-destructive text-sm" role="alert">{error}</p>}
      <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <tbody className="divide-y divide-border">
          {rows.map((org) => (
            <tr key={org.orgUserId}>
              <td className="py-2 pr-3">{org.name}</td>
              <td className="py-2 pr-3">
                <Badge tone={statusTone(org.status)}>{org.status}</Badge>
                {org.status === "suspended" && org.reason ? <span className="text-muted-foreground"> · {org.reason}</span> : null}
              </td>
              <td className="py-2 text-right">
                {open === org.orgUserId ? (
                  <span className="inline-flex min-w-0 flex-wrap items-center justify-end gap-2">
                    <Input
                      className="min-w-0 sm:w-48"
                      placeholder="Reason"
                      aria-label="Reason"
                      value={reason}
                      onChange={(event) => setReason(event.target.value)}
                    />
                    <Button size="sm" disabled={busy || reason.trim() === ""} onClick={() => void submit(org)}>
                      {org.status === "suspended" ? "Restore" : "Suspend"}
                    </Button>
                  </span>
                ) : (
                  <Button variant="ghost" size="sm" onClick={() => { setOpen(org.orgUserId); setReason(""); setError(null); }}>
                    {org.status === "suspended" ? "Restore" : "Suspend"}
                  </Button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
</div>
      {next ? (
        <div className="pt-2 text-right">
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => void more()}>
            More
          </Button>
        </div>
      ) : null}
    </section>
  );
}
