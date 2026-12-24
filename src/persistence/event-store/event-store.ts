import type { AggregateIdentity } from "../../domain/aggregate/aggregate-identity";
import type { AnyDomainEvent } from "../../domain/event/domain-event";

/** Options for {@link EventStore.append}. */
export interface EventStoreAppendOptions {
	/**
	 * The stream version the writer loaded (its optimistic-concurrency
	 * baseline): the number of events the stream held when the aggregate
	 * was reconstituted. `0` for a brand-new stream. `UnitOfWork` captures
	 * this value when the adapter returns a loaded aggregate; it is not stored
	 * on the aggregate itself.
	 */
	readonly expectedVersion: number;
}

/** Options for {@link EventStore.readStream}. */
export interface ReadStreamOptions {
	/**
	 * Maximum number of events returned by this page. Required so callers
	 * cannot accidentally materialize an unbounded stream. Must be a positive
	 * safe integer. An adapter may return fewer events, for example when it
	 * clamps `limit` to a maximum of its own. It must return at least one
	 * event while unread events remain inside the requested window.
	 */
	readonly limit: number;

	/**
	 * Return only events AFTER this stream position (1-based event count),
	 * for example the version of a snapshot. Defaults to `0` (the first
	 * stream page). Must be a non-negative safe integer when present.
	 */
	readonly fromVersion?: number;

	/**
	 * Return events only THROUGH this stream position (inclusive, 1-based
	 * event count). Together with `fromVersion`, this describes the interval
	 * `(fromVersion, toVersion]`. Defaults to the actual stream head.
	 * `0` therefore returns an empty window; a value beyond the head clamps
	 * to the head; and `fromVersion >= toVersion` is an empty interval, not
	 * an error. Must be a non-negative safe integer when present.
	 */
	readonly toVersion?: number;

	/**
	 * Cooperative-cancellation signal of the surrounding operation. An
	 * adapter either rejects with the `reason` of an aborted signal, or
	 * bounds each page read with the timeout of its driver. So a page read
	 * that hangs cannot hang its caller.
	 */
	readonly signal?: AbortSignal;
}

/**
 * State returned by {@link EventStore.readStream}.
 *
 * `lastVersion` is always the actual stream head (the event count), independent
 * of the requested read window and page limit. `exists: true` implies
 * `lastVersion >= 1`: an
 * existing stream has at least one event, while metadata or tombstones without
 * events must be reported as `exists: false`. An absent stream is therefore
 * distinguishable from an existing stream whose requested window is empty.
 * Snapshot-backed repositories use that distinction to reject a snapshot whose
 * version lies beyond the current authoritative stream head.
 */
export type StreamReadResult<Evt extends AnyDomainEvent> =
	| {
			readonly exists: false;
			readonly lastVersion: 0;
			readonly events: readonly [];
	  }
	| {
			readonly exists: true;
			readonly lastVersion: number;
			readonly events: ReadonlyArray<Evt>;
	  };

/**
 * The read half of the store: one bounded page of a stream at a time. A
 * store implements both halves; a read-only implementation offers this
 * role alone.
 */
export interface EventStreamReader<Evt extends AnyDomainEvent> {
	/**
	 * Reads one bounded page of the qualified stream in append order. An absent stream returns
	 * `{ exists: false, lastVersion: 0, events: [] }`; an existing stream keeps
	 * `exists: true` even when its requested window is empty. An existing stream
	 * has at least one event, so `exists: true` implies `lastVersion >= 1`;
	 * metadata or tombstones without events must be reported as absent.
	 * `lastVersion` is always the actual stream head. `options.limit` is
	 * mandatory and caps the returned array. An adapter may return fewer than
	 * the requested limit, but if the requested window still contains unread
	 * events it must return a non-empty contiguous prefix so callers can make
	 * progress. Each returned event occupies one stream position, so the
	 * events of a page fill the positions after `fromVersion` without a gap.
	 * `options.fromVersion`
	 * excludes positions at or below its 1-based event count;
	 * `options.toVersion` includes positions through its count, so both bounds
	 * describe `(fromVersion, toVersion]`. `toVersion: 0` and inverted ranges
	 * return an empty existing window, while a bound beyond the head clamps to
	 * the head. This distinction is load-bearing for snapshot catch-up and
	 * point-in-time reconstruction: a repository can verify the requested
	 * historical window against the authoritative head. `limit` must be a
	 * positive safe integer; present bounds must be non-negative safe integers.
	 * Invalid options reject with `RangeError` before querying storage.
	 *
	 * Each page's `exists`, `lastVersion`, and `events` must describe one
	 * consistent view of the stream. Multiple page reads are not one database
	 * snapshot. A caller that reads a stream in several pages pins a target
	 * version on the first page, passes it as `toVersion` on every
	 * continuation, and advances `fromVersion` by the number of events each
	 * page returned. Because streams are append-only, that yields a stable
	 * prefix even if new events arrive while replay is in progress. The returned
	 * event array is owned by the caller; implementations must not hand out
	 * mutable live internal state.
	 */
	readStream(
		stream: AggregateIdentity,
		options: ReadStreamOptions,
	): Promise<StreamReadResult<Evt>>;
}

