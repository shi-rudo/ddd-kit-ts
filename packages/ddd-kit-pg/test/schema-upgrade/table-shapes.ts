import type { IsolatedSchema } from "../isolated-schema";

/**
 * The columns, constraints and indexes of each table of a schema, as sorted
 * text. An upgrade adds a column at the end, so the order of the columns does
 * not count.
 */
export async function tableShapesOf({
	name,
	pool,
}: IsolatedSchema): Promise<string[]> {
	const { rows } = await pool.query<{ shape: string }>(
		`SELECT format('%s column %s %s%s default %s', class.relname, attname,
				format_type(atttypid, atttypmod),
				CASE WHEN attnotnull THEN ' not null' ELSE '' END,
				coalesce(pg_get_expr(adbin, adrelid), 'none')) AS shape
		FROM pg_class AS class
		JOIN pg_attribute ON attrelid = class.oid AND attnum > 0 AND NOT attisdropped
		LEFT JOIN pg_attrdef ON adrelid = class.oid AND adnum = attnum
		WHERE class.relnamespace = $1::regnamespace AND class.relkind = 'r'
		UNION ALL
		SELECT format('%s constraint %s %s', conrelid::regclass, conname,
				pg_get_constraintdef(oid))
		FROM pg_constraint
		WHERE connamespace = $1::regnamespace
		UNION ALL
		SELECT format('%s index %s valid %s', indrelid::regclass,
				pg_get_indexdef(indexrelid), indisvalid)
		FROM pg_index
		JOIN pg_class AS class ON class.oid = indrelid
		WHERE class.relnamespace = $1::regnamespace`,
		[name],
	);
	return rows.map(({ shape }) => shape.replaceAll(`${name}.`, "")).sort();
}
