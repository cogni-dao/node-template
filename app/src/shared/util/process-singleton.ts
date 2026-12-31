// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@shared/util/process-singleton`
 * Purpose: One instance per OS process for in-memory caches, singleflight maps,
 *   or native-handle singletons that must be shared across Next.js 16 / Turbopack route graphs.
 * Scope: A `globalThis`-keyed registry. No resource knowledge, no IO.
 * Invariants:
 *   - ONE_PER_PROCESS: Next.js 16 / Turbopack evaluates a module once per bundle graph,
 *     so a bare module-level `let`/`new Map()` splits across routes (`status`, `merge-check`, `mcp`).
 *     State that must exist once per process lives here under `Symbol.for(...)`.
 *   - FACTORY_RUNS_ONCE: `create` is synchronous, so two graphs can never both observe an empty slot.
 * Side-effects: global (one registry on globalThis)
 * Links: https://node-template.cognidao.org/knowledge/knowledge-inbox-status
 * @public
 */

const REGISTRY_KEY = Symbol.for("cogni.node.process-singletons");

interface Entry {
	readonly value: unknown;
	/** Survives `resetProcessSingletons()`: stateless carriers such as AsyncLocalStorage. */
	readonly persistent: boolean;
}

function registry(): Map<string, Entry> {
	const g = globalThis as unknown as Record<
		symbol,
		Map<string, Entry> | undefined
	>;
	let map = g[REGISTRY_KEY];
	if (!map) {
		map = new Map();
		g[REGISTRY_KEY] = map;
	}
	return map;
}

/**
 * Return the process-wide instance for `key`, creating it with `create` on first use.
 */
export function processSingleton<T>(
	key: string,
	create: () => T,
	options?: { persistent?: boolean },
): T {
	const map = registry();
	const existing = map.get(key);
	if (existing) return existing.value as T;
	const value = create();
	map.set(key, { value, persistent: options?.persistent === true });
	return value;
}

/** Forget one instance (the owner is responsible for disposing it). */
export function clearProcessSingleton(key: string): void {
	registry().delete(key);
}

/** Forget every non-persistent instance. Tests only: `vi.resetModules()` does not reset `globalThis`. */
export function resetProcessSingletons(): void {
	const map = registry();
	for (const [key, entry] of map) if (!entry.persistent) map.delete(key);
}
