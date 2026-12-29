// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/http/geo-proxy`
 * Purpose: Opt-in geo perimeter for `app/src/proxy.ts`: builds and caches the `@cogni/geo-perimeter` helper from the node's
 *   `nodeGeoPolicy`, `APP_BASE_URL` and `APP_ALIAS_HOSTS`, and turns its outcome into a `NextResponse` or pass-through headers.
 * Scope: Proxy-only. Imports only `next/server`, the package's server entry and the pure `@/node-geo-policy` declaration;
 *   never `node-extensions.ts`, the container, or database wiring (they must not enter the Next.js proxy bundle).
 * Invariants:
 *   - ZERO_OVERHEAD_WHEN_NULL: `nodeGeoPolicy === null` returns null before any helper construction, lookup, or header clone.
 *   - STRIPPED_HEADERS_EVERY_EXIT: `geoPassNext` forwards the sanitized request headers and the site-jurisdiction response header.
 * Side-effects: none beyond the caller's `onEvent`.
 * Links: https://node-template.cognidao.org/knowledge/geo-perimeter-package-design
 * @public
 */

import {
  createNextGeoProxyHelper,
  type GeoPerimeterEvent,
  type NextGeoProxyHelper,
} from "@cogni/geo-perimeter/server";
import { type NextRequest, NextResponse } from "next/server";

import { nodeGeoPolicy } from "@/node-geo-policy";

/** Headers to forward when the perimeter lets a request through. */
export interface GeoPerimeterPass {
  readonly requestHeaders: Headers;
  readonly responseHeaders: Readonly<Record<string, string>>;
}

export type GeoPerimeterResult =
  | { readonly response: NextResponse }
  | { readonly pass: GeoPerimeterPass };

let cached:
  | {
      readonly policy: typeof nodeGeoPolicy;
      readonly baseUrl: string | undefined;
      readonly aliasHosts: string | undefined;
      readonly helper: NextGeoProxyHelper;
    }
  | undefined;

function getHelper(
  onEvent: (event: GeoPerimeterEvent) => void,
): NextGeoProxyHelper | null {
  if (nodeGeoPolicy === null) return null;
  const baseUrl = process.env.APP_BASE_URL;
  const aliasHosts = process.env.APP_ALIAS_HOSTS;
  if (
    cached?.policy === nodeGeoPolicy &&
    cached.baseUrl === baseUrl &&
    cached.aliasHosts === aliasHosts
  ) {
    return cached.helper;
  }
  const helper = createNextGeoProxyHelper({
    policy: nodeGeoPolicy,
    baseUrl,
    aliasHosts,
    onEvent,
  });
  cached = { policy: nodeGeoPolicy, baseUrl, aliasHosts, helper };
  return helper;
}

/**
 * Evaluate the node's geo policy for one request. Returns null when the node has no policy,
 * a ready `451`/`307` response, or the headers to forward on pass-through.
 */
export function applyGeoPerimeter(
  req: NextRequest,
  options: {
    readonly hasAgentBearerSyntax: boolean;
    readonly onEvent: (event: GeoPerimeterEvent) => void;
  },
): GeoPerimeterResult | null {
  const helper = getHelper(options.onEvent);
  if (helper === null) return null;
  const outcome = helper.evaluate({
    method: req.method,
    pathname: req.nextUrl.pathname,
    search: req.nextUrl.search,
    host: req.nextUrl.host,
    headers: req.headers,
    hasAgentBearerSyntax: options.hasAgentBearerSyntax,
  });
  if (outcome.action === "block_451") {
    return {
      response: NextResponse.json(outcome.body, {
        status: 451,
        headers: outcome.responseHeaders,
      }),
    };
  }
  if (outcome.action === "redirect_307") {
    return {
      response: NextResponse.redirect(outcome.location, {
        status: 307,
        headers: outcome.responseHeaders,
      }),
    };
  }
  return {
    pass: {
      requestHeaders: outcome.requestHeaders,
      responseHeaders: outcome.responseHeaders,
    },
  };
}

/** `NextResponse.next()` carrying the perimeter's sanitized request headers, when a policy is active. */
export function geoPassNext(pass: GeoPerimeterPass | undefined): NextResponse {
  if (!pass) return NextResponse.next();
  const res = NextResponse.next({ request: { headers: pass.requestHeaders } });
  for (const [name, value] of Object.entries(pass.responseHeaders)) {
    res.headers.set(name, value);
  }
  return res;
}
