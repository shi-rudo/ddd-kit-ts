import {
	type AggregateIdentity,
	type AggregateSnapshot,
	createDomainEvent,
	type DomainEvent,
	type EventCommitCandidate,
	toVersion,
} from "@shirudo/ddd-kit";
import { types } from "pg";
import { describe, expect, it } from "vite-plus/test";
import {
	fromPgPool,
	PgDeadlineStore,
	PgEventStore,
	PgIdempotencyStore,
	PgOutbox,
	PgProjectionCheckpointStore,
	PgSnapshotStore,
	PgTransactionScope,
} from "../src";
import { type IsolatedSchema, openIsolatedSchema } from "./isolated-schema";

type OrderPlaced = DomainEvent<"OrderPlaced", { total: number }>;

const TIMESTAMPTZ = 1184;
const INT8 = 20;
const JSONB = 3802;
const OVERRIDDEN_TYPES = [TIMESTAMPTZ, INT8, JSONB];

/** What a pool with its own type parsers returns, for example a date-library object. */
class ValueOfAnApplicationParser {
	constructor(readonly text: string) {}
}

const order: AggregateIdentity = {
	aggregateType: "Order",
	aggregateId: "order-1",
};
const at = new Date("2026-11-25T00:13:31.513Z");
const EARLIEST_TIMESTAMPTZ = new Date("-004713-11-24T00:00:00.000Z");
const BEFORE_TIMESTAMPTZ = new Date(EARLIEST_TIMESTAMPTZ.getTime() - 1);
const EARLIEST_DATE = new Date(-8.64e15);
const LATEST_DATE = new Date(8.64e15);

/** Runs `work` on a schema whose pool overrides the type parsers. */
async function withOverriddenParsers(
	ddlFile: string,
	work: (database: IsolatedSchema) => Promise<void>,
): Promise<void> {
	const database = await openIsolatedSchema({
		types: {
			getTypeParser: ((oid: number, format?: "text") =>
				OVERRIDDEN_TYPES.includes(oid)
					? (text: string) => new ValueOfAnApplicationParser(text)
					: types.getTypeParser(oid, format)) as typeof types.getTypeParser,
		},
	});
	try {
		await database.applySql(ddlFile);
		await work(database);
	} finally {
		await database.teardown();
	}
}

const orderPlaced = (occurredAt = at): OrderPlaced =>
	createDomainEvent(
		"OrderPlaced",
		{ total: 7 },
		{ eventId: "event-1", occurredAt, ...order, metadata: { userId: "u-1" } },
	);

