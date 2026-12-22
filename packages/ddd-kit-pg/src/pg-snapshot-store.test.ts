import { type AggregateSnapshot, type Id, toVersion } from "@shirudo/ddd-kit";
import { createSnapshotStoreContractTests } from "@shirudo/ddd-kit/testing";
import { describe, expect, it } from "vite-plus/test";
import { openIsolatedSchema } from "../test/isolated-schema";
import { fromPgPool } from "./pg-pool-executor";
import { fromPg } from "./pg-query-executor";
import { PgSnapshotStore } from "./pg-snapshot-store";

describe("PgSnapshotStore contract suite", () => {
	const tests = createSnapshotStoreContractTests({
		createEnvironment: async () => {
			const database = await openIsolatedSchema();
			await database.applySql("snapshot.sql");
			return {
				store: new PgSnapshotStore(fromPgPool(database.pool)),
				teardown: database.teardown,
			};
		},
	});

	for (const test of tests) {
		(test.skipped ? it.skip : it)(test.name, test.run);
	}

	it("runs with zero skips", () => {
		expect(tests.filter((test) => test.skipped)).toEqual([]);
	});
});

describe("PgSnapshotStore.endSnapshots in an open transaction", () => {
	const customer = {
		aggregateType: "Customer",
		aggregateId: "customer-1" as Id<"CustomerId">,
	};
	const snapshot = (name: string): AggregateSnapshot<{ name: string }> => ({
		state: { name },
		version: toVersion(1),
		snapshotAt: new Date("2026-01-05T10:20:30.456Z"),
	});

	async function saveDuringRemoval(end: "COMMIT" | "ROLLBACK") {
		const database = await openIsolatedSchema();
		await database.applySql("snapshot.sql");
		const store = new PgSnapshotStore(fromPgPool(database.pool));
		await store.save(customer, snapshot("Ada"));
		const removal = await database.pool.connect();
		await removal.query("BEGIN");
		await new PgSnapshotStore(fromPg(removal)).endSnapshots(customer);

		const save = store.save(customer, snapshot("late Ada"));
		await expect
			.poll(async () => {
				const { rows } = await database.pool.query<{ waiting: number }>(
					`SELECT count(*)::int AS waiting FROM pg_stat_activity
					WHERE wait_event_type = 'Lock' AND query LIKE '%INSERT INTO ddd_kit_snapshot%'
						AND $1::int = ANY (pg_blocking_pids(pid))`,
					[(removal as unknown as { processID: number }).processID],
				);
				return rows[0]?.waiting;
			})
			.toBe(1);
		await removal.query(end);
		removal.release();
		await save;

		const { rows } = await database.pool.query(
			"SELECT state, ended FROM ddd_kit_snapshot",
		);
		await database.teardown();
		return rows;
	}

	it("a save that waits for the removal stores nothing after its commit", async () => {
		expect(await saveDuringRemoval("COMMIT")).toEqual([
			{ state: null, ended: true },
		]);
	});

	it("a save that waits for the removal stores its snapshot after a rollback", async () => {
		expect(await saveDuringRemoval("ROLLBACK")).toEqual([
			{ state: { name: "late Ada" }, ended: false },
		]);
	});
});
