// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/sandbox`
 * Purpose: Public entry: the node sandbox mechanism (execd client, call wrapper, per-run queue, cleanup tick).
 * Scope: Exports only; no implementation logic.
 * Side-effects: none
 * @public
 */

export {
	AGY_AUTH_BUNDLE_FORMAT,
	AGY_MAX_AUTH_FILE_BYTES,
	AGY_MAX_AUTH_TOTAL_BYTES,
	AGY_MAX_INPUT_BYTES,
	type AntigravityAuthBundle,
	type AntigravityLoginExchangeResult,
	type AntigravityPlanOption,
	cancelAntigravityLogin,
	completeAntigravityLogin,
	isValidAntigravityAuthorizeUrl,
	startAntigravityLogin,
	validateAntigravityAuthBundle,
} from "./antigravity-auth";
export {
	createSandboxShellCapability,
	type SandboxShellCapability,
	type SandboxShellCapabilityConfig,
} from "./capability";
export {
	type CliEngine,
	type CliTranslatorContext,
	type CliTranslatorState,
	createCliTranslatorState,
	ensureFallbackUsageFact,
	parseAntigravityLine,
	parseCodexLine,
	type SandboxAiEvent,
	type SandboxUsageFact,
	type SandboxUsageTotals,
} from "./cli-translators";
export {
	EXECD_ACCESS_TOKEN_HEADER,
	ExecdSandboxClient,
	type ExecdSandboxClientConfig,
	type ExecdStreamChunk,
	OUTPUT_BUDGET_CHARS,
	type SandboxCommandRequest,
	type SandboxCommandResult,
	SandboxRequestError,
} from "./execd-client";
export {
	createSandboxPushTokenEnv,
	SANDBOX_PUSH_TOKEN_EVENT,
	type SandboxCallEnv,
	type SandboxPushTokenConfig,
} from "./push-token";
export {
	createSandboxAgentExecutor,
	createSandboxConcurrencyLimiter,
	SANDBOX_AGENT_DESCRIPTORS,
	SANDBOX_AGENT_WRAPPER,
	type SandboxAgentAuditEvent,
	type SandboxAgentCredentials,
	type SandboxAgentDescriptor,
	type SandboxAgentExecutorConfig,
	type SandboxConcurrencyLimiter,
	type SandboxExecutionContext,
	type SandboxGraphFinal,
	type SandboxGraphMessage,
	type SandboxGraphRunRequest,
	type SandboxGraphRunResult,
} from "./sandbox-agent-executor";
export {
	deriveIsolatedServiceOrigin,
	type IsolatedServiceOriginInput,
	SANDBOX_SERVICE_NAME,
} from "./sandbox-host";
export {
	CALL_WRAPPER,
	MAINTENANCE_COMMAND,
	SandboxShell,
	type SandboxShellErrorCode,
	type SandboxShellParams,
	type SandboxShellResult,
	type SandboxShellRun,
	type SandboxTickReport,
	scrubSecrets,
	scrubSecretsDeep,
} from "./sandbox-shell";
