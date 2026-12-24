-- Stop the older application before the newer one saves the first snapshot. The
-- older endSnapshots leaves last_event_id filled and then breaks the CHECK of an
-- ended row.
ALTER TABLE ddd_kit_snapshot
	ADD COLUMN last_event_id text,
	DROP CONSTRAINT ddd_kit_snapshot_check;
ALTER TABLE ddd_kit_snapshot
	ADD CHECK (
		CASE
			WHEN ended THEN num_nonnulls(state, version, snapshot_at, schema_version, last_event_id) = 0
			ELSE num_nulls(state, version, snapshot_at) = 0
		END
	);
