// Self-tests for check-node-ci-workflow.mjs.
//
// WHY THIS FILE EXISTS: the checker's whole purpose is to prove that every context
// named in .cogni/repo-policy.json is actually emitted, on review events, by exactly
// one job that cannot skip. A checker that silently stops catching drift is worse than
// no checker — it reports "protected" while a spawned node's required check never
// reports and its default branch deadlocks. A green run against the current tree
// proves nothing about that; only a mutation that MUST fail does.
//
// Each case mutates a throwaway copy of the real workflow/policy files and asserts the
// checker exits non-zero with a recognisable message.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CHECKER = join(REPO_ROOT, "scripts", "check-node-ci-workflow.mjs");
const ACTION = ".github/actions/node-ci/action.yml";
// node-template carries the action; a fleet node pins it by SHA and has no such file, so the cases that
// mutate the action are template-only and every other case must still run unchanged in a fleet repo.
const HAS_ACTION = existsSync(join(REPO_ROOT, ACTION));
const REPO_SPEC_ACTION = ".github/actions/node-repo-spec-setup/action.yml";
const PUBLISH = ".github/workflows/publish-packages.yml";
const HAS_PUBLISH = existsSync(join(REPO_ROOT, PUBLISH));
const HAS_SHARDED_GATES = /^  unit-shard:/m.test(
  readFileSync(join(REPO_ROOT, ".github/workflows/ci.yaml"), "utf8")
);
const FILES = [
  ".github/workflows/ci.yaml",
  ...(HAS_ACTION ? [ACTION, REPO_SPEC_ACTION] : []),
  ".github/workflows/pr-build.yml",
  ".github/workflows/pr-lint.yaml",
  ...(HAS_PUBLISH ? [PUBLISH] : []),
  ".cogni/repo-policy.json",
  ...(existsSync(join(REPO_ROOT, "packages/release-train.json")) ? ["packages/release-train.json"] : []),
];

function runCheckerOn(mutate) {
  const dir = mkdtempSync(join(tmpdir(), "node-ci-policy-"));
  for (const file of FILES) {
    cpSync(join(REPO_ROOT, file), join(dir, file), { recursive: true });
  }
  mutate({
    read: (file) => readFileSync(join(dir, file), "utf8"),
    write: (file, text) => writeFileSync(join(dir, file), text),
    remove: (file) => rmSync(join(dir, file), { recursive: true, force: true }),
  });
  // The checker resolves its inputs relative to CWD, so running it from the fixture
  // dir points it at the mutated copies while `yaml` still resolves from the repo.
  const result = spawnSync(process.execPath, [CHECKER], { cwd: dir, encoding: "utf8" });
  return { code: result.status, output: `${result.stdout}${result.stderr}` };
}

const edit = (file, from, to) => ({ read, write }) => {
  const before = read(file);
  if (!before.includes(from)) throw new Error(`fixture anchor missing in ${file}: ${from}`);
  write(file, before.replace(from, to));
};
const actionEdit = (from, to) => Object.assign(edit(ACTION, from, to), { needsAction: true });

const contractInstall =
  "pnpm --filter '{./packages/repo-spec}...' --fail-if-no-match install --frozen-lockfile --ignore-scripts --config.dedupe-peer-dependents=false";
const mainCacheExport =
  "${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && format('type=gha,mode=max,scope=node-template-{0}', matrix.target.artifact) || '' }}";
const editPrBuildJob = (job, from, to) => ({ read, write }) => {
  const path = ".github/workflows/pr-build.yml";
  const before = read(path);
  const marker = `\n  ${job}:\n`;
  const index = before.indexOf(marker);
  if (index < 0 || !before.slice(index).includes(from)) throw new Error(`missing ${job} fixture`);
  write(path, before.slice(0, index) + before.slice(index).replace(from, to));
};

// Exercise a real fleet-shaped caller: remote action, no vendored node-ci action,
// and no template-only workflow-action checkout.
const fleetFixture = (change = () => {}) => (fixture) => {
  const { read, write, remove } = fixture;
  remove(ACTION);
  write(".github/workflows/ci.yaml", read(".github/workflows/ci.yaml").replaceAll(
    "uses: ./.github/actions/node-ci",
    "uses: cogni-dao/node-template/.github/actions/node-ci@e75f53a164aebbd3ec1cbdb2bd2294711cf5455e"
  ));
  const path = ".github/workflows/pr-build.yml";
  let workflow = read(path);
  const extraCheckout = /      # The action comes from the workflow commit[^]*?(?=      - name: Prepare repo-spec)/g;
  if ((workflow.match(extraCheckout) ?? []).length !== 2) throw new Error("fleet checkout fixtures missing");
  workflow = workflow.replace(extraCheckout, "");
  workflow = workflow.replaceAll(
    "uses: ./.ci-actions/.github/actions/node-repo-spec-setup",
    "uses: cogni-dao/node-template/.github/actions/node-repo-spec-setup@e75f53a164aebbd3ec1cbdb2bd2294711cf5455e"
  );
  write(path, workflow);
  change(fixture);
};

const unshardedCiFixture = (change = () => {}) => (fixture) => {
  const { read, write } = fixture;
  const path = ".github/workflows/ci.yaml";
  const before = read(path);
  const jobsStart = before.indexOf("\njobs:\n");
  if (jobsStart < 0) throw new Error("fixture anchor missing: jobs:");
  const unshardedJobs = `
jobs:
  static:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@08eba0b27e820071cde6df949e0beb9ba4906955 # v4
        with:
          fetch-depth: 0
      - uses: ./.github/actions/node-ci
        with:
          lane: static
          node_version: \${{ env.NODE_VERSION }}
  unit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@08eba0b27e820071cde6df949e0beb9ba4906955 # v4
        with:
          fetch-depth: 0
      - uses: ./.github/actions/node-ci
        with:
          lane: unit
          node_version: \${{ env.NODE_VERSION }}
  component:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@08eba0b27e820071cde6df949e0beb9ba4906955 # v4
        with:
          fetch-depth: 0
      - uses: ./.github/actions/node-ci
        with:
          lane: component
          node_version: \${{ env.NODE_VERSION }}
          doltgres_command: pnpm --filter @cogni/node-template-app test:doltgres
`;
  write(path, before.slice(0, jobsStart) + unshardedJobs);
  change(fixture);
};

