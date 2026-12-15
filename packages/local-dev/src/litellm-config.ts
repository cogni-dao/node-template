// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/local-dev/litellm-config`
 * Purpose: Bundled default local LiteLLM gateway YAML and repo override resolver.
 * Scope: Returns `<repoRoot>/config/local-litellm.yaml` when present, or writes the bundled default into the workspace runtime dir.
 * Invariants: Marks `local-dev-mini` as free + default preferred; reads `OPENROUTER_API_KEY` and `LITELLM_MASTER_KEY` from process env.
 * Side-effects: IO (writes fallback YAML with mode 0600 only when repo override is absent).
 * Links: local-dev-package-design, config/local-litellm.yaml
 * @public
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const DEFAULT_LOCAL_LITELLM_YAML = `model_list:
  - model_name: local-dev-mini
    litellm_params:
      model: openrouter/openai/gpt-4o-mini
      api_key: os.environ/OPENROUTER_API_KEY
      max_tokens: 512
    model_info:
      display_name: Local development mini
      mode: chat
      is_free: true
      metadata:
        cogni:
          default_preferred: true
general_settings:
  master_key: os.environ/LITELLM_MASTER_KEY
litellm_settings:
  drop_params: true
`;

/** Use repo `config/local-litellm.yaml` when present; otherwise write the bundled default into `runtimeDir`. */
export function resolveLitellmConfigPath(
	repoRoot: string,
	runtimeDir: string,
): string {
	const overridePath = resolve(repoRoot, "config/local-litellm.yaml");
	if (existsSync(overridePath)) {
		return overridePath;
	}
	mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
	const fallbackPath = join(runtimeDir, "local-litellm.yaml");
	writeFileSync(fallbackPath, DEFAULT_LOCAL_LITELLM_YAML, { mode: 0o600 });
	return fallbackPath;
}
