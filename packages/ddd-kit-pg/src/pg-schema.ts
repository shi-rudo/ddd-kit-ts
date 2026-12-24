import { PgSchemaMismatchError } from "./pg-errors";
import type { PgQueryExecutor } from "./pg-query-executor";

const SOURCE_HEAD_COLUMNS = [
	"aggregate_type",
	"aggregate_id",
	"last_eventful_aggregate_version",
	"last_commit_event_ids",
	"ended",
];

/** The columns that this version needs. The files in `sql/` own them. */
const TABLES = {
	idempotency: {
		ddd_kit_idempotency: [
			"key",
			"fingerprint",
			"token",
			"status",
			"outcome",
			"created_at",
			"completed_at",
		],
	},
	"event-stream": {
		ddd_kit_event_stream: [
			"aggregate_type",
			"aggregate_id",
			"position",
			"event_id",
			"event_type",
			"schema_version",
			"occurred_at",
			"payload",
			"metadata",
		],
	},
	outbox: {
		ddd_kit_outbox: [
			"position",
			"event_id",
			"aggregate_type",
			"aggregate_id",
			"aggregate_version",
			"commit_sequence",
			"commit_size",
			"previous_eventful_aggregate_version",
			"event_type",
			"schema_version",
			"occurred_at",
			"payload",
			"metadata",
			"status",
			"attempts",
			"postponements",
			"last_error",
			"claimed_until",
			"claim_count",
			"deliverable_at",
			"dispatched_at",
		],
		ddd_kit_outbox_source_head: SOURCE_HEAD_COLUMNS,
	},
	"command-outbox": {
		ddd_kit_command_outbox_receipt: [
			"position",
			"origin_event_id",
			"aggregate_type",
			"aggregate_id",
			"aggregate_version",
			"commit_sequence",
			"commit_size",
			"previous_eventful_aggregate_version",
			"messages_fingerprint",
			"created_at",
		],
		ddd_kit_command_outbox_source_head: SOURCE_HEAD_COLUMNS,
	},
	deadline: {
		ddd_kit_deadline: [
			"delivery_id",
			"sequence",
			"process_name",
			"key",
			"due_at",
			"deliverable_at",
			"payload",
			"status",
			"attempts",
			"postponements",
			"last_error",
		],
	},
	"projection-checkpoint": {
		ddd_kit_projection_checkpoint: [
			"projection",
			"aggregate_type",
			"aggregate_id",
			"aggregate_version",
			"commit_sequence",
			"commit_size",
			"previous_eventful_aggregate_version",
			"last_applied_event_id",
		],
	},
	snapshot: {
		ddd_kit_snapshot: [
			"aggregate_type",
			"aggregate_id",
			"ended",
			"state",
			"version",
			"snapshot_at",
			"schema_version",
			"last_event_id",
		],
	},
} as const satisfies Record<string, Record<string, readonly string[]>>;

/** The name of a file in `sql/`, without its extension. */
export type PgSchemaFile = keyof typeof TABLES;

/**
 * Rejects with a `PgSchemaMismatchError` that names each missing table and
 * column of `files`. Call it at the start of your application, before the first
 * write, so that a forgotten upgrade stops the start and not a command.
 *
 * The check reads the catalog, and it changes nothing. It resolves a table by
 * the `search_path` of the connection, as the stores do. It accepts a column
 * that this version does not know, so an older application can start on upgraded
 * tables. It does not compare types, constraints or indexes.
 */
export async function assertPgSchema(
	executor: PgQueryExecutor,
	files: ReadonlyArray<PgSchemaFile>,
): Promise<void> {
	const needed = files.flatMap((file) =>
		Object.entries<readonly string[]>(TABLES[file]).flatMap(
			([table, columns]) => columns.map((column) => ({ table, column })),
		),
	);
	const { rows } = await executor.query<{
		readonly table_name: string;
		readonly column_name: string;
		readonly table_exists: boolean;
	}>(
		`SELECT
			needed.table_name,
			needed.column_name,
			to_regclass(needed.table_name) IS NOT NULL AS table_exists
		FROM unnest($1::text[], $2::text[]) WITH ORDINALITY
			AS needed (table_name, column_name, place)
		WHERE NOT EXISTS (
			SELECT 1
			FROM pg_catalog.pg_attribute AS attribute
			WHERE attribute.attrelid = to_regclass(needed.table_name)
				AND attribute.attname = needed.column_name
				AND attribute.attnum > 0
				AND NOT attribute.attisdropped
		)
		ORDER BY needed.place`,
		[needed.map(({ table }) => table), needed.map(({ column }) => column)],
	);
	if (rows.length === 0) return;
	const missing = rows.map((row) =>
		row.table_exists ? `${row.table_name}.${row.column_name}` : row.table_name,
	);
	throw new PgSchemaMismatchError({ missing: [...new Set(missing)] });
}
