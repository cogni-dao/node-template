// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ActiveScope, ActiveScopeChip, AdminOrgAccounts, clearOrgsCache, OrgAccountPage, setActiveScope, useActiveScope, YourOrgs } from "../src/orgs.js";

const fake = (status: number, body: unknown) => ({ status, ok: status >= 200 && status < 300, json: async () => body }) as unknown as Response;
const flush = () =>
  act(async () => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
  });

const fetchMock = vi.fn();
beforeEach(() => {
  clearOrgsCache();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const org = { orgUserId: "o1", billingAccountId: "acct-1", name: "toks5.example.com", role: "admin", balance: 1200, status: "connected" };

const spendOrg = { ...org, orgUserId: "o2", billingAccountId: "acct-2", name: "second.example.com", role: "spend", balance: 300 };
const frozenOrg = { ...org, orgUserId: "o3", billingAccountId: "acct-3", name: "frozen.example.com", role: "spend", status: "suspended", balance: 0 };
const storedScope = (userId = "u1") => window.localStorage.getItem(`cogni.activeScope:${window.location.origin}:${userId}`);

describe("the active scope", () => {
  const surfaces = (userId: string | null = "u1") => (
    <>
      <YourOrgs endpoint="/api/v1/orgs" userId={userId} formatBalance={(n) => `$${n / 100}`} />
      <ActiveScopeChip endpoint="/api/v1/orgs" userId={userId} href={(o) => `/orgs/${o.orgUserId}`} formatBalance={(n) => `$${n / 100}`} />
    </>
  );

  it("shows no scope section and no chip for a person with no org, even with an org id left in storage", async () => {
    setActiveScope("u1", "o1");
    fetchMock.mockResolvedValue(fake(200, { orgs: [] }));
    const { container } = render(surfaces());
    await flush();
    expect(container).toBeEmptyDOMElement();
  });

  it("shows nothing, and does not throw, when the answer carries no org list", async () => {
    fetchMock.mockResolvedValue(fake(200, { threads: [] }));
    const { container } = render(surfaces());
    await flush();
    expect(container).toBeEmptyDOMElement();
  });

  it("asks nothing for a person with no session user id", async () => {
    const { container } = render(surfaces(null));
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(container).toBeEmptyDOMElement();
  });

  it("lists Personal first, then each org as name, role badge and balance, with the check on Personal by default", async () => {
    fetchMock.mockResolvedValue(fake(200, { orgs: [org, spendOrg] }));
    render(surfaces());
    await flush();
    expect(screen.getByRole("group", { name: "Pay from" })).toBeInTheDocument();
    const rows = screen.getAllByRole("menuitemradio");
    expect(rows.map((r) => r.textContent)).toEqual(["Personal", "toks5.example.comadmin$12", "second.example.comspend$3"]);
    expect(rows[0]).toHaveAttribute("aria-checked", "true");
    expect(rows[1]).toHaveAttribute("aria-checked", "false");
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("truncates long org names and exposes the full name as a title", async () => {
    const longName = "very-long-node-name-that-would-widen-menu.example.com";
    fetchMock.mockResolvedValue(fake(200, { orgs: [{ ...org, name: longName }] }));
    render(surfaces());
    await flush();
    expect(screen.getByTitle(longName)).toHaveClass("truncate");
  });

  it("shows the chip only while an org is the active scope, and its back button is a 24px target", async () => {
    fetchMock.mockResolvedValue(fake(200, { orgs: [org, spendOrg] }));
    render(surfaces());
    await flush();
    expect(screen.queryByRole("button", { name: "Back to Personal" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("menuitemradio", { name: /toks5\.example\.com/ }));
    expect(screen.getByRole("menuitemradio", { name: /toks5\.example\.com/ })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("link", { name: "toks5.example.com" })).toHaveAttribute("href", "/orgs/o1");
    expect(screen.getAllByText("$12")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Back to Personal" })).toHaveClass("size-6");
    await userEvent.click(screen.getByRole("button", { name: "Back to Personal" }));
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(screen.getByRole("menuitemradio", { name: "Personal" })).toHaveAttribute("aria-checked", "true");
    expect(storedScope()).toBeNull();
  });

  it("restores the stored org scope on the next mount", async () => {
    fetchMock.mockResolvedValue(fake(200, { orgs: [org, spendOrg] }));
    setActiveScope("u1", "o2");
    render(surfaces());
    await flush();
    expect(screen.getByRole("link", { name: "second.example.com" })).toBeInTheDocument();
    expect(screen.getByRole("menuitemradio", { name: /second\.example\.com/ })).toHaveAttribute("aria-checked", "true");
  });

  it("is Personal, in memory only, for a stored org the list no longer carries: the stored choice is never rewritten from a list, so a stale tab cannot erase it for the others", async () => {
    setActiveScope("u1", "removed-org");
    fetchMock.mockResolvedValue(fake(200, { orgs: [org] }));
    const scope = { current: null as ActiveScope | null };
    const Probe = () => {
      scope.current = useActiveScope("/api/v1/orgs", "u1");
      return null;
    };
    render(
      <>
        <Probe />
        {surfaces()}
      </>
    );
    await flush();
    expect(scope.current?.org).toBeNull();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(screen.getByRole("menuitemradio", { name: "Personal" })).toHaveAttribute("aria-checked", "true");
    expect(storedScope()).toBe("removed-org");
  });

  it("a storage event from another tab does not clear the scope: it re-reads what is stored, and an unrelated key changes nothing", async () => {
    fetchMock.mockResolvedValue(fake(200, { orgs: [org] }));
    setActiveScope("u1", "o1");
    render(surfaces());
    await flush();
    expect(screen.getByRole("link", { name: "toks5.example.com" })).toBeInTheDocument();
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: "theme", newValue: "dark" }));
      window.dispatchEvent(new StorageEvent("storage", { key: `cogni.activeScope:${window.location.origin}:u1`, newValue: null }));
    });
    expect(screen.getByRole("link", { name: "toks5.example.com" })).toBeInTheDocument();
    expect(storedScope()).toBe("o1");
  });

  it("a different person on the same browser does not inherit the scope or the list, and the previous person's are forgotten", async () => {
    fetchMock.mockResolvedValue(fake(200, { orgs: [org] }));
    const { rerender } = render(surfaces("u1"));
    await flush();
    await userEvent.click(screen.getByRole("menuitemradio", { name: /toks5\.example\.com/ }));
    expect(screen.getByRole("link", { name: "toks5.example.com" })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockResolvedValue(fake(200, { orgs: [spendOrg] }));
    rerender(surfaces("u2"));
    await flush();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitemradio", { name: /toks5\.example\.com/ })).not.toBeInTheDocument();
    expect(screen.getByRole("menuitemradio", { name: /second\.example\.com/ })).toHaveAttribute("aria-checked", "false");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(storedScope("u1")).toBeNull();
    expect(storedScope("u2")).toBeNull();
  });

  it("keeps the person's choice through a session blip (the session user goes to none, then back)", async () => {
    fetchMock.mockResolvedValue(fake(200, { orgs: [org] }));
    setActiveScope("u1", "o1");
    const { rerender } = render(surfaces("u1"));
    await flush();
    rerender(surfaces(null));
    await flush();
    expect(storedScope()).toBe("o1");
    rerender(surfaces("u1"));
    await flush();
    expect(screen.getByRole("link", { name: "toks5.example.com" })).toBeInTheDocument();
  });

  it("is Personal, but keeps the choice, while the list cannot be read; a suspended org is Personal and cannot be picked", async () => {
    setActiveScope("u1", "o1");
    fetchMock.mockResolvedValue(fake(500, null));
    const { unmount } = render(surfaces());
    await flush();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(storedScope()).toBe("o1");
    unmount();
    clearOrgsCache();
    setActiveScope("u1", "o3");
    fetchMock.mockResolvedValue(fake(200, { orgs: [org, frozenOrg] }));
    render(surfaces());
    await flush();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(screen.getByRole("menuitemradio", { name: /frozen\.example\.com/ })).toBeDisabled();
  });

  describe("a stored org past the first page", () => {
    const answer = (view: unknown) => async (url: string) => (String(url) === "/api/v1/orgs/o2" ? fake(200, view) : fake(200, { orgs: [org], next: "https://b.example.com" }));

    it("is checked with ONE read of its own page, never by walking the pages", async () => {
      setActiveScope("u1", "o2");
      fetchMock.mockImplementation(answer({ org: { orgUserId: "o2", name: "second.example.com", role: "admin", status: "connected", balance: 300, billingAccountId: "acct-2" } }));
      render(surfaces());
      await flush();
      expect(screen.getByRole("link", { name: "second.example.com" })).toBeInTheDocument();
      expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(["/api/v1/orgs", "/api/v1/orgs/o2"]);
    });

    it("is Personal, keeping the choice, when its page cannot be read", async () => {
      setActiveScope("u1", "o2");
      fetchMock.mockImplementation(async (url: string) => (String(url) === "/api/v1/orgs/o2" ? fake(500, null) : fake(200, { orgs: [org], next: "https://b.example.com" })));
      render(surfaces());
      await flush();
      expect(screen.queryByRole("link")).not.toBeInTheDocument();
      expect(storedScope()).toBe("o2");
    });

    it("a spender who picks it after More pays from it in the chip too, not only in the menu", async () => {
      const paging = async (url: string) => {
        const u = String(url);
        if (u === "/api/v1/orgs/o2") return fake(200, { org: { orgUserId: "o2", name: "second.example.com", role: "spend", status: "connected", balance: 300, billingAccountId: "acct-2" } });
        if (u.includes("after=")) return fake(200, { orgs: [spendOrg], next: null });
        return fake(200, { orgs: [org], next: "https://b.example.com" });
      };
      fetchMock.mockImplementation(paging);
      render(surfaces());
      await flush();
      await userEvent.click(screen.getByRole("menuitem", { name: "More" }));
      await flush();
      await userEvent.click(screen.getByRole("menuitemradio", { name: /second\.example\.com/ }));
      await flush();
      expect(screen.getByRole("link", { name: "second.example.com" })).toBeInTheDocument();
    });

    it("stays checked while More reads the next page", async () => {
      setActiveScope("u1", "o2");
      let release: () => void = () => undefined;
      fetchMock.mockImplementation(async (url: string) => {
        const u = String(url);
        if (u === "/api/v1/orgs/o2") return fake(200, { org: { orgUserId: "o2", name: "second.example.com", role: "spend", status: "connected", balance: 300, billingAccountId: "acct-2" } });
        if (u.includes("after=")) return new Promise<Response>((done) => (release = () => done(fake(200, { orgs: [spendOrg], next: null }))));
        return fake(200, { orgs: [org], next: "https://b.example.com" });
      });
      render(<YourOrgs endpoint="/api/v1/orgs" userId="u1" />);
      await flush();
      expect(screen.getByRole("menuitemradio", { name: "Personal" })).toHaveAttribute("aria-checked", "false");
      await userEvent.click(screen.getByRole("menuitem", { name: "More" }));
      await flush();
      expect(screen.getByRole("menuitemradio", { name: "Personal" })).toHaveAttribute("aria-checked", "false");
      await act(async () => release());
    });
  });
});

describe("More in the account menu", () => {
  const paged = async (url: string) =>
    String(url).includes("after=") ? fake(200, { orgs: [spendOrg], next: null }) : fake(200, { orgs: [org], next: "https://b.example.com" });

  it("is a menu item you can reach and press from the keyboard, and it does not choose a scope", async () => {
    fetchMock.mockImplementation(paged);
    render(<YourOrgs endpoint="/api/v1/orgs" userId="u1" />);
    await flush();
    const more = screen.getByRole("menuitem", { name: "More" });
    more.focus();
    expect(more).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await flush();
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/v1/orgs?after=https%3A%2F%2Fb.example.com", expect.anything());
    expect(screen.getByRole("menuitemradio", { name: /second\.example\.com/ })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "More" })).not.toBeInTheDocument();
    expect(screen.getByRole("menuitemradio", { name: "Personal" })).toHaveAttribute("aria-checked", "true");
  });

  it("goes through the host's own item like the org rows, and tells the host to keep the menu open", async () => {
    fetchMock.mockImplementation(paged);
    const kept: Record<string, boolean> = {};
    render(
      <YourOrgs
        endpoint="/api/v1/orgs"
        userId="u1"
        Row={({ onSelect, children }) => (
          <button
            type="button"
            data-host-row
            onClick={(event) => {
              onSelect(event);
              kept[String(event.currentTarget.textContent)] = event.defaultPrevented;
            }}
          >
            {children}
          </button>
        )}
      />
    );
    await flush();
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    await userEvent.click(screen.getByRole("button", { name: "Personal" }));
    expect(kept.More).toBe(true);
    expect(kept.Personal).toBe(false);
    expect(screen.getAllByRole("button").every((b) => b.hasAttribute("data-host-row"))).toBe(true);
  });
});

describe("the org account page", () => {
  const view = (over: Record<string, unknown> = {}) => ({
    org: {
      orgUserId: "o1",
      name: "toks5.example.com",
      role: "admin",
      status: "connected",
      suspendReason: null,
      balance: 1200,
      billingAccountId: "acct-1",
      canManage: true,
      adminLapsed: false,
      people: [
        { who: "0x00000000000000000000000000000000000000a1", kind: "person", role: "admin", held: false, removable: false },
        { who: "0x00000000000000000000000000000000000000a2", kind: "person", role: "spend", held: true, removable: true },
      ],
      history: [{ act: "org.connected", actor: "toks5.example.com", reason: null, at: "2026-11-26T00:00:00.000Z" }],
      peopleNext: null,
      historyNext: null,
      ...over,
    },
  });

  it("offers Remove only on a spend grant, never on an admin (admins come from the org's statement)", async () => {
    fetchMock.mockResolvedValue(fake(200, view()));
    render(<OrgAccountPage orgEndpoint="/api/v1/orgs/o1" spendEndpoint="/api/v1/orgs/o1/spend" fundHref={(id) => `/credits?billingAccountId=${id}`} />);
    await flush();
    expect(screen.getAllByRole("button", { name: "Remove" })).toHaveLength(1);
    expect(screen.getByText("waiting")).toBeInTheDocument();
  });

  it("grants spend with one POST of the wallet and reads the page again", async () => {
    fetchMock.mockResolvedValueOnce(fake(200, view())).mockResolvedValueOnce(fake(200, { changed: true, held: true })).mockResolvedValueOnce(fake(200, view()));
    render(<OrgAccountPage orgEndpoint="/api/v1/orgs/o1" spendEndpoint="/api/v1/orgs/o1/spend" fundHref={(id) => `/credits?billingAccountId=${id}`} />);
    await flush();
    await userEvent.type(screen.getByLabelText("Wallet"), "0x00000000000000000000000000000000000000b1");
    await userEvent.click(screen.getByRole("button", { name: "Grant spend" }));
    await flush();
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/v1/orgs/o1/spend", expect.objectContaining({ method: "POST", body: JSON.stringify({ wallet: "0x00000000000000000000000000000000000000b1" }) }));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("shows a spender only the summary: no Fund even though the view carries the billing account id, never the people or the history", async () => {
    fetchMock.mockResolvedValue(fake(200, view({ role: "spend", canManage: false, people: [], history: [] })));
    const { container } = render(<OrgAccountPage orgEndpoint="/api/v1/orgs/o1" spendEndpoint="/api/v1/orgs/o1/spend" fundHref={(id) => `/credits?billingAccountId=${id}`} />);
    await flush();
    expect(screen.queryByRole("link", { name: "Fund" })).not.toBeInTheDocument();
    expect(container.innerHTML).not.toContain("acct-1");
    expect(screen.queryByRole("button", { name: "Grant spend" })).not.toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("shows an admin Fund, linked with the org's billing account id, and nothing when the node passes no fundHref", async () => {
    fetchMock.mockResolvedValue(fake(200, view()));
    const { unmount } = render(<OrgAccountPage orgEndpoint="/api/v1/orgs/o1" spendEndpoint="/api/v1/orgs/o1/spend" fundHref={(id) => `/credits?billingAccountId=${id}`} />);
    await flush();
    expect(screen.getByRole("link", { name: "Fund" })).toHaveAttribute("href", "/credits?billingAccountId=acct-1");
    unmount();
    clearOrgsCache();
    render(<OrgAccountPage orgEndpoint="/api/v1/orgs/o1" spendEndpoint="/api/v1/orgs/o1/spend" />);
    await flush();
    expect(screen.queryByRole("link", { name: "Fund" })).not.toBeInTheDocument();
  });
});

describe("/admin org accounts", () => {
  it("will not suspend without a reason and sends the reason with the suspension", async () => {
    fetchMock
      .mockResolvedValueOnce(fake(200, { orgs: [{ orgUserId: "o1", name: "toks5.example.com", status: "connected", reason: null }], next: null }))
      .mockResolvedValueOnce(fake(200, { orgUserId: "o1", status: "suspended" }));
    render(<AdminOrgAccounts endpoint="/api/v1/admin/orgs" suspensionEndpoint={(id) => `/api/v1/admin/orgs/${id}/suspension`} />);
    await flush();
    await userEvent.click(screen.getByRole("button", { name: "Suspend" }));
    const confirm = screen.getAllByRole("button", { name: "Suspend" })[0] as HTMLElement;
    expect(confirm).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Reason"), "chargeback");
    await userEvent.click(confirm);
    await flush();
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/v1/admin/orgs/o1/suspension", expect.objectContaining({ method: "POST", body: JSON.stringify({ suspend: true, reason: "chargeback" }) }));
    expect(screen.getByText("suspended")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Restore" })).toBeInTheDocument();
  });
});

describe("/admin org accounts: paging", () => {
  it("shows the first page, appends the next on More and drops More on the last page, so no account past the first page is hidden", async () => {
    fetchMock
      .mockResolvedValueOnce(fake(200, { orgs: [{ orgUserId: "o1", name: "a.example.com", status: "connected", reason: null }], next: "https://a.example.com" }))
      .mockResolvedValueOnce(fake(200, { orgs: [{ orgUserId: "o2", name: "b.example.com", status: "connected", reason: null }], next: null }));
    render(<AdminOrgAccounts endpoint="/api/v1/admin/orgs" suspensionEndpoint={(id) => `/api/v1/admin/orgs/${id}/suspension`} />);
    await flush();
    expect(screen.queryByText("b.example.com")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    await flush();
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/v1/admin/orgs?after=https%3A%2F%2Fa.example.com", expect.anything());
    expect(screen.getByText("a.example.com")).toBeInTheDocument();
    expect(screen.getByText("b.example.com")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "More" })).not.toBeInTheDocument();
  });
});

describe("/admin org accounts: restore", () => {
  it("shows the status the SERVER answered after Restore, so an org that is still disconnected is not shown as connected", async () => {
    fetchMock
      .mockResolvedValueOnce(fake(200, { orgs: [{ orgUserId: "o1", name: "toks5.example.com", status: "suspended", reason: "chargeback" }], next: null }))
      .mockResolvedValueOnce(fake(200, { status: "disconnected" }));
    render(<AdminOrgAccounts endpoint="/api/v1/admin/orgs" suspensionEndpoint={(id) => `/api/v1/admin/orgs/${id}/suspension`} />);
    await flush();
    await userEvent.click(screen.getByRole("button", { name: "Restore" }));
    await userEvent.type(screen.getByLabelText("Reason"), "resolved");
    await userEvent.click(screen.getAllByRole("button", { name: "Restore" })[0] as HTMLElement);
    await flush();
    expect(screen.getByText("disconnected")).toBeInTheDocument();
    expect(screen.queryByText("connected")).not.toBeInTheDocument();
  });
});

describe("failure states", () => {
  it("shows an error, not a blank page, when the admin list cannot load", async () => {
    fetchMock.mockResolvedValue(fake(500, {}));
    render(<AdminOrgAccounts endpoint="/api/v1/admin/orgs" suspensionEndpoint={(id) => `/api/v1/admin/orgs/${id}/suspension`} />);
    await flush();
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("renders each row through the host's own item component and switches the scope from its onSelect", async () => {
    fetchMock.mockResolvedValue(fake(200, { orgs: [org] }));
    render(
      <YourOrgs
        endpoint="/api/v1/orgs"
        userId="u1"
        Row={({ active, onSelect, className, children }) => (
          <div role="menuitemradio" aria-checked={active} tabIndex={0} onClick={onSelect} onKeyDown={onSelect} className={className}>
            {children}
          </div>
        )}
      />
    );
    await flush();
    await userEvent.click(screen.getByRole("menuitemradio", { name: /toks5\.example\.com/ }));
    expect(screen.getByRole("menuitemradio", { name: /toks5\.example\.com/ })).toHaveAttribute("aria-checked", "true");
  });
});

describe("my orgs is one shared read", () => {
  it("the account menu and the composer make ONE request between them, not one per mount", async () => {
    fetchMock.mockResolvedValue(fake(200, { orgs: [org], more: false }));
    render(
      <>
        <YourOrgs endpoint="/api/v1/orgs" userId="u1" />
        <ActiveScopeChip endpoint="/api/v1/orgs" userId="u1" href={(o) => `/orgs/${o.orgUserId}`} />
      </>
    );
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("menuitemradio", { name: "Personal" })).toBeInTheDocument();
  });

  it("pages the list by origin: More asks with the cursor and appends the next orgs, so an org past the first hundred is reachable (no sentence saying it is hidden)", async () => {
    const second = { ...org, orgUserId: "o9", billingAccountId: "acct-9", name: "zzz.example.com" };
    fetchMock
      .mockResolvedValueOnce(fake(200, { orgs: [org], next: "https://toks5.example.com" }))
      .mockResolvedValueOnce(fake(200, { orgs: [second], next: null }));
    render(<YourOrgs endpoint="/api/v1/orgs" userId="u1" />);
    await flush();
    await userEvent.click(screen.getByRole("menuitem", { name: "More" }));
    await flush();
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/v1/orgs?after=https%3A%2F%2Ftoks5.example.com", expect.anything());
    expect(screen.getByRole("menuitemradio", { name: /zzz\.example\.com/ })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "More" })).not.toBeInTheDocument();
    expect(screen.queryByText(/not shown/i)).not.toBeInTheDocument();
  });
});

describe("the org page never truncates its audit trail", () => {
  const first = { who: "0x00000000000000000000000000000000000000a1", kind: "person", role: "admin", held: false, removable: false };
  const view = (over: Record<string, unknown>) => ({
    org: { orgUserId: "o1", name: "toks5.example.com", role: "admin", status: "connected", suspendReason: null, balance: 1, canManage: true, adminLapsed: false, people: [first], peopleNext: null, history: [{ act: "org.connected", actor: "a", reason: null, at: "2026-11-26T00:00:00.000Z" }], historyNext: null, ...over },
  });

  it("offers More on the history, asks with the cursor, and appends the older events (never a sentence saying history is hidden)", async () => {
    fetchMock
      .mockResolvedValueOnce(fake(200, view({ historyNext: "2026-11-26T00:00:00.000Z|abc" })))
      .mockResolvedValueOnce(fake(200, view({ people: [], history: [{ act: "org.suspended", actor: "b", reason: "older reason", at: "2026-11-25T00:00:00.000Z" }], historyNext: null })));
    render(<OrgAccountPage orgEndpoint="/api/v1/orgs/o1" spendEndpoint="/api/v1/orgs/o1/spend" />);
    await flush();
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    await flush();
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/v1/orgs/o1?historyBefore=2026-11-26T00%3A00%3A00.000Z%7Cabc", expect.anything());
    expect(screen.getByText(/older reason/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "More" })).not.toBeInTheDocument();
    expect(screen.queryByText(/not shown/i)).not.toBeInTheDocument();
  });

  it("pages the people the same way, with the offset cursor", async () => {
    fetchMock
      .mockResolvedValueOnce(fake(200, view({ peopleNext: "2026-11-26 00:00:00.5+00|abc" })))
      .mockResolvedValueOnce(fake(200, view({ people: [{ who: "0x00000000000000000000000000000000000000b9", kind: "person", role: "spend", held: false, removable: true }], history: [], peopleNext: null })));
    render(<OrgAccountPage orgEndpoint="/api/v1/orgs/o1" spendEndpoint="/api/v1/orgs/o1/spend" />);
    await flush();
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    await flush();
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/v1/orgs/o1?peopleAfter=2026-11-26%2000%3A00%3A00.5%2B00%7Cabc", expect.anything());
    expect(screen.getByText("0x0000…00b9")).toBeInTheDocument();
  });

  it("renders a sibling org link beside the scope item when href is passed", async () => {
    fetchMock.mockResolvedValueOnce(fake(200, { orgs: [org], next: null }));
    render(
      <YourOrgs
        endpoint="/api/v1/orgs"
        userId="u1"
        href={(o) => `/orgs/${o.orgUserId}`}
        LinkComponent={({ href, className, children }) => (
          <a href={href} className={className} onClick={(e) => e.preventDefault()}>
            {children}
          </a>
        )}
      />,
    );
    await flush();
    const link = screen.getByRole("link", { name: "Open toks5.example.com" });
    expect(link).toHaveAttribute("href", "/orgs/o1");
    expect(link.closest('[role="menuitemradio"]')).toBeNull();
    await userEvent.click(link);
    expect(screen.getByRole("menuitemradio", { name: /Personal/ })).toHaveAttribute("aria-checked", "true");
  });

  it("hides the Grant spend row when canGrantSpend is false", async () => {
    fetchMock.mockResolvedValueOnce(fake(200, view({ people: [] })));
    render(<OrgAccountPage orgEndpoint="/api/v1/orgs/o1" spendEndpoint="/api/v1/orgs/o1/spend" canGrantSpend={false} />);
    await flush();
    expect(screen.queryByRole("button", { name: "Grant spend" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Wallet")).not.toBeInTheDocument();
  });
});
