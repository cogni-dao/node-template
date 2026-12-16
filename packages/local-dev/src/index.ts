// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/local-dev`
 * Purpose: Pure and runnable library exports for the shared local-dev CLI and tests.
 * Scope: Exports config validation, Docker Compose & native infra helpers, child-env isolation, shared-worker resolution,
 *   LiteLLM default config, stack supervisor (`stack`/`down`/`status`), verifier, SIWE login, hub restore, auth capture, and init.
 * Invariants: Importing this index has zero side-effects.
 * Side-effects: none
 * Links: local-dev-package-design
 * @public
 */

export { runCaptureAuthCli } from "./capture-auth";
export {
	DEFAULT_APP_MAX_OLD_SPACE_MB,
	DEFAULT_GRAPH_MAX_OLD_SPACE_MB,
	DEFAULT_WORKER_MAX_OLD_SPACE_MB,
	loadAndValidateLocalConfig,
	loadRepoIdentity,
	type RepoIdentity,
	readDeclaredStudioGraphs,
	readOptionalLocalEnv,
	resolveGitHeadSha,
	resolvePrimaryCheckout,
	sanitizeAppChildEnv,
	sanitizeGatewayChildEnv,
	sanitizeWorkerChildEnv,
	syncWorktreeEnvFiles,
	type ValidatedLocalConfig,
	withNodeMemoryLimit,
} from "./config";
export {
	buildDockerComposeArtifacts,
	buildPostgresBootstrapQueries,
	buildPostgresInitScript,
	DOLTGRES_IMAGE,
	type DockerComposeArtifacts,
	isDockerComposeAvailable,
	LITELLM_IMAGE,
	listDockerComposeServices,
	POSTGRES_IMAGE,
	type PostgresRoleCredentials,
	parseRequestedBackend,
	REDIS_IMAGE,
	type RequestedInfraBackend,
	type ResolvedInfraBackend,
	resolveInfraBackend,
	startDockerInfra,
	stopAllLabeledDockerContainers,
	stopDockerInfra,
	TEMPORAL_IMAGE,
	writeDockerComposeArtifacts,
} from "./docker-infra";
export {
	buildLocalEnvContent,
	findFreeLoopbackPort,
	type GeneratedSecrets,
	generateLocalSecrets,
	type InitPlan,
	planNativeInit,
	runInitCli,
} from "./init";
export {
	DEFAULT_LOCAL_LITELLM_YAML,
	resolveLitellmConfigPath,
} from "./litellm-config";
export {
	reconcileLocalPostgresGrants,
	resolveMigrationRunnerEntry,
	runLocalMigrations,
} from "./migrate";
export {
	findMissingWorkspacePackageBuilds,
	resolveShouldStartStudio,
	runLocalStack,
	type StackMode,
	type StackRunOptions,
} from "./native-stack";
export { runRestoreHubCli } from "./restore-hub";
export {
	type PreparedSharedWorker,
	prepareSharedWorker,
	resolveSharedWorkerSource,
	resolveTsxImportSpecifier,
} from "./shared-worker";
export { runSiweLoginCli } from "./siwe-login";
export {
	discoverStackStates,
	isOwnedProcessAlive,
	isPidAlive,
	runStackDownCli,
	runStackStatusCli,
	runStackWatchdog,
	type StackChildRecord,
	type StackServiceStatus,
	type StackStateRecord,
	type StackStatusReport,
	type TeardownReport,
	teardownRecordedStack,
} from "./stack-state";
export {
	assertLoopbackOrigin,
	runVerifyCli,
	type VerifyCheckResult,
	type VerifyOptions,
	type VerifyReport,
	verifyLocalStack,
} from "./verify";
