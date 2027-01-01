import {
	type AggregateIdentity,
	encodeAggregateIdentity,
} from "../../domain/aggregate/aggregate-identity";
import type { AnyDomainEvent } from "../../domain/event/domain-event";
import {
	describeAggregateIdentity,
	eventCollectionError,
	InMemoryCapacityExceededError,
	type KitWiringError,
} from "../../errors/kit-errors";
import { lastErrorText } from "../../internal/last-error-text";
import { boundMember } from "../../internal/member-function";
import {
	assertNonNegativeFinite,
	assertPositiveInteger,
	assertPositiveSafeInteger,
} from "../../internal/validate";
import type {
	InMemoryTransaction,
	InMemoryTransactionParticipant,
} from "../../persistence/repository/in-memory-transaction";
import type {
	EventCommitCandidate,
	EventCommitCandidatePosition,
} from "../committed-event";
import type {
	DeadLetterRecord,
	DispatchTrackingOutbox,
	FailedOutboxDelivery,
	OutboxPostponement,
	OutboxRecord,
	OutboxWriter,
	TrackedOutboxRecord,
} from "./ports";

/**
 * An {@link OutboxWriter} that deliberately drops every event: the
 * no-op (noop) writer, named for its consequence rather than its
 * mechanism, so the call site reads as the decision it is.
 *
 * `withCommit` and `UnitOfWork` require an outbox on purpose: the
 * asymmetry against the optional `bus` is the design. The bus is the
 * best-effort in-process fast path (post-commit, no durability), so it
 * may be omitted; the outbox is the delivery GUARANTEE, so running
 * without one is a decision, not a default. This writer is that
 * decision, made readable at the call site.
 *
 * Legitimate uses: aggregates that emit no events (`TEvent = never`,
 * nothing will ever be written), and deliberate best-effort setups
 * where the in-process bus is the only delivery and event loss on a
 * crash between commit and publish is ACCEPTED. Do not reach for an
 * undrained `InMemoryOutbox` instead: its pending map grows unbounded
 * (see the class docs).
 *
 * The name is long on purpose, same discipline as
 * `setStateWithoutVersionBump`: the dangerous variant carries the loud
 * name.
 */
export function outboxWriterAcceptingEventLoss<
	Evt extends AnyDomainEvent,
>(): OutboxWriter<Evt> {
	return {
		add: async () => {},
		endEventSources: async () => {},
	};
}

/** Construction options for {@link InMemoryOutbox}. */
export interface InMemoryOutboxOptions {
	/** Maximum records retained across pending and dead-letter states. */
	readonly maxRecords?: number;

	/** Maximum qualified aggregate source cursors retained by this instance. */
	readonly maxSources?: number;

	/**
	 * Failed-delivery ceiling: once `markFailed` has been reported this
	 * many times for a record, it moves to {@link InMemoryOutbox.deadLetters}
	 * and stops coming back from `getPending`. Default `10`.
	 */
	maxDeliveryAttempts?: number;

	/**
	 * Maximum recently dispatched event receipts (id, qualified source, and
	 * candidate commit position) retained for idempotent `add` retries and
	 * collision detection. Older receipts are evicted in dispatch order; a later
	 * candidate behind its source head then rejects instead of rewinding the
	 * cursor. A retry of an event at its source head still dedupes, because the
	 * source cursor names that event.
	 * Default `10_000`.
	 */
	maxRetainedDispatchedEventIds?: number;

	/**
	 * The clock that measures the redelivery delay of a failed record. Omit
	 * it to use `() => new Date()`.
	 */
	clock?: () => Date;
}

type TrackedRecord<Evt extends AnyDomainEvent> = {
	dispatchId: string;
	event: Evt;
	source: OutboxRecord<Evt>["source"];
	position: OutboxRecord<Evt>["position"];
	/** The commit-order place across all sources, kept for a requeue. */
	persistedOrder: number;
	attempts: number;
	postponements: number;
	lastError?: string;
	/** Epoch milliseconds. A poll holds back the record before this time. */
	deliverableAt?: number;
};

type EventSourceCursor = {
	aggregateVersion: number;
	previousEventfulAggregateVersion: number | null;
	commitSize: number;
	eventIdsBySequence: ReadonlyMap<number, string>;
};

type DispatchedEventReceipt = {
	readonly source: AggregateIdentity;
	readonly position: EventCommitCandidatePosition;
};

