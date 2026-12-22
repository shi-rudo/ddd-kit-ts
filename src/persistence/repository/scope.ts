import { findInCauseChain } from "@shirudo/base-error";
import { nearestRetryableMarker } from "../../errors/retryable-marker";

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
 * and passes the handle to `fn`; the use case binds its repositories to
 * that handle (typically by constructing a tx-scoped repo from the ctx).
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
 * @example Use site: bind repos to the live transaction
 * ```typescript
 * await scope.transactional(async (tx) => {
 *   // Construct tx-bound repos from ctx (your factory / DI of choice)
 *   const orderRepository = makeOrderRepository(tx);
 *
 *   const order = await orderRepository.getById(orderId);
 *   order.confirm();
 *   orderRepository.update(order, { expectedVersion: versionAtLoad });
 * });
 * ```
 *
 * Repository contracts take no tx handle: it
 * is wired into a concrete repository at construction time, not threaded
 * through every call. Different ORMs have different idioms for that
 * (constructor injection, factory functions, `withTx` chains); pick one
 * and keep it consistent.
 *
 * **A rejection after `fn` resolved.** The commit can be durable although
 * the scope rejects, for example when the connection fails after the scope
 * sent the commit. A scope that knows how its commit ended states it: an
 * error in the cause chain of the rejection carries a `commitOutcome`
 * property with a {@link CommitOutcome}. Without that property, the nearest
 * `retryable` marker in the cause chain decides: `retryable: true` states
 * that nothing committed, and every other rejection leaves the outcome
 * unknown. So mark a rejection as retryable only when the transaction did
 * not commit. `createTransactionScopeContractTests` from
 * `@shirudo/ddd-kit/testing` proves these rules for an adapter.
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
	const report = findInCauseChain(rejection, statesCommitOutcome);
	if (report !== undefined) return report.commitOutcome;
	return nearestRetryableMarker(rejection) === true
		? "not-committed"
		: "unknown";
}

function statesCommitOutcome(
	error: unknown,
): error is { readonly commitOutcome: CommitOutcome } {
	const stated = (error as { commitOutcome?: unknown } | null | undefined)
		?.commitOutcome;
	return stated === "not-committed" || stated === "unknown";
}
