import {
	type AggregateSnapshot,
	defineSnapshotModel,
	type Id,
	reconstituteAggregateFromSnapshot,
	toVersion,
} from "@shirudo/ddd-kit";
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

describe("PgSnapshotStore.load of a corrupt row", () => {
	it.each(["-1", "9007199254740993"])(
		"returns the snapshot with the stored version %s, and the reconstitution reports it as corrupt",
		async (storedVersion) => {
			const database = await openIsolatedSchema();
			try {
				await database.applySql("snapshot.sql");
				const id = "customer-1" as Id<"CustomerId">;
				const customer = { aggregateType: "Customer", aggregateId: id };
				const store = new PgSnapshotStore(fromPgPool(database.pool));
				await store.save(customer, {
					state: { name: "Ada" },
					version: toVersion(1),
					snapshotAt: new Date("2026-01-05T10:20:30.456Z"),
				});
				await database.pool.query("UPDATE ddd_kit_snapshot SET version = $1", [
					storedVersion,
				]);

				const snapshot = await store.load(customer);

				if (snapshot === undefined) throw new Error("expected a snapshot");
				const model = defineSnapshotModel({
					aggregateType: "Customer",
					schemaVersion: 1,
					capture: () => ({}),
					reconstitute: (_id: Id<"CustomerId">, _state, version) => ({
						id,
						version,
					}),
				});
				expect(() =>
					reconstituteAggregateFromSnapshot(model, id, snapshot),
				).toThrow(expect.objectContaining({ code: "SNAPSHOT_CORRUPTED" }));
			} finally {
				await database.teardown();
			}
		},
	);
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
