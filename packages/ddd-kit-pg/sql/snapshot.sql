-- Version 0001.
-- The table of PgSnapshotStore. A snapshot is derived data, so this table can
-- live apart from the aggregates. One table serves every aggregate type.
CREATE TABLE ddd_kit_snapshot (
	aggregate_type text NOT NULL,
	aggregate_id text NOT NULL,
	-- True for a removed aggregate. The row then holds no snapshot, and a save
	-- that lands after the removal stores nothing. Never delete such a row.
	ended boolean NOT NULL DEFAULT false,
	state jsonb,
	version bigint,
	snapshot_at timestamptz,
	-- NULL means that the snapshot has no schema version.
	schema_version integer,
	-- The event at this version in the stream. NULL means that a load makes no
	-- check against the stream.
	last_event_id text,
	PRIMARY KEY (aggregate_type, aggregate_id),
	CHECK (
		CASE
			WHEN ended THEN num_nonnulls(state, version, snapshot_at, schema_version, last_event_id) = 0
			ELSE num_nulls(state, version, snapshot_at) = 0
		END
	)
);
