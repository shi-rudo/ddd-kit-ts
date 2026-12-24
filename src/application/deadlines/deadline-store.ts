/**
 * One deadline due for delivery, as returned by
 * {@link DeadlineStore.due}. `deliveryId` identifies this scheduled
 * INCARNATION of the deadline, not the `(processName, key)` address: a
 * reschedule replaces the incarnation, and acknowledging a stale
 * incarnation must never consume the new one (see
 * {@link DeadlineStore.markDelivered}).
 */
export interface DueDeadline<TPayload = unknown> {
	/** Opaque per-incarnation id used for `markDelivered`/`markFailed`. */
	readonly deliveryId: string;
	/** The process half of the address, e.g. `checkout-saga`. */
	readonly processName: string;
	/** The instance half of the address, e.g. a saga or reservation id. */
	readonly key: string;
	/** When the deadline was due. */
	readonly dueAt: Date;
	/** The payload handed back as the input; plain data only. */
	readonly payload: TPayload;
	/** Failed delivery attempts so far (see `markFailed`). */
	readonly attempts: number;
	/** Postponements of this incarnation so far (see `postpone`). */
	readonly postponements: number;
}

/** A deadline of the dead-letter set; see {@link DeadlineStore.deadLetters}. */
export interface DeadLetterDeadline<TPayload = unknown>
	extends DueDeadline<TPayload> {
	/** The text of the last reported error (see `markFailed`), if any. */
	readonly lastError?: string;
}

/**
 * Driven port for durable deadlines: timeout-as-input. A process that
 * waits ("if PaymentReceived has not arrived in 30 minutes,
 * compensate"; "release the reservation hold after 15 minutes";
 * "expire the offer at month's end") schedules a deadline, and a poll
 * loop later DELIVERS it as an input to whatever owns the decision, a
 * saga aggregate, a use case, a policy. The store never executes
 * consumer code; firing a deadline means handing back a record.
 *
 * Deliberately general-purpose and deliberately small. This is not a
 * scheduler framework and not a cron abstraction: there is no
 * recurrence, no execution engine, and the poll loop belongs to the
 * consumer (the outbox guide's `drainOnce` pattern fits; the deadlines
 * guide shows the wiring).
 *
 * Addressing is the `(processName, key)` pair, so one table serves every
 * waiting process in an application: `processName` names the process
 * ("checkout-saga", "reservation-hold"), `key` the instance. There is
 * at most ONE pending deadline per address; `schedule` on an existing
 * address replaces it (that IS the reschedule operation), and each
 * scheduling gets a fresh `deliveryId`, so acknowledgements of a
 * replaced incarnation cannot consume its successor.
 *
 * Two sides, two transactional postures, the same split as the outbox:
 *
 * - **`schedule` and `cancel` are write-side calls** and must join the
 *   ambient write transaction (use a tx-bound store instance inside
 *   `withCommit`'s callback, exactly like an outbox adapter). This is
 *   a correctness rule, not a preference: state that says "waiting for
 *   payment" committed without its deadline is a process that never
 *   wakes up, and a deadline scheduled for a rolled-back state change
 *   is a ghost input.
 * - **`due`, `markDelivered`, `markFailed`, `postpone`,
 *   `moveToDeadLetters`, and `deadLetters` are the poll surface** and run
 *   out of band, in the consumer's loop.
 *
 * Delivery is at-least-once: a crash between processing and
 * `markDelivered` redelivers, so consumers make deadline handling
 * idempotent (the idempotency store with the `deliveryId` as key is
 * the ready-made answer). Deadlines have no cross-key ordering
 * obligations, so unlike the outbox a poison deadline blocks only
 * itself; bounded retries still matter, which is why failure tracking
 * is part of the port rather than an extension: report failed
 * deliveries via `markFailed`, and the store dead-letters a deadline
 * past its attempt ceiling. A retry cannot repair some failures. The poll
 * loop reports such a failure via `moveToDeadLetters`, and the store
 * dead-letters the deadline below the ceiling. A deadline that failed and
 * stays pending must not hold the head of the next page: the poll loop
 * postpones it via `postpone`, and `due` returns the other deadlines in
 * the meantime.
 * The store counts the postponements of each incarnation, so the poll
 * loop can postpone longer after each failure.
 *
 * Run one logical poller per store unless your adapter's `due` claims
 * records for competing pollers; the same rule as the outbox
 * dispatcher.
 *
 * The bundled processor supplies an `ExecutionContext` to every poll-side
 * operation. Production adapters MUST pass its signal to native I/O or enforce
 * a native timeout no later than `deadlineAt`; the shell can bound its wait but
 * cannot terminate a promise that ignores cancellation. A timed-out write has
 * an unknown outcome. Acknowledgements must remain idempotent when they complete
 * late; a late failure update may count its original delivery attempt and must
 * still no-op after the incarnation was delivered or replaced.
 *
 * Verify an adapter with `createDeadlineStoreContractTests` from
 * `@shirudo/ddd-kit/testing`; `InMemoryDeadlineStore` is the
 * reference.
 *
 * @template TPayload - The payload shape carried from `schedule` to
 * delivery; plain, serializable data (the same discipline as event
 * payloads and snapshots). The adapter delivers it exactly or rejects it in
 * `schedule`.
 */
