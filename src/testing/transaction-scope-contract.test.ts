import { describe, expect, it } from "vite-plus/test";
import { InMemoryTransactionScope } from "../persistence/repository/adapters/in-memory-transaction-scope";
import type { InMemoryTransactionParticipant } from "../persistence/repository/in-memory-transaction";
import { RetryingTransactionScope } from "../persistence/repository/retrying-scope";
import type {
	TransactionalOptions,
	TransactionScope,
} from "../persistence/repository/scope";
import {
	createTransactionScopeContractTests,
	type TransactionScopeContractEnvironment,
	type TransactionScopeContractHarness,
} from "./transaction-scope-contract";

const COMMITS =
	"commits the writes when the callback resolves, and resolves with its result";
const ROLLS_BACK =
	"rolls the writes back when the callback rejects, and stays usable";
const KEEPS_FAILURE =
	"rejects with the failure of the callback, unchanged or in the cause chain";
const LOST_REPLY =
	"a lost commit reply has an unknown outcome, is not retryable, and does not run the callback again";
const USABLE_AFTER_LOST_REPLY =
	"commits a later transaction after a lost commit reply";
const PASSES_OPTIONS =
	"a wrapping scope passes the transactional options on unchanged";

class ProbeStore implements InMemoryTransactionParticipant {
	private ids: ReadonlySet<string> = new Set();

	write(id: string): void {
		this.ids = new Set([...this.ids, id]);
	}

	has(id: string): boolean {
		return this.ids.has(id);
	}

	beginTransaction() {
		const before = this.ids;
		return {
			commit: () => {},
			rollback: () => {
				this.ids = before;
			},
		};
	}
}

function inMemoryEnvironment(): TransactionScopeContractEnvironment<undefined> {
	const store = new ProbeStore();
	return {
		scope: new InMemoryTransactionScope([store]),
		write: async (_ctx, id) => store.write(id),
		isDurable: async (id) => store.has(id),
	};
}

/** The error of a driver that got no reply to its commit. */
const lostReply = (markers: object = {}) =>
	Object.assign(new Error("the connection closed"), markers);

/** A correct scope over a store that can lose the reply to a commit. */
class ScopeLosingCommitReplies implements TransactionScope<undefined> {
	readonly store = new ProbeStore();
	private losesNextReply = false;

	loseNextCommitReply(): void {
		this.losesNextReply = true;
	}

	async transactional<T>(
		fn: (ctx: undefined) => Promise<T>,
		options?: TransactionalOptions,
	): Promise<T> {
		const transaction = this.store.beginTransaction();
		let result: T;
		try {
			result = await fn(undefined);
		} catch (failure) {
			return this.afterFailure(failure, transaction.rollback);
		}
		return this.afterWork(result, transaction.rollback, fn, options);
	}

	protected afterFailure(failure: unknown, rollback: () => void): never {
		rollback();
		throw failure;
	}

	protected async afterWork<T>(
		result: T,
		_rollback: () => void,
		_fn: (ctx: undefined) => Promise<T>,
		_options?: TransactionalOptions,
	): Promise<T> {
		if (this.takeLostReply()) throw lostReply();
		return result;
	}

	protected takeLostReply(): boolean {
		const lost = this.losesNextReply;
		this.losesNextReply = false;
		return lost;
	}
}

function harnessOf(
	Scope: new () => ScopeLosingCommitReplies,
): TransactionScopeContractHarness<undefined> {
	return {
		createEnvironment: async () => {
			const scope = new Scope();
			return {
				scope,
				write: async (_ctx, id) => scope.store.write(id),
				isDurable: async (id) => scope.store.has(id),
				loseNextCommitReply: () => scope.loseNextCommitReply(),
			};
		},
		providesLostCommitReply: true,
	};
}

async function failedTests(
	harness: TransactionScopeContractHarness<undefined>,
): Promise<string[]> {
	const failed: string[] = [];
	for (const test of createTransactionScopeContractTests(harness)) {
		if (test.skipped) continue;
		await test.run().catch(() => failed.push(test.name));
	}
	return failed;
}

describe("InMemoryTransactionScope contract suite", () => {
	const tests = createTransactionScopeContractTests<undefined>({
		createEnvironment: async () => inMemoryEnvironment(),
	});

	for (const test of tests) {
		(test.skipped ? it.skip : it)(test.name, test.run);
	}

	it("skips only the proofs of a lost commit reply, which memory cannot lose", () => {
		expect(
			tests.filter((test) => test.skipped).map((test) => test.name),
		).toEqual([LOST_REPLY, USABLE_AFTER_LOST_REPLY]);
	});
});

