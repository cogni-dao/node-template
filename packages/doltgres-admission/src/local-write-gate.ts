// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Structural, zero-singleton FIFO gate shared by same-process Doltgres writers.
 *
 * Published `@cogni-dao/knowledge-store` and `@cogni-dao/work-items` bundle
 * separate copies of `@cogni-dao/doltgres-admission`, so coordination cannot
 * rely on a module-level singleton. Composition roots instantiate one gate per
 * process and pass it to each writer while keeping their `max: 1` pools separate.
 */
export interface DoltLocalWriteGate {
	/** Wait up to `timeoutMs` for exclusive local admission; returns an idempotent release function. */
	acquire(timeoutMs: number): Promise<() => void>;
}

/** Max callers queued behind the current holder (32 knowledge + 32 work-items). */
export const MAX_LOCAL_GATE_WAITERS = 64;

/** Thrown when waiting for the local FIFO write gate times out or exceeds its queue cap. */
export class DoltLocalWriteGateTimeoutError extends Error {
	readonly code = "local_write_gate_timeout" as const;

	constructor(
		readonly timeoutMs: number,
		message?: string,
	) {
		super(
			message ?? `Dolt local write gate wait timed out after ${timeoutMs}ms`,
		);
		this.name = "DoltLocalWriteGateTimeoutError";
	}
}

/** Structural guard matching timeout errors across separately bundled copies. */
export function isDoltLocalWriteGateTimeoutError(
	error: unknown,
): error is Error & { readonly code: "local_write_gate_timeout" } {
	return (
		error instanceof Error &&
		(error as { code?: unknown }).code === "local_write_gate_timeout"
	);
}

interface GateWaiter {
	timer: ReturnType<typeof setTimeout>;
	grant: () => void;
}

/** Create one FIFO local write gate instance. */
export function createDoltLocalWriteGate(): DoltLocalWriteGate {
	let held = false;
	const waiters: GateWaiter[] = [];

	const makeRelease = (): (() => void) => {
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const next = waiters.shift();
			if (!next) {
				held = false;
				return;
			}
			clearTimeout(next.timer);
			next.grant();
		};
	};

	return {
		acquire(timeoutMs: number): Promise<() => void> {
			if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
				return Promise.reject(
					new RangeError("timeoutMs must be a finite non-negative number"),
				);
			}
			if (!held) {
				held = true;
				return Promise.resolve(makeRelease());
			}
			if (timeoutMs === 0) {
				return Promise.reject(new DoltLocalWriteGateTimeoutError(0));
			}
			if (waiters.length >= MAX_LOCAL_GATE_WAITERS) {
				return Promise.reject(
					new DoltLocalWriteGateTimeoutError(
						timeoutMs,
						"Dolt local write gate queue capacity reached",
					),
				);
			}
			return new Promise<() => void>((resolve, reject) => {
				const waiter: GateWaiter = {
					timer: setTimeout(() => {
						const index = waiters.indexOf(waiter);
						if (index >= 0) waiters.splice(index, 1);
						reject(new DoltLocalWriteGateTimeoutError(timeoutMs));
					}, timeoutMs),
					grant: () => resolve(makeRelease()),
				};
				waiters.push(waiter);
			});
		},
	};
}
