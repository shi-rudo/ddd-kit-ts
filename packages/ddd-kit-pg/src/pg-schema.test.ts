import { readdir } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
	type IsolatedSchema,
	openIsolatedSchema,
} from "../test/isolated-schema";
import { fromPgPool } from "./pg-pool-executor";
import { fromPg } from "./pg-query-executor";
import { assertPgSchema, type PgSchemaFile } from "./pg-schema";

const files = (await readdir(new URL("../sql/", import.meta.url)))
	.filter((name) => name.endsWith(".sql"))
	.map((name) => name.replace(".sql", "") as PgSchemaFile);

describe("assertPgSchema", () => {
	let database: IsolatedSchema;

	beforeEach(async () => {
		database = await openIsolatedSchema();
	});
	afterEach(() => database.teardown());

	const columnsOfSchema = async (): Promise<
		{ table: string; column: string }[]
	> =>
		(
			await database.pool.query(
				`SELECT table_name AS table, column_name AS column
				FROM information_schema.columns
				WHERE table_schema = $1`,
				[database.name],
			)
		).rows;

	it.each(files)("accepts the tables of sql/%s.sql", async (file) => {
		await database.applySql(`${file}.sql`);

		await expect(
			assertPgSchema(fromPgPool(database.pool), [file]),
		).resolves.toBeUndefined();
	});

	it.each(files)(
		"names each column of sql/%s.sql that is missing",
		async (file) => {
			await database.applySql(`${file}.sql`);
			const columns = await columnsOfSchema();
			const client = await database.pool.connect();

			const reported: unknown[] = [];
			for (const { table, column } of columns) {
				await client.query("BEGIN");
				await client.query(
					`ALTER TABLE ${table} DROP COLUMN ${column} CASCADE`,
				);
				const failure = await assertPgSchema(fromPg(client), [file]).catch(
					(error: unknown) => error,
				);
				reported.push((failure as { missing?: unknown } | undefined)?.missing);
				await client.query("ROLLBACK");
			}
			client.release();

			expect(columns.length).toBeGreaterThan(0);
			expect(reported).toEqual(
				columns.map(({ table, column }) => [`${table}.${column}`]),
			);
		},
	);

	it("names each missing table one time, with a code and the files to run", async () => {
		await database.applySql("deadline.sql");

		await expect(
			assertPgSchema(fromPgPool(database.pool), ["deadline", "outbox"]),
		).rejects.toMatchObject({
			code: "PG_SCHEMA_MISMATCH",
			retryable: false,
			missing: ["ddd_kit_outbox", "ddd_kit_outbox_source_head"],
			message: expect.stringContaining("sql/upgrades/"),
		});
	});

	it("accepts a column that this version does not know", async () => {
		await database.applySql("deadline.sql");
		await database.pool.query(
			"ALTER TABLE ddd_kit_deadline ADD COLUMN of_a_later_version text",
		);

		await expect(
			assertPgSchema(fromPgPool(database.pool), ["deadline"]),
		).resolves.toBeUndefined();
	});
});