/**
 * Driven port for event-sourced aggregate persistence: an append-only
 * store with one stream per aggregate. Each stream is identified by the
 * qualified tuple `(aggregateType, aggregateId)`, because aggregate ids
 * are type-scoped rather than globally unique.
 *
 * The kit ships the port, the OCC error contract, `InMemoryEventStore`
 * as the reference implementation, and the event-sourced repository
 * contract suites (`createEventStoreContractTests` and
 * `createEsRepositoryContractTests` from `@shirudo/ddd-kit/testing`).
 * Your adapter implements this port against a real store and must pass
 * those suites. Like the state-stored repository contract, its optimistic
 * concurrency and key isolation are testable adapter contracts, not kit
 * guarantees.
 *
 * Repository usage (see the event-sourcing guide):
 *
 * ```ts
 * private stream(id: OrderId): AggregateIdentity<OrderId> {
 *   return { aggregateType: "Order", aggregateId: id };
 * }
 *
 * async findById(id: OrderId): Promise<Order | undefined> {
 *   const cached = this.tracking.identityMap.get(Order, id);
 *   if (cached) return cached;
 *   const read = await readStreamPages(this.eventStore, this.stream(id), {
 *     limit: 256,
 *   });
 *   if (!read.reachable) return undefined;
 *   const loaded = await reconstituteAggregateFromStreamPages(
 *     () => Order.reconstitute(id), // bare instance, no events
 *     read,
 *   );
 *   if (loaded.isErr()) throw loaded.error; // corrupt stream
 *   return this.tracking.trackLoaded(loaded.value);
 * }
 *
 * flush(write: AggregatePersistenceWrite<Order, number | undefined>) {
 *   return this.eventStore.append(write.aggregateIdentity, write.events, {
 *     expectedVersion: write.expectedVersion ?? 0,
 *   });
 * }
 * ```
 *
 * `readStreamPages` pins the head on the first page as the target version
 * and reads the rest in bounded pages up to it.
 * `reconstituteAggregateFromStreamPages` replays the pages and checks that
 * the replay ends at the target version. The long form, for an adapter that
 * pages on its own, is in the event-sourcing guide.
 *
 * `flush` appends the exact event batch registered by `add` or `update`;
 * `withCommit`
 * separately composes them into outbox envelopes. The event store's own
 * stream position remains the ordering authority for replay.
 *
 * The exact appended event batch is acknowledged only after the surrounding
 * transaction commits. Rollback leaves it pending.
 */
export interface EventStore<Evt extends AnyDomainEvent>
	extends EventStreamReader<Evt> {
	/**
	 * Atomically appends `events` to the stream, guarded by optimistic
	 * concurrency: the append succeeds only when the stream currently
	 * holds exactly `options.expectedVersion` events.
	 *
	 * Contract for implementations:
	 *
	 *  1. **OCC:** on a version mismatch (stale writer, duplicate create
	 *     racing on `expectedVersion: 0`, or an expectedVersion ahead of
	 *     the stream), throw `ConcurrencyConflictError` from
	 *     `@shirudo/ddd-kit` carrying the expected and actual stream
	 *     versions; map your store's native conflict signal to it instead
	 *     of letting a raw driver error escape. One sanctioned exception:
	 *     an adapter that can DISTINGUISH the duplicate-create race
	 *     (`expectedVersion: 0` against a stream that already exists,
	 *     typically a unique violation on the first position) may throw
	 *     `DuplicateAggregateError` for that case instead, matching the
	 *     state-stored insert path. It is deliberately NOT retryable:
	 *     replaying the same append cannot succeed; the use case resolves
	 *     the create race (load the existing aggregate, or surface HTTP
	 *     409). The contract suite accepts both errors for this race.
	 *  2. **Atomicity:** all events land or none do; a rejected append
	 *     leaves the stream untouched.
	 *  3. **Qualified identity:** `(aggregateType, aggregateId)` is the
	 *     storage key. Equal raw ids under different aggregate types are
	 *     independent streams. Use both columns in every primary/unique
	 *     key, OCC predicate, and read predicate.
	 *  4. **Order:** events are stored in the given array order, appended
	 *     after the existing stream tail.
	 *  5. **Append-only:** stored events are never edited, and this port
	 *     deletes nothing; corrections are new (compensating) events. A
	 *     physical removal deletes a whole stream, for example to erase
	 *     personal data. It runs in the adapter, through a repository
	 *     definition with `physicalRemoval`. See "Domain deletion versus
	 *     physical removal" in the repository guide.
	 *  6. **Replay integrity:** reads order by the persisted stream position
	 *     and reject duplicate or non-contiguous positions where the backing
	 *     store exposes them. The portable contract suite proves observable
	 *     append order and slicing; because the port cannot inject malformed
	 *     physical rows, adapters add a store-specific corruption fixture that
	 *     proves the duplicate/gap rejection. The repository then calls
	 *     `replayHistory`, whose replay guard rejects any event carrying an
	 *     aggregate type or id that contradicts this stream key.
	 *  7. **Stamped events only:** reject an event without an `eventId` with
	 *     a `TypeError`, before any write. A direct `withCommit` callback can
	 *     append before its registration stamps the events; this check makes
	 *     that mistake fail instead of storing ids that the outbox never sees.
	 *  8. **Fidelity:** a read returns each payload and metadata value exactly
	 *     as appended, or the append rejects. Never change a value without an
	 *     error. The key order of a record can change. See "One rule for plain
	 *     data" in the design decisions.
	 *
	 * An empty `events` array is a no-op; implementations resolve without
	 * touching the store (an ES repository skips `append` for aggregates
	 * without pending events anyway).
	 *
	 * A load that read its pages through a replica still appends here with
	 * the pinned target as `expectedVersion`. The primary rejects a stale
	 * head, so a lagging replica cannot lose an update.
	 *
	 * Treat `aggregateType` as a stable technical stream category. If two
	 * bounded contexts share one physical store and reuse a domain name,
	 * qualify it at the source (`sales.order`, `fulfillment.order`). Renaming
	 * it changes the stream key and therefore requires a data migration.
	 */
	append(
		stream: AggregateIdentity,
		events: ReadonlyArray<Evt>,
		options: EventStoreAppendOptions,
	): Promise<void>;
}
