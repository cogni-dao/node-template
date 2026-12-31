// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@contracts/agent.register.v1`
 * Purpose: Zod contract for POST /api/v1/agent/register.
 * Scope: Input (agent display name) and output (issued machine credentials + actor identity). Does not contain business logic.
 * Invariants: CONTRACTS_ARE_TRUTH — single source for registration wire shape.
 * Side-effects: none
 * Links: https://cognidao.org/knowledge/node-template-identity-model, https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/node-operator-contract.md
 * @public
 */

import {
  AGENT_NAME_MAX_LENGTH,
  AGENT_NAME_MIN_LENGTH,
  AGENT_NAME_PATTERN,
  AGENT_REGISTER_DESCRIPTION,
} from "@cogni/agent-grants";
import { z } from "zod";

export const registerAgentOperation = {
  id: "agent.register.v1",
  input: z.object({
    name: z
      .string()
      .min(AGENT_NAME_MIN_LENGTH)
      .max(AGENT_NAME_MAX_LENGTH)
      .regex(AGENT_NAME_PATTERN)
      .describe(AGENT_REGISTER_DESCRIPTION),
  }),
  output: z.object({
    userId: z.string().min(1),
    apiKey: z.string().min(1),
    billingAccountId: z.string().min(1),
  }),
} as const;
