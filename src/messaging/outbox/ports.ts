import type { AggregateIdentity } from "../../domain/aggregate/aggregate-identity";
import type { AnyDomainEvent } from "../../domain/event/domain-event";
import type { ExecutionContext } from "../../internal/async/execution";
import type {
	CommittedDomainEvent,
	EventCommitCandidate,
} from "../committed-event";

/**
 * One pending event in the outbox plus the opaque id the implementation
 * needs to ack it via `markDispatched`. The library does not prescribe
 * what `dispatchId` looks like: an implementation can reuse the event's
 * own `eventId`, generate its own UUID, use the row's auto-increment
 * primary key, or whatever the storage layer prefers.
 */
export interface OutboxRecord<Evt extends AnyDomainEvent>
	extends CommittedDomainEvent<Evt> {
	dispatchId: string;

	/**
	 * The failed delivery attempts of the record so far. A plain `Outbox`
	 * can omit it. A {@link DispatchTrackingOutbox} sets it, see
	 * {@link TrackedOutboxRecord}.
	 */
	attempts?: number;

	/**
	 * The token of the claim that returned this record. An adapter whose
	 * `getPending` claims sets it, with a new token for each claim of a record.
	 * {@link DispatchTrackingOutbox.markFailed},
	 * {@link DispatchTrackingOutbox.postpone},
	 * {@link DispatchTrackingOutbox.moveToDeadLetters}, and
	 * {@link DispatchTrackingOutbox.releaseClaims} read it.
	 */
	claimToken?: string;
}

/**
 * A pending record of a {@link DispatchTrackingOutbox}, with its attempt
 * count and its postponement count. Each count is an integer of at least `0`.
 */
export interface TrackedOutboxRecord<Evt extends AnyDomainEvent>
	extends OutboxRecord<Evt> {
	attempts: number;

	/** The postponements of the record so far (see `postpone`). */
	postponements: number;
}

/** A record of the dead-letter set; see {@link DispatchTrackingOutbox.deadLetters}. */
export interface DeadLetterRecord<Evt extends AnyDomainEvent>
	extends CommittedDomainEvent<Evt> {
	dispatchId: string;
	/** Failed delivery attempts when the record was dead-lettered. */
	attempts: number;
	/** The text of the last reported error (see {@link FailedOutboxDelivery.error}), if any. */
	lastError?: string;
}

/**
 * Write half of the transactional outbox: the only outbox capability the
 * write side (`withCommit`, `UnitOfWork`) depends on. Persisting the
 * events atomically with the aggregate state is the kit's guarantee;
 * DELIVERY is a separate, replaceable concern.
 *
 * Implement ONLY this interface to plug in an external delivery
 * solution: `add()` writes into that solution's outbox storage inside
 * the transaction it receives, and its own listener (polling or
 * WAL/CDC-based, such as a Debezium-style connector, a delivery
 * library, or a broker-native outbox) owns delivery entirely. The
 * kit-side poll surface ({@link Outbox}) is then never involved. See
 * the outbox guide, "External dispatchers".
 *
 * The writer owns the source-head rules of `add` and `endEventSources`: a
 * locked head for each source, the predecessor link, the exact retry, and the
 * ended mark. On PostgreSQL, a writer that delivers itself forwards `add` to
 * `PgOutbox.addForDeliveryByCaller` and `endEventSources` to
 * `PgOutbox.endEventSources` of `@shirudo/ddd-kit-pg`. The kit gives such a
 * delivery no order across commits; only `previousEventfulAggregateVersion`
 * shows it. A receiver that needs the order of one source uses the
 * `OutboxDispatcher`.
 *
 * The caller hands over the transaction that the `TransactionScope` opened.
 * Write with it: a writer that ignores `tx` still compiles, but its write
 * does not roll back with the aggregate. The rollback tests of
 * `createOutboxContractTests` catch this. An outbox that does not use a
 * transaction, such as `InMemoryOutbox`, leaves the parameter out.
 *
 * @template TCtx - The transaction type of the `TransactionScope`.
 */
