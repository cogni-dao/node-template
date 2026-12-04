// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/ai/components/OrgScopeChip`
 * Purpose: The chat's one chip while an org scope is active (task.0181): the org's name (opens `/orgs/{orgId}`), its balance, and × back to Personal. Nothing in Personal.
 * Scope: Mounts `ActiveScopeChip` from `@cogni/knowledge-base-ui/orgs` for the signed-in person with this node's link and money format. The composer and the blocked chat page both use it, so they never differ.
 * Invariants: The scope is the person's own (keyed by the session user id); the server (`resolveBillTo`) still decides who pays.
 * Side-effects: none (the package reads `/api/v1/orgs`)
 * Links: https://node-template.cognidao.org/knowledge/org-account-lifecycle
 * @public
 */

"use client";

import { ActiveScopeChip } from "@cogni/knowledge-base-ui/orgs";
import { creditsToUsd } from "@cogni/node-core";
import Link from "next/link";
import { useSession } from "next-auth/react";
import type { ReactElement, ReactNode } from "react";

/** The chip's org link as a client-side navigation. Module level: one identity across renders. */
function ScopeChipLink({
  href,
  className,
  children,
}: {
  href: string;
  className?: string;
  children: ReactNode;
}): ReactElement {
  return (
    <Link href={href} className={className}>
      {children}
    </Link>
  );
}

export function OrgScopeChip({
  className,
}: Readonly<{ className?: string }>): ReactElement {
  const { data: session } = useSession();
  return (
    <ActiveScopeChip
      endpoint="/api/v1/orgs"
      userId={session?.user?.id ?? null}
      href={(org) => `/orgs/${org.orgUserId}`}
      LinkComponent={ScopeChipLink}
      formatBalance={(credits) => `$${creditsToUsd(credits).toFixed(2)}`}
      {...(className ? { className } : {})}
    />
  );
}
