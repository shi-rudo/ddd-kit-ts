-- The older application can run during and after this upgrade.
ALTER TABLE ddd_kit_deadline
	ADD COLUMN postponements integer NOT NULL DEFAULT 0;