export interface OutboxWriter<Evt extends AnyDomainEvent, TCtx = unknown> {
	/**
	 * Finalizes and persists event commit candidates. Called from inside
	 * `withCommit`'s transactional callback, atomically with the aggregate
	 * write.
	 *
	 * For every qualified aggregate source, the adapter must serialize source
	 * advancement, read its last eventful aggregate version, write that value as
	 * `previousEventfulAggregateVersion` on every event in the candidate's
	 * commit, and advance the source head to `aggregateVersion` in the SAME
	 * transaction. A state-only aggregate commit does not call `add()` and must
	 * therefore not advance this event-source head.
	 *
	 * A qualified source position `(aggregateType, aggregateId,
	 * aggregateVersion, commitSequence)` MUST identify one immutable event. All
	 * candidates for the same aggregate commit MUST also agree on `commitSize`.
	 * Enforce both constraints before advancing the source head; a conflicting
	 * retry must reject without replacing the stored event or changing the head.
	 * A new event whose `aggregateVersion` is below the source head must reject
	 * too: the head only moves forward. Each of these conflicts is a bug of the
	 * caller. The adapters of the kit throw a `KitWiringError` with the code
	 * `EVENT_COLLECTION_FAILED`.
	 *
	 * **Idempotency:** implementations should dedupe on
	 * `candidate.event.eventId`. `withCommit` itself does not retry, but the
	 * surrounding use case (a queue consumer, an HTTP retry, a transactional
	 * outbox-dispatcher loop) may legitimately invoke the same write more than
	 * once. A unique-key constraint on `(eventId)` in the outbox table is the
	 * standard implementation; the source-head update and dedupe decision must
	 * share the transaction. Idempotency applies only to an exact candidate
	 * retry: the same event ID, qualified source, aggregate version, commit
	 * sequence, and commit size. Reusing an `eventId` for another source or
	 * position is a caller bug: adapters that retain the conflicting record
	 * should reject it rather than replace or silently reinterpret it as a retry.
	 *
	 * **Fidelity:** a read returns each payload and metadata value exactly as
	 * added, or `add` rejects. Never change a value without an error. The key
	 * order of a record can change. See "One rule for plain data" in the design
	 * decisions.
	 */
	add: (
		events: ReadonlyArray<EventCommitCandidate<Evt>>,
		tx: TCtx,
	) => Promise<void>;

	/**
	 * Ends the event sources of removed aggregates. Called from inside
	 * `withCommit`'s transactional callback, after `add()`, atomically with
	 * the removal.
	 *
	 * For every source that has a head, the adapter marks the head as ended
	 * in the SAME transaction. The mark must outlive any retention of heads:
	 * a pruned ended head opens the source again. A source without a head
	 * has no events, so it has no continuity to protect: it stays open, and
	 * its first event starts a new head. After the mark, `add()` must reject
	 * a new event of that source: its aggregate was created again under a
	 * removed identity, which the kit does not support. An exact retry of a
	 * stored event stays idempotent, and ending a source twice is not an
	 * error.
	 */
	endEventSources: (
		sources: ReadonlyArray<AggregateIdentity>,
		tx: TCtx,
	) => Promise<void>;
}

/**
 * Transactional outbox port: the bridge between the write-side
 * transaction and the (out-of-band) event dispatcher.
 *
 * Lifecycle:
 *  1. `add()` inside the write transaction (`withCommit` calls this) so
 *     events persist atomically with the aggregate state
 *     ({@link OutboxWriter}, the only part the write side needs).
 *  2. An outbox dispatcher (the kit's `OutboxDispatcher` or your own)
 *     polls `getPending()` and forwards the events to subscribers /
 *     external brokers.
 *  3. After successful dispatch, the dispatcher calls `markDispatched()`
 *     with the records' `dispatchId`s so they don't come back next poll.
 *
 * `markDispatched` is required to be idempotent: calling it with an id
 * that's already marked is a no-op, not an error. This lets the
 * dispatcher safely retry on partial-failure.
 *
 * **Competing dispatcher instances** are an adapter contract, not a
 * dispatcher feature: a transactional implementation that should
 * support several concurrent pollers must make `getPending` claim the
 * returned records (a lease, a visibility timeout, or a row lock). A
 * poll must return a record only together with each earlier pending
 * record of the same event source. A claim keeps an earlier record out
 * of a poll, and a row lock of another statement does the same. The
 * redelivery delay of a failed record does the same in a
 * {@link DispatchTrackingOutbox}. In each case, the poll must hold back
 * the later records of that source. Without this rule, a subscriber gets
 * a later event of an aggregate before its predecessor. `FOR UPDATE SKIP
 * LOCKED` alone does not meet this rule: the poll skips the locked record
 * and returns the later record of its source. Without claiming, run one
 * logical dispatcher per outbox.
 *
 * The bundled dispatcher supplies an {@link ExecutionContext} to every poll-side
 * operation. Production adapters MUST pass its signal to native I/O or enforce
 * a native timeout no later than `deadlineAt`; the shell can bound its wait but
 * cannot terminate a promise that ignores cancellation. A timed-out write has
 * an unknown outcome. Acknowledgements must remain idempotent when they complete
 * late; a late failure update may count its original delivery attempt and must
 * still no-op after the record was dispatched. An adapter that claims ignores a
 * failure update for a claim that a later claim replaced.
 */
