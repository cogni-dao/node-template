// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/api/v1/attribution/epochs/[id]/sign-data/route`
 * Purpose: SIWE + approver-gated endpoint returning EIP-712 typed data for epoch signing.
 * Scope: Auth-protected GET endpoint. Returns typed data for epochs in review status. Does not perform mutations.
 * Invariants: WRITE_ROUTES_APPROVER_GATED, SIGNATURE_SCOPE_BOUND.
 * Side-effects: IO (HTTP response, database read)
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/attribution-ledger.md, contracts/attribution.sign-data.v1.contract
 * @public
 */

import {
  type EIP712DeploymentEnvironment,
  parseEIP712DeploymentEnvironment,
} from "@cogni/attribution-ledger";
import { signDataV2Operation } from "@cogni/node-contracts";
import { CHAIN_ID } from "@cogni/node-shared";
import { NextResponse } from "next/server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { denyUnlessNodeAdmin } from "@/app/api/v1/attribution/_lib/admin-guard";
import { getContainer } from "@/bootstrap/container";
import { buildEpochSignData } from "@/bootstrap/epoch-sign-data";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { getNodeId, getScopeId } from "@/shared/config";
import { serverEnv } from "@/shared/env/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = wrapRouteHandlerWithLogging<{
  params: Promise<{ id: string }>;
}>(
  {
    routeId: "ledger.sign-data",
    auth: { mode: "required", getSessionUser },
  },
  async (ctx, _request, sessionUser, context) => {
    if (!context) throw new Error("context required for dynamic routes");
    const { id } = await context.params;
    let epochId: bigint;
    try {
      epochId = BigInt(id);
    } catch {
      return NextResponse.json({ error: "Invalid epoch ID" }, { status: 400 });
    }

    // WRITE_ROUTES_APPROVER_GATED: the one admin check (caller's bound wallets), BEFORE any epoch read so a non-admin cannot probe which epochs exist.
    const denied = await denyUnlessNodeAdmin(ctx, sessionUser);
    if (denied) return denied;

    let deploymentEnvironment: EIP712DeploymentEnvironment;
    try {
      deploymentEnvironment = parseEIP712DeploymentEnvironment(
        serverEnv().DEPLOY_ENVIRONMENT
      );
    } catch (error) {
      ctx.log.error({ error }, "ledger.sign-data_environment_invalid");
      return NextResponse.json(
        {
          error: "Epoch signing is unavailable: deployment environment invalid",
          code: "signing_environment_invalid",
        },
        { status: 503 }
      );
    }

    // ONE_SIGN_DATA_BODY: the node AI's epoch_sign tool builds the same statement through the same function.
    const result = await buildEpochSignData(
      getContainer().attributionStore,
      epochId,
      {
        nodeId: getNodeId(),
        scopeId: getScopeId(),
        deploymentEnvironment,
        chainId: CHAIN_ID,
      }
    );
    if (!result.ok) {
      if (result.code === "not_found")
        return NextResponse.json({ error: "Epoch not found" }, { status: 404 });
      return NextResponse.json(
        {
          error:
            result.code === "not_in_review"
              ? "Epoch must be in review status to sign"
              : "Epoch missing allocationAlgoRef",
        },
        { status: 409 }
      );
    }
    const { typedData, finalAllocationSetHash } = result;

    ctx.log.info(
      {
        epochId: id,
        deploymentEnvironment,
        finalAllocationSetHash: `${finalAllocationSetHash.slice(0, 12)}...`,
      },
      "ledger.sign-data_success"
    );

    return NextResponse.json(signDataV2Operation.output.parse(typedData));
  }
);