describe("a pool that overrides the parsers of timestamptz, int8, and jsonb", () => {
	it("returns the overridden values for a statement of the application", async () => {
		await withOverriddenParsers("deadline.sql", async ({ pool }) => {
			const { rows } = await pool.query(
				"SELECT now() AS at, 1::int8 AS count, '{}'::jsonb AS data",
			);

			for (const value of Object.values(rows[0])) {
				expect(value).toBeInstanceOf(ValueOfAnApplicationParser);
			}
		});
	});

	it("does not change the events of PgEventStore", async () => {
		await withOverriddenParsers("event-stream.sql", async ({ pool }) => {
			const scope = new PgTransactionScope(pool);
			await scope.transactional((tx) =>
				new PgEventStore<OrderPlaced>(tx).append(order, [orderPlaced()], {
					expectedVersion: 0,
				}),
			);

			const read = await new PgEventStore<OrderPlaced>(
				fromPgPool(pool),
			).readStream(order, { limit: 10 });

			expect(read).toMatchObject({ exists: true, lastVersion: 1 });
			expect(read.events).toStrictEqual([orderPlaced()]);
		});
	});

	it.each([
		["without claiming", undefined],
		["with claiming", { leaseMs: 60_000 }],
	])("does not change the records of PgOutbox %s", async (_name, claim) => {
		await withOverriddenParsers("outbox.sql", async ({ pool }) => {
			const outbox = new PgOutbox<OrderPlaced>({ pool, claim });
			const position = {
				aggregateVersion: 1,
				commitSequence: 0,
				commitSize: 1,
			};
			const candidate: EventCommitCandidate<OrderPlaced> = {
				event: orderPlaced(),
				source: order,
				position,
			};
			await new PgTransactionScope(pool).transactional((tx) =>
				outbox.add([candidate], tx),
			);

			const [record] = await outbox.getPending(1);
			if (record === undefined) throw new Error("expected a pending record");
			const moved = await outbox.moveToDeadLetters(record, {});
			const deadLetters = await outbox.deadLetters();

			for (const read of [record, moved, ...deadLetters]) {
				expect(read?.event).toStrictEqual(orderPlaced());
				expect(read?.position).toEqual({
					...position,
					previousEventfulAggregateVersion: null,
				});
			}
			expect(deadLetters).toHaveLength(1);
		});
	});

	it("does not change the snapshot of PgSnapshotStore", async () => {
		await withOverriddenParsers("snapshot.sql", async ({ pool }) => {
			const store = new PgSnapshotStore(fromPgPool(pool));
			const snapshot: AggregateSnapshot<unknown> = {
				state: { total: 7 },
				version: toVersion(3),
				snapshotAt: at,
				schemaVersion: 2,
			};
			await store.save(order, snapshot);

			expect(await store.load(order)).toStrictEqual(snapshot);
		});
	});

	it("does not change the deadlines of PgDeadlineStore", async () => {
		await withOverriddenParsers("deadline.sql", async ({ pool }) => {
			const store = new PgDeadlineStore(fromPgPool(pool));
			await store.schedule({
				processName: "checkout",
				key: "order-1",
				dueAt: at,
				payload: { step: 1 },
			});

			const [due] = await store.due(at, 1);
			const moved = await store.moveToDeadLetters(due?.deliveryId ?? "");
			const deadLetters = await store.deadLetters();

			expect(deadLetters).toHaveLength(1);
			for (const read of [due, moved, ...deadLetters]) {
				expect(read?.dueAt).toStrictEqual(at);
				expect(read?.payload).toStrictEqual({ step: 1 });
			}
		});
	});

	it("does not change the replay of PgIdempotencyStore", async () => {
		await withOverriddenParsers("idempotency.sql", async ({ pool }) => {
			const store = new PgIdempotencyStore();
			const scope = new PgTransactionScope(pool);
			await scope.transactional(async (tx) => {
				const claim = await store.claim(tx, "key-1", "fp-1");
				if (claim.status !== "claimed") throw new Error("expected a claim");
				await store.complete(tx, claim.claim, { orderId: "order-1" });
			});

			expect(
				await scope.transactional((tx) => store.claim(tx, "key-1", "fp-1")),
			).toStrictEqual({ status: "completed", outcome: { orderId: "order-1" } });
		});
	});

	it("does not change the checkpoint of PgProjectionCheckpointStore", async () => {
		await withOverriddenParsers(
			"projection-checkpoint.sql",
			async ({ pool }) => {
				const executor = fromPgPool(pool);
				const store = new PgProjectionCheckpointStore(executor);
				const checkpoint = {
					position: {
						aggregateVersion: 2,
						commitSequence: 0,
						commitSize: 1,
						previousEventfulAggregateVersion: 1,
					},
					lastAppliedEventId: "event-2",
				};
				await store.save(executor, "orders", order, checkpoint);

				expect(await store.load(executor, "orders", order)).toStrictEqual(
					checkpoint,
				);
			},
		);
	});
});