export interface Outbox<Evt extends AnyDomainEvent, TCtx = unknown>
	extends OutboxWriter<Evt, TCtx> {
	/**
	 * Returns up to `limit` outbox records that have not yet been
	 * dispatched, **in the order of their positions**. Within one event
	 * source, that is the commit order: the adapter serializes the writers of
	 * a source, so a later commit gets a later position. Across sources, two
	 * concurrent transactions can commit in the other order than their
	 * positions, so the port promises no order between sources. The ordering
	 * is part of the port contract: `withCommit` promises subscribers
	 * per-aggregate causal order, and a sequential dispatcher can only honor
	 * that promise when this read is ordered. SQL-backed implementations need
	 * a monotonic position column (an auto-increment primary key works) and an
	 * `ORDER BY` on it; a bare `SELECT` returns rows in storage order, not
	 * insertion order. The dispatcher polls
	 * this on a schedule. When `limit` is omitted, the implementation
	 * decides on a default page size. The bundled dispatcher always supplies
	 * `context`; it is optional only so existing adapters remain assignable.
	 */
	getPending: (
		limit?: number,
		context?: ExecutionContext,
	) => Promise<ReadonlyArray<OutboxRecord<Evt>>>;

	/**
	 * Marks the given dispatch records as delivered so subsequent
	 * `getPending` calls don't return them. After this call resolves, no
	 * poll returns one of the records again, at any later time: not after the
	 * end of a claim or of a redelivery delay, and not from a replica that
	 * lags behind. The bundled dispatcher ends its pass with an
	 * `AcknowledgedRecordPendingError` when it sees such a record. It
	 * remembers a bounded number of acknowledged records, so it does not see
	 * each one. Must be idempotent on
	 * already-marked ids, including a late completion after the caller's
	 * storage deadline. The bundled dispatcher always supplies `context`.
	 */
	markDispatched: (
		dispatchIds: ReadonlyArray<string>,
		context?: ExecutionContext,
	) => Promise<void>;
}

/**
 * One failed delivery attempt, as a dispatcher reports it with
 * {@link DispatchTrackingOutbox.markFailed}.
 */
export interface FailedOutboxDelivery {
	/**
	 * The outbox keeps the text that `lastErrorText` returns for it as the last
	 * error of the record. A report without an error keeps the earlier text. A
	 * requeue clears the text.
	 */
	readonly error?: unknown;

	/**
	 * How long the outbox holds back the record after this failure, in
	 * milliseconds: a finite number of at least `0`. With `0`, the next poll
	 * can return the record.
	 */
	readonly redeliveryDelayMs: number;
}

/**
 * One postponement of a record, as a dispatcher reports it with
 * {@link DispatchTrackingOutbox.postpone}.
 */
export interface OutboxPostponement {
	/**
	 * How long the outbox holds back the record, in milliseconds: a finite
	 * number of at least `0`. With `0`, the next poll can return the record.
	 */
	readonly redeliveryDelayMs: number;
}

