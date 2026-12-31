// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@github/actions/node-ci/scripts/run-unit-tests`
 * Purpose: Run only the unit packages a PR affected, in the order the root `test` script runs them; every other event and scope runs the node's own `pnpm test:ci`. With opt-in `VITEST_SHARD=k/n`, shard only the heavy app package across `1..n` and run non-app packages once on shard `1/n` (task.0127, story.0052, task.0339).
 * Scope: Reads the root `test` and `test:ci` scripts, `$UNIT_FILTERS` from classify-ci-scope.mjs, and optional `$VITEST_SHARD`. Runs `pnpm --filter <name> test` (or `run test --shard=k/n` for the sharded app package).
 * Invariants:
 *   - FULL_UNLESS_AFFECTED: only `CI_SCOPE=affected` over a plain chain runs a subset. Any other value, empty included (a crashed classifier), runs `pnpm test:ci` when unsharded. On a `full` sharded run, the chain is interpreted only when `pureChain(scripts.test)` succeeds AND `scripts["test:ci"]` is absent, trims to `"pnpm test"`, or trims to `scripts.test`; otherwise `pnpm test:ci` runs on shard `1/n` and shards `k > 1` skip.
 *   - The chain stays owned by the node's root `test` script. A script that is anything but `pnpm --filter <pkg> test` steps (plus the optional scripts/check-test-filters.mjs guard) is not interpreted, so it also runs as `pnpm test:ci`.
 *   - SHARD_PARTITION (task.0339): `VITEST_SHARD` is empty or `<k>/<n>` (positive integers with no leading zeros, no whitespace/newlines, max 9 digits each, `1 <= k <= n`). Across `1/n..n/n`, non-app packages run once on shard `1/n` (never passed `--shard`, because tiny packages fail Vitest shard count validation) and the heavy app package runs with `--shard=k/n` only when its `scripts.test` is a plain single `vitest run` invocation (otherwise all packages run unsharded on shard `1/n`).
 *   - On the interpreted path the scripts/check-test-filters.mjs guard runs first when the node has it (unsharded or shard `1/n` only; never separately before the `pnpm test:ci` fallback), and the first failing package fails the run with its exit code.
 *   - Serial, with vitest's own worker default, on purpose (story.0052). The unit chain is CPU-bound on a 4-vCPU runner: two packages side by side each ran about 60% slower with no reliable total win (134-202s against 168-230s serial), and with every core given to vitest across two packages @cogni-dao/knowledge-base-ui failed a 5s test timeout under the oversubscription. A flake costs more than the seconds.
 * Side-effects: IO (spawns node and pnpm, inherits stdio).
 * Links: ./classify-ci-scope.mjs, ../action.yml
 */

// biome-ignore-all lint/suspicious/noConsole: CI script

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { REPO_ROOT, workspacePackages } from "./workspace-edges.mjs";

const GUARD = "node scripts/check-test-filters.mjs";
export const SHARDED_APP_PACKAGE = "@cogni/node-template-app";

