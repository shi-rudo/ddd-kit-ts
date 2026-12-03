import { Pool } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import { startPgBoss } from "./running-pg-boss";

describe("startPgBoss", () => {
	it("leaves no schema and no connection after the teardown", async () => {
		const running = await startPgBoss();
		const admin = new Pool({ connectionString: inject("postgresUri"), max: 1 });

		await running.teardown();

		const schemas = await admin.query(
			"SELECT 1 FROM pg_namespace WHERE nspname = $1",
			[running.schema],
		);
		const connections = await admin.query(
			"SELECT 1 FROM pg_stat_activity WHERE application_name = $1",
			[running.schema],
		);
		await admin.end();
		expect(schemas.rows).toEqual([]);
		expect(connections.rows).toEqual([]);
	});

	it("rejects at the teardown when pg-boss reported an error", async () => {
		const running = await startPgBoss();
		const failure = new Error("a query of pg-boss failed");
		running.boss.emit("error", failure);

		const teardown = running.teardown();

		await expect(teardown).rejects.toMatchObject({ errors: [failure] });
	});
});