describe("a timestamp of a table", () => {
	const openSnapshotStore = async () => {
		const database = await openIsolatedSchema();
		await database.applySql("snapshot.sql");
		const store = new PgSnapshotStore(fromPgPool(database.pool));
		await store.save(order, {
			state: {},
			version: toVersion(1),
			snapshotAt: at,
		});
		return {
			database,
			store,
			setSnapshotAt: (timestamp: string) =>
				database.pool.query(
					"UPDATE ddd_kit_snapshot SET snapshot_at = $1::timestamptz",
					[timestamp],
				),
		};
	};

	it("round-trips each millisecond that the kit writes", async () => {
		const { database, store } = await openSnapshotStore();
		const first = EARLIEST_TIMESTAMPTZ.getTime();
		const last = LATEST_DATE.getTime();
		const spread = Array.from({ length: 200 }, (_, index) =>
			Math.floor(first + ((last - first) * index) / 200 + index * 7),
		);
		const edgesOfTheYearFormats = [
			"0000-01-01T00:00:00.000Z",
			"0001-01-01T00:00:00.000Z",
			"0100-01-01T00:00:00.000Z",
			"+010000-01-01T00:00:00.000Z",
			"+100000-01-01T00:00:00.000Z",
		].flatMap((edge) => [Date.parse(edge) - 1, Date.parse(edge)]);
		const milliseconds = [
			...[first, first + 1, -1001, -1000, -999, -1, 0, 1, 999, last - 1, last],
			...edgesOfTheYearFormats,
			// 29 February of the years 5 BC and 12024.
			Date.parse("-000004-02-29T12:00:00.123Z"),
			Date.parse("+012024-02-29T12:00:00.123Z"),
		];

		for (const time of [...milliseconds, ...spread]) {
			await store.save(order, {
				state: {},
				version: toVersion(1),
				snapshotAt: new Date(time),
			});

			expect((await store.load(order))?.snapshotAt.getTime()).toBe(time);
		}
		await database.teardown();
	}, 60_000);

	it.each([
		["1969-12-31 23:59:59.999999+00", "1969-12-31T23:59:59.999Z"],
		["2026-01-01 00:00:00.000999+00", "2026-01-01T00:00:00.000Z"],
		["0044-03-15 12:00:00.123456+00 BC", "-000043-03-15T12:00:00.123Z"],
		["12026-01-01 00:00:00.001+00", "+012026-01-01T00:00:00.001Z"],
	])("reads %s as %s, without the microseconds", async (stored, read) => {
		const { database, store, setSnapshotAt } = await openSnapshotStore();
		await setSnapshotAt(stored);

		expect((await store.load(order))?.snapshotAt.toISOString()).toBe(read);
		await database.teardown();
	});

	it.each([["infinity"], ["-infinity"], ["294276-12-31 00:00:00+00"]])(
		"loads a snapshot with a snapshot_at of %s as an invalid Date",
		async (stored) => {
			const { database, store, setSnapshotAt } = await openSnapshotStore();
			await setSnapshotAt(stored);

			const loaded = await store.load(order);

			expect(loaded).toMatchObject({ state: {}, version: 1 });
			expect(loaded?.snapshotAt).toStrictEqual(new Date(Number.NaN));
			await database.teardown();
		},
	);
});