/**
 * In-memory reference implementation of `DispatchTrackingOutbox<Evt>`
 * (and therefore of the plain `Outbox<Evt>` port).
 *
 * Intended for finite-lifetime tests and quick-start demos. Without
 * `maxRecords` and `maxSources`, active delivery state and source cursors are
 * unbounded. Long-lived processes must configure both limits or use a durable
 * adapter. Exhaustion rejects the complete `add` batch before mutation;
 * correctness state is never silently evicted.
 * Uses the event's own `eventId` as the dispatch id: the common, clean
 * choice. Active storage is a `Map` keyed by `eventId`, and a bounded
 * recent-dispatch receipt cache keeps retries idempotent after acknowledgement.
 * Re-adding a pending event refreshes the stored commit envelope while the
 * delivery attempt count survives. Its commit sequence and size remain
 * immutable. Only this in-memory adapter may move a still-pending event to
 * another aggregate version. Without an `InMemoryTransactionScope`, it keeps
 * the first add of a rolled-back attempt. Dead-lettered and acknowledged
 * retries must match the complete original candidate receipt. Reusing an `eventId` for another source or commit position
 * throws `EVENT_COLLECTION_FAILED` while the pending, dead-letter, or bounded
 * dispatched receipt still proves the collision. `add` also throws
 * `EVENT_COLLECTION_FAILED` for a malformed candidate: a part that is not an
 * object, an `eventId` or `type` that is not an own string data property, a
 * source field that is not a string, or a position that is not a valid
 * commit position. Insertion order is preserved:
 * `getPending` returns records in commit order, which satisfies the position
 * order that the port contract requires.
 *
 * Dispatch tracking: `markFailed` increments the record's attempt count
 * and, at `maxDeliveryAttempts`, moves it to the dead-letter set
 * exposed by `deadLetters()`. Below the ceiling, `getPending` holds back the
 * record and the later records of its source until the redelivery delay of
 * the report ends. `postpone` holds back a record in the same way and
 * counts a postponement, not an attempt. `moveToDeadLetters` counts an
 * attempt and moves the record to the dead-letter set below the ceiling.
 * `requeueDeadLetters` returns a record to its commit-order place with a
 * fresh attempts budget (the operator-facing inverse of `deadLetters()`);
 * `markDispatched` acks pending AND dead-lettered records (manual
 * redelivery then ack).
 * To link future eventful commits, the implementation also retains one
 * source cursor per qualified aggregate after dispatch. `endEventSources`
 * marks the cursor of a removed aggregate as ended, and a new event of that
 * source then throws `EVENT_COLLECTION_FAILED`. Consequently a
 * long-lived instance is bounded only when `maxRecords` and `maxSources` are
 * configured, plus `maxRetainedDispatchedEventIds`; use a durable adapter with
 * an explicit source-head lifecycle and an event-id unique key for unbounded
 * production workloads.
 *
 * For production, back the outbox with a transactional store so the
 * outbox row participates in the same transaction as the aggregate
 * write (see `TransactionScope` + `withCommit`). This class lives in
 * memory only: events are lost on process restart. Do NOT use it as a
 * dummy for bus-only setups without a dispatcher draining it: records
 * that are never `markDispatched` accumulate until `maxRecords` rejects a new
 * add, or without that option grow unbounded. For a deliberate no-delivery
 * setup use {@link outboxWriterAcceptingEventLoss} instead. Sharper still:
 * on its own, the outbox knows nothing about your scope's rollback. Events
 * `add()`ed inside a transaction that later rolls back stay, and a source
 * that `endEventSources` ended inside such a transaction stays ended: the
 * outbox then rejects every later event of that aggregate, also on the retry
 * of a `RetryingTransactionScope`. For tests that roll back or retry,
 * register the outbox with an `InMemoryTransactionScope`. A rollback then
 * returns the outbox to its state at the start of the attempt.
 *
 * A relay reads only committed records. While a transaction is open,
 * `getPending` returns a record that the transaction wrote as it was
 * committed at the first write, with its current attempts. It skips a record
 * that was not pending at that write, such as a new or a requeued record. A
 * rollback also undoes an acknowledgement, a failure report, or a requeue that
 * code outside the transaction made while it was open. The dispatcher then
 * delivers that record again, and a requeued record is dead again.
 *
 * @example
 * ```ts
 * import {
	InMemoryOutbox,
	InProcessEventBus,
} from "@shirudo/ddd-kit";
 *
 * const outbox = new InMemoryOutbox<OrderEvent>();
 * const bus = new InProcessEventBus<OrderEvent>();
 *
 * const uow = makeOrderUnitOfWork({ outbox, bus });
 * await uow.run(async ({ repositories }) => {
 *   const order = await repositories.orders.getById(id);
 *   order.confirm();
 *   repositories.orders.update(order, { expectedVersion: versionAtLoad });
 *   return order.id;
 * });
 * ```
 */
