// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/repo-spec/tests/deployment-envs`
 * Purpose: Verify deployment.envs and services[].envs schema validation and accessors.
 * Scope: Pure schema and accessor unit tests against object and YAML inputs. No I/O.
 * Invariants: Strict deployment objects; absent deployment.envs returns undefined; public service cannot restrict envs.
 * Side-effects: none
 * Links: packages/repo-spec/src/schema.ts, packages/repo-spec/src/accessors.ts
 */

import { describe, expect, it } from "vitest";
import {
  deploymentEnvNameSchema,
  extractNodeDeploymentEnvs,
  extractNodeServices,
  parseRepoSpec,
} from "../src/index.js";
import { buildTestRepoSpec, buildTestRepoSpecYaml } from "../src/testing.js";

const PUBLIC_APP = {
  name: "app",
  artifact: { name: "app" },
  port: 3200,
  visibility: "public",
  resources: { cpu_units: 1, memory_mi: 2048, storage_mi: 4096 },
} as const;

const PRIVATE_SIDECAR = {
  name: "paper-trader",
  artifact: {
    name: "paper-trader",
    context: "sidecars/paper-trader",
    dockerfile: "sidecars/paper-trader/Dockerfile",
    target: "base",
  },
  port: 9100,
  visibility: "private",
  resources: { cpu_units: 0.5, memory_mi: 384, storage_mi: 1024 },
} as const;

describe("deploymentEnvNameSchema", () => {
  it("accepts the three canonical deployment environment names", () => {
    expect(deploymentEnvNameSchema.parse("candidate-a")).toBe("candidate-a");
    expect(deploymentEnvNameSchema.parse("preview")).toBe("preview");
    expect(deploymentEnvNameSchema.parse("production")).toBe("production");
  });

  it.each(["staging", "prod", "dev", ""])(
    "rejects unknown deployment environment %j",
    (env) => {
      expect(() => deploymentEnvNameSchema.parse(env)).toThrow();
    }
  );
});

describe("deployment.envs validation and extraction", () => {
  it("returns undefined from extractNodeDeploymentEnvs when deployment or envs is omitted", () => {
    expect(extractNodeDeploymentEnvs(buildTestRepoSpec())).toBeUndefined();
    expect(
      extractNodeDeploymentEnvs(
        buildTestRepoSpec({ deployment: { services: [PUBLIC_APP] } })
      )
    ).toBeUndefined();
  });

  it.each([
    [["candidate-a"]],
    [["candidate-a", "production"]],
    [["candidate-a", "preview", "production"]],
  ])("parses and extracts %j (object and YAML round-trip)", (envs) => {
    const fromObject = buildTestRepoSpec({
      deployment: { envs, services: [PUBLIC_APP] },
    });
    expect(extractNodeDeploymentEnvs(fromObject)).toEqual(envs);

    const yaml = buildTestRepoSpecYaml({
      extra: `deployment:
  envs: [${envs.join(", ")}]
  services:
    - name: app
      artifact: { name: app }
      port: 3200
      visibility: public
      resources: { cpu_units: 1, memory_mi: 2048, storage_mi: 4096 }
`,
    });
    const fromYaml = parseRepoSpec(yaml);
    expect(extractNodeDeploymentEnvs(fromYaml)).toEqual(envs);
  });

  it("rejects empty deployment.envs", () => {
    expect(() =>
      buildTestRepoSpec({
        deployment: { envs: [], services: [PUBLIC_APP] },
      })
    ).toThrow(/at least one environment/);
  });

  it.each([["staging"], ["prod"], ["candidate-a", "staging"]])(
    "rejects unknown environment in deployment.envs (%j)",
    (envs) => {
      expect(() =>
        buildTestRepoSpec({
          deployment: { envs, services: [PUBLIC_APP] },
        })
      ).toThrow(/Invalid repo-spec structure/);
    }
  );

  it("rejects duplicate deployment.envs entries", () => {
    expect(() =>
      buildTestRepoSpec({
        deployment: {
          envs: ["candidate-a", "candidate-a"],
          services: [PUBLIC_APP],
        },
      })
    ).toThrow(/Duplicate deployment environment names/);
  });

  it("rejects unknown fields under deployment (.strict())", () => {
    expect(() =>
      buildTestRepoSpec({
        deployment: {
          envs: ["candidate-a"],
          extra: 1,
          services: [PUBLIC_APP],
        },
      })
    ).toThrow(/Invalid repo-spec structure/);
  });

  it("still requires deployment.services when deployment.envs is declared", () => {
    expect(() =>
      buildTestRepoSpec({
        deployment: { envs: ["candidate-a"] },
      })
    ).toThrow(/Invalid repo-spec structure/);
  });
});

describe("services[].envs validation and extraction", () => {
  it("parses and forwards envs on private services (poly pattern) while omitting unset envs", () => {
    const spec = buildTestRepoSpec({
      deployment: {
        envs: ["candidate-a", "preview", "production"],
        services: [
          PUBLIC_APP,
          { ...PRIVATE_SIDECAR, envs: ["candidate-a", "preview"] },
        ],
      },
    });
    const services = extractNodeServices(spec);
    expect(services[0]).not.toHaveProperty("envs");
    expect(services[1]?.envs).toEqual(["candidate-a", "preview"]);

    const yamlSpec = parseRepoSpec(
      buildTestRepoSpecYaml({
        extra: `deployment:
  services:
    - name: app
      artifact: { name: app }
      port: 3200
      visibility: public
      resources: { cpu_units: 1, memory_mi: 2048, storage_mi: 4096 }
    - name: paper-trader
      artifact:
        name: paper-trader
        context: sidecars/paper-trader
        dockerfile: sidecars/paper-trader/Dockerfile
        target: base
      port: 9100
      visibility: private
      envs: [candidate-a, preview]
      resources: { cpu_units: 0.5, memory_mi: 384, storage_mi: 1024 }
`,
      })
    );
    expect(extractNodeServices(yamlSpec)[1]?.envs).toEqual([
      "candidate-a",
      "preview",
    ]);
  });

  it("rejects empty services[].envs", () => {
    expect(() =>
      buildTestRepoSpec({
        deployment: {
          services: [PUBLIC_APP, { ...PRIVATE_SIDECAR, envs: [] }],
        },
      })
    ).toThrow(/at least one environment/);
  });

  it("rejects unknown services[].envs", () => {
    expect(() =>
      buildTestRepoSpec({
        deployment: {
          services: [PUBLIC_APP, { ...PRIVATE_SIDECAR, envs: ["staging"] }],
        },
      })
    ).toThrow(/Invalid repo-spec structure/);
  });

  it("rejects duplicate services[].envs", () => {
    expect(() =>
      buildTestRepoSpec({
        deployment: {
          services: [
            PUBLIC_APP,
            { ...PRIVATE_SIDECAR, envs: ["candidate-a", "candidate-a"] },
          ],
        },
      })
    ).toThrow(/Duplicate deployment environment names/);
  });

  it("rejects services[].envs on the public service", () => {
    expect(() =>
      buildTestRepoSpec({
        deployment: {
          services: [{ ...PUBLIC_APP, envs: ["candidate-a"] }],
        },
      })
    ).toThrow(/cannot declare `envs`/);
  });
});
