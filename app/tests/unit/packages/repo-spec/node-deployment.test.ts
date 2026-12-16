// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import {
  deploymentEnvNameSchema,
  extractNodeDeploymentEnvs,
  extractNodeServices,
  parseRepoSpec,
} from "@cogni/repo-spec";
import { buildTestRepoSpec } from "@cogni/repo-spec/testing";
import { describe, expect, it } from "vitest";

const APP = {
  name: "app",
  artifact: { name: "app" },
  port: 3200,
  visibility: "public",
  resources: { cpu_units: 1, memory_mi: 2048, storage_mi: 4096 },
} as const;

describe("node deployment repo-spec", () => {
  it("preserves the existing one-image node-template when omitted", () => {
    expect(extractNodeServices(buildTestRepoSpec())).toEqual([
      {
        name: "app",
        artifact: {
          name: "app",
          context: ".",
          dockerfile: "Dockerfile",
          target: "runner",
        },
        port: 3200,
        visibility: "public",
        bindings: {},
        secretRefs: [],
        bindHost: "0.0.0.0",
        internalUrl: "http://app:3200",
        resources: { cpuUnits: 2, memoryMi: 2048, storageMi: 4096 },
      },
    ]);
  });

  it("declares a public app, private sibling, and Git-owned binding", () => {
    const services = extractNodeServices(
      buildTestRepoSpec({
        deployment: {
          services: [
            { ...APP, bindings: { WORKER_URL: "worker" } },
            {
              name: "worker",
              artifact: {
                name: "worker",
                context: "services/worker",
                dockerfile: "services/worker/Dockerfile",
              },
              port: 9100,
              visibility: "private",
              resources: {
                cpu_units: 0.5,
                memory_mi: 1024,
                storage_mi: 2048,
              },
            },
          ],
        },
      })
    );

    expect(services[0]?.bindings).toEqual({ WORKER_URL: "worker" });
    expect(services[1]).toMatchObject({
      name: "worker",
      bindHost: "0.0.0.0",
      internalUrl: "http://worker:9100",
      visibility: "private",
    });
  });

  it("allows two services to reuse identical build instructions", () => {
    const services = extractNodeServices(
      buildTestRepoSpec({
        deployment: {
          services: [
            APP,
            {
              name: "worker",
              artifact: { name: "app" },
              port: 9100,
              visibility: "private",
              resources: {
                cpu_units: 0.5,
                memory_mi: 1024,
                storage_mi: 2048,
              },
            },
          ],
        },
      })
    );
    expect(services.map((service) => service.artifact.name)).toEqual([
      "app",
      "app",
    ]);
  });

  it("carries bounded value-free secret requirements", () => {
    const services = extractNodeServices(
      buildTestRepoSpec({
        deployment: {
          services: [
            { ...APP, secret_refs: [{ key: "APP_TOKEN" }] },
            {
              name: "worker",
              artifact: { name: "worker" },
              port: 9100,
              visibility: "private",
              resources: {
                cpu_units: 0.5,
                memory_mi: 1024,
                storage_mi: 2048,
              },
            },
          ],
        },
      })
    );
    expect(services[0]?.secretRefs).toEqual([{ key: "APP_TOKEN" }]);
  });

  it("keeps explicit services generic unless they opt into app compatibility", () => {
    expect(
      extractNodeServices(
        buildTestRepoSpec({ deployment: { services: [APP] } })
      )[0]
    ).not.toHaveProperty("runtimeProfile");

    const profiled = buildTestRepoSpec({
      deployment: {
        services: [{ ...APP, runtime_profile: "cogni-node-app-v1" }],
      },
    });
    expect(extractNodeServices(profiled)[0]?.runtimeProfile).toBe(
      "cogni-node-app-v1"
    );
  });

  it("rejects app compatibility on a private service", () => {
    expect(() =>
      buildTestRepoSpec({
        deployment: {
          services: [
            APP,
            {
              ...APP,
              name: "worker",
              artifact: { name: "worker" },
              visibility: "private",
              runtime_profile: "cogni-node-app-v1",
            },
          ],
        },
      })
    ).toThrow(/runtime_profile requires the public service/);
  });

  it.each([
    {
      name: "missing binding target",
      services: [{ ...APP, bindings: { WORKER_URL: "worker" } }],
      message: /binding target is not declared/,
    },
    {
      name: "loopback bind",
      services: [{ ...APP, bind_host: "127.0.0.1" }],
      message: /Invalid repo-spec structure/,
    },
    {
      name: "two public services",
      services: [APP, { ...APP, name: "other" }],
      message: /exactly one public service/,
    },
    {
      name: "secret value in Git",
      services: [
        { ...APP, secret_refs: [{ key: "APP_TOKEN", value: "forbidden" }] },
      ],
      message: /Invalid repo-spec structure/,
    },
    {
      name: "binding and secret collision",
      services: [
        {
          ...APP,
          bindings: { APP_TOKEN: "worker" },
          secret_refs: [{ key: "APP_TOKEN" }],
        },
        { ...APP, name: "worker", visibility: "private" },
      ],
      message: /cannot be both a sibling binding and a secret ref/,
    },
  ])("rejects $name", ({ services, message }) => {
    expect(() =>
      parseRepoSpec({
        node_id: "00000000-0000-4000-8000-000000000001",
        governance: {},
        deployment: { services },
      })
    ).toThrow(message);
  });

  it("rejects implicit sizing for an explicitly declared service", () => {
    const { resources: _resources, ...appWithoutResources } = APP;
    expect(() =>
      parseRepoSpec({
        node_id: "00000000-0000-4000-8000-000000000001",
        governance: {},
        deployment: { services: [appWithoutResources] },
      })
    ).toThrow(/Invalid repo-spec structure/);
  });

  it("rejects partial explicit sizing", () => {
    expect(() =>
      parseRepoSpec({
        node_id: "00000000-0000-4000-8000-000000000001",
        governance: {},
        deployment: {
          services: [{ ...APP, resources: { cpu_units: 2 } }],
        },
      })
    ).toThrow(/Invalid repo-spec structure/);
  });

  it("rejects persistent-state fields structurally, not service names", () => {
    expect(() =>
      parseRepoSpec({
        node_id: "00000000-0000-4000-8000-000000000001",
        governance: {},
        deployment: {
          services: [{ ...APP, persistent_volume: { size_mi: 1024 } }],
        },
      })
    ).toThrow(/Invalid repo-spec structure/);

    expect(() =>
      parseRepoSpec({
        node_id: "00000000-0000-4000-8000-000000000001",
        governance: {},
        deployment: {
          services: [APP, { ...APP, name: "redis", visibility: "private" }],
        },
      })
    ).not.toThrow();
  });

  it("returns undefined from extractNodeDeploymentEnvs when omitted", () => {
    expect(extractNodeDeploymentEnvs(buildTestRepoSpec())).toBeUndefined();
    expect(
      extractNodeDeploymentEnvs(
        buildTestRepoSpec({ deployment: { services: [APP] } })
      )
    ).toBeUndefined();
  });

  it.each([
    [["candidate-a"]],
    [["candidate-a", "production"]],
    [["candidate-a", "preview", "production"]],
  ])("parses and extracts deployment.envs %j via object and YAML", (envs) => {
    expect(deploymentEnvNameSchema.parse(envs[0])).toBe(envs[0]);

    const fromObject = buildTestRepoSpec({
      deployment: { envs, services: [APP] },
    });
    expect(extractNodeDeploymentEnvs(fromObject)).toEqual(envs);

    const fromYaml = parseRepoSpec(`node_id: "00000000-0000-4000-8000-000000000001"
governance: {}
deployment:
  envs: [${envs.join(", ")}]
  services:
    - name: app
      artifact: { name: app }
      port: 3200
      visibility: public
      resources: { cpu_units: 1, memory_mi: 2048, storage_mi: 4096 }
`);
    expect(extractNodeDeploymentEnvs(fromYaml)).toEqual(envs);
  });

  it.each([
    {
      name: "empty deployment.envs",
      deployment: { envs: [], services: [APP] },
      message: /at least one environment/,
    },
    {
      name: "unknown deployment.envs (staging)",
      deployment: { envs: ["staging"], services: [APP] },
      message: /Invalid repo-spec structure/,
    },
    {
      name: "unknown deployment.envs (prod)",
      deployment: { envs: ["prod"], services: [APP] },
      message: /Invalid repo-spec structure/,
    },
    {
      name: "duplicate deployment.envs",
      deployment: { envs: ["candidate-a", "candidate-a"], services: [APP] },
      message: /Duplicate deployment environment names/,
    },
    {
      name: "unknown field under deployment",
      deployment: { envs: ["candidate-a"], extra: 1, services: [APP] },
      message: /Invalid repo-spec structure/,
    },
    {
      name: "public service declaring envs",
      deployment: { services: [{ ...APP, envs: ["candidate-a"] }] },
      message: /cannot declare `envs`/,
    },
    {
      name: "empty private service envs",
      deployment: {
        services: [
          APP,
          { ...APP, name: "worker", visibility: "private", envs: [] },
        ],
      },
      message: /at least one environment/,
    },
    {
      name: "duplicate private service envs",
      deployment: {
        services: [
          APP,
          {
            ...APP,
            name: "worker",
            visibility: "private",
            envs: ["candidate-a", "candidate-a"],
          },
        ],
      },
      message: /Duplicate deployment environment names/,
    },
  ])("rejects $name", ({ deployment, message }) => {
    expect(() =>
      parseRepoSpec({
        node_id: "00000000-0000-4000-8000-000000000001",
        governance: {},
        deployment,
      })
    ).toThrow(message);
  });

  it("forwards private services[].envs in extractNodeServices (poly pattern)", () => {
    const services = extractNodeServices(
      buildTestRepoSpec({
        deployment: {
          envs: ["candidate-a", "preview", "production"],
          services: [
            APP,
            {
              ...APP,
              name: "paper-trader",
              artifact: { name: "paper-trader" },
              port: 9100,
              visibility: "private",
              envs: ["candidate-a", "preview"],
            },
          ],
        },
      })
    );
    expect(services[0]).not.toHaveProperty("envs");
    expect(services[1]?.envs).toEqual(["candidate-a", "preview"]);
  });
});