export class InMemoryOutbox<Evt extends AnyDomainEvent>
	implements DispatchTrackingOutbox<Evt>, InMemoryTransactionParticipant
{
	/** `undefined`: `getPending` does not claim. */
	readonly claimLeaseMs: number | undefined = undefined;
	private readonly pending = new Map<string, TrackedRecord<Evt>>();
	private readonly dead = new Map<string, TrackedRecord<Evt>>();
	private nextPersistedOrder = 0;
	/** Latest eventful commit and its predecessor per qualified source. */
	private readonly sourceCursors = new Map<string, EventSourceCursor>();
	/** Keys of source cursors whose aggregate was removed. */
	private readonly endedSourceKeys = new Set<string>();
	/** Bounded insertion-ordered receipts for exact retries after acknowledgement. */
	private readonly dispatchedEventIds = new Map<
		string,
		DispatchedEventReceipt
	>();
	/**
	 * The committed pending record of each event id that the open transaction
	 * wrote, captured at its first write. `undefined` marks an id without one.
	 */
	private committedVersions:
		| Map<string, TrackedRecord<Evt> | undefined>
		| undefined;
	private readonly maxDeliveryAttempts: number;
	private readonly maxRetainedDispatchedEventIds: number;
	private readonly maxRecords: number | undefined;
	private readonly maxSources: number | undefined;
	private readonly clock: () => Date;

	constructor(options?: InMemoryOutboxOptions) {
		const max = options?.maxDeliveryAttempts ?? 10;
		assertPositiveInteger("InMemoryOutbox", "maxDeliveryAttempts", max);
		this.maxDeliveryAttempts = max;
		const retained = options?.maxRetainedDispatchedEventIds ?? 10_000;
		assertPositiveInteger(
			"InMemoryOutbox",
			"maxRetainedDispatchedEventIds",
			retained,
		);
		this.maxRetainedDispatchedEventIds = retained;
		if (options?.maxRecords !== undefined) {
			assertPositiveSafeInteger(
				"InMemoryOutbox",
				"maxRecords",
				options.maxRecords,
			);
		}
		if (options?.maxSources !== undefined) {
			assertPositiveSafeInteger(
				"InMemoryOutbox",
				"maxSources",
				options.maxSources,
			);
		}
		this.maxRecords = options?.maxRecords;
		this.maxSources = options?.maxSources;
		this.clock =
			(options && boundMember(options, "clock")) ?? (() => new Date());
	}

	async add(events: ReadonlyArray<EventCommitCandidate<Evt>>): Promise<void> {
		const batch = Array.from(events, ownCandidate);
		// Prove identity/receipt and source-position consistency for the whole input
		// before mutating pending records or source heads. Otherwise a conflict later
		// in one add() call could reject only after its earlier prefix had leaked.
		const headRetries = this.retriesAtSourceHead(batch);
		this.assertBatchEventReceiptIntegrity(batch);
		this.assertBatchPositionIntegrity(batch, headRetries);
		this.assertCapacity(batch, headRetries);
		for (const message of batch) {
			const { event, source, position } = message;
			if (headRetries.has(event.eventId)) continue;
			const dispatchedReceipt = this.dispatchedEventIds.get(event.eventId);
			if (dispatchedReceipt !== undefined) {
				assertSameEventSource(event, source, dispatchedReceipt.source);
				assertSameCandidateReceipt(event, position, dispatchedReceipt.position);
				// eventId is the outbox idempotency key. Refresh its LRU position
				// without recreating a pending record or touching the source head.
				this.rememberDispatched(
					event.eventId,
					dispatchedReceipt.source,
					dispatchedReceipt.position,
				);
				continue;
			}
			const existing = this.pending.get(event.eventId);
			const deadLetter = this.dead.get(event.eventId);
			if (existing !== undefined) {
				assertSameEventSource(event, source, existing.source);
				// A pending record may move to another aggregateVersion only because
				// an unregistered outbox cannot observe a rollback and the same event
				// is re-collected. Its index and commit cardinality remain immutable.
				assertSameCandidateReceiptAllowingVersionRefresh(
					event,
					position,
					existing.position,
				);
			}
			if (deadLetter) {
				assertSameEventSource(event, source, deadLetter.source);
				assertSameCandidateReceipt(event, position, deadLetter.position);
				continue;
			}
			const sourceKey = encodeAggregateIdentity(source);
			const sourceCursor = this.sourceCursors.get(sourceKey);
			let staleHeadVersion: number | undefined;
			if (
				existing !== undefined &&
				position.aggregateVersion < existing.position.aggregateVersion
			) {
				staleHeadVersion = existing.position.aggregateVersion;
			} else if (
				existing === undefined &&
				sourceCursor !== undefined &&
				position.aggregateVersion < sourceCursor.aggregateVersion
			) {
				staleHeadVersion = sourceCursor.aggregateVersion;
			}
			if (staleHeadVersion !== undefined) {
				throw staleHeadError(event, source, position, staleHeadVersion);
			}
			if (sourceCursor?.aggregateVersion === position.aggregateVersion) {
				if (sourceCursor.commitSize !== position.commitSize) {
					throw commitSizeMismatchError(
						event,
						source,
						position,
						sourceCursor.commitSize,
					);
				}
				const positionOwner = sourceCursor.eventIdsBySequence.get(
					position.commitSequence,
				);
				if (positionOwner !== undefined && positionOwner !== event.eventId) {
					throw positionOwnedError(event, source, position, positionOwner);
				}
			}
			let previousEventfulAggregateVersion: number | null;
			const refreshesLeakedCommit =
				existing !== undefined &&
				existing.position.aggregateVersion !== position.aggregateVersion;
			if (refreshesLeakedCommit) {
				// An unregistered outbox cannot observe a rollback. A pending
				// record with the same eventId but a new commit version is therefore
				// a replacement for the leaked attempt, not its successor. Preserve
				// the event-source predecessor and move the in-memory source head.
				previousEventfulAggregateVersion =
					existing.position.previousEventfulAggregateVersion;
				if (
					sourceCursor?.aggregateVersion === existing.position.aggregateVersion
				) {
					this.sourceCursors.set(sourceKey, {
						aggregateVersion: position.aggregateVersion,
						previousEventfulAggregateVersion,
						commitSize: position.commitSize,
						eventIdsBySequence: new Map([
							[position.commitSequence, event.eventId],
						]),
					});
				} else if (
					sourceCursor?.aggregateVersion === position.aggregateVersion &&
					!sourceCursor.eventIdsBySequence.has(position.commitSequence)
				) {
					this.sourceCursors.set(
						sourceKey,
						cursorWithEvent(
							sourceCursor,
							position.commitSequence,
							event.eventId,
						),
					);
				}
			} else if (existing !== undefined) {
				previousEventfulAggregateVersion =
					existing.position.previousEventfulAggregateVersion;
			} else if (sourceCursor?.aggregateVersion === position.aggregateVersion) {
				previousEventfulAggregateVersion =
					sourceCursor.previousEventfulAggregateVersion;
				if (!sourceCursor.eventIdsBySequence.has(position.commitSequence)) {
					this.sourceCursors.set(
						sourceKey,
						cursorWithEvent(
							sourceCursor,
							position.commitSequence,
							event.eventId,
						),
					);
				}
			} else {
				previousEventfulAggregateVersion =
					sourceCursor?.aggregateVersion ?? null;
				this.sourceCursors.set(sourceKey, {
					aggregateVersion: position.aggregateVersion,
					previousEventfulAggregateVersion,
					commitSize: position.commitSize,
					eventIdsBySequence: new Map([
						[position.commitSequence, event.eventId],
					]),
				});
			}
			const ownedPosition = Object.freeze({
				...position,
				previousEventfulAggregateVersion,
			});
			if (existing) {
				// Re-add refreshes the stored COPY but keeps the delivery
				// bookkeeping: a failed-commit-then-retry re-adds the same
				// eventId with a new commit position. Dispatching the stale
				// envelope would hand consumers a position from a commit that
				// never happened. Attempts belong to delivery, so they survive.
				this.recordCommittedVersion(event.eventId);
				existing.event = event;
				existing.source = source;
				existing.position = ownedPosition;
				continue;
			}
			this.recordCommittedVersion(event.eventId);
			this.pending.set(event.eventId, {
				dispatchId: event.eventId,
				event,
				source,
				position: ownedPosition,
				persistedOrder: this.nextPersistedOrder++,
				attempts: 0,
				postponements: 0,
			});
		}
		// Restore the receipts of the head retries only now: a receipt stored
		// inside the loop could evict one that a later event of this batch
		// needed. Without the receipt, the same event would read as stale
		// once the head moves on.
		for (const { event, source, position } of batch) {
			if (headRetries.has(event.eventId)) {
				this.rememberDispatched(event.eventId, source, position);
			}
		}
	}

	private assertCapacity(
		events: ReadonlyArray<EventCommitCandidate<Evt>>,
		headRetries: ReadonlySet<string>,
	): void {
		const newRecordIds = new Set<string>();
		const newSourceKeys = new Set<string>();
		for (const { event, source } of events) {
			if (
				this.pending.has(event.eventId) ||
				this.dead.has(event.eventId) ||
				this.dispatchedEventIds.has(event.eventId) ||
				headRetries.has(event.eventId)
			) {
				continue;
			}
			newRecordIds.add(event.eventId);
			const sourceKey = encodeAggregateIdentity(source);
			if (!this.sourceCursors.has(sourceKey)) newSourceKeys.add(sourceKey);
		}

		const currentRecords = this.pending.size + this.dead.size;
		if (
			this.maxRecords !== undefined &&
			currentRecords + newRecordIds.size > this.maxRecords
		) {
			throw new InMemoryCapacityExceededError({
				store: "InMemoryOutbox",
				resource: "records",
				limit: this.maxRecords,
				current: currentRecords,
				attempted: newRecordIds.size,
			});
		}
		if (
			this.maxSources !== undefined &&
			this.sourceCursors.size + newSourceKeys.size > this.maxSources
		) {
			throw new InMemoryCapacityExceededError({
				store: "InMemoryOutbox",
				resource: "sources",
				limit: this.maxSources,
				current: this.sourceCursors.size,
				attempted: newSourceKeys.size,
			});
		}
	}

	private assertBatchEventReceiptIntegrity(
		events: ReadonlyArray<EventCommitCandidate<Evt>>,
	): void {
		const receiptsInBatch = new Map<
			string,
			{
				readonly source: AggregateIdentity;
				readonly position: EventCommitCandidatePosition;
			}
		>();
		for (const { event, source, position } of events) {
			const batchReceipt = receiptsInBatch.get(event.eventId);
			if (batchReceipt !== undefined) {
				assertSameEventSource(event, source, batchReceipt.source);
				assertSameCandidateReceipt(event, position, batchReceipt.position);
			} else {
				receiptsInBatch.set(event.eventId, { source, position });
			}
			const dispatchedReceipt = this.dispatchedEventIds.get(event.eventId);
			if (dispatchedReceipt !== undefined) {
				assertSameEventSource(event, source, dispatchedReceipt.source);
				assertSameCandidateReceipt(event, position, dispatchedReceipt.position);
				continue;
			}
			const existing = this.pending.get(event.eventId);
			if (existing !== undefined) {
				assertSameEventSource(event, source, existing.source);
				assertSameCandidateReceiptAllowingVersionRefresh(
					event,
					position,
					existing.position,
				);
			}
			const deadLetter = this.dead.get(event.eventId);
			if (deadLetter !== undefined) {
				assertSameEventSource(event, source, deadLetter.source);
				assertSameCandidateReceipt(event, position, deadLetter.position);
			}
		}
	}

	private assertBatchPositionIntegrity(
		events: ReadonlyArray<EventCommitCandidate<Evt>>,
		headRetries: ReadonlySet<string>,
	): void {
		const simulatedCursors = new Map<string, EventSourceCursor>();
		for (const { event, source, position } of events) {
			if (headRetries.has(event.eventId)) continue;
			const sourceKey = encodeAggregateIdentity(source);
			this.assertSourceNotEnded(event, source, position, sourceKey);
			const cursor =
				simulatedCursors.get(sourceKey) ?? this.sourceCursors.get(sourceKey);
			if (
				cursor === undefined ||
				position.aggregateVersion > cursor.aggregateVersion
			) {
				simulatedCursors.set(sourceKey, {
					aggregateVersion: position.aggregateVersion,
					previousEventfulAggregateVersion: cursor?.aggregateVersion ?? null,
					commitSize: position.commitSize,
					eventIdsBySequence: new Map([
						[position.commitSequence, event.eventId],
					]),
				});
				continue;
			}
			if (position.aggregateVersion < cursor.aggregateVersion) {
				// Mirror of the main loop's stale-head rejection. A silent
				// `continue` here would break add()'s all-or-nothing promise:
				// the main loop would insert every earlier candidate and only
				// then throw for this one, leaving a pending event for a
				// commit the caller rolled back. Exact retries still dedupe:
				// dispatched receipts, dead letters, and a pending record at
				// or below the candidate version pass through.
				const dedupes =
					this.dispatchedEventIds.has(event.eventId) ||
					this.dead.has(event.eventId);
				const pendingRecord = this.pending.get(event.eventId);
				const staleAgainstPending =
					pendingRecord !== undefined &&
					position.aggregateVersion < pendingRecord.position.aggregateVersion;
				const staleAgainstHead = pendingRecord === undefined && !dedupes;
				if (staleAgainstPending || staleAgainstHead) {
					throw staleHeadError(
						event,
						source,
						position,
						pendingRecord?.position.aggregateVersion ?? cursor.aggregateVersion,
					);
				}
				continue;
			}
			if (cursor.commitSize !== position.commitSize) {
				throw commitSizeMismatchError(
					event,
					source,
					position,
					cursor.commitSize,
				);
			}
			const positionOwner = cursor.eventIdsBySequence.get(
				position.commitSequence,
			);
			if (positionOwner !== undefined && positionOwner !== event.eventId) {
				throw positionOwnedError(event, source, position, positionOwner);
			}
			if (positionOwner === undefined) {
				simulatedCursors.set(
					sourceKey,
					cursorWithEvent(cursor, position.commitSequence, event.eventId),
				);
			}
		}
	}

	async getPending(
		limit?: number,
	): Promise<ReadonlyArray<TrackedOutboxRecord<Evt>>> {
		// Copies, not the tracked internals: a caller mutating a returned
		// record must not corrupt the attempt bookkeeping. Map iteration
		// preserves insertion order, satisfying the port's ordering
		// contract. Stop at the limit instead of materializing the whole
		// backlog. A held-back record does not count against the limit, so
		// the cost of a poll is the limit plus the held-back records that
		// it reads past. The clamp keeps a negative limit (batchSize -
		// inFlight going negative) at "nothing", not "everything but the
		// last records".
		// NaN (e.g. batchSize - inFlight with an undefined operand) clamps
		// to zero like the old slice(0, NaN) did, never to "everything".
		const max =
			typeof limit === "number"
				? Math.max(0, Number.isNaN(limit) ? 0 : limit)
				: Number.POSITIVE_INFINITY;
		const batch: Array<TrackedOutboxRecord<Evt>> = [];
		const versions = this.committedVersions;
		const delayedSources = new Set<string>();
		let now: number | undefined;
		for (const [eventId, live] of this.pending) {
			if (batch.length >= max) break;
			const committed = versions?.has(eventId) ? versions.get(eventId) : live;
			if (committed === undefined) continue;
			// The redelivery delay is delivery state, so it comes from the
			// live record.
			if (live.deliverableAt !== undefined) {
				now ??= this.now();
				if (live.deliverableAt > now) {
					delayedSources.add(encodeAggregateIdentity(committed.source));
					continue;
				}
			}
			if (
				delayedSources.size > 0 &&
				delayedSources.has(encodeAggregateIdentity(committed.source))
			) {
				continue;
			}
			batch.push({
				dispatchId: committed.dispatchId,
				event: committed.event,
				source: committed.source,
				position: committed.position,
				// The two counts are delivery state that a dispatcher writes
				// outside the transaction, so they come from the live record.
				attempts: live.attempts,
				postponements: live.postponements,
			});
		}
		return batch;
	}

	async markDispatched(dispatchIds: ReadonlyArray<string>): Promise<void> {
		for (const id of dispatchIds) {
			const record = this.pending.get(id) ?? this.dead.get(id);
			if (record !== undefined) {
				this.rememberDispatched(id, record.source, record.position);
			}
			this.pending.delete(id);
			this.forgetCommittedVersion(id);
			// Manual redelivery then ack: dispatching a dead-lettered record
			// clears it too.
			this.dead.delete(id);
		}
	}

	/**
	 * Records the state that a rollback of an `InMemoryTransactionScope`
	 * returns to: pending and dead-letter records, receipts, source cursors,
	 * and ended sources, in their order. Until the transaction ends,
	 * `getPending` returns the committed record of each event id that the
	 * transaction writes.
	 */
	beginTransaction(): InMemoryTransaction {
		const pending = [...this.pending].map(
			([id, record]) => [id, { ...record }] as const,
		);
		const dead = [...this.dead];
		const receipts = [...this.dispatchedEventIds];
		const cursors = [...this.sourceCursors];
		const ended = [...this.endedSourceKeys];
		const versions = new Map<string, TrackedRecord<Evt> | undefined>();
		this.committedVersions = versions;
		const end = () => {
			if (this.committedVersions === versions) {
				this.committedVersions = undefined;
			}
		};
		return {
			commit: end,
			rollback: () => {
				refill(this.pending, pending);
				refill(this.dead, dead);
				refill(this.dispatchedEventIds, receipts);
				refill(this.sourceCursors, cursors);
				this.endedSourceKeys.clear();
				for (const key of ended) this.endedSourceKeys.add(key);
				end();
			},
		};
	}

	/** A record that a dispatcher removed is no longer pending in the committed state. */
	private forgetCommittedVersion(eventId: string): void {
		if (this.committedVersions?.has(eventId)) {
			this.committedVersions.set(eventId, undefined);
		}
	}

	private recordCommittedVersion(eventId: string): void {
		const versions = this.committedVersions;
		if (versions === undefined || versions.has(eventId)) return;
		const committed = this.pending.get(eventId);
		versions.set(
			eventId,
			committed === undefined ? undefined : { ...committed },
		);
	}

	async endEventSources(
		sources: ReadonlyArray<AggregateIdentity>,
	): Promise<void> {
		for (const source of sources) {
			const sourceKey = encodeAggregateIdentity(source);
			if (this.sourceCursors.has(sourceKey)) {
				this.endedSourceKeys.add(sourceKey);
			}
		}
	}

	/**
	 * Rejects a new event of an ended source above its head. An exact retry of
	 * a stored event of an ended source stays a retry; the caller skips
	 * retries at the source head before this check. The stale-head, commit
	 * size, and position checks reject a candidate below the head or at a
	 * position that another event owns, and their messages name the
	 * re-created identity as a cause.
	 */
	private assertSourceNotEnded(
		event: AnyDomainEvent,
		source: AggregateIdentity,
		position: EventCommitCandidatePosition,
		sourceKey: string,
	): void {
		if (!this.endedSourceKeys.has(sourceKey)) return;
		if (
			this.pending.has(event.eventId) ||
			this.dead.has(event.eventId) ||
			this.dispatchedEventIds.has(event.eventId)
		) {
			return;
		}
		const cursor = this.sourceCursors.get(sourceKey);
		if (
			cursor !== undefined &&
			(position.aggregateVersion < cursor.aggregateVersion ||
				(position.aggregateVersion === cursor.aggregateVersion &&
					cursor.eventIdsBySequence.has(position.commitSequence)))
		) {
			return;
		}
		throw eventCollectionError(
			`InMemoryOutbox rejected event "${event.eventId}" for ` +
				`${describeAggregateIdentity(source)}: the aggregate was removed, so ` +
				"its event source ended. The kit does not support an aggregate that " +
				"is created again under a removed identity. Give the new aggregate " +
				"a new id.",
			event.type,
		);
	}

	/**
	 * Event ids of the batch that the source head names at their position
	 * although no receipt, pending record, or dead letter remains: events
	 * that were dispatched and whose receipt was evicted. They are decided
	 * against the heads before the batch, so their place in the batch does
	 * not matter. Their receipts are restored after the batch.
	 */
	private retriesAtSourceHead(
		events: ReadonlyArray<EventCommitCandidate<Evt>>,
	): ReadonlySet<string> {
		const retries = new Set<string>();
		for (const { event, source, position } of events) {
			if (
				!this.pending.has(event.eventId) &&
				!this.dead.has(event.eventId) &&
				!this.dispatchedEventIds.has(event.eventId) &&
				this.recordedAtSourceHead(event, source, position)
			) {
				retries.add(event.eventId);
			}
		}
		return retries;
	}

	private recordedAtSourceHead(
		event: AnyDomainEvent,
		source: AggregateIdentity,
		position: EventCommitCandidatePosition,
	): boolean {
		const cursor = this.sourceCursors.get(encodeAggregateIdentity(source));
		return (
			cursor?.aggregateVersion === position.aggregateVersion &&
			cursor.commitSize === position.commitSize &&
			cursor.eventIdsBySequence.get(position.commitSequence) === event.eventId
		);
	}

	private rememberDispatched(
		eventId: string,
		source: AggregateIdentity,
		position: EventCommitCandidatePosition,
	): void {
		this.dispatchedEventIds.delete(eventId);
		this.dispatchedEventIds.set(eventId, {
			source: Object.freeze({ ...source }),
			position: Object.freeze({
				aggregateVersion: position.aggregateVersion,
				commitSequence: position.commitSequence,
				commitSize: position.commitSize,
			}),
		});
		while (this.dispatchedEventIds.size > this.maxRetainedDispatchedEventIds) {
			const oldest = this.dispatchedEventIds.keys().next();
			if (oldest.done) break;
			this.dispatchedEventIds.delete(oldest.value);
		}
	}

	async markFailed(
		{ dispatchId }: Pick<OutboxRecord<Evt>, "dispatchId">,
		failure: FailedOutboxDelivery,
	): Promise<DeadLetterRecord<Evt> | undefined> {
		// An unknown id is a legal no-op, so a report without an id must not
		// pass as one.
		if (typeof dispatchId !== "string") {
			throw new TypeError(
				"InMemoryOutbox: the failure report has no string dispatchId. Pass the record that getPending returned.",
			);
		}
		// A caller without types can pass no failure at all.
		const redeliveryDelayMs = (failure as FailedOutboxDelivery | undefined)
			?.redeliveryDelayMs as number;
		assertNonNegativeFinite(
			"InMemoryOutbox.markFailed",
			"failure.redeliveryDelayMs",
			redeliveryDelayMs,
		);
		const record = this.pending.get(dispatchId);
		// Unknown or already-dispatched (or already dead-lettered) id: a
		// late failure report must not resurrect anything.
		if (!record) return undefined;
		// The clock is read before the count: a clock that throws must count
		// no attempt.
		const deliverableAt =
			redeliveryDelayMs === 0 ? undefined : this.now() + redeliveryDelayMs;
		countFailedDelivery(record, failure.error);
		if (record.attempts >= this.maxDeliveryAttempts) {
			return this.deadLetter(record);
		}
		record.deliverableAt = deliverableAt;
		return undefined;
	}

	async moveToDeadLetters(
		{ dispatchId }: Pick<OutboxRecord<Evt>, "dispatchId">,
		failure: Pick<FailedOutboxDelivery, "error">,
	): Promise<DeadLetterRecord<Evt> | undefined> {
		// An unknown id is a legal no-op, so a call without an id must not
		// pass as one.
		if (typeof dispatchId !== "string") {
			throw new TypeError(
				"InMemoryOutbox: the move to the dead letters has no string dispatchId. Pass the record that getPending returned.",
			);
		}
		const record = this.pending.get(dispatchId);
		if (!record) return undefined;
		// A caller without types can pass no failure at all.
		const error = (failure as Pick<FailedOutboxDelivery, "error"> | undefined)
			?.error;
		countFailedDelivery(record, error);
		return this.deadLetter(record);
	}

	private deadLetter(record: TrackedRecord<Evt>): DeadLetterRecord<Evt> {
		this.pending.delete(record.dispatchId);
		this.forgetCommittedVersion(record.dispatchId);
		this.dead.set(record.dispatchId, record);
		return deadLetterRecord(record);
	}

	async postpone(
		{ dispatchId }: Pick<OutboxRecord<Evt>, "dispatchId">,
		postponement: OutboxPostponement,
	): Promise<void> {
		// An unknown id is a legal no-op, so a postponement without an id
		// must not pass as one.
		if (typeof dispatchId !== "string") {
			throw new TypeError(
				"InMemoryOutbox: the postponement has no string dispatchId. Pass the record that getPending returned.",
			);
		}
		// A caller without types can pass no postponement at all.
		const redeliveryDelayMs = (postponement as OutboxPostponement | undefined)
			?.redeliveryDelayMs as number;
		assertNonNegativeFinite(
			"InMemoryOutbox.postpone",
			"postponement.redeliveryDelayMs",
			redeliveryDelayMs,
		);
		const record = this.pending.get(dispatchId);
		if (!record) return;
		// The clock is read before the count: a clock that throws must count
		// no postponement.
		const deliverableAt =
			redeliveryDelayMs === 0 ? undefined : this.now() + redeliveryDelayMs;
		record.postponements += 1;
		record.deliverableAt = deliverableAt;
	}

	/** Does nothing: `getPending` claims no record. */
	async releaseClaims(
		_records: ReadonlyArray<
			Pick<OutboxRecord<Evt>, "dispatchId" | "claimToken">
		>,
	): Promise<void> {}

	private now(): number {
		const time = this.clock().getTime();
		if (Number.isNaN(time)) {
			throw new TypeError("InMemoryOutbox: clock must return a valid Date");
		}
		return time;
	}

	async deadLetters(): Promise<ReadonlyArray<DeadLetterRecord<Evt>>> {
		return [...this.dead.values()].map(deadLetterRecord);
	}

	async requeueDeadLetters(dispatchIds: ReadonlyArray<string>): Promise<void> {
		let moved = false;
		for (const id of dispatchIds) {
			const deadLetter = this.dead.get(id);
			if (deadLetter === undefined) continue;
			this.dead.delete(id);
			this.recordCommittedVersion(id);
			this.pending.set(id, {
				...deadLetter,
				attempts: 0,
				postponements: 0,
				deliverableAt: undefined,
				lastError: undefined,
			});
			moved = true;
		}
		if (!moved) return;
		refill(
			this.pending,
			[...this.pending].sort(
				([, first], [, second]) => first.persistedOrder - second.persistedOrder,
			),
		);
	}
}

