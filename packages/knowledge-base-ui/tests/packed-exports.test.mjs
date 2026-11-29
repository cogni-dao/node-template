// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
// Qualify the artifacts produced by packages:build; never rebuild or mutate dist.
// Train siblings are packed from this source build, not unpublished release URLs.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { test } from "node:test";

const root = realpathSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")
);
const ui = path.join(root, "packages/knowledge-base-ui");
const fixtures = path.join(ui, "tests/_fixtures/packed-consumer");
const run = (command, args, cwd, timeout = 120000) =>
  execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
  });
const inside = (parent, child) => {
  const rel = path.relative(parent, child);
  return (
    rel !== "" &&
    !rel.startsWith(`..${path.sep}`) &&
    rel !== ".." &&
    !path.isAbsolute(rel)
  );
};
function assertIsolated(repository, consumer) {
  assert.ok(
    !inside(repository, consumer) &&
      !inside(consumer, repository) &&
      repository !== consumer,
    "consumer overlaps repository"
  );
  for (let dir = path.dirname(consumer); ; dir = path.dirname(dir)) {
    assert.ok(
      !existsSync(path.join(dir, "node_modules")),
      `ancestor node_modules: ${dir}`
    );
    if (dir === path.dirname(dir)) break;
  }
}
function confined(rootDir, file) {
  assert.ok(
    inside(rootDir, realpathSync(file)),
    `input escaped consumer: ${file}`
  );
}

