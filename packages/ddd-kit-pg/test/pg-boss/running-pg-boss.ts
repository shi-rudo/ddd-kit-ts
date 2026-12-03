import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { type ConstructorOptions, PgBoss } from "pg-boss";
import { inject } from "vite-plus/test";

export interface RunningPgBoss {
	readonly boss: PgBoss;
	/**
	 * The schema that holds the tables of this pg-boss instance. It is also
	 * the `application_name` of each connection of the instance.
	 */
	readonly schema: string;
	/** Stops pg-boss, drops its schema, and rejects if pg-boss reported an error. */
	teardown(): Promise<void>;
}

/**
 * Starts pg-boss in a schema of its own, because test files run in parallel
 * against one PostgreSQL container.
 */
export async function startPgBoss(
	options: Omit<ConstructorOptions, "connectionString" | "schema"> = {},
): Promise<RunningPgBoss> {
	const connectionString = inject("postgresUri");
	const schema = `pgboss_${randomUUID().replaceAll("-", "")}`;
	const boss = new PgBoss({
		...options,
		connectionString,
		schema,
		application_name: schema,
	});
	const errors: unknown[] = [];
	boss.on("error", (error) => errors.push(error));
	await boss.start();
	return {
		boss,
		schema,
		teardown: async () => {
			await boss.stop({ graceful: false });
			const admin = new Pool({ connectionString, max: 1 });
			await admin.query(`DROP SCHEMA ${schema} CASCADE`);
			await admin.end();
			if (errors.length > 0) {
				throw new AggregateError(errors, "pg-boss reported an error");
			}
		},
	};
}