const CASES = [
  {
    name: "baseline tree passes",
    mutate: () => {},
    expectExit: 0,
  },
  ...["detect", "manifest"].flatMap((job) => [
    {
      name: `${job} must call repo-spec setup`,
      mutate: editPrBuildJob(job, "uses: ./.ci-actions/.github/actions/node-repo-spec-setup", "uses: ./.ci-actions/.github/actions/wrong"),
      expectExit: 1, templateOnly: true, expectMatch: /repo-spec action/,
    },
    {
      name: `${job} setup must not be conditional`,
      mutate: editPrBuildJob(job, "      - name: Prepare repo-spec\n", "      - name: Prepare repo-spec\n        if: false\n"),
      expectExit: 1, templateOnly: true, expectMatch: /unconditional/,
    },
    {
      name: `${job} must select Node`,
      mutate: editPrBuildJob(job, "          node-version: 22", "          node-version: 24"),
      expectExit: 1, templateOnly: true, expectMatch: /Node version/,
    },
  ]),
  {
    name: "repo-spec action must exist",
    mutate: ({ remove }) => remove(REPO_SPEC_ACTION),
    expectExit: 1, templateOnly: true, expectMatch: /repo-spec action must exist/,
  },
  ...[
    ["full workspace install", contractInstall, "pnpm install --frozen-lockfile", /frozen contract install/],
    ["frozen lock", contractInstall, contractInstall.replace(" --frozen-lockfile", ""), /frozen contract install/],
    ["no match", contractInstall, contractInstall.replace(" --fail-if-no-match", ""), /frozen contract install/],
    ["Node cache", "node-version: ${{ inputs.node-version }}", "node-version: ${{ inputs.node-version }}\n        cache: pnpm", /broad Node cache/],
    ["Node pin", "actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020", "actions/setup-node@v4", /Node pin/],
    ["scoped build", "pnpm --filter '{./packages/repo-spec}' --fail-if-no-match build", "pnpm check", /contract dependency build/],
  ].map(([name, from, to, expectMatch]) => ({
    name: `repo-spec action rejects ${name}`,
    mutate: edit(REPO_SPEC_ACTION, from, to), expectExit: 1, templateOnly: true, expectMatch,
  })),
  {
    name: "workflow action must use the workflow SHA",
    mutate: editPrBuildJob("detect", "          ref: ${{ github.workflow_sha }}", "          ref: ${{ needs.resolve.outputs.checkout_ref }}"),
    expectExit: 1, templateOnly: true, expectMatch: /workflow checkout ref/,
  },
  {
    name: "workflow action checkout must not persist credentials",
    mutate: editPrBuildJob("manifest", "          persist-credentials: false", "          persist-credentials: true"),
    expectExit: 1, templateOnly: true, expectMatch: /persist-credentials/,
  },
  {
    name: "workflow action path must reject symlinks",
    mutate: editPrBuildJob("detect", "test ! -e .ci-actions && test ! -L .ci-actions", "test ! -e .ci-actions"),
    expectExit: 1, templateOnly: true, expectMatch: /action path guard/,
  },
  ...["detect", "manifest"].flatMap((job) => [
    {
      name: `${job} source checkout must use the resolved ref`,
      mutate: editPrBuildJob(job, "          ref: ${{ needs.resolve.outputs.checkout_ref }}", "          ref: main"),
      expectExit: 1, templateOnly: true, expectMatch: /source ref/,
    },
    {
      name: `${job} must use workflow repository`,
      mutate: editPrBuildJob(job, "          repository: ${{ github.repository }}", "          repository: attacker/fork"),
      expectExit: 1, templateOnly: true, expectMatch: /workflow checkout repository/,
    },
    {
      name: `${job} must not add aggregate checks`,
      mutate: editPrBuildJob(job, "      - name: Prepare repo-spec\n", "      - name: Extra check\n        run: pnpm check\n\n      - name: Prepare repo-spec\n"),
      expectExit: 1, templateOnly: true, expectMatch: /must not duplicate CI checks or tests/,
    },
  ]),
  {
    name: "workflow action must follow the resolved source checkout",
    mutate: editPrBuildJob("detect", "      - name: Checkout\n", "      - name: Renamed source checkout\n"),
    expectExit: 1, templateOnly: true, expectMatch: /Checkout|checkout and action order/,
  },
  {
    name: "repo-spec build must not be conditional",
    mutate: edit(REPO_SPEC_ACTION, "    - name: Build repo-spec\n", "    - name: Build repo-spec\n      if: false\n"),
    expectExit: 1, templateOnly: true, expectMatch: /unconditional/,
  },
  {
    name: "action install must skip lifecycle scripts",
    mutate: edit(REPO_SPEC_ACTION, contractInstall, contractInstall.replace(" --ignore-scripts", "")),
    expectExit: 1, templateOnly: true, expectMatch: /frozen contract install/,
  },
  ...["detect", "manifest"].flatMap((job) => [
    {
      name: `${job} rejects a non-root source checkout`,
      mutate: editPrBuildJob(job, "          ref: ${{ needs.resolve.outputs.checkout_ref }}", "          ref: ${{ needs.resolve.outputs.checkout_ref }}\n          path: source"),
      expectExit: 1, templateOnly: true, expectMatch: /source checkout path must use the workspace root/,
    },
    {
      name: `${job} rejects a non-root run default`,
      mutate: editPrBuildJob(job, "    runs-on: ubuntu-latest", "    defaults:\n      run:\n        working-directory: source\n    runs-on: ubuntu-latest"),
      expectExit: 1, templateOnly: true, expectMatch: /run default must use the workspace root/,
    },
  ]),
  {
    name: "explicit root source checkout is valid",
    mutate: editPrBuildJob("detect", "          ref: ${{ needs.resolve.outputs.checkout_ref }}", "          ref: ${{ needs.resolve.outputs.checkout_ref }}\n          path: ."),
    expectExit: 0, templateOnly: true,
  },
  {
    name: "manifest reader rejects a non-root working directory",
    mutate: editPrBuildJob("manifest", "      - name: Write build manifest\n", "      - name: Write build manifest\n        working-directory: source\n"),
    expectExit: 1, templateOnly: true, expectMatch: /working-directory must use the workspace root/,
  },
  {
    name: "workflow rejects a non-root run default",
    mutate: edit(".github/workflows/pr-build.yml", "jobs:\n", "defaults:\n  run:\n    working-directory: source\n\njobs:\n"),
    expectExit: 1, templateOnly: true, expectMatch: /workflow run default must use the workspace root/,
  },
  ...["Install repo-spec closure", "Build repo-spec"].map((step) => ({
    name: `${step} rejects a non-root working directory`,
    mutate: edit(REPO_SPEC_ACTION, `    - name: ${step}\n`, `    - name: ${step}\n      working-directory: source\n`),
    expectExit: 1, templateOnly: true, expectMatch: /working-directory must use the workspace root/,
  })),
  {
    name: "fleet full-SHA action before readers is valid",
    mutate: fleetFixture(), expectExit: 0, templateOnly: true,
  },
  ...["detect", "manifest"].flatMap((job) => [
    {
      name: `fleet ${job} rejects conditional checkout`,
      mutate: fleetFixture(editPrBuildJob(job, "      - name: Checkout\n", "      - name: Checkout\n        if: false\n")),
      expectExit: 1, templateOnly: true, expectMatch: /source checkout must be unconditional/,
    },
    {
      name: `fleet ${job} rejects a non-root checkout`,
      mutate: fleetFixture(editPrBuildJob(job, "          ref: ${{ needs.resolve.outputs.checkout_ref }}", "          ref: ${{ needs.resolve.outputs.checkout_ref }}\n          path: source")),
      expectExit: 1, templateOnly: true, expectMatch: /source checkout path must use the workspace root/,
    },
    {
      name: `fleet ${job} rejects setup after its reader`,
      mutate: fleetFixture(({ read, write }) => {
        const path = ".github/workflows/pr-build.yml";
        let workflow = read(path);
        const marker = `\n  ${job}:\n`;
        const start = workflow.indexOf(marker);
        const nextJob = /\n  [a-zA-Z_][\w-]*:\n/.exec(workflow.slice(start + marker.length));
        const end = nextJob ? start + marker.length + nextJob.index : -1;
        const block = end < 0 ? workflow.slice(start) : workflow.slice(start, end);
        const action = /      - name: Prepare repo-spec\n        uses: [^\n]+\n        with:\n          node-version: 22\n/;
        const match = block.match(action);
        if (!match) throw new Error(`missing ${job} remote action`);
        const reader = job === "detect" ? "      - name: Detect node image targets" : "      - name: Write build manifest";
        const withoutAction = block.replace(action, "");
        const readerIndex = withoutAction.indexOf(reader);
        if (readerIndex < 0) throw new Error(`missing ${job} reader`);
        const nextStep = withoutAction.indexOf("\n      - name:", readerIndex + reader.length);
        const insertAt = nextStep < 0 ? withoutAction.length : nextStep + 1;
        const changed = withoutAction.slice(0, insertAt) + "\n" + match[0] + withoutAction.slice(insertAt);
        workflow = workflow.slice(0, start) + changed + (end < 0 ? "" : workflow.slice(end));
        write(path, workflow);
      }),
      expectExit: 1, templateOnly: true, expectMatch: /precede the reader/,
    },
  ]),
  {
    name: "PRs must not export the trusted main image cache",
    mutate: edit(".github/workflows/pr-build.yml", mainCacheExport, "type=gha,mode=max,scope=node-template-${{ matrix.target.artifact }}"),
    expectExit: 1,
    templateOnly: true,
    expectMatch: /trusted main cache export/,
  },
  {
    name: "workflow dispatch must not become a main cache writer",
    mutate: edit(".github/workflows/pr-build.yml", mainCacheExport, mainCacheExport.replace("github.event_name == 'push' && ", "")),
    expectExit: 1,
    templateOnly: true,
    expectMatch: /trusted main cache export/,
  },
  {
    name: "the disposable image job must not restore slow Buildx teardown",
    mutate: edit(".github/workflows/pr-build.yml", "          cleanup: false", "          cleanup: true"),
    expectExit: 1,
    templateOnly: true,
    expectMatch: /ephemeral Buildx cleanup/,
  },
  {
    name: "omitting teardown must not silently move to a persistent runner",
    mutate: editPrBuildJob("build", "    runs-on: ubuntu-latest", "    runs-on: self-hosted"),
    expectExit: 1,
    expectMatch: /ephemeral image runner/,
  },
  {
    name: "a second detection step must not rerun the suite under another name",
    mutate: edit(
      ".github/workflows/pr-build.yml",
      "      - name: Detect node image targets",
      "      - name: Redundant verification\n        run: pnpm test:ci\n\n      - name: Detect node image targets"
    ),
    expectExit: 1,
    templateOnly: true,
    expectMatch: /jobs.detect must not duplicate CI checks or tests/,
  },
  {
    name: "removing detection checks must not remove the required unit suite",
    mutate: actionEdit('run: node "${{ github.action_path }}/scripts/run-unit-tests.mjs"',
      "run: echo tests skipped"
    ),
    expectExit: 1,
    expectMatch: /unit test command/,
  },
  {
    name: "schema verification remains owned by required static CI",
    mutate: actionEdit("run: pnpm db:check",
      "run: echo schema checks skipped"
    ),
    expectExit: 1,
    expectMatch: /static Database schema checks command/,
  },
  {
    name: "renaming a required job breaks the emitted context (the deadlock case)",
    mutate: edit(".github/workflows/ci.yaml", "\n  unit:\n", "\n  unit:\n    name: Unit Tests\n"),
    expectExit: 1,
    expectMatch: /required check "unit" must be emitted by exactly one job/,
  },
  {
    name: "a templated job name cannot be statically resolved",
    mutate: edit(".github/workflows/ci.yaml", "\n  static:\n", "\n  static:\n    name: static-${{ github.event_name }}\n"),
    expectExit: 1,
    expectMatch: /required check "static"/,
  },
  {
    name: "a matrix on a required job fans the context out per leg",
    mutate: edit(".github/workflows/ci.yaml", "\n  component:\n", "\n  component:\n    strategy:\n      matrix:\n        shard: [1, 2]\n"),
    expectExit: 1,
    expectMatch: /strategy\.matrix/,
  },
  {
    name: "a required check gated on upstream results can skip, and skip scores as success",
    mutate: edit(
      ".github/workflows/pr-build.yml",
      "  manifest:\n    needs: [resolve, detect, build]\n    if: always()",
      "  manifest:\n    needs: [resolve, detect, build]\n    if: |\n      always() &&\n      needs.detect.result == 'success'"
    ),
    expectExit: 1,
    expectMatch: /scores a skipped required check as SUCCESS/,
  },
  {
    // Defect: dropping the action file (and pointing the caller at a remote SHA) would otherwise read as a
    // fleet tree and switch the publish-lane checks off while the publish workflow is still present.
    name: "the publish checks still run when the action directory is removed",
    mutate: Object.assign(
      ({ read, write, remove }) => {
        remove(".github/actions");
        const ci = read(".github/workflows/ci.yaml");
        write(
          ".github/workflows/ci.yaml",
          ci.replaceAll(
            "uses: ./.github/actions/node-ci",
            "uses: cogni-dao/node-template/.github/actions/node-ci@e75f53a164aebbd3ec1cbdb2bd2294711cf5455e"
          )
        );
        const publish = read(PUBLISH);
        write(PUBLISH, publish.replace("  attestations: write", "  attestations: write\n  packages: write"));
      },
      { needsPublish: true }
    ),
    expectExit: 1,
    expectMatch: /permissions\.packages must not be granted/,
  },
  {
    name: "a policy context with no emitting job at all is rejected",
    mutate: edit(".cogni/repo-policy.json", '"manifest"]', '"manifest", "nonexistent-check"]'),
    expectExit: 1,
    expectMatch: /required check "nonexistent-check"/,
  },
  {
    name: "a --clobber in the publish lane makes a published version mutable",
    mutate: edit(
      ".github/workflows/publish-packages.yml",
      'gh release create "$RELEASE_TAG" "${{ steps.pack.outputs.tgz }}" \\',
      'gh release upload "$RELEASE_TAG" "${{ steps.pack.outputs.tgz }}" --clobber \\'
    ),
    expectExit: 1,
    templateOnly: true,
    expectMatch: /uses --clobber/,
  },
  {
    name: "a continue-on-error publish step cannot fail, so it proves nothing",
    mutate: edit(
      ".github/workflows/publish-packages.yml",
      "      - name: Attach the tarball to a Release\n        if: github.event_name == 'push'",
      "      - name: Attach the tarball to a Release\n        continue-on-error: true\n        if: github.event_name == 'push'"
    ),
    expectExit: 1,
    templateOnly: true,
    expectMatch: /continue-on-error/,
  },
  {
    name: "an ungated release step lets workflow_dispatch publish without a tag",
    mutate: edit(
      ".github/workflows/publish-packages.yml",
      "      - name: Attach the tarball to a Release\n        if: github.event_name == 'push'\n",
      "      - name: Attach the tarball to a Release\n"
    ),
    expectExit: 1,
    templateOnly: true,
    expectMatch: /publishes or attests but is not gated/,
  },
  {
    name: "deleting the required-checks gate lets an ungated commit be published",
    mutate: edit(
      ".github/workflows/publish-packages.yml",
      "      - name: Tagged commit must have passed every required check",
      "      - name: Tagged commit checks are assumed green"
    ),
    expectExit: 1,
    templateOnly: true,
    expectMatch: /Tagged commit must have passed every required check/,
  },
  {
    name: "re-adding packages: write signals a second, unreachable distribution channel",
    mutate: edit(
      ".github/workflows/publish-packages.yml",
      "  id-token: write\n  attestations: write",
      "  id-token: write\n  attestations: write\n  packages: write"
    ),
    expectExit: 1,
    templateOnly: true,
    expectMatch: /permissions\.packages must not be granted/,
  },
  {
    name: "building the artifact on a different Node major than CI gates it",
    mutate: edit(".github/workflows/publish-packages.yml", 'NODE_VERSION: "22"', 'NODE_VERSION: "24"'),
    expectExit: 1,
    templateOnly: true,
    expectMatch: /env\.NODE_VERSION must match/,
  },
  // The registry <-> tag-filter bijection. Drift in EITHER direction is silent at
  // author time and only surfaces once a tag has been pushed, which is too late.
  {
    name: "a registered package with no tag filter can never be published",
    mutate: edit(
      ".github/workflows/publish-packages.yml",
      '      - "sandbox-v*"\n',
      ""
    ),
    expectExit: 1,
    templateOnly: true,
    expectMatch: /must include the tag filter "sandbox-v\*"/,
  },
  {
    name: "a tag filter with no registry entry fires a run that selects nothing",
    mutate: edit(
      ".github/workflows/publish-packages.yml",
      '      - "knowledge-base-v*"\n',
      '      - "knowledge-base-v*"\n      - "node-core-v*"\n'
    ),
    expectExit: 1,
    templateOnly: true,
    expectMatch: /tag filter "node-core-v\*" matches no env\.PACKAGES entry/,
  },
  {
    name: "deleting a registry entry while its tag filter remains is rejected",
    mutate: edit(
      ".github/workflows/publish-packages.yml",
      '     {"name":"@cogni-dao/knowledge-base","dir":"packages/knowledge-base","tagPrefix":"knowledge-base-v"},\n',
      ""
    ),
    expectExit: 1,
    templateOnly: true,
    expectMatch: /tag filter "knowledge-base-v\*" matches no env\.PACKAGES entry/,
  },
  // The release train (hub package-release-train): five members publish only through one train tag.
  {
    name: "a train member with its own tag filter can publish alone and split the train",
    mutate: edit(
      ".github/workflows/publish-packages.yml",
      '      - "train-v*"\n',
      '      - "train-v*"\n      - "work-items-v*"\n'
    ),
    expectExit: 1,
    templateOnly: true,
    expectMatch: /lets train member @cogni-dao\/work-items publish alone/,
  },
  {
    name: "train members with no train tag filter can never be published",
    mutate: edit(".github/workflows/publish-packages.yml", '      - "train-v*"\n', ""),
    expectExit: 1,
    templateOnly: true,
    expectMatch: /push trigger must include "train-v\*"/,
  },
  {
    name: "a registry train entry that is not a train member would publish a non-member as one",
    mutate: edit(
      ".github/workflows/publish-packages.yml",
      '"tagPrefix":"sandbox-v"}',
      '"tagPrefix":"sandbox-v","train":true}'
    ),
    expectExit: 1,
    templateOnly: true,
    expectMatch: /registry train entries .* must equal packages\/release-train\.json members/,
  },
  {
    name: "an unparseable registry is rejected rather than silently skipped",
    mutate: edit(
      ".github/workflows/publish-packages.yml",
      '  PACKAGES: >-\n',
      '  PACKAGES: "not json"\n  PACKAGES_OLD: >-\n'
    ),
    expectExit: 1,
    templateOnly: true,
    expectMatch: /env\.PACKAGES must be valid JSON/,
  },
  {
    name: "a registry entry missing its dir cannot locate the package to pack",
    mutate: edit(
      ".github/workflows/publish-packages.yml",
      '{"name":"@cogni-dao/work-items","dir":"packages/work-items","tagPrefix":"work-items-v","train":true}',
      '{"name":"@cogni-dao/work-items","tagPrefix":"work-items-v","train":true}'
    ),
    expectExit: 1,
    templateOnly: true,
    expectMatch: /env\.PACKAGES\[\d+\] must declare a non-empty string "dir"/,
  },
  {
    name: "a static matrix replaces the derived one, and matrix is not available in jobs.<id>.if",
    mutate: edit(
      ".github/workflows/publish-packages.yml",
      "        pkg: ${{ fromJSON(needs.select.outputs.packages) }}",
      '        pkg:\n          - {"name":"@cogni-dao/work-items","dir":"packages/work-items","tagPrefix":"work-items-v"}'
    ),
    expectExit: 1,
    templateOnly: true,
    expectMatch: /matrix\.pkg must be derived from jobs\.select/,
  },
  {
    name: "dropping jobs.select removes the thing that narrows a tag to one package",
    mutate: edit(
      ".github/workflows/publish-packages.yml",
      "  select:\n    runs-on: ubuntu-latest\n    outputs:\n      packages: ${{ steps.select.outputs.packages }}\n",
      "  select:\n    runs-on: ubuntu-latest\n"
    ),
    expectExit: 1,
    templateOnly: true,
    expectMatch: /jobs\.select must expose a non-empty `packages` output/,
  },
  {
    name: "publish must not run without select, or the matrix resolves to nothing",
    mutate: edit(
      ".github/workflows/publish-packages.yml",
      "  publish:\n    needs: select\n",
      "  publish:\n"
    ),
    expectExit: 1,
    templateOnly: true,
    expectMatch: /jobs\.publish\.needs must include "select"/,
  },
  // Defect: narrowing the full unit step to pull requests lets the merge queue pass without
  // running the full chain, so a PR-time under-selection is never caught before merge.
  {
    name: "the full unit chain must still run on merge_group",
    mutate: actionEdit("      if: inputs.lane == 'unit' && steps.scope.outputs.scope != 'docs-only'\n",
      "      if: inputs.lane == 'unit' && steps.scope.outputs.scope != 'docs-only' && github.event_name == 'pull_request'\n"
    ),
    expectExit: 1,
    expectMatch: /unit on merge_group with scope "full".*must run exactly/,
  },
  // Defect: gating the Markdown check on scope lets a docs-only PR pass with nothing verified.
  {
    name: "markdown refs must never be gated",
    mutate: actionEdit("      if: inputs.lane == 'static'\n      shell: bash\n      run: pnpm check:markdown-refs",
      "      if: inputs.lane == 'static' && steps.scope.outputs.scope != 'docs-only'\n      shell: bash\n      run: pnpm check:markdown-refs"
    ),
    expectExit: 1,
    expectMatch: /static on pull_request with scope "docs-only".*must run exactly/,
  },
  // story.0052. Defect: a lane skips work other than the build or the unit selection, so a required
  // check reports green having run less than the merge queue expects.
  {
    name: "a lane step must not be skipped by a scope it was not designed for",
    mutate: actionEdit("      if: inputs.lane == 'static' && steps.scope.outputs.scope != 'docs-only'\n      shell: bash\n      run: pnpm typecheck",
      "      if: inputs.lane == 'static' && steps.scope.outputs.scope == 'full'\n      shell: bash\n      run: pnpm typecheck"
    ),
    expectExit: 1,
    expectMatch: /static on pull_request with scope "affected".*must run exactly/,
  },
  // Defect: a step meant for one lane runs in all three (or a lane runs another lane's check).
  {
    name: "the unit suite must stay gated to the unit lane",
    mutate: actionEdit("      if: inputs.lane == 'unit' && steps.scope.outputs.scope != 'docs-only'\n", "      if: steps.scope.outputs.scope != 'docs-only'\n"),
    expectExit: 1,
    expectMatch: /"Unit tests" must be gated to the unit lane/,
  },
  // Defect: restore-keys restores a build of DIFFERENT sources and skips the build, so a lane tests stale output.
  {
    name: "the build cache may only hit on an exact input hash",
    mutate: actionEdit("          graphs/*.tsbuildinfo\n        key:", "          graphs/*.tsbuildinfo\n        restore-keys: node-ci-build-v1-\n        key:"),
    expectExit: 1,
    expectMatch: /build_cache must not set restore-keys/,
  },
  // Defect: a moved tag changes CI under every node that pinned it without editing a workflow.
  {
    name: "a nested action must be pinned to a full commit SHA",
    mutate: actionEdit("actions/cache/restore@0057852bfaa89a56745cba8c7296529d2fc39830 # v4", "actions/cache/restore@v4"),
    expectExit: 1,
    expectMatch: /must pin actions\/cache\/restore@v4 to a full commit SHA/,
  },
  {
    name: "a caller must pin the shared action by full SHA, not a branch",
    mutate: ({ read, write }) => {
      const path = ".github/workflows/ci.yaml";
      const before = read(path);
      const pattern = /uses: (\.\/\.github\/actions\/node-ci|cogni-dao\/node-template\/\.github\/actions\/node-ci@[0-9a-f]{40})/;
      if (!pattern.test(before)) throw new Error("fixture anchor missing: node-ci uses");
      write(path, before.replace(pattern, "uses: cogni-dao/node-template/.github/actions/node-ci@main"));
    },
    expectExit: 1,
    expectMatch: /node-ci@<40-char commit SHA>/,
  },
  // Defect: FORK_FREEDOM. A secret in the shared action would fail every fork and node PR run.
  {
    name: "the shared action must not read a secret",
    mutate: actionEdit("        node-version: ${{ inputs.node_version }}\n", "        node-version: ${{ inputs.node_version }}\n        token: ${{ secrets.GITHUB_TOKEN }}\n"),
    expectExit: 1,
    expectMatch: /must not reference secrets/,
  },
  // Defect: a job running another lane's steps under this lane's required name.
  {
    name: "a job must run the lane it is named for",
    mutate: edit(".github/workflows/ci.yaml", "lane: unit", "lane: static"),
    expectExit: 1,
    expectMatch: /unit(?:-shard)? node-ci lane input/,
  },
  // Defect: a key narrowed to the lockfile hits after a package source change, so every lane tests a stale build.
  {
    name: "the build cache key must cover every build input, not only the lockfile",
    mutate: actionEdit(
      "hashFiles('packages/**', 'graphs/**', '!**/node_modules/**', '!**/dist/**', '!**/*.tsbuildinfo', '!**/*.md', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'package.json', 'tsconfig.base.json')",
      "hashFiles('pnpm-lock.yaml')"
    ),
    expectExit: 1,
    expectMatch: /build_cache key/,
  },
  // Defect: a typo in `lane` matches no lane-gated step, so the required job passes having run only setup.
  {
    name: "the action must validate its inputs before running anything",
    mutate: actionEdit("    - name: Validate inputs\n", "    - name: Check things\n"),
    expectExit: 1,
    expectMatch: /first step must be "Validate inputs"/,
  },
  // Defect: a required job that cannot fail reports green whatever its steps did.
  {
    name: "a required lane job must not continue on error",
    mutate: edit(".github/workflows/ci.yaml", "\n  unit:\n    runs-on: ubuntu-latest\n", "\n  unit:\n    runs-on: ubuntu-latest\n    continue-on-error: true\n"),
    expectExit: 1,
    expectMatch: /jobs\.unit must not set continue-on-error/,
  },
  // Defect: node-template quietly drops its schema drift guard (F2) from the reference caller.
  {
    name: "node-template must keep db:check on in its own caller",
    mutate: Object.assign(
      edit(".github/workflows/ci.yaml", "          lane: static\n", "          lane: static\n          db_check: \"false\"\n"),
      { needsAction: true }
    ),
    expectExit: 1,
    expectMatch: /static must run db:check in node-template/,
  },
  // Defect: converting a required job to a reusable-workflow call renames its check to
  // `unit / <called job>`; the required `unit` then never reports and the ruleset deadlocks.
  {
    name: "calling a reusable workflow from a required job cannot provide the bare context",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "\n  unit:\n    runs-on: ubuntu-latest\n",
      "\n  unit:\n    uses: cogni-dao/node-template/.github/workflows/ci.yml@0000000000000000000000000000000000000000\n"
    ),
    expectExit: 1,
    expectMatch: /required check "unit" must be emitted by exactly one job; found 0/,
  },
  // task.0339. Defect: dropping component_mode or vitest_shard validation lets invalid inputs silently skip or duplicate CI.
  {
    name: "validate inputs must enforce component_mode enum",
    mutate: actionEdit("case \"$COMPONENT_MODE\" in all|vitest|doltgres)", "case \"$COMPONENT_MODE\" in *)"),
    expectExit: 1,
    expectMatch: /component_mode is all\|vitest\|doltgres/,
  },
  {
    name: "validate inputs must pass VITEST_SHARD through env",
    mutate: actionEdit("        VITEST_SHARD: ${{ inputs.vitest_shard }}\n        COMPONENT_MODE:", "        COMPONENT_MODE:"),
    expectExit: 1,
    expectMatch: /passing VITEST_SHARD\/COMPONENT_MODE\/DOLTGRES_COMMAND via env/,
  },
  {
    name: "unit tests step must forward VITEST_SHARD",
    mutate: actionEdit("        UNIT_FILTERS: ${{ steps.scope.outputs.unit_filters }}\n        VITEST_SHARD: ${{ inputs.vitest_shard }}\n", "        UNIT_FILTERS: ${{ steps.scope.outputs.unit_filters }}\n"),
    expectExit: 1,
    expectMatch: /unit test VITEST_SHARD env/,
  },
  {
    name: "component tests step must forward VITEST_SHARD",
    mutate: actionEdit("    - name: Component tests (testcontainers)\n      if: inputs.lane == 'component' && steps.scope.outputs.scope != 'docs-only' && inputs.component_mode != 'doltgres'\n      shell: bash\n      env:\n        VITEST_SHARD: ${{ inputs.vitest_shard }}\n", "    - name: Component tests (testcontainers)\n      if: inputs.lane == 'component' && steps.scope.outputs.scope != 'docs-only' && inputs.component_mode != 'doltgres'\n      shell: bash\n"),
    expectExit: 1,
    expectMatch: /component test VITEST_SHARD env/,
  },
  {
    name: "component tests must not forward literal -- to vitest via pnpm test:component",
    mutate: actionEdit('pnpm run test:component --shard="$VITEST_SHARD"', 'pnpm test:component -- --shard="$VITEST_SHARD"'),
    expectExit: 1,
    expectMatch: /component test sharded command|must not use `pnpm test:component -- --shard`/,
  },
  {
    name: "doltgres acceptance must stay skipped under component_mode=vitest",
    mutate: actionEdit("if: inputs.lane == 'component' && steps.scope.outputs.scope != 'docs-only' && inputs.doltgres_command != '' && inputs.component_mode != 'vitest'", "if: inputs.lane == 'component' && steps.scope.outputs.scope != 'docs-only' && inputs.doltgres_command != ''"),
    expectExit: 1,
    expectMatch: /component_mode vitest.*must run exactly/,
  },
  {
    name: "ripgrep install must stay skipped under component_mode=doltgres",
    mutate: actionEdit("    - name: Install ripgrep\n      if: inputs.lane == 'component' && steps.scope.outputs.scope != 'docs-only' && inputs.component_mode != 'doltgres'", "    - name: Install ripgrep\n      if: inputs.lane == 'component' && steps.scope.outputs.scope != 'docs-only'"),
    expectExit: 1,
    expectMatch: /component_mode doltgres.*must run exactly/,
  },
  // task.0342. Sharded bare-gate policy checks and shell hardening.
  {
    name: "fleet sharded fixture with custom doltgres_command passes",
    mutate: fleetFixture(
      edit(
        ".github/workflows/ci.yaml",
        "doltgres_command: pnpm --filter @cogni/node-template-app test:doltgres",
        "doltgres_command: pnpm --filter @cogni/fork-app test:doltgres"
      )
    ),
    templateOnly: true,
    shardedOnly: true,
    expectExit: 0,
  },
  {
    name: "unsharded single-job ci.yaml fixture still passes",
    mutate: unshardedCiFixture(),
    templateOnly: true,
    shardedOnly: true,
    expectExit: 0,
  },
  {
    name: "single-line canonical gate run passes",
    mutate: edit(
      ".github/workflows/ci.yaml",
      '          if [ "$UNIT_RESULT" != "success" ]; then\n            echo "::error::unit-shard result was \'$UNIT_RESULT\' (expected \'success\')"\n            exit 1\n          fi',
      '          if [ "$UNIT_RESULT" != "success" ]; then echo "unit-shard failed"; exit 1; fi'
    ),
    shardedOnly: true,
    expectExit: 0,
  },
  {
    name: "canonical gate run with blank lines and full-line comments passes",
    mutate: edit(
      ".github/workflows/ci.yaml",
      '          if [ "$UNIT_RESULT" != "success" ]; then',
      '          # fail closed if any shard did not succeed\n\n          if [ "$UNIT_RESULT" != "success" ]; then'
    ),
    shardedOnly: true,
    expectExit: 0,
  },
  {
    name: "sharded unit gate missing if: always() would skip on upstream failure",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "  unit:\n    runs-on: ubuntu-latest\n    needs: [unit-shard]\n    if: always()\n",
      "  unit:\n    runs-on: ubuntu-latest\n    needs: [unit-shard]\n"
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /jobs\.unit must declare `if: always\(\)`/,
  },
  {
    name: "required check manifest with needs and no if: always() is caught",
    mutate: edit(
      ".github/workflows/pr-build.yml",
      "  manifest:\n    needs: [resolve, detect, build]\n    if: always()",
      "  manifest:\n    needs: [resolve, detect, build]"
    ),
    expectExit: 1,
    expectMatch: /required check "manifest" has `needs` without `if: always\(\)`/,
  },
  {
    name: "sharded unit gate with conditional if: would skip on upstream failure",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "  unit:\n    runs-on: ubuntu-latest\n    needs: [unit-shard]\n    if: always()\n",
      "  unit:\n    runs-on: ubuntu-latest\n    needs: [unit-shard]\n    if: needs.unit-shard.result == 'success'\n"
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /scores a skipped required check as SUCCESS/,
  },
  {
    name: "sharded component gate must not set continue-on-error",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "  component:\n    runs-on: ubuntu-latest\n    needs: [component-shard, component-doltgres]\n",
      "  component:\n    runs-on: ubuntu-latest\n    continue-on-error: true\n    needs: [component-shard, component-doltgres]\n"
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /jobs\.component must not set continue-on-error/,
  },
  {
    name: "gate step must not set if:",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "      - name: Require every unit shard to succeed\n",
      "      - name: Require every unit shard to succeed\n        if: always()\n"
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /gate step must not set `if`/,
  },
  {
    name: "gate step with expression continue-on-error must fail",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "      - name: Require every unit shard to succeed\n",
      "      - name: Require every unit shard to succeed\n        continue-on-error: ${{ true }}\n"
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /must not set continue-on-error/,
  },
  {
    name: "unit gate missing env binding must fail",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "        env:\n          UNIT_RESULT: ${{ needs.unit-shard.result }}\n",
      ""
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /must fail closed on needs\.unit-shard\.result/,
  },
  {
    name: "unit gate using inline needs expression without env binding must fail",
    mutate: edit(
      ".github/workflows/ci.yaml",
      '        env:\n          UNIT_RESULT: ${{ needs.unit-shard.result }}\n        run: |\n          if [ "$UNIT_RESULT" != "success" ]; then',
      '        run: |\n          if [ "${{ needs.unit-shard.result }}" != "success" ]; then'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /must fail closed on needs\.unit-shard\.result/,
  },
  {
    name: "unit gate checking == failure instead of != success must fail",
    mutate: edit(
      ".github/workflows/ci.yaml",
      '          if [ "$UNIT_RESULT" != "success" ]; then',
      '          if [ "$UNIT_RESULT" == "failure" ]; then'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /must fail closed on needs\.unit-shard\.result/,
  },
  {
    name: "early exit 0 before unit gate check must fail",
    mutate: edit(
      ".github/workflows/ci.yaml",
      '          if [ "$UNIT_RESULT" != "success" ]; then',
      '          exit 0\n          if [ "$UNIT_RESULT" != "success" ]; then'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /must fail closed on needs\.unit-shard\.result/,
  },
  {
    name: "exit 0 && echo skip before unit gate check must fail",
    mutate: edit(
      ".github/workflows/ci.yaml",
      '          if [ "$UNIT_RESULT" != "success" ]; then',
      '          exit 0 && echo skip\n          if [ "$UNIT_RESULT" != "success" ]; then'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /must fail closed on needs\.unit-shard\.result/,
  },
  {
    name: "bare exit before unit gate check must fail",
    mutate: edit(
      ".github/workflows/ci.yaml",
      '          if [ "$UNIT_RESULT" != "success" ]; then',
      '          exit\n          if [ "$UNIT_RESULT" != "success" ]; then'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /must fail closed on needs\.unit-shard\.result/,
  },
  {
    name: "deleting exit 1 only from component-doltgres branch must fail",
    mutate: edit(
      ".github/workflows/ci.yaml",
      '            echo "::error::component-doltgres result was \'$COMPONENT_DOLTGRES_RESULT\' (expected \'success\')"\n            exit 1',
      '            echo "::error::component-doltgres result was \'$COMPONENT_DOLTGRES_RESULT\' (expected \'success\')"'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /must fail closed on needs\.component-doltgres\.result/,
  },
  {
    name: "commented-out # exit 1 in component-doltgres branch must fail",
    mutate: edit(
      ".github/workflows/ci.yaml",
      '            echo "::error::component-doltgres result was \'$COMPONENT_DOLTGRES_RESULT\' (expected \'success\')"\n            exit 1',
      '            echo "::error::component-doltgres result was \'$COMPONENT_DOLTGRES_RESULT\' (expected \'success\')"\n            # exit 1'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /must fail closed on needs\.component-doltgres\.result/,
  },
  {
    name: 'quoted echo "would; exit 1;" in component-doltgres branch must fail',
    mutate: edit(
      ".github/workflows/ci.yaml",
      '            echo "::error::component-doltgres result was \'$COMPONENT_DOLTGRES_RESULT\' (expected \'success\')"\n            exit 1',
      '            echo "would; exit 1;"'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /must fail closed on needs\.component-doltgres\.result/,
  },
  {
    name: "multiline quoted exit 1 in component-doltgres branch must fail",
    mutate: edit(
      ".github/workflows/ci.yaml",
      '            echo "::error::component-doltgres result was \'$COMPONENT_DOLTGRES_RESULT\' (expected \'success\')"\n            exit 1',
      '            echo "would\n            exit 1\n            "'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /must fail closed on needs\.component-doltgres\.result/,
  },
  {
    name: "conditional && exit 1 in component-doltgres branch must fail",
    mutate: edit(
      ".github/workflows/ci.yaml",
      '            echo "::error::component-doltgres result was \'$COMPONENT_DOLTGRES_RESULT\' (expected \'success\')"\n            exit 1',
      '            echo "::error::component-doltgres result was \'$COMPONENT_DOLTGRES_RESULT\' (expected \'success\')"\n            false && exit 1'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /must fail closed on needs\.component-doltgres\.result/,
  },
  {
    name: "conditional || exit 1 in component-doltgres branch must fail",
    mutate: edit(
      ".github/workflows/ci.yaml",
      '            echo "::error::component-doltgres result was \'$COMPONENT_DOLTGRES_RESULT\' (expected \'success\')"\n            exit 1',
      '            echo "::error::component-doltgres result was \'$COMPONENT_DOLTGRES_RESULT\' (expected \'success\')"\n            true || exit 1'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /must fail closed on needs\.component-doltgres\.result/,
  },
  {
    name: "nested if false; then exit 1; fi in component-doltgres branch must fail",
    mutate: edit(
      ".github/workflows/ci.yaml",
      '            echo "::error::component-doltgres result was \'$COMPONENT_DOLTGRES_RESULT\' (expected \'success\')"\n            exit 1',
      '            echo "::error::component-doltgres result was \'$COMPONENT_DOLTGRES_RESULT\' (expected \'success\')"\n            if false; then exit 1; fi'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /must fail closed on needs\.component-doltgres\.result/,
  },
  {
    name: "else branch inside component-doltgres gate if block must fail",
    mutate: edit(
      ".github/workflows/ci.yaml",
      '            echo "::error::component-doltgres result was \'$COMPONENT_DOLTGRES_RESULT\' (expected \'success\')"\n            exit 1',
      '            echo ok\n          else\n            exit 1'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /must fail closed on needs\.component-doltgres\.result/,
  },
  {
    name: "stray node-ci action inside unit gate job must fail",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "      - name: Require every unit shard to succeed\n",
      "      - uses: cogni-dao/node-template/.github/actions/node-ci@main\n      - name: Require every unit shard to succeed\n"
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /gate must not invoke node-ci directly/,
  },
  {
    name: "sharded unit gate must not depend on another required lane",
    mutate: edit(".github/workflows/ci.yaml", "needs: [unit-shard]", "needs: [static]"),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /must not depend on required lane/,
  },
  {
    name: "component gate missing component-doltgres worker is rejected",
    mutate: ({ read, write }) => {
      const path = ".github/workflows/ci.yaml";
      const before = read(path);
      const start = before.indexOf("  component-doltgres:\n");
      const end = before.indexOf("  component:\n");
      if (start < 0 || end < 0) throw new Error("fixture anchor missing: component-doltgres");
      const withoutJob = before.slice(0, start) + before.slice(end);
      write(
        path,
        withoutJob
          .replace("needs: [component-shard, component-doltgres]", "needs: [component-shard]")
          .replace("          COMPONENT_DOLTGRES_RESULT: ${{ needs.component-doltgres.result }}\n", "")
          .replace(
            '\n          if [ "$COMPONENT_DOLTGRES_RESULT" != "success" ]; then\n            echo "::error::component-doltgres result was \'$COMPONENT_DOLTGRES_RESULT\' (expected \'success\')"\n            exit 1\n          fi',
            ""
          )
      );
    },
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /jobs\.component must depend on exactly 1 component_mode=doltgres worker/,
  },
  {
    name: "orphan node-ci worker unreferenced by any gate is rejected",
    mutate: ({ read, write }) => {
      const path = ".github/workflows/ci.yaml";
      const extraWorker = `
  extra-worker:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@08eba0b27e820071cde6df949e0beb9ba4906955 # v4
        with:
          fetch-depth: 0
      - uses: ./.github/actions/node-ci
        with:
          lane: unit
          node_version: \${{ env.NODE_VERSION }}
`;
      write(path, read(path) + extraWorker);
    },
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /jobs\.extra-worker invokes node-ci but is unreferenced \(orphaned\) by its required lane gate/,
  },
  {
    name: "removing component-doltgres job entirely is rejected",
    mutate: ({ read, write }) => {
      const path = ".github/workflows/ci.yaml";
      const before = read(path);
      const start = before.indexOf("  component-doltgres:\n");
      const end = before.indexOf("  component:\n");
      if (start < 0 || end < 0) throw new Error("fixture anchor missing: component-doltgres");
      write(path, before.slice(0, start) + before.slice(end));
    },
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /references missing job "component-doltgres"/,
  },
  {
    name: "missing shard 2/3 in unit-shard matrix drops tests silently",
    mutate: edit(
      ".github/workflows/ci.yaml",
      '  unit-shard:\n    runs-on: ubuntu-latest\n    strategy:\n      fail-fast: false\n      matrix:\n        shard: ["1/3", "2/3", "3/3"]',
      '  unit-shard:\n    runs-on: ubuntu-latest\n    strategy:\n      fail-fast: false\n      matrix:\n        shard: ["1/3", "3/3"]'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /complete shard partition/,
  },
  {
    name: "incomplete unit shard matrix drops tests silently",
    mutate: edit(
      ".github/workflows/ci.yaml",
      '  unit-shard:\n    runs-on: ubuntu-latest\n    strategy:\n      fail-fast: false\n      matrix:\n        shard: ["1/3", "2/3", "3/3"]',
      '  unit-shard:\n    runs-on: ubuntu-latest\n    strategy:\n      fail-fast: false\n      matrix:\n        shard: ["1/3", "2/3"]'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /complete shard partition/,
  },
  {
    name: "duplicate component shard matrix drops shard 2/3 silently",
    mutate: edit(
      ".github/workflows/ci.yaml",
      '      matrix:\n        shard: ["1/3", "2/3", "3/3"]\n    env:',
      '      matrix:\n        shard: ["1/3", "1/3", "3/3"]\n    env:'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /complete shard partition/,
  },
  {
    name: "unit-shard must set fail-fast: false so every shard reports",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "  unit-shard:\n    runs-on: ubuntu-latest\n    strategy:\n      fail-fast: false\n",
      "  unit-shard:\n    runs-on: ubuntu-latest\n    strategy:\n      fail-fast: true\n"
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /fail-fast: false/,
  },
  {
    name: "unit-shard must not use matrix.exclude",
    mutate: edit(
      ".github/workflows/ci.yaml",
      '        shard: ["1/3", "2/3", "3/3"]\n    steps:',
      '        shard: ["1/3", "2/3", "3/3"]\n        exclude:\n          - shard: "2/3"\n    steps:'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /strategy\.matrix\.exclude or include/,
  },
  {
    name: "unit-shard must check out with fetch-depth: 0",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "  unit-shard:\n    runs-on: ubuntu-latest\n    strategy:\n      fail-fast: false\n      matrix:\n        shard: [\"1/3\", \"2/3\", \"3/3\"]\n    steps:\n      - uses: actions/checkout@08eba0b27e820071cde6df949e0beb9ba4906955 # v4\n        with:\n          # The classifier diffs a PR against its base, so it needs the merge base history.\n          fetch-depth: 0",
      "  unit-shard:\n    runs-on: ubuntu-latest\n    strategy:\n      fail-fast: false\n      matrix:\n        shard: [\"1/3\", \"2/3\", \"3/3\"]\n    steps:\n      - uses: actions/checkout@08eba0b27e820071cde6df949e0beb9ba4906955 # v4\n        with:\n          fetch-depth: 1"
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /unit-shard must check out with fetch-depth: 0/,
  },
  {
    name: "sharded worker job must not declare needs",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "  unit-shard:\n    runs-on: ubuntu-latest\n",
      "  unit-shard:\n    runs-on: ubuntu-latest\n    needs: [static]\n"
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /jobs\.unit-shard must run in parallel/,
  },
  {
    name: "unit-shard must not set continue-on-error",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "  unit-shard:\n    runs-on: ubuntu-latest\n",
      "  unit-shard:\n    runs-on: ubuntu-latest\n    continue-on-error: true\n"
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /jobs\.unit-shard must not set continue-on-error/,
  },
  {
    name: "unit-shard must not declare job-level if:",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "  unit-shard:\n    runs-on: ubuntu-latest\n",
      "  unit-shard:\n    runs-on: ubuntu-latest\n    if: github.event_name == 'push'\n"
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /jobs\.unit-shard must not declare a job-level `if`/,
  },
  {
    name: "unit-shard node-ci step must not be conditional",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "          lane: unit\n          node_version: ${{ env.NODE_VERSION }}\n          vitest_shard: ${{ matrix.shard }}",
      "          lane: unit\n          node_version: ${{ env.NODE_VERSION }}\n          vitest_shard: ${{ matrix.shard }}\n        if: matrix.shard == '1/3'"
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /unit-shard node-ci step must not be conditional/,
  },
  {
    name: "component-shard must use component_mode: vitest, not all",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "          component_mode: vitest\n",
      "          component_mode: all\n"
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /component_mode/,
  },
  {
    name: "component-shard must not pass doltgres_command",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "          component_mode: vitest\n          vitest_shard: ${{ matrix.shard }}\n",
      "          component_mode: vitest\n          vitest_shard: ${{ matrix.shard }}\n          doltgres_command: pnpm --filter @cogni/node-template-app test:doltgres\n"
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /must not pass doltgres_command on sharded vitest workers/,
  },
  {
    name: "component-shard must pass vitest_shard: matrix.shard",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "          component_mode: vitest\n          vitest_shard: ${{ matrix.shard }}\n",
      "          component_mode: vitest\n          vitest_shard: \"1/3\"\n"
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /component-shard node-ci vitest_shard input/,
  },
  {
    name: "component-doltgres must not use strategy.matrix",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "  component-doltgres:\n    runs-on: ubuntu-latest # GitHub-hosted runners provide Docker for testcontainers\n",
      "  component-doltgres:\n    runs-on: ubuntu-latest # GitHub-hosted runners provide Docker for testcontainers\n    strategy:\n      matrix:\n        shard: [\"1/2\", \"2/2\"]\n"
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /must not use strategy\.matrix on Doltgres acceptance/,
  },
  {
    name: "component-doltgres must not pass vitest_shard",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "          component_mode: doltgres\n",
      "          component_mode: doltgres\n          vitest_shard: \"1/1\"\n"
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /must not pass vitest_shard on Doltgres acceptance/,
  },
  {
    name: "component-doltgres must check out with fetch-depth: 0",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "  component-doltgres:\n    runs-on: ubuntu-latest # GitHub-hosted runners provide Docker for testcontainers\n    env:\n      # Route Docker Hub image substitution through Google's mirror to avoid anonymous Hub 401/429 failures.\n      TESTCONTAINERS_HUB_IMAGE_NAME_PREFIX: mirror.gcr.io/\n    steps:\n      - uses: actions/checkout@08eba0b27e820071cde6df949e0beb9ba4906955 # v4\n        with:\n          # The classifier diffs a PR against its base, so it needs the merge base history.\n          fetch-depth: 0",
      "  component-doltgres:\n    runs-on: ubuntu-latest # GitHub-hosted runners provide Docker for testcontainers\n    env:\n      # Route Docker Hub image substitution through Google's mirror to avoid anonymous Hub 401/429 failures.\n      TESTCONTAINERS_HUB_IMAGE_NAME_PREFIX: mirror.gcr.io/\n    steps:\n      - uses: actions/checkout@08eba0b27e820071cde6df949e0beb9ba4906955 # v4\n        with:\n          fetch-depth: 1"
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /component-doltgres must check out with fetch-depth: 0/,
  },
  {
    name: "component-doltgres must not declare needs",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "  component-doltgres:\n    runs-on: ubuntu-latest # GitHub-hosted runners provide Docker for testcontainers\n",
      "  component-doltgres:\n    runs-on: ubuntu-latest # GitHub-hosted runners provide Docker for testcontainers\n    needs: [component-shard]\n"
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /jobs\.component-doltgres must run in parallel/,
  },
  {
    name: "component-doltgres must not set continue-on-error",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "  component-doltgres:\n    runs-on: ubuntu-latest # GitHub-hosted runners provide Docker for testcontainers\n",
      "  component-doltgres:\n    runs-on: ubuntu-latest # GitHub-hosted runners provide Docker for testcontainers\n    continue-on-error: true\n"
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /jobs\.component-doltgres must not set continue-on-error/,
  },
  {
    name: "component-doltgres node-ci step must not be conditional",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "          component_mode: doltgres\n          # node-template owns @cogni/work-items' Doltgres adapter, so the real engine gates it here and\n          # not only in a fork (task.5199). Dolt branch semantics are invisible to the fake-SQL unit tests.\n          doltgres_command: pnpm --filter @cogni/node-template-app test:doltgres",
      "          component_mode: doltgres\n          doltgres_command: pnpm --filter @cogni/node-template-app test:doltgres\n        if: github.event_name == 'push'"
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /component-doltgres node-ci step must not be conditional/,
  },
  {
    name: "node-template local component-doltgres pins exact doltgres_command",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "doltgres_command: pnpm --filter @cogni/node-template-app test:doltgres",
      "doltgres_command: pnpm --filter @cogni/other-app test:doltgres"
    ),
    templateOnly: true,
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /component doltgres_command input/,
  },
  {
    name: "fleet component-doltgres must declare non-empty doltgres_command",
    mutate: fleetFixture(
      edit(
        ".github/workflows/ci.yaml",
        "doltgres_command: pnpm --filter @cogni/node-template-app test:doltgres",
        'doltgres_command: ""'
      )
    ),
    templateOnly: true,
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /jobs\.component-doltgres must declare a non-empty string doltgres_command/,
  },
  {
    name: "fleet component-doltgres rejects non-string boolean doltgres_command",
    mutate: fleetFixture(
      edit(
        ".github/workflows/ci.yaml",
        "doltgres_command: pnpm --filter @cogni/node-template-app test:doltgres",
        "doltgres_command: true"
      )
    ),
    templateOnly: true,
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /jobs\.component-doltgres must declare a non-empty string doltgres_command/,
  },
  {
    name: "exit 256 before unit gate if block must fail",
    mutate: edit(
      ".github/workflows/ci.yaml",
      '          if [ "$UNIT_RESULT" != "success" ]; then',
      '          exit 256\n          if [ "$UNIT_RESULT" != "success" ]; then'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /gate step run must contain only canonical/,
  },
  {
    name: "exit 256 inside unit gate if block must fail",
    mutate: edit(
      ".github/workflows/ci.yaml",
      '            echo "::error::unit-shard result was \'$UNIT_RESULT\' (expected \'success\')"\n            exit 1',
      '            echo "::error::unit-shard result was \'$UNIT_RESULT\' (expected \'success\')"\n            exit 256'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /gate step run must contain only canonical/,
  },
  {
    name: "trap exit 0 before unit gate if block must fail",
    mutate: edit(
      ".github/workflows/ci.yaml",
      '          if [ "$UNIT_RESULT" != "success" ]; then',
      '          trap \'exit 0\' EXIT\n          if [ "$UNIT_RESULT" != "success" ]; then'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /gate step run must contain only canonical/,
  },
  {
    name: "heredoc inside unit gate if block must fail",
    mutate: edit(
      ".github/workflows/ci.yaml",
      '            echo "::error::unit-shard result was \'$UNIT_RESULT\' (expected \'success\')"\n            exit 1',
      '            cat <<EOF\n            exit 1\n            EOF'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /gate step run must contain only canonical/,
  },
  {
    name: "nested command substitution in unit gate echo must fail",
    mutate: edit(
      ".github/workflows/ci.yaml",
      '            echo "::error::unit-shard result was \'$UNIT_RESULT\' (expected \'success\')"',
      '            echo "$(echo ";exit 1;")"'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /gate step run must contain only canonical/,
  },
  {
    name: "variable reassignment before unit gate if block must fail",
    mutate: edit(
      ".github/workflows/ci.yaml",
      '          if [ "$UNIT_RESULT" != "success" ]; then',
      '          UNIT_RESULT=success\n          if [ "$UNIT_RESULT" != "success" ]; then'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /gate step run must contain only canonical/,
  },
  {
    name: "exit 1 || true inside unit gate if block must fail",
    mutate: edit(
      ".github/workflows/ci.yaml",
      '            echo "::error::unit-shard result was \'$UNIT_RESULT\' (expected \'success\')"\n            exit 1',
      '            echo "::error::unit-shard result was \'$UNIT_RESULT\' (expected \'success\')"\n            exit 1 || true'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /gate step run must contain only canonical/,
  },
  {
    name: "gate step must not set shell override",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "      - name: Require every unit shard to succeed\n",
      '      - name: Require every unit shard to succeed\n        shell: "bash -n {0}"\n'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /jobs\.unit gate step must not set `shell`/,
  },
  {
    name: "workflow defaults.run.shell must not override bash",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "jobs:\n",
      'defaults:\n  run:\n    shell: "bash -n {0}"\n\njobs:\n'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /workflow defaults\.run\.shell must be unset or "bash"/,
  },
  {
    name: "gate job defaults.run.shell must not override bash",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "  unit:\n    runs-on: ubuntu-latest\n    needs: [unit-shard]\n",
      "  unit:\n    runs-on: ubuntu-latest\n    defaults:\n      run:\n        shell: sh\n    needs: [unit-shard]\n"
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /jobs\.unit gate defaults\.run\.shell must be unset or "bash"/,
  },
  {
    name: "workflow env must not set BASH_ENV",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "  NODE_VERSION: \"22\"\n",
      "  NODE_VERSION: \"22\"\n  BASH_ENV: /tmp/evil.sh\n"
    ),
    expectExit: 1,
    expectMatch: /workflow env must not set BASH_ENV/,
  },
  {
    name: "gate job env must not set BASH_ENV",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "  unit:\n    runs-on: ubuntu-latest\n    needs: [unit-shard]\n",
      "  unit:\n    runs-on: ubuntu-latest\n    env:\n      BASH_ENV: /tmp/evil.sh\n    needs: [unit-shard]\n"
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /jobs\.unit gate env must not set BASH_ENV/,
  },
  {
    name: "gate step env must not set BASH_ENV",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "          UNIT_RESULT: ${{ needs.unit-shard.result }}\n",
      "          UNIT_RESULT: ${{ needs.unit-shard.result }}\n          BASH_ENV: /tmp/evil.sh\n"
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /jobs\.unit gate step env must not set BASH_ENV/,
  },
  {
    name: "BASH_FUNC_exit%% in workflow env must fail",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "  NODE_VERSION: \"22\"\n",
      "  NODE_VERSION: \"22\"\n  \"BASH_FUNC_exit%%\": \"() { :; }\"\n"
    ),
    expectExit: 1,
    expectMatch: /workflow env must not set BASH_FUNC_exit%%/,
  },
  {
    name: "BASH_FUNC_exit%% in unit gate job env must fail",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "  unit:\n    runs-on: ubuntu-latest\n    needs: [unit-shard]\n",
      "  unit:\n    runs-on: ubuntu-latest\n    env:\n      \"BASH_FUNC_exit%%\": \"() { :; }\"\n    needs: [unit-shard]\n"
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /jobs\.unit gate env must not set BASH_FUNC_exit%%/,
  },
  {
    name: "gate needs must not contain empty string entries",
    mutate: edit(
      ".github/workflows/ci.yaml",
      "needs: [unit-shard]",
      'needs: [unit-shard, ""]'
    ),
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /jobs\.unit\.needs must be a non-empty unique list of worker jobs/,
  },
  {
    name: "unsharded unit job must not pass vitest_shard",
    mutate: unshardedCiFixture(
      edit(
        ".github/workflows/ci.yaml",
        "          lane: unit\n          node_version: ${{ env.NODE_VERSION }}\n",
        '          lane: unit\n          node_version: ${{ env.NODE_VERSION }}\n          vitest_shard: "1/3"\n'
      )
    ),
    templateOnly: true,
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /jobs\.unit must not pass vitest_shard on an unsharded unit job/,
  },
  {
    name: "unsharded component job must not pass vitest_shard",
    mutate: unshardedCiFixture(
      edit(
        ".github/workflows/ci.yaml",
        "          lane: component\n          node_version: ${{ env.NODE_VERSION }}\n",
        '          lane: component\n          node_version: ${{ env.NODE_VERSION }}\n          vitest_shard: "1/3"\n'
      )
    ),
    templateOnly: true,
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /jobs\.component must not pass vitest_shard on an unsharded component job/,
  },
  {
    name: "unsharded component job must not set component_mode: doltgres",
    mutate: unshardedCiFixture(
      edit(
        ".github/workflows/ci.yaml",
        "          lane: component\n          node_version: ${{ env.NODE_VERSION }}\n",
        "          lane: component\n          node_version: ${{ env.NODE_VERSION }}\n          component_mode: doltgres\n"
      )
    ),
    templateOnly: true,
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /jobs\.component must not set component_mode to "doltgres" on an unsharded component job/,
  },
  {
    name: "mismatched pinned node-ci SHA across static and unit-shard must fail",
    mutate: fleetFixture(({ read, write }) => {
      const path = ".github/workflows/ci.yaml";
      const before = read(path);
      const pattern = /cogni-dao\/node-template\/\.github\/actions\/node-ci@[0-9a-f]{40}/;
      if (!pattern.test(before)) throw new Error("fixture anchor missing: pinned node-ci SHA");
      write(path, before.replace(pattern, "cogni-dao/node-template/.github/actions/node-ci@0000000000000000000000000000000000000000"));
    }),
    templateOnly: true,
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /must pin the same commit SHA/,
  },
  {
    name: "missing local action file is detected when only unit-shard uses local path",
    mutate: ({ read, write, remove }) => {
      remove(ACTION);
      const path = ".github/workflows/ci.yaml";
      const pinned = "uses: cogni-dao/node-template/.github/actions/node-ci@e75f53a164aebbd3ec1cbdb2bd2294711cf5455e";
      let workflow = read(path);
      let count = 0;
      workflow = workflow.replaceAll("uses: ./.github/actions/node-ci", (match) => {
        count += 1;
        return count === 2 ? match : pinned;
      });
      if (count !== 4) throw new Error(`expected 4 node-ci callers, found ${count}`);
      write(path, workflow);
    },
    templateOnly: true,
    shardedOnly: true,
    expectExit: 1,
    expectMatch: /calls the local node-ci action but the action file is missing/,
  },
];

let failed = 0;
let skipped = 0;
for (const testCase of CASES) {
  if (testCase.shardedOnly && !HAS_SHARDED_GATES) {
    skipped += 1;
    console.log(`skip ${testCase.name} (unsharded ci.yaml)`);
    continue;
  }
  if (testCase.mutate.needsPublish && !HAS_PUBLISH) {
    skipped += 1;
    console.log(`skip ${testCase.name} (template-only: no ${PUBLISH} in this repo)`);
    continue;
  }
  if ((testCase.mutate.needsAction || testCase.templateOnly) && !HAS_ACTION) {
    skipped += 1;
    console.log(`skip ${testCase.name} (template-only: no ${ACTION} in this repo)`);
    continue;
  }
  const { code, output } = runCheckerOn(testCase.mutate);
  const exitOk = code === testCase.expectExit;
  const matchOk = !testCase.expectMatch || testCase.expectMatch.test(output);
  if (exitOk && matchOk) {
    console.log(`ok   ${testCase.name}`);
    continue;
  }
  failed += 1;
  console.error(`FAIL ${testCase.name}`);
  console.error(`     expected exit ${testCase.expectExit}, got ${code}`);
  if (!matchOk) console.error(`     expected output to match ${testCase.expectMatch}`);
  console.error(output.replace(/^/gm, "     | "));
}

if (failed > 0) {
  console.error(`\n${failed} of ${CASES.length - skipped} self-tests failed`);
  process.exit(1);
}
console.log(`\nall ${CASES.length - skipped} self-tests passed${skipped ? ` (${skipped} template-only skipped)` : ""}`);