/**
 * Optional extension of {@link Outbox} for dispatchers that track
 * delivery failures. Without failure tracking, a poison message (an
 * event whose delivery always throws) is redelivered forever: it comes
 * back from every `getPending` poll, blocks per-aggregate ordering
 * behind it, and burns the dispatcher's cycles. This extension gives
 * the dispatcher a bounded-retry story: report each failed delivery via
 * {@link markFailed}; the implementation moves records past its
 * attempt ceiling to a dead-letter set that `getPending` no longer
 * returns, and {@link deadLetters} exposes them for alerting and manual
 * inspection. Below the ceiling, the implementation holds back a failed
 * record for the redelivery delay of the report. A dispatcher that must
 * not count a failure against the ceiling reports it via {@link postpone}:
 * the implementation holds back the record and counts no attempt. A
 * dispatcher reports a failure that a retry cannot repair via
 * {@link moveToDeadLetters}: the implementation dead-letters the record
 * below the ceiling. A dispatcher that claimed a record and does not deliver
 * it ends the claim via {@link releaseClaims}. After the fix of a dead
 * letter, {@link requeueDeadLetters} returns the record to automatic
 * dispatch. A delivery by hand followed by `markDispatched` also clears a
 * dead-lettered record.
 *
 * See the outbox guide's dispatcher recipe for the retry-then-dead-letter
 * loop this port shape supports.
 */
export interface DispatchTrackingOutbox<
	Evt extends AnyDomainEvent,
	TCtx = unknown,