const SHARD_PATTERN = /^([1-9][0-9]*)\/([1-9][0-9]*)$/;
const PLAIN_VITEST_RUN = /^vitest\s+run(?:\s+[\w@./:=,"'-]+)*$/;
const SHELL_META = /[\r\n&;|`<>]|\$\(|(?:^|\s)--(?:\s|$)/;

/** The chain's package names in order, or null when the script is not a pure filter chain. */
export function pureChain(testScript) {
  const names = [];
  for (const part of String(testScript ?? "").split("&&").map((piece) => piece.trim())) {
    const step = /^pnpm --filter ("?)(\S+?)\1 test$/.exec(part);
    if (step) names.push(step[2]);
    else if (part !== GUARD) return null;
  }
  return names.length > 0 ? names : null;
}

/** What to run: the affected subset only for an explicit `affected` scope over a plain chain, otherwise `pnpm test:ci`. */
export function selectUnitRun(env, chain) {
  if (chain === null || env.CI_SCOPE !== "affected") return { mode: "full", names: [] };
  const wanted = new Set((env.UNIT_FILTERS ?? "").split(/\s+/).filter(Boolean));
  return { mode: "affected", names: chain.filter((name) => wanted.has(name)) };
}

/** Parse `VITEST_SHARD` strictly (`<k>/<n>`, no whitespace/newlines, max 9 digits, `1 <= k <= n`). Returns `null` when empty/undefined. */
export function parseVitestShard(value) {
  if (value === undefined || value === "") return null;
  if (typeof value !== "string") {
    throw new Error(`VITEST_SHARD must be a string matching ^[1-9][0-9]*/[1-9][0-9]*$, got ${typeof value}`);
  }
  const match = SHARD_PATTERN.exec(value);
  if (!match) {
    throw new Error(`VITEST_SHARD must match ^[1-9][0-9]*/[1-9][0-9]*$ with no whitespace, got ${JSON.stringify(value)}`);
  }
  if (match[1].length > 9 || match[2].length > 9) {
    throw new Error(`VITEST_SHARD digits exceed 9-digit limit, got ${JSON.stringify(value)}`);
  }
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (index < 1 || index > total) {
    throw new Error(`VITEST_SHARD must satisfy 1 <= k <= n, got ${JSON.stringify(value)}`);
  }
  return { index, total, raw: `${index}/${total}` };
}

/** True when interpreting `scripts.test` on a `full` sharded run drops nothing from `scripts["test:ci"]`. */
export function canInterpretFullTestScript(scripts) {
  const testCi = scripts?.["test:ci"];
  if (testCi === undefined || testCi === null) return true;
  const trimmedCi = String(testCi).trim();
  if (trimmedCi === "") return true;
  const trimmedTest = String(scripts?.test ?? "").trim();
  return trimmedCi === "pnpm test" || trimmedCi === trimmedTest;
}

/** True only for a plain single `vitest run <flags>` script with no shell metacharacters or standalone `--`. */
export function isPlainVitestRunScript(script) {
  if (typeof script !== "string") return false;
  const text = script.trim();
  if (text === "" || SHELL_META.test(text)) return false;
  return PLAIN_VITEST_RUN.test(text);
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Resolve the single heavy app package eligible for `--shard`: `SHARDED_APP_PACKAGE` if in `chain`,
 * otherwise `app/package.json`'s `name` if in `chain`. Returns `null` unless its `scripts.test` is a
 * plain single `vitest run` invocation (fail-closed: all packages then run unsharded on shard `1/n`).
 */
export function resolveShardedPackage(
  chain,
  repoRoot = REPO_ROOT,
  readPkg = (relPath) => readJsonSafe(resolve(repoRoot, relPath)),
  listWorkspaces = workspacePackages
) {
  const appPkg = readPkg("app/package.json");
  if (chain.includes(SHARDED_APP_PACKAGE)) {
    let targetPkg = appPkg?.name === SHARDED_APP_PACKAGE ? appPkg : null;
    if (!targetPkg) {
      try {
        const ws = listWorkspaces().find((candidate) => candidate.name === SHARDED_APP_PACKAGE);
        if (ws) targetPkg = readPkg(`${ws.dir}/package.json`);
      } catch {
        targetPkg = null;
      }
    }
    return isPlainVitestRunScript(targetPkg?.scripts?.test) ? SHARDED_APP_PACKAGE : null;
  }
  if (typeof appPkg?.name === "string" && chain.includes(appPkg.name) && isPlainVitestRunScript(appPkg.scripts?.test)) {
    return appPkg.name;
  }
  return null;
}

/** Plan the packages this shard executes, keeping chain order. Non-app packages run on shard `1/n` only. */
export function planUnitShard(names, shard, shardedPackage = SHARDED_APP_PACKAGE) {
  if (!shard) return names.map((name) => ({ name, shard: null }));
  const steps = [];
  for (const name of names) {
    if (shardedPackage && name === shardedPackage) {
      steps.push({ name, shard: shard.raw });
    } else if (shard.index === 1) {
      steps.push({ name, shard: null });
    }
  }
  return steps;
}

/** Exact pnpm args for one package. Uses `run test --shard=...` because pnpm 9 intercepts `test --shard=...`. */
export function unitPackageArgs(name, shard) {
  if (!shard) return ["--filter", name, "test"];
  return ["--filter", name, "run", "test", `--shard=${shard}`];
}

function run(cmd, args) {
  const result = spawnSync(cmd, args, { cwd: REPO_ROOT, stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function main() {
  let shard = null;
  try {
    shard = parseVitestShard(process.env.VITEST_SHARD);
  } catch (error) {
    console.error(`::error::run-unit-tests: ${error.message}`);
    process.exit(1);
  }

  const rootScripts = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8")).scripts ?? {};
  const chain = pureChain(rootScripts.test);
  const selected = selectUnitRun(process.env, chain);

  if (selected.mode === "full" && shard === null) {
    run("pnpm", ["test:ci"]);
    return;
  }
  if (selected.mode === "full" && (chain === null || !canInterpretFullTestScript(rootScripts))) {
    if (shard.index === 1) {
      console.log(`run-unit-tests: non-interpretable full chain on shard ${shard.raw}; running pnpm test:ci unsharded`);
      run("pnpm", ["test:ci"]);
    } else {
      console.log(`run-unit-tests: non-interpretable full chain skipped on shard ${shard.raw} (runs once on shard 1/${shard.total})`);
    }
    return;
  }

  const targetNames = selected.mode === "full" ? chain : selected.names;
  const shardedPackage = shard ? resolveShardedPackage(chain) : SHARDED_APP_PACKAGE;
  const steps = planUnitShard(targetNames, shard, shardedPackage);

  if ((shard === null || shard.index === 1) && existsSync(resolve(REPO_ROOT, "scripts/check-test-filters.mjs"))) {
    run("node", ["scripts/check-test-filters.mjs"]);
  }
  console.log(`run-unit-tests: ${selected.mode} chain${shard ? `, shard ${shard.raw}` : ""}, ${steps.length} package(s)`);
  if (steps.length === 0) {
    console.log("run-unit-tests: no curated unit package falls to this run");
  }
  for (const { name, shard: stepShard } of steps) {
    console.log(`::group::unit tests: ${name}${stepShard ? ` --shard=${stepShard}` : ""}`);
    run("pnpm", unitPackageArgs(name, stepShard));
    console.log("::endgroup::");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
