-- The older application can run during and after this upgrade. It ignores the
-- redelivery delay of a record.
ALTER TABLE ddd_kit_outbox
	ADD COLUMN deliverable_at timestamptz;

CREATE INDEX ddd_kit_outbox_delayed
	ON ddd_kit_outbox (aggregate_type, aggregate_id, position)
	WHERE status = 'pending' AND deliverable_at IS NOT NULL;
