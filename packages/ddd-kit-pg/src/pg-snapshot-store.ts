import {
	type AggregateIdentity,
	type AggregateSnapshot,
	assertJsonSafe,
	type SnapshotStore,
	type Version,
} from "@shirudo/ddd-kit";
import type { PgQueryExecutor } from "./pg-query-executor";
import {
	assertStorableTimestamp,
	dateFromMilliseconds,
	selectMilliseconds,
	timestamptzText,
} from "./timestamp-milliseconds";

/**
 * The latest snapshot of each aggregate. A snapshot is derived data, so the store
 * needs no transaction: use `fromPgPool`. For `endSnapshots`, build a store on the
 * executor of the removal, so that both commit together. Run `sql/snapshot.sql`
 * to create the table.
 *
 * The table keeps JSON. `save` rejects a state that JSON does not keep exactly.
 * Map such a value in the `SnapshotModel`, which owns the snapshot DTO.
 */
export class PgSnapshotStore<TState = unknown>
	implements SnapshotStore<TState>
{
	constructor(private readonly executor: PgQueryExecutor) {}

	/**
	 * Returns an invalid `snapshotAt` for a stored time that a `Date` cannot
	 * hold. A rejection would block the aggregate, although a restore does not
	 * read this time.
	 */
	async load(
		identity: AggregateIdentity,
	): Promise<AggregateSnapshot<TState> | undefined> {
		const { rows } = await this.executor.query<{
			readonly state: string;
			readonly version: string;
			/** `timestamptz` as milliseconds since 1970. */
			readonly snapshot_at_ms: string;
			readonly schema_version: number | null;
			readonly last_event_id: string | null;
		}>(
			`SELECT
				state::text AS state,
				version::text AS version,
				${selectMilliseconds("snapshot_at")} AS snapshot_at_ms,
				schema_version,
				last_event_id
			FROM ddd_kit_snapshot
			WHERE aggregate_type = $1 AND aggregate_id = $2 AND NOT ended`,
			[identity.aggregateType, identity.aggregateId],
		);
		const row = rows[0];
		if (row === undefined) return undefined;
		return {
			state: JSON.parse(row.state),
			// Not checked here: an error from load would hide a corrupt version from
			// the load path, which discards such a snapshot.
			version: Number(row.version) as Version,
			snapshotAt: dateFromMilliseconds(row.snapshot_at_ms),
			...(row.schema_version === null
				? {}
				: { schemaVersion: row.schema_version }),
			...(row.last_event_id === null ? {} : { lastEventId: row.last_event_id }),
		};
	}

	async save(
		identity: AggregateIdentity,
		snapshot: AggregateSnapshot<TState>,
	): Promise<void> {
		const subject = `PgSnapshotStore.save (${identity.aggregateType}/${identity.aggregateId})`;
		assertStorableTimestamp(snapshot.snapshotAt, `${subject}: snapshotAt`);
		assertJsonSafe(snapshot.state, `${subject}: state`);
		await this.executor.query(
			`INSERT INTO ddd_kit_snapshot
				(aggregate_type, aggregate_id, state, version, snapshot_at, schema_version, last_event_id)
			VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7)
			ON CONFLICT (aggregate_type, aggregate_id) DO UPDATE SET
				state = EXCLUDED.state,
				version = EXCLUDED.version,
				snapshot_at = EXCLUDED.snapshot_at,
				schema_version = EXCLUDED.schema_version,
				last_event_id = EXCLUDED.last_event_id
			WHERE NOT ddd_kit_snapshot.ended`,
			[
				identity.aggregateType,
				identity.aggregateId,
				JSON.stringify(snapshot.state),
				snapshot.version,
				timestamptzText(snapshot.snapshotAt),
				snapshot.schemaVersion ?? null,
				snapshot.lastEventId ?? null,
			],
		);
	}

	async delete(identity: AggregateIdentity): Promise<void> {
		await this.executor.query(
			`DELETE FROM ddd_kit_snapshot
			WHERE aggregate_type = $1 AND aggregate_id = $2 AND NOT ended`,
			[identity.aggregateType, identity.aggregateId],
		);
	}

	/**
	 * Holds the lock of the row until the transaction ends. A save that runs
	 * meanwhile waits, and it stores nothing if the removal commits.
	 */
	async endSnapshots(identity: AggregateIdentity): Promise<void> {
		await this.executor.query(
			`INSERT INTO ddd_kit_snapshot (aggregate_type, aggregate_id, ended)
			VALUES ($1, $2, true)
			ON CONFLICT (aggregate_type, aggregate_id) DO UPDATE SET
				ended = true,
				state = NULL,
				version = NULL,
				snapshot_at = NULL,
				schema_version = NULL,
				last_event_id = NULL`,
			[identity.aggregateType, identity.aggregateId],
		);
	}
}