> extends Outbox<Evt, TCtx> {
	/**
	 * The poll of {@link Outbox.getPending}. Each record that it returns has
	 * its attempt count and its postponement count.
	 */
	getPending: (
		limit?: number,
		context?: ExecutionContext,
	) => Promise<ReadonlyArray<TrackedOutboxRecord<Evt>>>;

	/**
	 * Records one failed delivery attempt for the given record:
	 * increments its attempt count (surfaced as
	 * {@link TrackedOutboxRecord.attempts}) and, once the implementation's
	 * ceiling is reached, moves the record to the dead-letter set.
	 * A no-op for unknown or already-dispatched ids (a late failure
	 * report after a successful retry must not resurrect the record).
	 *
	 * Pass the record that `getPending` returned. An adapter that claims
	 * accepts the report only with the `claimToken` of the newest claim of
	 * the record, and it can reject a report without a token. A report for
	 * a claim that a later claim replaced is a no-op: it counts no attempt
	 * and dead-letters nothing. Without this rule, a dispatcher whose
	 * delivery outlasted its claim dead-letters a record that another
	 * dispatcher holds. A report for a claim from before a requeue of the
	 * record is a no-op too. Without this rule, a late report counts against
	 * the fresh attempt budget.
	 *
	 * The end of a claim does not replace it. The report for the newest
	 * claim counts until a later claim or a requeue. Without this rule, a
	 * delivery that outlasts its claim counts no attempt, and a slow poison
	 * record does not dead-letter.
	 *
	 * While the record stays pending, the outbox holds it back for
	 * `failure.redeliveryDelayMs`. A poll must not return the record before
	 * the delay ends, and it must return the record after that. The outbox
	 * measures the delay with its own clock, from the moment at which it
	 * counts the report. A dispatcher that passes a duration does not depend
	 * on the difference between its clock and the clock of the store. The
	 * held-source rule of {@link Outbox} applies: the poll holds back the
	 * later records of that source too. The delay must not hold back a
	 * record of another source: a record that the poll holds back must not
	 * count against the limit of the poll. Without the delay, a dispatcher
	 * can pace a failed record only with a pause of its whole poll loop. One
	 * poison record then stops every source. A requeue ends the delay.
	 *
	 * The adapter must reject a report whose `redeliveryDelayMs` is not a
	 * finite number of at least `0`. It must count no attempt for that
	 * report. Without this rule, a report without a delay holds back
	 * nothing, and the record returns at each poll.
	 *
	 * Returns the exact dead-letter record only on the call that performs
	 * that transition; retries below the ceiling and no-ops return
	 * `undefined`. This lets productive pollers emit an immediate signal
	 * without scanning the durable dead-letter set after every failure. A late
	 * completion may count that original delivery attempt; it must still no-op if
	 * the record was dispatched in the meantime. The bundled dispatcher never
	 * reissues the same store call and always supplies `context`.
	 */
	markFailed: (
		record: Pick<OutboxRecord<Evt>, "dispatchId" | "claimToken">,
		failure: FailedOutboxDelivery,
		context?: ExecutionContext,
	) => Promise<DeadLetterRecord<Evt> | undefined>;

	/**
	 * Postpones the delivery of a pending record: the outbox holds back the
	 * record for `postponement.redeliveryDelayMs`. The call counts one
	 * postponement (surfaced as {@link TrackedOutboxRecord.postponements})
	 * and no attempt, so it never dead-letters a record. {@link markFailed}
	 * keeps the postponement count. A no-op for unknown, dispatched, and
	 * dead-lettered ids.
	 *
	 * The rules of the redelivery delay of {@link markFailed} apply. The
	 * outbox measures the delay with its own clock. A poll must not return
	 * the record before the delay ends, and it must return the record after
	 * that. The poll holds back the later records of that source too, and it
	 * holds back no record of another source. A later failure report or
	 * postponement replaces the delay. The adapter must reject a postponement
	 * whose `redeliveryDelayMs` is not a finite number of at least `0`, and
	 * it must count nothing for that call.
	 *
	 * Without this method, a dispatcher has two bad answers to a failure
	 * that is not the fault of the record, such as a broker that is not
	 * available. A failure report spends the attempt budget of a record that
	 * is not poison. A record without a report returns at each poll, and
	 * the dispatcher must stop the records of every source to pace it.
	 *
	 * Pass the record that `getPending` returned. An adapter that claims
	 * accepts the postponement only with the `claimToken` of the newest
	 * claim of the record, and it can reject a postponement without a token.
	 * A postponement for a claim that a later claim or a requeue replaced is
	 * a no-op. An accepted postponement ends the claim of the record: the
	 * record returns after the delay, not after the claim. The bundled
	 * dispatcher always supplies `context`.
	 */
	postpone: (
		record: Pick<OutboxRecord<Evt>, "dispatchId" | "claimToken">,
		postponement: OutboxPostponement,
		context?: ExecutionContext,
	) => Promise<void>;

	/**
	 * Moves a pending record to the dead-letter set, whatever its attempt
	 * count. The call counts the failed delivery as one attempt, records the
	 * error as {@link markFailed} does, and returns the dead-letter record.
	 * A no-op for unknown, dispatched, and dead-lettered ids: it returns
	 * `undefined`.
	 *
	 * Without this method, a dispatcher has one answer to a failure that a
	 * retry cannot repair, such as a payload that the receiver rejects. Then
	 * the record waits for a redelivery delay after each failure report, and
	 * it holds back its source until the attempt ceiling.
	 *
	 * Pass the record that `getPending` returned. The claim rules of
	 * {@link markFailed} apply. An adapter that claims accepts the call only
	 * with the `claimToken` of the newest claim of the record, and it can
	 * reject a call without a token. A call for a claim that a later claim or
	 * a requeue replaced is a no-op. The end of a claim does not replace it.
	 *
	 * A dead letter of this call is a dead letter of {@link markFailed}:
	 * {@link deadLetters} returns it, {@link requeueDeadLetters} returns it
	 * to pending with a fresh attempt budget, and `markDispatched` clears
	 * it. The bundled dispatcher always supplies `context`.
	 */
	moveToDeadLetters: (
		record: Pick<OutboxRecord<Evt>, "dispatchId" | "claimToken">,
		failure: Pick<FailedOutboxDelivery, "error">,
		context?: ExecutionContext,
	) => Promise<DeadLetterRecord<Evt> | undefined>;

	/**
	 * How long a claim of {@link getPending} lasts, in milliseconds from the
	 * poll. `undefined` if `getPending` does not claim, and `Infinity` if no
	 * clock ends a claim. The value must not change.
	 *
	 * A poll claims all its records at the same time, but the dispatcher
	 * delivers them one after the other. So the claims of a slow batch can end
	 * before its last delivery, and a second dispatcher then delivers the same
	 * records. The bundled dispatcher ends the batch before that: it starts no
	 * delivery when the claim can end before the delivery and its
	 * acknowledgement. It then releases the remainder of the batch.
	 *
	 * The property is required, so that an adapter or a wrapper cannot omit the
	 * lease without an error. State a lease that is not longer than the claims
	 * in the store.
	 */
	readonly claimLeaseMs: number | undefined;

	/**
	 * Ends the claims of records that the caller did not deliver, so that the
	 * next poll can return them. The call counts no attempt and no
	 * postponement, and it keeps the redelivery delay of a record. A no-op for
	 * unknown, dispatched, and dead-lettered ids. An adapter whose
	 * {@link getPending} does not claim has nothing to end: its method does
	 * nothing.
	 *
	 * Without this method, a record that a stopped dispatcher claimed and did
	 * not deliver waits for the end of its claim, and the later records of its
	 * source wait with it.
	 *
	 * Pass the records that `getPending` returned. An adapter that claims ends
	 * a claim only for the `claimToken` of the newest claim of the record, and
	 * it can reject a call with a record without a token. A release of a claim
	 * that a later claim or a requeue replaced is a no-op. Without this rule,
	 * a late release ends the claim of another dispatcher, and a third one
	 * then delivers the same record.
	 *
	 * Do not release a record whose delivery began and has no known outcome,
	 * for example after an abort: the receiver can have the event, and the
	 * claim holds back the second delivery. The bundled dispatcher releases
	 * only records that it did not hand to its sink, and it always supplies
	 * `context`.
	 */
	releaseClaims: (
		records: ReadonlyArray<
			Pick<OutboxRecord<Evt>, "dispatchId" | "claimToken">
		>,
		context?: ExecutionContext,
	) => Promise<void>;

	/**
	 * The records that exhausted their delivery attempts, and the records
	 * that {@link moveToDeadLetters} moved. They no longer come back from
	 * `getPending`; wire this to durable alerting and reconciliation so
	 * poison messages surface even if the poller stops between this store
	 * transition and its immediate observer callback.
	 */
	deadLetters: () => Promise<ReadonlyArray<DeadLetterRecord<Evt>>>;

	/**
	 * Moves the named dead-lettered records back to pending. Each record keeps
	 * its `dispatchId`, event, source, and commit position, and gets a fresh
	 * attempt budget. `getPending` returns it at its position again, so before
	 * the records of its source that committed after it. The requeue ends the
	 * redelivery delay of the record and sets its postponement count to `0`.
	 * In an adapter that claims, the requeue ends each claim of the record.
	 *
	 * A no-op for an id that is not dead-lettered: unknown, pending, or
	 * dispatched. A repeated call therefore does not reset an attempt budget.
	 * `add` does not requeue: an exact retry of `add` leaves a dead letter dead,
	 * so a late retry of a use case cannot revive it.
	 *
	 * An operator calls this outside the write transaction, like the rest of
	 * the poll side, so the port has no transaction parameter.
	 */
	requeueDeadLetters: (
		dispatchIds: ReadonlyArray<string>,
		context?: ExecutionContext,
	) => Promise<void>;
}

