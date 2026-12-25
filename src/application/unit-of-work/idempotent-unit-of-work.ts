import type { AnyDomainEvent } from "../../domain/event/domain-event";
import {
	type IdempotentCommitRequest,
	type IdempotentCommitResult,
	type IdempotentExecution,
	idempotentCommitSteps,
	type WithIdempotentCommitDeps,
	type WithLeasedIdempotentCommitDeps,
} from "../idempotency/idempotency";
import {
	type RepositoriesOf,
	type RunOptions,
	type UnitOfWorkContext,
	type UnitOfWorkDeps,
	UnitOfWorkRunner,
} from "./unit-of-work";

/** The deps of an {@link IdempotentUnitOfWork} over a transactional store. */
export interface IdempotentUnitOfWorkDeps<
	Evt extends AnyDomainEvent,
	TCtx,
	TDefinitions extends Record<string, unknown>,
> extends UnitOfWorkDeps<Evt, TCtx, TDefinitions>,
		Pick<WithIdempotentCommitDeps<Evt, TCtx>, "idempotency"> {}

/** The deps of an {@link IdempotentUnitOfWork} over a leased store. */
export interface LeasedIdempotentUnitOfWorkDeps<
	Evt extends AnyDomainEvent,
	TCtx,
	TDefinitions extends Record<string, unknown>,
> extends UnitOfWorkDeps<Evt, TCtx, TDefinitions>,
		Pick<
			WithLeasedIdempotentCommitDeps<Evt, TCtx>,
			"idempotency" | "reconcileIdempotency" | "onIdempotencyError"
		> {}

/**
 * A unit of work that runs a command at most one time for each idempotency
 * key. One `run()` claims the key, runs the work with the repositories, and
 * stores the outcome of the work, all in the transaction of the write. A later
 * `run()` with the same key and fingerprint returns the stored outcome. It
 * calls neither the work nor a repository factory.
 *
 * The rules of `UnitOfWork` apply to the repositories, the transaction,
 * the events, and the errors. The rules of `withIdempotentCommit` apply
 * to the key, the fingerprint, the outcome, and the two store families. These
 * rules are specific to the combination:
 *
 * - The store writes the outcome after the flush of the repositories and
 *   before the outbox write.
 * - A failure of the store before the commit reaches the caller unchanged,
 *   and the transaction rolls back. This applies to `claim`, to `complete`,
 *   and to the renewal of a lease. So a lost lease is an
 *   `IdempotencyClaimLostError`, and no write is durable.
 *
 * Construct one instance per operation, as for `UnitOfWork`.
 */
export class IdempotentUnitOfWork<
	Evt extends AnyDomainEvent,
	TCtx,
	TDefinitions extends Record<string, unknown>,
> {
	private readonly runner: UnitOfWorkRunner<Evt, TCtx, TDefinitions>;

	constructor(
		private readonly deps:
			| IdempotentUnitOfWorkDeps<Evt, TCtx, TDefinitions>
			| LeasedIdempotentUnitOfWorkDeps<Evt, TCtx, TDefinitions>,
	) {
		this.runner = new UnitOfWorkRunner(deps, "IdempotentUnitOfWork");
	}

	/**
	 * Runs `work` for a fresh key and commits its writes together with its
	 * outcome. `replayed` is `true` when the outcome comes from an earlier run
	 * of the key.
	 */
	public async run<R>(
		request: IdempotentCommitRequest,
		work: (
			context: UnitOfWorkContext<RepositoriesOf<TDefinitions>>,
			execution: IdempotentExecution,
		) => Promise<R>,
		options?: RunOptions,
	): Promise<IdempotentCommitResult<R>> {
		const steps = idempotentCommitSteps(this.deps, request);
		const outcome = await this.runner.run<IdempotentCommitResult<R>>(
			steps.scope,
			async (tx, tracked) => {
				const claim = await steps.claim(tx);
				if (claim.status === "completed") {
					return { replayed: true, result: claim.outcome as R };
				}
				const result = await tracked((context) =>
					work(context, claim.execution),
				);
				await claim.complete(result);
				return { replayed: false, result };
			},
			options,
			steps.failureBeforeCommit,
		);
		if (!outcome.replayed) await steps.confirm();
		return outcome;
	}
}
