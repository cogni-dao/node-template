// Outcome tests for the node-ci scripts (classifier, unit runner). Each case names the defect it catches: a wrong
// scope either skips tests a PR can break (false green) or runs everything for nothing.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { classifyFiles, decide, parseTestChain, selectUnitFilters } from "./classify-ci-scope.mjs";
import {
  canInterpretFullTestScript,
  isPlainVitestRunScript,
  parseVitestShard,
  planUnitShard,
  pureChain,
  resolveShardedPackage,
  selectUnitRun,
  SHARDED_APP_PACKAGE,
  unitPackageArgs,
} from "./run-unit-tests.mjs";
import { findUndeclaredWorkspaceEdges } from "./workspace-edges.mjs";

const DIRS = ["app", "graphs", "packages/ids", "packages/metrics"];
const scopeOf = (files) => classifyFiles(files, DIRS).scope;

const CASES = [
  // Defect: docs-only PRs keep paying for install + build + tests.
  ["docs and markdown only is docs-only", () => assert.equal(scopeOf(["docs/spec/overview.png", "packages/ids/README.md"]), "docs-only")],
  // Defect: a unit test reads root CLAUDE.md/AGENTS.md, so skipping unit on their edit is a false green.
  ["root CLAUDE.md is not docs-only", () => assert.notEqual(scopeOf(["CLAUDE.md"]), "docs-only")],
  // Defect: a workflow, script or lockfile change scoped down hides breakage in every package.
  ...[".github/workflows/ci.yaml", "scripts/ci/x.mjs", "pnpm-lock.yaml", "package.json", "tsconfig.base.json", "packages/ids/tsconfig.json"].map((file) => [
    `${file} runs full`,
    () => assert.equal(scopeOf([file, "packages/ids/src/a.ts"]), "full"),
  ]),
  // Defect: a file no package owns (config, infra) can be read by path from a test.
  ["a file outside every workspace package runs full", () => assert.equal(scopeOf(["infra/x.yaml"]), "full")],
  // Defect: fail-open on an empty or unreadable diff.
  ["an empty diff runs full", () => assert.equal(scopeOf([]), "full")],
  // Defect: a doc riding along with code must not hide the code change.
  ["docs plus a package change is affected, naming the package", () => {
    const result = classifyFiles(["docs/diagram.png","packages/ids/src/a.ts"], DIRS);
    assert.equal(result.scope, "affected");
    assert.deepEqual(result.packages, ["packages/ids"]);
  }],
  // Defect: the curated chain stops owning what runs, or selection reorders/invents packages.
  ["unit selection is the curated chain intersected with the affected set, in chain order", () => {
    const chain = parseTestChain('node a && pnpm --filter @x/b test && pnpm --filter @x/a test && pnpm --filter "@x/c" test');
    assert.deepEqual(chain, ["@x/b", "@x/a", "@x/c"]);
    assert.deepEqual(selectUnitFilters(chain, ["@x/c", "@x/b", "@x/not-in-chain"]), ["@x/b", "@x/c"]);
  }],
  // Defect: a package test importing another package's source by path is invisible to pnpm's
  // graph, so an app-only change would skip that test (false green). Declared (even aliased) is fine.
  ["an undeclared cross-package relative import is found; a declared or aliased one is not", () => {
    const pkgs = [
      { name: "@x/app", dir: "app" },
      { name: "@x/lib", dir: "packages/lib" },
      { name: "@x/ui", dir: "packages/ui" },
    ];
    const manifests = {
      "app/package.json": { dependencies: { "@x/ui-alias": "workspace:@x/ui@*" } },
      "packages/lib/package.json": {},
      "packages/ui/package.json": {},
    };
    const sources = {
      "packages/ui/tests/a.test.ts": 'import { f } from "../../../app/src/f";',
      "app/tests/b.test.ts": 'import { g } from "../../packages/ui/src/g";\nimport { h } from "../../packages/lib/src/h";',
    };
    const read = (file) => (manifests[file] ? JSON.stringify(manifests[file]) : sources[file]);
    const edges = findUndeclaredWorkspaceEdges(pkgs, Object.keys(sources), read);
    assert.equal(edges.length, 2);
    assert.ok(edges.some((e) => e.startsWith("packages/ui/tests/a.test.ts") && e.includes("@x/app")));
    assert.ok(edges.some((e) => e.startsWith("app/tests/b.test.ts") && e.includes("@x/lib")));
  }],
  // Defect: any path through main() that is not a clean PR classification must be `full`:
  // the merge queue, main, a throwing classifier, an unresolvable base. A smaller scope there is a false green.
  ["merge_group, push, a thrown error and an unresolvable base all decide full", () => {
    const boom = () => {
      throw new Error("boom");
    };
    assert.equal(decide({ CI_EVENT: "merge_group" }, () => ({ scope: "docs-only" })).scope, "full");
    assert.equal(decide({ CI_EVENT: "push" }, () => ({ scope: "docs-only" })).scope, "full");
    assert.equal(decide({ CI_EVENT: "pull_request" }, boom).scope, "full");
    const out = join(mkdtempSync(join(tmpdir(), "ci-scope-")), "out");
    spawnSync(process.execPath, [fileURLToPath(new URL("./classify-ci-scope.mjs", import.meta.url))], {
      env: { ...process.env, CI_EVENT: "pull_request", BASE_REF: "no-such-branch-for-test", GITHUB_OUTPUT: out },
    });
    assert.match(readFileSync(out, "utf8"), /^scope=full$/m);
  }],
  // Defect: the runner re-implements a root `test` script that also does something else (a build, a
  // lint), so that step silently stops running. Anything but plain package steps runs as `pnpm test`.
  ["only a plain package chain is interpreted", () => {
    const guard = "node scripts/check-test-filters.mjs";
    assert.deepEqual(pureChain(`${guard} && pnpm --filter @x/a test && pnpm --filter "@x/b" test`), ["@x/a", "@x/b"]);
    assert.equal(pureChain("pnpm --filter @x/a test && pnpm lint"), null);
    assert.equal(pureChain("pnpm --filter @x/a test:ci"), null);
    assert.equal(pureChain(undefined), null);
  }],
  // Defect: a crashed or missing classifier (empty scope) runs a subset, so the merge queue and any
  // unscoped run would pass without the full chain. Only an explicit `affected` scope narrows.
  ["only an explicit affected scope runs a subset of the chain", () => {
    const chain = ["@x/a", "@x/b", "@x/c"];
    for (const scope of [undefined, "", "full", "docs-only"]) {
      assert.equal(selectUnitRun({ CI_SCOPE: scope, UNIT_FILTERS: "@x/b" }, chain).mode, "full", `scope ${scope}`);
    }
    const affected = selectUnitRun({ CI_SCOPE: "affected", UNIT_FILTERS: "@x/c @x/a @x/zzz" }, chain);
    assert.equal(affected.mode, "affected");
    assert.deepEqual(affected.names, ["@x/a", "@x/c"]);
    // A chain the runner cannot read is never narrowed: it runs the node's own `pnpm test:ci`.
    assert.equal(selectUnitRun({ CI_SCOPE: "affected", UNIT_FILTERS: "@x/a" }, null).mode, "full");
  }],
  // task.0339. Defect: malformed, whitespace-padded, newline-injected, overflow, or out-of-range
  // VITEST_SHARD values silently run the wrong slice or bypass validation.
  ["VITEST_SHARD is strictly validated and empty/undefined means unsharded", () => {
    assert.equal(parseVitestShard(undefined), null);
    assert.equal(parseVitestShard(""), null);
    assert.deepEqual(parseVitestShard("1/1"), { index: 1, total: 1, raw: "1/1" });
    assert.deepEqual(parseVitestShard("1/3"), { index: 1, total: 3, raw: "1/3" });
    assert.deepEqual(parseVitestShard("2/3"), { index: 2, total: 3, raw: "2/3" });
    assert.deepEqual(parseVitestShard("3/3"), { index: 3, total: 3, raw: "3/3" });
    assert.deepEqual(parseVitestShard("10/12"), { index: 10, total: 12, raw: "10/12" });
    for (const bad of [
      "0/3",
      "4/3",
      "01/3",
      "1/03",
      "1/0",
      "-1/3",
      "1.5/3",
      "1",
      "1/",
      "/3",
      "a/b",
      "1/3/3",
      " 1/3",
      "1/3 ",
      "1/3\n",
      "   ",
      "1/1000000000",
    ]) {
      assert.throws(() => parseVitestShard(bad), /VITEST_SHARD/, JSON.stringify(bad));
    }
    const res = spawnSync(process.execPath, [fileURLToPath(new URL("./run-unit-tests.mjs", import.meta.url))], {
      env: { ...process.env, VITEST_SHARD: "4/3" },
      encoding: "utf8",
    });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /VITEST_SHARD/);
    const resBad = spawnSync(process.execPath, [fileURLToPath(new URL("./run-unit-tests.mjs", import.meta.url))], {
      env: { ...process.env, VITEST_SHARD: "bad" },
      encoding: "utf8",
    });
    assert.notEqual(resBad.status, 0);
    assert.match(resBad.stderr, /VITEST_SHARD/);
  }],
  // Defect: shard 1/N..N/N either skips a small package, duplicates a small package across shards,
  // or passes --shard to a small package with 1-2 files. Union must equal the exact full inventory.
  ["shard 1/N runs non-app packages once; k>1 skips them and shards only the heavy app package", () => {
    const chain = [
      "@cogni/poly-graphs",
      SHARDED_APP_PACKAGE,
      "@cogni/poly-market-provider",
      "@cogni/poly-ai-tools",
    ];
    assert.deepEqual(
      planUnitShard(chain, null),
      chain.map((name) => ({ name, shard: null }))
    );
    for (const total of [2, 3, 4]) {
      const nonAppRuns = new Map();
      const appShards = [];
      for (let index = 1; index <= total; index += 1) {
        const steps = planUnitShard(chain, parseVitestShard(`${index}/${total}`));
        if (index === 1) {
          assert.deepEqual(steps, [
            { name: "@cogni/poly-graphs", shard: null },
            { name: SHARDED_APP_PACKAGE, shard: `1/${total}` },
            { name: "@cogni/poly-market-provider", shard: null },
            { name: "@cogni/poly-ai-tools", shard: null },
          ]);
        } else {
          assert.deepEqual(steps, [{ name: SHARDED_APP_PACKAGE, shard: `${index}/${total}` }]);
        }
        for (const step of steps) {
          if (step.name === SHARDED_APP_PACKAGE) appShards.push(step.shard);
          else nonAppRuns.set(step.name, (nonAppRuns.get(step.name) ?? 0) + 1);
        }
      }
      assert.deepEqual([...nonAppRuns.keys()].sort(), [
        "@cogni/poly-ai-tools",
        "@cogni/poly-graphs",
        "@cogni/poly-market-provider",
      ]);
      assert.ok([...nonAppRuns.values()].every((count) => count === 1), `non-app ran once for N=${total}`);
      assert.deepEqual(
        appShards,
        Array.from({ length: total }, (_, i) => `${i + 1}/${total}`)
      );
    }
    // Affected scope without the heavy app package runs small packages on shard 1/N and skips k>1.
    const affected = selectUnitRun({ CI_SCOPE: "affected", UNIT_FILTERS: "@cogni/poly-graphs @cogni/poly-ai-tools" }, chain);
    assert.deepEqual(planUnitShard(affected.names, parseVitestShard("1/3")), [
      { name: "@cogni/poly-graphs", shard: null },
      { name: "@cogni/poly-ai-tools", shard: null },
    ]);
    assert.deepEqual(planUnitShard(affected.names, parseVitestShard("2/3")), []);
    // Safe fallback when no package is eligible for sharding: run all on 1/N, skip k>1.
    assert.deepEqual(planUnitShard(chain, parseVitestShard("1/3"), null), chain.map((name) => ({ name, shard: null })));
    assert.deepEqual(planUnitShard(chain, parseVitestShard("2/3"), null), []);
  }],
  // Defect: pnpm 9 rejects `pnpm --filter <pkg> test --shard=...` as an unknown pnpm option.
  ["unitPackageArgs uses pnpm run test --shard=k/n only when sharded", () => {
    assert.deepEqual(unitPackageArgs("@cogni/poly-graphs", null), ["--filter", "@cogni/poly-graphs", "test"]);
    assert.deepEqual(unitPackageArgs(SHARDED_APP_PACKAGE, null), ["--filter", SHARDED_APP_PACKAGE, "test"]);
    assert.deepEqual(unitPackageArgs(SHARDED_APP_PACKAGE, "2/3"), [
      "--filter",
      SHARDED_APP_PACKAGE,
      "run",
      "test",
      "--shard=2/3",
    ]);
  }],
  // Defect: interpreting scripts.test on a full sharded run silently drops extra commands in test:ci.
  ["full sharded runs interpret scripts.test only when test:ci matches it", () => {
    assert.equal(canInterpretFullTestScript({ test: "pnpm --filter @x/a test" }), true);
    assert.equal(canInterpretFullTestScript({ test: "pnpm --filter @x/a test", "test:ci": "pnpm test" }), true);
    assert.equal(canInterpretFullTestScript({ test: "pnpm --filter @x/a test", "test:ci": "  pnpm test  " }), true);
    assert.equal(
      canInterpretFullTestScript({ test: "pnpm --filter @x/a test", "test:ci": "pnpm --filter @x/a test" }),
      true
    );
    assert.equal(
      canInterpretFullTestScript({ test: "pnpm --filter @x/a test", "test:ci": "pnpm test && pnpm test:extra" }),
      false
    );
  }],
  // Defect: passing --shard to a chained or shell-metacharacter test script breaks or runs partially.
  ["resolveShardedPackage splits only a plain single vitest run script", () => {
    assert.equal(isPlainVitestRunScript("vitest run"), true);
    assert.equal(isPlainVitestRunScript("vitest run --config vitest.config.ts"), true);
    for (const bad of [
      "vitest",
      "node --test",
      "vitest run && echo ok",
      "vitest run & echo ok",
      "vitest run; id",
      "vitest run | tee out",
      "vitest run `whoami`",
      "vitest run $(id)",
      "vitest run > out",
      "vitest run -- foo",
      "vitest run\necho ok",
      "",
      undefined,
    ]) {
      assert.equal(isPlainVitestRunScript(bad), false, String(bad));
    }
    const chain = ["@x/lib", SHARDED_APP_PACKAGE];
    assert.equal(
      resolveShardedPackage(chain, "/repo", (p) =>
        p === "app/package.json" ? { name: SHARDED_APP_PACKAGE, scripts: { test: "vitest run" } } : null
      ),
      SHARDED_APP_PACKAGE
    );
    assert.equal(
      resolveShardedPackage(chain, "/repo", (p) =>
        p === "app/package.json" ? { name: SHARDED_APP_PACKAGE, scripts: { test: "vitest run && echo extra" } } : null
      ),
      null
    );
    assert.equal(
      resolveShardedPackage(["@x/lib", "@x/custom-app"], "/repo", (p) =>
        p === "app/package.json" ? { name: "@x/custom-app", scripts: { test: "vitest run" } } : null
      ),
      "@x/custom-app"
    );
    assert.equal(
      resolveShardedPackage(["@x/lib", "@x/custom-app"], "/repo", () => null),
      null
    );
  }],
];

let failed = 0;
for (const [name, run] of CASES) {
  try {
    run();
    console.log(`ok - ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`not ok - ${name}\n${error.message}`);
  }
}
process.exit(failed === 0 ? 0 : 1);
