// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/**
 * Release qualification wire v1 (no companions). Exact subject; no caller-selected fixture or destination.
 *
 * CD9 YELLOW (task.0278): hand copy of the Poly contract with every companion-specific field removed. Owner
 * flock-leader, expiry 2027-02-28T00:00:00Z; exit is the shared @cogni-dao/deploy-qualification package (follow-up item).
 * Operator source of truth: cogni-dao/cogni nodes/operator/app/src/features/node-deploy/qualification.ts (qualificationChallenge,
 * evidenceSchema). A change to the JWT, evidence or companion rules goes to the package, not to this copy.
 */
import { z } from "zod";

// Operator regex, verbatim: cogni-dao/cogni packages/repo-spec/src/schema.ts workloadImageSchema (3b1a89be), which allows an uppercase tag.
const digest = z
  .string()
  .max(512)
  .regex(/^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$/);
export const qualificationReadiness = z
  .object({
    port: z.number().int().min(1).max(65535),
    path: z
      .string()
      .min(1)
      .max(2000)
      .regex(/^\/(?!\/)[A-Za-z0-9._~/-]*$/)
      .refine(
        (path) =>
          !path.includes("//") &&
          !path.split("/").some((segment) => segment === "." || segment === ".."),
      ),
  })
  .strict();
export const qualificationReadinessMap = z.record(z.string(), qualificationReadiness);
export const qualificationMode = z.enum(["qualify", "readback"]);
export const qualificationSubject = z.object({
  nodeId: z.uuid(),
  env: z.enum(["candidate-a", "preview", "production"]),
  releaseId: z.string().min(1).max(200),
  sourceSha: z.string().regex(/^[a-f0-9]{40}$/),
  bundleDigest: digest,
  services: z.record(z.string(), digest),
  attemptId: z.string().min(1).max(200),
  allocation: z.string().min(1).max(500),
});
export const qualificationChallenge = qualificationSubject
  .extend({
    iss: z.literal("cogni-operator"),
    aud: z.literal("cogni-release-qualification"),
    iat: z.number().int().nonnegative(),
    exp: z.number().int().nonnegative(),
    jti: z.string().min(1).max(200),
    mode: qualificationMode,
    helperBootId: z.string().min(1).max(200).nullable(),
    companionReadiness: qualificationReadinessMap,
    companionBootIds: z.record(z.string(), z.string().min(1).max(200)).nullable(),
  })
  .strict();
export const qualificationOperation = {
  id: "deploy.qualification.v1",
  input: z.object({ mode: qualificationMode }).strict(),
  /** A node with no companions answers not_declared with no helper, no evidenceId and an empty companions map. */
  output: qualificationSubject
    .extend({
      status: z.literal("not_declared"),
      companions: z.object({}).strict(),
      observedAt: z.iso.datetime(),
      nonce: z.string().min(1),
    })
    .strict(),
};
export type QualificationChallenge = z.infer<typeof qualificationChallenge>;
export type QualificationSubject = z.infer<typeof qualificationSubject>;