/**
 * Discriminates a {@link DispatchTrackingOutbox} from a plain
 * {@link Outbox} at runtime. The single source of truth for the check;
 * the dispatcher and the contract suite both use it, so what counts as
 * a tracking outbox cannot drift between them. `markFailed` and `deadLetters`
 * must both be present: a plain adapter that happens to expose an unrelated
 * `markFailed` helper must not be mistaken for one that implements the
 * tracking protocol and then be fed `(record, failure)` arguments it never
 * asked for. The check leaves out `requeueDeadLetters`, which the dispatcher
 * does not call: an adapter without it must not lose its bounded retries. The
 * contract suite names that gap. The check leaves out `postpone`,
 * `moveToDeadLetters`, and `releaseClaims` too: a tracking adapter without
 * one of them must not read as a plain outbox and lose its bounded retries
 * without an error. The dispatcher rejects that adapter at construction. Internal plumbing, not
 * exported from the package entries.
 */
export function isDispatchTrackingOutbox<Evt extends AnyDomainEvent, TCtx>(
	outbox: Outbox<Evt, TCtx> | DispatchTrackingOutbox<Evt, TCtx>,
): outbox is Outbox<Evt, TCtx> &
	Pick<DispatchTrackingOutbox<Evt, TCtx>, "markFailed" | "deadLetters"> {
	const candidate = outbox as DispatchTrackingOutbox<Evt, TCtx>;
	return (
		typeof candidate.markFailed === "function" &&
		typeof candidate.deadLetters === "function"
	);
}
