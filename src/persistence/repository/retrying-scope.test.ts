import { describe, expect, it, vi } from "vite-plus/test";
import {
	ConcurrencyConflictError,
	eventCollectionError,
} from "../../errors/kit-errors";
import { computeBackoffDelay } from "../../internal/async/backoff";
import { RetryingTransactionScope, type RetryPolicy } from "./retrying-scope";
import type { TransactionScope } from "./scope";

/** A scope whose callback runs immediately (no real transaction). */
function passthroughScope(): TransactionScope<undefined> {
	return {
		transactional: <T>(fn: (ctx: undefined) => Promise<T>) => fn(undefined),
	};
}

/** A scope that rejects the first `failures` attempts, then succeeds. */
function flakyScope(
	failures: number,
	error: () => unknown,
): TransactionScope<undefined> & { attempts: number } {
	const scope = {
		attempts: 0,
		transactional: async <T>(
			fn: (ctx: undefined) => Promise<T>,
		): Promise<T> => {
			scope.attempts += 1;
			if (scope.attempts <= failures) throw error();
			return fn(undefined);
		},
	};
	return scope;
}

/** No-wait sleep so tests never touch real timers. */
const instantSleep = async () => {};

const conflict = () =>
	new ConcurrencyConflictError({
		reason: "stale_version",
		identity: { aggregateType: "Order", aggregateId: "o-1" },
		expectedVersion: 1,
		actualVersion: 2,
	});

describe("computeBackoffDelay", () => {
	const opts = (random: () => number) => ({
		baseDelayMs: 50,
		maxDelayMs: 1000,
		random,
	});

	it("grows exponentially (base * 2^(attempt-1)) at the midpoint multiplier", () => {
		// random()=0.5 -> jitter multiplier 1.0 -> exact base*2^(n-1)
		const mid = opts(() => 0.5);
		expect(computeBackoffDelay(1, mid)).toBe(50);
		expect(computeBackoffDelay(2, mid)).toBe(100);
		expect(computeBackoffDelay(3, mid)).toBe(200);
		expect(computeBackoffDelay(4, mid)).toBe(400);
	});

	it("applies a +/-20% jitter band", () => {
		expect(
			computeBackoffDelay(
				2,
				opts(() => 0),
			),
		).toBe(80); // 100 * 0.8
		expect(
			computeBackoffDelay(
				2,
				opts(() => 0.999999),
			),
		).toBe(120); // ~100 * 1.2
	});

	it("never exceeds maxDelayMs even after jitter", () => {
		// attempt 10 -> 50*2^9 = 25600, capped to 1000, *1.2 -> clamped to 1000
		expect(
			computeBackoffDelay(
				10,
				opts(() => 0.999999),
			),
		).toBe(1000);
	});
});

