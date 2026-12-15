# features/layout · AGENTS.md

> Scope: this directory only. Keep ≤150 lines. Do not restate root policies.

## Metadata

- **Owners:** @derekg1729
- **Status:** draft
- **Last reviewed:** 2026-11-08
- **Parent:** [features](../AGENTS.md)

## Purpose

App-shell layout components: header, footer, sidebar, and top bar. Composes kit/vendor UI primitives into the authenticated and public page shells.

## Pointers

- [Root AGENTS.md](../../../../../AGENTS.md)
- [Architecture](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/architecture.md)
- [UI Implementation Guide](https://node-template.cognidao.org/knowledge/frontend-development)

## Boundaries

```json
{
  "layer": "features",
  "may_import": ["components", "contracts", "shared", "features"],
  "must_not_import": ["app", "adapters", "core", "ports", "styles"]
}
```

## Public Surface

- **Exports:** `AccountSlot`, `AppHeader`, `AppFooter`, `AppShell`, `AppSidebar`, `AppTopBar` via `index.ts`
- **Files considered API:** `index.ts`

## Responsibilities

- This directory **does**: Compose layout shells from kit components, provide sidebar navigation, render session-aware account/treasury/theme controls.
- This directory **does not**: Handle authentication, fetch data, contain business logic, define design tokens.

## Usage

```bash
pnpm lint
pnpm build
```

## Standards

- All vendor/shadcn imports must go through `@/components` or the public `@/components/startup` entry — never import vendor paths directly.
- Sidebar tokens (`sidebar-*`) are part of the design system (registered in ESLint allowlist).
- `AppSidebar` uses Zustand store (`useChatSidebarStore`) to bridge chat thread state from the chat page — sidebar is a sibling of content, not an ancestor.

## Dependencies

- **Internal:** `@/components` (sidebar, sheet, button, etc.), `@/features/ai/chat/components` (ChatSidebarContext, ChatThreadsSidebarGroup), `@/features/treasury` (TreasuryBadge), `@/contracts` (ThreadSummary type)
- **External:** lucide-react, next/image, next/link, next/navigation

## Change Protocol

- Update this file when **Exports** change
- Bump **Last reviewed** date
- Ensure `pnpm lint` passes (vendor isolation + token rules)

## Notes

- The account menu (`UserAvatarMenu`) mounts `YourOrgs` from `@cogni/knowledge-base-ui/orgs` (task.0181): the active-scope switcher over one read of `/api/v1/orgs`: Personal first, then each org as name · role badge · balance, a click switches the scope and the active row shows a check, while a sibling link opens `/orgs/[orgId]`. The group is labelled "Pay from". Each row, and More, is a real menu item through the local `ScopeMenuRow` (More keeps the menu open); the scope is the session user's (`userId`), shown only when the person holds a role on an org account; sign-out calls `clearOrgsCache` (it also forgets every stored scope). The package owns the list, the scope, the cursor and the states; this directory keeps only the mount, the row item and the balance format. The menu keeps its pre-existing `w-32` width so org rows truncate long names and wrap badges cleanly without widening the dropdown.
- `AppHeader` is used in `(public)` layout; `AppSidebar` + `AppTopBar` are used in `(app)` layout.
- `AppShell` is shared by protected pages and the authenticated SIWE handoff; its geometry must stay identical across that navigation.
- Chat thread state bridged via Zustand because sidebar is a sibling of page content, not an ancestor (React context wouldn't work).
