// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** Authenticate the operator's qualification challenge against this node's own identity and build the no-companion evidence. */

import {
  type QualificationChallenge,
  qualificationOperation,
} from "@/contracts/deploy.qualification.v1.contract";
import {
  assertNoQualificationCompanions,
  notDeclaredEvidence,
  verifyQualificationChallenge,
} from "@/features/deploy-qualification/challenge";
import { getNodeId } from "@/shared/config/repoSpec.server";
import { serverEnv } from "@/shared/env";

export async function authenticateQualification(authorization: string | null) {
  const env = serverEnv();
  return verifyQualificationChallenge({
    authorization,
    authSecret: env.AUTH_SECRET,
    nodeId: getNodeId(),
    env: env.DEPLOY_ENVIRONMENT,
    sourceSha: env.APP_BUILD_SHA,
  });
}

export function qualifyDeployment(c: QualificationChallenge) {
  assertNoQualificationCompanions(c);
  return qualificationOperation.output.parse(notDeclaredEvidence(c));
}