export interface DeadlineStore<TPayload = unknown> {
	/**
	 * Schedules (or reschedules) the deadline at `(processName, key)`: at most
	 * one pending deadline exists per address, and scheduling an
	 * occupied address replaces its due time, payload, attempt count,
	 * postponement count, and incarnation. Called inside the write
	 * transaction. A `dueAt` that is not a valid `Date` rejects with a
	 * `TypeError` before anything is written; `assertValidDate` is that check.
	 */
	schedule(deadline: {
		processName: string;
		key: string;
		dueAt: Date;
		payload: TPayload;
	}): Promise<void>;

	/**
	 * Removes the pending deadline at `(processName, key)`; a no-op when none
	 * exists (the awaited input arrived in time and the wait is over).
	 * Called inside the write transaction.
	 */
	cancel(processName: string, key: string): Promise<void>;

	/**
	 * Up to `limit` deadlines with `dueAt <= now` that are neither
	 * delivered nor dead-lettered nor postponed beyond `now`. The order
	 * is the time at which each deadline became deliverable: its `dueAt`,
	 * or the end of its postponement when that is later (earliest first;
	 * ties in scheduling order). A `limit` of `0` is legal and yields an
	 * empty page (poll loops computing a remaining capacity may pass
	 * it). `now` is a parameter on purpose: the poll loop owns the
	 * clock, which keeps adapters deterministic and tests free of real
	 * time. A `now` that is not a valid `Date` rejects with a `TypeError`;
	 * `assertValidDate` is that check. The bundled processor always supplies
	 * `context`; it is optional only so existing adapters remain assignable.
	 */
	due(
		now: Date,
		limit: number,
		context?: ExecutionContext,
	): Promise<ReadonlyArray<DueDeadline<TPayload>>>;

	/**
	 * Acknowledges delivered incarnations so they stop coming back.
	 * Idempotent on already-acknowledged and unknown ids, and a no-op
	 * for ids of REPLACED incarnations (a late ack after a reschedule
	 * must not consume the successor). Also clears a dead-lettered
	 * incarnation (manual redelivery, then ack). It remains idempotent if the
	 * operation completes after the caller timed out. The bundled processor
	 * always supplies `context`.
	 */
	markDelivered(
		deliveryIds: ReadonlyArray<string>,
		context?: ExecutionContext,
	): Promise<void>;

	/**
	 * Records one failed delivery attempt for the incarnation:
	 * increments its `attempts` and, once the store's ceiling is
	 * reached, moves it to the dead-letter set that `due` no longer
	 * returns. A no-op for unknown, delivered, or replaced ids.
	 * The store keeps the text that `lastErrorText` returns for `error` as
	 * the last error. A call without an error keeps the earlier text.
	 * Returns the exact dead-letter record only on the call that performs
	 * that transition; retries below the ceiling and no-ops return
	 * `undefined`. A late completion may count that original delivery attempt; it
	 * must still no-op if the incarnation was delivered or replaced in the
	 * meantime. The bundled processor never reissues the same store call and
	 * always supplies `context`.
	 */
	markFailed(
		deliveryId: string,
		error?: unknown,
		context?: ExecutionContext,
	): Promise<DeadLetterDeadline<TPayload> | undefined>;

	/**
	 * Postpones the incarnation: `due` does not return it before `until`.
	 * The call counts one postponement, counts no attempt, and keeps
	 * `dueAt`. A later call replaces the postponement, and `until` at or
	 * before `dueAt` ends it; each of these calls counts. A no-op for
	 * unknown, delivered, replaced, and dead-lettered ids. A reschedule
	 * creates an incarnation without a postponement and with a count of
	 * `0`. A failure report keeps the postponement and its count, also
	 * when it completes late. An `until` that is not a valid `Date` rejects
	 * with a `TypeError` and counts nothing; `assertValidDate` is that check.
	 * The bundled processor always supplies `context`.
	 */
	postpone(
		deliveryId: string,
		until: Date,
		context?: ExecutionContext,
	): Promise<void>;

	/**
	 * Moves a pending incarnation to the dead-letter set, whatever its
	 * attempt count. The call counts the failed delivery as one attempt,
	 * records the error as `markFailed` does, and returns the dead-letter
	 * record. A no-op for unknown, delivered, replaced, and dead-lettered
	 * ids: it returns `undefined`.
	 *
	 * Without this method, a poll loop has one answer to a failure that a
	 * retry cannot repair, such as a payload that the handler rejects. Then
	 * the handler gets the deadline one time for each attempt up to the
	 * ceiling.
	 *
	 * A dead letter of this call is a dead letter of `markFailed`:
	 * `deadLetters` returns it, and `markDelivered` clears it. It keeps the
	 * count of postponements. A late completion must still no-op if the
	 * incarnation was delivered or replaced in the meantime. The bundled
	 * processor always supplies `context`.
	 */
	moveToDeadLetters(
		deliveryId: string,
		error?: unknown,
		context?: ExecutionContext,
	): Promise<DeadLetterDeadline<TPayload> | undefined>;

	/**
	 * The deadlines that exhausted their delivery attempts, and the
	 * deadlines that `moveToDeadLetters` moved. Wire this to durable
	 * alerting and reconciliation: a growing set means processes that stopped
	 * waking up, and the poller can stop between the store transition and its
	 * immediate observer callback.
	 */
	deadLetters(): Promise<ReadonlyArray<DeadLetterDeadline<TPayload>>>;
}

import type { ExecutionContext } from "../../internal/async/execution";
