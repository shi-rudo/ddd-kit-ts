import { someCauseChain } from "@shirudo/base-error";
import {
	commitOutcomeOf,
	type TransactionalOptions,
	type TransactionScope,
} from "../persistence/repository/scope";
import {
	applicableContractTests,
	assert,
	assertEqual,
	bindContractEnvironment,
	type ContractTest,
	captureRejection,
	chainContainsRetryable,
	describeError,
	gatedContractTest,
} from "./contract-assertions";

const RUNS_CALLBACK_AGAIN =
	"the scope must not run the callback again after a commit without a reply, because its writes can be durable";

const REPORTS_DURABLE_COMMIT =
	"the scope must not call onNotCommitted for a commit that can be durable, because the caller can then run a command a second time";

/** One contract test; bind with `(test.skipped ? it.skip : it)(test.name, test.run)`. */
export type TransactionScopeContractTest = ContractTest;

/**
 * One isolated test environment: a scope over a database without probe
 * writes. The suite creates one per test and tears it down afterwards.
 */
export interface TransactionScopeContractEnvironment<TCtx> {
	/** The adapter under test, or the scope that the `wrap` of the harness wraps. */
	scope: TransactionScope<TCtx>;

	/** Writes a probe with this id in the transaction of `ctx`, for example one row. */
	write(ctx: TCtx, id: string): Promise<void>;

	/**
	 * Tells if the probe with this id is durable. Read it outside of the
	 * transactions of the scope. For a database, use a connection that the
	 * scope does not use.
	 */
	isDurable(id: string): Promise<boolean>;

	/**
	 * Makes the next commit durable, and then loses the reply to it, so the
	 * driver reports a failed connection. A proxy between the driver and the
	 * database can do this. If the preparation is asynchronous, return a promise
	 * that resolves when the fixture is ready. A promise that resolves only when
	 * the reply is lost blocks the test, because the commit comes later.
	 * Required when the harness declares `providesLostCommitReply`.
	 */
	loseNextCommitReply?(): void | Promise<void>;

	/** Release connections, drop schemas, etc. Called in a finally. */
	teardown?(): Promise<void>;
}

/** What a scope adapter supplies to run the contract suite. */
export interface TransactionScopeContractHarness<TCtx> {
	createEnvironment(): Promise<TransactionScopeContractEnvironment<TCtx>>;

	/**
	 * Declare `true` when each environment has `loseNextCommitReply`. Without
	 * it, the proofs of a lost commit reply are marked skipped. A scope that
	 * breaks their rule can run a command two times, so prove it for each
	 * scope over a real database.
	 */
	providesLostCommitReply?: boolean;

	/**
	 * Wraps `inner` in the scope under test. Supply it for a scope that wraps
	 * another scope, for example to retry or to trace. `createEnvironment` then
	 * supplies the scope to wrap, and the suite wraps it for each test. Without
	 * `wrap`, the test of the passed options is not in the suite.
	 */
	wrap?(inner: TransactionScope<TCtx>): TransactionScope<TCtx>;
}

/**
 * The contract test suite of the {@link TransactionScope}: the proof that an
 * adapter commits when the callback resolves, rolls back when it rejects, and
 * keeps the failure of the callback. For a commit without a reply, it proves
 * that the adapter states no safe retry, because the writes can be durable.
 *
 * Framework-agnostic: bind with
 * `(test.skipped ? it.skip : it)(test.name, test.run)`.
 */