function countFailedDelivery<Evt extends AnyDomainEvent>(
	record: TrackedRecord<Evt>,
	error: unknown,
): void {
	record.attempts += 1;
	record.lastError = lastErrorText(error) ?? record.lastError;
}

/** The public view of a dead letter, without the bookkeeping of the adapter. */
function deadLetterRecord<Evt extends AnyDomainEvent>(
	record: TrackedRecord<Evt>,
): DeadLetterRecord<Evt> {
	return {
		dispatchId: record.dispatchId,
		event: record.event,
		source: record.source,
		position: record.position,
		attempts: record.attempts,
		lastError: record.lastError,
	};
}

function cursorWithEvent(
	cursor: EventSourceCursor,
	commitSequence: number,
	eventId: string,
): EventSourceCursor {
	return {
		...cursor,
		eventIdsBySequence: new Map(cursor.eventIdsBySequence).set(
			commitSequence,
			eventId,
		),
	};
}

function assertSameCandidateReceipt(
	event: AnyDomainEvent,
	received: EventCommitCandidatePosition,
	recorded: EventCommitCandidatePosition,
): void {
	assertReceiptShape(event, received, recorded, false);
}

/**
 * The lenient variant for PENDING records only: an outbox without an
 * `InMemoryTransactionScope` cannot observe a rollback, so a re-collected
 * event may legitimately arrive at a new aggregateVersion. Index and commit
 * cardinality stay immutable.
 */
