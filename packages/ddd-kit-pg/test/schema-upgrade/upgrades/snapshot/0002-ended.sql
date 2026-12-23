-- Stop the older application before the newer one ends the first snapshots. A
-- save of the older application then breaks the CHECK of an ended row.
ALTER TABLE ddd_kit_snapshot
	ADD COLUMN ended boolean NOT NULL DEFAULT false,
	ALTER COLUMN state DROP NOT NULL,
	ALTER COLUMN version DROP NOT NULL,
	ALTER COLUMN snapshot_at DROP NOT NULL,
	ADD CHECK (
		CASE
			WHEN ended THEN num_nonnulls(state, version, snapshot_at, schema_version) = 0
			ELSE num_nulls(state, version, snapshot_at) = 0
		END
	);
