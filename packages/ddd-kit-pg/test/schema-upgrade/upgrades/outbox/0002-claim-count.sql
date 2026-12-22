-- The older application can run during and after this upgrade.
ALTER TABLE ddd_kit_outbox
	ADD COLUMN claim_count bigint NOT NULL DEFAULT 0;