function assertSameCandidateReceiptAllowingVersionRefresh(
	event: AnyDomainEvent,
	received: EventCommitCandidatePosition,
	recorded: EventCommitCandidatePosition,
): void {
	assertReceiptShape(event, received, recorded, true);
}

function assertReceiptShape(
	event: AnyDomainEvent,
	received: EventCommitCandidatePosition,
	recorded: EventCommitCandidatePosition,
	allowAggregateVersionRefresh: boolean,
): void {
	const sameVersion =
		allowAggregateVersionRefresh ||
		received.aggregateVersion === recorded.aggregateVersion;
	if (
		sameVersion &&
		received.commitSequence === recorded.commitSequence &&
		received.commitSize === recorded.commitSize
	) {
		return;
	}
	throw eventCollectionError(
		`InMemoryOutbox rejected event "${event.eventId}": its commit candidate ` +
			`changed from (${recorded.aggregateVersion}, ${recorded.commitSequence}; ` +
			`commitSize=${recorded.commitSize}) to (${received.aggregateVersion}, ` +
			`${received.commitSequence}; commitSize=${received.commitSize}). ` +
			"An exact redelivery must keep its source position immutable.",
		event.type,
	);
}

/**
 * The fields of a candidate that the outbox reads, checked. The function
 * copies the source and the position. The event stays the caller's object,
 * because a dispatcher gets the event that the commit recorded.
 */