describe("RetryingTransactionScope", () => {
	describe("a policy that is a class instance", () => {
		it("classifies an error on that instance", async () => {
			class NamePolicy implements RetryPolicy {
				readonly sleep = instantSleep;
				private readonly retryableNames = new Set(["DriverBusy"]);
				isRetryable(error: unknown): boolean {
					return this.retryableNames.has((error as Error).name);
				}
			}
			const inner = flakyScope(2, () =>
				Object.assign(new Error("busy"), { name: "DriverBusy" }),
			);

			const result = new RetryingTransactionScope(
				inner,
				new NamePolicy(),
			).transactional(async () => "ok");

			await expect(result).resolves.toBe("ok");
			expect(inner.attempts).toBe(3);
		});

		it("reports each retry on that instance", async () => {
			class CountingPolicy implements RetryPolicy {
				readonly sleep = instantSleep;
				readonly retries: number[] = [];
				onRetry(info: { attempt: number }): void {
					this.retries.push(info.attempt);
				}
			}
			const policy = new CountingPolicy();

			await new RetryingTransactionScope(
				flakyScope(2, conflict),
				policy,
			).transactional(async () => "ok");

			expect(policy.retries).toEqual([1, 2]);
		});

		it("waits and draws the jitter on that instance", async () => {
			class RecordingPolicy implements RetryPolicy {
				readonly baseDelayMs = 100;
				readonly waits: number[] = [];
				private readonly jitter = 0.5;
				async sleep(ms: number): Promise<void> {
					this.waits.push(ms);
				}
				random(): number {
					return this.jitter;
				}
			}
			const policy = new RecordingPolicy();

			await new RetryingTransactionScope(
				flakyScope(2, conflict),
				policy,
			).transactional(async () => "ok");

			expect(policy.waits).toEqual([100, 200]);
		});

		it("does not follow a later reassignment of a policy member", async () => {
			const retries: number[] = [];
			const policy: RetryPolicy = {
				sleep: instantSleep,
				isRetryable: () => true,
				onRetry: ({ attempt }) => retries.push(attempt),
			};
			const scope = new RetryingTransactionScope(
				flakyScope(1, conflict),
				policy,
			);
			policy.isRetryable = () => false;
			policy.onRetry = () => {};

			await expect(scope.transactional(async () => "ok")).resolves.toBe("ok");

			expect(retries).toEqual([1]);
		});
	});

	describe("onRetry observer neutralisation", () => {
		it("a throwing onRetry neither stops retries nor fails the operation", async () => {
			const inner = flakyScope(1, conflict);
			const scope = new RetryingTransactionScope(inner, {
				sleep: instantSleep,
				onRetry: () => {
					throw new Error("observer bug");
				},
			});

			const result = await scope.transactional(async () => "ok");

			expect(result).toBe("ok");
			expect(inner.attempts).toBe(2);
		});

		it("a throwing onRetry does not mask the original error when retries are exhausted", async () => {
			const inner = flakyScope(99, conflict);
			const scope = new RetryingTransactionScope(inner, {
				maxAttempts: 2,
				sleep: instantSleep,
				onRetry: () => {
					throw new Error("observer bug");
				},
			});

			await expect(
				scope.transactional(async () => "ok"),
			).rejects.toBeInstanceOf(ConcurrencyConflictError);
			expect(inner.attempts).toBe(2);
		});

		it("a throwing isRetryable classifier does not mask the original error", async () => {
			// The classifier is decision-bearing but must not replace the
			// transaction's failure: a classifier throw is treated as
			// "not retryable" and the ORIGINAL error surfaces, so upstream
			// error-type mapping (ConcurrencyConflictError to HTTP 409)
			// keeps working.
			const original = conflict();
			const inner = flakyScope(99, () => original);
			const scope = new RetryingTransactionScope(inner, {
				sleep: instantSleep,
				isRetryable: () => {
					throw new Error("classifier bug");
				},
			});

			const rejection = await scope
				.transactional(async () => "ok")
				.then(() => undefined)
				.catch((thrown: unknown) => thrown);

			expect(rejection).toBe(original);
			expect(inner.attempts).toBe(1);
		});

		it("an error with a circular cause chain is not retried and surfaces unchanged", async () => {
			// Real driver errors can carry a self-referential cause chain.
			const original = new Error("tx failed");
			original.cause = original;
			const inner = flakyScope(99, () => original);
			const scope = new RetryingTransactionScope(inner, {
				sleep: instantSleep,
			});

			const rejection = await scope
				.transactional(async () => "ok")
				.then(() => undefined)
				.catch((thrown: unknown) => thrown);

			expect(rejection).toBe(original);
			expect(inner.attempts).toBe(1);
		});

		it("an async-rejecting onRetry is swallowed and retries proceed", async () => {
			const inner = flakyScope(1, conflict);
			const scope = new RetryingTransactionScope(inner, {
				sleep: instantSleep,
				// The `=> void` signature still admits an async observer; its
				// rejected promise must not become an unhandled rejection.
				onRetry: async () => {
					throw new Error("async observer bug");
				},
			});

			await expect(scope.transactional(async () => "ok")).resolves.toBe("ok");
			expect(inner.attempts).toBe(2);
		});
	});

	it("returns the result without retrying when the inner scope succeeds", async () => {
		const inner = flakyScope(0, conflict);
		const scope = new RetryingTransactionScope(inner, { sleep: instantSleep });

		const result = await scope.transactional(async () => "ok");

		expect(result).toBe("ok");
		expect(inner.attempts).toBe(1);
	});

	it("retries a retryable error and then succeeds", async () => {
		const inner = flakyScope(1, conflict);
		const onRetry = vi.fn();
		const scope = new RetryingTransactionScope(inner, {
			sleep: instantSleep,
			onRetry,
		});

		const result = await scope.transactional(async () => "ok");

		expect(result).toBe("ok");
		expect(inner.attempts).toBe(2);
		expect(onRetry).toHaveBeenCalledTimes(1);
		expect(onRetry.mock.calls[0]?.[0]).toMatchObject({ attempt: 1 });
	});

	it("does NOT retry a non-retryable error and surfaces it unchanged", async () => {
		const collectionError = eventCollectionError("missing aggregateId");
		const inner = flakyScope(1, () => collectionError);
		const scope = new RetryingTransactionScope(inner, { sleep: instantSleep });

		const rejection = await scope
			.transactional(async () => "unreachable")
			.catch((e) => e);

		expect(rejection).toBe(collectionError);
		expect(inner.attempts).toBe(1);
	});

	it("retries an error without a marker that wraps a retryable cause", async () => {
		const inner = flakyScope(
			1,
			() => new Error("driver wrapped the failure", { cause: conflict() }),
		);
		const scope = new RetryingTransactionScope(inner, { sleep: instantSleep });

		const result = await scope.transactional(async () => "ok");

		expect(result).toBe("ok");
		expect(inner.attempts).toBe(2);
	});

	it("does not retry an error that states retryable false around a retryable cause", async () => {
		const gaveUp = Object.assign(
			new Error("rejected for good", { cause: conflict() }),
			{ retryable: false },
		);
		const inner = flakyScope(1, () => gaveUp);
		const scope = new RetryingTransactionScope(inner, { sleep: instantSleep });

		const rejection = await scope
			.transactional(async () => "unreachable")
			.catch((e) => e);

		expect(rejection).toBe(gaveUp);
		expect(inner.attempts).toBe(1);
	});

	it("does not retry a TimeoutError without a retryable marker", async () => {
		const timeout = new DOMException("COMMIT timed out", "TimeoutError");
		const inner = flakyScope(1, () => timeout);
		const scope = new RetryingTransactionScope(inner, { sleep: instantSleep });

		const rejection = await scope
			.transactional(async () => "unreachable")
			.catch((e) => e);

		expect(rejection).toBe(timeout);
		expect(inner.attempts).toBe(1);
	});

	it("surfaces the last error unchanged after exhausting maxAttempts", async () => {
		const inner = flakyScope(99, conflict); // always fails
		const scope = new RetryingTransactionScope(inner, {
			maxAttempts: 3,
			sleep: instantSleep,
		});

		const rejection = await scope
			.transactional(async () => "unreachable")
			.catch((e) => e);

		expect(rejection).toBeInstanceOf(ConcurrencyConflictError);
		expect(inner.attempts).toBe(3);
	});

	it("rejects with the signal reason before the first attempt when already aborted", async () => {
		const inner = flakyScope(0, conflict);
		const scope = new RetryingTransactionScope(inner, { sleep: instantSleep });
		const ac = new AbortController();
		ac.abort(new Error("client gave up"));

		await expect(
			scope.transactional(async () => "ok", { signal: ac.signal }),
		).rejects.toThrow("client gave up");
		expect(inner.attempts).toBe(0);
	});

	it("stops retrying and rejects when the signal aborts during backoff", async () => {
		const inner = flakyScope(99, conflict);
		const ac = new AbortController();
		// A sleep that aborts mid-wait, simulating a deadline firing.
		const sleep = async () => {
			ac.abort(new Error("deadline"));
			throw ac.signal.reason;
		};
		const scope = new RetryingTransactionScope(inner, { sleep });

		await expect(
			scope.transactional(async () => "ok", { signal: ac.signal }),
		).rejects.toThrow("deadline");
		expect(inner.attempts).toBe(1); // failed once, aborted during backoff
	});

	it("announces each attempt before it opens the transaction", async () => {
		const steps: string[] = [];
		let opened = 0;
		const inner: TransactionScope<undefined> = {
			transactional: async <T>(fn: (ctx: undefined) => Promise<T>) => {
				opened += 1;
				steps.push(`open ${opened}`);
				if (opened < 3) throw conflict();
				return fn(undefined);
			},
		};
		const scope = new RetryingTransactionScope(inner, { sleep: instantSleep });

		await scope.transactional(async () => "ok", {
			onAttemptStart: () => steps.push("attempt starts"),
		});

		expect(steps).toEqual([
			"attempt starts",
			"open 1",
			"attempt starts",
			"open 2",
			"attempt starts",
			"open 3",
		]);
	});

	it("tells each new attempt the failure of the attempt before it", async () => {
		const failures = [conflict(), conflict()];
		const previousFailures: unknown[] = [];
		let opened = 0;
		const inner: TransactionScope<undefined> = {
			transactional: async <T>(fn: (ctx: undefined) => Promise<T>) => {
				const failure = failures[opened++];
				if (failure !== undefined) throw failure;
				return fn(undefined);
			},
		};
		const scope = new RetryingTransactionScope(inner, { sleep: instantSleep });

		await scope.transactional(async () => "ok", {
			onAttemptStart: (previousFailure) =>
				previousFailures.push(previousFailure),
		});

		expect(previousFailures).toEqual([undefined, ...failures]);
		expect(previousFailures[1]).toBe(failures[0]);
	});

	it("forwards the transactional options (signal) to the inner scope", async () => {
		let received: AbortSignal | undefined;
		const inner: TransactionScope<undefined> = {
			transactional: async <T>(
				fn: (ctx: undefined) => Promise<T>,
				opts?: { signal?: AbortSignal },
			) => {
				received = opts?.signal;
				return fn(undefined);
			},
		};
		const scope = new RetryingTransactionScope(inner, { sleep: instantSleep });
		const ac = new AbortController();

		await scope.transactional(async () => "ok", { signal: ac.signal });

		expect(received).toBe(ac.signal);
	});

	it("rejects an invalid maxAttempts at construction instead of silently dropping the write", () => {
		const inner = passthroughScope();
		expect(
			() => new RetryingTransactionScope(inner, { maxAttempts: 0 }),
		).toThrow(/maxAttempts/);
		expect(
			() => new RetryingTransactionScope(inner, { maxAttempts: -1 }),
		).toThrow(/maxAttempts/);
		expect(
			() => new RetryingTransactionScope(inner, { maxAttempts: 2.5 }),
		).toThrow(/maxAttempts/);
	});

	it("rejects negative or non-finite delays at construction", () => {
		const inner = passthroughScope();
		expect(
			() => new RetryingTransactionScope(inner, { baseDelayMs: -1 }),
		).toThrow(/baseDelayMs/);
		expect(
			() => new RetryingTransactionScope(inner, { maxDelayMs: Number.NaN }),
		).toThrow(/maxDelayMs/);
	});

	it("rejects a delay above the largest timer delay at construction", () => {
		const inner = passthroughScope();
		expect(
			() => new RetryingTransactionScope(inner, { baseDelayMs: 2 ** 31 }),
		).toThrow(/baseDelayMs/);
		expect(
			() => new RetryingTransactionScope(inner, { maxDelayMs: 2 ** 31 }),
		).toThrow(/maxDelayMs/);
	});

	it("honors a custom isRetryable predicate", async () => {
		class FlakyDriverError extends Error {}
		const inner = flakyScope(1, () => new FlakyDriverError("deadlock 1213"));
		const scope = new RetryingTransactionScope(inner, {
			sleep: instantSleep,
			isRetryable: (e) => e instanceof FlakyDriverError,
		});

		const result = await scope.transactional(async () => "ok");

		expect(result).toBe("ok");
		expect(inner.attempts).toBe(2);
	});
});
