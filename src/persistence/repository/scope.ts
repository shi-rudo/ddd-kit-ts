import { findInCauseChain } from "@shirudo/base-error";

/** Options passed to {@link TransactionScope.transactional}. */
export interface TransactionalOptions {
	/**
	 * Cooperative-cancellation signal forwarded from `withCommit` /
	 * `UnitOfWork.run`. The kit does not interrupt an in-flight query
	 * itself: it pre-checks `aborted` before opening the transaction and
	 * exposes the signal for the work callback to poll. A scope whose
	 * driver supports cancellation (passing the signal to the query, an
	 * interactive-transaction timeout) SHOULD honor it to abort work
	 * already in progress; scopes that ignore it stay correct, just not
	 * eagerly cancellable.
	 */
	readonly signal?: AbortSignal;
	/**
	 * Tells the caller that a new attempt starts. A scope that can open more
	 * than one transaction for one call (a retrying scope) calls it before
	 * each attempt opens its transaction. The caller can then tell a failure
	 * to open the next attempt apart from a failure of the previous one. A
	 * scope that opens one transaction per call can ignore it. A scope that
	 * wraps another scope passes the options on unchanged.
	 */
	readonly onAttemptStart?: () => void;
	/**
	 * Tells the caller that a transaction surely did not commit, although its
	 * callback resolved. The scope that owns the transaction calls it before it
	 * rejects. It passes the callback that it received, which names the
	 * transaction, and the value that the callback resolved with, which names the
	 * attempt. The rejection cannot do that, because it can come from a later
	 * attempt or from another transaction.
	 *
	 * Do not call it when the commit is durable or its outcome is unknown: the
	 * caller can then run a command a second time. A leased idempotency key
	 * stays locked until its lease expires if the scope does not call it. A
	 * scope that wraps another scope passes the hook on unchanged. If it gives
	 * the inner scope its own callback in place of the received one, it passes a
	 * hook that reports the received callback.
	 */
	readonly onNotCommitted?: (transaction: {
		readonly callback: unknown;
		readonly result: unknown;
	}) => void;
}

/**
 * Transaction-scope abstraction.
 *
 * Wraps a block of work so it runs inside the persistence layer's native
 * transaction (Postgres `BEGIN`/`COMMIT`, Mongo session, Drizzle / Prisma
 * `$transaction`, etc.). The block commits when the callback resolves
 * and rolls back if it throws.
 *
 * `TCtx` is the persistence layer's transaction handle: Drizzle's `tx`,
 * Prisma's `tx`, Mongo's session, etc. The scope opens the transaction
 * and passes the handle to `fn`, and the repositories of the transaction use
 * that handle.
 *
 * No default for `TCtx`: every implementor names their context type
 * explicitly. For genuinely context-free scopes (in-memory tests, naive
 * no-tx scopes) use `TransactionScope<undefined>`: that's a conscious
 * "there is nothing meaningful here" statement, not an accidental
 * `unknown` fallback.
 *
 * Intentionally minimal: the scope itself does no change tracking and
 * no commit-time flush. Those concerns live in the layers above: a
 * repository adapter derives its change set, `withCommit` orchestrates the
 * event lifecycle, and `UnitOfWork` owns tracking and atomic flush. See
 * "TransactionScope stays minimal; the Unit of Work lives above it" in
 * docs/guide/design-decisions.md.
 *
 * @example Drizzle implementation. A production scope over `node-postgres`
 * needs two guards that this sketch leaves out. The outbox guide shows them.
 * ```typescript
 * class DrizzleScope implements TransactionScope<DrizzleTx> {
 *   constructor(private db: DrizzleDb) {}
 *   async transactional<T>(fn: (tx: DrizzleTx) => Promise<T>): Promise<T> {
 *     return this.db.transaction((tx) => fn(tx));
 *   }
 * }
 * ```
 *
 * @example Use site: a unit of work owns the scope
 * ```typescript
 * const uow = new UnitOfWork({ scope, outbox, repositories: { orders } });
 *
 * await uow.run(async ({ repositories }) => {
 *   const order = await repositories.orders.getById(orderId);
 *   order.confirm();
 *   repositories.orders.update(order, { expectedVersion });
 * });
 * ```
 *
 * The `UnitOfWork` opens the transaction and gives its handle to the `create`
 * and `flush` of each repository definition. The scope alone flushes no change
 * and collects no event.
 *
 * Repository contracts take no tx handle: it
 * is wired into a concrete repository at construction time, not threaded
 * through every call.
 *
 * **A rejection after `fn` resolved.** The commit can be durable although
 * the scope rejects, for example when the connection fails after the scope
 * sent the commit. A scope that knows how its commit ended states it: an
 * error in the cause chain of the rejection carries a `commitOutcome`
 * property with a {@link CommitOutcome}. Without that property, the outcome
 * is unknown, also when the rejection is retryable: `retryable` recommends a
 * new attempt and states nothing about the commit. But a retrying scope acts
 * on it, so do not mark a rejection with an unknown outcome as retryable.
 * A scope that states `"not-committed"` for its own transaction also calls
 * {@link TransactionalOptions.onNotCommitted}.
 * `createTransactionScopeContractTests` from `@shirudo/ddd-kit/testing`
 * proves these rules for an adapter.
 */
export interface TransactionScope<TCtx> {
	transactional<T>(
		fn: (ctx: TCtx) => Promise<T>,
		options?: TransactionalOptions,
	): Promise<T>;
}

/**
 * How the commit of a transaction ended when its scope rejects after the
 * callback resolved. `"not-committed"`: no write of the transaction is
 * durable. `"unknown"`: the writes can be durable.
 */
export type CommitOutcome = "not-committed" | "unknown";

/**
 * The commit outcome that a rejection of a {@link TransactionScope} states.
 * Only a rejection after the callback resolved has a commit outcome.
 */
export function commitOutcomeOf(rejection: unknown): CommitOutcome {
	return (
		findInCauseChain(rejection, statesCommitOutcome)?.commitOutcome ?? "unknown"
	);
}

function statesCommitOutcome(
	error: unknown,
): error is { readonly commitOutcome: CommitOutcome } {
	const stated = (error as { commitOutcome?: unknown } | null | undefined)
		?.commitOutcome;
	return stated === "not-committed" || stated === "unknown";
}