function ownCandidate<Evt extends AnyDomainEvent>(
	candidate: EventCommitCandidate<Evt>,
	index: number,
): EventCommitCandidate<Evt> {
	let subject = `the candidate at index ${index}`;
	let eventType: string | undefined;
	const rejection = (field: string, expected: string, observed: string) =>
		eventCollectionError(
			`InMemoryOutbox rejected ${subject}: ${field} must be ${expected}, ` +
				`but it is ${observed}. Pass the candidates that withCommit builds.`,
			eventType,
		);
	if (typeof candidate !== "object" || candidate === null) {
		throw rejection("the candidate", "an object", describeRejected(candidate));
	}
	const { event, source, position } = candidate;
	if (typeof event !== "object" || event === null) {
		throw rejection("event", "an object", describeRejected(event));
	}
	const { eventId, type } = event as {
		readonly eventId?: unknown;
		readonly type?: unknown;
	};
	if (typeof type === "string") eventType = type;
	if (typeof eventId === "string") {
		subject = `event "${eventId}" (the candidate at index ${index})`;
	}
	if (typeof eventId !== "string") {
		throw rejection("event.eventId", "a string", describeRejected(eventId));
	}
	if (typeof type !== "string") {
		throw rejection("event.type", "a string", describeRejected(type));
	}
	if (typeof source !== "object" || source === null) {
		throw rejection("source", "an object", describeRejected(source));
	}
	const { aggregateId, aggregateType } = source;
	if (typeof aggregateType !== "string") {
		throw rejection(
			"source.aggregateType",
			"a string",
			describeRejected(aggregateType),
		);
	}
	if (typeof aggregateId !== "string") {
		throw rejection(
			"source.aggregateId",
			"a string",
			describeRejected(aggregateId),
		);
	}
	if (typeof position !== "object" || position === null) {
		throw rejection("position", "an object", describeRejected(position));
	}
	const { aggregateVersion, commitSequence, commitSize } = position;
	if (!Number.isSafeInteger(aggregateVersion) || aggregateVersion < 0) {
		throw rejection(
			"position.aggregateVersion",
			"an integer >= 0",
			describeRejected(aggregateVersion),
		);
	}
	if (!Number.isSafeInteger(commitSize) || commitSize < 1) {
		throw rejection(
			"position.commitSize",
			"an integer >= 1",
			describeRejected(commitSize),
		);
	}
	if (
		!Number.isSafeInteger(commitSequence) ||
		commitSequence < 0 ||
		commitSequence >= commitSize
	) {
		throw rejection(
			"position.commitSequence",
			`an integer from 0 to ${commitSize - 1}`,
			describeRejected(commitSequence),
		);
	}
	return {
		event,
		source: Object.freeze({ aggregateId, aggregateType }),
		position: Object.freeze({ aggregateVersion, commitSequence, commitSize }),
	};
}