test("reject repository equality and host dependency escape", () => {
  const parent = realpathSync(
    mkdtempSync(path.join(tmpdir(), "cogni-isolation-"))
  );
  try {
    const repository = path.join(parent, "checkout");
    const consumer = path.join(parent, "consumer");
    mkdirSync(repository);
    mkdirSync(consumer);
    const outside = path.join(repository, "outside.txt");
    const insideFile = path.join(consumer, "inside.txt");
    writeFileSync(outside, "outside");
    writeFileSync(insideFile, "inside");
    assertIsolated(realpathSync(repository), realpathSync(consumer));
    assert.throws(
      () => assertIsolated(repository, repository),
      /overlaps repository/
    );
    assert.throws(
      () => assertIsolated(parent, consumer),
      /overlaps repository/
    );
    assert.throws(
      () => assertIsolated(repository, parent),
      /overlaps repository/
    );
    confined(consumer, insideFile);
    assert.throws(() => confined(consumer, outside), /escaped consumer/);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

function assertArchiveReplayAllowed(env) {
  if (env.COGNI_PACKED_SOURCE_DIR && (Object.hasOwn(env, "CI") || Object.hasOwn(env, "GITHUB_ACTIONS"))) {
    throw new Error("COGNI_PACKED_SOURCE_DIR is forbidden in CI");
  }
}

test("reject archive replay in both CI environments before setup", () => {
  for (const flag of ["CI", "GITHUB_ACTIONS"]) {
    for (const value of ["true", "", "false"]) {
      assert.throws(() => assertArchiveReplayAllowed({ COGNI_PACKED_SOURCE_DIR: "/old-packs", [flag]: value }), /forbidden in CI/);
    }
  }
  assert.doesNotThrow(() => assertArchiveReplayAllowed({ COGNI_PACKED_SOURCE_DIR: "/local-packs" }));
  assert.doesNotThrow(() => assertArchiveReplayAllowed({ CI: "true" }));
});

test(
  "qualify packed UI with frozen public dependencies and source train",
  { timeout: 300000 },
  async () => {
    assertArchiveReplayAllowed(process.env);
    const consumer = realpathSync(
      mkdtempSync(path.join(tmpdir(), "cogni-packed-consumer-"))
    );
    try {
      assertIsolated(root, consumer);
      for (const f of [
        "package.json",
        "package-lock.json",
        "consumer.ts",
        "tsconfig.json",
      ])
        copyFileSync(path.join(fixtures, f), path.join(consumer, f));
      run(
        "npm",
        [
          "ci",
          "--legacy-peer-deps",
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
        ],
        consumer,
        180000
      );
      // Install exactly the packed build outputs, without asking npm to resolve peers.
      for (const [pkg, name] of [
        ["work-items", "@cogni/work-items"],
        ["knowledge-store", "@cogni/knowledge-store"],
        ["metrics", "@cogni-dao/metrics"],
        ["knowledge-base-ui", "@cogni-dao/knowledge-base-ui"],
        ["ai-tools", "@cogni-dao/ai-tools"],
      ]) {
        const candidates = process.env.COGNI_PACKED_SOURCE_DIR ? readdirSync(process.env.COGNI_PACKED_SOURCE_DIR).filter((f) => f.startsWith(`cogni-dao-${pkg}-`) && f.endsWith(".tgz")) : [];
        if (process.env.COGNI_PACKED_SOURCE_DIR) assert.equal(candidates.length, 1, `expected one ${pkg} pack`);
        const sourceArchive = candidates.length ? path.join(process.env.COGNI_PACKED_SOURCE_DIR, candidates[0]) : undefined;
        const archive = sourceArchive || run(
          "npm",
          [
            "pack",
            "--ignore-scripts",
            "--pack-destination",
            consumer,
            "--silent",
          ],
          path.join(root, "packages", pkg)
        )
          .trim()
          .split("\n")
          .at(-1);
        const dest = path.join(consumer, "node_modules", name);
        mkdirSync(dest, { recursive: true });
        run(
          "tar",
          [
            "-xzf",
            path.isAbsolute(archive) ? archive : path.join(consumer, archive),
            "--strip-components=1",
            "-C",
            dest,
          ],
          consumer
        );
        const reference = path.join(consumer, ".packed-reference", pkg);
        mkdirSync(reference, { recursive: true });
        run("tar", ["-xzf", path.isAbsolute(archive) ? archive : path.join(consumer, archive), "--strip-components=1", "-C", reference], consumer);
        function comparePacked(dir, rel = "") {
          for (const entry of readdirSync(path.join(dir, rel), { withFileTypes: true })) {
            const next = path.join(rel, entry.name);
            assert.ok(!entry.isSymbolicLink(), `unexpected archive symlink: ${next}`);
            if (entry.isDirectory()) comparePacked(dir, next);
            else { confined(consumer, path.join(dest, next)); assert.deepEqual(readFileSync(path.join(dest, next)), readFileSync(path.join(reference, next)), `${pkg}: packed bytes changed: ${next}`); }
          }
        }
        comparePacked(reference);
      }
      for (const [legacy, canonical] of [["@cogni/work-items", "@cogni-dao/work-items"], ["@cogni/knowledge-store", "@cogni-dao/knowledge-store"]]) {
        const src = path.join(consumer, "node_modules", legacy);
        const dest = path.join(consumer, "node_modules", canonical);
        cpSync(src, dest, { recursive: true });
      }
      for (const name of ["@cogni/work-items", "@cogni-dao/work-items", "@cogni/knowledge-store", "@cogni-dao/knowledge-store", "@cogni-dao/metrics", "@cogni-dao/knowledge-base-ui", "@cogni-dao/ai-tools"]) {
        const dir = path.join(consumer, "node_modules", name);
        const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
        for (const target of Object.values(manifest.exports || {})) {
          const paths = typeof target === "string" ? [target] : Object.values(target).filter((v) => typeof v === "string");
          for (const item of paths) { const file = path.resolve(dir, item); assert.ok(existsSync(file), `${name}: missing ${item}`); confined(consumer, file); }
        }
      }
      const require = createRequire(path.join(consumer, "package.json"));
      const semver = require("semver");
      const seen = new Set();
      function peerClosure(dir) {
        dir = realpathSync(dir);
        confined(consumer, dir);
        if (seen.has(dir)) return;
        seen.add(dir);
        const manifest = JSON.parse(
          readFileSync(path.join(dir, "package.json"), "utf8")
        );
        for (const [name, range] of Object.entries({ ...manifest.dependencies, ...manifest.peerDependencies })) {
          let found;
          for (
            let p = dir;
            inside(consumer, p) || p === consumer;
            p = path.dirname(p)
          ) {
            const candidate = path.join(
              p,
              "node_modules",
              name,
              "package.json"
            );
            if (existsSync(candidate)) {
              found = candidate;
              break;
            }
          }
          if (!found && (manifest.peerDependenciesMeta?.[name]?.optional || manifest.optionalDependencies?.[name]))
            continue;
          assert.ok(found, `${manifest.name}: missing peer ${name}@${range}`);
          confined(consumer, found);
          const dep = JSON.parse(readFileSync(found, "utf8"));
          assert.ok(
            (semver.validRange(range) && semver.satisfies(dep.version, range, { includePrerelease: true })),
            `${manifest.name}: incompatible peer ${name}@${dep.version}, expected ${range}`
          );
          peerClosure(path.dirname(found));
        }
      }
      peerClosure(
        path.join(consumer, "node_modules/@cogni-dao/knowledge-base-ui")
      );
      function checkInstalledPeers(modules) {
        if (!existsSync(modules)) return;
        for (const entry of readdirSync(modules, { withFileTypes: true })) {
          if (entry.name.startsWith(".")) continue;
          const candidate = path.join(modules, entry.name);
          if (entry.name.startsWith("@")) {
            checkInstalledPeers(candidate);
          } else if (existsSync(path.join(candidate, "package.json"))) {
            peerClosure(candidate);
            checkInstalledPeers(path.join(candidate, "node_modules"));
          }
        }
      }
      checkInstalledPeers(path.join(consumer, "node_modules"));
      // Packed siblings were extracted rather than installed by npm: verify their
      // regular dependencies too, so a missing declaration cannot hide in a tree.
      for (const name of [
        "@cogni/work-items",
        "@cogni/knowledge-store",
        "@cogni-dao/metrics",
        "@cogni-dao/ai-tools",
      ]) {
        const manifest = JSON.parse(
          readFileSync(
            path.join(consumer, "node_modules", name, "package.json"),
            "utf8"
          )
        );
        for (const [dependency, range] of Object.entries(
          manifest.dependencies || {}
        )) {
          const file = path.join(
            consumer,
            "node_modules",
            dependency,
            "package.json"
          );
          confined(consumer, file);
          const version = JSON.parse(readFileSync(file, "utf8")).version;
          assert.ok(
            semver.satisfies(version, range),
            `${name}: incompatible dependency ${dependency}@${version}, expected ${range}`
          );
        }
      }
      const probe = `import { registerHooks } from 'node:module';\nimport { fileURLToPath } from 'node:url';\nimport { realpathSync } from 'node:fs';\nconst root = realpathSync(process.cwd()) + '/';\nregisterHooks({resolve(s,c,n){const r=n(s,c); if(r.url.startsWith('file:')&&!realpathSync(fileURLToPath(r.url)).startsWith(root)) throw Error('resolution escaped consumer: '+r.url); return r;}});\nfor(const e of ['', '/knowledge', '/goals', '/work-item', '/graph-3d', '/epochs']) await import('@cogni-dao/knowledge-base-ui'+e);\n`;
      writeFileSync(path.join(consumer, "probe.mjs"), probe);
      run("node", ["probe.mjs"], consumer);
      const aiManifest = JSON.parse(readFileSync(path.join(consumer, "node_modules/@cogni-dao/ai-tools/package.json"), "utf8"));
      const jsEntries = Object.entries(aiManifest.exports).filter(([, target]) => typeof target === "object" && typeof target.import === "string").map(([entry]) => entry === "." ? "@cogni-dao/ai-tools" : `@cogni-dao/ai-tools/${entry.slice(2)}`);
      assert.ok(jsEntries.length > 0);
      const browserSource = jsEntries.map((entry, i) => `import * as e${i} from ${JSON.stringify(entry)};`).join("\n") + `\nglobalThis.__packedExports = [${jsEntries.map((_, i) => `e${i}`).join(",")}];`;
      writeFileSync(path.join(consumer, "ai-browser.mjs"), browserSource);
      run(path.join(consumer, "node_modules/.bin/esbuild"), ["ai-browser.mjs", "--bundle", "--platform=browser", "--format=iife", "--outfile=ai-browser.js", "--metafile=ai-meta.json"], consumer);
      const aiMeta = JSON.parse(readFileSync(path.join(consumer, "ai-meta.json"), "utf8"));
      for (const input of Object.keys(aiMeta.inputs)) confined(consumer, path.resolve(consumer, input));
      const { JSDOM } = require("jsdom");
      const dom = new JSDOM("", { runScripts: "outside-only", url: "https://example.test/" });
      dom.window.eval(readFileSync(path.join(consumer, "ai-browser.js"), "utf8"));
      assert.equal(dom.window.__packedExports.length, jsEntries.length);
      const probeAi = `import { registerHooks } from 'node:module';\nimport { fileURLToPath } from 'node:url';\nimport { realpathSync } from 'node:fs';\nconst root = realpathSync(process.cwd()) + '/';\nregisterHooks({resolve(s,c,n){const r=n(s,c);if(r.url.startsWith('file:')&&!realpathSync(fileURLToPath(r.url)).startsWith(root))throw Error('resolution escaped consumer: '+r.url);return r;}});\nconst keys=[];for(const e of ${JSON.stringify(jsEntries)}) {const m=await import(e);if(!Object.keys(m).length)throw Error('empty entry '+e);keys.push(Object.keys(m).sort())}console.log(JSON.stringify(keys));\n`;
      writeFileSync(path.join(consumer, "ai-probe.mjs"), probeAi);
      const nodeKeys = JSON.parse(run("node", ["ai-probe.mjs"], consumer));
      for (let i = 0; i < nodeKeys.length; i++) assert.deepEqual(Object.keys(dom.window.__packedExports[i]).sort(), nodeKeys[i]);
      const api = dom.window.__packedExports[0];
      const at = "2026-11-12T00:00:00.000Z";
      const id = "123e4567-e89b-42d3-a456-426614174000";
      const target = { value: 1, unit: "ratio" };
      const binding = { metricId: "measured", comparator: "gte", target };
      const measured = { status: "on_track", reason: null, value: 2, unit: "ratio", observationId: id, observedAt: at, comparator: "gte", target, deadline: null, pace: { observed: 2, needed: 1 }, futureAssessment: "keep" };
      const unknown = { status: "building", reason: "insufficient_history", value: null, unit: "ratio", observationId: null, observedAt: null, comparator: "gte", target, deadline: null, pace: { observed: null, needed: null } };
      const latest = { viewState: "ok", value: 2, unit: "ratio", observedAt: at, reason: null };
      const brief = { summary: "Counts useful work", justification: "Shows progress" };
      const chart = { metricId: "measured", unit: "ratio", from: at, to: at, step: "1d", buckets: [{ start: at, end: at, status: "ok", value: 2, observationId: id }] };
      const recent = { ...chart, step: "1h", futureChart: "keep" };
      const source = {
        asOf: at, environment: "local", futureDiagnostic: { reason: "unknown" },
        stale: { reason: "fresh_read_failed", ageSeconds: 5 }, servedTruncated: true,
        orphans: [{ metricId: "orphan", title: "Orphan", kpi: "other", reason: "serves_unknown_kpi", assessment: measured, latest, brief }],
        unbound: [{ metric: { id: "unbound", title: "Unbound", calculatorId: "work.count@1", brief }, assessment: null, latest }],
        goals: [{ id: "goal-local", title: "Goal", evaluateAt: null, configurationError: false, futureGoal: "keep", moreHypotheses: false, hypothesesUnavailable: false,
          hypotheses: [{ id: "bet", title: "Bet", evaluateAt: null, predictions: [{ binding, baselineValue: 1, baselineAt: at, assessment: measured, viewState: "ok" }], outcome: { id: "outcome", title: "Outcome", supports: true } }],
          kpis: [
            { binding, metric: { id: "measured", title: "Measured", calculatorId: "work.count@1", cadenceSeconds: 3600, maxAgeSeconds: 7200, brief }, assessment: measured, viewState: "ok", trend: chart, recent, futureKpi: { note: "keep" }, served: [{ metric: { id: "served", title: "Served", calculatorId: "work.count@1", role: "input", brief }, assessment: measured, latest }] },
            { binding: { ...binding, metricId: "unknown" }, metric: null, assessment: unknown, viewState: "unavailable", trend: null, recent: null, served: [] },
          ],
        }],
      };
      const before = structuredClone(source);
      const expectedNone = structuredClone(source);
      expectedNone.historyMode = "none";
      expectedNone.goals[0].kpis[0].trend = null;
      expectedNone.goals[0].kpis[0].recent = null;
      const expectedFull = { ...structuredClone(source), historyMode: "full" };
      const nodeToolProbe = `import assert from 'node:assert/strict';\nimport { createMetricTools } from '@cogni-dao/ai-tools';\nconst source=${JSON.stringify(source)};const before=structuredClone(source);const expectedNone=${JSON.stringify(expectedNone)};const expectedFull=${JSON.stringify(expectedFull)};\nconst tool=createMetricTools(()=>undefined,{goalProgress:async()=>source}).tools.find(t=>t.contract.name==='core__goal_progress');assert.ok(tool);\nassert.deepEqual(await tool.implementation.execute({}),expectedNone);assert.deepEqual(await tool.implementation.execute({history:'none'}),expectedNone);assert.deepEqual(await tool.implementation.execute({history:'full'}),expectedFull);assert.deepEqual(source,before);\n`;
      writeFileSync(path.join(consumer, "node-tool-probe.mjs"), nodeToolProbe);
      run("node", ["node-tool-probe.mjs"], consumer);
      const tool = api.createMetricTools(() => undefined, { goalProgress: async () => source }).tools.find((t) => t.contract.name === "core__goal_progress");
      assert.ok(tool);
      const plain = (value) => JSON.parse(JSON.stringify(value));
      assert.deepEqual(plain(await tool.implementation.execute({})), expectedNone);
      assert.deepEqual(plain(await tool.implementation.execute({ history: "none" })), expectedNone);
      assert.deepEqual(plain(await tool.implementation.execute({ history: "full" })), expectedFull);
      assert.deepEqual(source, before);
      const rootProgressProbe = `import { projectGoalsProgressHistory as root, MetricError as rootError } from '@cogni-dao/metrics';\nimport { projectGoalsProgressHistory as sub, readGoalsProgress } from '@cogni-dao/metrics/progress';\nimport { MetricError as contractError } from '@cogni-dao/metrics/contracts';\nif(root!==sub || rootError!==contractError || typeof readGoalsProgress!=='function') throw Error('metrics export mismatch');\n`;
      writeFileSync(path.join(consumer, "metrics-probe.mjs"), rootProgressProbe);
      run("node", ["metrics-probe.mjs"], consumer);
      dom.window.close();
      const pkg = path.join(
        consumer,
        "node_modules/@cogni-dao/knowledge-base-ui"
      );
      assert.deepEqual(
        readFileSync(path.join(pkg, "tailwind-source.css")),
        readFileSync(path.join(ui, "tailwind-source.css"))
      );
      assert.ok(
        readdirSync(path.join(pkg, "dist")).some((f) =>
          /^chunk-.*\.js$/.test(f)
        )
      );
      writeFileSync(
        path.join(consumer, "browser.mjs"),
        'import * as epochs from "@cogni-dao/knowledge-base-ui/epochs"; console.log(epochs);\n'
      );
      run(
        path.join(consumer, "node_modules/.bin/esbuild"),
        [
          "browser.mjs",
          "--bundle",
          "--platform=browser",
          "--format=esm",
          "--outfile=browser.js",
          "--metafile=meta.json",
        ],
        consumer
      );
      const meta = JSON.parse(
        readFileSync(path.join(consumer, "meta.json"), "utf8")
      );
      for (const input of Object.keys(meta.inputs))
        confined(consumer, path.resolve(consumer, input));
      const tsc = path.join(consumer, "node_modules/.bin/tsc");
      const files = run(
        tsc,
        ["-p", "tsconfig.json", "--listFilesOnly"],
        consumer
      );
      for (const file of files.trim().split("\n")) confined(consumer, file);
      const full = spawnSync(
        tsc,
        ["-p", "tsconfig.json", "--pretty", "false"],
        { cwd: consumer, encoding: "utf8", timeout: 120000 }
      );
      if (full.error) throw full.error;
      const diagnostics = (full.stdout + full.stderr).trim();
      console.log(
        `Full declaration diagnostics (exit ${full.status}):\n${diagnostics}`
      );
      const errors = diagnostics
        .split("\n")
        .filter((line) => line.includes("error TS"));
      assert.equal(full.status, 2, "unexpected full declaration result");
      assert.equal(errors.length, 7, "changed third-party diagnostic count");
      assert.equal(
        errors.filter(
          (e) =>
            e.includes("node_modules/@dnd-kit/core/") &&
            e.includes("TS2503") &&
            e.includes("JSX")
        ).length,
        6
      );
      assert.equal(
        errors.filter(
          (e) =>
            e.includes("node_modules/recharts/") &&
            e.includes("TS7016") &&
            e.includes("lodash")
        ).length,
        1
      );
      run(
        tsc,
        ["-p", "tsconfig.json", "--skipLibCheck", "true", "--pretty", "false"],
        consumer
      );
    } finally {
      rmSync(consumer, { recursive: true, force: true });
    }
  }
);
