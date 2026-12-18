# app/\_lib · AGENTS.md

> Scope: this directory only. Keep ≤150 lines. Do not restate root policies.

## Metadata

- **Owners:** @derekg1729
- **Status:** draft

## Purpose

Private app-layer helpers for route handlers. Provides server-side utilities like caching, session resolution, and shared route logic.

## Pointers

- [Root AGENTS.md](../../../../../AGENTS.md)
- [App Layer](../AGENTS.md)
- [Model Selection](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/model-selection.md)

## Boundaries

```json
{
  "layer": "app",
  "may_import": ["shared", "contracts", "features", "ports"],
  "must_not_import": ["adapters", "core"]
}
```

## Public Surface

- **Exports:** models-cache (getCachedModels, isModelAllowed, getDefaultModelId), auth/session helpers, request-identity resolver + agent key issuer, operator attestation verifier (verifyOperatorAttestation with exact node audience/nonce claims, getOperatorIssuerUrl)
- **Files considered API:** models-cache.ts, auth/session.ts, auth/request-identity.ts, auth/operator-attestation.ts, agent-access/respond.ts (reads the JSON body, sends a `@cogni/agent-grants/http` response, logs an unavailable store), orgs/routes.ts (the session-only builders of the org account routes: mine, view with its `historyBefore` and `peopleAfter` cursors, spend; each calls its `@cogni/agent-grants/http` core), agent-access/routes.ts (`mineHandler`: the account owner's handler behind the wrapper's `auth: required`; a session or a bearer, SAME_DOOR, bug.0112)

## Responsibilities

- This directory **does**: provide server-side caching, session helpers, route utilities
- This directory **does not**: implement business logic, expose HTTP endpoints, contain UI components

## Usage

Minimal local commands:

```bash
pnpm typecheck
```

## Standards

- Private to app layer - not imported by features or other layers
- No business logic - delegate to features/services
- Server-only code (uses serverEnv, logging)

## Dependencies

- **Internal:** @/shared, @/contracts, @/features
- **External:** none (uses Node fetch)

## Change Protocol

- Update this file when **Exports** change
- Bump **Last reviewed** date

## Notes

- models-cache.ts: Fetches from LiteLLM /model/info, 1h cache with SWR
- auth/session.ts: Session resolution helpers for route handlers
