import type { AggregateSnapshot } from "../../domain/aggregate/aggregate";
import type { AggregateIdentity } from "../../domain/aggregate/aggregate-identity";

/**
 * Driven port for aggregate snapshot persistence: the storage half of
 * the snapshot-plus-recent-events load path for event-sourced aggregates.
 * `SnapshotModel` owns projection, migration, and reconstitution;
 * `EventStore.readStream` supplies the catch-up tail to `replayHistory`.
 *
 * **A snapshot is derived data, never authority.** The stream remains
 * the source of truth; a snapshot only shortens replay. That shapes
 * the port:
 *
 * - **Transaction-free by design.** Unlike the outbox or the
 *   idempotency store, saving a snapshot does NOT belong in the write
 *   transaction: write it after the commit, out of band, on whatever
 *   cadence your policy picks. A lost save costs replay time, not
 *   correctness; a stale snapshot is caught up by the event tail.
 *   The exception is `endSnapshots`, which belongs to the removal of the
 *   aggregate.
 * - **Latest only.** One snapshot per `(aggregateType, aggregateId)`;
 *   `save` replaces the previous one. Snapshot history has no reader
 *   in this load path.
 * - **WHEN to snapshot is policy and stays with the consumer** (every
 *   N events after commit is the usual shape); the kit ships the port,
 *   not the policy.
 *
 * Contract for implementations (verified by
 * `createSnapshotStoreContractTests` from `@shirudo/ddd-kit/testing`):
 * the snapshot round-trips verbatim (`state` as plain data, or `save`
 * rejects it, `version`, `snapshotAt` with millisecond fidelity,
 * `schemaVersion` and `lastEventId` including their absence), loads return copies (never live
 * internal state), and keys are isolated per aggregate type AND id
 * (one table may serve every aggregate type).
 *
 * @template TState - The adapter-owned snapshot DTO shape; a store shared
 * across aggregate types is a
 * `SnapshotStore<unknown>` with typed views per repository
 */
export interface SnapshotStore<TState = unknown> {
	/**
	 * The latest snapshot for the aggregate, or `undefined` when none
	 * exists. The repository falls back to a full replay then.
	 *
	 * The store returns the stored version as it is, also a corrupt one.
	 * `reconstituteAggregateFromSnapshot` rejects it with
	 * `SnapshotCorruptedError`, so the load path can discard the snapshot.
	 */
	load(
		identity: AggregateIdentity,
	): Promise<AggregateSnapshot<TState> | undefined>;

	/**
	 * Persists `snapshot` as the new latest for the aggregate,
	 * replacing any previous one. Called AFTER the write transaction
	 * committed (see the port docs); a single-row upsert is the
	 * standard implementation. For an identity that
	 * `endSnapshots` ended, the call resolves and stores nothing. A
	 * `snapshotAt` that is not a valid `Date` rejects with a `TypeError`
	 * before anything is written; `assertValidDate` is that check.
	 */
	save(
		identity: AggregateIdentity,
		snapshot: AggregateSnapshot<TState>,
	): Promise<void>;

	/**
	 * Discards the aggregate's snapshot; a no-op when none exists. The load
	 * path calls it for a snapshot that it cannot use, for example after a
	 * `SnapshotSchemaMismatchError`, and refolds from the full stream. A
	 * later `save` stores a snapshot again, so `delete` is not enough when
	 * the aggregate is removed: use `endSnapshots`. An identity that
	 * `endSnapshots` ended stays ended.
	 */
	delete(identity: AggregateIdentity): Promise<void>;

	/**
	 * Removes the snapshot of a removed aggregate and ends its identity:
	 * every later `save` for it stores nothing. A save runs after its commit,
	 * out of band, so it can land after the removal and would otherwise bring
	 * back the removed state. The store keeps the identity as the mark, and no
	 * state. A repeated call is a no-op.
	 *
	 * If the store shares the database of the event stream, run
	 * `endSnapshots` in the transaction of the removal. A rolled-back removal then leaves the
	 * identity open. If it does not, call `endSnapshots` BEFORE the removal: the
	 * reverse order has a crash window in which a stale snapshot resurrects
	 * the removed aggregate. If the removal then fails, the aggregate stays
	 * loadable through a full replay, without snapshots.
	 */
	endSnapshots(identity: AggregateIdentity): Promise<void>;
}