/** Describes a rejected value. It does not call `toString` of an object. */
function describeRejected(value: unknown): string {
	if (typeof value === "string") return JSON.stringify(value);
	if (value === null || value === undefined) return String(value);
	if (typeof value === "object") return "an object";
	if (typeof value === "function") return "a function";
	if (typeof value === "symbol") return "a symbol";
	return `${typeof value} ${String(value)}`;
}

/** Replaces the entries of a map with recorded ones, in their order. */
function refill<K, V>(
	map: Map<K, V>,
	entries: Iterable<readonly [K, V]>,
): void {
	map.clear();
	for (const [key, value] of entries) map.set(key, value);
}

function commitSizeMismatchError(
	event: { readonly eventId: string; readonly type: string },
	source: AggregateIdentity,
	position: EventCommitCandidatePosition,
	recordedCommitSize: number,
): KitWiringError<"EVENT_COLLECTION_FAILED"> {
	return eventCollectionError(
		`InMemoryOutbox rejected event "${event.eventId}" for ` +
			`${describeAggregateIdentity(source)}: aggregate version ` +
			`${position.aggregateVersion} was already recorded with commitSize ` +
			`${recordedCommitSize}, not ${position.commitSize}. An aggregate that ` +
			"was removed and created again under the same identity causes this " +
			"too; the kit does not support that, so give the new aggregate a new id.",
		event.type,
	);
}