export function createTransactionScopeContractTests<TCtx>(
	harness: TransactionScopeContractHarness<TCtx>,
): TransactionScopeContractTest[] {
	const inUnwrappedEnv = bindContractEnvironment(() =>
		harness.createEnvironment(),
	);
	const scopeUnderTest = (inner: TransactionScope<TCtx>) =>
		harness.wrap === undefined ? inner : harness.wrap(inner);
	const inEnv = (
		body: (env: TransactionScopeContractEnvironment<TCtx>) => Promise<void>,
	) =>
		inUnwrappedEnv((env) =>
			body({
				scope: scopeUnderTest(env.scope),
				write: (ctx, id) => env.write(ctx, id),
				isDurable: (id) => env.isDurable(id),
				loseNextCommitReply:
					env.loseNextCommitReply && (() => env.loseNextCommitReply?.()),
			}),
		);
	const lostCommitReplyGate = {
		capability: "providesLostCommitReply",
		satisfiedBy: harness.providesLostCommitReply === true,
	};

	return [
		{
			name: "commits the writes when the callback resolves, and resolves with its result",
			run: inEnv(async (env) => {
				let reportedNotCommitted = false;
				const result = await env.scope.transactional(
					async (ctx) => {
						await env.write(ctx, "probe-1");
						return "result of the callback";
					},
					{
						onNotCommitted: () => {
							reportedNotCommitted = true;
						},
					},
				);
				assertEqual(
					result,
					"result of the callback",
					"transactional must resolve with the result of the callback",
				);
				assert(
					await env.isDurable("probe-1"),
					"the write must be durable after transactional resolved",
				);
				assert(!reportedNotCommitted, REPORTS_DURABLE_COMMIT);
			}),
		},
		{
			name: "rolls the writes back when the callback rejects, and stays usable",
			run: inEnv(async (env) => {
				await captureRejection(
					env.scope.transactional(async (ctx) => {
						await env.write(ctx, "probe-1");
						throw new Error("the callback failed");
					}),
				);
				assert(
					!(await env.isDurable("probe-1")),
					"no write of a rejected callback may be durable",
				);
				await env.scope.transactional((ctx) => env.write(ctx, "probe-2"));
				assert(
					await env.isDurable("probe-2"),
					"a transaction after a rollback must commit its write",
				);
				assert(
					!(await env.isDurable("probe-1")),
					"a later commit must not make the write of a rejected callback durable",
				);
			}),
		},
		{
			name: "rejects with the failure of the callback, unchanged or in the cause chain",
			run: inEnv(async (env) => {
				const failure = new Error("the callback failed");
				const rejection = await captureRejection(
					env.scope.transactional(async (ctx) => {
						await env.write(ctx, "probe-1");
						throw failure;
					}),
				);
				assert(
					someCauseChain(rejection, (node) => node === failure),
					"transactional must reject with the failure of the callback, or keep it in the cause chain. " +
						"UnitOfWork reads any other rejection as a failed rollback; " +
						`got ${describeError(rejection)}`,
				);
			}),
		},
		gatedContractTest(lostCommitReplyGate, {
			name: "a lost commit reply has an unknown outcome, is not retryable, and does not run the callback again",
			run: inEnv(async (env) => {
				const { rejection, callbackRuns, reportedNotCommitted } =
					await commitWithoutReply(env);
				assertEqual(callbackRuns, 1, RUNS_CALLBACK_AGAIN);
				assert(!reportedNotCommitted, REPORTS_DURABLE_COMMIT);
				assertEqual(
					commitOutcomeOf(rejection),
					"unknown",
					"the commit outcome of a commit without a reply must be unknown, because its writes can be durable",
				);
				assert(
					!chainContainsRetryable(rejection),
					"a commit without a reply must not be retryable, because a retry can run the command a second time; " +
						`got ${describeError(rejection)}`,
				);
			}),
		}),
		gatedContractTest(lostCommitReplyGate, {
			name: "commits a later transaction after a lost commit reply",
			run: inEnv(async (env) => {
				await commitWithoutReply(env);
				await env.scope.transactional((ctx) => env.write(ctx, "probe-2"));
				assert(
					await env.isDurable("probe-2"),
					"a transaction after a lost commit reply must commit its write",
				);
			}),
		}),
		...applicableContractTests(harness.wrap !== undefined, {
			name: "a wrapping scope passes the transactional options on unchanged",
			run: inUnwrappedEnv(async (env) => {
				const received: (TransactionalOptions | undefined)[] = [];
				const reportedCallbacks: unknown[] = [];
				const wrapped = scopeUnderTest({
					transactional: async (fn, options) => {
						received.push(options);
						const result = await env.scope.transactional(fn);
						options?.onNotCommitted?.({ callback: fn, result });
						return result;
					},
				});
				const options: Required<TransactionalOptions> = {
					signal: new AbortController().signal,
					onAttemptStart: () => {},
					onNotCommitted: ({ callback }) => {
						reportedCallbacks.push(callback);
					},
				};
				const work = (ctx: TCtx) => env.write(ctx, "probe-1");
				await wrapped.transactional(work, options);
				assert(
					received.length > 0,
					"a wrapping scope must open the transaction with the scope that it wraps",
				);
				for (const name of ["signal", "onAttemptStart"] as const) {
					assert(
						received.every((passed) => passed?.[name] === options[name]),
						`a wrapping scope must pass ${name} on unchanged`,
					);
				}
				assert(
					reportedCallbacks.includes(work),
					"a wrapping scope must pass onNotCommitted on. If it gives the wrapped scope its own callback, " +
						"it must report the callback that it received",
				);
			}),
		}),
	];
}

/** Runs one transaction whose commit is durable and whose reply is lost. */
async function commitWithoutReply<TCtx>(
	env: TransactionScopeContractEnvironment<TCtx>,
): Promise<{
	readonly rejection: unknown;
	readonly callbackRuns: number;
	readonly reportedNotCommitted: boolean;
}> {
	assert(
		env.loseNextCommitReply !== undefined,
		"the harness declares providesLostCommitReply, so each environment must have loseNextCommitReply",
	);
	let callbackRuns = 0;
	let reportedNotCommitted = false;
	await env.loseNextCommitReply();
	const outcome = await env.scope
		.transactional(
			async (ctx) => {
				callbackRuns += 1;
				// A second run writes another probe, so a unique id cannot hide it.
				await env.write(ctx, `probe-1-run-${callbackRuns}`);
			},
			{
				onNotCommitted: () => {
					reportedNotCommitted = true;
				},
			},
		)
		.then(
			() => ({ rejected: false }) as const,
			(rejection: unknown) => ({ rejected: true, rejection }) as const,
		);
	assert(
		outcome.rejected,
		callbackRuns > 1
			? RUNS_CALLBACK_AGAIN
			: "transactional must reject when the reply to its commit is lost. " +
					"If the driver reported no failure, loseNextCommitReply did not lose the reply",
	);
	assert(
		await env.isDurable("probe-1-run-1"),
		"loseNextCommitReply must make the commit durable before it loses the reply",
	);
	return {
		rejection: outcome.rejection,
		callbackRuns,
		reportedNotCommitted,
	};
}