describe("a time outside the years 1 to 9999", () => {
	const farTimes = [
		EARLIEST_TIMESTAMPTZ,
		new Date("-000043-03-15T12:00:00.123Z"),
		at,
		new Date("+012026-01-01T00:00:00.001Z"),
		LATEST_DATE,
	];

	const withSchema = async (
		ddlFile: string,
		work: (database: IsolatedSchema) => Promise<void>,
	): Promise<void> => {
		const database = await openIsolatedSchema();
		try {
			await database.applySql(ddlFile);
			await work(database);
		} finally {
			await database.teardown();
		}
	};

	const eventAt = (occurredAt: Date, index: number): OrderPlaced =>
		createDomainEvent(
			"OrderPlaced",
			{ total: index },
			{
				eventId: `event-${index}`,
				occurredAt,
				...order,
				metadata: { userId: "u-1" },
			},
		);

	const candidateOf = (
		event: OrderPlaced,
		index: number,
	): EventCommitCandidate<OrderPlaced> => ({
		event,
		source: order,
		position: { aggregateVersion: index + 1, commitSequence: 0, commitSize: 1 },
	});

	const scheduleAt = (store: PgDeadlineStore<unknown>, dueAt: Date) =>
		store.schedule({
			processName: "checkout",
			key: dueAt.toISOString(),
			dueAt,
			payload: {},
		});

	it("round-trips through one append of PgEventStore", async () => {
		await withSchema("event-stream.sql", async ({ pool }) => {
			const events = farTimes.map(eventAt);
			await new PgTransactionScope(pool).transactional((tx) =>
				new PgEventStore<OrderPlaced>(tx).append(order, events, {
					expectedVersion: 0,
				}),
			);

			const read = await new PgEventStore<OrderPlaced>(
				fromPgPool(pool),
			).readStream(order, { limit: 10 });

			expect(read.events).toStrictEqual(events);
		});
	});

	it("round-trips through PgOutbox", async () => {
		await withSchema("outbox.sql", async ({ pool }) => {
			const outbox = new PgOutbox<OrderPlaced>({ pool });
			const events = farTimes.map(eventAt);
			for (const [index, event] of events.entries()) {
				await new PgTransactionScope(pool).transactional((tx) =>
					outbox.add([candidateOf(event, index)], tx),
				);
			}

			const pending = await outbox.getPending(10);

			expect(pending.map((record) => record.event)).toStrictEqual(events);
		});
	});

	it("round-trips through PgDeadlineStore, and a poll compares it exactly", async () => {
		await withSchema("deadline.sql", async ({ pool }) => {
			const store = new PgDeadlineStore(fromPgPool(pool));
			for (const dueAt of farTimes) await scheduleAt(store, dueAt);

			for (const [index, dueAt] of farTimes.entries()) {
				const oneMillisecondBefore = new Date(dueAt.getTime() - 1);
				expect(await store.due(oneMillisecondBefore, 10)).toHaveLength(index);
				const due = await store.due(dueAt, 10);
				expect(due.map((deadline) => deadline.dueAt)).toStrictEqual(
					farTimes.slice(0, index + 1),
				);
			}
		});
	});

	it("does not fail a poll or a postponement before the first timestamptz", async () => {
		await withSchema("deadline.sql", async ({ pool }) => {
			const store = new PgDeadlineStore(fromPgPool(pool));
			await scheduleAt(store, EARLIEST_TIMESTAMPTZ);
			const [deadline] = await store.due(EARLIEST_TIMESTAMPTZ, 1);

			await store.postpone(deadline?.deliveryId ?? "", BEFORE_TIMESTAMPTZ);

			expect(await store.due(BEFORE_TIMESTAMPTZ, 1)).toEqual([]);
			expect(await store.due(EARLIEST_DATE, 1)).toEqual([]);
			expect(await store.due(EARLIEST_TIMESTAMPTZ, 1)).toMatchObject([
				{ dueAt: EARLIEST_TIMESTAMPTZ, postponements: 1 },
			]);
		});
	});

	it("rejects a write before the first timestamptz with a RangeError that names the field", async () => {
		await withSchema("deadline.sql", async (database) => {
			const { pool } = database;
			for (const file of ["event-stream.sql", "outbox.sql", "snapshot.sql"]) {
				await database.applySql(file);
			}
			const scope = new PgTransactionScope(pool);
			const event = eventAt(BEFORE_TIMESTAMPTZ, 0);
			const rejectionOf = (write: Promise<unknown>) =>
				write.then(
					() => undefined,
					(error: unknown) => error,
				);

			const rejections = [
				await rejectionOf(
					scheduleAt(new PgDeadlineStore(fromPgPool(pool)), BEFORE_TIMESTAMPTZ),
				),
				await rejectionOf(
					new PgSnapshotStore(fromPgPool(pool)).save(order, {
						state: {},
						version: toVersion(1),
						snapshotAt: BEFORE_TIMESTAMPTZ,
					}),
				),
				await rejectionOf(
					scope.transactional((tx) =>
						new PgEventStore<OrderPlaced>(tx).append(order, [event], {
							expectedVersion: 0,
						}),
					),
				),
				await rejectionOf(
					scope.transactional((tx) =>
						new PgOutbox<OrderPlaced>({ pool }).add(
							[candidateOf(event, 0)],
							tx,
						),
					),
				),
			];

			for (const [index, field] of [
				"dueAt",
				"snapshotAt",
				"occurredAt",
				"occurredAt",
			].entries()) {
				expect(rejections[index]).toBeInstanceOf(RangeError);
				expect(String(rejections[index])).toContain(field);
				expect(String(rejections[index])).toContain(
					BEFORE_TIMESTAMPTZ.toISOString(),
				);
			}
		});
	});
});