function positionOwnedError(
	event: { readonly eventId: string; readonly type: string },
	source: AggregateIdentity,
	position: EventCommitCandidatePosition,
	positionOwner: string,
): KitWiringError<"EVENT_COLLECTION_FAILED"> {
	return eventCollectionError(
		`InMemoryOutbox rejected event "${event.eventId}" for ` +
			`${describeAggregateIdentity(source)}: source position ` +
			`(${position.aggregateVersion}, ${position.commitSequence}) is ` +
			`already owned by event "${positionOwner}". One qualified source ` +
			"position must identify exactly one immutable event. An aggregate " +
			"that was removed and created again under the same identity causes " +
			"this too; the kit does not support that, so give the new aggregate " +
			"a new id.",
		event.type,
	);
}

function staleHeadError(
	event: { readonly eventId: string; readonly type: string },
	source: AggregateIdentity,
	position: EventCommitCandidatePosition,
	staleHeadVersion: number,
): KitWiringError<"EVENT_COLLECTION_FAILED"> {
	return eventCollectionError(
		`InMemoryOutbox rejected stale event "${event.eventId}" for ` +
			`${describeAggregateIdentity(source)} at aggregate version ` +
			`${position.aggregateVersion}: the event-source head is already ` +
			`${staleHeadVersion}. There are two possible causes. First, the ` +
			"aggregate was removed and created again under the same identity. " +
			"The kit does not support this, because the versions of the new " +
			"aggregate restart below the head. Give the new aggregate a new id. " +
			"Second, this is a retry of an event whose dispatched-id receipt " +
			"expired. Use a durable outbox with a transactional eventId unique " +
			"key for unbounded idempotency.",
		event.type,
	);
}

function assertSameEventSource(
	event: AnyDomainEvent,
	received: AggregateIdentity,
	recorded: AggregateIdentity,
): void {
	if (
		received.aggregateType === recorded.aggregateType &&
		received.aggregateId === recorded.aggregateId
	) {
		return;
	}
	throw eventCollectionError(
		`InMemoryOutbox rejected eventId collision for "${event.eventId}": ` +
			`it already belongs to ${describeAggregateIdentity(recorded)}, ` +
			`but was received for ${describeAggregateIdentity(received)}. ` +
			"An eventId must identify one immutable event across all aggregate sources.",
		event.type,
	);
}
