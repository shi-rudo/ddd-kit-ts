-- Version 0001.
-- The tables of PgCommandOutbox. Run them in the schema of your aggregates, so
-- that a write joins the transaction of the command.

-- A receipt holds the origin of a commit, and no command. The transport of the
-- outbox holds the commands.
CREATE TABLE ddd_kit_command_outbox_receipt (
	position bigserial PRIMARY KEY,
	origin_event_id text NOT NULL UNIQUE,
	aggregate_type text NOT NULL,
	aggregate_id text NOT NULL,
	aggregate_version bigint NOT NULL,
	commit_sequence integer NOT NULL,
	commit_size integer NOT NULL,
	previous_eventful_aggregate_version bigint,
	-- The SHA-256 of the command messages as jsonb text, in hex.
	messages_fingerprint text NOT NULL,
	created_at timestamptz NOT NULL DEFAULT now(),
	UNIQUE (aggregate_type, aggregate_id, aggregate_version, commit_sequence)
);

-- Keep an ended head for ever. Without it, a removed source opens again.
CREATE TABLE ddd_kit_command_outbox_source_head (
	aggregate_type text NOT NULL,
	aggregate_id text NOT NULL,
	-- NULL until the first commit of the source.
	last_eventful_aggregate_version bigint,
	-- The origin events of that commit. A retry of one stays a retry after the
	-- deletion of its receipt.
	last_commit_event_ids text[] NOT NULL DEFAULT '{}',
	ended boolean NOT NULL DEFAULT false,
	PRIMARY KEY (aggregate_type, aggregate_id)
);