describe("RetryingTransactionScope contract suite", () => {
	const wrap = (inner: TransactionScope<undefined>) =>
		new RetryingTransactionScope(inner, { sleep: async () => {} });
	const tests = createTransactionScopeContractTests<undefined>({
		...harnessOf(ScopeLosingCommitReplies),
		wrap,
	});

	for (const test of tests) {
		(test.skipped ? it.skip : it)(test.name, test.run);
	}

	it("runs with zero skips", () => {
		expect(tests.filter((test) => test.skipped)).toEqual([]);
	});
});

describe("createTransactionScopeContractTests", () => {
	it("accepts a correct scope that can lose a commit reply", async () => {
		expect(await failedTests(harnessOf(ScopeLosingCommitReplies))).toEqual([]);
	});

	it("leaves the test of a wrapping scope out for a scope that wraps no scope", () => {
		const names = createTransactionScopeContractTests(
			harnessOf(ScopeLosingCommitReplies),
		).map((test) => test.name);

		expect(names).not.toContain(PASSES_OPTIONS);
	});

	it.each([
		["marks it as retryable", { retryable: true }],
		["states that nothing committed", { commitOutcome: "not-committed" }],
		[
			"states an unknown outcome and marks it as retryable",
			{ commitOutcome: "unknown", retryable: true },
		],
	])(
		"rejects a scope that gets no commit reply and %s",
		async (_defect, markers) => {
			class Defective extends ScopeLosingCommitReplies {
				protected override async afterWork<T>(result: T): Promise<T> {
					if (this.takeLostReply()) throw lostReply(markers);
					return result;
				}
			}

			expect(await failedTests(harnessOf(Defective))).toEqual([LOST_REPLY]);
		},
	);

	it("rejects a scope that reports a lost commit reply as not committed", async () => {
		class Defective extends ScopeLosingCommitReplies {
			protected override async afterWork<T>(
				result: T,
				_rollback: () => void,
				callback: (ctx: undefined) => Promise<T>,
				options?: TransactionalOptions,
			): Promise<T> {
				if (!this.takeLostReply()) return result;
				options?.onNotCommitted?.({ callback, result });
				throw lostReply();
			}
		}

		expect(await failedTests(harnessOf(Defective))).toEqual([LOST_REPLY]);
	});

	it("rejects a scope that reports a commit as not committed", async () => {
		class Defective extends ScopeLosingCommitReplies {
			protected override async afterWork<T>(
				result: T,
				_rollback: () => void,
				callback: (ctx: undefined) => Promise<T>,
				options?: TransactionalOptions,
			): Promise<T> {
				options?.onNotCommitted?.({ callback, result });
				if (this.takeLostReply()) throw lostReply();
				return result;
			}
		}

		expect(await failedTests(harnessOf(Defective))).toEqual([
			COMMITS,
			LOST_REPLY,
		]);
	});

	it("rejects a scope that runs the callback again after a lost commit reply", async () => {
		class Defective extends ScopeLosingCommitReplies {
			protected override async afterWork<T>(
				result: T,
				_rollback: () => void,
				fn: (ctx: undefined) => Promise<T>,
			): Promise<T> {
				if (!this.takeLostReply()) return result;
				await fn(undefined);
				throw lostReply();
			}
		}

		expect(await failedTests(harnessOf(Defective))).toEqual([LOST_REPLY]);
	});

	it("rejects a scope that hides a lost commit reply", async () => {
		class Defective extends ScopeLosingCommitReplies {
			protected override async afterWork<T>(result: T): Promise<T> {
				this.takeLostReply();
				return result;
			}
		}

		expect(await failedTests(harnessOf(Defective))).toContain(LOST_REPLY);
	});

	it("rejects a scope that cannot run a transaction after a lost commit reply", async () => {
		class Defective extends ScopeLosingCommitReplies {
			private broken = false;

			protected override async afterWork<T>(result: T): Promise<T> {
				this.broken ||= this.takeLostReply();
				if (this.broken) throw lostReply();
				return result;
			}
		}

		expect(await failedTests(harnessOf(Defective))).toEqual([
			USABLE_AFTER_LOST_REPLY,
		]);
	});

	it("rejects a scope that keeps the writes of a rejected callback", async () => {
		class Defective extends ScopeLosingCommitReplies {
			protected override afterFailure(failure: unknown): never {
				throw failure;
			}
		}

		expect(await failedTests(harnessOf(Defective))).toEqual([ROLLS_BACK]);
	});

	it("rejects a scope that replaces the failure of the callback", async () => {
		class Defective extends ScopeLosingCommitReplies {
			protected override afterFailure(
				_failure: unknown,
				rollback: () => void,
			): never {
				rollback();
				throw new Error("the transaction failed");
			}
		}

		expect(await failedTests(harnessOf(Defective))).toEqual([KEEPS_FAILURE]);
	});

	it("accepts a scope that wraps the failure of the callback as the cause", async () => {
		class Wrapping extends ScopeLosingCommitReplies {
			protected override afterFailure(
				failure: unknown,
				rollback: () => void,
			): never {
				rollback();
				throw new Error("the transaction failed", { cause: failure });
			}
		}

		expect(await failedTests(harnessOf(Wrapping))).toEqual([]);
	});

	it("rejects a scope that resolves without a commit", async () => {
		class Defective extends ScopeLosingCommitReplies {
			protected override async afterWork<T>(
				result: T,
				rollback: () => void,
			): Promise<T> {
				rollback();
				return result;
			}
		}

		expect(await failedTests(harnessOf(Defective))).toContain(COMMITS);
	});

	it.each<[string, (options?: TransactionalOptions) => TransactionalOptions]>([
		["signal", (options) => ({ ...options, signal: undefined })],
		[
			"onAttemptStart",
			(options) => ({ ...options, onAttemptStart: undefined }),
		],
		[
			"onNotCommitted",
			(options) => ({ ...options, onNotCommitted: undefined }),
		],
	])("rejects a wrapping scope that drops %s", async (_option, forward) => {
		const wrap = (
			inner: TransactionScope<undefined>,
		): TransactionScope<undefined> => ({
			transactional: (fn, options) => inner.transactional(fn, forward(options)),
		});

		expect(
			await failedTests({
				createEnvironment: async () => inMemoryEnvironment(),
				wrap,
			}),
		).toEqual([PASSES_OPTIONS]);
	});

	it("rejects a wrapping scope that replaces the callback and passes onNotCommitted on unchanged", async () => {
		const wrap = (
			inner: TransactionScope<undefined>,
		): TransactionScope<undefined> => ({
			transactional: (fn, options) =>
				inner.transactional((ctx) => fn(ctx), options),
		});

		expect(
			await failedTests({
				createEnvironment: async () => inMemoryEnvironment(),
				wrap,
			}),
		).toEqual([PASSES_OPTIONS]);
	});

	it("accepts a wrapping scope that replaces the callback and reports the received one", async () => {
		const wrap = (
			inner: TransactionScope<undefined>,
		): TransactionScope<undefined> => ({
			transactional: (fn, options) =>
				inner.transactional((ctx) => fn(ctx), {
					signal: options?.signal,
					onAttemptStart: options?.onAttemptStart,
					onNotCommitted: ({ result }) =>
						options?.onNotCommitted?.({ callback: fn, result }),
				}),
		});

		expect(
			await failedTests({
				createEnvironment: async () => inMemoryEnvironment(),
				wrap,
			}),
		).toEqual([]);
	});

	it("rejects a wrapping scope that runs a transaction again after a lost commit reply of the scope that it wraps", async () => {
		const wrap = (inner: TransactionScope<undefined>) =>
			new RetryingTransactionScope(inner, {
				isRetryable: () => true,
				sleep: async () => {},
			});

		expect(
			await failedTests({ ...harnessOf(ScopeLosingCommitReplies), wrap }),
		).toEqual([LOST_REPLY, USABLE_AFTER_LOST_REPLY]);
	});

	it("calls wrap on the harness, so that wrap can read its other members", async () => {
		const harness = {
			createEnvironment: async () => inMemoryEnvironment(),
			policy: { maxAttempts: 2 },
			wrap(inner: TransactionScope<undefined>) {
				return new RetryingTransactionScope(inner, this.policy);
			},
		};

		expect(await failedTests(harness)).toEqual([]);
	});

	it("waits until an asynchronous fixture is ready to lose the commit reply", async () => {
		const harness = harnessOf(ScopeLosingCommitReplies);

		expect(
			await failedTests({
				...harness,
				createEnvironment: async () => {
					const env = await harness.createEnvironment();
					return {
						...env,
						loseNextCommitReply: async () => {
							await new Promise((resolve) => setTimeout(resolve, 5));
							await env.loseNextCommitReply?.();
						},
					};
				},
			}),
		).toEqual([]);
	});

	it("names the missing fixture when the harness declares it and the environment does not have it", async () => {
		const tests = createTransactionScopeContractTests<undefined>({
			createEnvironment: async () => inMemoryEnvironment(),
			providesLostCommitReply: true,
		});

		await expect(
			tests.find((test) => test.name === LOST_REPLY)?.run(),
		).rejects.toThrow(/loseNextCommitReply/);
	});
});
